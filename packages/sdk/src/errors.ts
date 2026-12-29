/**
 * The codes a DroidHubError carries. The API may add codes: compare with the
 * ones you handle and treat the rest as a failure.
 */
export type DroidHubErrorCode =
  // The API (status is its HTTP status)
  | "unauthorized" // 401: the key isn't valid, was revoked or expired
  | "insufficient_scope" // 403: the API key lacks a scope, or a stream key can't do this
  | "insufficient_capability" // 403: the connection or stream key may not do this
  | "wrong_room" // 403: a stream key for another room
  | "identity_fixed" // 403: the stream key connects as another identity
  | "identity_not_allowed" // 403: the stream key can't choose an identity
  | "owner_protected" // 403: owners are managed in the dashboard
  | "key_expiring" // 403: the API key expires within a day
  | "invalid_request" // 400
  | "not_found" // 404
  | "not_connected" // 404: nobody with that identity is connected; 0: this connection has ended, or its link is down
  | "payload_too_large" // 413
  | "rate_limited" // 429, with retryAfter
  | "room_paused" // 409: the room is paused
  | "sdk_outdated" // 426: this version of the SDK can't send data any more
  | "room_full" // 409: the room has all the connections its settings allow
  | "too_many_rooms" // 409: the organisation's rooms-live limit
  | "too_many_connections" // 409: the organisation's connections limit
  | "too_many_video_streams" // 409: a room takes up to 8 video streams
  | "too_many_hls_streams" // 409: the organisation's HLS limit
  | "hls_capacity" // 503, with retryAfter: HLS is full for everyone
  | "settings_unavailable" // 503: settings can't be changed right now
  | "publish_fixed" // 409: video.publish can't change on a live connection
  | "media_fixed" // 409: the connection joined for data alone, so it can't be given video or audio
  | "not_updatable" // 409: only API v2 connections can be changed
  | "slug_taken" // 409
  | "already_member" // 409
  | "already_invited" // 409
  | "no_owner" // 409
  | "too_many_invitations" // 409: the organisation's pending-invitation limit
  | "already_rolled" // 409: that key was rolled already; roll its replacement
  | "usage_limit_reached" // 402: the organisation used its plan's included minutes this month
  | "spend_cap_reached" // 402: the organisation reached its spend cap this month
  | "card_required" // 402: keeping recordings needs a card on file
  | "recording_in_progress" // 409: the recording is still being written
  | "pause_unconfirmed" // 503: the room is marked as paused (or resumed), but not every connection knows yet: try again
  | "unavailable" // 503: the room's connections can't be reached right now
  | "internal_error" // 500: the API failed; quote requestId when you report it
  // The SDK (status 0 unless noted)
  | "invalid_key" // the key isn't a DroidHub key
  | "api_key_in_browser" // an API key in a browser, without dangerouslyAllowBrowser
  | "network_error" // the request never got an answer
  | "http_error" // an answer that wasn't a DroidHub error
  | "missing_dependency" // connecting from Node without @droidhub/sdk-node, or a transport library that didn't load
  | "unsupported" // not in this runtime
  | "unsupported_transport" // the server wants a newer SDK
  | "connect_failed" // the room couldn't be joined
  | "capture_failed" // the camera, screen or microphone couldn't be opened
  | "invalid_signature" // 401: a webhook that doesn't match its secret
  | "rpc_timeout" // the other side didn't answer
  | "rpc_unknown_method" // the other side doesn't handle the method
  | "rpc_error" // the other side's handler failed without a code
  | (string & {});

/** Every failure the SDK reports: an API error, a refused action, a network problem. */
export class DroidHubError extends Error {
  /** HTTP status for API errors; 0 when the request never got an answer. */
  readonly status: number;
  /** Machine-readable reason, such as `not_found`, `insufficient_scope` or `rate_limited`. */
  readonly code: DroidHubErrorCode;
  /** Seconds to wait before trying again, when the API said so. */
  readonly retryAfter?: number;
  /**
   * The API's id for the request (`req_…`, its X-Request-Id header). Find it
   * in the console's Logs, and quote it when you report a problem.
   */
  readonly requestId?: string;

  constructor(code: DroidHubErrorCode, message: string, status = 0, retryAfter?: number, requestId?: string) {
    super(message);
    this.name = "DroidHubError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.requestId = requestId;
  }
}
