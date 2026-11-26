import type * as LiveKit from "livekit-client";
import {
  registerTransport,
  type DataMessage,
  type FrameSource,
  type LocalVideo,
  type MediaTrackLike,
  type Participant,
  type RemoteVideo,
  type RoomConnection,
  type SendOptions,
  type VideoFrame,
} from "../connection.js";
import { DroidHubError } from "../errors.js";
import type { Capability, ConnectionGrant } from "../types.js";
import { Hub, dataMessage, participantFrom, requireCapability, toBytes } from "./shared.js";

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
    await room.connect(grant.transport.url, grant.transport.token, {
      autoSubscribe: grant.can.includes("video.receive"),
    });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room: ${String(err)}`);
  }
  connection.collectSubscribed();
  return connection;
});

class BrowserConnection implements RoomConnection {
  readonly roomId: string;
  readonly identity: string;
  readonly can: readonly Capability[];
  readonly video: RoomConnection["video"];
  readonly data: RoomConnection["data"];

  private readonly events = new Hub<unknown>();
  private readonly messages = new Hub<DataMessage>();
  private readonly videos = new Hub<RemoteVideo>();
  private readonly remote = new Map<string, RemoteVideo>();

  constructor(
    lk: LK,
    private readonly room: LiveKit.Room,
    grant: ConnectionGrant
  ) {
    this.roomId = grant.room.id;
    this.identity = grant.identity;
    this.can = grant.can;
    const E = lk.RoomEvent;

    room.on(E.ParticipantConnected, (p) => this.events.emit("participant.joined", this.toParticipant(p)));
    room.on(E.ParticipantDisconnected, (p) => this.events.emit("participant.left", this.toParticipant(p)));
    room.on(E.Disconnected, (reason) => this.events.emit("disconnected", String(reason ?? "")));
    // A newcomer's first messages can arrive before it's announced to the
    // room; livekit-client still passes the sender's identity.
    room.on(E.DataReceived, (payload, participant, _kind, topic, _encryption, senderIdentity) => {
      const message = dataMessage(topic ?? "", participant?.identity ?? (senderIdentity || null), payload);
      this.messages.emit(message.topic, message);
      this.messages.emit("*", message);
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.Track.Kind.Video) this.addVideo(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication) => {
      const video = this.remote.get(publication.trackSid);
      if (!video) return;
      this.remote.delete(publication.trackSid);
      this.videos.emit("ended", video);
    });

    this.video = {
      publish: (input) => this.publishVideo(lk, input, grant.video ?? "main"),
      streams: () => [...this.remote.values()],
      on: (event, handler) => this.videos.on(event, handler),
    };
    this.data = {
      send: (topic, payload, options) => this.send(topic, payload, options),
      on: (topic, handler) => this.messages.on(topic, handler),
    };
  }

  participants(): Participant[] {
    return [...this.room.remoteParticipants.values()].map((p) => this.toParticipant(p));
  }

  /** Video already subscribed when the join finished, in case its events came first. */
  collectSubscribed(): void {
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
    this.videos.emit("stream", video);
  }

  on(event: string, handler: (value: never) => void): () => void {
    return this.events.on(event, handler as (value: unknown) => void);
  }

  async disconnect(): Promise<void> {
    await this.room.disconnect();
  }

  private toParticipant(p: LiveKit.RemoteParticipant): Participant {
    return participantFrom(p.identity, p.name, p.metadata);
  }

  private async send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void> {
    requireCapability(this.can, "data.publish");
    // livekit-client wants bytes backed by a plain ArrayBuffer.
    await this.room.localParticipant.publishData(new Uint8Array(toBytes(payload)), {
      reliable: options?.reliable ?? true,
      topic,
      destinationIdentities: options?.to,
    });
  }

  private async publishVideo(lk: LK, input: FrameSource | MediaTrackLike, name: string): Promise<LocalVideo> {
    requireCapability(this.can, "video.publish");
    if (!("kind" in input) || input.kind !== "video") {
      throw new DroidHubError(
        "invalid_request",
        "In a browser, publish a video MediaStreamTrack (a camera, a screen capture or a canvas)."
      );
    }
    const publication = await this.room.localParticipant.publishTrack(input as MediaStreamTrack, {
      source: lk.Track.Source.Camera,
      name,
    });
    return {
      name,
      pushFrame() {
        throw new DroidHubError("unsupported", "pushFrame() is for Node; in a browser, publish a MediaStreamTrack.");
      },
      stop: async () => {
        if (publication.track) await this.room.localParticipant.unpublishTrack(publication.track);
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
