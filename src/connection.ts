import type { Capability, ConnectionGrant } from "./types.js";

/** Someone else in the room. */
export interface Participant {
  identity: string;
  name?: string;
  /** What their connection may do, when the platform knows. */
  can: Capability[];
  /** The name their video is published under, if they publish video. */
  video: string | null;
}

/** A data message received in a room. */
export interface DataMessage {
  topic: string;
  /**
   * Sender's identity. Null when it can't be told: in Node, for what a
   * newcomer sends in its first moments, before the room has announced it.
   */
  from: string | null;
  bytes: Uint8Array;
  text(): string;
  json<T = unknown>(): T;
}

export interface SendOptions {
  /**
   * Reliable messages arrive in order and are retried; lossy ones are
   * faster and may drop, which suits a stream of positions. Default: true.
   */
  reliable?: boolean;
  /** Only these identities receive it. Default: everyone in the room. */
  to?: string[];
}

/** One video frame: tightly packed RGBA bytes, 4 per pixel. */
export interface VideoFrame {
  width: number;
  height: number;
  format: "rgba";
  data: Uint8Array;
}

/** In Node, publish raw frames: say how big they are, then push them. */
export interface FrameSource {
  width: number;
  height: number;
}

/** A browser MediaStreamTrack (a camera, a screen capture, a canvas). */
export interface MediaTrackLike {
  readonly kind: string;
  stop(): void;
}

/** A browser <video> element, or anything with a srcObject. */
export interface MediaElementLike {
  srcObject: unknown;
}

/** The video this connection publishes. */
export interface LocalVideo {
  readonly name: string;
  /** Node: send one frame. Frames go out as fast as you push them. */
  pushFrame(frame: VideoFrame): void;
  stop(): Promise<void>;
}

/** Someone else's video, received in this room. */
export interface RemoteVideo {
  /** Identity of the connection publishing it. */
  readonly from: string;
  readonly name: string;
  /** Node: the frames as they arrive, in RGBA. */
  frames(): AsyncIterable<VideoFrame>;
  /** Browser: play it in a <video> element. */
  attach(element: MediaElementLike): void;
  /** Browser: the underlying MediaStreamTrack. */
  readonly track?: MediaTrackLike;
}

type Off = () => void;

/** A live connection to a room. */
export interface RoomConnection {
  readonly roomId: string;
  readonly identity: string;
  readonly can: readonly Capability[];
  /** Everyone else in the room right now. */
  participants(): Participant[];

  readonly video: {
    /** Publish this connection's video: a FrameSource in Node, a MediaStreamTrack in a browser. */
    publish(input: FrameSource | MediaTrackLike): Promise<LocalVideo>;
    /** Video received so far that's still being published. Needs video.receive. */
    streams(): RemoteVideo[];
    on(event: "stream" | "ended", handler: (video: RemoteVideo) => void): Off;
  };

  readonly data: {
    /** Send on a topic. Needs data.publish. */
    send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void>;
    /** Receive one topic, or every topic with "*". */
    on(topic: string, handler: (message: DataMessage) => void): Off;
  };

  on(event: "participant.joined" | "participant.left", handler: (participant: Participant) => void): Off;
  on(event: "disconnected", handler: (reason: string) => void): Off;

  disconnect(): Promise<void>;
}

/** Turns a grant into a live connection. One per transport kind (LiveKit today). */
export type TransportAdapter = (grant: ConnectionGrant) => Promise<RoomConnection>;

const adapters = new Map<string, TransportAdapter>();

/** Called by each runtime's entry point (node, browser). */
export function registerTransport(kind: string, adapter: TransportAdapter): void {
  adapters.set(kind, adapter);
}

export function transportFor(kind: string): TransportAdapter | undefined {
  return adapters.get(kind);
}
