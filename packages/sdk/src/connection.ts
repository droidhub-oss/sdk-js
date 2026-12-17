import type {
  AudioQuality,
  Capability,
  ConnectionGrant,
  EstopState,
  GrantMedia,
  VideoCodec,
  VideoPriority,
  VideoResolution,
} from "./types.js";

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
   * Sender's identity. Null when a server sent it through the API
   * (`room.data.send`), or when it can't be told: in Node, for what a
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

/** An <audio> element where the DOM types are loaded, MediaElementLike elsewhere. */
export type AudioElementLike = typeof globalThis extends { HTMLAudioElement: { prototype: infer T } }
  ? T
  : MediaElementLike;

/**
 * How one video.publish() call publishes, over the room's settings
 * (`conn.media`). Leave a field out to keep the room's.
 */
export interface VideoPublishOptions {
  /** Browser: the size "camera" and "screen" capture at. Node sends frames at the size you push. */
  resolution?: VideoResolution;
  /** Frames per second: what "camera" and "screen" capture at, and the most the encoder sends. */
  framerate?: number;
  /** Changing resolution or framerate without this scales the room's bitrate with them. */
  maxBitrateKbps?: number;
  /** "auto" leaves it to the publisher (VP8). */
  codec?: VideoCodec;
  /** Send several layers so each viewer gets what its link carries. */
  simulcast?: boolean;
  /** What to keep when bandwidth drops: some of both, the framerate, or the resolution. */
  priority?: VideoPriority;
}

/**
 * How one audio.publish() call publishes, over the room's settings
 * (`conn.media`). Leave a field out to keep the room's.
 */
export interface AudioPublishOptions {
  /** Sets the bitrate: speech 24 kbps, music 48, music_stereo 64, studio 128. */
  quality?: AudioQuality;
  /** Send almost nothing during silence. */
  dtx?: boolean;
  /** Browser "microphone" capture only: Node sends the sound it's given. */
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
}

/** The connection's link to the room. */
export type ConnectionState = "connected" | "reconnecting" | "disconnected";

export interface RpcCallOptions {
  /** How long to wait for the answer. Default: 10000 ms. */
  timeoutMs?: number;
}

/** Who's calling an RPC method. */
export interface RpcContext {
  from: string;
}

/**
 * Answers one RPC method. Return a JSON-serialisable value (or a promise of
 * one); throw to fail the call. A DroidHubError's code reaches the caller.
 */
export type RpcHandler = (payload: any, context: RpcContext) => unknown | Promise<unknown>; // eslint-disable-line @typescript-eslint/no-explicit-any

/** One chunk of sound: 16-bit PCM, interleaved when there are several channels. */
export interface AudioFrame {
  sampleRate: number;
  channels: number;
  /** channels × samples-per-channel values. */
  samples: Int16Array;
}

/** In Node, publish raw sound: say its format, then push frames in it. */
export interface AudioFormat {
  sampleRate: number;
  channels: number;
}

/** The sound this connection publishes. */
export interface LocalAudio {
  /**
   * Node: send one frame, in the format given at publish. Resolves once it's
   * queued: await it to pace a file or a generator at real time.
   */
  pushFrame(frame: AudioFrame): Promise<void>;
  /** Stop sending sound without unpublishing. In Node, frames pushed meanwhile are dropped. */
  mute(): Promise<void>;
  unmute(): Promise<void>;
  readonly muted: boolean;
  stop(): Promise<void>;
}

