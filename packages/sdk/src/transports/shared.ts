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
import type { Capability, ConnectionGrant, EstopState, GrantMedia } from "../types.js";

export { Hub };

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export function toBytes(payload: Uint8Array | string): Uint8Array {
  return typeof payload === "string" ? encoder.encode(payload) : payload;
}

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

/** What the platform granted a connection, from its metadata; null when it doesn't say. */
export function grantedCan(metadata: string | undefined): Capability[] | null {
  const can = parseJson(metadata)?.can;
  return Array.isArray(can) ? can.filter((c): c is Capability => typeof c === "string") : null;
}

/** What the platform put in a participant's metadata. */
export function participantFrom(identity: string, name: string | undefined, metadata: string | undefined): Participant {
  const camera = parseJson(metadata)?.camera;
  return {
    identity,
    name: name || undefined,
    can: grantedCan(metadata) ?? [],
    video: typeof camera === "string" ? camera : null,
  };
}

/** The version of the room's state (`droidhub.v` in its metadata) this SDK reads. */
export const ROOM_STATE_VERSION = 1;

/**
 * The e-stop the platform keeps in the room's metadata. A room state whose
 * version this SDK doesn't know can't say whether the room is e-stopped, so
 * it counts as e-stopped (fail safe). No version at all (an older server)
 * reads as usual.
 */
export function estopFrom(roomMetadata: string | undefined): EstopState | null {
  const state = parseJson(roomMetadata)?.droidhub;
  if (!state || typeof state !== "object") return null;
  const { v, estop } = state as { v?: unknown; estop?: { at?: unknown; reason?: unknown } | null };
  if ("v" in state && v !== ROOM_STATE_VERSION) {
    return { at: "", reason: `This SDK can't read the room's safety state (version ${JSON.stringify(v)}): update it.` };
  }
  if (!estop || typeof estop !== "object" || typeof estop.at !== "string") return null;
  return { at: estop.at, reason: typeof estop.reason === "string" ? estop.reason : null };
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
      // Only the connection that was called can answer, and only when the media server says it's them.
      if (!call || message.from === null || message.from !== call.to) return;
      this.pending.delete(envelope.id);
      clearTimeout(call.timer);
      if (envelope.ok) call.resolve(envelope.payload);
      else call.reject(new DroidHubError(envelope.error?.code ?? "rpc_error", envelope.error?.message ?? "The call failed."));
      return;
    }
    // The caller is who the media server says sent it, never what the request claims: a request
    // whose sender isn't known yet (a newcomer's first moments) goes unanswered and its caller times out.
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
    // Without data.publish (or while e-stopped) there's no way to answer: the caller times out.
    await this.send(from, response).catch(() => {});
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

/** Whether the media server already allows a capability. data.publish isn't checked: an e-stop withholds it. */
function permits(permission: MediaPermission, capability: Capability): boolean {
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

/**
 * What every transport's connection keeps the same way: its capabilities,
 * the room's e-stop, the link state, events, data routing and RPC. The
 * transport feeds it what its media server reports and supplies `sendData`.
 */
export class ConnectionCore {
  readonly roomId: string;
  readonly identity: string;
  /** How the room asks connections to publish; null from servers that don't say. */
  readonly media: GrantMedia | null;
  can: readonly Capability[];
  estop: EstopState | null = null;
  state: ConnectionState = "connected";

  readonly events = new Hub<unknown>();
  readonly messages = new Hub<DataMessage>();
  readonly videos = new Hub<RemoteVideo>();
  readonly audios = new Hub<RemoteAudio | boolean>();
  readonly rpc: { call: Rpc["call"]; handle: Rpc["handle"] };
  private readonly rpcLayer: Rpc;
  private readonly inputWatchers = new Set<(message: DataMessage) => void>();

  constructor(
    grant: ConnectionGrant,
    private readonly sendData: (topic: string, bytes: Uint8Array, options?: SendOptions) => Promise<void>
  ) {
    this.roomId = grant.room.id;
    this.identity = grant.identity;
    this.media = grant.media ?? null;
    this.can = grant.can;
    this.rpcLayer = new Rpc(grant.identity, (to, envelope) =>
      this.sendAllowed(RPC_TOPIC, JSON.stringify(envelope), { to: [to], reliable: true })
    );
    this.rpc = {
      call: (identity, method, payload, options) => this.rpcLayer.call(identity, method, payload, options),
      handle: (method, handler) => this.rpcLayer.handle(method, handler),
    };
  }

  /** Send on a topic, if this connection may right now. */
  async send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void> {
    if (isReservedTopic(topic)) {
      throw new DroidHubError("invalid_request", `Topics starting with ${RESERVED_TOPIC_PREFIX} are reserved.`);
    }
    await this.sendAllowed(topic, payload, options);
  }

  /** The checks every send makes, reserved topics included (RPC's own). */
  private async sendAllowed(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<void> {
    if (this.state === "disconnected") throw new DroidHubError("not_connected", "This connection has ended.");
    requireCapability(this.can, "data.publish");
    if (this.estop) {
      throw new DroidHubError("estopped", "The room is e-stopped: nobody can send data until it's cleared.", 409);
    }
    await this.sendData(topic, toBytes(payload), options);
  }

  receive(message: DataMessage): void {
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

  /** Sees every data message (RPC aside) before the app's handlers do. */
  watchInput(handler: (message: DataMessage) => void): () => void {
    this.inputWatchers.add(handler);
    return () => this.inputWatchers.delete(handler);
  }

  /** A failsafe on this connection's link, e-stop and input. */
  failsafe(options?: FailsafeOptions): Failsafe {
    return new DeviceFailsafe(this, options);
  }

  /**
   * This connection's grant (from its metadata) or its media permission
   * changed. A capability counts once the media server allows it too, so
   * "capabilities" never announces something publish() would still be
   * refused; taking one away counts at once.
   */
  ownGrant(metadata: string | undefined, permission?: MediaPermission): void {
    const granted = grantedCan(metadata);
    if (!granted) return;
    const can = permission ? granted.filter((c) => permits(permission, c)) : granted;
    if (can.length === this.can.length && can.every((c) => this.can.includes(c))) return;
    this.can = can;
    this.events.emit("capabilities", can);
  }

  roomMetadata(metadata: string | undefined, quiet = false): void {
    const estop = estopFrom(metadata);
    if (estop?.at === this.estop?.at && estop?.reason === this.estop?.reason) return;
    this.estop = estop;
    if (!quiet) this.events.emit("estop", estop);
  }

  link(state: ConnectionState, detail?: string): void {
    if (state === this.state) return;
    this.state = state;
    if (state === "reconnecting") this.events.emit("reconnecting", undefined);
    else if (state === "connected") this.events.emit("reconnected", undefined);
    else {
      this.rpcLayer.close();
      this.events.emit("disconnected", detail ?? "");
    }
  }
}
