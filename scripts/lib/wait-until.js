// Waits for an outcome under a deadline of wall time.
//
//   import { waitUntil } from "./lib/wait-until.js";
//   const landed = await waitUntil(() => rows.length >= 2);
//   ok(landed, "both rows land inside the 60 s deadline");
//
// A loop that counts pauses (`for (let i = 0; i < 400 && !done; i++) await
// sleep(5)`) gives up after the count, and a loaded runner stretches every
// pause and every turn between them, so it stops early and reads as the
// outcome never happening. This waits on the clock instead and returns as
// soon as `cond` holds, so a passing run takes no longer than before.
//
// `cond` may be async; it is checked first, then after each pause, and once
// more after the deadline passes. Returns true when it held, false when the
// deadline passed first. A wait that confirms nothing MORE happens (a quiet
// period after an outcome) is a fixed pause, not this.
//
// WAIT_UNTIL_TRACE=1 prints the caller of each wait that reached its deadline.

const pause = (ms) => new Promise((r) => setTimeout(r, ms));

export async function waitUntil(cond, { deadlineMs = 60_000, stepMs = 5 } = {}) {
  const until = Date.now() + deadlineMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() >= until) break;
    await pause(stepMs);
  }
  if (process.env.WAIT_UNTIL_TRACE === "1") {
    const site = new Error().stack.split("\n").slice(2, 3).join("").trim();
    process.stderr.write(`[wait-until] deadline ${deadlineMs} ms reached ${site}\n`);
  }
  return false;
}
