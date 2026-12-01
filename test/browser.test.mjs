// The SDK in a real browser (headless Chrome), on a page served from another
// origin than DroidHub: a viewer plays the Node host's screen and sends it
// pointer data, and a camera publishes from the page and Node receives it.
// Finds an installed Chrome; set CHROME_PATH to use another.
import http from "node:http";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import puppeteer from "puppeteer-core";
import { DroidHub } from "../dist/node.js";
import { apiKey, baseUrl, check, sleep, startHost, summary, waitFor } from "./lib.mjs";

const bundled = await build({
  entryPoints: [fileURLToPath(new URL("./web/page.mjs", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "browser",
  write: false,
  logLevel: "warning",
});
const script = bundled.outputFiles[0].contents;
const html = `<!doctype html><html><head><meta charset="utf-8"><title>SDK browser test</title></head>
<body><video id="v" autoplay muted playsinline width="320" height="180"></video>
<script type="module" src="/page.js"></script></body></html>`;
const server = http.createServer((req, res) => {
  if (req.url === "/") return res.writeHead(200, { "Content-Type": "text/html" }).end(html);
  if (req.url === "/page.js") return res.writeHead(200, { "Content-Type": "text/javascript" }).end(script);
  res.writeHead(404).end();
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const pageUrl = `http://127.0.0.1:${server.address().port}/`;

const cleanup = [];
let host, browser, nodeViewer, nodeRpc;
try {
  const dh = new DroidHub({ key: apiKey, baseUrl });
  const room = await dh.room.create({ name: "SDK browser test", hls: "off" });
  cleanup.push(() => dh.room(room.id).delete());
  const hostKey = await dh.room(room.id).keys.create({ identity: "host-laptop", can: ["video.publish"] });
  const viewerKey = await dh.room(room.id).keys.create({ identity: "browser-viewer", can: ["video.receive", "data.publish"] });
  const cameraKey = await dh.room(room.id).keys.create({ identity: "browser-cam", can: ["video.publish"] });
  const nodeViewerKey = await dh.room(room.id).keys.create({ identity: "node-viewer", can: ["video.receive"] });
  const helperKey = await dh.room(room.id).keys.create({ identity: "browser-helper", can: ["video.publish"] });
  host = await startHost(hostKey.streamKey, room.id);

  browser = await puppeteer.launch({
    ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: "chrome" }),
    headless: true,
    args: ["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
  });
  const page = await browser.newPage();
  const consoleErrors = [];
  page.on("console", (m) => m.type() === "error" && !/favicon|status of 404/.test(m.text()) && consoleErrors.push(m.text().slice(0, 160)));
  await page.goto(pageUrl, { waitUntil: "load" });
  await page.waitForFunction(() => typeof window.runViewer === "function", { timeout: 15000 });

  /* ------------------------------------- a browser viewer, cross-origin */
  await page.evaluate((b, k, r) => window.runViewer(b, k, r), baseUrl, viewerKey.streamKey, room.id);
  check("the browser connects from another origin", (await page.evaluate(() => window.__log)).some((l) => l.startsWith("VIEWER browser-viewer")));
  await page.waitForFunction(() => {
    const video = document.getElementById("v");
    return video.videoWidth > 0 && video.currentTime > 0.5;
  }, { timeout: 30000, polling: 500 });
  const size = await page.evaluate(() => [document.getElementById("v").videoWidth, document.getElementById("v").videoHeight]);
  check("the host's screen plays in a <video> through attach()", size[0] > 0, `${size[0]}x${size[1]}`);

  await waitFor("the host to see the browser", async () => host.out.includes("JOINED browser-viewer"), 10000);
  await page.evaluate(() => window.sendPointer(0.3, 0.7));
  await waitFor("pointer data from the browser", async () => host.out.includes('"x":0.3,"y":0.7'), 5000);
  check("pointer data from the browser reaches the Node host, named", host.out.includes('POINTER browser-viewer {"x":0.3,"y":0.7,"buttons":1}'));

  /* -------------------------------- a browser camera, seen from Node */
  nodeViewer = await new DroidHub({ key: nodeViewerKey.streamKey, baseUrl }).room(room.id).connect();
  const gotWebcam = new Promise((resolve) => {
    nodeViewer.video.on("stream", (v) => v.name === "webcam" && resolve(v));
    for (const v of nodeViewer.video.streams()) if (v.name === "webcam") resolve(v);
  });
  await page.evaluate((b, k, r) => window.runCamera(b, k, r), baseUrl, cameraKey.streamKey, room.id);
  check("the browser publishes a camera track under its video name", (await page.evaluate(() => window.__log)).includes("CAMERA browser-cam webcam"));
  const webcam = await Promise.race([gotWebcam, sleep(20000).then(() => null)]);
  check("Node receives the browser's camera", webcam?.from === "browser-cam", webcam ? `${webcam.from}/${webcam.name}` : "nothing");
  let frame;
  for await (const f of webcam.frames()) {
    frame = f;
    break;
  }
  check("as RGBA frames", frame?.width > 0 && frame.data.length === frame.width * frame.height * 4, `${frame?.width}x${frame?.height}`);
  const info = await dh.room(room.id).get();
  check("the room lists both video streams", ["main", "webcam"].every((n) => info.videoStreams.some((v) => v.name === n && v.status === "live")), info.videoStreams.map((v) => `${v.name}:${v.identity}`).join(" "));

  /* ------------------------------------- publish("camera") asks for one */
  const gotFront = new Promise((resolve) => {
    nodeViewer.video.on("stream", (v) => v.name === "front" && resolve(v));
  });
  await page.evaluate((b, k, r) => window.runHelperCamera(b, k, r), baseUrl, helperKey.streamKey, room.id);
  const front = await Promise.race([gotFront, sleep(20000).then(() => null)]);
  check('video.publish("camera") captures and publishes the camera', front?.from === "browser-helper", front ? `${front.from}/${front.name}` : "nothing");

  /* ------------------------------------------- RPC between browser and Node */
  nodeRpc = await dh.room(room.id).connect({ identity: "node-rpc" });
  nodeRpc.rpc.handle("whoami", (_payload, { from }) => from);
  const pong = await nodeRpc.rpc.call("browser-viewer", "ping", 42);
  check("Node calls a method the browser handles", pong?.pong === 42 && pong.from === "node-rpc", JSON.stringify(pong));
  const asked = await page.evaluate(() => window.callNode("node-rpc", "whoami"));
  check("and the browser calls Node", asked === "browser-viewer", asked);

  /* ---------------------------- e-stop and capability changes reach the page */
  const pageLog = () => page.evaluate(() => window.__log);
  await dh.room(room.id).estop("browser test");
  await waitFor("the page to hear the e-stop", async () => (await pageLog()).includes("ESTOP browser test"), 10000);
  check('the page hears the e-stop ("estop")', true);
  check("and can't send while it's latched", (await page.evaluate(() => window.trySend())) === "estopped");
  await dh.room(room.id).clearEstop();
  await waitFor("the page to hear it cleared", async () => (await pageLog()).includes("ESTOP cleared"), 10000);
  check("and hears it cleared", (await page.evaluate(() => window.trySend())) === "sent");
  await dh.room(room.id).participants.update("browser-viewer", { can: ["video.receive"] });
  await waitFor("the page to hear its new capabilities", async () => (await pageLog()).includes("CAN video.receive"), 10000);
  check('the page hears its capabilities change ("capabilities")', (await page.evaluate(() => window.trySend())) === "insufficient_capability");

  /* ----------------------------------------------------------- errors */
  check("no console errors in the page", consoleErrors.length === 0, consoleErrors.join(" | "));
  check("a bad key fails with a typed error in the browser", (await page.evaluate((b, r) => window.tryBadKey(b, r), baseUrl, room.id)) === "401 unauthorized");
} catch (error) {
  check("run completed", false, String(error?.stack ?? error).slice(0, 500));
} finally {
  await nodeViewer?.disconnect().catch(() => {});
  await nodeRpc?.disconnect().catch(() => {});
  await browser?.close().catch(() => {});
  host?.kill("SIGTERM");
  for (const undo of cleanup.reverse()) await undo().catch(() => {});
  server.close();
}
await sleep(300);
process.exit(summary() ? 1 : 0);
