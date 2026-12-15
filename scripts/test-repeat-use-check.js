// scripts/test-repeat-use-check.js
// The daily paid check of the repeat-use tools (scripts/repeat-use-check.js)
// and its workflow, offline: no wallet, no network. Pins
//   - the degraded-answer rule (null, missing, empty, a changed type) against
//     each published example, with controls that pass;
//   - the plan: one buy per repeat-use tool, each signed under its own list
//     price (the metered chat tier under a fixed small cap), the whole run
//     under the default run cap;
//   - the verdicts (402, an error status, no settlement receipt);
//   - the workflow: daily schedule, no push trigger, the burner key only on
//     the buy step, a page job that installs nothing, the fixed issue title.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { degradedPaths, checkPlan, planTotalUsd, verdictOf, retryWaitSeconds, RETRY_WAIT_MIN_S, RETRY_WAIT_MAX_S, installRunCap, exitCodeFor, RUN_MAX_USD_DEFAULT, CHAT_BUY_MAX_USD, BODY_OVERRIDES } from "./repeat-use-check.js";
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { load } from "js-yaml";
import { REPEAT_USE_SLUGS } from "../src/repeat-use-tools.js";
import { repeatUseDefs } from "./lib/repeat-use-defs.js";
import { TITLE_RE } from "./lib/monitor-issue-text.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---------------------------------------------------------------- the rule
const ex = { source: "x", rows: [{ a: 1, b: "s" }], current: { hourly: 0.1, note: null }, coins: { bitcoin: { price: 1 } } };
ok(degradedPaths(ex, { source: "x", rows: [{ a: 2, b: "t" }], current: { hourly: 0, note: null }, coins: { bitcoin: { price: 2 } }, extra: 1 }).length === 0, "control: a whole answer (zero is data, extra fields are fine) passes");
ok(degradedPaths(ex, { ...ex, rows: [] }).join() === "rows: empty", "an array the example fills, empty");
ok(degradedPaths(ex, { ...ex, current: { hourly: null } }).join() === "current.hourly: null", "a figure the example shows, null");
ok(degradedPaths(ex, { ...ex, current: {} }).join() === "current.hourly: missing", "a field the example shows, missing");
ok(degradedPaths(ex, { ...ex, rows: [{ a: "1", b: "s" }] }).join() === "rows[].a: string where the example has number", "a changed type");
ok(degradedPaths(ex, { ...ex, current: { hourly: 1, note: "now set" } }).length === 0, "a field the example leaves null says nothing");
ok(degradedPaths(ex, { ...ex, coins: { ethereum: { price: 3 } } }).length === 0, "a map keyed by the request's id is read by its entry");
ok(degradedPaths({ d: 1 }, { d: null }, { mayBeNull: ["d"] }).length === 0, "a documented optional field may be null");

// ---------------------------------------------------------------- the plan
const defs = await repeatUseDefs(REPEAT_USE_SLUGS);
const plan = checkPlan(defs);
ok(plan.length === REPEAT_USE_SLUGS.length && plan.every((b) => !b.missing), `one buy per repeat-use tool (${plan.length})`);
const price = (slug) => Number(String(defs.find((t) => t.slug === slug).price).replace(/[^0-9.]/g, ""));
for (const b of plan) {
  const want = b.slug === "v1-chat-metered" ? CHAT_BUY_MAX_USD : price(b.slug);
  ok(b.capUsd === want && b.capUsd > 0 && b.example && typeof b.example === "object", `${b.slug}: signed under ${b.slug === "v1-chat-metered" ? "the chat cap" : "its list price"}, read against its example`);
  ok(/^(GET|POST)$/.test(b.method) && b.path.startsWith("/"), `${b.slug}: ${b.method} ${b.path}`);
}
ok(planTotalUsd(plan) <= RUN_MAX_USD_DEFAULT, `the whole run fits the default run cap (${RUN_MAX_USD_DEFAULT} USD)`);
ok(CHAT_BUY_MAX_USD <= 0.02 && RUN_MAX_USD_DEFAULT <= 0.25, "the caps stay small");
ok(Object.keys(BODY_OVERRIDES).every((s) => REPEAT_USE_SLUGS.includes(s)), "body overrides name repeat-use tools only");
try {
  const { meteredQuoteUsd } = await import("../src/tools/llm-gateway-kit.js");
  const q = meteredQuoteUsd(BODY_OVERRIDES["v1-chat-metered"]).usd;
  ok(Number.isFinite(q) && q <= CHAT_BUY_MAX_USD, "the metered tier's quote for the check's body fits the chat cap");
} catch { console.log("note - the metered quote needs the private cost table; its cap is enforced at signing"); }

