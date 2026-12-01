# @droidhub/sdk

Connect any app to a DroidHub room. Send video into it and receive video out
of it, send and receive real-time data, and manage rooms, keys and your
organisation. What the video and the data mean is up to your app: a remote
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
  Keep it on your server.
- **Stream key** (`dh_sk_…`): bound to one room, optionally to one identity,
  optionally with an expiry. It says what a connection may do:
  `video.publish`, `video.receive`, `data.publish`. Everyone in a room receives
  its data. Mint stream keys on your server and hand them to the apps that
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

## Reference

### `new DroidHub({ key, baseUrl?, fetch? })`

`baseUrl` defaults to `https://platform.droidhub.cloud`.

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
| `dh.keys.revoke(keyId)` | `keys:write` | `{ key, disconnected }` |

`hls` decides which video streams are recorded to HLS: `"off"`, `"main"` (the
default) or `"all"`. `expiresIn` takes seconds or `"30m"`, `"1h"`, `"7d"`.

With an API key, `connect` needs an `identity`, and the connection receives
video and sends data unless you pass `can`: add `"video.publish"` to publish.
A stream key connects as its fixed identity, or as a made-up guest identity
when it has none; it can't choose one (`identity_not_allowed`), so whoever
holds a shared key can't pose as someone else. While a room is e-stopped,
connections can't send data until the e-stop is cleared.

### Your organisation

| Call | Needs |
|---|---|
| `dh.org.get()` | `org:read` |
| `dh.org.keys.list()` / `.create({ name, permissions })` / `.delete(id)` | `org:read` / `org:write` |
| `dh.org.members.list()` | `org:read` |
| `dh.org.webhooks.list()` / `.create(url)` / `.delete(id)` | `webhooks:manage` |

A key can't create or delete a key holding a scope it doesn't hold itself.

### `RoomConnection`

| Member | |
|---|---|
| `video.publish(source)` | Node: `{ width, height }`, then `pushFrame({ width, height, format: "rgba", data })`. Browser: a video `MediaStreamTrack`. Needs `video.publish`. The video goes out under the name given at `connect` (`video`, default `"main"`). |
| `video.on("stream" \| "ended", handler)`, `video.streams()` | Other connections' video. Node: `for await (const frame of video.frames())` gives RGBA frames. Browser: `video.attach(element)`. Needs `video.receive`. |
| `data.send(topic, payload, { reliable?, to? })` | `payload` is a string or bytes. Reliable messages arrive in order; lossy ones are faster and may drop. Needs `data.publish`. |
| `data.on(topic \| "*", handler)` | `message.topic`, `.from`, `.bytes`, `.text()`, `.json()`. |
| `participants()`, `on("participant.joined" \| "participant.left" \| "disconnected", handler)` | Who else is in the room, and what they may do. |
| `disconnect()` | |

In Node, a message sent in a newcomer's first moments (about 2 seconds, before
the room has announced it) arrives with `from: null`. Everything is delivered;
only the sender can be unknown that early.

### Errors

Every failure is a `DroidHubError` with `status` (HTTP status, or 0 when there
was no answer), `code` (`not_found`, `insufficient_scope`, `wrong_room`,
`rate_limited`, …) and, when the API asks you to wait, `retryAfter` seconds.

### Webhooks

```ts
const event = await DroidHub.verifyWebhook(rawBody, req.headers["x-droidhub-signature"], secret);
```

Pass the raw body, before any JSON parsing. It throws `invalid_signature` if
the body doesn't match.

## Development

```sh
npm install
npm run build
```

The tests run against a real DroidHub, with an API key from a test
organisation: they create and delete rooms, stream keys, an API key and a
webhook. The key needs the `rooms`, `keys`, `org` and `webhooks` scopes.

```sh
export DROIDHUB_URL=https://platform.droidhub.cloud
export DROIDHUB_API_KEY=dh_api_…
npm test               # in Node
npm run test:browser   # in headless Chrome; set CHROME_PATH if it isn't found
```

## License

MIT
