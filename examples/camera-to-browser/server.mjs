// Serves the two pages and mints a stream key for each page that opens.
// The API key never leaves this process.
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import { DroidHub } from "@droidhub/sdk";

const port = Number(process.env.PORT ?? 3000);
const baseUrl = process.env.DROIDHUB_URL ?? "https://platform.droidhub.cloud";
const dh = new DroidHub({ key: process.env.DROIDHUB_API_KEY, baseUrl });

const room = await dh.room.create({ name: "camera-to-browser" });

// What each page's key lets it do.
const roles = {
  publish: ["video.publish"],
  watch: ["video.receive"],
};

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
      const role = url.searchParams.get("as");
      if (!Object.hasOwn(roles, role)) return reply(res, 400, "Use ?as=publish or ?as=watch");
      // The key works in this room only. The page must join within 10 minutes.
      const { streamKey } = await dh.room(room.id).keys.create({ can: roles[role], expiresIn: "10m" });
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
  console.log(`Publish: http://localhost:${port}/publish.html`);
  console.log(`Watch:   http://localhost:${port}/watch.html`);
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