// ---------------------------------------------------------------- the run's cap at signing
// Each buy is signed under its own cap, and a signature that would take the
// run's signed total past the run cap is refused before it is made.
{
  const hooks = { before: [], after: [] };
  const client = { registerPolicy() {}, onBeforePaymentCreation: (f) => hooks.before.push(f), onAfterPaymentCreation: (f) => hooks.after.push(f) };
  let buyCap = 0.05;
  const run = installRunCap(client, { runMaxUsd: 0.1, buyCapUsd: () => buyCap });
  const accept = (usd) => ({ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", payTo: "0x000000000000000000000000000000000000dEaD", amount: String(Math.round(usd * 1e6)), maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } });
  // One signing: every before hook, then (when none aborts) every after hook.
  const sign = async (usd) => {
    const ctx = { paymentRequired: { x402Version: 2 }, selectedRequirements: accept(usd), paymentPayload: { x402Version: 2, payload: { authorization: { value: String(Math.round(usd * 1e6)) } } } };
    for (const f of hooks.before) { const r = await f(ctx); if (r?.abort) return r.reason; }
    for (const f of hooks.after) await f(ctx);
    return "signed";
  };
  ok((await sign(0.04)) === "signed" && (await sign(0.04)) === "signed" && run.spentAtomic() === 80_000n, "control: two buys under their caps and the run's are signed and counted");
  const third = await sign(0.04);
  ok(third === "the run's cap would be passed" && run.spentAtomic() === 80_000n, `a buy that would take the run past its cap is refused before signing (${third})`);
  ok((await sign(0.02)) === "signed" && run.spentAtomic() === 100_000n, "control: a buy that lands the run exactly on its cap is signed");
  ok((await sign(0.000001)) === "the run's cap would be passed", "past the cap, no further buy is signed, however small");
  buyCap = 0.01;
  const over = await sign(0.02);
  ok(over !== "signed" && /over the cap/.test(over), `a buy over its own cap is refused whatever the run has left (${over})`);
}

// ---------------------------------------------------------------- verdicts
const e1 = { a: [1] };
ok(verdictOf({ status: 200, settled: true, body: { a: [2] }, example: e1, slug: "x" }).ok, "control: a settled whole answer is ok");
ok(!verdictOf({ status: 402, settled: false, body: {}, example: e1, slug: "x" }).ok, "a 402 is a failure");
ok(!verdictOf({ status: 503, settled: false, body: {}, example: e1, slug: "x" }).ok, "an error status is a failure");
ok(!verdictOf({ status: 200, settled: false, body: { a: [2] }, example: e1, slug: "x" }).ok, "a 200 without a settlement receipt is a failure");
ok(/degraded/.test(verdictOf({ status: 200, settled: true, body: { a: [] }, example: e1, slug: "x" }).why || ""), "a degraded answer is a failure");
// A 503 with Retry-After (onchain-sql-v2's unread column types, never
// charged) reads as a refused call it retried, not as a degraded answer.
const refusedV = verdictOf({ status: 503, settled: false, body: { error: "x", reason: "column_types_unread" }, example: e1, slug: "x", retryAfter: "5", retried: true });
ok(!refusedV.ok && refusedV.refused === true && /^refused 503 with Retry-After again after a retry \(column_types_unread\)$/.test(refusedV.why) && !/degraded/.test(refusedV.why), `a 503 with Retry-After reads refused, retried (${refusedV.why})`);
const plain503 = verdictOf({ status: 503, settled: false, body: {}, example: e1, slug: "x" });
ok(!plain503.ok && plain503.why === "status 503" && !plain503.refused, "control: a 503 with no Retry-After reads as its status");
ok(retryWaitSeconds("5") === RETRY_WAIT_MIN_S && retryWaitSeconds("20") === 20 && retryWaitSeconds("3600") === RETRY_WAIT_MAX_S && retryWaitSeconds(null) === RETRY_WAIT_MIN_S && retryWaitSeconds("soon") === RETRY_WAIT_MIN_S, "the retry waits the answer's Retry-After, held between its bounds");
const src = readFileSync(new URL("./repeat-use-check.js", import.meta.url), "utf8");
ok(/retryAfter = r\.headers\.get\("retry-after"\)/.test(src) && /setTimeout\(res, retryWaitSeconds\(retryAfter\) \* 1000\)/.test(src) && /verdictOf\(\{ status, settled, body, example: b\.example, slug: b\.slug, retryAfter, retried \}\)/.test(src), "the buy loop reads Retry-After, waits it before the retry and hands it to the verdict");

// ---------------------------------------------------------------- the workflow
const wf = readFileSync(new URL("../.github/workflows/repeat-use-check.yml", import.meta.url), "utf8");
ok(/schedule:\s*\n\s*- cron: "[^"]+"/.test(wf) && !/\n\s*push:/.test(wf) && /workflow_dispatch:/.test(wf), "scheduled and dispatched, never on a push");
const jobs = wf.split(/\n  (?=[a-z-]+:\n)/);
const checkJob = jobs.find((j) => j.startsWith("check:")) || "";
const pageJob = jobs.find((j) => j.startsWith("page:")) || "";
const steps = checkJob.split(/\n      - /);
const keyed = steps.filter((s) => /secrets\.BURNER_KEY/.test(s));
ok(keyed.length === 1 && /node scripts\/repeat-use-check\.js/.test(keyed[0]) && !/npm (ci|install)/.test(keyed[0]), "the burner key is on the buy step only, never the install");
ok(/vars\.REPEAT_USE_CHECK_MAX_USD/.test(keyed[0] || ""), "the run cap reads the repo variable");
ok(!/npm (ci|install)/.test(pageJob) && /issues: write/.test(pageJob) && !/issues: write/.test(checkJob), "the page job installs nothing and is the only one that writes issues");
const title = (wf.match(/TITLE="([^"]+)"/) || [])[1] || "";
ok(TITLE_RE.test(title) && /node scripts\/check-issue\.js --title "\$TITLE"/.test(pageJob), `the fixed issue title, filed through check-issue.js (${title})`);
ok(/timeout-minutes: \d+/.test(checkJob) && /timeout-minutes: \d+/.test(pageJob), "every job is time-bound");

// A FAIL line ends the job failed (issue: run 48975100764 logged two FAIL
// lines and its check job read success). The script's exit code follows its
// verdicts, and the buy step exits with it after recording it for the page job.
ok(exitCodeFor([{ ok: true }, { ok: false, why: "degraded" }]) === 1, "one FAIL among passes exits 1");
ok(exitCodeFor([]) === 1, "a run that checked nothing exits 1");
ok(exitCodeFor([{ ok: true }, { ok: true }]) === 0, "control: every tool whole exits 0");
{
  const doc = load(wf);
  const buy = (doc.jobs?.check?.steps || []).find((st) => /repeat-use-check\.js/.test(String(st.run || ""))) || {};
  const runStep = (scriptExit) => {
    const dir = mkdtempSync(join(tmpdir(), "repeat-use-step-"));
    try {
      writeFileSync(join(dir, "node"), `#!/bin/sh\necho "FAIL stub"\nexit ${scriptExit}\n`);
      chmodSync(join(dir, "node"), 0o755);
      const out = join(dir, "out");
      writeFileSync(out, "");
      const r = spawnSync("bash", ["-e", "-c", String(buy.run || "exit 99")], { env: { PATH: `${dir}:/usr/bin:/bin`, BURNER_KEY: "x", GITHUB_OUTPUT: out }, encoding: "utf8" });
      return { code: r.status, output: readFileSync(out, "utf8") };
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  const failed = runStep(1);
  ok(failed.code === 1 && /^exit=1$/m.test(failed.output), `the buy step run with a script that exits 1 ends 1 and records exit=1 (got ${failed.code}, ${failed.output.trim()})`);
  const passed = runStep(0);
  ok(passed.code === 0 && /^exit=0$/m.test(passed.output), `control: a script that exits 0 ends the step 0 and records exit=0 (got ${passed.code})`);
  const page = doc.jobs?.page || {};
  ok(page.if === "always()" && (page.needs === "check" || (Array.isArray(page.needs) && page.needs.includes("check"))) && doc.jobs?.check?.outputs?.exit, "the page job still runs when the check job fails, and reads its recorded exit");
}

// The v1 SQL routes, read against the answer production serves: the query
// service's 64-bit count as JSON text (#2162). Their examples show that form.
{
  const { CDP_TOOLS } = await import("../src/tools/cdp-kit.js");
  const live = { rows: [{ txs: "48213377" }], rowCount: 1, maxRows: 1000, returned: 1, matched: 1, complete: true, truncated: false };
  for (const slug of ["onchain-sql", "onchain-sql-lean"]) {
    const example = CDP_TOOLS.find((t) => t.slug === slug).discovery.output.example;
    const v = verdictOf({ status: 200, settled: true, body: { ...live, maxRows: example.maxRows }, example, slug });
    ok(v.ok, `${slug}: the live text form of a count passes the daily check${v.ok ? "" : ` (${v.why})`}`);
    ok(!verdictOf({ status: 200, settled: true, body: { ...live, rows: [{ txs: 48213377 }] }, example, slug }).ok, `${slug}: a count that changed to a number in place reads degraded`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
