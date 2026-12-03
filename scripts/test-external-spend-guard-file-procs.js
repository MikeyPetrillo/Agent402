// The chain-wallet daily ceiling across processes that share one ledger file
// (src/external-spend-guard.js without STATE_DATABASE_URL). Offline.
//
// Without a state database the file is the one record the processes on a
// data directory share. Two real child processes book spends against the same
// chain in turns; their COMBINED spend must stay under one ceiling, and the
// file must hold both processes' rows (a write merges, never replaces). The
// control: one process alone on a fresh file spends up to the ceiling and no
// further, so the refusals above are the shared ledger at work, not a guard
// that refuses everything. The database path is covered by
// scripts/test-external-spend-guard-pg.js.
//
//   node scripts/test-external-spend-guard-file-procs.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { privateReadText } from "../src/private-file.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const CEILING = 1;
const SPEND = 0.3; // three fit under the ceiling, a fourth does not
const offline = JSON.stringify(new URL("./lib/offline-stores.js", import.meta.url).href);
const guard = JSON.stringify(new URL("../src/external-spend-guard.js", import.meta.url).href);

// A child that books one spend per "spend" line on stdin and answers one JSON line each.
const CHILD = `await import(${offline});
const g = await import(${guard});
const { createInterface } = await import("node:readline");
let n = 0;
console.log(JSON.stringify({ ready: true }));
for await (const line of createInterface({ input: process.stdin })) {
  if (line.trim() !== "spend") continue;
  n++;
  const payer = "0x" + String(process.pid).padStart(8, "0") + String(n).padStart(32, "0");
  const d = await g.reserveSpend(payer, ${SPEND}, { chain: "base" });
  console.log(JSON.stringify({ ok: d.ok === true, code: d.code || null }));
}`;

function startChild(env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], { env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "inherit"] });
  const queue = [];
  const waiters = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    let j; try { j = JSON.parse(line); } catch { return; } // a module's own log line
    if (waiters.length) waiters.shift()(j); else queue.push(j);
  });
  const next = () => new Promise((res, rej) => {
    if (queue.length) return res(queue.shift());
    const t = setTimeout(() => rej(new Error("child did not answer")), 20_000);
    waiters.push((j) => { clearTimeout(t); res(j); });
  });
  return {
    ready: next,
    spend: async () => { child.stdin.write("spend\n"); return next(); },
    stop: () => new Promise((res) => { child.once("exit", res); child.stdin.end(); }),
  };
}

const dir = mkdtempSync(join(tmpdir(), "esg-file-procs-"));
const envFor = (file) => ({ WALLET_DAILY_LEDGER_FILE: file, SOR_WALLET_DAILY_MAX_USD: String(CEILING), EXTERNAL_MAX_UNSETTLED_GLOBAL_USD: "off" });
try {
  // CONTROL: one process alone spends up to the ceiling, then is refused.
  {
    const solo = startChild(envFor(join(dir, "solo.json")));
    await solo.ready();
    const out = [];
    for (let i = 0; i < 4; i++) out.push(await solo.spend());
    await solo.stop();
    ok(out.filter((r) => r.ok).length === 3 && out[3].code === "wallet_daily_ceiling",
      `control: one process spends three of ${SPEND} under a ${CEILING} ceiling and the fourth is refused (${JSON.stringify(out)})`);
  }

  // Two processes, both booted before either spends, on one file, in turns.
  {
    const file = join(dir, "shared.json");
    const a = startChild(envFor(file));
    const b = startChild(envFor(file));
    await a.ready(); await b.ready();
    const out = [];
    for (let i = 0; i < 4; i++) { out.push(await a.spend()); out.push(await b.spend()); }
    await a.stop(); await b.stop();
    const spent = out.filter((r) => r.ok).length * SPEND;
    ok(spent <= CEILING + 1e-9, `two processes on one ledger file spend ${spent.toFixed(2)} together, within one ${CEILING} ceiling (${out.map((r) => (r.ok ? "ok" : r.code)).join(" ")})`);
    ok(out.filter((r) => r.ok).length === 3, "the ceiling is used in full across the two (three spends)");
    ok(out.filter((r) => !r.ok).every((r) => r.code === "wallet_daily_ceiling"), "every refusal is the chain ceiling");
    const body = JSON.parse(privateReadText(file) || "{}");
    const rows = body?.chains?.base || [];
    const owners = new Set(rows.map((r) => r.o).filter(Boolean));
    ok(rows.length === 3 && owners.size === 2, `the file holds both processes' rows, each tagged with its booker (${rows.length} rows, ${owners.size} owners)`);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
