# @droidhub/sdk

Connect any app to a DroidHub room. Send video and audio into it and receive
them out of it, send and receive real-time data, and manage rooms, keys and
your organisation. What the video and the data mean is up to your app: a remote
desktop sends its screen and takes pointer data, a robot sends its cameras and
takes drive commands, a sensor rig sends telemetry.

Works in Node 22 and later and in browsers. Data goes over a WebSocket; video
and audio go over WebRTC (LiveKit) today, and nothing about either leaks into
your code.

```sh
npm install @droidhub/sdk        # servers and web apps
npm install @droidhub/sdk-node   # Node apps with video or audio
```

`@droidhub/sdk` manages rooms, keys and your organisation, joins rooms from a
browser, and joins them from Node for data alone. `@droidhub/sdk-node` is the
same SDK for Node apps that send or receive video and audio, such as a device,
a bot or a recorder: it adds a native WebRTC library and exports everything
`@droidhub/sdk` does, so import `DroidHub` from it instead. An app needs one
of the two.

Both packages are ESM. CommonJS can `require()` them too.

## Keys

Every client takes one key, and its permissions decide what works.

- **API key** (`dh_api_…`): belongs to your organisation and acts for it
  within its scopes. Create one in the dashboard or with `dh.org.keys.create`.
  Keep it on your server: the client refuses one in a browser
  (`api_key_in_browser`) unless you pass `dangerouslyAllowBrowser: true`. Tick
  **Server key** (or pass `server: true`) and it has no rate limit.
- **Stream key** (`dh_sk_…`): bound to one room, optionally to one identity,
  optionally with an expiry. It says what a connection may do:
  `video.publish`, `video.receive`, `audio.publish`, `audio.receive`,
  `data.publish`. Everyone in a room receives its data. Mint stream keys on
  your server and hand them to the apps that connect. Revoke one and whoever
  holds it is disconnected and can't connect again.

## A remote desktop in three parts

Your server makes the room and mints a key for each side:

```ts
import { DroidHub } from "@droidhub/sdk";

const dh = new DroidHub({ key: process.env.DROIDHUB_API_KEY! });

const room = await dh.room.create({ name: "Support session 42" });
const host = await dh.room(room.id).keys.create({
  identity: "host-laptop",
  can: ["video.publish"],
  expiresIn: "1h",
});
const viewer = await dh.room(room.id).keys.create({
  identity: "agent-7",
  can: ["video.receive", "data.publish"],
  expiresIn: "1h",
});
// Send host.streamKey to the host app and viewer.streamKey to the viewer.
```

The host (a Node app) publishes its screen and moves its mouse:

```ts
import { DroidHub } from "@droidhub/sdk-node";

const conn = await new DroidHub({ key: hostStreamKey }).room(roomId).connect();

const screen = await conn.video.publish({ width: 1280, height: 720 });
setInterval(() => screen.pushFrame(captureScreenAsRGBA()), 33); // { width, height, format: "rgba", data }

conn.data.on("pointer", (message) => {
  const { x, y, buttons } = message.json<{ x: number; y: number; buttons: number }>();
  moveMouse(x, y, buttons);
});
```

The viewer (a browser) watches and sends pointer data:

```ts
import { DroidHub } from "@droidhub/sdk";

const conn = await new DroidHub({ key: viewerStreamKey }).room(roomId).connect();

conn.video.on("stream", (video) => video.attach(document.querySelector("video")!));

screenElement.addEventListener("pointermove", (e) => {
  conn.data.send("pointer", JSON.stringify({ x: e.offsetX, y: e.offsetY, buttons: e.buttons }), {
    reliable: false,
  });
});
```

When the session ends, `await dh.keys.revoke(host.key.id)` disconnects the host
at once.

## Sound

Talking needs `audio.publish`; listening needs `audio.receive`. In a browser:

