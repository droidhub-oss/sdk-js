// What a server can do to a room it doesn't sit in, and what connections
// hear about it: who's connected, changing what they may do, sending data
// from the server, the pause, RPC between connections, sessions, and the
// org (keys, invitations, members, webhooks), media settings, the event log
// and webhook deliveries. Needs an API key with every scope.
import { DroidHub, DroidHubError } from "../packages/sdk-node/dist/index.js";
import { apiKey, baseUrl, check, rejects, sleep, summary, waitFor } from "./lib.mjs";

const dh = new DroidHub({ key: apiKey, baseUrl });
const cleanup = [];
const open = [];

/**
 * Join, retrying a join that never finishes connecting. rtc-node on macOS
 * sometimes stalls in ICE against a media server on the same machine.
 */
async function join(key, roomId, options) {
  for (let attempt = 1; ; attempt++) {
    try {
      const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect(options);
      open.push(conn);
      return conn;
    } catch (error) {
      if (attempt >= 8 || error?.code !== "connect_failed") throw error;
    }
  }
}

/** Every message on a topic, as text, with its sender. */
function collect(conn, topic) {
  const got = [];
  conn.data.on(topic, (m) => got.push({ from: m.from, text: m.text() }));
  return got;
}

/** A 440 Hz tone, 10 ms frames at 48 kHz mono, pushed at real time until stopped. */
function playTone(mic) {
  let playing = true;
  let t = 0;
  const done = (async () => {
    while (playing) {
      const samples = new Int16Array(480);
      for (let i = 0; i < samples.length; i++) samples[i] = Math.round(8000 * Math.sin((2 * Math.PI * 440 * (t + i)) / 48000));
      t += samples.length;
      await mic.pushFrame({ sampleRate: 48000, channels: 1, samples }).catch(() => (playing = false));
    }
  })();
  return async () => {
    playing = false;
    await done;
  };
}

/** The loudest RMS level in about `ms` of received sound. */
async function loudness(sound, ms = 1500) {
  let loudest = 0;
  let first;
  const until = Date.now() + ms;
  for await (const frame of sound.frames()) {
    first ??= frame;
    let sum = 0;
    for (const v of frame.samples) sum += v * v;
    loudest = Math.max(loudest, Math.sqrt(sum / frame.samples.length));
    if (Date.now() > until) break;
  }
  return { loudest, first };
}

const firstOf = (conn, kind, from) =>
  new Promise((resolve) => {
    const pick = (s) => (!from || s.from === from) && resolve(s);
    conn[kind].streams().forEach(pick);
    conn[kind].on("stream", pick);
  });

/** RGBA frames of one colour, pushed until stopped. */
function pushFrames(video, width = 160, height = 90) {
  const data = new Uint8Array(width * height * 4).fill(255);
  const timer = setInterval(() => video.pushFrame({ width, height, format: "rgba", data }), 50);
  return () => clearInterval(timer);
}

