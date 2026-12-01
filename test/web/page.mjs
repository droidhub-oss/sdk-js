// The browser side of test/browser.test.mjs, written only against the SDK.
import { DroidHub, DroidHubError } from "../../dist/browser.js";

const log = (...parts) => window.__log.push(parts.join(" "));
window.__log = [];

window.runViewer = async (baseUrl, key, roomId) => {
  const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect();
  window.__viewer = conn;
  const element = document.getElementById("v");
  const show = (stream) => {
    stream.attach(element);
    log("STREAM", stream.from, stream.name);
  };
  for (const stream of conn.video.streams()) show(stream);
  conn.video.on("stream", show);
  conn.on("estop", (estop) => log("ESTOP", estop ? estop.reason : "cleared"));
  conn.on("capabilities", (can) => log("CAN", can.join(",")));
  conn.rpc.handle("ping", (payload, { from }) => ({ pong: payload, from }));
  log("VIEWER", conn.identity, conn.can.join(","));
};

window.callNode = (identity, method, payload) => window.__viewer.rpc.call(identity, method, payload);

window.trySend = async () => {
  try {
    await window.__viewer.data.send("pointer", "{}");
    return "sent";
  } catch (error) {
    return error instanceof DroidHubError ? error.code : `other: ${error}`;
  }
};

window.runHelperCamera = async (baseUrl, key, roomId) => {
  const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect({ video: "front" });
  const local = await conn.video.publish("camera");
  log("HELPER", conn.identity, local.name);
};

window.sendPointer = async (x, y) => {
  await window.__viewer.data.send("pointer", JSON.stringify({ x, y, buttons: 1 }), { reliable: false });
};

window.runCamera = async (baseUrl, key, roomId) => {
  const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect({ video: "webcam" });
  const media = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 360 } });
  const local = await conn.video.publish(media.getVideoTracks()[0]);
  window.__camera = { conn, local };
  log("CAMERA", conn.identity, local.name);
};

window.tryBadKey = async (baseUrl, roomId) => {
  try {
    await new DroidHub({ key: "dh_sk_definitelynotakey", baseUrl }).room(roomId).connect();
    return "connected";
  } catch (error) {
    return error instanceof DroidHubError ? `${error.status} ${error.code}` : `other: ${error}`;
  }
};
