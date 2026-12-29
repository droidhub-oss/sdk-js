// The two packages: @droidhub/sdk alone in Node joins rooms for data, and says
// which package adds video and audio; @droidhub/sdk-node registers them with
// the same copy of @droidhub/sdk. Its own process: once @droidhub/sdk-node is
// imported, the transport stays registered. Run with `npm test`.
import { DroidHub, DroidHubError } from "../packages/sdk/dist/node.js";
import { check, rejects, summary } from "./check.mjs";
import { FakeRelay } from "./relay.mjs";

globalThis.WebSocket = FakeRelay;

const grant = {
  data: { kind: "websocket", url: "wss://relay.test/v1/connect?room=room_1", token: "token" },
  transport: { kind: "livekit", url: "wss://media.test", token: "token" },
  room: { id: "room_1" },
  identity: "device",
  can: ["data.publish"],
  video: null,
  expiresAt: "2026-12-01T00:00:00Z",
};
let answer = grant;
const dh = new DroidHub({
  key: "dh_api_test",
  baseUrl: "https://dh.test",
  fetch: async () => new Response(JSON.stringify(answer), { status: 200, headers: { "Content-Type": "application/json" } }),
});

const error = await rejects(dh.room("room_1").connect());
check(
  "@droidhub/sdk alone in Node: video and audio name @droidhub/sdk-node",
  error instanceof DroidHubError && error.code === "missing_dependency" && /@droidhub\/sdk-node/.test(error.message),
  error?.message
);
check("and nothing was connected", FakeRelay.all.length === 0);
answer = { ...grant, transport: null };
const conn = await dh.room("room_1").connect({ can: ["data.publish"] });
await conn.data.send("hello", "world");
check("@droidhub/sdk alone in Node: data needs nothing else", FakeRelay.last.messages[0]?.text === "world");
await conn.disconnect();

const node = await import("../packages/sdk-node/dist/index.js");
answer = grant;
const unreachable = await rejects(dh.room("room_1").connect());
check("@droidhub/sdk-node adds them", unreachable?.code === "connect_failed" && /video and audio/.test(unreachable.message), unreachable?.message);
check("@droidhub/sdk-node re-exports the same client and error classes", node.DroidHub === DroidHub && node.DroidHubError === DroidHubError);

process.exit(summary() ? 1 : 0);
