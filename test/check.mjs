// The checks every test file prints, and helpers that need no server.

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
