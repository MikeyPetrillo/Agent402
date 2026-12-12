#!/usr/bin/env node
// Why a status store read failed, offline (src/state-db.js, src/x-search-stats.js).
//
// The state database's pool figures and the last connection fault's class
// (a code or a shape label, never the message or a connection string), the
// per-read timing record a caller fills with measureStateDbRead, and their
// exposure: the operator view of /api/gateway-status carries stateDb.pool and
// xSearchAuthors.readFailures, the public view stays one word each.
//
//   node scripts/test-status-read-why.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:net";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const db = await import("../src/state-db.js");

// --- the error class: codes and shape labels, never the message ---------------
{
  const C = db.stateDbErrorClass;
  ok(C(Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:5432"), { code: "ECONNREFUSED" })) === "ECONNREFUSED", "a driver code is its class");
  ok(C(Object.assign(new Error("x"), { code: "57014" })) === "57014", "a Postgres connection-class code is its class");
  ok(C(new Error("timeout exceeded when trying to connect")) === "connect-timeout", "the pool's connect timeout is connect-timeout");
  ok(C(new Error("Query read timeout")) === "read-timeout", "the read limit is read-timeout");
  ok(C(Object.assign(new Error("duplicate key value"), { code: "23505" })) === "statement", "a refused statement is statement");
  ok(C(new Error("postgres://user:pw@host/db is odd")) === "other", "anything else is other, the message never returned");
  ok(C(null) === "other", "no error is other");
}

// --- pool figures with no database configured --------------------------------
{
  const f = db.stateDbPoolFigures();
  ok(f.totalCount === 0 && f.idleCount === 0 && f.waitingCount === 0 && f.lastConnFault === null && f.windowMinutes > 0, `with no pool the figures read zero (${JSON.stringify(f)})`);
}

// --- a refused database: the fault's class and the read's timing record --------
{
  // A port that refuses: bind one, read its number, close it.
  const port = await new Promise((r) => { const s = createServer(); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => r(p)); }); });
  process.env.STATE_DATABASE_URL = `postgres://whyuser:whysecret@127.0.0.1:${port}/why`;
  process.env.STATE_DB_CONNECT_TIMEOUT_MS = "2000";
  db.__resetPoolFigures();
  const { promise, timing } = db.measureStateDbRead(() => db.stateQuery("SELECT 1"));
  let err = null;
  try { await promise; } catch (e) { err = e; }
  ok(err && timing.phase === "pending" && timing.statements === 0, `a read whose database refuses before setup ends in phase pending (${timing.phase}, ${err?.code})`);
  const f = db.stateDbPoolFigures();
  ok(f.connFault === true && f.lastConnFault?.class === "ECONNREFUSED" && f.lastConnFault.source === "setup" && Number.isFinite(f.lastConnFault.at), `the last connection fault names its class and source (${JSON.stringify(f.lastConnFault)})`);
  ok(f.max === 10 && "maxWaitingInWindow" in f && "longestConnectWaitMs" in f && "maxWaitingSinceBoot" in f, `the pool figures carry max, waiting and the longest connect wait (${JSON.stringify(f)})`);
  const text = JSON.stringify(f);
  ok(!text.includes("whysecret") && !text.includes("whyuser") && !text.includes("postgres://"), "no connection string or credential reaches the figures");
  ok(db.stateDbStatus() === "degraded", "control: the status word reads degraded on the same fault");
  await db.closeStateDb().catch(() => {});
  delete process.env.STATE_DATABASE_URL;
  delete process.env.STATE_DB_CONNECT_TIMEOUT_MS;
}

// --- exposure: operator view only -------------------------------------------------
{
  const TOKEN = "status-read-why-token-" + process.pid;
  const srv = await bootServer({ env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN }, stores: "status-read-why" });
  try {
    const pub = await (await fetch(`${srv.url}/api/gateway-status`)).json();
    ok(JSON.stringify(Object.keys(pub.stateDb)) === '["status"]', `public stateDb is one word (${JSON.stringify(pub.stateDb)})`);
    ok(JSON.stringify(Object.keys(pub.xSearchAuthors)) === '["status"]', `public xSearchAuthors is one word (${JSON.stringify(pub.xSearchAuthors)})`);
    const bearer = await (await fetch(`${srv.url}/api/gateway-status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    ok(!bearer.stateDb.pool && !bearer.xSearchAuthors.readFailures, "the token in Authorization is not the operator view");
    const r = await fetch(`${srv.url}/api/gateway-status`, { headers: { "X-Operator-Token": TOKEN } });
    const op = await r.json();
    ok(/no-store/.test(r.headers.get("cache-control") || "") && /private/.test(r.headers.get("cache-control") || ""), `the operator view is private, no-store (${r.headers.get("cache-control")})`);
    ok(op.stateDb.status === pub.stateDb.status && op.stateDb.pool && typeof op.stateDb.pool.waitingCount === "number", `operator stateDb carries the pool figures (${JSON.stringify(op.stateDb)})`);
    ok(op.xSearchAuthors.readFailures && typeof op.xSearchAuthors.readFailures.counts.deadline === "number" && Array.isArray(op.xSearchAuthors.readFailures.recent), `operator xSearchAuthors carries the read failures (${JSON.stringify(op.xSearchAuthors.readFailures)})`);
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