try {
  const room = await dh.room.create({ name: "SDK platform test", hls: "off" });
  cleanup.push(() => dh.room(room.id).delete());
  const handle = dh.room(room.id);

  /* --------------------------------------------------------- whoami */
  const me = await dh.whoami();
  check("dh.whoami() for an API key", me.kind === "api" && me.scopes.includes("rooms:write") && me.orgId, me.scopes?.join(" "));
  const bobKey = await handle.keys.create({ identity: "bob", can: ["video.receive", "data.publish"], label: "bob" });
  const asBob = await new DroidHub({ key: bobKey.streamKey, baseUrl }).whoami();
  check("dh.whoami() for a stream key", asBob.kind === "stream" && asBob.roomId === room.id && asBob.identity === "bob" && asBob.keyId === bobKey.key.id);
  check("dh.keys.get", (await dh.keys.get(bobKey.key.id)).label === "bob");
  check("a new room isn't paused", (await handle.get()).paused === null);

  /* ----------------------------------------------- who's connected */
  const alice = await join(apiKey, room.id, { identity: "alice", name: "Alice" });
  const bob = await join(bobKey.streamKey, room.id);
  const listed = await handle.participants.list();
  check("participants.list", listed.map((p) => p.identity).sort().join() === "alice,bob", listed.map((p) => p.identity).join());
  const bobInfo = await handle.participants.get("bob");
  check("participants.get", bobInfo?.keyId === bobKey.key.id && bobInfo.can.join() === "video.receive,data.publish" && bobInfo.video === null);
  check("participants.get for nobody is null", (await handle.participants.get("nobody")) === null);
  const viaKey = await new DroidHub({ key: bobKey.streamKey, baseUrl }).room(room.id).participants.list();
  check("a room's stream key sees who's connected", viaKey.length === 2);

  /* ------------------------------------- changing what a connection may do */
  await waitFor("alice to see bob", async () => alice.participants().some((p) => p.identity === "bob"), 1000);
  const bobCan = [];
  bob.on("capabilities", (can) => bobCan.push(can.join()));
  const aliceSees = [];
  alice.on("participant.updated", (p) => aliceSees.push(`${p.identity}:${p.can.join()}`));
  const muted = await handle.participants.update("bob", { can: ["video.receive"] });
  check("participants.update takes data.publish away", muted.can.join() === "video.receive");
  await waitFor("bob to hear it", async () => bobCan.includes("video.receive"));
  check('the connection hears it ("capabilities") and its can follows', bob.can.join() === "video.receive");
  const refused = await rejects(bob.data.send("chat", "hi"));
  check("and the SDK stops it sending", refused?.code === "insufficient_capability");
  await waitFor("alice to hear it", async () => aliceSees.includes("bob:video.receive"));
  check('others hear it too ("participant.updated")', true);
  await handle.participants.update("bob", { can: ["video.receive", "data.publish"] });
  await waitFor("bob to get data back", async () => bob.can.includes("data.publish"));
  const chat = collect(alice, "chat");
  await bob.data.send("chat", "back");
  await waitFor("bob's message", async () => chat.some((m) => m.text === "back"));
  check("given back, it sends again", chat.find((m) => m.text === "back")?.from === "bob");
  const fixed = await rejects(handle.participants.update("bob", { can: ["video.publish", "video.receive"] }));
  check("video.publish can't change on a live connection", fixed?.code === "publish_fixed" && fixed.status === 409);
  const nobody = await rejects(handle.participants.update("nobody", { can: ["video.receive"] }));
  check("updating nobody is a 404", nobody?.code === "not_connected" && nobody.status === 404);

  /* ------------------------------------------- data from the server */
  const aliceCmd = collect(alice, "cmd");
  const bobCmd = collect(bob, "cmd");
  const sent = await handle.data.send("cmd", "to everyone");
  await waitFor("the server's message", async () => aliceCmd.length && bobCmd.length);
  check("room.data.send reaches everyone, from nobody", sent.sent && aliceCmd[0].text === "to everyone" && aliceCmd[0].from === null);
  await handle.data.send("cmd", new Uint8Array([1, 2, 3]), { to: ["bob"] });
  await waitFor("bob's bytes", async () => bobCmd.length === 2);
  await sleep(300);
  check("bytes, to one identity only", bobCmd[1].text === "\u0001\u0002\u0003" && aliceCmd.length === 1);

  /* -------------------------------------------------------- RPC */
  alice.rpc.handle("add", ({ a, b }) => a + b);
  alice.rpc.handle("fail", () => {
    throw new DroidHubError("no_luck", "Nothing to see here.");
  });
  const everything = [];
  alice.data.on("*", (m) => everything.push(m.topic));
  check("rpc.call gets the answer", (await bob.rpc.call("alice", "add", { a: 2, b: 3 })) === 5);
  const failed = await rejects(bob.rpc.call("alice", "fail"));
  check("a handler's error reaches the caller", failed?.code === "no_luck" && failed.message === "Nothing to see here.");
  const unknown = await rejects(bob.rpc.call("alice", "nope"));
  check("an unknown method is refused", unknown?.code === "rpc_unknown_method");
  const silent = await rejects(bob.rpc.call("nobody", "add", {}, { timeoutMs: 500 }));
  check("a call nobody answers times out", silent?.code === "rpc_timeout");
  check('RPC traffic stays out of "*"', !everything.includes("dh.rpc"));

  /* ------------------------------------------------------- pause */
  const bobPaused = [];
  bob.on("paused", (p) => bobPaused.push(p));
  const pause = await handle.pause("test pause");
  check("room.pause pauses it", pause.reason === "test pause" && (await handle.get()).paused?.reason === "test pause");
  await waitFor("bob to hear the pause", async () => bobPaused.length === 1);
  check('connections hear it ("paused") and see it', bob.paused?.reason === "test pause" && bobPaused[0].reason === "test pause");
  const stopped = await rejects(bob.data.send("chat", "during"));
  check("nobody can send while it's paused", stopped?.code === "room_paused");
  const serverStopped = await rejects(handle.data.send("cmd", "during"));
  check("not even the server", serverStopped?.code === "room_paused" && serverStopped.status === 409);
  check("rooms list shows it", (await dh.room.list()).find((r) => r.id === room.id)?.paused?.reason === "test pause");
  await handle.resume();
  await waitFor("bob to hear it resumed", async () => bobPaused.length === 2);
  check("room.resume resumes it, and connections hear that", bob.paused === null && bobPaused[1] === null);
  const after = collect(alice, "after");
  await waitFor("bob's data permission back", async () => {
    await bob.data.send("after", "ok").catch(() => {});
    await sleep(200);
    return after.length > 0;
  });
  check("data flows again after it's resumed", after[0].from === "bob");

  /* ------------------------------ video.receive granted mid-connection */
  const cam = await join(apiKey, room.id, { identity: "cam", can: ["video.publish"] });
  const video = await cam.video.publish({ width: 160, height: 90 });
  const stopFrames = pushFrames(video);
  cleanup.push(async () => stopFrames());
  const dataOnly = await join(apiKey, room.id, { identity: "data-only", can: ["data.publish"] });
  const tooLate = await rejects(handle.participants.update("data-only", { can: ["video.receive", "data.publish"] }));
  check("the list says who joined for data alone", (await handle.participants.get("data-only"))?.media === false && (await handle.participants.get("cam"))?.media === true);
  check("a connection that joined for data alone can't be given video", tooLate?.code === "media_fixed" && tooLate.status === 409, tooLate?.code);
  await dataOnly.disconnect();
  const carol = await join(apiKey, room.id, { identity: "carol", can: ["audio.receive", "data.publish"] });
  await sleep(1500);
  check("a connection without video.receive gets no video", carol.video.streams().length === 0);
  const carolStream = new Promise((resolve) => carol.video.on("stream", resolve));
  await handle.participants.update("carol", { can: ["video.receive", "data.publish"] });
  const got = await Promise.race([carolStream, sleep(10000).then(() => null)]);
  check("granted video.receive, it starts getting video", got?.from === "cam", got?.from);
  if (got) {
    const reader = got.frames()[Symbol.asyncIterator]();
    const first = await Promise.race([reader.next(), sleep(10000).then(() => null)]);
    await reader.return?.();
    check("frames and all", first?.value?.width === 160);
  }

  /* ------------------------------------------------------------ audio */
  const speakerKey = await handle.keys.create({ identity: "speaker", can: ["audio.publish"] });
  const speaker = await join(speakerKey.streamKey, room.id);
  const listener = await join(apiKey, room.id, { identity: "listener", can: ["audio.receive"] });
  const watcher = await join(apiKey, room.id, { identity: "watcher", can: ["video.receive"] });
  const heard = firstOf(listener, "audio", "speaker");
  const mic = await speaker.audio.publish({ sampleRate: 48000, channels: 1 });
  const stopTone = playTone(mic);
  cleanup.push(stopTone);
  const sound = await Promise.race([heard, sleep(10000).then(() => null)]);
  check("audio.publish in Node, heard by an audio.receive connection", sound?.from === "speaker", sound?.from);
  const level = sound ? await loudness(sound) : { loudest: 0 };
  check("as 16-bit PCM at 48 kHz", level.first?.sampleRate === 48000 && level.first.channels === 1 && level.first.samples instanceof Int16Array);
  check("and it's the tone, not silence", level.loudest > 2000, `RMS ${Math.round(level.loudest)}`);
  check("a video-only connection takes no audio", watcher.audio.streams().length === 0 && watcher.video.streams().length === 1);
  check("the API shows who may publish audio", (await handle.participants.get("speaker"))?.can.join() === "audio.publish");
  const wrongFormat = await rejects(mic.pushFrame({ sampleRate: 16000, channels: 1, samples: new Int16Array(160) }));
  check("frames must match the published format", wrongFormat?.code === "invalid_request");
  await mic.mute();
  check("mute() and muted", mic.muted === true);
  await mic.unmute();

  // Receiving follows capabilities, per kind.
  const listenerEnded = new Promise((resolve) => listener.audio.on("ended", resolve));
  await handle.participants.update("listener", { can: ["video.receive"] });
  check("taking audio.receive away ends the sound", (await Promise.race([listenerEnded, sleep(8000).then(() => null)]))?.from === "speaker");
  check("and its video arrives instead", !!(await Promise.race([firstOf(listener, "video"), sleep(8000).then(() => null)])));
  const heardAgain = firstOf(listener, "audio", "speaker");
  await handle.participants.update("listener", { can: ["video.receive", "audio.receive"] });
  check("given back, the sound comes back", (await Promise.race([heardAgain, sleep(8000).then(() => null)]))?.from === "speaker");

  // Muting someone from the server.
  const speakerEnded = new Promise((resolve) => listener.audio.on("ended", resolve));
  await handle.participants.update("speaker", { can: ["data.publish"] });
  const silenced = await Promise.race([speakerEnded, sleep(8000).then(() => null)]);
  check("taking audio.publish away mutes them for everyone", silenced?.from === "speaker");
  await stopTone();
  const refusedMic = await rejects(speaker.audio.publish({ sampleRate: 48000, channels: 1 }));
  check("and they can't publish again", refusedMic?.code === "insufficient_capability");
  await handle.participants.update("speaker", { can: ["audio.publish"] });
  const back = firstOf(listener, "audio", "speaker");
  const mic2 = await speaker.audio.publish({ sampleRate: 48000, channels: 1 });
  const stopTone2 = playTone(mic2);
  cleanup.push(stopTone2);
  check("given back, they publish again", (await Promise.race([back, sleep(10000).then(() => null)]))?.from === "speaker");
  await stopTone2();
  await mic2.stop();

  /* ------------------------------------------------------ sessions */
  const sessions = await waitFor("a session", async () => {
    const list = await handle.sessions();
    return list.length ? list : null;
  });
  check("room.sessions shows the live period a video stream opened", sessions[0].startedAt && sessions[0].endedAt === null);
  check("and the room is live", (await handle.get()).status === "live");
  stopFrames();

  /* --------------------------------------------------- removing someone */
  const bobGone = new Promise((resolve) => bob.on("disconnected", resolve));
  await handle.participants.remove("bob");
  await Promise.race([bobGone, sleep(8000)]);
  check("participants.remove disconnects them", bob.state === "disconnected");
  check("and they're gone from the list", !(await handle.participants.list()).some((p) => p.identity === "bob"));
  const removeAgain = await rejects(handle.participants.remove("bob"));
  check("removing someone who isn't there is a 404", removeAgain?.code === "not_connected");

  /* ------------------------------------------------------------ org */
  const org = await dh.org.get();
  const renamed = await dh.org.update({ name: `${org.name} (renamed)` });
  check("dh.org.update", renamed.name === `${org.name} (renamed)`);
  await dh.org.update({ name: org.name });
  const badSlug = await rejects(dh.org.update({ slug: "Not A Slug" }));
  check("a bad slug is refused", badSlug?.code === "invalid_request");

  const monthly = await dh.org.keys.create({ name: "SDK expiring", permissions: { rooms: ["read"] }, expiresIn: "30d" });
  cleanup.push(() => dh.org.keys.delete(monthly.key.id));
  const days = (new Date(monthly.key.expiresAt) - Date.now()) / 86_400_000;
  check('org.keys.create with expiresIn "30d"', days > 29.9 && days <= 30.01, days.toFixed(2));
  check("org.keys.get", (await dh.org.keys.get(monthly.key.id)).name === "SDK expiring");
  const tooShort = await rejects(dh.org.keys.create({ name: "x", permissions: { rooms: ["read"] }, expiresIn: "1h" }));
  check("an API key lasts at least a day", tooShort?.code === "invalid_request");
  check("a new API key isn't a server key", monthly.key.server === false);
  const backend = await dh.org.keys.create({ name: "SDK server", permissions: { rooms: ["read"] }, server: true });
  cleanup.push(() => dh.org.keys.delete(backend.key.id));
  check("org.keys.create with server: true", backend.key.server === true);
  check("whoami says it's a server key", (await new DroidHub({ key: backend.apiKey, baseUrl }).whoami()).server === true);
  check("org.keys.update unticks it", (await dh.org.keys.update(backend.key.id, { server: false })).server === false);

  const email = `sdk-test-${Date.now()}@example.com`;
  const invited = await dh.org.invitations.create({ email, role: "admin" });
  cleanup.push(() => dh.org.invitations.cancel(invited.invitation.id));
  check("org.invitations.create", invited.invitation.email === email && invited.invitation.role === "admin" && invited.acceptUrl.includes(`/invite/${invited.invitation.id}`));
  check("org.invitations.list", (await dh.org.invitations.list()).some((i) => i.id === invited.invitation.id));
  const twice = await rejects(dh.org.invitations.create({ email }));
  check("one invitation per email at a time", twice?.code === "already_invited");
  await dh.org.invitations.cancel(invited.invitation.id);
  check("org.invitations.cancel", !(await dh.org.invitations.list()).some((i) => i.id === invited.invitation.id));

  const owner = (await dh.org.members.list()).find((m) => m.role === "owner");
  const ownerSafe = await rejects(dh.org.members.update(owner.userId, { role: "member" }));
  check("owners can't be changed through the API", ownerSafe?.code === "owner_protected");
  const narrow = await dh.org.keys.create({ name: "SDK narrow", permissions: { org: ["read", "write"] } });
  cleanup.push(() => dh.org.keys.delete(narrow.key.id));
  const tooNarrow = await rejects(new DroidHub({ key: narrow.apiKey, baseUrl }).org.invitations.create({ email }));
  check("inviting takes a key with every scope", tooNarrow?.code === "insufficient_scope");

  const hook = await dh.org.webhooks.create("https://example.com/droidhub-sdk-test");
  cleanup.push(() => dh.org.webhooks.delete(hook.id));
  const paused = await dh.org.webhooks.update(hook.id, { enabled: false });
  check("org.webhooks.update pauses an endpoint", paused.enabled === false && (await dh.org.webhooks.list()).find((h) => h.id === hook.id)?.enabled === false);
  const tested = await dh.org.webhooks.test(hook.id);
  check("org.webhooks.test reports how it answered", typeof tested.ok === "boolean" && (typeof tested.status === "number" || typeof tested.error === "string"), JSON.stringify(tested));

  /* -------------------------------------------------- media settings */
  const orgBefore = await dh.org.settings.get();
  const putOrgBack = () =>
    dh.org.settings.update({
      video: { codec: orgBefore.overrides.video?.codec ?? null },
      newRooms: { hls: orgBefore.overrides.newRooms?.hls ?? null },
    });
  cleanup.push(putOrgBack);
  check("org.settings.get returns the effective settings and the overrides", typeof orgBefore.settings.video.resolution === "string" && typeof orgBefore.overrides === "object");
  const orgAfter = await dh.org.settings.update({ video: { codec: "h264" }, newRooms: { hls: "off" } });
  check("org.settings.update sets fields", orgAfter.settings.video.codec === "h264" && orgAfter.overrides.video?.codec === "h264" && orgAfter.settings.newRooms.hls === "off");

  const studio = await dh.room.create({ name: "SDK settings test", settings: { video: { resolution: "1080p", framerate: 15 }, audio: { quality: "music" } } });
  cleanup.push(() => dh.room(studio.id).delete());
  check("room.create with settings", (await dh.room(studio.id).settings.get()).overrides.video?.resolution === "1080p");
  check("a new room takes the organisation's newRooms.hls", studio.hls === "off");
  const studioSettings = await dh.room(studio.id).settings.get();
  check("a room inherits what it doesn't set", studioSettings.settings.video.codec === "h264" && studioSettings.overrides.video?.codec === undefined);
  const studioGrant = await dh.room(studio.id).grant({ identity: "settings-probe", can: ["video.publish"] });
  const gm = studioGrant.media;
  check(
    "the grant carries the room's media as numbers",
    gm?.video.width === 1920 && gm.video.height === 1080 && gm.video.framerate === 15 && gm.video.codec === "h264" && typeof gm.video.maxBitrateKbps === "number" && gm.audio.maxBitrateKbps === 48,
    JSON.stringify(gm)
  );
  const inherited = await dh.room(studio.id).settings.update({ video: { framerate: null } });
  check("null inherits again", inherited.settings.video.framerate === orgAfter.settings.video.framerate && inherited.overrides.video?.framerate === undefined);
  const outside = await rejects(dh.room(studio.id).settings.update({ video: { framerate: 25 } }));
  check("a value outside the choices is refused", outside?.code === "invalid_request" && outside.status === 400);
  const viaStreamKey = await rejects(new DroidHub({ key: bobKey.streamKey, baseUrl }).org.settings.get());
  check("a stream key can't read the organisation's settings", viaStreamKey?.code === "insufficient_scope");

  const probe = await join(apiKey, studio.id, { identity: "probe", can: ["video.publish", "audio.publish"] });
  check("conn.media is the room's", probe.media?.video.resolution === "1080p" && probe.media.audio.quality === "music");
  const probeVideo = await probe.video.publish({ width: 320, height: 180 }, { framerate: 30, codec: "vp8" });
  check("publishing with the room's settings and per-call options works", probeVideo.name === "main");
  await probeVideo.stop();

  await dh.room(studio.id).settings.update({ room: { maxConnections: 1 } });
  const full = await rejects(dh.room(studio.id).grant({ identity: "second" }));
  check("a room at its maxConnections refuses another connection", full?.code === "room_full" && full.status === 409, full?.code);
  check("the identity already in it can still reconnect", (await dh.room(studio.id).grant({ identity: "probe" })).identity === "probe");
  await probe.disconnect();
  await putOrgBack();

  /* ------------------------------------------------------------ events */
  const joinedEvent = await waitFor("participant.joined in the event log", async () => {
    const { events } = await dh.events.list({ roomId: room.id, type: "participant.joined" });
    return events.find((e) => e.data.identity === "alice");
  }, 20000);
  check("events.list shows participant.joined, typed", joinedEvent.roomId === room.id && joinedEvent.data.kind === "peer" && joinedEvent.id.startsWith("evt_"));
  const onePerPage = await dh.events.list({ roomId: room.id, limit: 1 });
  check("events.list pages", onePerPage.events.length === 1 && typeof onePerPage.next === "string");
  const walked = [];
  for await (const event of dh.events.iterate({ roomId: room.id, pageSize: 2 })) {
    walked.push(event);
    if (walked.length >= 5) break;
  }
  const ordered = walked.every((e, i) => i === 0 || e.createdAt <= walked[i - 1].createdAt);
  check("events.iterate walks the pages, newest first", walked.length === 5 && new Set(walked.map((e) => e.id)).size === 5 && ordered);
  const live = await dh.events.list({ roomId: room.id, type: "stream.live" });
  check("events.list filters by type", live.events.length > 0 && live.events.every((e) => e.type === "stream.live"));

  /* ------------------------------------------- webhook events and deliveries */
  const listening = await dh.org.webhooks.create({ url: "https://example.com/droidhub-sdk-events", events: ["participant.joined", "stream.live"] });
  cleanup.push(() => dh.org.webhooks.delete(listening.id));
  check("webhooks.create with events", listening.events?.join() === "participant.joined,stream.live" && listening.secret.startsWith("whsec_"));
  const unknownType = await rejects(dh.org.webhooks.create({ url: "https://example.com/x", events: ["nope"] }));
  check("an unknown event type is refused", unknownType?.code === "invalid_request");
  check("webhooks.update resets events to the default", (await dh.org.webhooks.update(listening.id, { events: null })).events === null);
  await dh.org.webhooks.update(listening.id, { events: ["participant.joined"] });
  const caller = await join(apiKey, room.id, { identity: "event-probe" });
  await caller.disconnect();
  const delivered = await waitFor("a delivery of participant.joined", async () => {
    const { deliveries } = await dh.org.webhooks.deliveries(listening.id);
    return deliveries.find((d) => d.eventType === "participant.joined");
  }, 20000);
  check("webhooks.deliveries lists the attempt", typeof delivered.ok === "boolean" && delivered.attempt >= 1 && typeof delivered.durationMs === "number");
  const detail = await dh.org.webhooks.delivery(listening.id, delivered.id);
  check("webhooks.delivery has the body it sent", JSON.parse(detail.body).id === delivered.eventId && detail.endpointId === listening.id);
  const resent = await dh.org.webhooks.redeliver(listening.id, delivered.id);
  check("webhooks.redeliver makes a new attempt", resent.id !== delivered.id && resent.eventId === delivered.eventId && resent.attempt > delivered.attempt);
  const listedHook = (await dh.org.webhooks.list()).find((h) => h.id === listening.id);
  check("webhooks.list shows the latest delivery", typeof listedHook?.lastDelivery?.ok === "boolean" && !!listedHook.lastDelivery.createdAt);
  const newestDelivery = await dh.org.webhooks.deliveries(listening.id, { limit: 1 });
  check("webhooks.deliveries pages", newestDelivery.deliveries.length === 1);

  /* -------------------------------------------------------- retries */
  let calls = 0;
  const flaky = new DroidHub({
    key: apiKey,
    baseUrl,
    fetch: async (url, init) => {
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ error: { code: "busy", message: "busy" } }), { status: 503 });
      return fetch(url, init);
    },
  });
  check("a read that hits a 503 is retried", (await flaky.org.get()).id === org.id && calls === 2);
  calls = 0;
  const write = await rejects(flaky.room.create({ name: "never", hls: "off" }));
  check("a write isn't", write?.status === 503 && calls === 1);
  calls = 0;
  const once = new DroidHub({ key: apiKey, baseUrl, maxRetries: 0, fetch: async () => (calls++, new Response("", { status: 503 })) });
  check("maxRetries: 0 turns it off", (await rejects(once.org.get()))?.status === 503 && calls === 1);
} catch (error) {
  check("run completed", false, String(error?.stack ?? error).slice(0, 600));
} finally {
  for (const conn of open) await conn.disconnect().catch(() => {});
  for (const undo of cleanup.reverse()) await undo().catch(() => {});
}
await sleep(300);
process.exit(summary() ? 1 : 0);
