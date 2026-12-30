/**
 * What a connection to a room may do. Everyone in a room receives its data.
 * Publishing is enforced per kind; receiving is one permission on the media
 * server, so video.receive and audio.receive choose what a connection takes
 * rather than wall video and audio off from each other.
 */
export type Capability = "video.publish" | "video.receive" | "audio.publish" | "audio.receive" | "data.publish";

/** Which video streams HLS records: none, the main one, or all of them. */
export type HlsMode = "off" | "main" | "all";

/** Timestamps are ISO 8601 strings, as the API sends them. */
export type Timestamp = string;

export interface Room {
  id: string;
  name: string;
  status: "offline" | "live" | "ended";
  hls: HlsMode;
  /** The main video stream's HLS playlist. */
  hlsPlaybackUrl: string | null;
  videoStreams: VideoStreamInfo[];
  /** Set while the room is paused: nobody in it can send data until it's resumed. */
  paused: PauseState | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** Since when a room is paused, and why. */
export interface PauseState {
  at: Timestamp;
  reason: string | null;
}

/** One live period of a room: from the first video stream connecting to the room closing. */
export interface RoomSession {
  id: string;
  startedAt: Timestamp;
  /** Null while it's live. */
  endedAt: Timestamp | null;
}

/** A connection to a room, as the API sees it. */
export interface RoomParticipant {
  identity: string;
  name: string | null;
  /** What it may do. For connections made outside API v2, what its permissions allow now. */
  can: Capability[];
  /** The name its video is published under, when it publishes video. */
  video: string | null;
  /** The stream key it connected with; null for an API key or the dashboard. */
  keyId: string | null;
  /** Whether it has video and audio. One that joined for data alone doesn't, and can't be given any. */
  media: boolean;
  /** What it publishes now. Servers before 0.6 send none. */
  tracks?: ParticipantTrack[];
  joinedAt: Timestamp;
}

/** A track a connection publishes, as the media server sees it. */
export interface ParticipantTrack {
  sid: string;
  kind: "video" | "audio";
  source: "camera" | "screen" | "microphone" | "screen_audio" | "unknown";
  muted: boolean;
  /** Lower-case codec name ("h264", "vp8", "opus"); null until negotiated. */
  codec: string | null;
  /** The largest size sent; null for audio. */
  width: number | null;
  height: number | null;
  /** Simulcast layers, largest first; empty for audio and one-layer video. */
  layers: { quality: "high" | "medium" | "low"; width: number; height: number; bitrateKbps: number | null }[];
}

/** A video stream published into a room, as the API reports it. */
export interface VideoStreamInfo {
  name: string;
  status: "live" | "offline";
  /** Identity of the connection publishing it. */
  identity: string;
  /** Whether HLS is recording it now. */
  recording: boolean;
  hlsPlaybackUrl: string | null;
  connectedAt: Timestamp;
  disconnectedAt: Timestamp | null;
}

export interface StreamKey {
  id: string;
  roomId: string;
  /** The key's first characters, to tell keys apart. */
  start: string;
  label: string | null;
  /** Every connection made with the key gets this identity; null gives each one a made-up guest identity. */
  identity: string | null;
  can: Capability[];
  expiresAt: Timestamp | null;
  revokedAt: Timestamp | null;
  createdAt: Timestamp;
}

export interface ApiKey {
  id: string;
  name: string | null;
  start: string | null;
  /** Null for keys created before scopes existed: full access. */
  permissions: Record<string, string[]> | null;
  enabled: boolean;
  /** A server key: no rate limit. */
  server: boolean;
  createdAt: Timestamp;
  lastUsedAt: Timestamp | null;
  expiresAt: Timestamp | null;
}

export interface Org {
  id: string;
  name: string;
  slug: string | null;
  createdAt: Timestamp;
}

export type MemberRole = "owner" | "admin" | "member";

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: MemberRole;
  joinedAt: Timestamp;
}

/** An invitation to join the organisation that hasn't been accepted yet. */
export interface Invitation {
  id: string;
  email: string;
  role: Exclude<MemberRole, "owner">;
  status: string;
  expiresAt: Timestamp;
  createdAt: Timestamp;
}

/** The key a client was made with, and what it can do. */
export type WhoAmI =
  | {
      kind: "api";
      orgId: string;
      keyId: string;
      name: string | null;
      /** Every scope it holds, counting the ones a v1 scope grants. */
      scopes: string[];
      /** A server key: no rate limit. */
      server: boolean;
      expiresAt: Timestamp | null;
    }
  | {
      kind: "stream";
      orgId: string;
      roomId: string;
      /** Null for a room's original v1 key. */
      keyId: string | null;
      /** The identity it connects as; null gives each connection a guest identity. */
      identity: string | null;
      can: Capability[];
      expiresAt: Timestamp | null;
    };

