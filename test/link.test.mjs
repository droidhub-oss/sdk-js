// The data link against a stand-in for the relay: joining, coming back after
// a drop, what ends a connection, and data on a slow link. Run with `npm test`.
import { DroidHubError } from "../packages/sdk/dist/node.js";
import { joinRoom } from "@droidhub/sdk/internal";
import { encodePayload } from "../packages/sdk/dist/link.js";
import { check, rejects, sleep, summary } from "./check.mjs";
import { FakeRelay, ready } from "./relay.mjs";

globalThis.WebSocket = FakeRelay;

const grant = (over = {}) => ({
  data: { kind: "websocket", url: "wss://relay.test/v1/connect?room=room_1", token: "grant-token" },
  transport: null,
  room: { id: "room_1" },
  identity: "cam",
  can: ["data.publish"],
  video: null,
  expiresAt: "2026-12-29T00:00:00Z",
  ...over,
});
const only = (can) => (relay) => [ready(relay, { can })];
const until = async (what, fn) => {
  for (let i = 0; i < 400; i++) {
    if (fn()) return true;
    await sleep(10);
  }
  check(`timed out waiting for ${what}`, false);
};
const record = (conn) => {
  const seen = [];
  for (const event of ["reconnecting", "reconnected", "disconnected", "paused", "participant.joined", "participant.left"]) {
    conn.on(event, (value) => seen.push(value === undefined ? event : `${event}:${value?.identity ?? value?.reason ?? value}`));
  }
  return seen;
};

/* -------------------------------------------------------------- joining */

