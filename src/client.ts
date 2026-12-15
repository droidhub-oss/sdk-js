import { transportFor, type RoomConnection, type SendOptions } from "./connection.js";
import { DroidHubError } from "./errors.js";
import { request, seg, toBase64, toSeconds, type HttpOptions } from "./http.js";
import type {
  ApiKey,
  Capability,
  ConnectionGrant,
  ConnectOptions,
  DroidHubWebhookEvent,
  EstopState,
  HlsMode,
  Invitation,
  Member,
  Org,
  Room,
  RoomParticipant,
  RoomSession,
  StreamKey,
  WebhookEndpoint,
  WebhookTestResult,
  WhoAmI,
} from "./types.js";

export interface DroidHubOptions {
  /** An API key (`dh_api_…`) or a stream key (`dh_sk_…`). Its permissions decide what works. */
  key: string;
  /** Default: https://platform.droidhub.cloud */
  baseUrl?: string;
  /** Your own fetch, if the runtime has none or you want to wrap it. */
  fetch?: typeof fetch;
  /**
   * Retries for a request that may work a second time: any request the API
   * rate-limited (after its Retry-After), and reads that hit a network error
   * or a 502, 503 or 504. Default: 2. Pass 0 to turn retries off.
   */
  maxRetries?: number;
}

/** One room, named by id. Nothing is fetched until you call a method. */
export interface RoomHandle {
  readonly id: string;
  get(): Promise<Room>;
  update(input: { name?: string; hls?: HlsMode }): Promise<Room>;
  delete(): Promise<void>;

  /**
   * Latch the e-stop: nobody in the room can send data until it's cleared,
   * including connections that join meanwhile. Calling it again keeps the
   * first time and reason.
   */
  estop(reason?: string): Promise<EstopState>;
  /** Clear the e-stop: every connection gets back the data permission it was granted. */
  clearEstop(): Promise<void>;
  /** The room's live periods, newest first. */
  sessions(): Promise<RoomSession[]>;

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

  /** Who's connected right now, and what they may do. */
  readonly participants: {
    list(): Promise<RoomParticipant[]>;
    /** One connection, or null when nobody with that identity is connected. */
    get(identity: string): Promise<RoomParticipant | null>;
    /**
     * Change what a live connection may do, without it reconnecting: turn its
     * video.receive and data.publish on or off. video.publish stays as it
     * connected. Works on connections made through API v2.
     */
    update(identity: string, input: { can: Capability[] }): Promise<RoomParticipant>;
    /** Disconnect someone. Their key still works: revoke it to keep them out. */
    remove(identity: string): Promise<void>;
  };

  readonly data: {
    /**
     * Send a data message into the room from your server, without
     * connecting. Receivers get it with `from: null`. Needs rooms:connect.
     * `sent` is false when the room isn't open (nobody connected lately).
     */
    send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<{ sent: boolean }>;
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
    /** One stream key, by id. */
    get(keyId: string): Promise<StreamKey>;
    /** Revoke a stream key: whoever is connected with it is disconnected, and it can't connect again. */
    revoke(keyId: string): Promise<{ key: StreamKey; disconnected: number }>;
  };
  readonly org: {
    get(): Promise<Org>;
    /** Rename the organisation or change its slug. Needs org:write. */
    update(input: { name?: string; slug?: string }): Promise<Org>;
    readonly keys: {
      list(): Promise<ApiKey[]>;
      get(keyId: string): Promise<ApiKey>;
      /** Create an API key holding no more than the calling key does. `apiKey` is returned once. */
      create(input: {
        name: string;
        permissions: Record<string, string[]>;
        /** Seconds, or "30d", "12h": from a day to a year. Default: no expiry. */
        expiresIn?: number | string;
        /** A key used only on your servers: no rate limit. Default: false. */
        server?: boolean;
      }): Promise<{ key: ApiKey; apiKey: string }>;
      /** Make a key a server key (no rate limit) or not, from its next request. */
      update(keyId: string, input: { server: boolean }): Promise<ApiKey>;
      delete(keyId: string): Promise<void>;
    };
    /** Managing members (not listing them) needs an API key with every scope. */
    readonly members: {
      list(): Promise<Member[]>;
      /** Make a member an admin or a plain member. Owners are managed in the dashboard. */
      update(userId: string, input: { role: "admin" | "member" }): Promise<Member>;
      /** Remove someone from the organisation. Owners are managed in the dashboard. */
      remove(userId: string): Promise<void>;
    };
    readonly invitations: {
      /** Invitations that can still be accepted. */
      list(): Promise<Invitation[]>;
      /**
       * Invite someone by email. They accept at `acceptUrl` within 48 hours,
       * signed in with that address. If `emailed` is false, send them the link.
       */
      create(input: { email: string; role?: "admin" | "member" }): Promise<{
        invitation: Invitation;
        acceptUrl: string;
        emailed: boolean;
      }>;
      cancel(invitationId: string): Promise<void>;
    };
    readonly webhooks: {
      list(): Promise<WebhookEndpoint[]>;
      /** Register an endpoint. Its signing `secret` is returned once. */
      create(url: string): Promise<WebhookEndpoint & { secret: string }>;
      /** Pause (`enabled: false`) or resume deliveries. */
      update(endpointId: string, input: { enabled: boolean }): Promise<WebhookEndpoint>;
      /** Send the endpoint a signed `webhook.test` event now and see how it answered. */
      test(endpointId: string): Promise<WebhookTestResult>;
      delete(endpointId: string): Promise<void>;
    };
  };

