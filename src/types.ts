/** What a connection to a room may do. Everyone in a room receives its data. */
export type Capability = "video.publish" | "video.receive" | "data.publish";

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
  createdAt: Timestamp;
  updatedAt: Timestamp;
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
  /** Every connection made with the key gets this identity; null lets the app choose. */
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

export interface Member {
  userId: string;
  name: string;
  email: string;
  role: string;
  joinedAt: Timestamp;
}

export interface WebhookEndpoint {
  id: string;
  url: string;
  enabled: boolean;
  createdAt: Timestamp;
}

/** A signed event POSTed to a webhook endpoint. */
export interface WebhookEvent<T = Record<string, unknown>> {
  id: string;
  type: string;
  createdAt: Timestamp;
  data: T;
}

/** What it takes to join a room: the transport to use and its credentials. */
export interface ConnectionGrant {
  transport: { kind: string; url: string; token: string };
  room: { id: string };
  identity: string;
  can: Capability[];
  /** The name this connection's video is published under, when it may publish video. */
  video: string | null;
  /** Join before this; once joined, the connection lasts until it ends. */
  expiresAt: Timestamp;
}

export interface ConnectOptions {
  /** Required with an API key. With a stream key, the key's fixed identity wins. */
  identity?: string;
  /** Narrow what this connection may do; defaults to everything the key allows. */
  can?: Capability[];
  /** The name this connection's video is published under ("main" by default). */
  video?: string;
  /** Display name other participants see. */
  name?: string;
}
