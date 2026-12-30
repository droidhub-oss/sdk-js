import { DroidHubError } from "../errors.js";
import { DeviceFailsafe } from "../failsafe.js";
import { Hub } from "../hub.js";
import type {
  ConnectionState,
  DataMessage,
  Failsafe,
  FailsafeOptions,
  Participant,
  RemoteAudio,
  RemoteVideo,
  RpcCallOptions,
  RpcHandler,
  SendOptions,
} from "../connection.js";
import type { LinkSnapshot } from "../link.js";
import type { Capability, ConnectionGrant, GrantMedia, PauseState } from "../types.js";

export { Hub };

const decoder = new TextDecoder();
export function dataMessage(topic: string, from: string | null, bytes: Uint8Array): DataMessage {
  return {
    topic,
    from,
    bytes,
    text: () => decoder.decode(bytes),
    json: <T>() => JSON.parse(decoder.decode(bytes)) as T,
  };
}

function parseJson(text: string | undefined): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The capabilities in a participant's metadata on the media server; null when it doesn't say. */
export function grantedCan(metadata: string | undefined): Capability[] | null {
  const can = parseJson(metadata)?.can;
  return Array.isArray(can) ? can.filter((c): c is Capability => typeof c === "string") : null;
}

/** The name a participant's video goes by, from its metadata on the media server. */
export function videoNameFrom(metadata: string | undefined): string | null {
  const camera = parseJson(metadata)?.camera;
  return typeof camera === "string" ? camera : null;
}

export function requireCapability(can: readonly Capability[], needed: Capability): void {
  if (!can.includes(needed)) {
    throw new DroidHubError("insufficient_capability", `This connection can't ${needed}.`, 403);
  }
}

/* ------------------------------------------------------------------- RPC */

/** Reserved topic RPC travels on; "*" listeners don't see it. */
export const RPC_TOPIC = "dh.rpc";

/**
 * Topics starting with dh. are the platform's own (RPC, v1 heartbeats).
 * "*" listeners and failsafes never see them, and apps can't send on them:
 * a dh.* message must never count as a command.
 */
export const RESERVED_TOPIC_PREFIX = "dh.";
export const isReservedTopic = (topic: string) => topic.startsWith(RESERVED_TOPIC_PREFIX);
const DEFAULT_RPC_TIMEOUT_MS = 10_000;

type RpcRequest = { rpc: 1; kind: "req"; id: string; method: string; from: string; payload: unknown };
type RpcResponse =
  | { rpc: 1; kind: "res"; id: string; ok: true; payload: unknown }
  | { rpc: 1; kind: "res"; id: string; ok: false; error: { code: string; message: string } };

function randomId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

