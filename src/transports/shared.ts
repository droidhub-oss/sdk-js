import { DroidHubError } from "../errors.js";
import type { DataMessage, Participant } from "../connection.js";
import type { Capability } from "../types.js";

/** A tiny typed event hub: handlers per key, unsubscribe by calling what `on` returns. */
export class Hub<T> {
  private handlers = new Map<string, Set<(value: T) => void>>();

  on(key: string, handler: (value: T) => void): () => void {
    let set = this.handlers.get(key);
    if (!set) this.handlers.set(key, (set = new Set()));
    set.add(handler);
    return () => set.delete(handler);
  }

  emit(key: string, value: T): void {
    for (const handler of this.handlers.get(key) ?? []) {
      try {
        handler(value);
      } catch (err) {
        console.error("[droidhub] handler failed", err);
      }
    }
  }
}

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

/** What the platform put in a participant's token metadata. */
export function participantFrom(identity: string, name: string | undefined, metadata: string | undefined): Participant {
  let can: Capability[] = [];
  let video: string | null = null;
  try {
    const meta = metadata ? (JSON.parse(metadata) as { can?: unknown; camera?: unknown; role?: unknown }) : {};
    if (Array.isArray(meta.can)) can = meta.can.filter((c): c is Capability => typeof c === "string");
    if (typeof meta.camera === "string") video = meta.camera;
  } catch {
    // not JSON: nothing to read
  }
  return { identity, name: name || undefined, can, video };
}

export function requireCapability(can: readonly Capability[], needed: Capability): void {
  if (!can.includes(needed)) {
    throw new DroidHubError("insufficient_capability", `This connection can't ${needed}.`, 403);
  }
}