```ts
const conn = await new DroidHub({ key: streamKey }).room(roomId).connect();

const mic = await conn.audio.publish("microphone");
conn.audio.on("stream", (sound) => document.body.append(sound.attach()));
// Browsers hold sound back until the user interacts with the page.
if (conn.audio.blocked) playButton.onclick = () => conn.audio.unblock();

muteButton.onclick = () => (mic.muted ? mic.unmute() : mic.mute());
```

In Node (`@droidhub/sdk-node`), sound is 16-bit PCM in and out, for speech
synthesis, transcription or recording:

```ts
const speaker = await conn.audio.publish({ sampleRate: 48000, channels: 1 });
for await (const samples of synthesize(text)) {
  await speaker.pushFrame({ sampleRate: 48000, channels: 1, samples }); // Int16Array, paced in real time
}

conn.audio.on("stream", async (sound) => {
  for await (const frame of sound.frames()) transcribe(frame.samples); // 48 kHz mono by default
});
```

Tracks you pass in stay yours: `stop()`, or a mute from your server,
unpublishes them but never stops them, so you can publish the same track
again. The SDK stops only what it opened itself (`"microphone"`, `"camera"`,
`"screen"`).

Your server mutes someone by taking `audio.publish` away with
`room.participants.update`. Publishing is enforced per kind by the media
server; receiving is one permission per connection, so `video.receive` and
`audio.receive` choose what a connection takes rather than wall the two off. A
connection that publishes video and audio is one video stream, and HLS records
its sound with it.

## Video and audio settings

Rooms publish the way their settings say: resolution, framerate, bitrate,
codec, simulcast and what to keep when bandwidth drops; audio quality, DTX and
capture processing. A room inherits its organisation's settings, which inherit
the platform defaults (720p at 30 fps, speech-quality audio).

```ts
// Every room in the organisation
await dh.org.settings.update({ video: { resolution: "1080p", codec: "h264" } });

// One room. null goes back to inheriting.
await dh.room(roomId).settings.update({ audio: { quality: "music" }, video: { codec: null } });

// A new room, set up at once
await dh.room.create({ name: "Studio", settings: { video: { framerate: 60, priority: "framerate" } } });
```

`get()` and `update()` return `{ settings, overrides }`: the effective
settings, and what that layer set itself. Changes apply to connections made
after them.

A connection receives its room's settings as `conn.media`, and `publish()`
applies them. Pass options to override them for one publish:

```ts
const conn = await dh.room(roomId).connect({ identity: "kiosk", can: ["video.publish"] });
conn.media?.video; // { resolution: "1080p", width: 1920, height: 1080, framerate: 30, maxBitrateKbps: 3000, codec: "h264", … }

await conn.video.publish("screen", { framerate: 15, priority: "resolution" });
```

| Option | Browser | Node |
|---|---|---|
| `resolution`, `framerate` | What `"camera"` and `"screen"` capture at | Frames go out at the size you push; `framerate` caps the encoder |
| `maxBitrateKbps`, `codec`, `simulcast`, `priority` | Applied | Applied |
| `quality`, `dtx` (audio) | Applied | Applied |
| `echoCancellation`, `noiseSuppression`, `autoGainControl` | What `"microphone"` captures with | Don't apply: Node sends the sound it's given |

Changing `resolution` or `framerate` without `maxBitrateKbps` scales the
room's bitrate with them. `priority` is what a publisher keeps when bandwidth
drops: `"framerate"`, `"resolution"` or `"balanced"`. Tracks you pass in are
published with the settings but never captured again. With a server that
doesn't send settings, `conn.media` is null and publishing uses LiveKit's
defaults.

Settings also cover HLS (`hls.resolution`, `framerate`, `videoBitrateKbps`,
`audioBitrateKbps`, `segmentSeconds`) and the room itself:
`room.maxConnections` turns connections away with `room_full`, and
`room.emptyTimeoutSeconds` is how long an empty room stays open. The
organisation's `newRooms.hls` is what new rooms record when `room.create`
doesn't say.