type Pending = {
  to: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

/**
 * Request/response on top of data messages, so it works over any transport:
 * a call goes to one identity on RPC_TOPIC and waits for the answer with the
 * same id.
 */
class Rpc {
  private readonly handlers = new Map<string, RpcHandler>();
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly self: string,
    private readonly send: (to: string, envelope: RpcRequest | RpcResponse) => Promise<void>
  ) {}

  handle(method: string, handler: RpcHandler): () => void {
    this.handlers.set(method, handler);
    return () => {
      if (this.handlers.get(method) === handler) this.handlers.delete(method);
    };
  }

  async call<T>(identity: string, method: string, payload: unknown, options?: RpcCallOptions): Promise<T> {
    const id = randomId();
    const timeoutMs = options?.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    const answer = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new DroidHubError("rpc_timeout", `${identity} didn't answer ${method} within ${timeoutMs} ms.`));
      }, timeoutMs);
      this.pending.set(id, { to: identity, resolve, reject, timer });
    });
    try {
      await this.send(identity, { rpc: 1, kind: "req", id, method, from: this.self, payload: payload ?? null });
    } catch (err) {
      const call = this.pending.get(id);
      if (call) clearTimeout(call.timer);
      this.pending.delete(id);
      throw err;
    }
    return answer as Promise<T>;
  }

  receive(message: DataMessage): void {
    let envelope: RpcRequest | RpcResponse;
    try {
      envelope = message.json();
    } catch {
      return;
    }
    if (envelope?.rpc !== 1 || typeof envelope.id !== "string") return;

    if (envelope.kind === "res") {
      const call = this.pending.get(envelope.id);
      // Only the connection that was called can answer, and only when the relay says it's them.
      if (!call || message.from === null || message.from !== call.to) return;
      this.pending.delete(envelope.id);
      clearTimeout(call.timer);
      if (envelope.ok) call.resolve(envelope.payload);
      else call.reject(new DroidHubError(envelope.error?.code ?? "rpc_error", envelope.error?.message ?? "The call failed."));
      return;
    }
    // The caller is who the relay says sent it, never what the request claims.
    if (envelope.kind === "req" && message.from) void this.answer(envelope, message.from);
  }

  private async answer(request: RpcRequest, from: string): Promise<void> {
    if (typeof from !== "string" || !from) return;
    let response: RpcResponse;
    const handler = this.handlers.get(request.method);
    if (!handler) {
      response = {
        rpc: 1,
        kind: "res",
        id: request.id,
        ok: false,
        error: { code: "rpc_unknown_method", message: `${this.self} doesn't handle ${request.method}.` },
      };
    } else {
      try {
        const result = await handler(request.payload, { from });
        response = { rpc: 1, kind: "res", id: request.id, ok: true, payload: result ?? null };
      } catch (err) {
        const code = err instanceof DroidHubError ? err.code : "rpc_error";
        const message = err instanceof Error ? err.message : String(err);
        response = { rpc: 1, kind: "res", id: request.id, ok: false, error: { code, message } };
      }
    }
    try {
      await this.send(from, response);
    } catch (err) {
      // Without data.publish (or while the room is paused) there's no way to answer: the caller times out.
      const code = err instanceof DroidHubError ? err.code : "rpc_error";
      if (code !== "payload_too_large" && code !== "rpc_error") return;
      // Too large, or not JSON: say so instead of leaving the caller to its timeout.
      const why = code === "rpc_error" ? "isn't JSON" : "is too large";
      const message = `The answer to ${request.method} ${why}. ${err instanceof Error ? err.message : ""}`.trim();
      await this.send(from, { rpc: 1, kind: "res", id: request.id, ok: false, error: { code, message } }).catch(() => {});
    }
  }

  close(): void {
    for (const call of this.pending.values()) {
      clearTimeout(call.timer);
      call.reject(new DroidHubError("not_connected", "The connection ended before the answer came."));
    }
    this.pending.clear();
  }
}

/* ---------------------------------------------------------- connection */

/** What the media server lets this connection do right now, when the transport can say. */
export type MediaPermission = {
  canPublish: boolean;
  /** Sources it may publish; "all" when the server doesn't narrow them. */
  sources: Array<"camera" | "microphone" | "other"> | "all";
  canSubscribe: boolean;
};

/** Whether the media server already allows a capability. Sending data isn't its business. */
export function permits(permission: MediaPermission, capability: Capability): boolean {
  const source = (name: "camera" | "microphone") =>
    permission.canPublish && (permission.sources === "all" || permission.sources.includes(name));
  switch (capability) {
    case "video.publish":
      return source("camera");
    case "audio.publish":
      return source("microphone");
    case "video.receive":
    case "audio.receive":
      return permission.canSubscribe;
    default:
      return true;
  }
}

/** Why a connection ended. */
export type EndReason = "client" | "superseded" | "removed" | "room_closed" | "server_shutdown" | "network";

/** The same, from LiveKit's DisconnectReason. */
export function mediaEndReason(reason: unknown): EndReason {
  switch (Number(reason ?? 0)) {
    case 1:
      return "client";
    case 2:
      return "superseded";
    case 3:
      return "server_shutdown";
    case 4:
      return "removed";
    case 5: // the room was deleted
    case 10: // or closed
      return "room_closed";
    default:
      return "network";
  }
}

const encoder = new TextEncoder();
const MAX_TOPIC = 128;
/** The most a message carries, in bytes. */
export const MAX_PAYLOAD = 15 * 1024;
/** Messages and comings and goings kept for an app that is still waiting for connect() to return. */
const MAX_WAITING = 1000;

