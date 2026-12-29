import type { Participant, SendOptions } from "./connection.js";
import { DroidHubError } from "./errors.js";
import type { Capability, PauseState } from "./types.js";
import { SDK_HEADER } from "./version.js";

/**
 * A connection's data link: the WebSocket that carries messages, who's in
 * the room, permissions and the pause (droidhub-oss/data-relay, PROTOCOL.md).
 * It comes back by itself after a drop, for up to a minute.
 */

/** Nothing from the relay for this long means the link is dead; it speaks every 3 s. */
const SILENCE_MS = 8_000;
/** How long a dropped connection can come back as itself. */
const RETURN_MS = 60_000;
/** How long the first join may take, tries included. */
const JOIN_MS = 15_000;
const RETRY_MS = 250;
const MAX_RETRY_MS = 5_000;
/** With more than this waiting to go out, only the newest lossy message per topic is kept. */
const MAX_LOSSY = 16 * 1024;
const HOLD_CHECK_MS = 10;
/** How long leaving waits for the relay to hear it. */
const CLOSE_MS = 1_000;

/** The relay lets go of a connection with these, and expects it back. */
const COMES_BACK = new Set(["shutting_down", "unavailable", "too_slow"]);
/** Refusals to join that say more than "couldn't join". */
const PASSED_ON = new Set(["room_full", "too_many_rooms", "too_many_connections", "unsupported_version"]);

type RelayParticipant = { identity: string; name: string | null; can: Capability[]; video: string | null };
type Frame = { t: string } & Record<string, unknown>;

/** The room as it is at one moment. */
export interface LinkSnapshot {
  can: Capability[];
  paused: PauseState | null;
  participants: Participant[];
}

/** Why a link ended for good. */
export type LinkEnd = "superseded" | "removed" | "room_closed" | "network";
/** What the relay calls each; anything else (a ticket that ran out) is the network. */
const ENDS: Record<string, LinkEnd> = { superseded: "superseded", removed: "removed", revoked: "removed", room_closed: "room_closed" };

/** What a link tells its connection. */
export interface LinkEvents {
  /** It joined, or came back: the room as it is now. */
  joined(room: LinkSnapshot): void;
  message(topic: string, from: string | null, bytes: Uint8Array): void;
  participant(change: "joined" | "left" | "updated", participant: Participant): void;
  can(can: Capability[]): void;
  paused(paused: PauseState | null): void;
  refused(topic: string, error: DroidHubError): void;
  state(state: "connected" | "reconnecting"): void;
  ended(reason: LinkEnd): void;
}

const encoder = new TextEncoder();

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  // In pieces: a call takes only so many arguments.
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

const base64Length = (bytes: number) => Math.ceil(bytes / 3) * 4;

/** A payload as a frame carries it: text as text, unless its JSON escapes would make it longer than base64. */
export function encodePayload(payload: Uint8Array | string): { text: string } | { b64: string } {
  if (typeof payload === "string") {
    const bytes = encoder.encode(payload);
    if (encoder.encode(JSON.stringify(payload)).length <= Math.max(base64Length(bytes.length), 64)) return { text: payload };
    return { b64: toBase64(bytes) };
  }
  return { b64: toBase64(payload) };
}

const participantFrom = (p: RelayParticipant): Participant => ({
  identity: p.identity,
  name: p.name ?? undefined,
  can: p.can,
  video: p.video,
});

export class DataLink {
  private ws: WebSocket | null = null;
  private ticket: string | null = null;
  private phase: "joining" | "connected" | "reconnecting" | "ended" = "joining";
  /** The relay is reachable but has lost the room for a moment. */
  private roomLost = false;
  private lastHeard = 0;
  private watch: ReturnType<typeof setInterval> | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private tries = 0;
  /** When to stop trying: to join at first, to come back after a drop. */
  private deadline = 0;
  private joining: { resolve: () => void; reject: (error: DroidHubError) => void } | null = null;
  private readonly held = new Map<string, string>();
  private holder: ReturnType<typeof setInterval> | undefined;

  constructor(
    private readonly to: { url: string; token: string },
    private readonly on: LinkEvents,
    private readonly Socket: typeof WebSocket = globalThis.WebSocket
  ) {}

  /** Join. Fails with why the relay said no. */
  open(): Promise<void> {
    if (!this.Socket) {
      return Promise.reject(new DroidHubError("unsupported", "This runtime has no WebSocket. DroidHub needs Node 22 or later."));
    }
    this.deadline = Date.now() + JOIN_MS;
    return new Promise((resolve, reject) => {
      this.joining = { resolve, reject };
      this.connect();
    });
  }

  /** Whether a message can go out right now. */
  get up(): boolean {
    return this.phase === "connected" && !this.roomLost;
  }

  /** Send one. The caller has checked that it may. */
  send(topic: string, payload: Uint8Array | string, options?: SendOptions): void {
    const reliable = options?.reliable ?? true;
    const json = JSON.stringify({ t: "data", topic, ...encodePayload(payload), to: options?.to, reliable });
    if (!reliable && (this.ws?.bufferedAmount ?? 0) > MAX_LOSSY) {
      // The link is behind: what's newest is all that will matter once it catches up.
      const key = JSON.stringify([topic, options?.to]);
      this.held.delete(key);
      this.held.set(key, json);
      this.holder ??= setInterval(() => (this.ws?.bufferedAmount ?? 0) <= MAX_LOSSY && this.release(), HOLD_CHECK_MS);
      return;
    }
    this.release(); // what was sent before this goes first
    this.ws?.send(json);
  }

