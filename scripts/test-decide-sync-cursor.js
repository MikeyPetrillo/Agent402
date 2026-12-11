#!/usr/bin/env node
// The decide service's sync cursor (services/decide/server.js runSync): a
// source that refuses before it streams anything (503 while its index loads,
// 429 while it is busy) leaves the cursor of the last complete sync in place,
// so the next export is the changes since, not the whole index; any other
// failure clears it (the whole index next time).
//
//   node scripts/test-decide-sync-cursor.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

let status = 503;
const seen = [];
const src = createServer((req, res) => { seen.push(req.url); res.writeHead(status, { "retry-after": "120" }); res.end("busy"); });
await new Promise((r) => src.listen(0, "127.0.0.1", r));
process.env.DECIDE_SOURCE_URL = `http://127.0.0.1:${src.address().port}`;
process.env.DECIDE_INTERNAL_TOKEN = "t".repeat(32);
const { runSync, state } = await import("../services/decide/server.js");
try {
  for (const code of [503, 429]) {
    status = code;
    state.cursor = "c-42";
    const r = await runSync();
    ok(/HTTP \d+/.test(r?.error || "") && state.cursor === "c-42" && seen.at(-1).includes("since=c-42"), `a ${code} before any row keeps the cursor of the last complete sync (${state.cursor})`);
  }
  status = 500;
  state.cursor = "c-42";
  await runSync();
  ok(state.cursor === null, "control: a 500 clears the cursor (the whole index next time)");
} finally { src.close(); }

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