/** The data link, as the core sends through it. */
export interface DataSender {
  readonly up: boolean;
  send(topic: string, payload: Uint8Array | string, options?: SendOptions): void;
}

/**
 * The state of one connection, whatever carries it: capabilities, who's in
 * the room, the pause, the link, events, data routing and RPC. The data link
 * feeds it, and so does the media session about video and audio.
 */
export class ConnectionCore {
  readonly roomId: string;
  readonly identity: string;
  /** How the room asks connections to publish; null from servers that don't say. */
  readonly media: GrantMedia | null;
  can: readonly Capability[];
  paused: PauseState | null = null;
  state: ConnectionState = "connected";

  readonly events = new Hub<unknown>();
  readonly messages = new Hub<DataMessage>();
  readonly videos = new Hub<RemoteVideo>();
  readonly audios = new Hub<RemoteAudio | boolean>();
  readonly rpc: { call: Rpc["call"]; handle: Rpc["handle"] };
  /** Called once when the connection ends, to let go of what carries it. */
  onEnd: () => Promise<void> = async () => {};
  /** Settles when that's done. */
  released: Promise<void> = Promise.resolve();

  private readonly rpcLayer: Rpc;
  private readonly inputWatchers = new Set<(message: DataMessage) => void>();
  /** Everyone else in the room; null until it's joined. */
  private roster: Map<string, Participant> | null = null;
  /** What the platform grants, and which of it the media server already allows. */
  private granted: readonly Capability[];
  private allowed: (capability: Capability) => boolean = () => true;
  /** What's down right now: the data link, the media session. */
  private readonly down = new Set<"data" | "media">();
  /** What happened before connect() returned, in order; null once it has. */
  private waiting: Array<() => void> | null = [];

  constructor(
    grant: ConnectionGrant,
    private readonly link: DataSender
  ) {
    this.roomId = grant.room.id;
    this.identity = grant.identity;
    this.media = grant.media ?? null;
    this.can = this.granted = grant.can;
    this.rpcLayer = new Rpc(grant.identity, async (to, envelope) =>
      this.sendAllowed(RPC_TOPIC, JSON.stringify(envelope), { to: [to], reliable: true })
    );
    this.rpc = {
      call: (identity, method, payload, options) => this.rpcLayer.call(identity, method, payload, options),
      handle: (method, handler) => this.rpcLayer.handle(method, handler),
    };
  }

  /* ---------------------------------------------------------- sending */

  /** Send on a topic, if this connection may right now. */
  async send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void> {
    if (isReservedTopic(topic)) {
      throw new DroidHubError("invalid_request", `Topics starting with ${RESERVED_TOPIC_PREFIX} are reserved.`);
    }
    this.sendAllowed(topic, payload, options);
  }

  /** The checks every send makes, reserved topics included (RPC's own). */
  private sendAllowed(topic: string, payload: Uint8Array | string, options?: SendOptions): void {
    if (this.state === "disconnected") throw new DroidHubError("not_connected", "This connection has ended.");
    if (!this.link.up) throw new DroidHubError("not_connected", "The link to the room is down. It's being restored.");
    requireCapability(this.can, "data.publish");
    if (this.paused) {
      throw new DroidHubError("room_paused", "The room is paused: nobody can send data until it's resumed.", 409);
    }
    if (typeof topic !== "string" || topic.length === 0 || topic.length > MAX_TOPIC) {
      throw new DroidHubError("invalid_request", `A topic is 1 to ${MAX_TOPIC} characters.`);
    }
    const size = typeof payload === "string" ? (payload.length > MAX_PAYLOAD ? payload.length : encoder.encode(payload).length) : payload.byteLength;
    if (size > MAX_PAYLOAD) {
      throw new DroidHubError("payload_too_large", `A message carries up to ${MAX_PAYLOAD} bytes.`, 413);
    }
    this.link.send(topic, payload, options);
  }

  /* -------------------------------------------------------- receiving */

