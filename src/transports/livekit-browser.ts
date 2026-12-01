import type * as LiveKit from "livekit-client";
import {
  registerTransport,
  type ConnectionState,
  type FrameSource,
  type LocalVideo,
  type MediaTrackLike,
  type Participant,
  type RemoteVideo,
  type RoomConnection,
  type VideoFrame,
} from "../connection.js";
import { DroidHubError } from "../errors.js";
import type { Capability, ConnectionGrant, EstopState } from "../types.js";
import { ConnectionCore, dataMessage, participantFrom, requireCapability } from "./shared.js";

/**
 * LiveKit (WebRTC) in the browser, through livekit-client. Loaded only when
 * a connection is made.
 */

type LK = typeof LiveKit;

async function loadLiveKit(): Promise<LK> {
  try {
    return await import("livekit-client");
  } catch {
    throw new DroidHubError(
      "missing_dependency",
      "Connecting to a room in the browser needs livekit-client: npm install livekit-client"
    );
  }
}

registerTransport("livekit", async (grant) => {
  const lk = await loadLiveKit();
  // Small video elements pull small video.
  const room = new lk.Room({ adaptiveStream: true });
  // Listen before joining: tracks already in the room are subscribed while
  // connect() runs, and their events would be missed otherwise.
  const connection = new BrowserConnection(lk, room, grant);
  try {
    // The media server only sends video the connection may receive, and
    // starts sending it if video.receive is granted later.
    await room.connect(grant.transport.url, grant.transport.token, { autoSubscribe: true });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room: ${String(err)}`);
  }
  connection.joined();
  return connection;
});

class BrowserConnection implements RoomConnection {
  readonly video: RoomConnection["video"];
  readonly data: RoomConnection["data"];
  readonly rpc: RoomConnection["rpc"];

  private readonly core: ConnectionCore;
  private readonly remote = new Map<string, RemoteVideo>();

  constructor(
    lk: LK,
    private readonly room: LiveKit.Room,
    grant: ConnectionGrant
  ) {
    const core = (this.core = new ConnectionCore(grant, (topic, bytes, options) =>
      // livekit-client wants bytes backed by a plain ArrayBuffer.
      room.localParticipant.publishData(new Uint8Array(bytes), {
        reliable: options?.reliable ?? true,
        topic,
        destinationIdentities: options?.to,
      })
    ));
    const E = lk.RoomEvent;

    room.on(E.ParticipantConnected, (p) => core.events.emit("participant.joined", this.toParticipant(p)));
    room.on(E.ParticipantDisconnected, (p) => core.events.emit("participant.left", this.toParticipant(p)));
    // The handler's first argument is the old metadata here; read the new one off the participant.
    room.on(E.ParticipantMetadataChanged, (_previous, p) => {
      if (p.identity === core.identity) core.ownMetadata(p.metadata);
      else core.events.emit("participant.updated", participantFrom(p.identity, p.name, p.metadata));
    });
    room.on(E.RoomMetadataChanged, (metadata) => core.roomMetadata(metadata));
    room.on(E.Reconnecting, () => core.link("reconnecting"));
    room.on(E.Reconnected, () => core.link("connected"));
    room.on(E.Disconnected, (reason) => core.link("disconnected", String(reason ?? "")));
    // A newcomer's first messages can arrive before it's announced to the
    // room; livekit-client still passes the sender's identity.
    room.on(E.DataReceived, (payload, participant, _kind, topic, _encryption, senderIdentity) => {
      core.receive(dataMessage(topic ?? "", participant?.identity ?? (senderIdentity || null), payload));
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.Track.Kind.Video) this.addVideo(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication) => {
      const video = this.remote.get(publication.trackSid);
      if (!video) return;
      this.remote.delete(publication.trackSid);
      core.videos.emit("ended", video);
    });

    this.video = {
      publish: (input) => this.publishVideo(lk, input, grant.video ?? "main"),
      streams: () => [...this.remote.values()],
      on: (event, handler) => core.videos.on(event, handler),
    };
    this.data = {
      send: (topic, payload, options) => core.send(topic, payload, options),
      on: (topic, handler) => core.messages.on(topic, handler),
    };
    this.rpc = core.rpc;
  }

  get roomId(): string {
    return this.core.roomId;
  }
  get identity(): string {
    return this.core.identity;
  }
  get can(): readonly Capability[] {
    return this.core.can;
  }
  get state(): ConnectionState {
    return this.core.state;
  }
  get estop(): EstopState | null {
    return this.core.estop;
  }

  participants(): Participant[] {
    return [...this.room.remoteParticipants.values()].map((p) => this.toParticipant(p));
  }

  /** The join finished: take in the room's state and any video subscribed before its events came. */
  joined(): void {
    this.core.roomMetadata(this.room.metadata, true);
    this.core.ownMetadata(this.room.localParticipant.metadata);
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.videoTrackPublications.values()) {
        if (publication.isSubscribed && publication.track) this.addVideo(publication.track, publication, participant);
      }
    }
  }

  private addVideo(
    track: LiveKit.RemoteTrack,
    publication: LiveKit.RemoteTrackPublication,
    participant: LiveKit.RemoteParticipant
  ): void {
    if (this.remote.has(publication.trackSid)) return;
    const owner = this.toParticipant(participant);
    const video = this.remoteVideo(track, owner.identity, owner.video ?? publication.trackName ?? "main");
    this.remote.set(publication.trackSid, video);
    this.core.videos.emit("stream", video);
  }

  on(event: string, handler: (value: never) => void): () => void {
    return this.core.events.on(event, handler as (value: unknown) => void);
  }

  async disconnect(): Promise<void> {
    await this.room.disconnect();
    this.core.link("disconnected", "client");
  }

  private toParticipant(p: LiveKit.RemoteParticipant): Participant {
    return participantFrom(p.identity, p.name, p.metadata);
  }

  private async publishVideo(
    lk: LK,
    input: FrameSource | MediaTrackLike | "camera" | "screen",
    name: string
  ): Promise<LocalVideo> {
    requireCapability(this.can, "video.publish");
    // "camera" and "screen" ask the user for a track, which this video then owns.
    const owned = typeof input === "string" ? await captureTrack(input) : null;
    const track = owned ?? input;
    if (typeof track === "string" || !("kind" in track) || track.kind !== "video") {
      throw new DroidHubError(
        "invalid_request",
        'In a browser, publish a video MediaStreamTrack (a camera, a screen capture or a canvas), or "camera" or "screen".'
      );
    }
    let publication: LiveKit.LocalTrackPublication;
    try {
      publication = await this.room.localParticipant.publishTrack(track as MediaStreamTrack, {
        source: lk.Track.Source.Camera,
        name,
      });
    } catch (err) {
      owned?.stop();
      throw err;
    }
    return {
      name,
      pushFrame() {
        throw new DroidHubError("unsupported", "pushFrame() is for Node; in a browser, publish a MediaStreamTrack.");
      },
      stop: async () => {
        if (publication.track) await this.room.localParticipant.unpublishTrack(publication.track);
        owned?.stop();
      },
    };
  }

  private remoteVideo(track: LiveKit.RemoteTrack, from: string, name: string): RemoteVideo {
    return {
      from,
      name,
      track: track.mediaStreamTrack,
      attach: (element) => {
        track.attach(element as HTMLMediaElement);
      },
      // eslint-disable-next-line require-yield
      async *frames(): AsyncIterable<VideoFrame> {
        throw new DroidHubError("unsupported", "frames() is for Node; in a browser, attach() the video to an element.");
      },
    };
  }
}

/** A video track from the user's camera or screen. */
async function captureTrack(source: "camera" | "screen"): Promise<MediaStreamTrack> {
  const media = globalThis.navigator?.mediaDevices;
  if (!media) throw new DroidHubError("unsupported", "This page can't capture video (it needs a secure context).");
  try {
    const stream =
      source === "camera" ? await media.getUserMedia({ video: true }) : await media.getDisplayMedia({ video: true });
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error("no video track");
    return track;
  } catch (err) {
    throw new DroidHubError("capture_failed", `Couldn't capture the ${source}: ${String(err)}`);
  }
}