  /** Leave for good. Resolves once the goodbye is out, so a process may exit right after. */
  async close(): Promise<void> {
    if (this.phase === "ended") return;
    const ws = this.ws;
    if (ws?.readyState === 1) {
      this.release();
      ws.send('{"t":"leave"}');
    }
    this.phase = "ended";
    this.drop();
    this.joining?.reject(new DroidHubError("connect_failed", "The connection was closed while joining."));
    this.joining = null;
    if (!ws || ws.readyState === 3) return;
    await new Promise<void>((resolve) => {
      const enough = setTimeout(resolve, CLOSE_MS);
      ws.onclose = () => (clearTimeout(enough), resolve());
    });
  }

  private release(): void {
    if (this.held.size === 0) return;
    for (const json of this.held.values()) this.ws?.send(json);
    this.discardHeld();
  }

  private discardHeld(): void {
    this.held.clear();
    clearInterval(this.holder);
    this.holder = undefined;
  }

  private connect(): void {
    let ws: WebSocket;
    try {
      ws = new this.Socket(this.to.url);
    } catch (err) {
      return this.end("network", new DroidHubError("connect_failed", `Couldn't join the room: ${String(err)}`));
    }
    this.ws = ws;
    this.lastHeard = Date.now();
    clearInterval(this.watch);
    this.watch = setInterval(() => {
      if (Date.now() - this.lastHeard > SILENCE_MS) this.dropped();
    }, 1000);
    ws.onopen = () =>
      ws.send(JSON.stringify({ t: "hello", v: 2, sdk: SDK_HEADER, ...(this.ticket ? { ticket: this.ticket } : { token: this.to.token }) }));
    ws.onmessage = (event: { data: unknown }) => {
      if (ws !== this.ws || typeof event.data !== "string") return;
      this.lastHeard = Date.now();
      let frame: Frame;
      try {
        frame = JSON.parse(event.data) as Frame;
      } catch {
        return;
      }
      this.receive(frame);
    };
    ws.onerror = () => {}; // onclose follows
    ws.onclose = () => {
      if (ws === this.ws) this.dropped();
    };
  }

  private receive(f: Frame): void {
    switch (f.t) {
      case "data": {
        const bytes = typeof f.text === "string" ? encoder.encode(f.text) : fromBase64(String(f.b64 ?? ""));
        return this.on.message(String(f.topic), (f.from as string | null) ?? null, bytes);
      }
      case "ready": {
        this.ticket = f.ticket as string;
        this.tries = 0;
        this.roomLost = false;
        const back = this.phase === "reconnecting";
        this.phase = "connected";
        this.on.joined({
          can: f.can as Capability[],
          paused: (f.paused as PauseState | null) ?? null,
          participants: (f.participants as RelayParticipant[]).map(participantFrom),
        });
        if (back) this.on.state("connected");
        this.joining?.resolve();
        this.joining = null;
        return;
      }
      case "joined":
      case "left":
      case "updated":
        return this.on.participant(f.t, participantFrom(f.participant as RelayParticipant));
      case "can":
        return this.on.can(f.can as Capability[]);
      case "paused":
        return this.on.paused((f.paused as PauseState | null) ?? null);
      case "link":
        this.roomLost = f.state !== "connected";
        return this.on.state(this.roomLost ? "reconnecting" : "connected");
      case "refused":
        return this.on.refused(String(f.topic), new DroidHubError(String(f.code), String(f.message)));
      case "error":
        return this.error(String(f.code), String(f.message), f.retry);
    }
  }

  private error(code: string, message: string, retry: unknown): void {
    // Still joining, and the relay may take the same grant in a moment: a refusal here doesn't use it up.
    if (COMES_BACK.has(code)) return this.dropped();
    if (this.joining) {
      const reason = PASSED_ON.has(code) ? code : "connect_failed";
      return this.end("network", new DroidHubError(reason, message, 0, typeof retry === "number" ? retry : undefined));
    }
    this.end(ENDS[code] ?? "network");
  }

  /** The link went down: come back, while there's time. */
  private dropped(): void {
    if (this.phase === "ended") return;
    this.drop();
    if (this.phase === "connected") {
      this.phase = "reconnecting";
      this.deadline = Date.now() + RETURN_MS;
      this.on.state("reconnecting");
      if ((this.phase as string) === "ended") return; // a handler closed it
    }
    if (Date.now() >= this.deadline) {
      return this.end("network", new DroidHubError("connect_failed", "Couldn't join the room: the data connection didn't open."));
    }
    const wait = Math.min(RETRY_MS * 2 ** this.tries++, MAX_RETRY_MS) * (0.5 + Math.random() / 2);
    this.retry = setTimeout(() => this.connect(), wait);
  }

  private end(reason: LinkEnd, joinError?: DroidHubError): void {
    if (this.phase === "ended") return;
    this.phase = "ended";
    this.drop();
    if (this.joining) this.joining.reject(joinError ?? new DroidHubError("connect_failed", "Couldn't join the room."));
    else this.on.ended(reason);
    this.joining = null;
  }

  private drop(): void {
    const ws = this.ws;
    this.ws = null;
    clearInterval(this.watch);
    clearTimeout(this.retry);
    this.discardHeld();
    ws?.close();
  }
}
