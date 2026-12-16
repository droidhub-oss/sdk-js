// A device: joins the room with its stream key, publishes a generated test
// pattern, and moves or recolours a square in it when commands arrive.
import { DroidHub } from "@droidhub/sdk-node";

const WIDTH = 640;
const HEIGHT = 360;
const FPS = 30;
const SIZE = 60;
const STEP = 20;

const dh = new DroidHub({ key: process.env.DEVICE_KEY, baseUrl: process.env.DROIDHUB_URL });
// A stream key belongs to one room: ask which.
const me = await dh.whoami();
if (me.kind !== "stream") throw new Error("DEVICE_KEY must be a stream key (dh_sk_…).");
const conn = await dh.room(me.roomId).connect();
console.log(`Joined room ${conn.roomId} as ${conn.identity}`);

const colors = [
  [255, 255, 255],
  [255, 64, 64],
  [64, 255, 96],
  [64, 160, 255],
];
const moves = { ArrowUp: [0, -STEP], ArrowDown: [0, STEP], ArrowLeft: [-STEP, 0], ArrowRight: [STEP, 0] };
const center = () => ({ x: (WIDTH - SIZE) / 2, y: (HEIGHT - SIZE) / 2 });
let square = center();
let color = 0;

/** A message's JSON, or null when it isn't JSON: a bad message mustn't stop the device. */
function body(message) {
  try {
    return message.json() ?? null;
  } catch {
    return null;
  }
}

conn.data.on("key", (message) => {
  const { key } = body(message) ?? {};
  if (!Object.hasOwn(moves, key)) return;
  const [dx, dy] = moves[key];
  square = {
    x: Math.min(Math.max(square.x + dx, 0), WIDTH - SIZE),
    y: Math.min(Math.max(square.y + dy, 0), HEIGHT - SIZE),
  };
  console.log(`key ${key} from ${message.from ?? "unknown"}: square at ${square.x},${square.y}`);
});

conn.data.on("command", (message) => {
  const command = message.text();
  if (command === "reset") square = center();
  else if (command === "color") color = (color + 1) % colors.length;
  else return;
  console.log(`command ${command} from ${message.from ?? "unknown"}`);
});

// Raw RGBA frames: the test pattern with the square drawn on top.
const video = await conn.video.publish({ width: WIDTH, height: HEIGHT });
const pattern = testPattern();
setInterval(() => {
  const data = pattern.slice();
  fill(data, square.x, square.y, colors[color]);
  video.pushFrame({ width: WIDTH, height: HEIGHT, format: "rgba", data });
}, 1000 / FPS);

conn.on("disconnected", () => {
  console.log("Disconnected");
  process.exit(0);
});
process.on("SIGINT", () => conn.disconnect());

/** Eight dim vertical bars. */
function testPattern() {
  const bars = [
    [96, 96, 96], [96, 96, 0], [0, 96, 96], [0, 96, 0],
    [96, 0, 96], [96, 0, 0], [0, 0, 96], [16, 16, 16],
  ];
  const data = new Uint8Array(WIDTH * HEIGHT * 4);
  for (let i = 0; i < WIDTH * HEIGHT; i++) {
    data.set([...bars[Math.floor(((i % WIDTH) * bars.length) / WIDTH)], 255], i * 4);
  }
  return data;
}

function fill(data, left, top, [r, g, b]) {
  for (let row = top; row < top + SIZE; row++) {
    for (let col = left; col < left + SIZE; col++) data.set([r, g, b, 255], (row * WIDTH + col) * 4);
  }
}
