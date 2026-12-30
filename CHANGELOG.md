# Changelog

`@droidhub/sdk` and `@droidhub/sdk-node` are released together, with the same
version. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and versions follow [semantic versioning](https://semver.org/). Before 1.0.0, a
minor version can change the API.

Versions before 0.6.0 were installed from GitHub and aren't on npm.

## [Unreleased]

## [0.10.0] - Unreleased

Data now goes over DroidHub's own WebSocket instead of WebRTC. **Versions
before this one can't send data once the server moves**: they are refused with
`sdk_outdated`.

### Changed

- Messages, RPC, who's in the room, permissions and pausing travel over a
  WebSocket. WebRTC carries video and audio only, and a connection without
  either opens none.
- `@droidhub/sdk` alone joins rooms for data from Node. `@droidhub/sdk-node` is
  needed for video and audio.
- The room's e-stop is now a pause: `room.pause()` and `room.resume()` replace
  `estop()` and `clearEstop()`; `conn.paused` and `on("paused")` replace
  `conn.estop` and `on("estop")`; `Room.paused` replaces `Room.estop`; the type
  is `PauseState`; the error is `room_paused`; the failsafe's reason is
  `"paused"`. Stopping a machine in an emergency belongs on the machine.
- A dropped data link comes back by itself for up to a minute. While it's down
  `send()` fails with `not_connected`.
- `reliable: false` keeps only the newest message on each topic while a link is
  behind, instead of dropping messages at random.
- An RPC answer over 15 KiB, or one that isn't JSON, fails the call at once
  (`payload_too_large`, `rpc_error`) instead of leaving it to its timeout.
- Every message names its sender from the first one: a newcomer's no longer
  arrive with `from: null`.
- Messages that arrive before `connect()` returns reach handlers added right
  after it.
- `disconnected` gives one of `client`, `superseded`, `removed`, `room_closed`,
  `server_shutdown` or `network`, no longer the media library's own value.
- `ConnectionGrant.transport` is null for a connection with no video or audio,
  and `ConnectionGrant.data` says where its data goes.
- Topics are 1 to 128 characters and messages up to 15 KiB, checked before
  sending (`invalid_request`, `payload_too_large`).
- Needs Node 22 or later.

### Added

- `on("refused")`: a message you sent wasn't carried, and why.
- `RoomParticipant.media`: whether a connection has video and audio, or joined for
  data alone.
- Error codes `room_paused`, `media_fixed`, `pause_unconfirmed`, `unavailable`
  and `sdk_outdated`; events `stream.paused` and `stream.resumed`.

## [0.9.0] - 2026-12-29

### Fixed

- Reserved topics: `"*"` handlers and failsafes no longer see any topic starting with `dh.` (only `dh.rpc` was left out). A v1 robot's `dh.hb` heartbeat, or a server message on a `dh.` topic, could keep a `"*"` failsafe from stopping. A handler for that exact topic still gets it.
- Sending on a `dh.` topic is refused with `invalid_request`, as the API now refuses it.
- RPC takes the caller from the media server only. A request whose sender isn't known yet (a connection's first moments in the room) is no longer answered as whatever identity it claims in its own `from`, so `ctx.from` can't be spoofed; its caller times out. An answer whose sender isn't known no longer resolves a call.
- A room whose safety state has a version this SDK doesn't know (`droidhub.v` in its metadata) now counts as e-stopped, with a reason saying to update the SDK. It used to count as clear. A room with no version reads as before.

### Added

- Error codes the API sends: `usage_limit_reached` and `spend_cap_reached` (402), `card_required` (402), `recording_in_progress` (409), `safety_unavailable` (503).
- `timeoutMs` on the client: a request with no answer after it fails with `network_error`. Default 60000; 0 for no limit. Requests used to wait forever. Reads that time out are retried; writes aren't.
- Every API request sends `DroidHub-SDK: js/<version>`, so the API knows which SDK called. `VERSION` is exported.

## [0.8.0] - 2026-12-17

### Added

- `conn.failsafe({ topics?, timeoutMs? })` tells a device when to stop moving:
  no input for `timeoutMs` (default 500 ms), the connection sending input
  left, the room's e-stop, or the device's link dropping. `on("stop", reason)`
  fires once per stop and `on("resume")` when input comes back. `state` is
  `"idle"`, `"active"` or `"stopped"`.
- Types: `Failsafe`, `FailsafeOptions`, `FailsafeReason`, `FailsafeState`.
- `CHANGELOG.md`, and a GitHub release with these notes for every version.

### Changed

- `@droidhub/sdk-node` no longer prints the WebRTC library's debug logs (JSON
  on stdout whenever `NODE_ENV` wasn't `production`). It logs warnings and
  errors; `DROIDHUB_RTC_LOG_LEVEL=debug` brings back the rest.

## [0.7.0] - 2026-12-16

### Changed

- The SDK is now two packages, released together:
  - `@droidhub/sdk`: the API client, and joining rooms from a browser. It
    depends on `livekit-client`, which loads only when connecting.
  - `@droidhub/sdk-node`: joining rooms from Node. It depends on
    `@livekit/rtc-node` and on the same version of `@droidhub/sdk`, and
    exports everything `@droidhub/sdk` does.
