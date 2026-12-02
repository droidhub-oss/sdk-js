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
  /** Latched: nobody in the room can send data until it's cleared. */
  estop: EstopState | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/** A latched e-stop. */
export interface EstopState {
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
  joinedAt: Timestamp;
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
  createdAt: Timestamp;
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
  /** Sent by `dh.org.webhooks.test()`. */
  "webhook.test": { endpointId: string };
}

export type WebhookEventType = keyof WebhookEventMap;

/** Any event DroidHub sends: narrow it by `type`. */
export type DroidHubWebhookEvent = {
  [K in WebhookEventType]: WebhookEvent<WebhookEventMap[K], K>;
}[WebhookEventType];

/** What it takes to join a room: the transport to use and its credentials. */
export interface ConnectionGrant {
  transport: { kind: string; url: string; token: string };
  room: { id: string };
  identity: string;
  can: Capability[];
  /** The name this connection's video is published under, when it may publish video. */
  video: string | null;
  /** Join before this (never later than the stream key's expiry); once joined, the connection lasts until it ends. */
  expiresAt: Timestamp;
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