{
  FakeRelay.reset();
  FakeRelay.answer = (relay) => [
    ready(relay, { can: ["data.publish"], participants: [{ identity: "pilot", name: "Pilot", can: ["data.publish"], video: null }] }),
    { t: "data", topic: "hi", from: "pilot", text: "early" },
    { t: "data", topic: "bin", from: null, b64: "AAEC" },
    { t: "left", participant: { identity: "pilot", name: "Pilot", can: ["data.publish"], video: null } },
  ];
  const conn = await joinRoom(grant());
  const relay = FakeRelay.last;
  const got = [];
  const failsafe = conn.failsafe({ topics: ["hi"], timeoutMs: 0 });
  conn.on("participant.joined", (p) => got.push(`joined ${p.identity}`));
  conn.data.on("*", (m) => got.push([m.topic, m.from, m.topic === "bin" ? [...m.bytes].join() : m.text()].join(" ")));
  check("it says hello with the grant's token, and who it is", relay.hello.v === 2 && relay.hello.token === "grant-token" && /^js\//.test(relay.hello.sdk) && !("ticket" in relay.hello));
  check("participants() is who's there now", conn.participants().length === 0);
  await sleep(5);
  check("messages from before connect() returned reach a handler added right after", got.join("|") === "hi pilot early|bin  0,1,2", got.join("|"));
  check("in order with who left since: a command isn't replayed after its sender went", failsafe.reason === "sender_left", failsafe.state);

  await conn.data.send("drive", '{"l":1}', { reliable: false, to: ["pilot"] });
  await conn.data.send("blob", new Uint8Array([0, 1, 2]));
  check("messages go out as the relay expects", JSON.stringify(relay.messages) === JSON.stringify([
    { t: "data", topic: "drive", text: '{"l":1}', to: ["pilot"], reliable: false },
    { t: "data", topic: "blob", b64: "AAEC", reliable: true },
  ]), JSON.stringify(relay.messages));

  const refusals = [];
  conn.on("refused", (r) => refusals.push(r));
  relay.push({ t: "refused", topic: "drive", code: "rate_limited", message: "Too fast." });
  check('a message the relay wouldn\'t carry is told ("refused")', refusals[0]?.topic === "drive" && refusals[0].error instanceof DroidHubError && refusals[0].error.code === "rate_limited");

  const noVideo = await rejects(conn.video.publish({ width: 1, height: 1 }));
  check("a data-only connection can't publish video", noVideo?.code === "insufficient_capability");

  const seen = record(conn);
  await conn.disconnect();
  check("disconnect() says goodbye", relay.received.at(-1).t === "leave" && relay.closed && seen.join() === "disconnected:client", seen.join());
  await sleep(400);
  check("and doesn't come back", FakeRelay.all.length === 1);
}

{
  FakeRelay.reset();
  FakeRelay.answer = () => [{ t: "error", code: "room_full", message: "This room is full.", retry: 30 }];
  const full = await rejects(joinRoom(grant()));
  check("a refusal to join says why, and when to try again", full?.code === "room_full" && full.retryAfter === 30, JSON.stringify(full));
  FakeRelay.answer = () => [{ t: "error", code: "grant_rejected", message: "Used.", retry: 1 }];
  check("a grant that's no good is connect_failed", (await rejects(joinRoom(grant())))?.code === "connect_failed");

  FakeRelay.reset();
  FakeRelay.answer = (relay) => (relay.n === 1 ? [{ t: "error", code: "shutting_down", message: "Restarting.", retry: 1 }] : [ready(relay)]);
  const conn = await joinRoom(grant());
  check("a relay that's restarting is asked again, with the same grant", FakeRelay.all.length === 2 && FakeRelay.last.hello.token === "grant-token");
  await conn.disconnect();
}

{
  const none = await rejects(joinRoom(grant({ data: null })));
  check("a server without a data service is refused, saying so", none?.code === "unsupported_transport" && /data service/.test(none.message));
  const other = await rejects(joinRoom(grant({ data: { kind: "webtransport", url: "", token: "" } })));
  check("so is a kind this version doesn't know", other?.code === "unsupported_transport" && /Update/.test(other.message));

  FakeRelay.reset();
  let left = 0;
  const media = async () => {
    await sleep(20);
    throw new DroidHubError("connect_failed", "no media");
  };
  const failed = await rejects(joinRoom(grant({ transport: { kind: "test", url: "", token: "" } }), media));
  await sleep(5);
  check("media that can't be joined fails the whole connection, and data is left", failed?.message === "no media" && FakeRelay.last.closed);
  FakeRelay.answer = () => [{ t: "error", code: "room_full", message: "Full.", retry: 30 }];
  const slow = async () => (await sleep(20), { video: {}, audio: {}, disconnect: async () => void left++ });
  await rejects(joinRoom(grant({ transport: { kind: "test", url: "", token: "" } }), slow));
  await sleep(40);
  check("and media still joining when data is refused is left once it has", left === 1);
}

/* ---------------------------------------------------------- coming back */

{
  FakeRelay.reset();
  FakeRelay.answer = only(["data.publish"]);
  const conn = await joinRoom(grant());
  const seen = record(conn);
  const failsafe = conn.failsafe({ timeoutMs: 0 });
  await sleep(5);
  FakeRelay.last.push({ t: "data", topic: "drive", from: "pilot", text: "{}" });
  FakeRelay.answer = (relay) => [ready(relay, { can: ["data.publish"], paused: { at: "2026-12-29T10:00:00Z", reason: "held" } })];
  FakeRelay.last.drop();
  await until("reconnecting", () => conn.state === "reconnecting");
  check("a drop: reconnecting, the failsafe stops, and nothing can be sent", failsafe.reason === "reconnecting" && (await rejects(conn.data.send("t", "x")))?.code === "not_connected");
  await until("the return", () => conn.state === "connected");
  check("it comes back with its ticket", FakeRelay.last.hello.ticket === "ticket_1" && !("token" in FakeRelay.last.hello));
  check("and takes in what changed meanwhile", seen.join() === "reconnecting,paused:held,reconnected" && conn.paused?.reason === "held", seen.join());

  FakeRelay.answer = only(["data.publish"]);
  FakeRelay.last.push({ t: "link", state: "reconnecting" });
  check("a relay that lost the room: the same, without a new connection", conn.state === "reconnecting" && (await rejects(conn.data.send("t", "x")))?.code === "not_connected" && FakeRelay.all.length === 2);
  FakeRelay.last.push({ t: "link", state: "connected" });
  check("until it has it back", conn.state === "connected");

  FakeRelay.last.push({ t: "error", code: "shutting_down", message: "Restarting.", retry: 1 });
  await until("the other copy", () => conn.state === "connected" && FakeRelay.all.length === 3);
  check("a relay shutting down: it moves to another with the newest ticket", FakeRelay.last.hello.ticket === "ticket_2" && conn.paused === null);
  await conn.disconnect();
}

for (const [code, reason] of [["superseded", "superseded"], ["removed", "removed"], ["revoked", "removed"], ["room_closed", "room_closed"], ["grant_rejected", "network"]]) {
  FakeRelay.reset();
  const conn = await joinRoom(grant());
  const seen = record(conn);
  FakeRelay.last.push({ t: "error", code, message: code, retry: 1 });
  await sleep(300);
  check(`${code}: it ends as ${reason}, and doesn't come back`, seen.join() === `disconnected:${reason}` && FakeRelay.all.length === 1, seen.join());
}

{
  FakeRelay.reset();
  const conn = await joinRoom(grant());
  const seen = record(conn);
  const now = Date.now;
  FakeRelay.answer = () => null;
  // Nine silent seconds.
  Date.now = () => now() + 9000;
  await until("the silence to be noticed", () => seen.length > 0);
  check("eight seconds of silence is a dead link", seen[0] === "reconnecting");
  // A minute later it still hasn't come back.
  FakeRelay.reachable = false;
  Date.now = () => now() + 80_000;
  await until("the end", () => conn.state === "disconnected");
  Date.now = now;
  check("a minute without coming back ends it", seen.join() === "reconnecting,disconnected:network", seen.join());
}

/* ------------------------------------------------------------ slow links */

{
  FakeRelay.reset();
  FakeRelay.answer = only(["data.publish"]);
  const conn = await joinRoom(grant());
  const relay = FakeRelay.last;
  relay.bufferedAmount = 20_000;
  for (let i = 1; i <= 5; i++) await conn.data.send("stick", String(i), { reliable: false });
  await conn.data.send("stick", "to-one", { reliable: false, to: ["a"] });
  check("a link that's behind: lossy messages wait", relay.messages.length === 0);
  relay.bufferedAmount = 0;
  await sleep(40);
  check("and only the newest of each goes once it catches up", relay.messages.map((m) => m.text).join() === "5,to-one", relay.messages.map((m) => m.text).join());
  relay.received.length = 0;
  relay.bufferedAmount = 20_000;
  await conn.data.send("stick", "6", { reliable: false });
  await conn.data.send("stop", "now");
  check("a reliable message goes at once, after what was sent before it", relay.messages.map((m) => m.text).join() === "6,now", relay.messages.map((m) => m.text).join());
  await conn.disconnect();
}

{
  check("text stays text", JSON.stringify(encodePayload('{"a":1}')) === '{"text":"{\\"a\\":1}"}');
  const control = "\u0001".repeat(15360);
  check("unless its escapes would make it longer than base64", "b64" in encodePayload(control) && encodePayload(control).b64.length === 20480);
  check("bytes are base64", encodePayload(new Uint8Array(3)).b64 === "AAAA");
}

process.exit(summary() ? 1 : 0);
