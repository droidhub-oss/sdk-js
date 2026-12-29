// The browser side of test/browser.test.mjs, written only against the SDK.
import { DroidHub, DroidHubError } from "../../packages/sdk/dist/browser.js";

const log = (...parts) => window.__log.push(parts.join(" "));
window.__log = [];

// Remember every track getUserMedia hands out, to see which ones get stopped.
window.__gum = [];
const getUserMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
navigator.mediaDevices.getUserMedia = async (constraints) => {
  const stream = await getUserMedia(constraints);
  window.__gum.push(...stream.getTracks());
  return stream;
};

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
  window.__sounds = [];
  const hear = (sound) => {
    document.body.append(sound.attach());
    window.__sounds.push(sound);
    log("SOUND", sound.from);
  };
  for (const sound of conn.audio.streams()) hear(sound);
  conn.audio.on("stream", hear);
  conn.on("paused", (paused) => log("PAUSED", paused ? paused.reason : "resumed"));
  conn.on("capabilities", (can) => log("CAN", can.join(",")));
  conn.rpc.handle("ping", (payload, { from }) => ({ pong: payload, from }));
  log("VIEWER", conn.identity, conn.can.join(","));
};

window.callNode = (identity, method, payload) => window.__viewer.rpc.call(identity, method, payload);

/** The loudest RMS level of a received sound over about a second, through Web Audio. */
window.audioLevel = async (from) => {
  const sound = window.__sounds.find((s) => s.from === from);
  if (!sound) return -1;
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  context.createMediaStreamSource(new MediaStream([sound.track])).connect(analyser);
  const buffer = new Float32Array(analyser.fftSize);
  let loudest = 0;
  for (let i = 0; i < 20; i++) {
    await new Promise((r) => setTimeout(r, 50));
    analyser.getFloatTimeDomainData(buffer);
    loudest = Math.max(loudest, Math.sqrt(buffer.reduce((sum, v) => sum + v * v, 0) / buffer.length));
  }
  await context.close();
  return loudest;
};

/** Publish the app's own microphone track, stop it, and publish the same track again. */
window.runAppMic = async (baseUrl, key, roomId) => {
  const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect();
  window.__appConn = conn;
  const [track] = (await getUserMedia({ audio: true })).getAudioTracks();
  window.__appTrack = track;
  const first = await conn.audio.publish(track);
  await first.stop();
  const afterStop = track.readyState;
  window.__appAudio = await conn.audio.publish(track);
  return afterStop;
};

/** Publish the app's track again the moment "capabilities" says it may. */
window.republishOnGrant = () =>
  new Promise((resolve) => {
    const off = window.__appConn.on("capabilities", async (can) => {
      if (!can.includes("audio.publish")) return;
      off();
      try {
        window.__appAudio = await window.__appConn.audio.publish(window.__appTrack);
        resolve("published");
      } catch (error) {
        resolve(`failed: ${error?.message ?? error}`);
      }
    });
  });

window.runMic = async (baseUrl, key, roomId) => {
  const conn = await new DroidHub({ key, baseUrl }).room(roomId).connect();
  const local = await conn.audio.publish("microphone");
  window.__mic = local;
  log("MIC", conn.identity, local.muted);
};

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
