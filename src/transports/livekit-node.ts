import type * as LiveKit from "@livekit/rtc-node";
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
 * LiveKit (WebRTC) from Node, through @livekit/rtc-node. Loaded only when a
 * connection is made, so REST-only apps don't need it installed.
 */

type LK = typeof LiveKit;

async function loadLiveKit(): Promise<LK> {
  try {
    return await import("@livekit/rtc-node");
  } catch {
    throw new DroidHubError(
      "missing_dependency",
      "Connecting to a room from Node needs @livekit/rtc-node: npm install @livekit/rtc-node"
    );
  }
}

registerTransport("livekit", async (grant) => {
  const lk = await loadLiveKit();
  const room = new lk.Room();
  // Listen before joining: tracks already in the room are subscribed as the
  // join completes, and their events would be missed otherwise.
  const connection = new NodeConnection(lk, room, grant);
  try {
    // The media server only sends video the connection may receive, and
    // starts sending it if video.receive is granted later.
    await room.connect(grant.transport.url, grant.transport.token, { autoSubscribe: true, dynacast: false });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room: ${String(err)}`);
  }
  connection.joined();
  return connection;
});

class NodeConnection implements RoomConnection {
  readonly video: RoomConnection["video"];
  readonly data: RoomConnection["data"];
  readonly rpc: RoomConnection["rpc"];

  private readonly core: ConnectionCore;
  private readonly remote = new Map<string, RemoteVideo>();

  constructor(
    private readonly lk: LK,
    private readonly room: LiveKit.Room,
    grant: ConnectionGrant
  ) {
    const core = (this.core = new ConnectionCore(grant, (topic, bytes, options) =>
      this.local.publishData(bytes, {
        reliable: options?.reliable ?? true,
        topic,
        destination_identities: options?.to,
      })
    ));
    const E = lk.RoomEvent;

    room.on(E.ParticipantConnected, (p) => core.events.emit("participant.joined", this.toParticipant(p)));
    room.on(E.ParticipantDisconnected, (p) => core.events.emit("participant.left", this.toParticipant(p)));
    room.on(E.ParticipantMetadataChanged, (metadata, p) => {
      if (p.identity === core.identity) core.ownMetadata(metadata);
      else core.events.emit("participant.updated", participantFrom(p.identity, p.name, metadata));
    });
    room.on(E.RoomMetadataChanged, (metadata) => core.roomMetadata(metadata));
    room.on(E.Reconnecting, () => core.link("reconnecting"));
    room.on(E.Reconnected, () => core.link("connected"));
    room.on(E.Disconnected, (reason) => core.link("disconnected", String(reason)));
    // A newcomer's first messages can arrive before the room announces it
    // (about 2 s), and rtc-node then can't say who sent them: `from` is null.
    room.on(E.DataReceived, (payload, participant, _kind, topic) => {
      core.receive(dataMessage(topic ?? "", participant?.identity ?? null, payload));
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.TrackKind.KIND_VIDEO) this.addVideo(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication, participant) => {
      const key = publication.sid ?? participant.identity;
      const video = this.remote.get(key);
      if (!video) return;
      this.remote.delete(key);
      core.videos.emit("ended", video);
    });

    this.video = {
      publish: (input) => this.publishVideo(input, grant.video ?? "main"),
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
    this.core.ownMetadata(this.room.localParticipant?.metadata);
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        const track = publication.track;
        if (track && track.kind === this.lk.TrackKind.KIND_VIDEO) {
          this.addVideo(track as LiveKit.RemoteTrack, publication, participant);
        }
      }
    }
  }

  private addVideo(
    track: LiveKit.RemoteTrack,
    publication: LiveKit.RemoteTrackPublication,
    participant: LiveKit.RemoteParticipant
  ): void {
    const key = publication.sid ?? participant.identity;
    if (this.remote.has(key)) return;
    const owner = this.toParticipant(participant);
    const video = this.remoteVideo(track, owner.identity, owner.video ?? publication.name ?? "main");
    this.remote.set(key, video);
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

  private get local(): LiveKit.LocalParticipant {
    const local = this.room.localParticipant;
    if (!local) throw new DroidHubError("not_connected", "This connection has ended.");
    return local;
  }

  private async publishVideo(input: FrameSource | MediaTrackLike | "camera" | "screen", name: string): Promise<LocalVideo> {
    requireCapability(this.can, "video.publish");
    if (typeof input === "string" || !("width" in input) || !("height" in input)) {
      throw new DroidHubError(
        "invalid_request",
        "In Node, publish frames: video.publish({ width, height }), then pushFrame() for each frame."
      );
    }
    const { lk } = this;
    const source = new lk.VideoSource(input.width, input.height);
    const track = lk.LocalVideoTrack.createVideoTrack(name, source);
    const publication = await this.local.publishTrack(
      track,
      new lk.TrackPublishOptions({ source: lk.TrackSource.SOURCE_CAMERA })
    );
    return {
      name,
      pushFrame: (frame: VideoFrame) =>
        source.captureFrame(new lk.VideoFrame(frame.data, frame.width, frame.height, lk.VideoBufferType.RGBA)),
      stop: async () => {
        if (publication.sid) await this.local.unpublishTrack(publication.sid);
      },
    };
  }

  private remoteVideo(track: LiveKit.RemoteTrack, from: string, name: string): RemoteVideo {
    const { lk } = this;
    return {
      from,
      name,
      async *frames(): AsyncIterable<VideoFrame> {
        // Stopping the loop early cancels the native stream.
        const reader = new lk.VideoStream(track).getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return;
            const rgba = value.frame.convert(lk.VideoBufferType.RGBA);
            yield { width: rgba.width, height: rgba.height, format: "rgba", data: rgba.data };
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      },
      attach() {
        throw new DroidHubError("unsupported", "attach() plays video in a browser; in Node, read frames().");
      },
    };
  }
}
