# @droidhub/sdk-node

[`@droidhub/sdk`](https://www.npmjs.com/package/@droidhub/sdk) for Node apps
with video or audio: send and receive video, audio and real-time data from
Node, for a device, a bot or a recorder.

```sh
npm install @droidhub/sdk-node
```

```ts
import { DroidHub } from "@droidhub/sdk-node";

const conn = await new DroidHub({ key: process.env.DROIDHUB_STREAM_KEY! }).room(roomId).connect();

const camera = await conn.video.publish({ width: 1280, height: 720 });
setInterval(() => camera.pushFrame(nextFrame()), 33); // { width, height, format: "rgba", data }

conn.data.on("command", (message) => handle(message.json()));
// Stop on 500 ms without commands, the room being paused, or the link dropping.
conn.failsafe({ topics: ["command"] }).on("stop", () => stopMotors());
```

It exports everything `@droidhub/sdk` does and adds the native WebRTC library
that carries video and audio from Node, prebuilt for macOS (Apple silicon and Intel),
Linux (x64 and arm64, glibc) and Windows (x64). A server that manages rooms
and keys, or an app that joins rooms for data alone, needs only `@droidhub/sdk`.

The WebRTC library logs warnings and errors only. Set
`DROIDHUB_RTC_LOG_LEVEL=debug` to see everything it logs.

Docs: the [SDK README](https://github.com/droidhub-oss/sdk-js#readme) and
[platform.droidhub.cloud/docs/sdk](https://platform.droidhub.cloud/docs/sdk).

## License

MIT
