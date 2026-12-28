#!/usr/bin/env node
// What a wallet's payment buys on every way a paid A2A call can fail, on the
// real server with file stores (scripts/lib/a2a-money-paths.js).
//
//   node scripts/test-a2a-money-paths.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { join } from "node:path";
import Database from "better-sqlite3";
import { runMoneyPaths } from "./lib/a2a-money-paths.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const refunds = async (dir) => { let db; try { db = new Database(join(dir, "agent402-refunds.db"), { readonly: true }); return db.prepare("SELECT evidence, status, network, note FROM refunds").all(); } catch { return []; } finally { db?.close(); } };
await runMoneyPaths({ ok, refunds });
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
