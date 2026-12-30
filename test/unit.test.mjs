// Unit tests that need no server: the REST calls against a stubbed fetch,
// and both transports against stand-ins for LiveKit, to see what they
// capture and publish with. Run with `npm test` (after a build).
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { DroidHub, DroidHubError, VERSION } from "../packages/sdk-node/dist/index.js";
import { joinRoom } from "@droidhub/sdk/internal";
import { joinMedia as joinBrowser } from "../packages/sdk/dist/transports/livekit-browser.js";
import { joinMedia as joinNode } from "../packages/sdk-node/dist/livekit-node.js";
import { ConnectionCore, dataMessage } from "../packages/sdk/dist/transports/shared.js";
import { FakeRelay } from "./relay.mjs";
import { check, rejects, sleep, summary } from "./check.mjs";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });

/** A client whose fetch records each request and answers with `answer(request)`. */
function stubbed(answer, options = {}) {
  const requests = [];
  const dh = new DroidHub({
    key: "dh_api_test",
    baseUrl: "https://dh.test",
    ...options,
    fetch: async (url, init) => {
      const request = {
        method: init.method,
        url: new URL(url),
        auth: init.headers.Authorization,
        body: init.body === undefined ? undefined : JSON.parse(init.body),
      };
      requests.push(request);
      return answer(request);
    },
  });
  return { dh, requests };
}

const ok = (body) => () => json(body);

/* ------------------------------------------------------------ settings */

{
  const view = { settings: { video: { codec: "h264" } }, overrides: { video: { codec: "h264" } } };
  const { dh, requests } = stubbed(ok(view));
  const got = await dh.org.settings.get();
  check("org.settings.get reads /org/settings", requests[0].method === "GET" && requests[0].url.pathname === "/api/v2/org/settings" && got.overrides.video.codec === "h264");
  await dh.org.settings.update({ video: { codec: "vp9", framerate: null }, newRooms: { hls: "main" } });
  check(
    "org.settings.update sends the patch, nulls included",
    requests[1].method === "PATCH" && JSON.stringify(requests[1].body) === JSON.stringify({ video: { codec: "vp9", framerate: null }, newRooms: { hls: "main" } })
  );
  await dh.room("room/1").settings.get();
  check("room(id).settings.get reads the room's", requests[2].url.pathname === "/api/v2/rooms/room%2F1/settings");
  await dh.room("room_1").settings.update({ room: { maxConnections: 4 } });
  check("room(id).settings.update patches the room's", requests[3].method === "PATCH" && requests[3].body.room.maxConnections === 4);
}

{
  const { dh, requests } = stubbed(() => json({ room: { id: "room_1", name: "Lab" } }, 201));
  const room = await dh.room.create({ name: "Lab", settings: { video: { resolution: "1080p" } } });
  check("room.create sends settings", room.id === "room_1" && requests[0].body.settings.video.resolution === "1080p");
  await dh.room.create({ name: "Plain" });
  check("and leaves them out when not given", !("settings" in requests[1].body) && !("hls" in requests[1].body));
}

{
  const { dh } = stubbed(() => json({ error: { code: "room_full", message: "This room is full." } }, 409));
  const full = await rejects(dh.room("room_1").grant({ identity: "late" }));
  check("a full room fails with room_full", full instanceof DroidHubError && full.code === "room_full" && full.status === 409);
}

/* ------------------------------------------- versions and timeouts */

{
  const pkg = JSON.parse(readFileSync(new URL("../packages/sdk/package.json", import.meta.url), "utf8"));
  check("VERSION is the package's version", VERSION === pkg.version, `${VERSION} vs ${pkg.version}`);
  const headers = [];
  const dh = new DroidHub({
    key: "dh_api_test",
    baseUrl: "https://dh.test",
    fetch: async (_url, init) => {
      headers.push(init.headers);
      return init.method === "GET" ? json({ rooms: [] }) : json({ room: { id: "room_1" } }, 201);
    },
  });
  await dh.room.list();
  await dh.room.create({ name: "Lab" });
  check(
    "VER-2: every request names the SDK in DroidHub-SDK",
    headers.length === 2 && headers.every((h) => h["DroidHub-SDK"] === `js/${pkg.version}`),
    JSON.stringify(headers)
  );
}

