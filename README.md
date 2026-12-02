# @droidhub/sdk

Connect any app to a DroidHub room. Send video and audio into it and receive
them out of it, send and receive real-time data, and manage rooms, keys and
your organisation. What the video and the data mean is up to your app: a remote
desktop sends its screen and takes pointer data, a robot sends its cameras and
takes drive commands, a sensor rig sends telemetry.

Works in Node and in browsers. The transport underneath is WebRTC (LiveKit)
today; nothing about it leaks into your code.

```sh
npm install @droidhub/sdk
npm install @livekit/rtc-node   # to connect from Node
npm install livekit-client      # to connect from a browser
```

Only the side that connects needs the second package. Managing rooms and keys
needs neither.

## Keys

Every client takes one key, and its permissions decide what works.

- **API key** (`dh_api_…`): belongs to your organisation and acts for it
  within its scopes. Create one in the dashboard or with `dh.org.keys.create`.
  Keep it on your server. Tick **Server key** (or pass `server: true`) and it
  has no rate limit.
- **Stream key** (`dh_sk_…`): bound to one room, optionally to one identity,
  optionally with an expiry. It says what a connection may do:
  `video.publish`, `video.receive`, `audio.publish`, `audio.receive`,
  `data.publish`. Everyone in a room receives its data. Mint stream keys on your server and hand them to the apps that
  connect. Revoke one and whoever holds it is disconnected and can't connect
  again.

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

The host (Node) publishes its screen and moves its mouse:

```ts
import { DroidHub } from "@droidhub/sdk";

const conn = await new DroidHub({ key: hostStreamKey }).room(roomId).connect();

const screen = await conn.video.publish({ width: 1280, height: 720 });
setInterval(() => screen.pushFrame(captureScreenAsRGBA()), 33);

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

In Node, sound is 16-bit PCM in and out, for speech synthesis, transcription
or recording:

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

// Stop everything, whoever is driving.
await room.estop("Operator pressed stop");
```

Each connection hears about it:

```ts
conn.on("capabilities", (can) => setControlsEnabled(can.includes("data.publish")));
conn.on("estop", (estop) => showBanner(estop ? `Stopped: ${estop.reason}` : null));
```

## Request and response

`rpc` calls a method on another connection and waits for its answer, over the
room's data channel. Both sides need `data.publish`.

```ts
// On the robot, the kiosk, the desktop host…
conn.rpc.handle("battery", async () => ({ percent: await readBattery() }));

// Anywhere else in the room
const { percent } = await conn.rpc.call<{ percent: number }>("robot-1", "battery");
```

A handler's thrown error reaches the caller as a `DroidHubError` with the same
`code`. A call nobody answers fails with `rpc_timeout` (10 s by default; pass
`{ timeoutMs }`).

## Reference

### `new DroidHub({ key, baseUrl?, fetch?, maxRetries? })`

`baseUrl` defaults to `https://platform.droidhub.cloud`. The client retries a
request the API rate-limited (after its `Retry-After`), and reads that hit a
network error or a 502, 503 or 504, up to `maxRetries` times (default 2; 0
turns it off). Each key gets 600 requests a minute, except server keys, which
have no limit. Stream keys always have it.

`dh.whoami()` returns the key the client was made with and what it can do:
`{ kind: "api", scopes, … }` or `{ kind: "stream", roomId, identity, can, … }`.

### Rooms

