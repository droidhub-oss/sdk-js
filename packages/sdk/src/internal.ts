/**
 * For DroidHub's own transport packages (@droidhub/sdk-node): what a
 * transport needs to register itself and build a connection. Not a public
 * API. It changes with the SDK's version, which is why @droidhub/sdk-node
 * depends on one exact version of @droidhub/sdk.
 */
export * from "./connection.js";
export * from "./failsafe.js";
export * from "./media.js";
export * from "./room.js";
export * from "./transports/shared.js";
export { DroidHubError } from "./errors.js";
export type * from "./types.js";