/** How an endpoint answered a test event. `status` is null when it couldn't be reached. */
export interface WebhookTestResult {
  ok: boolean;
  status: number | null;
  error: string | null;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  enabled: boolean;
  /**
   * The event types it receives. Null receives every type except the opt-in
   * ones (`participant.joined`, `participant.left`), which must be listed.
   */
  events: PlatformEventType[] | null;
  /** How its latest delivery went, null before the first. `webhooks.list()` reports it. */
  lastDelivery?: { ok: boolean; responseStatus: number | null; createdAt: Timestamp } | null;
  /** "failing" when DroidHub paused it after 24 hours of failed deliveries; null otherwise. */
  pausedReason?: "failing" | null;
  /** Since when every delivery has failed; null while deliveries get through. */
  failingSince?: Timestamp | null;
  /** Events in a row whose every attempt failed. */
  failedEvents?: number;
  createdAt: Timestamp;
}

/** One attempt to deliver an event to a webhook endpoint. Kept 30 days. */
export interface WebhookDelivery {
  id: string;
  eventId: string;
  eventType: WebhookEventType;
  /** 1 for the first attempt; a redelivery counts up. */
  attempt: number;
  /** The endpoint answered 2xx. */
  ok: boolean;
  /** The endpoint's HTTP status; null when it couldn't be reached. */
  responseStatus: number | null;
  error: string | null;
  durationMs: number;
  createdAt: Timestamp;
}

/** A delivery with the exact body that was sent. */
export interface WebhookDeliveryDetail extends WebhookDelivery {
  endpointId: string;
  /** The signed request body, as sent. */
  body: string;
}

/** A signed event POSTed to a webhook endpoint. */
export interface WebhookEvent<T = Record<string, unknown>, K extends string = string> {
  id: string;
  type: K;
  createdAt: Timestamp;
  data: T;
}

/**
 * What each webhook event carries. Events name rooms "streams" and video
 * streams "cameras": `streamId` is the room's id.
 */
export interface WebhookEventMap {
  /** The room went live: its first video stream connected. */
  "stream.live": { streamId: string; name: string };
  /** The main video stream's HLS playlist is ready. */
  "stream.hls_ready": { streamId: string; hlsPlaybackUrl: string };
  /** The room closed. `hlsPlaybackUrl` is the recording, if HLS was on. */
  "stream.ended": { streamId: string; hlsPlaybackUrl: string | null };
  /** The room was paused: nobody in it can send data. */
  "stream.paused": { streamId: string; reason: string | null; by: "api" | "dashboard" };
  "stream.resumed": { streamId: string };
  /** API v1's e-stop. */
  "stream.estopped": { streamId: string; reason: string | null; by: "api" | "dashboard" };
  "stream.estop_cleared": { streamId: string };
  "camera.connected": { streamId: string; camera: string; identity: string };
  "camera.disconnected": { streamId: string; camera: string; identity: string };
  "camera.hls_ready": { streamId: string; camera: string; hlsPlaybackUrl: string };
  /**
   * A video stream wasn't recorded: the organisation records as many HLS
   * streams as its plan allows, or HLS is at capacity. Send the room's `hls`
   * again to retry.
   */
  "camera.hls_refused": {
    streamId: string;
    camera: string;
    reason: "too_many_hls_streams" | "hls_capacity";
  };
  /** From API v1's controller assignment. */
  "controller.assigned": { streamId: string; identity: string; assignedBy: "api" | "dashboard" };
  "controller.revoked": {
    streamId: string;
    identity: string;
    reason: "api" | "dashboard" | "disconnected" | "timeout" | "estop";
  };
  /**
   * Someone connected to the room. Opt-in: an endpoint receives it only
   * when its `events` lists it.
   */
  "participant.joined": ParticipantEventData;
  /** Someone disconnected from the room. Opt-in, like `participant.joined`. */
  "participant.left": ParticipantEventData;
  /**
   * An endpoint was paused after every delivery to it failed for 24 hours
   * (20 events or more). Opt-in: sent to the organisation's other endpoints
   * whose `events` list it.
   */
  "webhook.paused": { endpointId: string; failingSince: Timestamp | null; failedEvents: number };
  /** Sent by `dh.org.webhooks.test()`. */
  "webhook.test": { endpointId: string };
}

/** What `participant.joined` and `participant.left` carry. */
export interface ParticipantEventData {
  streamId: string;
  identity: string;
  name: string | null;
  /** "camera" for a connection that publishes video, "peer" for any other. */
  kind: "camera" | "peer";
  /** What it may do, when it connected through API v2. */
  can?: Capability[];
}

