// The README's browser snippets, compiled with the DOM types an app has.
// Run by `npm run test:types`; never executed.
import { DroidHub } from "@droidhub/sdk";

declare const viewerStreamKey: string;
declare const streamKey: string;
declare const roomId: string;
declare const screenElement: HTMLElement;
declare const playButton: HTMLButtonElement;
declare const muteButton: HTMLButtonElement;
declare function setControlsEnabled(enabled: boolean): void;
declare function showBanner(text: string | null): void;

const conn = await new DroidHub({ key: viewerStreamKey }).room(roomId).connect();
conn.video.on("stream", (video) => video.attach(document.querySelector("video")!));
screenElement.addEventListener("pointermove", (e) => {
  conn.data.send("pointer", JSON.stringify({ x: e.offsetX, y: e.offsetY, buttons: e.buttons }), { reliable: false });
});

// Sound in a browser: attach() with no element makes an <audio> the page can take.
const talk = await new DroidHub({ key: streamKey }).room(roomId).connect();
const mic = await talk.audio.publish("microphone", { echoCancellation: true, noiseSuppression: false });
talk.audio.on("stream", (sound) => document.body.append(sound.attach()));
talk.audio.on("stream", (sound) => {
  const mine: HTMLAudioElement = sound.attach(new Audio());
});
if (talk.audio.blocked) playButton.onclick = () => talk.audio.unblock();
muteButton.onclick = () => (mic.muted ? mic.unmute() : mic.mute());

// Settings on a capture
await talk.video.publish("screen", { framerate: 15, priority: "resolution" });
await talk.video.publish("camera", { resolution: "1080p", codec: "vp9", simulcast: true });
const [track] = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks();
await talk.video.publish(track, { maxBitrateKbps: 2500 });

conn.on("capabilities", (can) => setControlsEnabled(can.includes("data.publish")));
conn.on("paused", (paused) => showBanner(paused ? `Paused: ${paused.reason}` : null));

// An internal tool may opt in to an API key in the page.
new DroidHub({ key: "dh_api_…", dangerouslyAllowBrowser: true });