| Call | Needs | Returns |
|---|---|---|
| `dh.room.create({ name, hls? })` | `rooms:write` | `Room` |
| `dh.room.list()` | `rooms:read` | `Room[]` |
| `dh.room(id).get()` | `rooms:read`, or a stream key for that room | `Room` |
| `dh.room(id).update({ name?, hls? })` | `rooms:write` | `Room` |
| `dh.room(id).delete()` | `rooms:write` | |
| `dh.room(id).keys.create({ can, identity?, label?, expiresIn? })` | `keys:write` | `{ key, streamKey }` |
| `dh.room(id).keys.list()` | `keys:read` | `StreamKey[]` |
| `dh.room(id).connect({ identity?, can?, video?, name? })` | `rooms:connect`, or a stream key for that room | `RoomConnection` |
| `dh.room(id).grant(options?)` | same as `connect` | the grant, without joining |
| `dh.room(id).sessions()` | `rooms:read`, or a stream key for that room | `RoomSession[]`, newest first |
| `dh.room(id).participants.list()` / `.get(identity)` | `rooms:read`, or a stream key for that room | `RoomParticipant[]` / `RoomParticipant \| null` |
| `dh.room(id).participants.update(identity, { can })` | `rooms:write`, plus `rooms:connect` to add a capability | `RoomParticipant` |
| `dh.room(id).participants.remove(identity)` | `rooms:write` | |
| `dh.room(id).data.send(topic, payload, { to?, reliable? })` | `rooms:connect` | `{ sent }` |
| `dh.room(id).estop(reason?)` / `.clearEstop()` | `rooms:write` or `controller:write` | `EstopState` / |
| `dh.keys.get(keyId)` | `keys:read` | `StreamKey` |
| `dh.keys.revoke(keyId)` | `keys:write` | `{ key, disconnected }` |

`hls` decides which video streams are recorded to HLS: `"off"` (the default),
`"main"` or `"all"`. `expiresIn` takes seconds or `"30m"`, `"1h"`, `"7d"`.

With an API key, `connect` needs an `identity`, and the connection receives
video and audio and sends data unless you pass `can`: add `"video.publish"` or
`"audio.publish"` to publish.
A stream key connects as its fixed identity, or as a made-up guest identity
when it has none; it can't choose one (`identity_not_allowed`), so whoever
holds a shared key can't pose as someone else. While a room is e-stopped,
connections can't send data until the e-stop is cleared.

`participants.update` changes what a live connection may do without it
reconnecting: receiving, `audio.publish` (to mute someone) and `data.publish`
turn on or off at once.
`video.publish` stays as the connection was granted (`publish_fixed`), and only
connections made through API v2 can change (`not_updatable`). `remove`
disconnects someone; revoke their key to keep them out. `data.send` sends from
your server without joining: receivers get `from: null`, it's refused while the
room is e-stopped (`estopped`), and `sent` is false when the room isn't open.

### Your organisation

| Call | Needs |
|---|---|
| `dh.org.get()` / `.update({ name?, slug? })` | `org:read` / `org:write` |
| `dh.org.keys.list()` / `.get(id)` / `.create({ name, permissions, expiresIn?, server? })` / `.update(id, { server })` / `.delete(id)` | `org:read` / `org:write` |
| `dh.org.members.list()` | `org:read` |
| `dh.org.members.update(userId, { role })` / `.remove(userId)` | every scope |
| `dh.org.invitations.list()` | `org:read` |
| `dh.org.invitations.create({ email, role? })` / `.cancel(id)` | every scope |
| `dh.org.webhooks.list()` / `.create(url)` / `.update(id, { enabled })` / `.test(id)` / `.delete(id)` | `webhooks:manage` |

A key can't create or delete a key holding a scope it doesn't hold itself, and
nothing a key creates outlives it: a key that expires caps the expiry of the
API keys and stream keys it makes. An API key's `expiresIn` runs from a day to
a year. `streams:write` grants `rooms:write`, except the e-stop and
`participants.update`. An admin can do anything a key
can, so managing members takes a key holding every scope; roles are `admin` and
`member`, and owners are managed in the dashboard. An invitation is accepted at
its `acceptUrl` within 48 hours; when `emailed` is false, send the link
yourself. An organisation can have 100 invitations waiting. `webhooks.test(id)` sends a signed `webhook.test` event and returns
`{ ok, status, error }`.

### `RoomConnection`