  receive(message: DataMessage): void {
    if (this.waiting) {
      if (this.waiting.length < MAX_WAITING) this.waiting.push(() => this.receive(message));
      return;
    }
    if (message.topic === RPC_TOPIC) {
      this.rpcLayer.receive(message);
      return;
    }
    // Only a handler for that exact topic sees a reserved one: never "*", never a failsafe.
    if (isReservedTopic(message.topic)) {
      this.messages.emit(message.topic, message);
      return;
    }
    for (const watch of this.inputWatchers) watch(message);
    this.messages.emit(message.topic, message);
    this.messages.emit("*", message);
  }

  /** connect() has returned and the app had its chance to listen: hand over what came in meanwhile. */
  start(): void {
    const waiting = this.waiting ?? [];
    this.waiting = null;
    for (const tell of waiting) tell();
  }

  /** Sees every data message (RPC aside) before the app's handlers do. */
  watchInput(handler: (message: DataMessage) => void): () => void {
    this.inputWatchers.add(handler);
    return () => this.inputWatchers.delete(handler);
  }

  /** A failsafe on this connection's link, pause and input. */
  failsafe(options?: FailsafeOptions): Failsafe {
    return new DeviceFailsafe(this, options);
  }

  /* --------------------------------------------------------- the room */

  participants(): Participant[] {
    return [...(this.roster?.values() ?? [])];
  }

  /** The room as it is on joining, or on coming back: whatever changed meanwhile is announced. */
  joined(room: LinkSnapshot): void {
    const now = new Map(room.participants.map((p) => [p.identity, p]));
    const had = this.roster ?? now;
    this.roster = now;
    for (const p of had.values()) if (!now.has(p.identity)) this.tell("participant.left", p);
    for (const p of now.values()) {
      const before = had.get(p.identity);
      if (!before) this.tell("participant.joined", p);
      else if (JSON.stringify(before) !== JSON.stringify(p)) this.tell("participant.updated", p);
    }
    this.setPaused(room.paused);
    this.setGranted(room.can);
  }

  participant(change: "joined" | "left" | "updated", participant: Participant): void {
    this.roster ??= new Map();
    if (change === "left") this.roster.delete(participant.identity);
    else this.roster.set(participant.identity, participant);
    this.tell(`participant.${change}`, participant);
  }

  /** In order with the messages: a failsafe must see a command before it sees its sender leave. */
  private tell(event: string, participant: Participant): void {
    if (this.waiting) this.waiting.push(() => this.events.emit(event, participant));
    else this.events.emit(event, participant);
  }

  setPaused(paused: PauseState | null): void {
    if (paused?.at === this.paused?.at && paused?.reason === this.paused?.reason) return;
    this.paused = paused;
    this.events.emit("paused", paused);
  }

  /* ---------------------------------------------------- capabilities */

  /** What the platform lets this connection do changed. */
  setGranted(can: readonly Capability[]): void {
    this.granted = can;
    this.settleCan();
  }

  /**
   * What the media server allows changed. A capability counts once both
   * agree, so "capabilities" never announces something publish() would still
   * be refused; taking one away counts at once.
   */
  mediaAllows(allowed: (capability: Capability) => boolean): void {
    this.allowed = allowed;
    this.settleCan();
  }

  private settleCan(): void {
    const can = this.granted.filter((c) => c === "data.publish" || this.allowed(c));
    if (can.length === this.can.length && can.every((c) => this.can.includes(c))) return;
    this.can = can;
    this.events.emit("capabilities", can);
  }

  /* --------------------------------------------------------- the link */

  /** One of the two links went down or came back: the connection is up while both are. */
  linkState(which: "data" | "media", state: "connected" | "reconnecting"): void {
    if (this.state === "disconnected") return;
    if (state === "connected") this.down.delete(which);
    else this.down.add(which);
    const now = this.down.size === 0 ? "connected" : "reconnecting";
    if (now === this.state) return;
    this.state = now;
    this.events.emit(now === "connected" ? "reconnected" : "reconnecting", undefined);
  }

  /** The connection is over, both links with it. */
  end(reason: EndReason): void {
    if (this.state === "disconnected") return;
    this.state = "disconnected";
    this.released = this.onEnd().catch(() => {});
    this.rpcLayer.close();
    this.events.emit("disconnected", reason);
  }
}
