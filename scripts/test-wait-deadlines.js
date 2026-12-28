#!/usr/bin/env node
// No counted-pause wait for an outcome in the scripts tree.
//
// A loop like `for (let i = 0; i < 400 && pending(); i++) await sleep(5)` gives
// up after its count, and a loaded runner stretches every pause, so it stops
// before the outcome lands and the test reads a slow host as a defect. A wait
// for an outcome runs under a deadline of wall time instead:
// `await waitUntil(cond, { deadlineMs, stepMs })` (scripts/lib/wait-until.js),
// which returns as soon as the outcome holds.
//
// The reader is scripts/lib/counted-waits.js: a loop bounded by a step count
// that pauses each turn and can end early (a second term in its condition, a
// break or a return). A fixed run of pauses with no early exit is a quiet
// period or a paced driver and is not read as a wait. Every committed
// scripts/**/*.js and .mjs file is read; a loop that is not a wait for an
// outcome on a local host is named in ALLOW with its reason, and an ALLOW
// line that no longer matches a loop fails, so the list cannot go stale.
// The reader is exercised on samples of each shape first. Offline.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { countedWaits } from "./lib/counted-waits.js";
import { waitUntil } from "./lib/wait-until.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// file | a substring of the loop's first line | why it is not a counted wait for an outcome.
const RETRY = "retries a remote call; each turn is a new attempt and the count bounds attempts, not a wait on this host";
const QUIET = "a quiet period that may end early on an unwanted event; a deadline would hold every passing run for its full length";
const LIVE = "polls a live chain or vendor at seconds-long intervals in a script no test lane runs; the count bounds reads of that service";
const ALLOW = [
  ["scripts/agent-e2e.js", "i < FUND_WAIT_MINUTES * 4", "waits for a human to fund a wallet; the count is the operator's stated minutes at one read per 15 s"],
  ["scripts/aws-listing-check.js", "attempt < 2", RETRY + "; one more read after a 429's Retry-After"],
  ["scripts/avm-canary-classify.js", "i < polls && v === \"pending\"", "a bounded number of chain reads is the classifier's contract (a still-pooled transaction after `polls` reads reads pending); its pause is injected"],
  ["scripts/bazaar-rank-monitor.js", "i < tries", RETRY],
  ["scripts/check-builder-attribution.js", "attempt < 2", RETRY],
  ["scripts/load-run.js", "a < attempts", RETRY + "; the shared Solana blockhash read, with backoff"],
  ["scripts/load-run.js", "i < count && !s.stopReason", "the paced load run: each turn is one new paid call at the operator's set rate, not a wait for an outcome; it stops on its cap, failures or health"],
  ["scripts/marker-base.js", "attempt < 3", RETRY],
  ["scripts/published-addresses.js", "hop < 6", "follows a published address's same-host redirects (at most six hops) and reads a 429 once more after its Retry-After; each turn is a new request to a remote host"],
  ["scripts/refresh-bazaar.js", "attempt < 3; attempt++) {", RETRY],
  ["scripts/refund-run.js", "i < attempts", "reads a refund's on-chain proof a bounded number of times; the attempt count and delay are the caller's contract"],
  ["scripts/registry-listing-pass.js", "attempt <= 2", RETRY],
  ["scripts/registry-proof-check.js", "attempt <= TRIES", RETRY],
  ["scripts/repeat-use-check.js", "attempt < 2; attempt++) {", RETRY + "; one more paid read of production after a 5xx"],
  ["scripts/revenue-scan-solana.js", "attempt < passes", RETRY],
  ["scripts/revenue-scan.js", "attempt < passes", RETRY],
  ["scripts/solana-sor-live.js", "i < 15 && !proof", LIVE],
  ["scripts/spend-budget.js", "i < attempts", RETRY],
  ["scripts/stripe-link-canary.mjs", "i < 6 && after === before", LIVE],
  ["scripts/tempo-subscription-canary.js", "attempt <= 2 && !cancelVerified", RETRY],
  ["scripts/tempo-subscription-canary.js", "attempt <= 3", RETRY],
  ["scripts/tempo-subscription-canary.js", "attempt <= 5", RETRY],
  ["scripts/tempo-volume.js", "i < COUNT", "sends COUNT paid calls one after another; the loop is the volume, not a wait"],
  ["scripts/test-free-tool-bounds.js", "attempt < 5; attempt++) {", "renders a CPU-heavy markdown body up to five times; each turn is a whole judged run (a 200 ends it, a run stopped by its wall deadline is recorded with its worker CPU), not a pause counted toward an outcome"],
  ["scripts/tweet.js", "n < 60", "polls the media API at the interval it names (check_after_secs); the count bounds reads of that API"],
  // Quiet periods: each follows an outcome wait and confirms nothing more happens.
  ["scripts/test-attest-queued-sale-pg.js", "i < 50 && !settled", QUIET + "; the queued sale must not answer while its insert waits"],
  ["scripts/test-bespoke-call-log.js", "rowsOf(srv).length === before", QUIET + "; its unpaid callers assert that no row lands"],
  ["scripts/test-human-checkout-crosscontainer-pg.js", "p = await hc.peek(process.argv[3])", QUIET + "; the second container keeps reading generating while the live owner holds the run"],
  ["scripts/test-human-checkout-failures-pg.js", "const settle = async (id)", QUIET + "; its callers expect generating to persist, after a wait for the pending final"],
  ["scripts/test-ledger-journal-redis-pg.js", "const settleA = async (id)", QUIET + "; its caller expects generating to persist, after a wait for the local disk copy"],
  ["scripts/test-llm-wire-parity.js", "i < 60 && !event", QUIET + "; send() also covers calls that record no event"],
  ["scripts/test-llm-wire-parity.js", "const catalogRead = async ()", QUIET + "; its callers include calls that must not read the catalog again"],
  ["scripts/test-monitor-manage-link.js", "const settle = async (n)", QUIET + "; its remaining callers assert that no mail is sent"],
  // Drivers and retries whose count is the point.
  ["scripts/test-challenge-size.js", "attempt <= 2", RETRY],
  ["scripts/test-free-tool-bounds.js", "attempt < 3", "the best of three timing attempts; the count is the measurement, not a wait"],
  ["scripts/test-mcp-tasks-pg.js", "for (let i = 0; i < 3; i++) {", "up to three measured writes of a 60 MB result, each beside its own baseline, stopping at the first under its bound; the count is the measurement, not a wait"],
  ["scripts/test-ledger-journal-redis-pg.js", "i < 2000", "drives the drain with jittered work each turn; the count is the workload, not a wait"],
  ["scripts/test-leaderboard-log-cache-scan.js", "i < 40", "measures memory settling under a growing pause; the count is the measurement, not an outcome wait"],
  ["scripts/test-mcp-self-consistency.js", "attempt <= 2", RETRY],
  ["scripts/test-referral-gate.js", "a <= retries", "a stub store's update() retry; the retry count is the behavior under test"],
  ["scripts/test-revenue-live-refresh.js", "const untilSeries = async (max = 6)", "drives fake minute timers and returns the tick count it took; the count is the result, not a wall-clock wait"],
  ["scripts/test-stream-cap-cut.js", "!gone && i < 400", "the stub upstream streaming an endless answer: each turn writes one more token until the gateway cuts the stream and hangs up; the count caps the stub stream length, and nothing is asserted on it ending"],
  ["scripts/test-stock-token-history.js", "ticks < maxTicks", "drives fake ticks; the bounded tick count is the behavior under test"],
  ["scripts/test-wallet-e2e.js", "attempt <= 3", RETRY],
  ["scripts/test-wrap-quality.js", "k < 600", "scrolls a page in the browser in spaced steps; a pump, not a wait"],
];

