import { createRequire } from "node:module";
import type * as LiveKit from "@livekit/rtc-node";
import {
  DroidHubError,
  audioPlan,
  grantedCan,
  mediaEndReason,
  registerTransport,
  requireCapability,
  videoNameFrom,
  videoPlan,
  type AudioFormat,
  type AudioFrame,
  type AudioPlan,
  type AudioPublishOptions,
  type ConnectionCore,
  type FrameSource,
  type LocalAudio,
  type LocalVideo,
  type MediaGrant,
  type MediaSession,
  type MediaTrackLike,
  type RemoteAudio,
  type RemoteVideo,
  type RoomConnection,
  type VideoFrame,
  type VideoPlan,
  type VideoPublishOptions,
} from "@droidhub/sdk/internal";

/**
 * Video and audio over LiveKit (WebRTC) from Node, through
 * @livekit/rtc-node. Its native library loads with the first connection that
 * has media, so an app that only manages rooms or sends data never loads it.
 */

type LK = typeof LiveKit;

/** Named in a variable, and marked for bundlers to leave alone: the native module is never bundled. */
const RTC_NODE = "@livekit/rtc-node";

/**
 * rtc-node logs at debug level, as JSON on stdout, unless NODE_ENV is
 * production. It doesn't export its logger, so this reaches the module it
 * loaded (same file, same instance) and sets the level: "warn", or
 * DROIDHUB_RTC_LOG_LEVEL ("debug" to see everything). Never fails a connect.
 */
function quietLiveKit(): void {
  try {
    // Its ESM entry re-exports the CommonJS build, whose modules share require's cache.
    const { log } = createRequire(import.meta.resolve(RTC_NODE))("./log.cjs") as { log?: { level: string } };
    if (log) log.level = process.env.DROIDHUB_RTC_LOG_LEVEL || "warn";
  } catch {
    // A different layout in some rtc-node version: keep its default.
  }
}

async function loadLiveKit(): Promise<LK> {
  try {
    const lk = (await import(/* webpackIgnore: true */ /* @vite-ignore */ RTC_NODE)) as LK;
    quietLiveKit();
    return lk;
  } catch (err) {
    const notInstalled =
      (err as { code?: string })?.code === "ERR_MODULE_NOT_FOUND" || /Cannot find (module|package)/.test(String(err));
    throw new DroidHubError(
      "missing_dependency",
      notInstalled
        ? "@livekit/rtc-node is missing. Reinstall @droidhub/sdk-node: npm install @droidhub/sdk-node"
        : `@livekit/rtc-node didn't load on this platform: ${String(err)}`
    );
  }
}

registerTransport("livekit", async (grant, core) => joinMedia(await loadLiveKit(), grant, core));

/** Join a room's media with this @livekit/rtc-node module (the tests hand in a stand-in). */
export async function joinMedia(lk: LK, grant: MediaGrant, core: ConnectionCore): Promise<MediaSession> {
  const room = new lk.Room();
  // Listen before joining: tracks already in the room are subscribed as the
  // join completes, and their events would be missed otherwise.
  const session = new NodeMedia(lk, room, grant, core);
  try {
    // The session subscribes to each kind it may receive (subscriptions()),
    // and follows its capabilities when they change.
    await room.connect(grant.transport.url, grant.transport.token, { autoSubscribe: false, dynacast: false });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room's video and audio: ${String(err)}`);
  }
  session.joined();
  return session;
}

class NodeMedia implements MediaSession {
  readonly video: RoomConnection["video"];
  readonly audio: RoomConnection["audio"];

  private readonly remote = new Map<string, RemoteVideo>();
  private readonly sounds = new Map<string, RemoteAudio>();

