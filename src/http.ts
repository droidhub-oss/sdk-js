import { DroidHubError } from "./errors.js";

export type HttpOptions = { key: string; baseUrl: string; fetch: typeof fetch };

/** One call to the v2 API: JSON in, JSON out, errors as DroidHubError. */
export async function request<T>(
  http: HttpOptions,
  method: "GET" | "POST" | "PATCH" | "DELETE",
  path: string,
  body?: unknown
): Promise<T> {
  let res: Response;
  try {
    res = await http.fetch(`${http.baseUrl}/api/v2${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${http.key}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new DroidHubError("network_error", `${method} ${path} failed: ${String(err)}`);
  }

  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    // not JSON
  }
  if (res.ok) return json as T;

  const error = (json as { error?: { code?: string; message?: string } } | null)?.error;
  const retryAfter = Number(res.headers.get("retry-after")) || undefined;
  throw new DroidHubError(
    error?.code ?? "http_error",
    error?.message ?? `${method} ${path} answered ${res.status}`,
    res.status,
    retryAfter
  );
}

/** "90", "30s", "15m", "1h" or "7d" as seconds. */
export function toSeconds(value: number | string): number {
  if (typeof value === "number") return value;
  const match = /^(\d+)\s*([smhd]?)$/.exec(value.trim());
  if (!match) throw new DroidHubError("invalid_request", `expiresIn: can't read "${value}"; use seconds or 30s, 15m, 1h, 7d`);
  const unit = { "": 1, s: 1, m: 60, h: 3600, d: 86400 }[match[2]] ?? 1;
  return Number(match[1]) * unit;
}
