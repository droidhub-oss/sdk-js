// Shared by the tests. They run against a real DroidHub, set by DROIDHUB_URL,
// with DROIDHUB_API_KEY: a key from a test organisation, because the tests
// create and delete rooms, stream keys, an API key and a webhook.
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

export const baseUrl = process.env.DROIDHUB_URL;
export const apiKey = process.env.DROIDHUB_API_KEY;
if (!baseUrl || !apiKey) {
  console.error("Set DROIDHUB_URL and DROIDHUB_API_KEY to run the tests.");
  process.exit(2);
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Resolves to the error a promise rejects with, or null if it resolves. */
export const rejects = (promise) => promise.then(() => null, (error) => error);

let passed = 0;
let failed = 0;

export function check(name, ok, detail = "") {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
}

/** Prints the totals and returns how many checks failed. */
export function summary() {
  console.log(`\n${passed} passed, ${failed} failed`);
  return failed;
}

export async function waitFor(what, fn, timeoutMs = 8000, everyMs = 100) {
  const until = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await sleep(everyMs);
  }
}

/**
 * Starts test/host.mjs, a remote desktop host written only against the SDK,
 * in its own process. Everything it prints collects in `host.out`.
 */
export async function startHost(streamKey, roomId) {
  const host = spawn(process.execPath, [fileURLToPath(new URL("./host.mjs", import.meta.url)), baseUrl, streamKey, roomId], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  host.out = "";
  host.stdout.on("data", (chunk) => (host.out += chunk));
  host.stderr.on("data", (chunk) => (host.out += chunk));
  await waitFor("the host to connect", async () => host.out.includes("HOST READY") || host.exitCode !== null, 20000);
  return host;
}
