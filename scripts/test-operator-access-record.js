#!/usr/bin/env node
// The operator access record (src/operator-access-record.js): sign-ins, wrong
// operator credentials, sign-outs and operator writes are kept durably for
// 90 days, bounded, under a keyed digest of the client, with no credential.
//
//   node scripts/test-operator-access-record.js
//
// Offline (file backend):
//   - each kind is kept as one row per day, client and route with a count;
//     the client is a 16-hex digest, never the address; a write keeps its
//     method and path, never the query;
//   - the prune deletes rows older than the period and keeps rows inside it
//     (control), also on a day with no new event;
//   - past the row cap the oldest failure and sign-out rows go first: a
//     guessing or sign-out flood cannot push a sign-in or a write out of the
//     record;
//   - past the pending bound new clients fold into the day's overflow row.
// Booted (FREE_MODE, TRUST_PROXY_HOPS=1): a wrong header token, a wrong and a
// right sign-in, an operator write and a sign-out each land in the record (a
// sign-out with a made-up cookie does not), read
// on /__operator/access-record.json (404 without the token) and in the
// document on disk, which holds no token, session id or address.
import "./lib/offline-stores.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

const DIR = mkdtempSync(join(tmpdir(), "op-access-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
const FILE = join(DIR, "offline.json");
process.env.OPERATOR_ACCESS_FILE = FILE;
delete process.env.STATE_DATABASE_URL;

const R = await import("../src/operator-access-record.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DAY = 86_400_000;
const readDoc = () => { try { const j = JSON.parse(readFileSync(FILE, "utf8")); return j?.rows ? j : (j?.body ?? j); } catch { return null; } };
const rowsOf = () => Object.values(readDoc()?.rows || {});
console.log(`# kept ${R.OPERATOR_ACCESS_KEEP_DAYS} days, at most ${R.OPERATOR_ACCESS_MAX_ROWS} rows, ${R.OPERATOR_ACCESS_PENDING_MAX} unwritten rows at once`);

// ---- offline ----------------------------------------------------------------
const now = Date.parse("2026-12-15T12:00:00Z");
{
  R._resetOperatorAccessForTests();
  R.noteOperatorAccess("fail-token", { ip: "203.0.113.9", now });
  R.noteOperatorAccess("fail-token", { ip: "203.0.113.9", now: now + 1000 });
  R.noteOperatorAccess("sign-in", { ip: "198.51.100.7", now });
  R.noteOperatorAccess("write", { ip: "198.51.100.7", method: "POST", path: "/sales/mark-own?token=hunter2-secret", now });
  ok(R.noteOperatorAccess("not-a-kind", { ip: "1.2.3.4", now }) === false, "an unknown kind is not kept");
  const f = await R.flushOperatorAccess({ now });
  ok(f.ok && f.flushed, "the pending rows fold into the document");
  const rows = rowsOf();
  const tok = rows.find((r) => r.kind === "fail-token");
  ok(rows.length === 3 && tok?.n === 2 && tok.first === now && tok.last === now + 1000, `one row per day, kind and client, counted (${rows.length} rows, fail-token n=${tok?.n})`);
  ok(rows.every((r) => /^[0-9a-f]{16}$/.test(r.client)), "each client is a 16-hex digest");
  const text = readFileSync(FILE, "utf8");
  ok(!/203\.0\.113|198\.51\.100/.test(text), "the document holds no address");
  ok(rows.find((r) => r.kind === "write")?.route === "POST /sales/mark-own" && !/hunter2|token=/.test(text), "a write keeps its method and path, never the query");
}
{
  // The prune: a row past the period goes, one inside it stays (control), with no new event.
  R._resetOperatorAccessForTests();
  for (const age of [R.OPERATOR_ACCESS_KEEP_DAYS + 1, R.OPERATOR_ACCESS_KEEP_DAYS - 2]) R.noteOperatorAccess("sign-in", { ip: `192.0.2.${age}`, now: now - age * DAY });
  await R.flushOperatorAccess({ now: now - (R.OPERATOR_ACCESS_KEEP_DAYS + 1) * DAY });
  const before = rowsOf().filter((r) => r.kind === "sign-in").length;
  const p = await R.pruneOperatorAccess({ now });
  const days = rowsOf().map((r) => r.day);
  const oldDay = new Date(now - (R.OPERATOR_ACCESS_KEEP_DAYS + 1) * DAY).toISOString().slice(0, 10);
  const keptDay = new Date(now - (R.OPERATOR_ACCESS_KEEP_DAYS - 2) * DAY).toISOString().slice(0, 10);
  ok(before >= 2 && p.ok && p.removed >= 1 && !days.includes(oldDay), `the daily prune deletes a row older than ${R.OPERATOR_ACCESS_KEEP_DAYS} days (removed ${p.removed})`);
  ok(days.includes(keptDay), `control: a row ${R.OPERATOR_ACCESS_KEEP_DAYS - 2} days old is kept`);
}
{
  // The row cap sheds failures first.
  const rows = {};
  const put = (r) => { rows[`${r.day}|${r.kind}|${r.client}|${r.route || ""}`] = r; };
  const day = new Date(now).toISOString().slice(0, 10);
  const hex = (i) => i.toString(16).padStart(16, "0");
  put({ day, kind: "sign-in", client: hex(1), n: 1, first: now - 5000, last: now - 5000 });
  put({ day, kind: "write", client: hex(1), route: "POST /x", n: 1, first: now - 5000, last: now - 5000 });
  for (let i = 0; i < R.OPERATOR_ACCESS_MAX_ROWS + 50; i++) put({ day, kind: "fail-token", client: hex(1000 + i), n: 1, first: now + i, last: now + i });
  const kept = Object.values(R.pruneRows(rows, now));
  ok(kept.length === R.OPERATOR_ACCESS_MAX_ROWS, `the record keeps at most ${R.OPERATOR_ACCESS_MAX_ROWS} rows (${kept.length})`);
  ok(kept.some((r) => r.kind === "sign-in") && kept.some((r) => r.kind === "write"), "a guessing flood does not push the older sign-in and write out: failure rows go first");
}
{
  // A sign-out flood (5,500 distinct /64s, folded the way the timer folds
  // them) sheds with the failures: the earlier real sign-in and write stay.
  // A document of its own, so the cases after it read theirs.
  process.env.OPERATOR_ACCESS_FILE = join(DIR, "flood.json");
  R._resetOperatorAccessForTests();
  const early = now - 5 * DAY;
  R.noteOperatorAccess("sign-in", { ip: "203.0.113.5", now: early });
  R.noteOperatorAccess("write", { ip: "203.0.113.5", method: "POST", path: "/sales/mark-own", now: early + 1000 });
  await R.flushOperatorAccess({ now: early + 2000 });
  for (let b = 0; b < 11; b++) {
    for (let i = 0; i < R.OPERATOR_ACCESS_PENDING_MAX; i++) R.noteOperatorAccess("sign-out", { ip: `2001:db8:${b}:${i.toString(16)}::1`, now: now + b * 20_000 + i });
    await R.flushOperatorAccess({ now: now + b * 20_000 + 600 });
  }
  const v = await R.operatorAccessView({ now: now + 300_000, limit: R.OPERATOR_ACCESS_MAX_ROWS });
  ok(v.total === R.OPERATOR_ACCESS_MAX_ROWS, `a 5,500-client sign-out flood fills the record to its cap (${v.total})`);
  ok(v.rows.some((r) => r.kind === "sign-in") && v.rows.some((r) => r.kind === "write"), "a sign-out flood does not push the older sign-in and write out: sign-out rows go with the failures");
  R._resetOperatorAccessForTests();
  process.env.OPERATOR_ACCESS_FILE = FILE;
}
{
  R._resetOperatorAccessForTests();
  for (let i = 0; i < R.OPERATOR_ACCESS_PENDING_MAX + 40; i++) R.noteOperatorAccess("fail-login", { ip: `10.${i >> 8}.${i & 255}.1`, now });
  R.noteOperatorAccess("sign-in", { ip: "192.0.2.77", actor: "legacy", now });
  R.noteOperatorAccess("write", { ip: "192.0.2.77", method: "POST", path: "/refunds/a", actor: "legacy", now });
  const v = await R.operatorAccessView({ now, limit: R.OPERATOR_ACCESS_MAX_ROWS });
  ok(v.rows.some((r) => r.kind === "sign-in" && r.actor === "legacy") && v.rows.some((r) => r.kind === "write" && r.route === "POST /refunds/a"), "a flood of wrong sign-ins past the unwritten bound never folds a sign-in or a write into an overflow row");
  const overflow = v.rows.find((r) => r.client === "overflow");
  ok(v.unwritten <= R.OPERATOR_ACCESS_PENDING_MAX + 7 && overflow?.n === 40, `past ${R.OPERATOR_ACCESS_PENDING_MAX} unwritten rows, new clients fold into the overflow row (${v.unwritten} rows, overflow n=${overflow?.n})`);
  R._resetOperatorAccessForTests();
}

// ---- booted -------------------------------------------------------------------
const BOOT_FILE = join(DIR, "boot.json");
const TOKEN = randomBytes(24).toString("hex");
const SITE = "http://operator-access.example";
const srv = await bootServer({ stores: "operator-access", env: { FREE_MODE: "true", BASE_URL: SITE, AGENT402_OPERATOR_TOKEN: TOKEN, TRUST_PROXY_HOPS: "1", OPERATOR_ACCESS_FILE: BOOT_FILE, OPERATOR_ACCESS_FLUSH_MS: "1000" } });
try {
  const B = srv.url;
  const xff = (ip) => ({ "x-forwarded-for": ip });
  const st = async (p, o = {}) => { const r = await fetch(`${B}${p}`, { redirect: "manual", ...o }); await r.arrayBuffer(); return r; };
  ok((await st("/__operator/access-record.json")).status === 404, "the record route answers 404 without the operator token");
  await st("/__operator/access-record.json", { headers: { ...xff("203.0.113.70"), "x-operator-token": "wrong-value" } });
  await st("/__operator/login", { method: "POST", headers: { "content-type": "application/json", ...xff("203.0.113.71") }, body: JSON.stringify({ token: "wrong-login" }) });
  const login = await st("/__operator/login", { method: "POST", headers: { "content-type": "application/json", ...xff("198.51.100.70") }, body: JSON.stringify({ token: TOKEN }) });
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  ok(login.status === 200 && /^a402_op=[0-9a-f]{64}$/.test(cookie), "a right sign-in answers 200 with a session cookie");
  await st("/__operator/no-such-write?token=leak-me", { method: "POST", headers: { ...xff("198.51.100.71"), "x-operator-token": TOKEN, "content-type": "application/json" }, body: "{}" });
  // A made-up cookie on the open sign-out route adds no row; the real sign-out does.
  const madeUp = await st("/__operator/logout", { method: "POST", headers: { ...xff("192.0.2.80"), cookie: `a402_op=${"ab".repeat(32)}`, "sec-fetch-site": "same-origin" } });
  ok(madeUp.status === 303, `a sign-out with a made-up cookie is still answered (${madeUp.status})`);
  await st("/__operator/logout", { method: "POST", headers: { ...xff("198.51.100.70"), cookie, "sec-fetch-site": "same-origin" } });
  const v = await (await fetch(`${B}/__operator/access-record.json`, { headers: { "x-operator-token": TOKEN } })).json();
  const kinds = new Set((v.rows || []).map((r) => r.kind));
  for (const k of ["fail-token", "fail-login", "sign-in", "write", "sign-out"]) ok(kinds.has(k), `a ${k} event is in the record (${[...kinds].join(", ")})`);
  const signOuts = (v.rows || []).filter((r) => r.kind === "sign-out");
  ok(signOuts.length === 1 && signOuts[0].n === 1, `only the live session's sign-out is kept, not the made-up cookie's (${signOuts.length} rows)`);
  ok((v.rows || []).find((r) => r.kind === "write")?.route === "POST /no-such-write", "the write is kept with its route and no query");
  ok(v.keepDays === 90, `the route states the period (${v.keepDays} days)`);
  ok(await waitUntil(() => { try { return Object.keys(JSON.parse(readFileSync(BOOT_FILE, "utf8"))?.rows || JSON.parse(readFileSync(BOOT_FILE, "utf8"))?.body?.rows || {}).length >= 5; } catch { return false; } }, { deadlineMs: 8_000, stepMs: 100 }), "the rows reach the durable document on the server's timer");
  let text = ""; try { text = readFileSync(BOOT_FILE, "utf8"); } catch { /* checked above */ }
  ok(text && !text.includes(TOKEN) && !text.includes(cookie.split("=")[1] || "@@") && !/wrong-value|wrong-login|leak-me|203\.0\.113|198\.51\.100/.test(text), "the document holds no token, session id, wrong value, query or address");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