  constructor(
    private readonly lk: LK,
    private readonly room: LiveKit.Room,
    grant: MediaGrant,
    private readonly core: ConnectionCore
  ) {
    const E = lk.RoomEvent;

    room.on(E.ParticipantMetadataChanged, (metadata, p) => {
      if (p.identity === core.identity) this.allowed(metadata);
    });
    room.on(E.Reconnecting, () => core.linkState("media", "reconnecting"));
    room.on(E.Reconnected, () => core.linkState("media", "connected"));
    room.on(E.Disconnected, (reason) => core.end(mediaEndReason(reason)));
    room.on(E.TrackPublished, (publication) => {
      if (this.wants(publication.kind)) publication.setSubscribed(true);
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.TrackKind.KIND_VIDEO) this.addVideo(track, publication, participant);
      else if (track.kind === lk.TrackKind.KIND_AUDIO) this.addAudio(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication, participant) => {
      const key = publication.sid ?? participant.identity;
      const video = this.remote.get(key);
      if (video) {
        this.remote.delete(key);
        core.videos.emit("ended", video);
      }
      const sound = this.sounds.get(key);
      if (sound) {
        this.sounds.delete(key);
        core.audios.emit("ended", sound);
      }
    });
    core.events.on("capabilities", () => this.subscriptions());

    this.video = {
      publish: (input, options) => this.publishVideo(input, grant.video ?? "main", options),
      streams: () => [...this.remote.values()],
      on: (event, handler) => core.videos.on(event, handler),
    };
    this.audio = {
      publish: (input, options) => this.publishAudio(input, options),
      streams: () => [...this.sounds.values()],
      blocked: false,
      unblock: async () => {},
      on: (event: string, handler: (value: never) => void) =>
        core.audios.on(event, handler as (value: RemoteAudio | boolean) => void),
    };
  }

  /** What the media server lets this connection do, which rtc-node only shows in its metadata. */
  private allowed(metadata: string | undefined): void {
    const can = grantedCan(metadata);
    if (can) this.core.mediaAllows((capability) => can.includes(capability));
  }

  /** Whether this connection takes a track of this kind. */
  private wants(kind: LiveKit.TrackKind | undefined): boolean {
    const { KIND_VIDEO, KIND_AUDIO } = this.lk.TrackKind;
    if (kind === KIND_VIDEO) return this.core.can.includes("video.receive");
    if (kind === KIND_AUDIO) return this.core.can.includes("audio.receive");
    return false;
  }