| Member | |
|---|---|
| `video.publish(source)` | Node: `{ width, height }`, then `pushFrame({ width, height, format: "rgba", data })`. Browser: a video `MediaStreamTrack`, or `"camera"` / `"screen"` to ask the user for one. Needs `video.publish`. The video goes out under the name given at `connect` (`video`, default `"main"`). |
| `audio.publish(source)` | Node: `{ sampleRate, channels }`, then `await pushFrame({ sampleRate, channels, samples })` with 16-bit PCM (`Int16Array`, interleaved). Browser: `"microphone"` or an audio `MediaStreamTrack`. Needs `audio.publish`. Returns `mute()`, `unmute()`, `muted`, `stop()`. |
| `audio.on("stream" \| "ended", handler)`, `audio.streams()` | Other connections' sound. Node: `for await (const frame of sound.frames({ sampleRate?, channels? }))`. Browser: `sound.attach()` returns an `<audio>` to add to the page. Needs `audio.receive`. |
| `audio.blocked`, `audio.unblock()`, `audio.on("blocked", handler)` | Browser: whether the page may play sound yet; call `unblock()` from a click. |
| `video.on("stream" \| "ended", handler)`, `video.streams()` | Other connections' video. Node: `for await (const frame of video.frames())` gives RGBA frames. Browser: `video.attach(element)`. Needs `video.receive`. |
| `data.send(topic, payload, { reliable?, to? })` | `payload` is a string or bytes. Reliable messages arrive in order; lossy ones are faster and may drop. Needs `data.publish`; fails with `estopped` while the room is e-stopped. |
| `data.on(topic \| "*", handler)` | `message.topic`, `.from`, `.bytes`, `.text()`, `.json()`. |
| `rpc.handle(method, handler)`, `rpc.call(identity, method, payload?, { timeoutMs? })` | Request and response with another connection. |
| `participants()`, `on("participant.joined" \| "participant.left" \| "participant.updated", handler)` | Who else is in the room, and what they may do. |
| `can`, `on("capabilities", handler)` | What this connection may do now; follows `participants.update`. |
| `estop`, `on("estop", handler)` | The room's e-stop while latched, `null` once cleared. |
| `state`, `on("reconnecting" \| "reconnected" \| "disconnected", handler)` | `"connected"`, `"reconnecting"` or `"disconnected"`. |
| `disconnect()` | |

In Node, a message sent in a newcomer's first moments (about 3 seconds, before
the room has announced it) arrives with `from: null`. Everything is delivered;
only the sender can be unknown that early. Messages your server sends with
`dh.room(id).data.send` always arrive with `from: null`. Topics starting with
`dh.` are the SDK's own.

### Errors

Every failure is a `DroidHubError` with `status` (HTTP status, or 0 when there
was no answer), `code` (`not_found`, `insufficient_scope`, `wrong_room`,
`rate_limited`, …) and, when the API asks you to wait, `retryAfter` seconds.

An organisation's limits (5 rooms live, 30 connections and 1 HLS recording at
once on the free plan) refuse with status 409: `connect()` with
`too_many_rooms` or `too_many_connections`, turning HLS on for a live room
with `too_many_hls_streams`. `hls_capacity` (503, with `retryAfter`) means HLS
is full for everyone. A recording that doesn't fit when a video stream starts
is skipped and reported by the `camera.hls_refused` webhook.

### Webhooks

```ts
const event = await DroidHub.verifyWebhook(rawBody, req.headers["x-droidhub-signature"], secret);

if (event.type === "stream.live") {
  console.log(event.data.streamId, event.data.name); // typed by event type
}
```

Pass the raw body, before any JSON parsing. It throws `invalid_signature` if
the body doesn't match. Events are typed by `type` (`WebhookEventMap` lists
them); they name rooms "streams", so `streamId` is the room's id.

## Development

```sh
npm install
npm run build
```

The tests run against a real DroidHub, with an API key from a test
organisation: they create and delete rooms, stream keys, API keys, a webhook
and an invitation, rename the organisation and put it back, and latch and clear
an e-stop. The key needs every scope.

```sh
export DROIDHUB_URL=https://platform.droidhub.cloud
export DROIDHUB_API_KEY=dh_api_…
npm test               # in Node
npm run test:browser   # in headless Chrome; set CHROME_PATH if it isn't found
```

## License

MIT
