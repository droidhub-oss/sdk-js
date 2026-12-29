import type { ConnectionState, DataMessage, Failsafe, FailsafeOptions, FailsafeReason, FailsafeState, Participant } from "./connection.js";
import { DroidHubError } from "./errors.js";
import { Hub } from "./hub.js";
import type { PauseState } from "./types.js";

const DEFAULT_TIMEOUT_MS = 500;

/** What a failsafe watches: the connection's link, the room's pause, its events and its incoming data. */
export interface FailsafeSource {
  readonly state: ConnectionState;
  readonly paused: PauseState | null;
  readonly events: Hub<unknown>;
  /** Sees every data message (RPC aside) before the app's handlers do. */
  watchInput(handler: (message: DataMessage) => void): () => void;
}

/**
 * Says when a device should stop moving. Input (data on the watched topics)
 * makes it active; it stops once per stop, for the first of: no input for
 * timeoutMs, the sender leaving, the room being paused, the link dropping.
 * Input that arrives while connected and not paused makes it active again.
 */
export class DeviceFailsafe implements Failsafe {
  state: FailsafeState = "idle";
  reason: FailsafeReason | null = null;

  private readonly hub = new Hub<FailsafeReason | undefined>();
  private readonly timeoutMs: number;
  private readonly topics: Set<string> | null;
  private readonly offs: Array<() => void>;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Who sent the input that's keeping it active; null when a server sent it. */
  private sender: string | null = null;
  private closed = false;

  constructor(
    private readonly source: FailsafeSource,
    options: FailsafeOptions = {}
  ) {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
      throw new DroidHubError("invalid_request", "failsafe timeoutMs must be a number of milliseconds, 0 or more.");
    }
    if (options.topics !== undefined && (!Array.isArray(options.topics) || options.topics.some((t) => typeof t !== "string"))) {
      throw new DroidHubError("invalid_request", "failsafe topics must be a list of topic names.");
    }
    this.timeoutMs = timeoutMs;
    this.topics = options.topics && !options.topics.includes("*") ? new Set(options.topics) : null;

    this.offs = [
      source.watchInput((message) => {
        if (!this.topics || this.topics.has(message.topic)) this.input(message.from);
      }),
      source.events.on("paused", (paused) => {
        if (paused) this.stop("paused");
      }),
      source.events.on("reconnecting", () => this.stop("reconnecting")),
      source.events.on("disconnected", () => {
        this.stop("disconnected");
        this.close();
      }),
      source.events.on("participant.left", (participant) => {
        if (this.sender !== null && (participant as Participant).identity === this.sender) this.stop("sender_left");
      }),
    ];

    // Already unsafe: start stopped, and say so once the caller has had a chance to listen.
    const initial: FailsafeReason | null =
      source.state === "disconnected" ? "disconnected" : source.state === "reconnecting" ? "reconnecting" : source.paused ? "paused" : null;
    if (initial) {
      this.state = "stopped";
      this.reason = initial;
      queueMicrotask(() => {
        if (!this.closed && this.state === "stopped" && this.reason === initial) this.hub.emit("stop", initial);
      });
      if (initial === "disconnected") this.close();
    }
  }

  on(event: "stop", handler: (reason: FailsafeReason) => void): () => void;
  on(event: "resume", handler: () => void): () => void;
  on(event: "stop" | "resume", handler: (reason: never) => void): () => void {
    return this.hub.on(event, handler as (value: FailsafeReason | undefined) => void);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.timer);
    for (const off of this.offs) off();
  }

  private input(from: string | null): void {
    if (this.closed) return;
    // Nothing moves while the link is down or the room is paused, whatever arrives.
    if (this.source.state !== "connected" || this.source.paused) return;
    this.sender = from;
    clearTimeout(this.timer);
    if (this.timeoutMs > 0) this.timer = setTimeout(() => this.stop("timeout"), this.timeoutMs);
    if (this.state === "active") return;
    const resumed = this.state === "stopped";
    this.state = "active";
    this.reason = null;
    if (resumed) this.hub.emit("resume", undefined);
  }

  private stop(reason: FailsafeReason): void {
    if (this.closed || this.state === "stopped") return;
    // Silence and a sender leaving only matter once input has started; the pause and the link always do.
    if ((reason === "timeout" || reason === "sender_left") && this.state !== "active") return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.sender = null;
    this.state = "stopped";
    this.reason = reason;
    this.hub.emit("stop", reason);
  }
}