// 1. The reader on samples: each banned shape is found, each allowed one is not.
const BANNED = {
  "a count beside an outcome term": "async function f() { for (let i = 0; i < 400 && pending(); i++) await new Promise((r) => setTimeout(r, 5)); }",
  "a break on the outcome": "async function f() { for (let i = 0; i < 40; i++) { if (done()) break; await sleep(50); } }",
  "a return from a helper": "const until = async (c) => { for (let i = 0; i < 100; i++) { if (await c()) return true; await sleep(100); } return false; };",
  "a while with a stepped counter": "async function f() { let n = 0; while (!done() && n++ < 100) await wait(10); }",
  "a counter stepped in the body": "async function f() { let tries = 0; while (tries < 30) { if (ok()) break; tries++; await new Promise((r) => setTimeout(r, 100)); } }",
  "a do-while": "async function f() { let tries = 0; do { await delay(20); } while (!done() && ++tries < 50); }",
  "a timers/promises pause": "async function f() { for (let i = 0; i < 50 && !x; i++) await timers.setTimeout(10); }",
  "a pause before the check": "async function f() { for (let i = 0; i < 40 && !fresh; i++) { await new Promise((r) => setTimeout(r, 250)); fresh = await read(); } }",
  "a loop after a template": "async function f() { const t = `a ${b} c ${`d ${e}`}`; for (let i = 0; i < 9; i++) { if (t) return; await sleep(1); } }",
};
const ALLOWED = {
  "the helper": "async function f() { await waitUntil(() => pending() === 0, { deadlineMs: 60_000, stepMs: 5 }); }",
  "a deadline loop": "async function f() { for (const until = Date.now() + 60_000; Date.now() < until && pending();) await new Promise((r) => setTimeout(r, 5)); }",
  "a quiet period (no early exit)": "async function f() { for (let i = 0; i < 10; i++) { await sleep(150); cut(); } }",
  "a walk over data": "async function f() { for (let i = 0; i < rows.list.length; i++) { if (rows.list[i]) break; await sleep(5); } }",
  "a count with no pause": "async function f() { for (let i = 0; i < 40 && !limited; i++) limited = (await fetch(u)).status === 429; }",
  "a pause inside a nested function": "for (let i = 0; i < 5 && go; i++) jobs.push(async () => { await sleep(5); });",
  "banned text inside a string": "const s = \"for (let i = 0; i < 9 && x; i++) await sleep(1);\"; // for (let j = 0; j < 9 && y; j++) await sleep(1);",
};
for (const [name, src] of Object.entries(BANNED)) ok(countedWaits(src).length === 1, `the reader finds ${name}`);
for (const [name, src] of Object.entries(ALLOWED)) ok(countedWaits(src).length === 0, `the reader passes ${name}`);

