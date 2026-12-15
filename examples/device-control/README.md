# Device control

A Node process acts as a device: it joins a room, publishes video and acts on
data messages. A browser page shows the device's video and sends it commands.

- `device.mjs` publishes a generated test pattern with a square on it, as raw
  RGBA frames. Arrow-key messages move the square; `reset` and `color`
  commands put it back in the centre or change its colour.
- `public/index.html` shows the video and sends key presses on the `key` topic
  and button clicks on the `command` topic.
- `server.mjs` holds your API key. It creates the room, mints the device's
  stream key, serves the page, and mints a stream key for each page that
  opens.

The device's key allows `video.publish` only. Everyone in a room receives its
data, so the device needs nothing else to take commands. The page's key allows
`video.receive` and `data.publish`.

## Run

You need Node 20.6 or later and an API key with `rooms:write` and `keys:write`.

```sh
# Once, from the repository root: installs and builds the SDK
npm install

cd examples/device-control
npm install
DROIDHUB_API_KEY=dh_api_… npm start
```

The server prints the command that starts the device, with its stream key.
Run it in a second terminal:

```sh
DROIDHUB_URL=https://platform.droidhub.cloud DEVICE_KEY=dh_sk_… npm run device
```

Open http://localhost:3000, then press the arrow keys or click the buttons.
The device logs each command and the square moves in the video.

Ctrl+C stops each process. Stopping the server deletes the room.

## Environment

| Variable | Used by | |
|---|---|---|
| `DROIDHUB_API_KEY` | `server.mjs` | Required. An API key with `rooms:write` and `keys:write`. |
| `DEVICE_KEY` | `device.mjs` | Required. The stream key the server prints. |
| `DROIDHUB_URL` | both | The platform. Default: `https://platform.droidhub.cloud`. |
| `PORT` | `server.mjs` | Default: `3000`. |

## Notes

- Messages are reliable by default: they arrive in order. For a stream of
  positions, send with `{ reliable: false }`.
- `conn.data.send(topic, payload, { to: ["device"] })` sends to one identity
  instead of the whole room.
- To let one person at a time send commands, mint page keys without
  `data.publish` and grant it from your server with
  `dh.room(id).participants.update(identity, { can })`.
