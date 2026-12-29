import type * as LiveKit from "livekit-client";
import type {
  AudioFormat,
  AudioPublishOptions,
  FrameSource,
  LocalAudio,
  LocalVideo,
  MediaElementLike,
  MediaTrackLike,
  RemoteAudio,
  RemoteVideo,
  RoomConnection,
  VideoFrame,
  VideoPublishOptions,
} from "../connection.js";
import { DroidHubError } from "../errors.js";
import { audioPlan, videoPlan, type AudioPlan, type VideoPlan } from "../media.js";
import { registerTransport, type MediaGrant, type MediaSession } from "../room.js";
import { mediaEndReason, permits, requireCapability, videoNameFrom, type ConnectionCore, type MediaPermission } from "./shared.js";

/**
 * Video and audio over LiveKit (WebRTC) in the browser, through
 * livekit-client (a dependency of this package). Loaded only when a
 * connection has media, so bundlers split it out of an app that never does.
 */

type LK = typeof LiveKit;

async function loadLiveKit(): Promise<LK> {
  try {
    return await import("livekit-client");
  } catch {
    throw new DroidHubError(
      "missing_dependency",
      "livekit-client didn't load. Reinstall @droidhub/sdk: npm install @droidhub/sdk"
    );
  }
}

registerTransport("livekit", async (grant, core) => joinMedia(await loadLiveKit(), grant, core));

/** Join a room's media with this livekit-client module (the tests hand in a stand-in). */
export async function joinMedia(lk: LK, grant: MediaGrant, core: ConnectionCore): Promise<MediaSession> {
  // Small video elements pull small video. Tracks the app hands in stay the
  // app's: unpublishing (ours or the server's) never stops them.
  const room = new lk.Room({ adaptiveStream: true, stopLocalTrackOnUnpublish: false });
  // Listen before joining: tracks already in the room are subscribed while
  // connect() runs, and their events would be missed otherwise.
  const session = new BrowserMedia(lk, room, grant, core);
  try {
    // The session subscribes to each kind it may receive (subscriptions()),
    // and follows its capabilities when they change.
    await room.connect(grant.transport.url, grant.transport.token, { autoSubscribe: false });
  } catch (err) {
    throw new DroidHubError("connect_failed", `Couldn't join the room's video and audio: ${String(err)}`);
  }
  session.joined();
  return session;
}

class BrowserMedia implements MediaSession {
  readonly video: RoomConnection["video"];
  readonly audio: RoomConnection["audio"];

  private readonly remote = new Map<string, RemoteVideo>();
  private readonly sounds = new Map<string, RemoteAudio>();
  /** Tracks the SDK captured itself ("camera", "screen", "microphone"), by publication: it stops them. */
  private readonly captured = new Map<string, MediaStreamTrack>();

  constructor(
    lk: LK,
    private readonly room: LiveKit.Room,
    grant: MediaGrant,
    private readonly core: ConnectionCore
  ) {
    const E = lk.RoomEvent;

    room.on(E.ParticipantPermissionsChanged, (_previous, p) => {
      if (p.identity === core.identity) this.permission();
    });
    room.on(E.Reconnecting, () => core.linkState("media", "reconnecting"));
    room.on(E.Reconnected, () => core.linkState("media", "connected"));
    room.on(E.Disconnected, (reason) => core.end(mediaEndReason(reason)));
    room.on(E.TrackPublished, (publication) => {
      if (this.wants(publication.kind)) publication.setSubscribed(true);
    });
    room.on(E.TrackSubscribed, (track, publication, participant) => {
      if (track.kind === lk.Track.Kind.Video) this.addVideo(track, publication, participant);
      else if (track.kind === lk.Track.Kind.Audio) this.addAudio(track, publication, participant);
    });
    room.on(E.TrackUnsubscribed, (_track, publication) => {
      const video = this.remote.get(publication.trackSid);
      if (video) {
        this.remote.delete(publication.trackSid);
        core.videos.emit("ended", video);
      }
      const sound = this.sounds.get(publication.trackSid);
      if (sound) {
        this.sounds.delete(publication.trackSid);
        core.audios.emit("ended", sound);
      }
    });
    // Unpublished, by us or by the server (taking a capability away): release
    // the camera or microphone if the SDK opened it.
    room.on(E.LocalTrackUnpublished, (publication) => {
      const track = this.captured.get(publication.trackSid);
      if (!track) return;
      this.captured.delete(publication.trackSid);
      track.stop();
    });
    // Browsers hold sound back until the user interacts with the page.
    room.on(E.AudioPlaybackStatusChanged, (playing: boolean) => core.audios.emit("blocked", !playing));
    core.events.on("capabilities", () => this.subscriptions());

    this.video = {
      publish: (input, options) => this.publishVideo(lk, input, grant.video ?? "main", options),
      streams: () => [...this.remote.values()],
      on: (event, handler) => core.videos.on(event, handler),
    };
    this.audio = {
      publish: (input, options) => this.publishAudio(lk, input, options),
      streams: () => [...this.sounds.values()],
      get blocked() {
        return !room.canPlaybackAudio;
      },
      unblock: () => room.startAudio(),
      on: (event: string, handler: (value: never) => void) =>
        core.audios.on(event, handler as (value: RemoteAudio | boolean) => void),
    };
  }

