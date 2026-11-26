/** Every failure the SDK reports: an API error, a refused action, a network problem. */
export class DroidHubError extends Error {
  /** HTTP status for API errors; 0 when the request never got an answer. */
  readonly status: number;
  /** Machine-readable reason, such as `not_found`, `insufficient_scope` or `rate_limited`. */
  readonly code: string;
  /** Seconds to wait before trying again, when the API said so. */
  readonly retryAfter?: number;

  constructor(code: string, message: string, status = 0, retryAfter?: number) {
    super(message);
    this.name = "DroidHubError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}
