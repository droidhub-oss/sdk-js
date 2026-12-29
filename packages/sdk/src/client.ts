import { transportFor, type RoomConnection, type SendOptions } from "./connection.js";
import { DroidHubError } from "./errors.js";
import { request, seg, toBase64, toSeconds, type HttpOptions } from "./http.js";
import type {
  ApiKey,
  ApiUsage,
  AuditCategory,
  AuditEntry,
  AuditPage,
  Capability,
  ConnectionGrant,
  ConnectOptions,
  DroidHubWebhookEvent,
  EstopState,
  EventListOptions,
  EventPage,
  HlsMode,
  Invitation,
  Member,
  Org,
  OrgSettings,
  OrgSettingsPatch,
  PageOptions,
  PlatformEventOf,
  PlatformEventType,
  Room,
  RoomParticipant,
  RoomSession,
  RoomSettings,
  RoomSettingsPatch,
  StreamKey,
  Timestamp,
  WebhookDelivery,
  WebhookDeliveryDetail,
  WebhookDeliveryPage,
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
  /**
   * How long one request may take, answer included, in milliseconds. One that
   * takes longer fails with `network_error` (status 0), and only reads are
   * retried. Default: 60000. Pass 0 for no limit.
   */
  timeoutMs?: number;
  /**
   * An API key acts for your whole organisation, so the client refuses one in
   * a browser: pages connect with stream keys your server mints. Set this
   * only for a tool that never leaves trusted hands.
   */
  dangerouslyAllowBrowser?: boolean;
}

/** One room, named by id. Nothing is fetched until you call a method. */
export interface RoomHandle {
  readonly id: string;
  get(): Promise<Room>;
  update(input: { name?: string; hls?: HlsMode }): Promise<Room>;
  delete(): Promise<void>;

  /** The room's media settings: what it set itself, over its organisation's. */
  readonly settings: {
    get(): Promise<RoomSettings>;
    /** Set fields, or set one to null to inherit the organisation's again. Applies to connections made after it. */
    update(patch: RoomSettingsPatch): Promise<RoomSettings>;
  };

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
     * receiving, audio.publish (to mute it) and data.publish on or off.
     * video.publish stays as it connected. Works on connections made through
     * API v2.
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
    send(topic: string, payload: Uint8Array | string, options?: SendOptions): Promise<{ sent: boolean; bytes?: number }>;
  };

  /** The grant to join, without joining: for handing to another process or transport. */
  grant(options?: ConnectOptions): Promise<ConnectionGrant>;
  /** Join the room. */
  connect(options?: ConnectOptions): Promise<RoomConnection>;
}

export interface Rooms {
  (id: string): RoomHandle;
  /**
   * Create a room. `hls` defaults to the organisation's `newRooms.hls`
   * ("off" unless changed); `settings` sets the room's own media settings.
   */
  create(input: { name: string; hls?: HlsMode; settings?: RoomSettingsPatch }): Promise<Room>;
  list(): Promise<Room[]>;
}

/** What happened in the organisation's rooms, kept 30 days, newest first. */
export interface Events {
  /** One page. Pass its `next` as `before` for the next one. */
  list<T extends PlatformEventType = PlatformEventType>(options?: EventListOptions<T>): Promise<EventPage<T>>;
  /** Every event that matches, page after page: `for await (const event of dh.events.iterate())`. */
  iterate<T extends PlatformEventType = PlatformEventType>(
    options?: Omit<EventListOptions<T>, "limit"> & { pageSize?: number }
  ): AsyncIterableIterator<PlatformEventOf<T>>;
}

/** A webhook endpoint's settings, as create and update take them. */
export interface WebhookEndpointInput {
  url: string;
  /**
   * The event types it receives. Leave it out (or null) for every type except
   * `participant.joined` and `participant.left`, which must be listed.
   */
  events?: PlatformEventType[] | null;
}

const DEFAULT_BASE_URL = "https://platform.droidhub.cloud";
/** ERR-6: a request that gets no answer for a minute fails. */
const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The DroidHub client. Give it either kind of key: an API key acts for its
 * organisation within its permissions; a stream key acts only inside the
 * room it was minted for.
 *
 *   const dh = new DroidHub({ key: process.env.DROIDHUB_API_KEY! });
 *   const room = await dh.room.create({ name: "Support session" });
 *   const conn = await dh.room(room.id).connect({ identity: "host", can: ["video.publish"] });
 */