  private readonly http: HttpOptions;

  constructor(options: DroidHubOptions) {
    if (!options?.key || !/^dh_(api|sk)_/.test(options.key)) {
      throw new DroidHubError("invalid_key", "Pass an API key (dh_api_…) or a stream key (dh_sk_…).");
    }
    const runtimeFetch = options.fetch ?? globalThis.fetch;
    if (!runtimeFetch) throw new DroidHubError("unsupported", "No fetch in this runtime: pass options.fetch.");
    const http: HttpOptions = (this.http = {
      key: options.key,
      baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      fetch: runtimeFetch.bind(globalThis),
      maxRetries: Math.max(0, Math.floor(options.maxRetries ?? 2)),
    });

    const room = ((id: string) => roomHandle(http, id)) as Rooms;
    room.create = async (input) => (await request<{ room: Room }>(http, "POST", "/rooms", input)).room;
    room.list = async () => (await request<{ rooms: Room[] }>(http, "GET", "/rooms")).rooms;
    this.room = room;

    this.keys = {
      get: async (keyId) => (await request<{ key: StreamKey }>(http, "GET", `/keys/${seg(keyId)}`)).key,
      revoke: (keyId) => request(http, "DELETE", `/keys/${seg(keyId)}`),
    };

    const none = async (method: "POST" | "DELETE", path: string) => {
      await request(http, method, path);
    };
    this.org = {
      get: async () => (await request<{ org: Org }>(http, "GET", "/org")).org,
      update: async (input) => (await request<{ org: Org }>(http, "PATCH", "/org", input)).org,
      keys: {
        list: async () => (await request<{ keys: ApiKey[] }>(http, "GET", "/org/keys")).keys,
        get: async (keyId) => (await request<{ key: ApiKey }>(http, "GET", `/org/keys/${seg(keyId)}`)).key,
        create: (input) =>
          request(http, "POST", "/org/keys", {
            ...input,
            expiresIn: input.expiresIn === undefined ? undefined : toSeconds(input.expiresIn),
          }),
        update: async (keyId, input) =>
          (await request<{ key: ApiKey }>(http, "PATCH", `/org/keys/${seg(keyId)}`, input)).key,
        delete: (keyId) => none("DELETE", `/org/keys/${seg(keyId)}`),
      },
      members: {
        list: async () => (await request<{ members: Member[] }>(http, "GET", "/org/members")).members,
        update: async (userId, input) =>
          (await request<{ member: Member }>(http, "PATCH", `/org/members/${seg(userId)}`, input)).member,
        remove: (userId) => none("DELETE", `/org/members/${seg(userId)}`),
      },
      invitations: {
        list: async () =>
          (await request<{ invitations: Invitation[] }>(http, "GET", "/org/invitations")).invitations,
        create: (input) => request(http, "POST", "/org/invitations", input),
        cancel: (invitationId) => none("DELETE", `/org/invitations/${seg(invitationId)}`),
      },
      webhooks: {
        list: async () => (await request<{ endpoints: WebhookEndpoint[] }>(http, "GET", "/org/webhooks")).endpoints,
        create: async (url) =>
          (await request<{ endpoint: WebhookEndpoint & { secret: string } }>(http, "POST", "/org/webhooks", { url }))
            .endpoint,
        update: async (endpointId, input) =>
          (
            await request<{ endpoint: WebhookEndpoint }>(
              http,
              "PATCH",
              `/org/webhooks/${seg(endpointId)}`,
              input
            )
          ).endpoint,
        test: (endpointId) => request(http, "POST", `/org/webhooks/${seg(endpointId)}/test`),
        delete: (endpointId) => none("DELETE", `/org/webhooks/${seg(endpointId)}`),
      },
    };
  }