// 2. The helper: returns as soon as the outcome holds, false at the deadline.
{
  let n = 0;
  const t0 = Date.now();
  const held = await waitUntil(async () => ++n >= 3, { stepMs: 5 });
  ok(held === true && n === 3 && Date.now() - t0 < 5_000, `waitUntil returns true as soon as the outcome holds (${n} checks)`);
  const t1 = Date.now();
  const missed = await waitUntil(() => false, { deadlineMs: 60, stepMs: 10 });
  ok(missed === false && Date.now() - t1 >= 60, "waitUntil returns false once its deadline passes");
}

// 3. The tree.
const files = execFileSync("git", ["ls-files", "-z", "--", "scripts"], { cwd: ROOT, encoding: "utf8" })
  .split("\0").filter((f) => /\.(m?js)$/.test(f));
ok(files.length > 1000, `the scan reads the committed scripts tree (${files.length} files)`);
const used = new Array(ALLOW.length).fill(0);
const bad = [];
for (const f of files) {
  let src;
  try { src = readFileSync(`${ROOT}/${f}`, "utf8"); } catch { continue; }
  for (const hit of countedWaits(src)) {
    const i = ALLOW.findIndex(([file, match]) => file === f && hit.text.includes(match));
    if (i >= 0) used[i]++;
    else bad.push(`${f}:${hit.line}: ${hit.text}`);
  }
}
for (const b of bad) console.error(`  counted wait: ${b}`);
ok(bad.length === 0, `no counted-pause wait for an outcome outside ALLOW (${bad.length} found; use waitUntil from scripts/lib/wait-until.js)`);
const stale = ALLOW.filter((_, i) => used[i] === 0).map(([f, m]) => `${f} | ${m}`);
for (const s of stale) console.error(`  stale ALLOW line: ${s}`);
ok(stale.length === 0, `every ALLOW line still names a loop (${stale.length} stale)`);
ok(ALLOW.every(([, , why]) => typeof why === "string" && why.length > 20), "every ALLOW line carries its reason");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