export type WebhookEventType = keyof WebhookEventMap;

/** Every event type rooms emit: all of them but `webhook.test`. */
export type PlatformEventType = Exclude<WebhookEventType, "webhook.test">;

/** Any event DroidHub sends: narrow it by `type`. */
export type DroidHubWebhookEvent = {
  [K in WebhookEventType]: WebhookEvent<WebhookEventMap[K], K>;
}[WebhookEventType];

/** What it takes to join a room: where to connect, and the credentials. */
export interface ConnectionGrant {
  /** The WebSocket for messages, RPC, who's there and permissions. Null from a server that has none: this SDK can't join it. */
  data: { kind: string; url: string; token: string } | null;
  /** What carries video and audio. Null when `can` has neither. */
  transport: { kind: string; url: string; token: string } | null;
  room: { id: string };
  identity: string;
  can: Capability[];
  /** The name this connection's video is published under, when it may publish video. */
  video: string | null;
  /** Join before this (never later than the stream key's expiry); once joined, the connection lasts until it ends. */
  expiresAt: Timestamp;
  /** How to publish video and audio, from the room's settings. Servers before media settings send none. */
  media?: GrantMedia;
}

export interface ConnectOptions {
  /**
   * Required with an API key. A stream key connects as its fixed identity
   * (a different one fails with `identity_fixed`), or as a made-up guest
   * identity when it has none (passing one fails with `identity_not_allowed`).
   */
  identity?: string;
  /**
   * What this connection may do. An API key defaults to
   * `["video.receive", "audio.receive", "data.publish"]`: add
   * `"video.publish"` or `"audio.publish"` to publish. A stream key defaults
   * to everything it allows.
   */
  can?: Capability[];
  /** The name this connection's video is published under ("main" by default). */
  video?: string;
  /** Display name other participants see. */
  name?: string;
}

/* ------------------------------------------------------- media settings */

/** Publish resolution. Landscape sizes: 360p is 640×360, up to 2160p at 3840×2160. */
export type VideoResolution = "360p" | "480p" | "540p" | "720p" | "1080p" | "1440p" | "2160p";
export type Framerate = 15 | 24 | 30 | 60;
/** "auto" lets each publisher pick (browsers and Node send VP8 by default). */
export type VideoCodec = "auto" | "h264" | "vp8" | "vp9" | "av1";
/** What a publisher keeps when bandwidth drops: some of both, its framerate, or its resolution. */
export type VideoPriority = "balanced" | "framerate" | "resolution";
/** Opus bitrate: speech 24 kbps, music 48, music_stereo 64, studio 128. */
export type AudioQuality = "speech" | "music" | "music_stereo" | "studio";
export type HlsResolution = "480p" | "720p" | "1080p";
/** HLS runs about three segments behind live. */
export type HlsSegmentSeconds = 1 | 2 | 4 | 6;
export type HlsAudioKbps = 64 | 96 | 128 | 160;

/**
 * How connections publish, how HLS records, and how a room behaves. Rooms
 * inherit their organisation's settings, which inherit the platform defaults.
 */
export interface MediaSettings {
  video: {
    /** Default: "720p". */
    resolution: VideoResolution;
    /** Default: 30. */
    framerate: Framerate;
    /** 150 to 20000 kbps, or "auto" for the resolution and framerate's own. Default: "auto". */
    maxBitrateKbps: number | "auto";
    /** Default: "auto". */
    codec: VideoCodec;
    /** Publish several layers so each viewer gets what its link carries. Default: true. */
    simulcast: boolean;
    /** Default: "balanced". */
    priority: VideoPriority;
  };
  audio: {
    /** Default: "speech". */
    quality: AudioQuality;
    /** Send almost nothing during silence. Default: true. */
    dtx: boolean;
    /** Browser capture processing; Node sends what it's given. Default: true for all three. */
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
  };
  hls: {
    /** Default: "720p". */
    resolution: HlsResolution;
    /** Default: 30. */
    framerate: Framerate;
    /** 500 to 12000 kbps, or "auto". Default: "auto". */
    videoBitrateKbps: number | "auto";
    /** Default: 128. */
    audioBitrateKbps: HlsAudioKbps;
    /** Default: 1. */
    segmentSeconds: HlsSegmentSeconds;
  };
  room: {
    /** Connections one room takes at once (1 to 10000), or "unlimited". The plan's limits still apply. Default: "unlimited". */
    maxConnections: number | "unlimited";
    /** How long an empty room stays open before its session ends, 10 to 900. Default: 300. */
    emptyTimeoutSeconds: number;
  };
}