/** Someone else's sound, received in this room. */
export interface RemoteAudio {
  /** Identity of the connection publishing it. */
  readonly from: string;
  /** Node: the sound as it arrives, as 16-bit PCM. Default: 48000 Hz, mono. */
  frames(format?: Partial<AudioFormat>): AsyncIterable<AudioFrame>;
  /**
   * Browser: play it through an <audio> element. Without one, an element is
   * made and returned: add it to the page.
   */
  attach<E extends MediaElementLike>(element: E): E;
  attach(): AudioElementLike;
  /** Browser: the underlying MediaStreamTrack. */
  readonly track?: MediaTrackLike;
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

/**
 * Why a device should stop: no input for `timeoutMs`, the connection that was
 * sending it left, the room's e-stop, or this connection's link dropping or
 * ending.
 */
export type FailsafeReason = "timeout" | "sender_left" | "estop" | "reconnecting" | "disconnected";

/** "idle" until the first input, "active" while input arrives, "stopped" from a stop until input comes back. */
export type FailsafeState = "idle" | "active" | "stopped";

export interface FailsafeOptions {
  /** Topics whose messages count as input. Default: every topic. */
  topics?: string[];
  /**
   * Stop when no input arrives for this long. Senders keep a device moving by
   * sending at least this often, repeating the last command when nothing
   * changed. 0 turns the timer off. Default: 500 ms.
   */
  timeoutMs?: number;
}

/** Tells a device when to stop moving, and when input is back. */
export interface Failsafe {
  readonly state: FailsafeState;
  /** Why it stopped, while it's stopped. */
  readonly reason: FailsafeReason | null;
  /**
   * Stop the actuators. Fires once per stop: on silence or the sender leaving
   * while active, and on the e-stop or the link dropping at any time. If the
   * room is already e-stopped when the failsafe is made, it fires right away.
   */
  on(event: "stop", handler: (reason: FailsafeReason) => void): Off;
  /** Input arrived again after a stop, with the link up and no e-stop. */
  on(event: "resume", handler: () => void): Off;
  /** Stop watching. A disconnect closes it too. */
  close(): void;
}

/** A live connection to a room. */
export interface RoomConnection {
  readonly roomId: string;
  readonly identity: string;
  /**
   * What this connection may do now. It follows changes your server makes
   * with `room.participants.update()`; the "capabilities" event says when.
   */
  readonly can: readonly Capability[];
  readonly state: ConnectionState;
  /** The room's e-stop while it's latched: nobody can send data until it's cleared. */
  readonly estop: EstopState | null;
  /**
   * How the room asks connections to publish, from its settings. publish()
   * applies it; per-call options override it. Null with servers that don't
   * send it: publishing then uses the transport's defaults.
   */
  readonly media: GrantMedia | null;
  /** Everyone else in the room right now. */
  participants(): Participant[];

  readonly video: {
    /**
     * Publish this connection's video: a FrameSource in Node; in a browser a
     * MediaStreamTrack, or "camera" or "screen" to ask the user for one.
     * Publishes the way the room's settings say; `options` override them.
     */
    publish(input: FrameSource | MediaTrackLike | "camera" | "screen", options?: VideoPublishOptions): Promise<LocalVideo>;
    /** Video received so far that's still being published. Needs video.receive. */
    streams(): RemoteVideo[];
    on(event: "stream" | "ended", handler: (video: RemoteVideo) => void): Off;
  };

  readonly audio: {
    /**
     * Publish this connection's sound: an AudioFormat in Node, then
     * pushFrame(); in a browser "microphone" to ask the user, or an audio
     * MediaStreamTrack. Needs audio.publish. Publishes the way the room's
     * settings say; `options` override them.
     */
    publish(input: AudioFormat | MediaTrackLike | "microphone", options?: AudioPublishOptions): Promise<LocalAudio>;
    /** Sound received so far that's still being published. Needs audio.receive. */
    streams(): RemoteAudio[];
    /**
     * Browser: true while the page may not play sound yet. Browsers wait for
     * the user to interact; call unblock() from a click. Always false in Node.
     */
    readonly blocked: boolean;
    unblock(): Promise<void>;
    on(event: "stream" | "ended", handler: (audio: RemoteAudio) => void): Off;
    on(event: "blocked", handler: (blocked: boolean) => void): Off;
  };

  readonly data: {
    /** Send on a topic. Needs data.publish, and fails while the room is e-stopped. */
    send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void>;
    /** Receive one topic, or every topic with "*". */
    on(topic: string, handler: (message: DataMessage) => void): Off;
  };

  /**
   * Request and response over the room's data channel: call a method on
   * another connection and await its answer. Both sides need data.publish.
   * Payloads are JSON.
   */
  readonly rpc: {
    /** Call `method` on the connection named `identity`. Fails with rpc_timeout if it doesn't answer. */
    call<T = unknown>(identity: string, method: string, payload?: unknown, options?: RpcCallOptions): Promise<T>;
    /** Answer `method` for anyone who calls it. One handler per method; a new one replaces the old. */
    handle(method: string, handler: RpcHandler): Off;
  };

  /**
   * For devices: say when to stop moving. Data on `topics` is input; the
   * failsafe stops after `timeoutMs` without any, when its sender leaves, on
   * the e-stop and when the link drops. Messages still reach your handlers:
   * check `state === "active"` to ignore input while stopped.
   */
  failsafe(options?: FailsafeOptions): Failsafe;

  on(
    event: "participant.joined" | "participant.left" | "participant.updated",
    handler: (participant: Participant) => void
  ): Off;
  /** This connection's `can` changed. */
  on(event: "capabilities", handler: (can: readonly Capability[]) => void): Off;
  /** The e-stop was latched (a state) or cleared (null). */
  on(event: "estop", handler: (estop: EstopState | null) => void): Off;
  /** The link dropped and is being restored, or was. */
  on(event: "reconnecting" | "reconnected", handler: () => void): Off;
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
