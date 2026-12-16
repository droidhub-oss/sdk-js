// The SDK in Node, end to end, shaped like a remote desktop: the app server
// makes a room and mints a stream key for each side, the host publishes its
// screen, and the viewer watches it and sends pointer data back.
import { createHmac } from "node:crypto";
import { DroidHub, DroidHubError } from "../packages/sdk-node/dist/index.js";
import { apiKey, baseUrl, check, rejects, sleep, startHost, summary, waitFor } from "./lib.mjs";

const cleanup = [];
let host;
try {
  /* ------------------------------------------------- the app server */
  const dh = new DroidHub({ key: apiKey, baseUrl });
  const room = await dh.room.create({ name: "SDK test", hls: "off" });
  cleanup.push(() => dh.room(room.id).delete());
  check("dh.room.create", room.id && room.name === "SDK test" && room.hls === "off");
  check("dh.room.list", (await dh.room.list()).some((r) => r.id === room.id));
  check("dh.room(id).update", (await dh.room(room.id).update({ name: "SDK test 1" })).name === "SDK test 1");

  const hostKey = await dh.room(room.id).keys.create({ identity: "host-laptop", can: ["video.publish"], expiresIn: "30m" });
  const minutes = (new Date(hostKey.key.expiresAt) - Date.now()) / 60000;
  check('keys.create with expiresIn "30m"', hostKey.streamKey.startsWith("dh_sk_") && minutes > 28 && minutes <= 31, `${minutes.toFixed(1)} min`);
  const viewerKey = await dh.room(room.id).keys.create({ can: ["video.receive", "data.publish"], label: "viewer" });
  check("dh.room(id).keys.list", (await dh.room(room.id).keys.list()).length === 2);
  const grant = await dh.room(room.id).grant({ identity: "inspector", can: ["data.publish"] });
  check("dh.room(id).grant returns a grant without joining", grant.transport.kind === "livekit" && grant.can.join() === "data.publish");
  const plain = await dh.room(room.id).grant({ identity: "logger" });
  check("an API key's connection receives and sends data unless it asks to publish", plain.can.join() === "video.receive,audio.receive,data.publish" && plain.video === null, plain.can.join());
  const brief = await dh.room(room.id).keys.create({ can: ["video.receive"], expiresIn: 120 });
  const briefGrant = await new DroidHub({ key: brief.streamKey, baseUrl }).room(room.id).grant();
  const outlives = new Date(briefGrant.expiresAt) - new Date(brief.key.expiresAt);
  check("a grant never outlives its key", outlives <= 0 && new Date(briefGrant.expiresAt) - Date.now() > 60_000, `${outlives} ms past the key`);

  /* ------------------------------------------------------ the host */
  host = await startHost(hostKey.streamKey, room.id);
  check("the host connects with its stream key and publishes its screen", host.out.includes("HOST READY host-laptop video.publish"), host.out.trim());

  /* ---------------------------------------------------- the viewer */
  const chose = await rejects(new DroidHub({ key: viewerKey.streamKey, baseUrl }).room(room.id).connect({ identity: "host-laptop" }));
  check("a stream key without an identity can't choose one", chose?.code === "identity_not_allowed" && chose.status === 403, chose?.code);
  const viewer = await new DroidHub({ key: viewerKey.streamKey, baseUrl }).room(room.id).connect();
  const viewerId = viewer.identity;
  check("the viewer connects as a made-up guest", /^guest_/.test(viewerId) && viewer.can.join() === "video.receive,data.publish", viewerId);
  const left = [];
  viewer.on("participant.left", (p) => left.push(p.identity));
  const ended = [];
  viewer.video.on("ended", (v) => ended.push(v.from));
  const screen = await new Promise((resolve) => {
    const existing = viewer.video.streams()[0];
    if (existing) return resolve(existing);
    viewer.video.on("stream", resolve);
  });
  check("the viewer gets the host's video stream", screen.from === "host-laptop" && screen.name === "main");
  let first;
  let count = 0;
  for await (const frame of screen.frames()) {
    first ??= frame;
    if (++count >= 10) break;
  }
  check("frames arrive as RGBA at the host's size", first.width === 320 && first.height === 180 && first.data.length === 320 * 180 * 4, `${first.width}x${first.height}`);
  const middle = (90 * 320 + 160) * 4;
  const pixel = [...first.data.slice(middle, middle + 3)];
  check("and look like the host's screen", Math.abs(pixel[0] - 200) < 40 && Math.abs(pixel[1] - 40) < 40 && Math.abs(pixel[2] - 40) < 40, pixel.join(","));
  const hostInfo = viewer.participants().find((p) => p.identity === "host-laptop");
  check("participants() shows the host and what it may do", hostInfo?.video === "main" && hostInfo.can.join() === "video.publish", JSON.stringify(hostInfo));

  // Sent before the room has announced the viewer: delivered, maybe without a sender.
  await viewer.data.send("pointer", JSON.stringify({ x: 0.1, y: 0.1, buttons: 0 }), { reliable: true });
  await waitFor("the early pointer message", async () => host.out.includes('{"x":0.1,"y":0.1,"buttons":0}'), 5000);
  check("a newcomer's first message arrives even before it's announced", true);
  // Once the host knows the viewer, every message names its sender.
  await waitFor("the host to see the viewer", async () => host.out.includes(`JOINED ${viewerId}`), 10000);
  await viewer.data.send("pointer", JSON.stringify({ x: 0.5, y: 0.25, buttons: 1 }), { reliable: false });
  await waitFor("the pointer message", async () => host.out.includes('{"x":0.5,"y":0.25,"buttons":1}'), 5000);
  check("pointer data reaches the host, from the viewer", host.out.includes(`POINTER ${viewerId} {"x":0.5,"y":0.25,"buttons":1}`));

  const refused = await rejects(viewer.video.publish({ width: 10, height: 10 }));
  check("the SDK refuses what the connection may not do", refused instanceof DroidHubError && refused.code === "insufficient_capability", refused?.message);

  /* ---------------------------------------------------- revocation */
  const revoked = await dh.keys.revoke(hostKey.key.id);
  check("dh.keys.revoke disconnects the holder", revoked.disconnected === 1 && revoked.key.revokedAt);
  await waitFor("the host to be told", async () => host.out.includes("HOST DISCONNECTED"), 10000);
  check("the host's connection hears it was disconnected", true);
  await waitFor("the viewer to be told", async () => left.includes("host-laptop") && ended.includes("host-laptop"), 10000);
  check("the viewer sees the host leave and its video end", true);
  const again = await rejects(new DroidHub({ key: hostKey.streamKey, baseUrl }).room(room.id).connect());
  check("the revoked key can't connect", again instanceof DroidHubError && again.status === 401);
  await viewer.disconnect();

  /* -------------------------------------------------------- errors */
  let badKey;
  try {
    new DroidHub({ key: "nope" });
  } catch (error) {
    badKey = error;
  }
  check("a malformed key is refused up front", badKey?.code === "invalid_key");
  const missing = await rejects(dh.room("no-such-room").get());
  check("API errors come back typed", missing instanceof DroidHubError && missing.status === 404 && missing.code === "not_found");
  const other = await dh.room.create({ name: "SDK test elsewhere", hls: "off" });
  cleanup.push(() => dh.room(other.id).delete());
  const wrong = await rejects(new DroidHub({ key: viewerKey.streamKey, baseUrl }).room(other.id).connect());
  check("a stream key can't open another room", wrong?.code === "wrong_room" && wrong.status === 403);

  /* ----------------------------------------------------------- org */
  check("dh.org.get", (await dh.org.get()).id);
  const made = await dh.org.keys.create({ name: "SDK test", permissions: { rooms: ["read"] } });
  cleanup.push(() => dh.org.keys.delete(made.key.id));
  check("dh.org.keys.create", made.apiKey.startsWith("dh_api_") && made.key.permissions.rooms[0] === "read");
  const narrow = new DroidHub({ key: made.apiKey, baseUrl });
  const listed = await narrow.room.list();
  const tooFar = await rejects(narrow.room.create({ name: "x" }));
  check("the new key works within its scope", listed.some((r) => r.id === room.id) && tooFar?.code === "insufficient_scope");
  await dh.org.keys.delete(made.key.id);
  check("dh.org.keys.delete", (await rejects(narrow.room.list()))?.status === 401);
  check("dh.org.members.list", (await dh.org.members.list()).some((m) => m.role === "owner"));
  const hook = await dh.org.webhooks.create("https://example.com/droidhub-sdk-test");
  cleanup.push(() => dh.org.webhooks.delete(hook.id));
  check("dh.org.webhooks.create returns the secret once", hook.secret.startsWith("whsec_") && !(await dh.org.webhooks.list()).some((h) => "secret" in h));
  await dh.org.webhooks.delete(hook.id);

  /* ------------------------------------------------------ webhooks */
  const body = JSON.stringify({ id: "evt_1", type: "camera.connected", createdAt: new Date().toISOString(), data: { streamId: room.id } });
  const signature = createHmac("sha256", hook.secret).update(body).digest("hex");
  const event = await DroidHub.verifyWebhook(body, signature, hook.secret);
  check("DroidHub.verifyWebhook accepts a real signature", event.type === "camera.connected");
  const tampered = await rejects(DroidHub.verifyWebhook(body.replace("evt_1", "evt_2"), signature, hook.secret));
  check("and refuses a tampered body", tampered?.code === "invalid_signature");

  await dh.room(room.id).delete();
  check("dh.room(id).delete", (await rejects(dh.room(room.id).get()))?.status === 404);
} catch (error) {
  check("run completed", false, String(error?.stack ?? error).slice(0, 500));
} finally {
  host?.kill("SIGTERM");
  for (const undo of cleanup.reverse()) await undo().catch(() => {});
}
await sleep(300);
process.exit(summary() ? 1 : 0);