/** An organisation's settings: a room's, plus what new rooms start with. */
export interface OrgMediaSettings extends MediaSettings {
  newRooms: {
    /** What new API v2 rooms record to HLS when `room.create` doesn't say. Default: "off". */
    hls: HlsMode;
  };
}

/** A settings change: set fields, or set one to null to inherit it again. Fields left out don't change. */
export type SettingsPatch<T> = { [S in keyof T]?: { [F in keyof T[S]]?: T[S][F] | null } };
export type RoomSettingsPatch = SettingsPatch<MediaSettings>;
export type OrgSettingsPatch = SettingsPatch<OrgMediaSettings>;

/** Only the fields a layer set itself. */
export type SettingsOverrides<T> = { [S in keyof T]?: Partial<T[S]> };

export interface OrgSettings {
  /** The organisation's effective settings. */
  settings: OrgMediaSettings;
  /** What the organisation set itself; everything else is the platform default. */
  overrides: SettingsOverrides<OrgMediaSettings>;
}

export interface RoomSettings {
  /** The room's effective settings. */
  settings: MediaSettings;
  /** What the room set itself; everything else is its organisation's. */
  overrides: SettingsOverrides<MediaSettings>;
}

/**
 * What a connection grant carries so the SDK publishes the way the room is
 * set up: concrete numbers only, never "auto".
 */
export interface GrantMedia {
  video: {
    resolution: VideoResolution;
    width: number;
    height: number;
    framerate: Framerate;
    maxBitrateKbps: number;
    codec: VideoCodec;
    simulcast: boolean;
    priority: VideoPriority;
  };
  audio: {
    quality: AudioQuality;
    maxBitrateKbps: number;
    dtx: boolean;
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
  };
}

/* --------------------------------------------------------------- events */

/**
 * Something that happened in one of the organisation's rooms: the same
 * events webhooks deliver, kept 30 days. Narrow it by `type`.
 */
export type PlatformEvent = {
  [K in PlatformEventType]: {
    /** `evt_…`, the id its webhook delivery carries. */
    id: string;
    type: K;
    /** Null for events that aren't about one room. */
    roomId: string | null;
    data: WebhookEventMap[K];
    createdAt: Timestamp;
  };
}[PlatformEventType];

/** The event of one type, or of any type. */
export type PlatformEventOf<T extends PlatformEventType = PlatformEventType> = Extract<PlatformEvent, { type: T }>;

export interface EventListOptions<T extends PlatformEventType = PlatformEventType> {
  /** Only this room's events. */
  roomId?: string;
  /** Only events of this type: the events come back typed by it. */
  type?: T;
  /** Events older than this: a page's `next`, or an ISO 8601 time. */
  before?: string;
  /** Events per page, 1 to 200. Default: 50. */
  limit?: number;
}

export interface PageOptions {
  /** Older than this: a page's `next`, or an ISO 8601 time. */
  before?: string;
  /** Per page, 1 to 200. Default: 50. */
  limit?: number;
}

/** One page of events, newest first. Pass `next` as `before` for the next page; null on the last one. */
export interface EventPage<T extends PlatformEventType = PlatformEventType> {
  events: PlatformEventOf<T>[];
  next: string | null;
}

/** API requests per key per UTC day, as `dh.org.usage()` returns them. */
export interface ApiUsage {
  /** The first and last day counted, as YYYY-MM-DD. */
  from: string;
  to: string;
  /** One entry per key and day that had requests, oldest first. */
  usage: {
    date: string;
    keyKind: "api" | "stream";
    /** The API key or stream key id; `room:<id>` for a room's original (v1) key. */
    keyId: string;
    requests: number;
    /** Requests answered with a 4xx or 5xx. */
    errors: number;
  }[];
  total: { requests: number; errors: number };
}

/** What an audit entry can be filtered by. */
export type AuditCategory = "keys" | "webhooks" | "rooms" | "members" | "settings";

/** One administrative change: who changed what, and how. Kept a year. */
export interface AuditEntry {
  id: string;
  /** `<resource>.<verb>`: `api_key.created`, `member.role_changed`, `room.settings_updated`... */
  action: string;
  actor: { type: "user" | "api_key" | "stream_key" | "platform"; id: string | null; name: string | null };
  target: { type: string; id: string | null; name: string | null } | null;
  /** What changed: `changes` holds `{ field, from, to }` for updates. Never secrets. */
  data: Record<string, unknown>;
  createdAt: Timestamp;
}

/** One page of audit entries, newest first. Pass `next` as `before` for the next page; null on the last one. */
export interface AuditPage {
  entries: AuditEntry[];
  next: string | null;
}

/** One page of deliveries, newest first. Pass `next` as `before` for the next page; null on the last one. */
export interface WebhookDeliveryPage {
  deliveries: WebhookDelivery[];
  next: string | null;
}