## One driver at a time

Your server decides who may send commands, and changes it while everyone stays
connected. Mint viewers' keys without `data.publish` (a change lasts for the
connection, and reconnecting gets the key's capabilities again); give it to
whoever's turn it is and take it from the last driver:

```ts
const room = dh.room(roomId);

async function handOver(from: string | null, to: string) {
  if (from) await room.participants.update(from, { can: ["video.receive"] });
  await room.participants.update(to, { can: ["video.receive", "data.publish"] });
  await room.data.send("turn", JSON.stringify({ driver: to }));
}

// Nobody sends anything until it's resumed.
await room.pause("Maintenance");
await room.resume();
```

Each connection hears about it:

```ts
conn.on("capabilities", (can) => setControlsEnabled(can.includes("data.publish")));
conn.on("paused", (paused) => showBanner(paused ? `Paused: ${paused.reason}` : null));
```

Pausing holds back data, not video and audio, and every connection has it by
the time the call returns. It works over the network: it isn't an emergency
stop, which a machine needs on the machine itself.

## Stop when commands stop

A device that moves should stop when its commands stop coming.
`conn.failsafe()` says when: after `timeoutMs` without input (500 ms by
default), when the connection sending the input leaves, when the room is
paused, and when the device's own link drops.

```ts
const failsafe = conn.failsafe({ topics: ["drive"], timeoutMs: 500 });
failsafe.on("stop", (reason) => motors.stop()); // "timeout", "sender_left", "paused", "reconnecting", "disconnected"
failsafe.on("resume", () => console.log("Driving again"));

conn.data.on("drive", (message) => {
  if (failsafe.state === "active") motors.set(message.json());
});
```

- The timer starts with the first input. Drivers keep a device moving by
  sending at least every `timeoutMs`, repeating the last command when nothing
  changed: lossy messages (`{ reliable: false }`) at 10 to 20 Hz suit it.
- `stop` fires once per stop. Input that arrives with the link up and the room
  not paused makes the failsafe `"active"` again and fires `resume`;
  reconnecting or resuming the room alone doesn't.
- Messages still reach your handlers while it's stopped. The `state` check
  above drops them.
- A driver whose network dies is only missed after some seconds, so keep the
  timer. `timeoutMs: 0` keeps every reason but the timer.
- `close()` stops watching; a disconnect closes it too.

## Request and response

`rpc` calls a method on another connection and waits for its answer, over the
room's data link. Both sides need `data.publish`.

```ts
// On the robot, the kiosk, the desktop host…
conn.rpc.handle("battery", async () => ({ percent: await readBattery() }));

// Anywhere else in the room
const { percent } = await conn.rpc.call<{ percent: number }>("robot-1", "battery");
```

A handler's thrown error reaches the caller as a `DroidHubError` with the same
`code`. A call nobody answers fails with `rpc_timeout` (10 s by default; pass
`{ timeoutMs }`).

## Events and webhooks

Everything that happens in your rooms is kept for 30 days, newest first:

```ts
const { events, next } = await dh.events.list({ roomId, limit: 20 });

for await (const event of dh.events.iterate({ type: "stream.live" })) {
  console.log(event.createdAt, event.data.name); // typed by event type
}
```

Webhooks deliver the same events as they happen. Register an endpoint and
check each delivery:

```ts
const endpoint = await dh.org.webhooks.create({
  url: "https://example.com/droidhub",
  events: ["stream.live", "stream.ended", "participant.joined", "participant.left"],
});
// Store endpoint.secret: it's returned once.

app.post("/droidhub", express.raw({ type: "application/json" }), async (req, res) => {
  const event = await DroidHub.verifyWebhook(req.body, req.headers["x-droidhub-signature"], secret);
  if (event.type === "participant.joined") console.log(event.data.identity, event.data.kind);
  res.sendStatus(200);
});
```