{
  // A fetch that never answers on its own, but gives up when its signal aborts.
  const hanging = (calls) => async (_url, init) => {
    calls.push(init);
    return new Promise((_, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
  };
  const client = (fetch, options = {}) => new DroidHub({ key: "dh_api_test", baseUrl: "https://dh.test", fetch, ...options });

  const calls = [];
  const started = Date.now();
  const read = await rejects(client(hanging(calls), { timeoutMs: 40, maxRetries: 0 }).room.list());
  check(
    "ERR-6: a request with no answer within timeoutMs fails with network_error, status 0",
    read instanceof DroidHubError && read.code === "network_error" && read.status === 0 && Date.now() - started < 1000,
    read?.message
  );
  check("ERR-6: and its fetch is aborted", calls[0]?.signal?.aborted === true);

  const reads = [];
  await rejects(client(hanging(reads), { timeoutMs: 20 }).room.list());
  check("ERR-6: a read that timed out is retried", reads.length === 3, `${reads.length} attempts`);
  const writes = [];
  const write = await rejects(client(hanging(writes), { timeoutMs: 20 }).room.create({ name: "Lab" }));
  check("ERR-6: a write that timed out isn't", writes.length === 1 && write?.code === "network_error", `${writes.length} attempts`);

  // An app's own fetch may ignore the signal; the request still ends.
  const deaf = await rejects(client(() => new Promise(() => {}), { timeoutMs: 20, maxRetries: 0 }).room.list());
  check("ERR-6: a fetch that ignores the signal still times out", deaf?.code === "network_error");
  // So does a body that never finishes.
  const stalled = () => new Response(new ReadableStream({ start() {} }), { status: 200 });
  const slowBody = await rejects(client(async () => stalled(), { timeoutMs: 20, maxRetries: 0 }).room.list());
  check("ERR-6: the timeout covers reading the answer", slowBody?.code === "network_error");

  const seen = [];
  const late = client(async (_url, init) => {
    seen.push(init.signal);
    await sleep(30);
    return json({ rooms: [] });
  }, { timeoutMs: 0 });
  check("ERR-6: timeoutMs 0 sets no limit", Array.isArray(await late.room.list()) && seen[0] === undefined);
  const byDefault = [];
  await client(async (_url, init) => (byDefault.push(init.signal), json({ rooms: [] }))).room.list();
  check("ERR-6: by default a request has a limit", byDefault[0] instanceof AbortSignal);
  const bad = (() => {
    try {
      client(async () => json({}), { timeoutMs: -1 });
    } catch (err) {
      return err;
    }
  })();
  check("ERR-6: a negative timeoutMs is refused", bad?.code === "invalid_request");
}

/* -------------------------------------------------------------- events */

{
  const event = (n) => ({ id: `evt_${n}`, type: "stream.live", roomId: "room_1", data: { streamId: "room_1", name: "Lab" }, createdAt: "2026-12-01T00:00:00Z" });
  const pages = { "": [[event(1), event(2)], "c1"], c1: [[event(3), event(4)], "c2"], c2: [[event(5)], null] };
  const { dh, requests } = stubbed((r) => {
    const [events, next] = pages[r.url.searchParams.get("before") ?? ""];
    return json({ events, next });
  });
  const page = await dh.events.list({ roomId: "room_1", type: "stream.live", limit: 2 });
  const q = requests[0].url.searchParams;
  check("events.list sends its filters", requests[0].url.pathname === "/api/v2/events" && q.get("roomId") === "room_1" && q.get("type") === "stream.live" && q.get("limit") === "2" && !q.has("before"));
  check("and returns the page", page.events.length === 2 && page.next === "c1");

  requests.length = 0;
  const ids = [];
  for await (const e of dh.events.iterate({ roomId: "room_1", pageSize: 2 })) ids.push(e.id);
  check("events.iterate walks every page", ids.join() === "evt_1,evt_2,evt_3,evt_4,evt_5", ids.join());
  check(
    "passing each page's next as before",
    requests.map((r) => r.url.searchParams.get("before")).join() === ",c1,c2" && requests.every((r) => r.url.searchParams.get("limit") === "2" && r.url.searchParams.get("roomId") === "room_1")
  );

  requests.length = 0;
  for await (const e of dh.events.iterate()) if (e.id === "evt_2") break;
  check("stopping early fetches no more pages", requests.length === 1);
  const { dh: plain, requests: bare } = stubbed(ok({ events: [], next: null }));
  await plain.events.list();
  check("no filters, no query string", bare[0].url.search === "");
}

{
  let calls = 0;
  const { dh } = stubbed(() => (calls++, json({ events: [], next: "same" })));
  const seen = [];
  for await (const e of dh.events.iterate({ before: "same" })) seen.push(e);
  check("a cursor that doesn't move ends the iteration", calls === 1 && seen.length === 0);
}

/* ------------------------------------------------------------ webhooks */

{
  const endpoint = { id: "wh_1", url: "https://example.com/hook", enabled: true, events: null, createdAt: "2026-12-01T00:00:00Z" };
  const delivery = { id: "dl_1", eventId: "evt_1", eventType: "stream.live", attempt: 1, ok: false, responseStatus: 500, error: null, durationMs: 120, createdAt: "2026-12-01T00:00:00Z" };
  const { dh, requests } = stubbed((r) => {
    if (r.url.pathname.endsWith("/redeliver")) return json({ delivery: { ...delivery, id: "dl_2", attempt: 2, ok: true, responseStatus: 200 } });
    if (r.url.pathname.endsWith("/deliveries/dl_1")) return json({ delivery: { ...delivery, endpointId: "wh_1", body: "{}" } });
    if (r.url.pathname.endsWith("/deliveries")) return json({ deliveries: [delivery], next: null });
    return json({ endpoint: { ...endpoint, ...(r.body ?? {}), secret: "whsec_x" } });
  });

  const made = await dh.org.webhooks.create({ url: endpoint.url, events: ["participant.joined", "stream.live"] });
  check("webhooks.create takes events", requests[0].body.events.join() === "participant.joined,stream.live" && made.secret === "whsec_x");
  await dh.org.webhooks.create(endpoint.url);
  check("and still takes a URL alone", JSON.stringify(requests[1].body) === JSON.stringify({ url: endpoint.url }));
  await dh.org.webhooks.update("wh_1", { events: null });
  check("webhooks.update can reset events to the default (null)", requests[2].method === "PATCH" && requests[2].body.events === null && !("enabled" in requests[2].body));

  const page = await dh.org.webhooks.deliveries("wh_1", { before: "c1", limit: 10 });
  const q = requests[3].url.searchParams;
  check("webhooks.deliveries pages", requests[3].url.pathname === "/api/v2/org/webhooks/wh_1/deliveries" && q.get("before") === "c1" && q.get("limit") === "10" && page.deliveries[0].id === "dl_1" && page.next === null);
  const one = await dh.org.webhooks.delivery("wh_1", "dl_1");
  check("webhooks.delivery returns one with its body", one.id === "dl_1" && one.body === "{}" && requests[4].method === "GET");
  const again = await dh.org.webhooks.redeliver("wh_1", "dl_1");
  check("webhooks.redeliver posts and returns the new attempt", requests[5].method === "POST" && requests[5].url.pathname === "/api/v2/org/webhooks/wh_1/deliveries/dl_1/redeliver" && again.attempt === 2 && again.ok);
}

{
  const secret = "whsec_test";
  const body = JSON.stringify({ id: "evt_1", type: "participant.joined", createdAt: "2026-12-01T00:00:00Z", data: { streamId: "room_1", identity: "a", name: null, kind: "peer" } });
  const signature = createHmac("sha256", secret).update(body).digest("hex");
  const fromBytes = await DroidHub.verifyWebhook(Buffer.from(body), [signature], secret);
  check("verifyWebhook takes the body as bytes and the header as Node gives it", fromBytes.type === "participant.joined" && fromBytes.data.kind === "peer");
  const parsed = await rejects(DroidHub.verifyWebhook(JSON.parse(body), signature, secret));
  check("and says so when handed parsed JSON", parsed?.code === "invalid_request");
}

/* ---------------------------------------------------------------- keys */

{
  const empty = await rejects(Promise.resolve().then(() => new DroidHub({ key: undefined })));
  check("a missing key says so", empty?.code === "invalid_key" && /No key/.test(empty.message));
  const { dh, requests } = stubbed(ok({ kind: "api" }), { key: " dh_api_test\n" });
  await dh.whoami();
  check("a key read with stray whitespace still works", requests[0].auth === "Bearer dh_api_test");

  globalThis.window = { document: {} };
  try {
    const browser = await rejects(Promise.resolve().then(() => new DroidHub({ key: "dh_api_test" })));
    check("an API key in a browser is refused", browser?.code === "api_key_in_browser");
    check("unless it's allowed on purpose", !!new DroidHub({ key: "dh_api_test", dangerouslyAllowBrowser: true }));
    check("a stream key in a browser is fine", !!new DroidHub({ key: "dh_sk_test" }));
  } finally {
    delete globalThis.window;
  }
}

/* -------------------------------------------- transports: stand-ins for LiveKit */

const MEDIA = {
  video: { resolution: "720p", width: 1280, height: 720, framerate: 30, maxBitrateKbps: 1700, codec: "h264", simulcast: false, priority: "framerate" },
  audio: { quality: "music", maxBitrateKbps: 48, dtx: false, echoCancellation: false, noiseSuppression: true, autoGainControl: true },
};

const grantWith = (media) => ({
  data: { kind: "websocket", url: "wss://relay.test/v1/connect?room=room_1", token: "token" },
  transport: { kind: "livekit", url: "wss://media.test", token: "token" },
  room: { id: "room_1" },
  identity: "cam",
  can: ["video.publish", "audio.publish"],
  video: "main",
  expiresAt: "2026-12-01T00:00:00Z",
  ...(media ? { media } : {}),
});

globalThis.WebSocket = FakeRelay;
/** Join with this stand-in for a LiveKit SDK, and a stand-in for the relay. */
const connectNode = (lk, grant) => joinRoom(grant, (g, core) => joinNode(lk, g, core));
const connectBrowser = (lk, grant) => joinRoom(grant, (g, core) => joinBrowser(lk, g, core));

/** Event names as themselves. */
const events = new Proxy({}, { get: (_, name) => name });

class FakeRoom {
  constructor(published) {
    FakeRoom.last = this;
    this.remoteParticipants = new Map();
    this.metadata = "";
    this.canPlaybackAudio = true;
    this.localParticipant = {
      metadata: "",
      publishTrack: async (track, options) => {
        published.push({ track, options });
        return { sid: `TR_${published.length}`, trackSid: `TR_${published.length}`, track };
      },
      unpublishTrack: async () => {},
    };
  }
  on(event, handler) {
    ((this.handlers ??= {})[event] ??= []).push(handler);
  }
  /** Fire a room event, as LiveKit would. */
  fire(event, ...args) {
    for (const handler of this.handlers?.[event] ?? []) handler(...args);
  }
  async connect() {}
  async disconnect() {}
}

/** @livekit/rtc-node, as far as publishing goes. */
function fakeRtcNode() {
  const published = [];
  const sources = [];
  const lk = {
    Room: class extends FakeRoom {
      constructor() {
        super(published);
      }
    },
    RoomEvent: events,
    TrackKind: { KIND_AUDIO: 1, KIND_VIDEO: 2 },
    TrackSource: { SOURCE_CAMERA: 1, SOURCE_MICROPHONE: 2 },
    VideoCodec: { VP8: 0, H264: 1, AV1: 2, VP9: 3 },
    TrackPublishOptions: class {
      constructor(init) {
        Object.assign(this, init);
      }
    },
    VideoSource: class {
      constructor(width, height) {
        sources.push({ width, height });
      }
    },
    AudioSource: class {
      constructor(sampleRate, channels) {
        sources.push({ sampleRate, channels });
      }
    },
    LocalVideoTrack: { createVideoTrack: (name, source) => ({ kind: "video", name, source }) },
    LocalAudioTrack: { createAudioTrack: (name, source) => ({ kind: "audio", name, source }) },
  };
  return { lk, published, sources, last: () => published[published.length - 1].options };
}

/** livekit-client, as far as publishing goes. */
function fakeLivekitClient() {
  const published = [];
  const lk = {
    Room: class extends FakeRoom {
      constructor() {
        super(published);
      }
    },
    RoomEvent: events,
    Track: { Kind: { Video: "video", Audio: "audio" }, Source: { Camera: "camera", Microphone: "microphone" } },
  };
  return { lk, published, last: () => published[published.length - 1].options };
}

/** A page's camera, screen and microphone: records what each was asked for. */
function fakeMediaDevices() {
  const asked = [];
  const track = (kind) => ({ kind, stop() {} });
  const stream = (constraints) => ({
    getVideoTracks: () => (constraints.video ? [track("video")] : []),
    getAudioTracks: () => (constraints.audio ? [track("audio")] : []),
  });
  const mediaDevices = {
    getUserMedia: async (constraints) => (asked.push({ via: "getUserMedia", ...constraints }), stream(constraints)),
    getDisplayMedia: async (constraints) => (asked.push({ via: "getDisplayMedia", ...constraints }), stream(constraints)),
  };
  Object.defineProperty(globalThis, "navigator", { value: { mediaDevices }, configurable: true, writable: true });
  return { asked, last: () => asked[asked.length - 1] };
}

const same = (a, b) => JSON.stringify(a, (_, v) => (typeof v === "bigint" ? `${v}n` : v)) === JSON.stringify(b, (_, v) => (typeof v === "bigint" ? `${v}n` : v));
const show = (value) => JSON.stringify(value, (_, v) => (typeof v === "bigint" ? `${v}n` : v));

/* ------------------------------------------------------------------ Node */

{
  const node = fakeRtcNode();
  const conn = await connectNode(node.lk, grantWith(MEDIA));
  check("Node: the connection exposes the grant's media", conn.media?.video.codec === "h264" && conn.media.audio.quality === "music");

  await conn.video.publish({ width: 640, height: 360 });
  check("Node: video publishes with the room's settings", same(node.last(), {
    source: 1,
    videoEncoding: { maxBitrate: 1_700_000n, maxFramerate: 30 },
    videoCodec: 1,
    simulcast: false,
    degradationPreference: 1,
  }), show(node.last()));
  check("Node: at the size the frames are pushed", same(node.sources.at(-1), { width: 640, height: 360 }));

  await conn.video.publish({ width: 640, height: 360 }, { resolution: "1080p", codec: "vp9", priority: "resolution", simulcast: true });
  check("Node: per-call options beat the room's", same(node.last(), {
    source: 1,
    videoEncoding: { maxBitrate: 3_000_000n, maxFramerate: 30 },
    videoCodec: 3,
    simulcast: true,
    degradationPreference: 2,
  }), show(node.last()));

  await conn.video.publish({ width: 640, height: 360 }, { maxBitrateKbps: 900, framerate: 15 });
  check("Node: an explicit bitrate wins over the scaled one", node.last().videoEncoding.maxBitrate === 900_000n && node.last().videoEncoding.maxFramerate === 15);
  await conn.video.publish({ width: 640, height: 360 }, { codec: "auto" });
  check('Node: codec "auto" leaves the codec to rtc-node', !("videoCodec" in node.last()));

  await conn.audio.publish({ sampleRate: 48000, channels: 1 });
  check("Node: audio publishes with the room's settings", same(node.last(), { source: 2, audioEncoding: { maxBitrate: 48_000n }, dtx: false }), show(node.last()));
  await conn.audio.publish({ sampleRate: 48000, channels: 2 }, { quality: "studio", dtx: true, echoCancellation: true });
  check("Node: per-call audio options beat the room's", same(node.last(), { source: 2, audioEncoding: { maxBitrate: 128_000n }, dtx: true }), show(node.last()));

  const count = node.published.length;
  const bad = await rejects(conn.video.publish({ width: 10, height: 10 }, { resolution: "4k" }));
  check("Node: an unknown option value is refused before publishing", bad?.code === "invalid_request" && node.published.length === count, bad?.message);
  const zero = await rejects(conn.video.publish({ width: 10, height: 10 }, { framerate: 0 }));
  check("Node: so is a framerate of 0", zero?.code === "invalid_request");
}

{
  const explicit = { ...MEDIA, video: { ...MEDIA.video, maxBitrateKbps: 1000 } };
  const node = fakeRtcNode();
  const conn = await connectNode(node.lk, grantWith(explicit));
  await conn.video.publish({ width: 1280, height: 720 }, { framerate: 60 });
  check("Node: a room's own bitrate scales with a new framerate", node.last().videoEncoding.maxBitrate === 1_500_000n && node.last().videoEncoding.maxFramerate === 60, show(node.last().videoEncoding));
}

{
  const node = fakeRtcNode();
  const conn = await connectNode(node.lk, grantWith(null));
  check("Node, older server: media is null", conn.media === null);
  await conn.video.publish({ width: 320, height: 180 });
  check("Node, older server: video publishes as before", same(node.last(), { source: 1 }), show(node.last()));
  await conn.audio.publish({ sampleRate: 48000, channels: 1 });
  check("Node, older server: audio publishes as before", same(node.last(), { source: 2 }), show(node.last()));
  await conn.video.publish({ width: 320, height: 180 }, { codec: "h264" });
  check("Node, older server: options still apply, alone", same(node.last(), { source: 1, videoCodec: 1 }), show(node.last()));
  await conn.video.publish({ width: 320, height: 180 }, { framerate: 15 });
  check("Node, older server: a framerate brings its bitrate", same(node.last(), { source: 1, videoEncoding: { maxBitrate: 1_020_000n, maxFramerate: 15 } }), show(node.last()));
}

{
  // The real @livekit/rtc-node (a dev dependency): the options must survive its own encoding.
  const rtc = await import("@livekit/rtc-node");
  const { videoPublishOptions, audioPublishOptions } = await import("../packages/sdk-node/dist/livekit-node.js");
  const encode = (options) => rtc.TrackPublishOptions.fromBinary(options.toBinary()).toJson();
  const video = encode(videoPublishOptions(rtc, { maxBitrateKbps: 1700, framerate: 30, codec: "h264", simulcast: false, priority: "framerate" }));
  check("Node: rtc-node encodes the video options as meant", same(video, {
    videoEncoding: { maxBitrate: "1700000", maxFramerate: 30 },
    videoCodec: "H264",
    simulcast: false,
    source: "SOURCE_CAMERA",
    degradationPreference: "DEGRADATION_PREFERENCE_MAINTAIN_FRAMERATE",
  }), show(video));
  const audio = encode(audioPublishOptions(rtc, { maxBitrateKbps: 48, dtx: false }));
  check("Node: and the audio options", same(audio, { audioEncoding: { maxBitrate: "48000" }, dtx: false, source: "SOURCE_MICROPHONE" }), show(audio));
}

/* --------------------------------------------------------------- browser */

{
  const devices = fakeMediaDevices();
  const web = fakeLivekitClient();
  const conn = await connectBrowser(web.lk, grantWith(MEDIA));
  check("Browser: the connection exposes the grant's media", conn.media?.video.resolution === "720p");

  await conn.video.publish("camera");
  check("Browser: the camera is asked for the room's size and framerate", same(devices.last(), {
    via: "getUserMedia",
    video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
  }), show(devices.last()));
  check("Browser: video publishes with the room's settings", same(web.last(), {
    source: "camera",
    name: "main",
    videoEncoding: { maxBitrate: 1_700_000, maxFramerate: 30 },
    videoCodec: "h264",
    simulcast: false,
    degradationPreference: "maintain-framerate",
  }), show(web.last()));

  await conn.video.publish("screen", { resolution: "1080p", framerate: 15, priority: "balanced" });
  check("Browser: per-call options beat the room's, for capture", same(devices.last(), {
    via: "getDisplayMedia",
    video: { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 15 } },
  }), show(devices.last()));
  check("Browser: and for publishing", web.last().videoEncoding.maxBitrate === 1_800_000 && web.last().videoEncoding.maxFramerate === 15 && web.last().degradationPreference === "balanced", show(web.last()));

  const asked = devices.asked.length;
  await conn.video.publish({ kind: "video", stop() {} }, { simulcast: true });
  check("Browser: an app's own track isn't captured again", devices.asked.length === asked);
  check("Browser: but publishes with the settings", web.last().simulcast === true && web.last().videoCodec === "h264");

  await conn.audio.publish("microphone");
  check("Browser: the microphone is asked for the room's processing", same(devices.last(), {
    via: "getUserMedia",
    audio: { echoCancellation: false, noiseSuppression: true, autoGainControl: true },
  }), show(devices.last()));
  check("Browser: audio publishes with the room's settings", same(web.last(), { source: "microphone", audioPreset: { maxBitrate: 48_000 }, dtx: false }), show(web.last()));

  await conn.audio.publish("microphone", { quality: "music_stereo", echoCancellation: true, dtx: true });
  check("Browser: per-call audio options beat the room's", same(devices.last().audio, { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: { ideal: 2 } }) && same(web.last(), { source: "microphone", audioPreset: { maxBitrate: 64_000 }, dtx: true }), show([devices.last(), web.last()]));
}

{
  const devices = fakeMediaDevices();
  const web = fakeLivekitClient();
  const conn = await connectBrowser(web.lk, grantWith(null));
  check("Browser, older server: media is null", conn.media === null);
  await conn.video.publish("camera");
  check("Browser, older server: the camera is captured as before", same(devices.last(), { via: "getUserMedia", video: true }), show(devices.last()));
  check("Browser, older server: and published as before", same(web.last(), { source: "camera", name: "main" }), show(web.last()));
  await conn.audio.publish("microphone");
  check("Browser, older server: the microphone too", same(devices.last(), { via: "getUserMedia", audio: true }) && same(web.last(), { source: "microphone" }), show([devices.last(), web.last()]));
  await conn.audio.publish("microphone", { noiseSuppression: false });
  check("Browser, older server: options still apply, alone", same(devices.last(), { via: "getUserMedia", audio: { noiseSuppression: false } }) && same(web.last(), { source: "microphone" }), show([devices.last(), web.last()]));
  const wrong = await rejects(conn.video.publish("microphone"));
  check("Browser: video.publish(\"microphone\") is refused without asking for anything", wrong?.code === "invalid_request" && devices.asked.length === 3);
}

/* ---------------------------------------------- sending, and the room's state */

/** A data link that is up and takes everything. */
const openLink = (sent = []) => ({ up: true, send: (topic, payload, options) => sent.push({ topic, payload, ...options }) });
/** A core whose app has had its turn to listen. */
const coreOn = (link = openLink(), can = ["data.publish"]) => {
  const core = new ConnectionCore({ ...grantWith(null), can }, link);
  core.start();
  return core;
};
const PAUSED = { at: "2026-12-29T10:00:00Z", reason: "test" };

{
  const link = openLink();
  const c = coreOn(link);
  const code = async (...args) => (await rejects(c.send(...args)))?.code;
  check("send: a topic is 1 to 128 characters", (await code("", "x")) === "invalid_request" && (await code("t".repeat(129), "x")) === "invalid_request" && (await code("t".repeat(128), "x")) === undefined);
  check("send: up to 15 KiB, counted in bytes", (await code("t", "x".repeat(15360))) === undefined && (await code("t", "x".repeat(15361))) === "payload_too_large" && (await code("t", "é".repeat(7681))) === "payload_too_large" && (await code("t", new Uint8Array(15361))) === "payload_too_large");
  link.up = false;
  check("send: not_connected while the link is down", (await code("t", "x")) === "not_connected");
  link.up = true;
  const seen = [];
  c.events.on("paused", (p) => seen.push(p));
  c.setPaused(PAUSED);
  c.setPaused(PAUSED);
  check("pause: heard once, and nothing can be sent", seen.length === 1 && c.paused?.reason === "test" && (await code("t", "x")) === "room_paused");
  c.setPaused(null);
  check("pause: resumed", seen.length === 2 && seen[1] === null && (await code("t", "x")) === undefined);
  c.setGranted(["video.receive"]);
  check("send: insufficient_capability without data.publish", (await code("t", "x")) === "insufficient_capability");
  c.end("client");
  check("send: not_connected once it has ended", (await code("t", "x")) === "not_connected");
}

{
  // A capability counts once the platform and the media server both say so; losing it counts at once.
  const c = coreOn(openLink(), ["data.publish"]);
  const seen = [];
  c.events.on("capabilities", (can) => seen.push(can.join()));
  c.mediaAllows((capability) => capability !== "audio.publish");
  c.setGranted(["data.publish", "audio.publish"]);
  check("capabilities: not announced before the media server allows it", seen.length === 0 && c.can.join() === "data.publish");
  c.mediaAllows(() => true);
  check("capabilities: announced once it does", seen.join("|") === "data.publish,audio.publish", seen.join("|"));
  c.setGranted(["data.publish"]);
  check("capabilities: taken away at once", seen.length === 2 && c.can.join() === "data.publish");
}

{
  // Coming back after a drop brings the room as it is: only what changed is announced.
  const c = coreOn();
  const seen = [];
  for (const event of ["participant.joined", "participant.left", "participant.updated"]) c.events.on(event, (p) => seen.push(`${event.slice(12)} ${p.identity}`));
  const who = (identity, can = []) => ({ identity, name: undefined, can, video: null });
  c.joined({ can: ["data.publish"], paused: null, participants: [who("a"), who("b"), who("c")] });
  seen.length = 0;
  c.joined({ can: ["data.publish"], paused: PAUSED, participants: [who("b"), who("c", ["data.publish"]), who("d")] });
  check("a new snapshot announces who left, joined and changed", seen.join() === "left a,updated c,joined d", seen.join());
  check("and the pause", c.paused?.reason === "test" && c.participants().map((p) => p.identity).join() === "b,c,d");
}

/* ------------------------------------------------------------ failsafe */

{
  const bytes = new TextEncoder().encode("{}");
  const core = () => coreOn();
  const input = (c, topic = "drive", from = "pilot") => c.receive(dataMessage(topic, from, bytes));
  const pause = (c, on) => c.setPaused(on ? PAUSED : null);
  const watch = (c, options) => {
    const failsafe = c.failsafe(options);
    const seen = [];
    failsafe.on("stop", (reason) => seen.push(`stop:${reason}`));
    failsafe.on("resume", () => seen.push("resume"));
    return { failsafe, seen };
  };

  {
    const c = core();
    const { failsafe, seen } = watch(c, { timeoutMs: 40 });
    await sleep(80);
    check("failsafe: idle until the first input, so silence before it stops nothing", failsafe.state === "idle" && seen.length === 0);
    input(c);
    check("failsafe: input makes it active", failsafe.state === "active" && failsafe.reason === null);
    await sleep(20);
    input(c);
    await sleep(25);
    check("failsafe: input inside the timeout keeps it active", failsafe.state === "active" && seen.length === 0);
    await sleep(60);
    check("failsafe: silence stops it once, with timeout", seen.join() === "stop:timeout" && failsafe.state === "stopped" && failsafe.reason === "timeout", seen.join());
    pause(c, true);
    check("failsafe: a second reason while stopped doesn't fire again", seen.join() === "stop:timeout");
    pause(c, false);
    input(c);
    check("failsafe: input after a stop resumes it", seen.join() === "stop:timeout,resume" && failsafe.state === "active" && failsafe.reason === null, seen.join());
    failsafe.close();
    await sleep(80);
    check("failsafe: close() stops watching", seen.length === 2);
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c, { topics: ["drive"], timeoutMs: 40 });
    input(c, "telemetry");
    check("failsafe: other topics aren't input", failsafe.state === "idle");
    input(c, "drive");
    await sleep(20);
    input(c, "telemetry");
    await sleep(35);
    check("failsafe: and don't keep it alive", seen.join() === "stop:timeout", seen.join());
  }

  {
    const c = core();
    const { failsafe } = watch(c, { timeoutMs: 0 });
    c.receive(dataMessage("dh.rpc", "pilot", new TextEncoder().encode('{"rpc":1,"kind":"res","id":"x","ok":true}')));
    check("failsafe: RPC isn't input, even with every topic watched", failsafe.state === "idle");
    input(c, "dh.hb");
    input(c, "dh.anything");
    check("failsafe: no reserved dh.* topic is input (a v1 heartbeat mustn't count as a command)", failsafe.state === "idle");
    input(c, "anything");
    check("failsafe: every other topic is", failsafe.state === "active");
  }

  {
    // The relay says who sent an RPC message, never the message itself.
    const sent = [];
    const c = coreOn(openLink(sent));
    let called = 0;
    c.rpc.handle("battery", () => {
      called++;
      return 1;
    });
    const req = '{"rpc":1,"kind":"req","id":"r1","method":"battery","from":"admin","payload":null}';
    c.receive(dataMessage("dh.rpc", null, new TextEncoder().encode(req)));
    await sleep(10);
    check("rpc: a request whose sender isn't known goes unanswered, whatever it claims", called === 0 && sent.length === 0);
    const pending = c.rpc.call("rover", "battery", null, { timeoutMs: 60 });
    await sleep(5);
    const id = JSON.parse(sent[0].payload).id;
    c.receive(dataMessage("dh.rpc", null, new TextEncoder().encode(`{"rpc":1,"kind":"res","id":"${id}","ok":true,"payload":"forged"}`)));
    const late = await rejects(pending);
    check("rpc: an answer whose sender isn't known doesn't resolve a call", late?.code === "rpc_timeout", late?.code);
  }

  {
    // An answer that can't be sent as it is fails the call, rather than leaving it to its timeout.
    const sent = [];
    const c = coreOn(openLink(sent));
    c.rpc.handle("log", () => "x".repeat(16 * 1024));
    c.rpc.handle("count", () => 1n);
    const ask = (method) =>
      c.receive(dataMessage("dh.rpc", "pilot", new TextEncoder().encode(`{"rpc":1,"kind":"req","id":"${method}","method":"${method}","from":"pilot","payload":null}`)));
    ask("log");
    ask("count");
    await sleep(10);
    const answers = Object.fromEntries(sent.map((m) => JSON.parse(m.payload)).map((a) => [a.id, a]));
    check("rpc: an answer over 15 KiB fails the call with payload_too_large", answers.log?.error?.code === "payload_too_large", JSON.stringify(answers.log)?.slice(0, 200));
    check("rpc: an answer that isn't JSON fails it with rpc_error", answers.count?.error?.code === "rpc_error", JSON.stringify(answers.count));
  }

  {
    const c = core();
    const all = [];
    const exact = [];
    c.messages.on("*", (m) => all.push(m.topic));
    c.messages.on("dh.hb", (m) => exact.push(m.topic));
    input(c, "dh.hb");
    input(c, "drive");
    check('reserved topics: "*" doesn\'t see dh.*, a handler for that exact topic does', all.join() === "drive" && exact.join() === "dh.hb", `${all} | ${exact}`);
    const refused = await rejects(c.send("dh.mine", "x"));
    check("reserved topics: apps can't send on dh.*", refused?.code === "invalid_request", refused?.code);
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c, { timeoutMs: 0 });
    let stateInHandler;
    c.messages.on("drive", () => (stateInHandler = failsafe.state));
    input(c, "drive", "pilot");
    check("failsafe: it's active before the app's handler sees the input", stateInHandler === "active");
    await sleep(30);
    check("failsafe: timeoutMs 0 turns the timer off", failsafe.state === "active");
    c.events.emit("participant.left", { identity: "viewer" });
    check("failsafe: someone else leaving changes nothing", failsafe.state === "active");
    c.events.emit("participant.left", { identity: "pilot" });
    check("failsafe: the sender leaving stops it", seen.join() === "stop:sender_left", seen.join());
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c, { timeoutMs: 0 });
    input(c, "drive", null);
    c.events.emit("participant.left", { identity: "pilot" });
    check("failsafe: input from a server has no sender to leave", failsafe.state === "active" && seen.length === 0);
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c);
    pause(c, true);
    check("failsafe: a pause stops it even before any input", seen.join() === "stop:paused" && failsafe.reason === "paused");
    input(c);
    check("failsafe: input while paused doesn't resume it", failsafe.state === "stopped" && seen.length === 1);
    pause(c, false);
    check("failsafe: resuming the room waits for input", failsafe.state === "stopped");
    input(c);
    check("failsafe: then input resumes it", seen.join() === "stop:paused,resume");
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c);
    input(c);
    c.linkState("data", "reconnecting");
    check("failsafe: the link dropping stops it", seen.join() === "stop:reconnecting");
    input(c);
    check("failsafe: input while reconnecting doesn't resume it", failsafe.state === "stopped");
    c.linkState("data", "connected");
    check("failsafe: reconnecting waits for input", failsafe.state === "stopped" && seen.length === 1);
    input(c);
    check("failsafe: then input resumes it", seen.join() === "stop:reconnecting,resume");
    failsafe.close();
  }

  {
    const c = core();
    const { failsafe, seen } = watch(c);
    input(c);
    c.end("client");
    input(c);
    check("failsafe: a disconnect stops it for good", seen.join() === "stop:disconnected" && failsafe.state === "stopped" && failsafe.reason === "disconnected", seen.join());
  }

  {
    const c = core();
    pause(c, true);
    const { failsafe, seen } = watch(c);
    check("failsafe: made in a paused room, it starts stopped", failsafe.state === "stopped" && failsafe.reason === "paused");
    await Promise.resolve();
    check("failsafe: and says so to handlers added right after", seen.join() === "stop:paused", seen.join());
  }

  {
    const c = core();
    const bad = await rejects(Promise.resolve().then(() => c.failsafe({ timeoutMs: -1 })));
    check("failsafe: a negative timeout is refused", bad?.code === "invalid_request");
    const two = [c.failsafe({ timeoutMs: 0 }), c.failsafe({ timeoutMs: 0 })];
    input(c);
    check("failsafe: several on one connection each watch", two.every((f) => f.state === "active"));
    two.forEach((f) => f.close());
  }

  // The whole connection: the relay's messages, and either link dropping.
  for (const [where, fake, connect] of [["Node", fakeRtcNode, connectNode], ["Browser", fakeLivekitClient, connectBrowser]]) {
    const conn = await connect(fake().lk, { ...grantWith(null), can: ["data.publish"] });
    const room = FakeRoom.last;
    const relay = FakeRelay.last;
    await sleep(5);
    const { seen } = watch(conn, { timeoutMs: 0 });
    relay.push({ t: "joined", participant: { identity: "pilot", name: null, can: ["data.publish"], video: null } });
    relay.push({ t: "data", topic: "drive", from: "pilot", text: "{}" });
    relay.push({ t: "left", participant: { identity: "pilot", name: null, can: ["data.publish"], video: null } });
    check(`${where}: conn.failsafe follows the room`, seen.join() === "stop:sender_left", seen.join());
    relay.push({ t: "data", topic: "drive", from: "pilot", text: "{}" });
    room.fire("Reconnecting");
    check(`${where}: losing the video link alone stops it too, and data still goes`, seen.at(-1) === "stop:reconnecting" && conn.state === "reconnecting" && (await rejects(conn.data.send("t", "x"))) === null);
    room.fire("Reconnected");
    check(`${where}: connected again`, conn.state === "connected");
    const reasons = [];
    conn.on("disconnected", (reason) => reasons.push(reason));
    room.fire("Disconnected", 4);
    check(`${where}: the media server removing it ends the connection, data too`, reasons.join() === "removed" && conn.state === "disconnected" && relay.closed, reasons.join());
  }
}

process.exit(summary() ? 1 : 0);
