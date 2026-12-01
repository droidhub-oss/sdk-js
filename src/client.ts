import { transportFor, type RoomConnection } from "./connection.js";
import { DroidHubError } from "./errors.js";
import { request, toSeconds, type HttpOptions } from "./http.js";
import type {
  ApiKey,
  Capability,
  ConnectionGrant,
  ConnectOptions,
  HlsMode,
  Member,
  Org,
  Room,
  StreamKey,
  WebhookEndpoint,
  WebhookEvent,
} from "./types.js";

export interface DroidHubOptions {
  /** An API key (`dh_api_…`) or a stream key (`dh_sk_…`). Its permissions decide what works. */
  key: string;
  /** Default: https://platform.droidhub.cloud */
  baseUrl?: string;
  /** Your own fetch, if the runtime has none or you want to wrap it. */
  fetch?: typeof fetch;
}

/** One room, named by id. Nothing is fetched until you call a method. */
export interface RoomHandle {
  readonly id: string;
  get(): Promise<Room>;
  update(input: { name?: string; hls?: HlsMode }): Promise<Room>;
  delete(): Promise<void>;
  readonly keys: {
    /** Mint a stream key for this room. `streamKey` is returned once; hand it to the app that connects. */
    create(input: {
      can: Capability[];
      identity?: string;
      label?: string;
      /** Seconds, or "30m", "1h", "7d". Default: no expiry. */
      expiresIn?: number | string;
    }): Promise<{ key: StreamKey; streamKey: string }>;
    list(): Promise<StreamKey[]>;
  };
  /** The grant to join, without joining: for handing to another process or transport. */
  grant(options?: ConnectOptions): Promise<ConnectionGrant>;
  /** Join the room. */
  connect(options?: ConnectOptions): Promise<RoomConnection>;
}

export interface Rooms {
  (id: string): RoomHandle;
  create(input: { name: string; hls?: HlsMode }): Promise<Room>;
  list(): Promise<Room[]>;
}

const DEFAULT_BASE_URL = "https://platform.droidhub.cloud";

/**
 * The DroidHub client. Give it either kind of key: an API key acts for its
 * organisation within its permissions; a stream key acts only inside the
 * room it was minted for.
 *
 *   const dh = new DroidHub({ key: process.env.DROIDHUB_KEY });
 *   const room = await dh.room.create({ name: "Support session" });
 *   const conn = await dh.room(room.id).connect({ identity: "host", can: ["video.publish"] });
 */
export class DroidHub {
  readonly room: Rooms;
  readonly keys: {
    /** Revoke a stream key: whoever is connected with it is disconnected, and it can't connect again. */
    revoke(keyId: string): Promise<{ key: StreamKey; disconnected: number }>;
  };
  readonly org: {
    get(): Promise<Org>;
    readonly keys: {
      list(): Promise<ApiKey[]>;
      /** Create an API key holding no more than the calling key does. `apiKey` is returned once. */
      create(input: { name: string; permissions: Record<string, string[]> }): Promise<{ key: ApiKey; apiKey: string }>;
      delete(keyId: string): Promise<void>;
    };
    readonly members: { list(): Promise<Member[]> };
    readonly webhooks: {
      list(): Promise<WebhookEndpoint[]>;
      /** Register an endpoint. Its signing `secret` is returned once. */
      create(url: string): Promise<WebhookEndpoint & { secret: string }>;
      delete(endpointId: string): Promise<void>;
    };
  };

  constructor(options: DroidHubOptions) {
    if (!options?.key || !/^dh_(api|sk)_/.test(options.key)) {
      throw new DroidHubError("invalid_key", "Pass an API key (dh_api_…) or a stream key (dh_sk_…).");
    }
    const runtimeFetch = options.fetch ?? globalThis.fetch;
    if (!runtimeFetch) throw new DroidHubError("unsupported", "No fetch in this runtime: pass options.fetch.");
    const http: HttpOptions = {
      key: options.key,
      baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      fetch: runtimeFetch.bind(globalThis),
    };

    const room = ((id: string) => roomHandle(http, id)) as Rooms;
    room.create = async (input) => (await request<{ room: Room }>(http, "POST", "/rooms", input)).room;
    room.list = async () => (await request<{ rooms: Room[] }>(http, "GET", "/rooms")).rooms;
    this.room = room;

    this.keys = {
      revoke: (keyId) => request(http, "DELETE", `/keys/${encodeURIComponent(keyId)}`),
    };

    this.org = {
      get: async () => (await request<{ org: Org }>(http, "GET", "/org")).org,
      keys: {
        list: async () => (await request<{ keys: ApiKey[] }>(http, "GET", "/org/keys")).keys,
        create: (input) => request(http, "POST", "/org/keys", input),
        delete: async (keyId) => {
          await request(http, "DELETE", `/org/keys/${encodeURIComponent(keyId)}`);
        },
      },
      members: {
        list: async () => (await request<{ members: Member[] }>(http, "GET", "/org/members")).members,
      },
      webhooks: {
        list: async () => (await request<{ endpoints: WebhookEndpoint[] }>(http, "GET", "/org/webhooks")).endpoints,
        create: async (url) =>
          (await request<{ endpoint: WebhookEndpoint & { secret: string } }>(http, "POST", "/org/webhooks", { url }))
            .endpoint,
        delete: async (endpointId) => {
          await request(http, "DELETE", `/org/webhooks/${encodeURIComponent(endpointId)}`);
        },
      },
    };
  }

  /**
   * Check a webhook delivery and return its event. Pass the raw request body
   * (before any JSON parsing), the X-DroidHub-Signature header and the
   * endpoint's secret. Throws DroidHubError("invalid_signature") if it doesn't match.
   */
  static async verifyWebhook<T = Record<string, unknown>>(
    rawBody: string,
    signature: string | null | undefined,
    secret: string
  ): Promise<WebhookEvent<T>> {
    if (!signature) throw new DroidHubError("invalid_signature", "Missing X-DroidHub-Signature.", 401);
    const encoder = new TextEncoder();
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(rawBody)));
    const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    const given = signature.trim().toLowerCase();
    let diff = expected.length ^ given.length;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
    if (diff !== 0) throw new DroidHubError("invalid_signature", "The signature doesn't match this secret.", 401);
    return JSON.parse(rawBody) as WebhookEvent<T>;
  }
}

function roomHandle(http: HttpOptions, id: string): RoomHandle {
  const path = `/rooms/${encodeURIComponent(id)}`;
  const grant = (options: ConnectOptions = {}) =>
    request<ConnectionGrant>(http, "POST", `${path}/connect`, options);
  return {
    id,
    get: async () => (await request<{ room: Room }>(http, "GET", path)).room,
    update: async (input) => (await request<{ room: Room }>(http, "PATCH", path, input)).room,
    delete: async () => {
      await request(http, "DELETE", path);
    },
    keys: {
      create: (input) =>
        request(http, "POST", `${path}/keys`, {
          ...input,
          expiresIn: input.expiresIn === undefined ? undefined : toSeconds(input.expiresIn),
        }),
      list: async () => (await request<{ keys: StreamKey[] }>(http, "GET", `${path}/keys`)).keys,
    },
    grant,
    connect: async (options) => {
      const granted = await grant(options);
      const adapter = transportFor(granted.transport.kind);
      if (!adapter) {
        throw new DroidHubError(
          "unsupported_transport",
          `This version of @droidhub/sdk can't connect over "${granted.transport.kind}". Update it.`
        );
      }
      return adapter(granted);
    },
  };
}