Pass the raw body (a string or bytes), before any JSON parsing. It throws
`invalid_signature` if the body doesn't match. Leave `events` out (or null) for
every type except `participant.joined` and `participant.left`, which must be
listed. Events name rooms "streams", so `streamId` is the room's id;
`WebhookEventMap` lists every type and its data.

A delivery that fails to connect, times out, or gets a 429 or 5xx is tried
three times in all. Every attempt is logged for 30 days:

```ts
const { deliveries } = await dh.org.webhooks.deliveries(endpoint.id);
const failed = deliveries.find((d) => !d.ok);
if (failed) await dh.org.webhooks.redeliver(endpoint.id, failed.id);
```

## Examples

[`examples/`](examples) has small apps that run as they are:

- [camera-to-browser](examples/camera-to-browser): a server mints stream keys;
  one page publishes the webcam, another watches.
- [device-control](examples/device-control): a Node device
  (`@droidhub/sdk-node`) publishes generated video and acts on data messages;
  a page watches it and sends commands.
- [webhooks](examples/webhooks): verifying signed webhooks in Express.

## Reference

### `new DroidHub({ key, baseUrl?, fetch?, maxRetries?, timeoutMs?, dangerouslyAllowBrowser? })`

`baseUrl` defaults to `https://platform.droidhub.cloud`. The client retries a
request the API rate-limited (after its `Retry-After`), and reads that hit a
network error or a 502, 503 or 504, up to `maxRetries` times (default 2; 0
turns it off). A request with no answer after `timeoutMs` (default 60000; 0
for no limit) fails with `network_error`, and only reads are retried. Every
request sends `DroidHub-SDK: js/<version>` (`VERSION`). Each key gets 600 requests a minute, except server keys, which
have no limit. Stream keys always have it.

`dh.whoami()` returns the key the client was made with and what it can do:
`{ kind: "api", scopes, … }` or `{ kind: "stream", roomId, identity, can, … }`.

### Rooms

| Call | Needs | Returns |
|---|---|---|
| `dh.room.create({ name, hls?, settings? })` | `rooms:write` | `Room` |
| `dh.room.list()` | `rooms:read` | `Room[]` |
| `dh.room(id).get()` | `rooms:read`, or a stream key for that room | `Room` |
| `dh.room(id).update({ name?, hls? })` | `rooms:write` | `Room` |
| `dh.room(id).delete()` | `rooms:write` | |
| `dh.room(id).settings.get()` / `.update(patch)` | `rooms:read` / `rooms:write` | `{ settings, overrides }` |
| `dh.room(id).keys.create({ can, identity?, label?, expiresIn? })` | `keys:write` | `{ key, streamKey }` |
| `dh.room(id).keys.list()` | `keys:read` | `StreamKey[]` |
| `dh.room(id).connect({ identity?, can?, video?, name? })` | `rooms:connect`, or a stream key for that room | `RoomConnection` |
| `dh.room(id).grant(options?)` | same as `connect` | the grant, without joining |
| `dh.room(id).sessions()` | `rooms:read`, or a stream key for that room | `RoomSession[]`, newest first |
| `dh.room(id).participants.list()` / `.get(identity)` | `rooms:read`, or a stream key for that room | `RoomParticipant[]` / `RoomParticipant \| null` |
| `dh.room(id).participants.update(identity, { can })` | `rooms:write`, plus `rooms:connect` to add a capability | `RoomParticipant` |
| `dh.room(id).participants.remove(identity)` | `rooms:write` | |
| `dh.room(id).data.send(topic, payload, { to?, reliable? })` | `rooms:connect` | `{ sent }` |
| `dh.room(id).pause(reason?)` / `.resume()` | `rooms:write` or `controller:write` | `PauseState` / |
| `dh.keys.get(keyId)` | `keys:read` | `StreamKey` |
| `dh.keys.revoke(keyId)` | `keys:write` | `{ key, disconnected }` |
| `dh.events.list({ roomId?, type?, before?, limit? })` | `rooms:read` | `{ events, next }` |
| `dh.events.iterate({ roomId?, type?, before?, pageSize? })` | `rooms:read` | every `PlatformEvent`, page after page |