  /** What the media server lets this connection do changed. */
  private permission(): void {
    const permission = permissionOf(this.room.localParticipant);
    if (permission) this.core.mediaAllows((capability) => permits(permission, capability));
  }

  /** Whether this connection takes a track of this kind. */
  private wants(kind: string): boolean {
    if (kind === "video") return this.core.can.includes("video.receive");
    if (kind === "audio") return this.core.can.includes("audio.receive");
    return false;
  }

  /** Subscribe to every track of a kind this connection may receive, and only those. */
  private subscriptions(): void {
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        const wanted = this.wants(publication.kind);
        if (wanted !== publication.isSubscribed) publication.setSubscribed(wanted);
      }
    }
  }

  /** The join finished: subscribe, and pick up anything already subscribed. */
  joined(): void {
    this.permission();
    this.subscriptions();
    for (const participant of this.room.remoteParticipants.values()) {
      for (const publication of participant.trackPublications.values()) {
        if (!publication.isSubscribed || !publication.track) continue;
        if (publication.kind === "video") this.addVideo(publication.track, publication, participant);
        else if (publication.kind === "audio") this.addAudio(publication.track, publication, participant);
      }
    }
  }

  private addAudio(
    track: LiveKit.RemoteTrack,
    publication: LiveKit.RemoteTrackPublication,
    participant: LiveKit.RemoteParticipant
  ): void {
    if (this.sounds.has(publication.trackSid)) return;
    const sound: RemoteAudio = {
      from: participant.identity,
      track: track.mediaStreamTrack,
      attach: ((element?: MediaElementLike) =>
        element ? track.attach(element as HTMLMediaElement) : track.attach()) as RemoteAudio["attach"],
      // eslint-disable-next-line require-yield
      async *frames() {
        throw new DroidHubError("unsupported", "frames() is for Node; in a browser, attach() the sound to an element.");
      },
    };
    this.sounds.set(publication.trackSid, sound);
    this.core.audios.emit("stream", sound);
  }

  private addVideo(
    track: LiveKit.RemoteTrack,
    publication: LiveKit.RemoteTrackPublication,
    participant: LiveKit.RemoteParticipant
  ): void {
    if (this.remote.has(publication.trackSid)) return;
    const name = videoNameFrom(participant.metadata) ?? publication.trackName ?? "main";
    const video = this.remoteVideo(track, participant.identity, name);
    this.remote.set(publication.trackSid, video);
    this.core.videos.emit("stream", video);
  }

  async disconnect(): Promise<void> {
    await this.room.disconnect();
  }

  private async publishAudio(
    lk: LK,
    input: AudioFormat | MediaTrackLike | "microphone",
    options?: AudioPublishOptions
  ): Promise<LocalAudio> {
    requireCapability(this.core.can, "audio.publish");
    const plan = audioPlan(this.core.media?.audio, options);
    // "microphone" asks the user for a track, which this audio then owns.
    const owned = input === "microphone" ? await captureTrack("microphone", audioConstraints(plan)) : null;
    const track = owned ?? input;
    if (typeof track === "string" || !("kind" in track) || track.kind !== "audio") {
      throw new DroidHubError(
        "invalid_request",
        'In a browser, publish an audio MediaStreamTrack, or "microphone" to ask the user for one.'
      );
    }
    let publication: LiveKit.LocalTrackPublication;
    try {
      publication = await this.room.localParticipant.publishTrack(
        track as MediaStreamTrack,
        audioPublishOptions(lk, plan)
      );
    } catch (err) {
      owned?.stop();
      throw err;
    }
    if (owned) this.captured.set(publication.trackSid, owned);
    return {
      get muted() {
        return publication.isMuted;
      },
      async pushFrame() {
        throw new DroidHubError("unsupported", "pushFrame() is for Node; in a browser, publish a MediaStreamTrack.");
      },
      mute: async () => {
        await publication.mute();
      },
      unmute: async () => {
        await publication.unmute();
      },
      stop: async () => {
        if (publication.track) await this.room.localParticipant.unpublishTrack(publication.track, false);
        owned?.stop();
      },
    };
  }

  private async publishVideo(
    lk: LK,
    input: FrameSource | MediaTrackLike | "camera" | "screen",
    name: string,
    options?: VideoPublishOptions
  ): Promise<LocalVideo> {
    requireCapability(this.core.can, "video.publish");
    const plan = videoPlan(this.core.media?.video, options);
    // "camera" and "screen" ask the user for a track, which this video then owns.
    const owned =
      input === "camera" || input === "screen" ? await captureTrack(input, videoConstraints(plan)) : null;
    const track = owned ?? input;
    if (typeof track === "string" || !("kind" in track) || track.kind !== "video") {
      throw new DroidHubError(
        "invalid_request",
        'In a browser, publish a video MediaStreamTrack (a camera, a screen capture or a canvas), or "camera" or "screen".'
      );
    }
    let publication: LiveKit.LocalTrackPublication;
    try {
      publication = await this.room.localParticipant.publishTrack(
        track as MediaStreamTrack,
        videoPublishOptions(lk, name, plan)
      );
    } catch (err) {
      owned?.stop();
      throw err;
    }
    if (owned) this.captured.set(publication.trackSid, owned);
    return {
      name,
      pushFrame() {
        throw new DroidHubError("unsupported", "pushFrame() is for Node; in a browser, publish a MediaStreamTrack.");
      },
      stop: async () => {
        if (publication.track) await this.room.localParticipant.unpublishTrack(publication.track, false);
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

/** The media server's current permission for a participant, as the core reads it. */
function permissionOf(participant: LiveKit.Participant): MediaPermission | undefined {
  const permission = participant.permissions;
  if (!permission) return undefined;
  const sources = permission.canPublishSources ?? [];
  return {
    canPublish: permission.canPublish,
    canSubscribe: permission.canSubscribe,
    // TrackSource: 1 camera, 2 microphone (protocol numbering).
    sources:
      sources.length === 0
        ? "all"
        : sources.map((s) => (Number(s) === 1 ? "camera" : Number(s) === 2 ? "microphone" : "other")),
  };
}

/* ------------------------------------------- the room's settings, applied */

/** What WebRTC calls each priority: what to keep when bandwidth drops. */
const DEGRADATION: Record<NonNullable<VideoPlan["priority"]>, RTCDegradationPreference> = {
  balanced: "balanced",
  framerate: "maintain-framerate",
  resolution: "maintain-resolution",
};

/** Capture constraints for "camera" and "screen": ideal values, so a device that can't is still used. */
export function videoConstraints(plan: VideoPlan): MediaTrackConstraints | true {
  const constraints: MediaTrackConstraints = {};
  if (plan.width !== undefined) constraints.width = { ideal: plan.width };
  if (plan.height !== undefined) constraints.height = { ideal: plan.height };
  if (plan.framerate !== undefined) constraints.frameRate = { ideal: plan.framerate };
  return Object.keys(constraints).length > 0 ? constraints : true;
}

/** Capture constraints for "microphone". */
export function audioConstraints(plan: AudioPlan): MediaTrackConstraints | true {
  const constraints: MediaTrackConstraints = {};
  if (plan.echoCancellation !== undefined) constraints.echoCancellation = plan.echoCancellation;
  if (plan.noiseSuppression !== undefined) constraints.noiseSuppression = plan.noiseSuppression;
  if (plan.autoGainControl !== undefined) constraints.autoGainControl = plan.autoGainControl;
  if (plan.stereo) constraints.channelCount = { ideal: 2 };
  return Object.keys(constraints).length > 0 ? constraints : true;
}

export function videoPublishOptions(lk: LK, name: string, plan: VideoPlan): LiveKit.TrackPublishOptions {
  const options: LiveKit.TrackPublishOptions = { source: lk.Track.Source.Camera, name };
  if (plan.maxBitrateKbps !== undefined) {
    options.videoEncoding = {
      maxBitrate: Math.round(plan.maxBitrateKbps * 1000),
      ...(plan.framerate !== undefined ? { maxFramerate: plan.framerate } : {}),
    };
  }
  if (plan.codec) options.videoCodec = plan.codec;
  if (plan.simulcast !== undefined) options.simulcast = plan.simulcast;
  if (plan.priority) options.degradationPreference = DEGRADATION[plan.priority];
  return options;
}

export function audioPublishOptions(lk: LK, plan: AudioPlan): LiveKit.TrackPublishOptions {
  const options: LiveKit.TrackPublishOptions = { source: lk.Track.Source.Microphone };
  if (plan.maxBitrateKbps !== undefined) options.audioPreset = { maxBitrate: Math.round(plan.maxBitrateKbps * 1000) };
  if (plan.dtx !== undefined) options.dtx = plan.dtx;
  return options;
}

/** A track from the user's camera, screen or microphone. */
async function captureTrack(
  source: "camera" | "screen" | "microphone",
  constraints: MediaTrackConstraints | true
): Promise<MediaStreamTrack> {
  const media = globalThis.navigator?.mediaDevices;
  if (!media) throw new DroidHubError("unsupported", `This page can't capture the ${source} (it needs a secure context).`);
  try {
    const stream =
      source === "camera"
        ? await media.getUserMedia({ video: constraints })
        : source === "microphone"
          ? await media.getUserMedia({ audio: constraints })
          : await media.getDisplayMedia({ video: constraints });
    const [track] = source === "microphone" ? stream.getAudioTracks() : stream.getVideoTracks();
    if (!track) throw new Error(`no ${source} track`);
    return track;
  } catch (err) {
    throw new DroidHubError("capture_failed", `Couldn't capture the ${source}: ${String(err)}`);
  }
}
