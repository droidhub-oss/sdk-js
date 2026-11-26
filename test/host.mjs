// A remote desktop host, written only against the SDK: it publishes its
// "screen" (a solid red frame) and logs the pointer messages it gets.
//   node test/host.mjs <baseUrl> <streamKey> <roomId>
import { DroidHub } from "../dist/node.js";

const [baseUrl, key, roomId] = process.argv.slice(2);
const host = await new DroidHub({ key, baseUrl }).room(roomId).connect();

const width = 320;
const height = 180;
const screen = await host.video.publish({ width, height });
const frame = new Uint8Array(width * height * 4);
for (let i = 0; i < frame.length; i += 4) frame.set([200, 40, 40, 255], i);
const timer = setInterval(() => screen.pushFrame({ width, height, format: "rgba", data: frame }), 66);

host.data.on("pointer", (message) => console.log("POINTER", message.from, message.text()));
host.on("participant.joined", (participant) => console.log("JOINED", participant.identity));
host.on("disconnected", (reason) => {
  console.log("HOST DISCONNECTED", reason);
  clearInterval(timer);
  setTimeout(() => process.exit(0), 200);
});
console.log("HOST READY", host.identity, host.can.join(","));

process.on("SIGTERM", async () => {
  clearInterval(timer);
  await host.disconnect();
  process.exit(0);
});
