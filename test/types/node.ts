// The README's server and Node snippets, compiled as an app would compile them
// (no DOM types). Run by `npm run test:types`; never executed. Node apps that
// join rooms import from @droidhub/sdk-node, which re-exports @droidhub/sdk;
// a server that only manages rooms can import @droidhub/sdk itself (below).
import type { IncomingHttpHeaders } from "node:http";
import {
  DroidHub,
  DroidHubError,
  type DroidHubErrorCode,
  type FailsafeReason,
  type GrantMedia,
  type OrgSettings,
  type PlatformEvent,
  type RoomSettings,
  type VideoFrame,
  type WebhookDelivery,
} from "@droidhub/sdk-node";
import { DroidHub as ApiOnly, type Room } from "@droidhub/sdk";

// The same client from either package.
const apiOnly: Room[] = await new ApiOnly({ key: process.env.DROIDHUB_API_KEY! }).room.list();
const sameClass: typeof ApiOnly = DroidHub;

declare function captureScreenAsRGBA(): VideoFrame;
declare function moveMouse(x: number, y: number, buttons: number): void;
declare function synthesize(text: string): AsyncIterable<Int16Array>;
declare function transcribe(samples: Int16Array): void;
declare function readBattery(): Promise<number>;
declare const motors: { stop(): void; set(command: unknown): void };
declare const hostStreamKey: string;
declare const roomId: string;
declare const text: string;
declare const secret: string;
declare const express: { raw(options: { type: string }): unknown };
declare const app: {
  post(
    path: string,
    middleware: unknown,
    handler: (req: { body: Buffer; headers: IncomingHttpHeaders }, res: { sendStatus(status: number): void }) => Promise<void>
  ): void;
};

// A remote desktop: the server
const dh = new DroidHub({ key: process.env.DROIDHUB_API_KEY! });
const room = await dh.room.create({ name: "Support session 42" });
const host = await dh.room(room.id).keys.create({ identity: "host-laptop", can: ["video.publish"], expiresIn: "1h" });
const viewer = await dh.room(room.id).keys.create({ identity: "agent-7", can: ["video.receive", "data.publish"], expiresIn: "1h" });
const keys: [string, string] = [host.streamKey, viewer.streamKey];
const revoked: { disconnected: number } = await dh.keys.revoke(host.key.id);

// The host
const conn = await new DroidHub({ key: hostStreamKey }).room(roomId).connect();
const screen = await conn.video.publish({ width: 1280, height: 720 });
setInterval(() => screen.pushFrame(captureScreenAsRGBA()), 33);
conn.data.on("pointer", (message) => {
  const { x, y, buttons } = message.json<{ x: number; y: number; buttons: number }>();
  moveMouse(x, y, buttons);
});

// Sound in Node
const speaker = await conn.audio.publish({ sampleRate: 48000, channels: 1 });
for await (const samples of synthesize(text)) {
  await speaker.pushFrame({ sampleRate: 48000, channels: 1, samples });
}
conn.audio.on("stream", async (sound) => {
  for await (const frame of sound.frames()) transcribe(frame.samples);
});

// Settings
const org: OrgSettings = await dh.org.settings.update({ video: { resolution: "1080p", codec: "h264" } });
const own: RoomSettings = await dh.room(roomId).settings.update({ audio: { quality: "music" }, video: { codec: null } });
await dh.room.create({ name: "Studio", settings: { video: { framerate: 60, priority: "framerate" } } });
const hls: "off" | "main" | "all" = org.settings.newRooms.hls;
const max: number | "unlimited" = own.settings.room.maxConnections;
// @ts-expect-error: a room's settings have no newRooms
own.settings.newRooms;
// @ts-expect-error: framerates are 15, 24, 30 or 60
await dh.org.settings.update({ video: { framerate: 25 } });

const kiosk = await dh.room(roomId).connect({ identity: "kiosk", can: ["video.publish"] });
const media: GrantMedia | null = kiosk.media;
const kbps: number | undefined = kiosk.media?.video.maxBitrateKbps;
await kiosk.video.publish({ width: 1280, height: 720 }, { framerate: 15, priority: "resolution", maxBitrateKbps: 900 });
await kiosk.audio.publish({ sampleRate: 48000, channels: 2 }, { quality: "music_stereo", dtx: false });
// @ts-expect-error: not a resolution
await kiosk.video.publish({ width: 1, height: 1 }, { resolution: "4k" });

// One driver at a time
const handle = dh.room(roomId);
await handle.participants.update("agent-7", { can: ["video.receive", "data.publish"] });
await handle.data.send("turn", JSON.stringify({ driver: "agent-7" }));
await handle.estop("Operator pressed stop");

// Stop when commands stop
const failsafe = conn.failsafe({ topics: ["drive"], timeoutMs: 500 });
failsafe.on("stop", (reason) => motors.stop()); // "timeout", "sender_left", "estop", "reconnecting", "disconnected"
failsafe.on("resume", () => console.log("Driving again"));
conn.data.on("drive", (message) => {
  if (failsafe.state === "active") motors.set(message.json());
});
const why: FailsafeReason | null = failsafe.reason;
// @ts-expect-error: not a failsafe reason
const notAReason: FailsafeReason = "lagging";
failsafe.close();

// RPC
conn.rpc.handle("battery", async () => ({ percent: await readBattery() }));
const { percent } = await conn.rpc.call<{ percent: number }>("robot-1", "battery");

// Events
const { events, next } = await dh.events.list({ roomId, limit: 20 });
const cursor: string | null = next;
const first: PlatformEvent | undefined = events[0];
for await (const event of dh.events.iterate({ type: "stream.live" })) {
  console.log(event.createdAt, event.data.name); // the filter types it
}
const joined = await dh.events.list({ type: "participant.joined" });
const kind: "camera" | "peer" | undefined = joined.events[0]?.data.kind;
for await (const event of dh.events.iterate()) {
  // @ts-expect-error: unfiltered events must be narrowed first
  event.data.name;
  if (event.type === "stream.ended") console.log(event.data.hlsPlaybackUrl);
}
// @ts-expect-error: webhook.test isn't in the event log
await dh.events.list({ type: "webhook.test" });

// Webhooks
const endpoint = await dh.org.webhooks.create({
  url: "https://example.com/droidhub",
  events: ["stream.live", "stream.ended", "participant.joined", "participant.left"],
});
const signing: string = endpoint.secret;
app.post("/droidhub", express.raw({ type: "application/json" }), async (req, res) => {
  const event = await DroidHub.verifyWebhook(req.body, req.headers["x-droidhub-signature"], secret);
  if (event.type === "participant.joined") console.log(event.data.identity, event.data.kind);
  res.sendStatus(200);
});
const { deliveries } = await dh.org.webhooks.deliveries(endpoint.id);
const failed = deliveries.find((d) => !d.ok);
if (failed) {
  const again: WebhookDelivery = await dh.org.webhooks.redeliver(endpoint.id, failed.id);
  const body: string = (await dh.org.webhooks.delivery(endpoint.id, again.id)).body;
}
await dh.org.webhooks.update(endpoint.id, { events: null });
const lastOk: boolean | undefined = (await dh.org.webhooks.list())[0]?.lastDelivery?.ok;

// Errors
try {
  await dh.room(roomId).connect({ identity: "late" });
} catch (error) {
  if (error instanceof DroidHubError && error.code === "room_full") console.log(error.status, error.retryAfter);
}
const code: DroidHubErrorCode = "too_many_connections";
const later: DroidHubErrorCode = "some_future_code";

// Server key
await dh.org.keys.create({ name: "Backend", permissions: { rooms: ["read"] }, server: true });
