import type * as LiveKit from "@livekit/rtc-node";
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
    await room.connect(grant.transport.url, grant.transport.token, {
      autoSubscribe: grant.can.includes("video.receive"),
      dynacast: false,
    });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room: ${String(err)}`);
  }
  connection.collectSubscribed();
  return connection;
});

class NodeConnection implements RoomConnection {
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
    private readonly lk: LK,
    private readonly room: LiveKit.Room,
    grant: ConnectionGrant
  ) {
    this.roomId = grant.room.id;
    this.identity = grant.identity;
    this.can = grant.can;
    const E = lk.RoomEvent;

    room.on(E.ParticipantConnected, (p) => this.events.emit("participant.joined", this.toParticipant(p)));
    room.on(E.ParticipantDisconnected, (p) => this.events.emit("participant.left", this.toParticipant(p)));
    room.on(E.Disconnected, (reason) => this.events.emit("disconnected", String(reason)));
    // A newcomer's first messages can arrive before the room announces it
    // (about 2 s), and rtc-node then can't say who sent them: `from` is null.
    room.on(E.DataReceived, (payload, participant, _kind, topic) => {
      const message = dataMessage(topic ?? "", participant?.identity ?? null, payload);
      this.messages.emit(message.topic, message);
      this.messages.emit("*", message);
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.TrackKind.KIND_VIDEO) this.addVideo(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication, participant) => {
      const key = publication.sid ?? participant.identity;
      const video = this.remote.get(key);
      if (!video) return;
      this.remote.delete(key);
      this.videos.emit("ended", video);
    });

    this.video = {
      publish: (input) => this.publishVideo(input, grant.video ?? "main"),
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

  private get local(): LiveKit.LocalParticipant {
    const local = this.room.localParticipant;
    if (!local) throw new DroidHubError("not_connected", "This connection has ended.");
    return local;
  }

  private async send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void> {
    requireCapability(this.can, "data.publish");
    await this.local.publishData(toBytes(payload), {
      reliable: options?.reliable ?? true,
      topic,
      destination_identities: options?.to,
    });
  }

  private async publishVideo(input: FrameSource | MediaTrackLike, name: string): Promise<LocalVideo> {
    requireCapability(this.can, "video.publish");
    if (!("width" in input) || !("height" in input)) {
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