export class DroidHub {
  readonly room: Rooms;
  /** The event log: what happened in the organisation's rooms. Needs rooms:read. */
  readonly events: Events;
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
    /** Media settings every room inherits, and what new rooms record. */
    readonly settings: {
      /** Needs org:read. */
      get(): Promise<OrgSettings>;
      /** Set fields, or set one to null to go back to the platform default. Needs org:write. */
      update(patch: OrgSettingsPatch): Promise<OrgSettings>;
    };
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
      /**
       * Replace a key: a new one with the same name, access, server setting
       * and lifetime. The old one keeps working for `expireOldIn`: 0, "1h",
       * "24h" (the default) or "7d". A key can roll itself. `apiKey` is
       * returned once.
       */
      roll(
        keyId: string,
        input?: { expireOldIn?: 0 | 3600 | 86400 | 604800 | "1h" | "24h" | "1d" | "7d" }
      ): Promise<{ key: ApiKey; apiKey: string; previous: { id: string; expiresAt: Timestamp | null } }>;
      delete(keyId: string): Promise<void>;
    };
    /** API requests per key per UTC day, for metering. Dates are YYYY-MM-DD; default the last 30 days. Needs org:read. */
    usage(options?: { from?: string; to?: string }): Promise<ApiUsage>;
    /** Who changed what in the organisation, newest first. Needs audit:read, or a key with every other scope. */
    readonly audit: {
      list(options?: AuditListOptions): Promise<AuditPage>;
      /** Every entry that matches, page after page: `for await (const entry of dh.org.audit.iterate())`. */
      iterate(options?: AuditListOptions & { pageSize?: number }): AsyncIterable<AuditEntry>;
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
      /** Every endpoint, with how its latest delivery went. */
      list(): Promise<WebhookEndpoint[]>;
      /** Register an endpoint (a URL alone takes the default events). Its signing `secret` is returned once. */
      create(input: WebhookEndpointInput | string): Promise<WebhookEndpoint & { secret: string }>;
      /** Pause (`enabled: false`) or resume deliveries, or change the events it receives. */
      update(
        endpointId: string,
        input: { enabled?: boolean; events?: PlatformEventType[] | null }
      ): Promise<WebhookEndpoint>;
      /** Send the endpoint a signed `webhook.test` event now and see how it answered. */
      test(endpointId: string): Promise<WebhookTestResult>;
      delete(endpointId: string): Promise<void>;
      /** Every attempt to deliver to the endpoint, kept 30 days, newest first. */
      deliveries(endpointId: string, options?: PageOptions): Promise<WebhookDeliveryPage>;
      /** One attempt, with the body it sent. */
      delivery(endpointId: string, deliveryId: string): Promise<WebhookDeliveryDetail>;
      /** Send the same body again now, as a new attempt, and return how it went. */
      redeliver(endpointId: string, deliveryId: string): Promise<WebhookDelivery>;
    };
  };

  private readonly http: HttpOptions;

  constructor(options: DroidHubOptions) {
    const key = typeof options?.key === "string" ? options.key.trim() : "";
    if (!key) {
      throw new DroidHubError(
        "invalid_key",
        "No key given. Pass an API key (dh_api_…) or a stream key (dh_sk_…); check the environment variable it comes from."
      );
    }
    if (!/^dh_(api|sk)_/.test(key)) {
      throw new DroidHubError("invalid_key", "That isn't a DroidHub key. Pass an API key (dh_api_…) or a stream key (dh_sk_…).");
    }
    if (key.startsWith("dh_api_") && inBrowser() && !options.dangerouslyAllowBrowser) {
      throw new DroidHubError(
        "api_key_in_browser",
        "API keys act for your whole organisation, so keep them on your server. In a browser, use a stream key your server mints with dh.room(id).keys.create(). For a trusted internal tool, pass dangerouslyAllowBrowser: true."
      );
    }
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (typeof timeoutMs !== "number" || !(timeoutMs >= 0)) {
      throw new DroidHubError("invalid_request", "timeoutMs must be a number of milliseconds, 0 or more (0: no limit).");
    }
    const runtimeFetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (!runtimeFetch) throw new DroidHubError("unsupported", "No fetch in this runtime: pass options.fetch.");
    const http: HttpOptions = (this.http = {
      key,
      baseUrl: (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ""),
      fetch: runtimeFetch,
      maxRetries: Math.max(0, Math.floor(options.maxRetries ?? 2)),
      // setTimeout can't wait longer than 2^31 - 1 ms (24.8 days): past that is no limit in practice.
      timeoutMs: Math.min(timeoutMs, MAX_TIMER_MS),
    });

    const room = ((id: string) => roomHandle(http, id)) as Rooms;
    room.create = async (input) => (await request<{ room: Room }>(http, "POST", "/rooms", input)).room;
    room.list = async () => (await request<{ rooms: Room[] }>(http, "GET", "/rooms")).rooms;
    this.room = room;

    const listEvents = <T extends PlatformEventType>(options: EventListOptions<T> = {}) =>
      request<EventPage<T>>(http, "GET", `/events${query({ ...options })}`);
    this.events = {
      list: listEvents,
      iterate: ({ pageSize, ...options } = {}) =>
        paginate((before) => listEvents({ ...options, before, limit: pageSize }).then((p) => [p.events, p.next]), options.before),
    };

    this.keys = {
      get: async (keyId) => (await request<{ key: StreamKey }>(http, "GET", `/keys/${seg(keyId)}`)).key,
      revoke: (keyId) => request(http, "DELETE", `/keys/${seg(keyId)}`),
    };

    const none = async (method: "POST" | "DELETE", path: string) => {
      await request(http, method, path);
    };
    const hook = (endpointId: string) => `/org/webhooks/${seg(endpointId)}`;
    const listAudit = (options: AuditListOptions = {}) =>
      request<AuditPage>(http, "GET", `/org/audit${query({ ...options })}`);
    this.org = {
      get: async () => (await request<{ org: Org }>(http, "GET", "/org")).org,
      update: async (input) => (await request<{ org: Org }>(http, "PATCH", "/org", input)).org,
      settings: {
        get: () => request<OrgSettings>(http, "GET", "/org/settings"),
        update: (patch) => request<OrgSettings>(http, "PATCH", "/org/settings", patch),
      },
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
        roll: (keyId, input = {}) =>
          request(http, "POST", `/org/keys/${seg(keyId)}/roll`, {
            ...(input.expireOldIn === undefined ? {} : { expireOldIn: toSeconds(input.expireOldIn, "expireOldIn") }),
          }),
        delete: (keyId) => none("DELETE", `/org/keys/${seg(keyId)}`),
      },
      usage: (options = {}) => request<ApiUsage>(http, "GET", `/org/usage${query({ ...options })}`),
      audit: {
        list: listAudit,
        iterate: ({ pageSize, ...options } = {}) =>
          paginate((before) => listAudit({ ...options, before, limit: pageSize }).then((p) => [p.entries, p.next]), options.before),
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
        create: async (input) =>
          (
            await request<{ endpoint: WebhookEndpoint & { secret: string } }>(
              http,
              "POST",
              "/org/webhooks",
              typeof input === "string" ? { url: input } : input
            )
          ).endpoint,
        update: async (endpointId, input) =>
          (await request<{ endpoint: WebhookEndpoint }>(http, "PATCH", hook(endpointId), input)).endpoint,
        test: (endpointId) => request(http, "POST", `${hook(endpointId)}/test`),
        delete: (endpointId) => none("DELETE", hook(endpointId)),
        deliveries: (endpointId, options = {}) =>
          request<WebhookDeliveryPage>(http, "GET", `${hook(endpointId)}/deliveries${query({ ...options })}`),
        delivery: async (endpointId, deliveryId) =>
          (
            await request<{ delivery: WebhookDeliveryDetail }>(
              http,
              "GET",
              `${hook(endpointId)}/deliveries/${seg(deliveryId)}`
            )
          ).delivery,
        redeliver: async (endpointId, deliveryId) =>
          (
            await request<{ delivery: WebhookDelivery }>(
              http,
              "POST",
              `${hook(endpointId)}/deliveries/${seg(deliveryId)}/redeliver`
            )
          ).delivery,
      },
    };
  }

  /** The key this client was made with, and what it can do. Any valid key can ask. */
  whoami(): Promise<WhoAmI> {
    return request(this.http, "GET", "/key");
  }

  /**
   * Check a webhook delivery and return its event. Pass the raw request body
   * (a string or the bytes, before any JSON parsing), the
   * X-DroidHub-Signature header and the endpoint's secret. Throws
   * DroidHubError("invalid_signature") if it doesn't match. Narrow the event
   * by `type` to get its typed `data`.
   */
  static async verifyWebhook(
    rawBody: string | Uint8Array,
    signature: string | readonly string[] | null | undefined,
    secret: string
  ): Promise<DroidHubWebhookEvent> {
    if (typeof rawBody !== "string" && !(rawBody instanceof Uint8Array)) {
      throw new DroidHubError(
        "invalid_request",
        "Pass the raw request body as a string or bytes, before any JSON parsing (in Express, express.raw())."
      );
    }
    if (typeof secret !== "string" || !secret) {
      throw new DroidHubError("invalid_request", "Pass the endpoint's signing secret (whsec_…).");
    }
    const header = typeof signature === "string" ? signature : signature?.[0];
    if (!header) throw new DroidHubError("invalid_signature", "Missing X-DroidHub-Signature.", 401);
    const encoder = new TextEncoder();
    const body = typeof rawBody === "string" ? encoder.encode(rawBody) : rawBody;
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new Uint8Array(body)));
    const expected = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
    const given = header.trim().toLowerCase();
    let diff = expected.length ^ given.length;
    for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (given.charCodeAt(i) || 0);
    if (diff !== 0) throw new DroidHubError("invalid_signature", "The signature doesn't match this secret.", 401);
    return JSON.parse(typeof rawBody === "string" ? rawBody : new TextDecoder().decode(rawBody)) as DroidHubWebhookEvent;
  }
}

