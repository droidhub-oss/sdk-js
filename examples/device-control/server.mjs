// Creates the room, mints the device's stream key, serves the control page and
// mints a stream key for each control page that opens. The API key never
// leaves this process.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { DroidHub } from "@droidhub/sdk";

const port = Number(process.env.PORT ?? 3000);
const baseUrl = process.env.DROIDHUB_URL ?? "https://platform.droidhub.cloud";
const dh = new DroidHub({ key: process.env.DROIDHUB_API_KEY, baseUrl });

const room = await dh.room.create({ name: "device-control" });

// The device publishes video. Everyone in a room receives its data, so it needs nothing else.
// Expires in a day, so a server that dies without Ctrl+C leaves no key behind for long.
const device = await dh.room(room.id).keys.create({ identity: "device", can: ["video.publish"], label: "device", expiresIn: "1d" });

// The pages load the SDK and livekit-client straight from node_modules.
const folders = [
  ["/sdk/", new URL(".", import.meta.resolve("@droidhub/sdk"))],
  ["/livekit/", new URL(".", import.meta.resolve("livekit-client"))],
  ["/", new URL("public/", import.meta.url)],
];
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript" };

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  try {
    if (req.method === "POST" && url.pathname === "/key") {
      // A control page watches the device and sends it commands. It must join within 10 minutes.
      const { streamKey } = await dh.room(room.id).keys.create({
        can: ["video.receive", "data.publish"],
        expiresIn: "10m",
      });
      return reply(res, 200, JSON.stringify({ baseUrl, roomId: room.id, key: streamKey }), "application/json");
    }
    const file = fileFor(url.pathname === "/" ? "/index.html" : url.pathname);
    if (!file) return reply(res, 404, "Not found");
    reply(res, 200, await readFile(file), types[extname(file.pathname)]);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "EISDIR") return reply(res, 404, "Not found");
    console.error(err);
    reply(res, 500, err.message);
  }
}).listen(port, "127.0.0.1", () => {
  console.log(`Room ${room.id}`);
  console.log(`Control page: http://localhost:${port}`);
  console.log("Start the device in another terminal:");
  console.log(`  DROIDHUB_URL=${baseUrl} DEVICE_KEY=${device.streamKey} npm run device`);
});

// Ctrl+C deletes the room.
process.on("SIGINT", async () => {
  await dh.room(room.id).delete().catch(() => {});
  process.exit(0);
});

function fileFor(pathname) {
  for (const [prefix, folder] of folders) {
    if (!pathname.startsWith(prefix)) continue;
    const file = new URL(pathname.slice(prefix.length), folder);
    return file.href.startsWith(folder.href) ? file : null;
  }
  return null;
}

function reply(res, status, body, type = "text/plain") {
  res.writeHead(status, { "Content-Type": type }).end(body);
}