  /** Subscribe to every track of a kind this connection may receive, and only those. */
  private subscriptions(): void {
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        const wanted = this.wants(publication.kind);
        if (wanted !== !!publication.track) publication.setSubscribed(wanted);
      }
    }
  }

  /** The join finished: subscribe, and pick up anything already subscribed. */
  joined(): void {
    this.allowed(this.room.localParticipant?.metadata);
    this.subscriptions();
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        const track = publication.track;
        if (track && track.kind === this.lk.TrackKind.KIND_VIDEO) {
          this.addVideo(track as LiveKit.RemoteTrack, publication, participant);
        } else if (track && track.kind === this.lk.TrackKind.KIND_AUDIO) {
          this.addAudio(track as LiveKit.RemoteTrack, publication, participant);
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
    const name = videoNameFrom(participant.metadata) ?? publication.name ?? "main";
    const video = this.remoteVideo(track, participant.identity, name);
    this.remote.set(key, video);
    this.core.videos.emit("stream", video);
  }

  private addAudio(
    track: LiveKit.RemoteTrack,
    publication: LiveKit.RemoteTrackPublication,
    participant: LiveKit.RemoteParticipant
  ): void {
    const key = publication.sid ?? participant.identity;
    if (this.sounds.has(key)) return;
    const { lk } = this;
    const sound: RemoteAudio = {
      from: participant.identity,
      async *frames(format?: Partial<AudioFormat>): AsyncIterable<AudioFrame> {
        // Stopping the loop early cancels the native stream.
        const reader = new lk.AudioStream(track, format?.sampleRate ?? 48000, format?.channels ?? 1).getReader();
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return;
            yield { sampleRate: value.sampleRate, channels: value.channels, samples: value.data };
          }
        } finally {
          await reader.cancel().catch(() => {});
        }
      },
      attach() {
        throw new DroidHubError("unsupported", "attach() plays sound in a browser; in Node, read frames().");
      },
    };
    this.sounds.set(key, sound);
    this.core.audios.emit("stream", sound);
  }

  private async publishAudio(
    input: AudioFormat | MediaTrackLike | "microphone",
    options?: AudioPublishOptions
  ): Promise<LocalAudio> {
    requireCapability(this.core.can, "audio.publish");
    if (typeof input === "string" || !("sampleRate" in input) || !("channels" in input)) {
      throw new DroidHubError(
        "invalid_request",
        "In Node, publish raw sound: audio.publish({ sampleRate, channels }), then pushFrame() for each frame."
      );
    }
    const plan = audioPlan(this.core.media?.audio, options);
    const { lk } = this;
    const { sampleRate, channels } = input;
    const source = new lk.AudioSource(sampleRate, channels);
    const track = lk.LocalAudioTrack.createAudioTrack("audio", source);
    const publication = await this.local.publishTrack(track, audioPublishOptions(lk, plan));
    let muted = false;
    return {
      get muted() {
        return muted;
      },
      pushFrame: async (frame: AudioFrame) => {
        if (frame.sampleRate !== sampleRate || frame.channels !== channels) {
          throw new DroidHubError(
            "invalid_request",
            `This audio was published as ${sampleRate} Hz, ${channels} channel(s); push frames in that format.`
          );
        }
        if (muted) return;
        await source.captureFrame(
          new lk.AudioFrame(frame.samples, sampleRate, channels, Math.floor(frame.samples.length / channels))
        );
      },
      mute: async () => {
        muted = true;
        source.clearQueue();
      },
      unmute: async () => {
        muted = false;
      },
      stop: async () => {
        if (publication.sid) await this.local.unpublishTrack(publication.sid);
        await source.close().catch(() => {});
      },
    };
  }

  async disconnect(): Promise<void> {
    await this.room.disconnect();
  }

  private get local(): LiveKit.LocalParticipant {
    const local = this.room.localParticipant;
    if (!local) throw new DroidHubError("not_connected", "This connection has ended.");
    return local;
  }

  private async publishVideo(
    input: FrameSource | MediaTrackLike | "camera" | "screen",
    name: string,
    options?: VideoPublishOptions
  ): Promise<LocalVideo> {
    requireCapability(this.core.can, "video.publish");
    if (typeof input === "string" || !("width" in input) || !("height" in input)) {
      throw new DroidHubError(
        "invalid_request",
        "In Node, publish frames: video.publish({ width, height }), then pushFrame() for each frame."
      );
    }
    const plan = videoPlan(this.core.media?.video, options);
    const { lk } = this;
    const source = new lk.VideoSource(input.width, input.height);
    const track = lk.LocalVideoTrack.createVideoTrack(name, source);
    const publication = await this.local.publishTrack(track, videoPublishOptions(lk, plan));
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

/* ------------------------------------------- the room's settings, applied */

/**
 * rtc-node's DegradationPreference (its enum isn't exported): what to keep
 * when bandwidth drops.
 */
const DEGRADATION: Record<NonNullable<VideoPlan["priority"]>, number> = {
  balanced: 0, // BALANCED
  framerate: 1, // MAINTAIN_FRAMERATE
  resolution: 2, // MAINTAIN_RESOLUTION
};

/** The frame rate the encoder caps at when only a bitrate is known. */
const DEFAULT_MAX_FRAMERATE = 30;

/**
 * Publish options for video. rtc-node encodes at the size frames are pushed
 * at, so the plan's width and height don't apply here; the encoder caps at
 * its bitrate and framerate.
 */
export function videoPublishOptions(lk: LK, plan: VideoPlan): LiveKit.TrackPublishOptions {
  const codecs = {
    h264: lk.VideoCodec.H264,
    vp8: lk.VideoCodec.VP8,
    vp9: lk.VideoCodec.VP9,
    av1: lk.VideoCodec.AV1,
  } as const;
  return new lk.TrackPublishOptions({
    source: lk.TrackSource.SOURCE_CAMERA,
    ...(plan.maxBitrateKbps !== undefined
      ? {
          videoEncoding: {
            maxBitrate: BigInt(Math.round(plan.maxBitrateKbps * 1000)),
            maxFramerate: plan.framerate ?? DEFAULT_MAX_FRAMERATE,
          },
        }
      : {}),
    ...(plan.codec ? { videoCodec: codecs[plan.codec] } : {}),
    ...(plan.simulcast !== undefined ? { simulcast: plan.simulcast } : {}),
    ...(plan.priority ? { degradationPreference: DEGRADATION[plan.priority] } : {}),
  });
}

/** Publish options for audio. Capture processing (echo cancellation and the rest) is the browser's: Node sends what it's given. */
export function audioPublishOptions(lk: LK, plan: AudioPlan): LiveKit.TrackPublishOptions {
  return new lk.TrackPublishOptions({
    source: lk.TrackSource.SOURCE_MICROPHONE,
    ...(plan.maxBitrateKbps !== undefined
      ? { audioEncoding: { maxBitrate: BigInt(Math.round(plan.maxBitrateKbps * 1000)) } }
      : {}),
    ...(plan.dtx !== undefined ? { dtx: plan.dtx } : {}),
  });
}