/** Whether this runs in a web page or a web worker. */
function inBrowser(): boolean {
  const g = globalThis as { window?: { document?: unknown }; WorkerGlobalScope?: unknown };
  return (typeof g.window === "object" && g.window !== null && typeof g.window.document === "object") ||
    typeof g.WorkerGlobalScope === "function";
}

/** Filters for the audit log. */
export interface AuditListOptions extends PageOptions {
  category?: AuditCategory;
  /** `user:<id>`, `api_key:<id>` or `platform`. */
  actor?: string;
  /** Words in a name, or a target's id. */
  q?: string;
}

/** A query string from the defined values, or "". */
function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams();
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) search.set(name, String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : "";
}

/** Every item of a newest-first list, page after page, until a page has no `next`. */
async function* paginate<T>(
  page: (before: string | undefined) => Promise<[T[], string | null]>,
  before?: string
): AsyncIterableIterator<T> {
  for (;;) {
    const [items, next] = await page(before);
    yield* items;
    // A cursor that doesn't move would loop forever.
    if (!next || next === before) return;
    before = next;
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
    settings: {
      get: () => request<RoomSettings>(http, "GET", `${path}/settings`),
      update: (patch) => request<RoomSettings>(http, "PATCH", `${path}/settings`, patch),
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
        const { sent, bytes } = await request<{ sent: boolean; bytes?: number }>(http, "POST", `${path}/data`, body);
        return bytes === undefined ? { sent } : { sent, bytes };
      },
    },
    grant,
    connect: async (options) => {
      const granted = await grant(options);
      const adapter = transportFor(granted.transport.kind);
      if (!adapter) {
        // In Node, rooms are joined through @droidhub/sdk-node.
        const inNode = typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node === "string";
        throw granted.transport.kind === "livekit" && inNode
          ? new DroidHubError(
              "missing_dependency",
              "Connecting to a room from Node needs @droidhub/sdk-node: npm install @droidhub/sdk-node, and import DroidHub from it."
            )
          : new DroidHubError(
              "unsupported_transport",
              `This version of @droidhub/sdk can't connect over "${granted.transport.kind}". Update it.`
            );
      }
      return adapter(granted);
    },
  };
}
