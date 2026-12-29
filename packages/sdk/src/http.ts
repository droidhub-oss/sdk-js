import { DroidHubError } from "./errors.js";
import { VERSION } from "./version.js";

export type HttpOptions = {
  key: string;
  baseUrl: string;
  fetch: typeof fetch;
  /** How many times to retry a request that may succeed on a second try. */
  maxRetries: number;
  /** How long one attempt may take, answer included, before it fails with network_error. 0: no limit. */
  timeoutMs: number;
};

/** Names this SDK to the API (VER-2). Browsers don't let a page set User-Agent. */
export const SDK_HEADER = `js/${VERSION}`;

type Method = "GET" | "POST" | "PATCH" | "DELETE";

/** The longest Retry-After the SDK waits out by itself; longer ones are thrown. */
const MAX_RETRY_WAIT_MS = 30_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether a failed attempt is worth repeating. A 429 was refused before
 * anything happened, so any request may repeat it. A network error or a 502,
 * 503 or 504 may have landed or not, so only reads repeat those.
 */
function retryable(method: Method, error: DroidHubError): boolean {
  if (error.status === 429) return true;
  if (method !== "GET") return false;
  return error.status === 0 || error.status === 502 || error.status === 503 || error.status === 504;
}

/** Exponential backoff with jitter, or the server's Retry-After. */
function delayFor(attempt: number, error: DroidHubError): number {
  if (error.retryAfter !== undefined) return error.retryAfter * 1000;
  return Math.min(250 * 2 ** attempt, 4000) * (0.5 + Math.random() / 2);
}

/**
 * One call to the v2 API: JSON in, JSON out, errors as DroidHubError.
 * Retries what's safe to retry (see `retryable`) up to `maxRetries` times.
 */
export async function request<T>(http: HttpOptions, method: Method, path: string, body?: unknown): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await attemptRequest<T>(http, method, path, body);
    } catch (err) {
      if (!(err instanceof DroidHubError) || attempt >= http.maxRetries || !retryable(method, err)) throw err;
      const wait = delayFor(attempt, err);
      if (wait > MAX_RETRY_WAIT_MS) throw err;
      await sleep(wait);
    }
  }
}

/**
 * One attempt, abandoned after `timeoutMs`. A request that took too long may
 * have landed or not, so it fails like no answer at all (network_error), and
 * only reads repeat it.
 */
async function attemptRequest<T>(http: HttpOptions, method: Method, path: string, body?: unknown): Promise<T> {
  if (!(http.timeoutMs > 0)) return exchange<T>(http, method, path, body);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Racing as well as aborting: an app's own fetch may not honour the signal.
  const timedOut = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new DroidHubError("network_error", `${method} ${path} got no answer within ${http.timeoutMs} ms.`));
    }, http.timeoutMs);
  });
  try {
    return await Promise.race([exchange<T>(http, method, path, body, controller.signal), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

async function exchange<T>(http: HttpOptions, method: Method, path: string, body: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response;
  let text: string;
  try {
    res = await http.fetch(`${http.baseUrl}/api/v2${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${http.key}`,
        "DroidHub-SDK": SDK_HEADER,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal,
    });
    text = await res.text();
  } catch (err) {
    throw new DroidHubError("network_error", `${method} ${path} failed: ${String(err)}`);
  }

  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (res.ok) return json as T;

  const error = (json as { error?: { code?: string; message?: string; requestId?: string } } | null)?.error;
  const retryAfter = Number(res.headers.get("retry-after")) || undefined;
  throw new DroidHubError(
    error?.code ?? "http_error",
    error?.message ?? `${method} ${path} answered ${res.status}`,
    res.status,
    retryAfter,
    error?.requestId ?? res.headers.get("x-request-id") ?? undefined
  );
}

/** "90", "30s", "15m", "1h" or "7d" as seconds. */
export function toSeconds(value: number | string, field = "expiresIn"): number {
  if (typeof value === "number") return value;
  const match = /^(\d+)\s*([smhd]?)$/.exec(value.trim());
  if (!match) throw new DroidHubError("invalid_request", `${field}: can't read "${value}"; use seconds or 30s, 15m, 1h, 7d`);
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2]] ?? 1;
  return Number(match[1]) * unit;
}

/** Bytes as base64, in Node and browsers alike. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** A path segment, escaped. */
export const seg = (value: string) => encodeURIComponent(value);
