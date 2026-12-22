#!/usr/bin/env node
// scripts/algorand-rail-canary.js, run whole against a stand-in for our server
// and the chain nodes (scripts/lib/algorand-canary-stub.mjs): what it buys, and
// what its exit code says. A run that tested nothing, or not every tool, never
// exits 0: the workflow reads 0 as a pass and closes the open issue.
// Offline: the wallet is made here and holds nothing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import algosdk from "algosdk";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const at = (p) => fileURLToPath(new URL(p, import.meta.url));
const mnemonic = algosdk.secretKeyToMnemonic(algosdk.generateAccount().sk);
const dir = mkdtempSync(join(tmpdir(), "algorand-canary-run-"));
// The Algorand client keeps the suggested params it read for 3 seconds: a
// scenario where a node changes its mind waits that out between tools.
function run(scenario, delayMs = 1, slugs = "t1,t2,t3,keyed") {
  const out = join(dir, `${scenario}.json`);
  const r = spawnSync(process.execPath, ["--import", pathToFileURL(at("./lib/algorand-canary-stub.mjs")).href, at("./algorand-rail-canary.js"), "--out", out], {
    encoding: "utf8", timeout: 120_000,
    env: { ...process.env, CANARY_STUB: scenario, ALGORAND_BURNER_MNEMONIC: mnemonic, ALGORAND_ALGOD_URL: "", ALGORAND_ALGOD_BACKUP_URL: "https://backup.example/algorand/stub-node-key-000", TARGET_URL: "https://agent402.tools", CANARY_SLUGS: slugs, CANARY_DELAY_MS: String(delayMs), CANARY_THROTTLE_BACKOFF_MS: "1", CANARY_CHARGE_RECHECK_MS: "1", CANARY_DRY: "0", POW_SECRET: "" },
  });
  const text = `${r.stdout || ""}${r.stderr || ""}`;
  let stub = {}, report = {};
  try { stub = JSON.parse(/#stub (\{.*\})/.exec(text)?.[1] || "{}"); } catch { /* reads as empty */ }
  try { report = JSON.parse(readFileSync(out, "utf8")); } catch { /* reads as empty */ }
  return { code: r.status, text, stub, report, raw: JSON.stringify(report) };
}
try {
  const good = run("ok");
  ok(good.code === 0 && good.stub.paid?.join() === "t1,t2,t3" && good.report.ok?.length === 3, `control: every tool is bought once and the run passes (exit ${good.code}; ${good.stub.paid})${good.code === 0 ? "" : `\n${good.text.slice(-1500)}`}`);
  ok(good.report.skipped?.some((s) => s.slug === "keyed") && !good.report.toolFail?.length, "a credits-only tool is skipped, not a tool failure");
  const sw = run("switch", 3_300);
  ok(sw.code === 0 && sw.stub.paid?.join() === "t1,t2,t3" && sw.stub.via?.join() === "0,1", `a node that starts refusing hands the sweep to the next, each tool bought once (exit ${sw.code}; ${sw.stub.paid}; nodes ${sw.stub.via})`);
  ok(!sw.text.includes("stub-node-key") && !sw.raw.includes("stub-node-key"), "and the second node's path, which can hold a key, is in neither the log nor the report");
  const none = run("refused");
  ok(none.code === 1 && none.stub.paid?.length === 0 && none.report.nodeRefused?.length === 3 && !none.report.toolFail?.length && !/PASS:/.test(none.text), `every node refusing fails the run and blames no tool (exit ${none.code}; ${none.report.nodeRefused?.length} not tested)`);
  ok(!none.text.includes("stub-node-key") && !none.raw.includes("stub-node-key"), "a refusal that repeats the path it was asked under puts none of it in the log or the report");
  ok(none.report.failedClasses?.join() === "node-refused", `and the alert names it (${none.report.failedClasses})`);
  const late = run("late", 3_300);
  ok(late.code === 1 && late.stub.paid?.join() === "t1" && late.report.nodeRefused?.length === 2, `a sweep refused partway is not a pass (exit ${late.code}; bought ${late.stub.paid})`);
  const off = run("offline");
  ok(off.code === 1 && off.stub.paid?.length === 0 && off.report.buyerNetwork?.length === 3 && !/PASS:/.test(off.text), `a runner that reaches no node bought nothing, which is not a pass (exit ${off.code})`);
  const only = run("ok", 1, "keyed");
  ok(only.code === 1 && only.stub.paid?.length === 0 && !/PASS:/.test(only.text), `a run asked only for a tool this rail cannot buy tested nothing, which is not a pass (exit ${only.code})`);
} finally { rmSync(dir, { recursive: true, force: true }); }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