`hls` decides which video streams are recorded to HLS: `"off"`, `"main"` or
`"all"`. New rooms take the organisation's `newRooms.hls`, `"off"` unless you
change it. `expiresIn` takes seconds or `"30m"`, `"1h"`, `"7d"`. Lists that
page take `before` (a page's `next`, or an ISO 8601 time) and `limit` (up to
200, default 50).

With an API key, `connect` needs an `identity`, and the connection receives
video and audio and sends data unless you pass `can`: add `"video.publish"` or
`"audio.publish"` to publish. `video` names the video stream (default
`"main"`): lowercase letters, digits, dashes and underscores, up to 32. A
stream key connects as its fixed identity (another one fails with
`identity_fixed`), or as a made-up guest identity when it has none; it can't
choose one (`identity_not_allowed`), so whoever holds a shared key can't pose
as someone else. While a room is paused, connections can't send data until it's
resumed. A connection that asks for data alone (`can: ["data.publish"]`) opens
no WebRTC at all.

`participants.update` changes what a live connection may do without it
reconnecting: receiving, `audio.publish` (to mute someone) and `data.publish`
turn on or off at once (`can: []` leaves it only listening to data). `video.publish` stays as the connection was granted
(`publish_fixed`), a connection that joined for data alone can't be given video
or audio (`media_fixed`), and only connections made through API v2 can change
(`not_updatable`). `remove` disconnects someone; revoke their key to keep them
out. `data.send` sends from your server without joining: receivers get
`from: null`, it's refused while the room is paused (`room_paused`), and `sent`
is false when the room isn't open.

### Your organisation

| Call | Needs |
|---|---|
| `dh.org.get()` / `.update({ name?, slug? })` | `org:read` / `org:write` |
| `dh.org.settings.get()` / `.update(patch)` | `org:read` / `org:write` |
| `dh.org.keys.list()` / `.get(id)` / `.create({ name, permissions, expiresIn?, server? })` / `.update(id, { server })` / `.delete(id)` | `org:read` / `org:write` |
| `dh.org.keys.roll(id, { expireOldIn? })`: a new key like it; the old one works for `0`, `"1h"`, `"24h"` (default) or `"7d"` | `org:write` |
| `dh.org.usage({ from?, to? })`: API requests per key per day | `org:read` |
| `dh.org.audit.list({ category?, actor?, q?, before?, limit? })` / `.iterate()` | `audit:read` |
| `dh.org.members.list()` | `org:read` |
| `dh.org.members.update(userId, { role })` / `.remove(userId)` | every scope |
| `dh.org.invitations.list()` | `org:read` |
| `dh.org.invitations.create({ email, role? })` / `.cancel(id)` | every scope |
| `dh.org.webhooks.list()` / `.create({ url, events? })` / `.update(id, { enabled?, events? })` / `.test(id)` / `.delete(id)` | `webhooks:manage` |
| `dh.org.webhooks.deliveries(id, { before?, limit? })` / `.delivery(id, deliveryId)` / `.redeliver(id, deliveryId)` | `webhooks:manage` |

A key can't create or delete a key holding a scope it doesn't hold itself, and
nothing a key creates outlives it: a key that expires caps the expiry of the
API keys and stream keys it makes. An API key's `expiresIn` runs from a day to
a year. `streams:write` grants `rooms:write`, except pausing and
`participants.update`. An admin can do anything a key can, so managing members
takes a key holding every scope; roles are `admin` and `member`, and owners are
managed in the dashboard. An invitation is accepted at its `acceptUrl` within
48 hours; when `emailed` is false, send the link yourself. An organisation can
have 100 invitations waiting. `webhooks.list()` reports each endpoint's
`lastDelivery`. `webhooks.test(id)` sends a signed `webhook.test` event and
returns `{ ok, status, error }`.

