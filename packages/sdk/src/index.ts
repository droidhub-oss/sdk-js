/**
 * @droidhub/sdk: connect any app to a DroidHub room. Send video in and get
 * video out, send and receive real-time data, and manage rooms, keys and
 * orgs. What the video and data mean is up to your app.
 *
 * The runtime entry points (node, browser) add what carries video and audio; package.json picks the right one.
 */
export { DroidHub } from "./client.js";
export type { AuditListOptions, DroidHubOptions, Events, RoomHandle, Rooms, WebhookEndpointInput } from "./client.js";
export { DroidHubError } from "./errors.js";
export { VERSION } from "./version.js";
export type { DroidHubErrorCode } from "./errors.js";
export type {
  AudioElementLike,
  AudioFormat,
  AudioFrame,
  AudioPublishOptions,
  ConnectionState,
  DataMessage,
  DisconnectReason,
  Failsafe,
  FailsafeOptions,
  FailsafeReason,
  FailsafeState,
  FrameSource,
  LocalAudio,
  LocalVideo,
  MediaElementLike,
  MediaTrackLike,
  Participant,
  RemoteAudio,
  RemoteVideo,
  RoomConnection,
  RpcCallOptions,
  RpcContext,
  RpcHandler,
  SendOptions,
  VideoFrame,
  VideoPublishOptions,
} from "./connection.js";
export type * from "./types.js";
