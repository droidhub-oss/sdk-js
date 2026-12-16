import type { AudioPublishOptions, VideoPublishOptions } from "./connection.js";
import { DroidHubError } from "./errors.js";
import type { AudioQuality, GrantMedia, VideoCodec, VideoPriority, VideoResolution } from "./types.js";

/**
 * How a connection publishes: the room's settings from its grant, with the
 * options of one publish() call over them. Both transports turn these plans
 * into their own capture constraints and publish options. A field left
 * undefined isn't set, which is how servers without media settings behave.
 */

/** Landscape size of each resolution; a portrait source swaps them. */
const RESOLUTION_SIZE: Record<VideoResolution, { width: number; height: number }> = {
  "360p": { width: 640, height: 360 },
  "480p": { width: 854, height: 480 },
  "540p": { width: 960, height: 540 },
  "720p": { width: 1280, height: 720 },
  "1080p": { width: 1920, height: 1080 },
  "1440p": { width: 2560, height: 1440 },
  "2160p": { width: 3840, height: 2160 },
};

/** Kbps at 30 fps for each resolution: the platform's "auto" bitrate. */
const VIDEO_KBPS_30: Record<VideoResolution, number> = {
  "360p": 450,
  "480p": 600,
  "540p": 800,
  "720p": 1_700,
  "1080p": 3_000,
  "1440p": 5_000,
  "2160p": 8_000,
};

const AUDIO_QUALITY_KBPS: Record<AudioQuality, number> = {
  speech: 24,
  music: 48,
  music_stereo: 64,
  studio: 128,
};

const CODECS: readonly VideoCodec[] = ["auto", "h264", "vp8", "vp9", "av1"];
const PRIORITIES: readonly VideoPriority[] = ["balanced", "framerate", "resolution"];

/** What the platform uses when nothing says otherwise. */
const DEFAULT_RESOLUTION: VideoResolution = "720p";
const DEFAULT_FRAMERATE = 30;

function framerateFactor(fps: number): number {
  return fps >= 60 ? 1.5 : fps >= 30 ? 1 : fps >= 24 ? 0.85 : 0.6;
}

/** The platform's "auto" bitrate, or undefined for a resolution this version doesn't know. */
function autoKbps(resolution: string, framerate: number): number | undefined {
  const base = VIDEO_KBPS_30[resolution as VideoResolution];
  return base === undefined ? undefined : Math.round(base * framerateFactor(framerate));
}

export interface VideoPlan {
  /** The size to capture at (browser "camera" and "screen"). */
  width?: number;
  height?: number;
  framerate?: number;
  maxBitrateKbps?: number;
  /** Undefined for "auto": the publisher's default codec. */
  codec?: Exclude<VideoCodec, "auto">;
  simulcast?: boolean;
  priority?: VideoPriority;
}

export interface AudioPlan {
  maxBitrateKbps?: number;
  /** Ask the microphone for two channels. */
  stereo?: boolean;
  dtx?: boolean;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

const invalid = (message: string) => new DroidHubError("invalid_request", message);

function positive(value: number | undefined, field: string): void {
  if (value !== undefined && !(typeof value === "number" && Number.isFinite(value) && value > 0)) {
    throw invalid(`${field}: use a number above 0.`);
  }
}

function oneOf<T extends string>(value: T | undefined, choices: readonly T[], field: string): void {
  if (value !== undefined && !choices.includes(value)) {
    throw invalid(`${field}: use one of ${choices.join(", ")}.`);
  }
}

/**
 * The video plan for one publish. Changing the resolution or framerate
 * without `maxBitrateKbps` scales the bitrate with it, so a room's own
 * bitrate keeps its proportion and "auto" stays "auto".
 */
export function videoPlan(grant: GrantMedia["video"] | undefined, options: VideoPublishOptions = {}): VideoPlan {
  oneOf(options.resolution, Object.keys(RESOLUTION_SIZE) as VideoResolution[], "resolution");
  oneOf(options.codec, CODECS, "codec");
  oneOf(options.priority, PRIORITIES, "priority");
  positive(options.framerate, "framerate");
  positive(options.maxBitrateKbps, "maxBitrateKbps");

  const resolution = options.resolution ?? grant?.resolution;
  const size = options.resolution
    ? RESOLUTION_SIZE[options.resolution]
    : grant
      ? { width: grant.width, height: grant.height }
      : undefined;
  const framerate = options.framerate ?? grant?.framerate;

  let maxBitrateKbps = options.maxBitrateKbps ?? grant?.maxBitrateKbps;
  if (options.maxBitrateKbps === undefined && (options.resolution !== undefined || options.framerate !== undefined)) {
    const target = autoKbps(resolution ?? DEFAULT_RESOLUTION, framerate ?? DEFAULT_FRAMERATE);
    const before = grant ? autoKbps(grant.resolution, grant.framerate) : undefined;
    if (target !== undefined) {
      maxBitrateKbps = grant && before ? Math.round((grant.maxBitrateKbps * target) / before) : target;
    }
  }

  const codec = options.codec ?? grant?.codec;
  return {
    width: size?.width,
    height: size?.height,
    framerate,
    maxBitrateKbps,
    codec: codec && codec !== "auto" ? codec : undefined,
    simulcast: options.simulcast ?? grant?.simulcast,
    priority: options.priority ?? grant?.priority,
  };
}

/** The audio plan for one publish. */
export function audioPlan(grant: GrantMedia["audio"] | undefined, options: AudioPublishOptions = {}): AudioPlan {
  oneOf(options.quality, Object.keys(AUDIO_QUALITY_KBPS) as AudioQuality[], "quality");
  const quality = options.quality ?? grant?.quality;
  return {
    maxBitrateKbps: options.quality ? AUDIO_QUALITY_KBPS[options.quality] : grant?.maxBitrateKbps,
    stereo: quality === undefined ? undefined : quality === "music_stereo" || quality === "studio",
    dtx: options.dtx ?? grant?.dtx,
    echoCancellation: options.echoCancellation ?? grant?.echoCancellation,
    noiseSuppression: options.noiseSuppression ?? grant?.noiseSuppression,
    autoGainControl: options.autoGainControl ?? grant?.autoGainControl,
  };
}