### `RoomConnection`

| Member | |
|---|---|
| `video.publish(source, options?)` | Node: `{ width, height }`, then `pushFrame({ width, height, format: "rgba", data })`. Browser: a video `MediaStreamTrack`, or `"camera"` / `"screen"` to ask the user for one. Needs `video.publish`. The video goes out under the name given at `connect` (`video`, default `"main"`). `options`: `resolution`, `framerate`, `maxBitrateKbps`, `codec`, `simulcast`, `priority`. |
| `audio.publish(source, options?)` | Node: `{ sampleRate, channels }`, then `await pushFrame({ sampleRate, channels, samples })` with 16-bit PCM (`Int16Array`, interleaved). Browser: `"microphone"` or an audio `MediaStreamTrack`. Needs `audio.publish`. Returns `mute()`, `unmute()`, `muted`, `stop()`. `options`: `quality`, `dtx`, `echoCancellation`, `noiseSuppression`, `autoGainControl`. |
| `media` | The room's settings for publishing, or null from a server that doesn't send them. |
| `audio.on("stream" \| "ended", handler)`, `audio.streams()` | Other connections' sound. Node: `for await (const frame of sound.frames({ sampleRate?, channels? }))`. Browser: `sound.attach()` returns an `<audio>` to add to the page. Needs `audio.receive`. |
| `audio.blocked`, `audio.unblock()`, `audio.on("blocked", handler)` | Browser: whether the page may play sound yet; call `unblock()` from a click. |
| `video.on("stream" \| "ended", handler)`, `video.streams()` | Other connections' video. Node: `for await (const frame of video.frames())` gives RGBA frames. Browser: `video.attach(element)`. Needs `video.receive`. |
| `data.send(topic, payload, { reliable?, to? })` | `payload` is a string or bytes, up to 15 KiB. Every message arrives, in order. With `reliable: false`, a link that falls behind keeps only the newest message on each topic: for stick positions and telemetry. Needs `data.publish`; fails with `room_paused` while the room is paused and `not_connected` while the link is down. |
| `on("refused", handler)` | A message you sent wasn't carried: `{ topic, error }`, usually `rate_limited` (over 1,000 messages or 4 MiB a second). |
| `data.on(topic \| "*", handler)` | `message.topic`, `.from`, `.bytes`, `.text()`, `.json()`. |
| `rpc.handle(method, handler)`, `rpc.call(identity, method, payload?, { timeoutMs? })` | Request and response with another connection. |
| `participants()`, `on("participant.joined" \| "participant.left" \| "participant.updated", handler)` | Who else is in the room, and what they may do. |
| `can`, `on("capabilities", handler)` | What this connection may do now; follows `participants.update`. |
| `paused`, `on("paused", handler)` | Since when and why the room is paused, `null` when it isn't. |
| `state`, `on("reconnecting" \| "reconnected" \| "disconnected", handler)` | `"connected"`, `"reconnecting"` or `"disconnected"`. A dropped link comes back by itself for up to a minute. `disconnected` says why: `client`, `superseded` (the same identity connected elsewhere), `removed`, `room_closed`, `server_shutdown` or `network`. |
| `failsafe({ topics?, timeoutMs? })` | For devices: `state` (`"idle"`, `"active"` or `"stopped"`), `reason`, `on("stop", handler)`, `on("resume", handler)`, `close()`. See [Stop when commands stop](#stop-when-commands-stop). |
| `disconnect()` | |

Messages your server sends with `dh.room(id).data.send` arrive with
`from: null`; every other one names its sender. Topics starting with `dh.` are
the SDK's own.

### Errors

Every failure is a `DroidHubError` with `status` (HTTP status, or 0 when there
was no answer), `code`, `requestId` (the API's `req_…` id: find the request
in the console's Logs, and quote it when you report a problem) and, when the
API asks you to wait, `retryAfter` seconds. `DroidHubErrorCode` lists the codes:

| Code | Status | |
|---|---|---|
| `unauthorized` | 401 | The key isn't valid, was revoked or expired |
| `insufficient_scope` | 403 | The API key lacks a scope, or a stream key can't do this |
| `insufficient_capability` | 403 | The connection or stream key may not do this |
| `wrong_room` | 403 | A stream key for another room |
| `identity_fixed`, `identity_not_allowed` | 403 | A stream key's identity is set by the key |
| `invalid_request` | 400 | The message says which field |
| `not_found`, `not_connected` | 404 | |
| `rate_limited` | 429 | Retried for you; `retryAfter` says how long |
| `room_full` | 409 | The room has all the connections `room.maxConnections` allows |
| `too_many_rooms`, `too_many_connections` | 409 | The organisation's limits on `connect()` |
| `too_many_video_streams` | 409 | A room takes up to 8 video streams |
| `too_many_hls_streams` | 409 | The organisation's HLS limit |
| `hls_capacity` | 503 | HLS is full for everyone; try again after `retryAfter` |
| `room_paused` | 409 | The room is paused |
| `media_fixed` | 409 | The connection joined for data alone: it can't be given video or audio |
| `pause_unconfirmed` | 503 | Pausing or resuming didn't reach every connection yet: call it again |
| `sdk_outdated` | 426 | This version of the SDK can't send data any more: update it |
| `api_key_in_browser`, `invalid_key` | 0 | The key, before any request |
| `missing_dependency` | 0 | Video or audio from Node with `@droidhub/sdk` alone: install `@droidhub/sdk-node` and import `DroidHub` from it |
| `connect_failed`, `capture_failed`, `network_error` | 0 | |
| `rpc_timeout`, `rpc_unknown_method` | 0 | An RPC call nobody answered, or nobody handles |

An organisation's limits are 5 rooms live, 30 connections and 1 HLS recording
at once on the free plan. A recording that doesn't fit when a video stream
starts is skipped and reported by the `camera.hls_refused` webhook.

## Development

The repository holds both packages as npm workspaces, `packages/sdk` and
`packages/sdk-node`, versioned and released together.

```sh
npm install
npm test               # build, check the types, run the unit tests (no server needed)
```

The other tests run against a real DroidHub, with an API key from a test
organisation: they create and delete rooms, stream keys, API keys, webhooks
and an invitation, change the organisation's settings and put them back, and
pause and resume it. The key needs every scope.

```sh
export DROIDHUB_URL=https://platform.droidhub.cloud
export DROIDHUB_API_KEY=dh_api_…
npm run test:live      # in Node
npm run test:browser   # in headless Chrome; set CHROME_PATH if it isn't found
```

## Releasing

1. Set the new version in both packages, and `@droidhub/sdk-node`'s dependency
   on `@droidhub/sdk` to the same version: `npm version 0.8.0 --no-git-tag-version -ws`,
   then edit `packages/sdk-node/package.json`.
2. Add a `## [0.8.0] - YYYY-MM-DD` section to `CHANGELOG.md` with what changed,
   and a compare link at the bottom. Merge it to `main`.
3. Tag that commit and push the tag: `git tag v0.8.0 && git push origin v0.8.0`.

The release workflow builds, tests and publishes both packages to npm with
provenance, `@droidhub/sdk` first, then creates the GitHub release with that
version's `CHANGELOG.md` section as its notes. It fails before publishing if
the tag doesn't match every version or the changelog has no section for it,
and skips a package whose version is already on npm. A prerelease version (`0.8.0-beta.1`) is published
under the `next` dist-tag, so `latest` stays stable.

Publishing uses npm trusted publishing: npm trusts `release.yml` in this
repository, so no npm token is stored anywhere. The trust is set on each
package with `npm trust github <package> --file release.yml --repo droidhub-oss/sdk-js --allow-publish`.

## License

MIT