  /** The key this client was made with, and what it can do. Any valid key can ask. */
  whoami(): Promise<WhoAmI> {
    return request(this.http, "GET", "/key");
  }

  /**
   * Check a webhook delivery and return its event. Pass the raw request body
   * (before any JSON parsing), the X-DroidHub-Signature header and the
   * endpoint's secret. Throws DroidHubError("invalid_signature") if it
   * doesn't match. Narrow the event by `type` to get its typed `data`.
   */
  static async verifyWebhook(
    rawBody: string,
    signature: string | null | undefined,
    secret: string
  ): Promise<DroidHubWebhookEvent> {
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
    return JSON.parse(rawBody) as DroidHubWebhookEvent;
  }
}

function roomHandle(http: HttpOptions, id: string): RoomHandle {
  const path = `/rooms/${seg(id)}`;
  const participant = (identity: string) => `${path}/participants/${seg(identity)}`;
  const grant = (options: ConnectOptions = {}) => request<ConnectionGrant>(http, "POST", `${path}/connect`, options);
  return {
    id,
    get: async () => (await request<{ room: Room }>(http, "GET", path)).room,
    update: async (input) => (await request<{ room: Room }>(http, "PATCH", path, input)).room,
    delete: async () => {
      await request(http, "DELETE", path);
    },
    estop: async (reason) => {
      const { estop } = await request<{ estop: EstopState }>(
        http,
        "POST",
        `${path}/estop`,
        reason === undefined ? undefined : { reason }
      );
      return estop;
    },
    clearEstop: async () => {
      await request(http, "DELETE", `${path}/estop`);
    },
    sessions: async () => (await request<{ sessions: RoomSession[] }>(http, "GET", `${path}/sessions`)).sessions,
    keys: {
      create: (input) =>
        request(http, "POST", `${path}/keys`, {
          ...input,
          expiresIn: input.expiresIn === undefined ? undefined : toSeconds(input.expiresIn),
        }),
      list: async () => (await request<{ keys: StreamKey[] }>(http, "GET", `${path}/keys`)).keys,
    },
    participants: {
      list: async () =>
        (await request<{ participants: RoomParticipant[] }>(http, "GET", `${path}/participants`)).participants,
      get: async (identity) => {
        try {
          return (await request<{ participant: RoomParticipant }>(http, "GET", participant(identity))).participant;
        } catch (err) {
          if (err instanceof DroidHubError && err.code === "not_connected") return null;
          throw err;
        }
      },
      update: async (identity, input) =>
        (await request<{ participant: RoomParticipant }>(http, "PATCH", participant(identity), input)).participant,
      remove: async (identity) => {
        await request(http, "DELETE", participant(identity));
      },
    },
    data: {
      send: async (topic, payload, options) => {
        const body = {
          topic,
          ...(typeof payload === "string" ? { text: payload } : { base64: toBase64(payload) }),
          to: options?.to,
          reliable: options?.reliable,
        };
        const { sent } = await request<{ sent: boolean }>(http, "POST", `${path}/data`, body);
        return { sent };
      },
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
