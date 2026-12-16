// The two packages: @droidhub/sdk alone in Node manages rooms but can't join
// one, and says which package can; @droidhub/sdk-node adds the transport to
// the same copy of @droidhub/sdk. Its own process: once @droidhub/sdk-node is
// imported, the transport stays registered. Run with `npm test`.
import { DroidHub, DroidHubError } from "../packages/sdk/dist/node.js";
import { transportFor } from "@droidhub/sdk/internal";
import { check, summary } from "./check.mjs";

const grant = {
  transport: { kind: "livekit", url: "wss://media.test", token: "token" },
  room: { id: "room_1" },
  identity: "device",
  can: ["data.publish"],
  video: null,
  expiresAt: "2026-12-01T00:00:00Z",
};
const dh = new DroidHub({
  key: "dh_api_test",
  baseUrl: "https://dh.test",
  fetch: async () => new Response(JSON.stringify(grant), { status: 200, headers: { "Content-Type": "application/json" } }),
});

let error;
try {
  await dh.room("room_1").connect();
} catch (err) {
  error = err;
}
check(
  "@droidhub/sdk alone in Node: connect() names @droidhub/sdk-node",
  error instanceof DroidHubError && error.code === "missing_dependency" && /@droidhub\/sdk-node/.test(error.message),
  error?.message
);
check("@droidhub/sdk alone in Node: no transport is registered", transportFor("livekit") === undefined);

const node = await import("../packages/sdk-node/dist/index.js");
check("@droidhub/sdk-node registers the Node transport", typeof transportFor("livekit") === "function");
check("@droidhub/sdk-node re-exports the same client and error classes", node.DroidHub === DroidHub && node.DroidHubError === DroidHubError);

summary();
