# Camera to browser

One page publishes your webcam into a DroidHub room. Another page watches it.

`server.mjs` holds your API key. On start it creates a room. Each time a page
opens, the server mints a stream key for that room: `video.publish` for the
publish page, `video.receive` for the watch page. The pages connect with those
keys, so the API key never reaches a browser.

## Run

You need Node 20.6 or later and an API key with `rooms:write` and `keys:write`.

```sh
# Once, from the repository root: installs and builds the SDK
npm install

cd examples/camera-to-browser
npm install
DROIDHUB_API_KEY=dh_api_… npm start
```

Open http://localhost:3000/publish.html and allow the camera. Open
http://localhost:3000/watch.html in another tab or browser. Ctrl+C stops the
server and deletes the room.

Browsers allow the camera on `localhost` and on HTTPS pages only.

## Environment

| Variable | |
|---|---|
| `DROIDHUB_API_KEY` | Required. An API key with `rooms:write` and `keys:write`. |
| `DROIDHUB_URL` | The platform. Default: `https://platform.droidhub.cloud`. |
| `PORT` | Default: `3000`. |

## Files

| File | |
|---|---|
| `server.mjs` | Creates the room, mints stream keys at `POST /key?as=publish` and `POST /key?as=watch`, serves the pages. |
| `public/join.js` | Fetches a stream key and joins the room with it. |
| `public/publish.html` | `conn.video.publish("camera")` |
| `public/watch.html` | `conn.video.on("stream", (video) => video.attach(element))` |

The pages load `@droidhub/sdk` and `livekit-client` from `node_modules`
through an import map, so there is no build step. In your own app, import
`@droidhub/sdk` and let your bundler resolve it.
