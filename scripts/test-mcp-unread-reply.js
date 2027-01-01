#!/usr/bin/env node
// agent402-mcp, when the host cancels a paid call, closes its end or goes away
// while the call runs: its reply reaches nobody, so the payment stays kept and
// the same call, in the same server or another, brings the answer it bought. One
// charge, counted once. The next same call after that is a new purchase. Local
// seller (./lib/cutting-seller.js), fake wallet, nothing leaves this computer.
import { waitUntil } from "./lib/wait-until.js";
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generatePrivateKey } from "viem/accounts";
import { cuttingSeller } from "./lib/cutting-seller.js";
import { mcpChild } from "./lib/mcp-child.js";

let pass = 0, fail = 0, q = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const s = await cuttingSeller();
const KEY = `a402_${"K".repeat(32)}`;
const dir = mkdtempSync(join(tmpdir(), "unread-reply-"));
const start = (env) => mcpChild({ url: s.url, dir, env });
const openFile = join(dir, "cfg", "unread.json");
const spentMicro = () => { try { return Object.values(JSON.parse(readFileSync(join(dir, "cfg", "spend.json"), "utf8")).days || {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0); } catch { return -1; } };
const rows = () => (existsSync(openFile) ? JSON.parse(readFileSync(openFile, "utf8")).unread.length : 0);
try {
  for (const [pays, env] of [["wallet", { AGENT_KEY: generatePrivateKey() }], ["credits", { AGENT402_CREDITS_KEY: KEY }]]) {
    let m = await start(env);
    // The host cancels the call, closes its end or goes away while the paid call
    // runs: the reply reaches nobody, so the next same call brings the answer.
    for (const how of ["canceled", "canceled, repeated at once", "canceled, then a new server beside it", "canceled, then restarted", "stdin closed", "both pipes closed", "both pipes closed, a new server at once", "stopped by a signal"]) {
      s.reset(); q++; s.faults.push(/at once|beside/.test(how) ? "running" : "slow");
      const s0 = spentMicro(), one = m;
      let got = null;
      one.call(q).then((r) => { got = r; });
      await wait(600);
      if (/canceled/.test(how)) one.send({ method: "notifications/cancelled", params: { requestId: one.last(), reason: "timeout" } });
      else if (/signal/.test(how)) one.c.kill("SIGTERM");
      else { one.c.stdin.end(); if (/both/.test(how)) one.c.stdout.destroy(); }
      await wait(/at once|beside/.test(how) ? 100 : 1700);
      if (how === "canceled, then restarted") await one.stop();
      if (how !== "canceled" && how !== "canceled, repeated at once") m = await start(env);
      let two = await m.call(q);
      const asked = two.err ? two.text : "";
      if (two.err) await waitUntil(async () => { two = await m.call(q); return !two.err; }, { deadlineMs: 15_000, stepMs: 400 });
      // The kept answer is dropped once its reply is read; on a busy machine that write trails the reply by more than a fixed wait.
      await waitUntil(async () => rows() === 0, { deadlineMs: 5_000, stepMs: 60 }).catch(() => {});
      const left = rows(), three = await m.call(q);
      // The kept answer is dropped once its reply is read; on a slow machine that write can trail the reply.
      await waitUntil(async () => rows() === 0, { deadlineMs: 5_000, stepMs: 60 }).catch(() => {});
      ok(!got && two.run === 1 && left === 0 && three.run === 2 && s.charges.length === 2 && rows() === 0 && (!asked || /safe until/.test(asked)) && (/signal/.test(how) || spentMicro() - s0 >= 20000),
        `mcp, ${pays}, ${how} while a paid call runs: ${asked ? `"${asked.slice(-200)}", then ` : ""}the same call brings its answer (${two.run ?? two.text.slice(0, 160)}), and the next is a new purchase (${three.run}, ${s.charges.length} charged, ${left} and ${rows()} kept, ${spentMicro() - s0} micro-dollars)`);
      if (m !== one) await one.stop();
    }
    await m.stop();
  }
} finally { rmSync(dir, { recursive: true, force: true }); }
await s.stop();
console.log(`\n${fail ? "FAILED" : "PASSED"} - ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