- Apps no longer install LiveKit themselves.
- Connecting from Node with `@droidhub/sdk` alone fails with
  `missing_dependency`, naming `@droidhub/sdk-node`.

To upgrade a Node app that joins rooms, install `@droidhub/sdk-node`, import
`DroidHub` from it, and remove `@livekit/rtc-node`. In a browser app, remove
`livekit-client`. A server that only manages rooms and keys keeps
`@droidhub/sdk`.

## [0.6.0] - 2026-12-16

### Added

- `dh.org.keys.roll(id, { expireOldIn })` makes a new key like the old one.
  The old key keeps working for 0, 1 h, 24 h or 7 days.
- `dh.org.usage()` returns API requests per key per day.
- `dh.org.audit.list()` and `iterate()` read the audit log. It needs
  `audit:read`, or a key with every other scope.
- `DroidHubError.requestId` carries the API's `req_` id.
- Participants list their tracks.
- Webhook endpoints say why they're paused. `webhook.paused` is a typed,
  opt-in event and carries no URL.
- Known error codes: `too_many_invitations`, `internal_error`, `already_rolled`.
- Examples: camera to browser, device control over data messages, and
  verifying webhooks in Express.
- First release on npm, published with provenance through npm trusted
  publishing.

### Changed

- `dh.room(id).data.send` returns how many bytes it sent, as `bytes`.
- The empty-room timeout tops out at 900 seconds.

### Fixed

- `verifyWebhook` refuses an empty secret with a `DroidHubError`.

## [0.5.0] - 2026-12-15

### Added

- Connections publish the way their room's settings say. `conn.media` holds
  them; `video.publish()` and `audio.publish()` turn them into capture
  constraints and publish options, and per-call options override them.
- Settings: `dh.org.settings`, `dh.room(id).settings` and
  `room.create({ settings })`.
- Events: `dh.events.list()` and `iterate()`.
- Webhooks: `events` filters, `lastDelivery`, `deliveries()`, `delivery()`
  and `redeliver()`. `participant.joined`, `participant.left` and
  `camera.hls_refused` are typed events.
- Error codes for organisation limits: `room_full`, `too_many_rooms`,
  `too_many_connections`, `too_many_hls_streams` and `hls_capacity`.
- `npm test` runs offline. `npm run test:live` runs against a real DroidHub.

### Changed

- An API key in a browser is refused unless `dangerouslyAllowBrowser` is set.
- `verifyWebhook` takes the raw body as bytes, and Node's header type.

### Fixed

- A missing key, or one with stray whitespace, says so.
- Node bundlers no longer try to bundle `@livekit/rtc-node`, and a native
  load failure isn't reported as "not installed".
- `sound.attach()` returns an `<audio>` type the page can append.
- A custom `fetch` isn't rebound.

## [0.4.0] - 2026-12-15

### Added

- Server keys: `org.keys.create({ server })` and `org.keys.update(id, { server })`
  take a key out of the per-key rate limit. `server` is on keys and on
  `whoami()`.

## [0.3.0] - 2026-12-01

### Added

- Audio: `conn.audio.publish()` sends a microphone or a track in a browser,
  and 16-bit PCM frames in Node. `conn.audio.on("stream")` receives it.
- `audio.blocked` and `unblock()` for browsers that hold sound back until the
  user interacts.
- Capabilities `audio.publish` and `audio.receive`.

### Changed

- Tracks an app hands in stay the app's: the SDK stops only what it opened.
- In a browser, `capabilities` fires once the media server allows what it
  announces.

## [0.2.0] - 2026-12-01

### Added

- Live rooms from your server: list connections, change what a connection may
  do, disconnect it, send data without joining, latch and clear the e-stop,
  and read a room's sessions.
- `dh.whoami()`.
- Organisation: renaming, API key expiry, member roles and removal,
  invitations, and pausing and testing webhooks.
- In a room: `rpc.call` and `rpc.handle`; `can`, `estop` and `state`, with
  `capabilities`, `estop`, `participant.updated`, `reconnecting` and
  `reconnected` events; `video.publish("camera" | "screen")` in a browser.
- Typed webhook events.
- Retries for rate-limited requests and for reads that fail with a network
  error, 502, 503 or 504 (`maxRetries`, default 2).

### Changed

- A stream key without a fixed identity connects as a guest. An API key's
  connection receives video and sends data by default.

## [0.1.0] - 2026-11-26

### Added

- First version: rooms, stream keys, connecting, video in and out, real-time
  data, the organisation and webhook verification, from Node and the browser.

[0.9.0]: https://github.com/droidhub-oss/sdk-js/compare/v0.8.0...v0.9.0
[0.8.0]: https://github.com/droidhub-oss/sdk-js/compare/v0.7.0...v0.8.0
[0.7.0]: https://github.com/droidhub-oss/sdk-js/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/droidhub-oss/sdk-js/releases/tag/v0.6.0
