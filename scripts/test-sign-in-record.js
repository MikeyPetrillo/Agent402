#!/usr/bin/env node
// The sign-in record (src/sign-in-record.js): buyer sign-ins and the grants
// and keys they end are kept durably for 90 days, bounded, under keyed
// digests of the client and the account, with no credential.
//
//   node scripts/test-sign-in-record.js
//
// Offline (file backend):
//   - each event is one row per day, kind, outcome, client, subject and
//     reason with a count; the client and the subject are 16-hex digests,
//     never the address, email, key id or wallet; an email or wallet in
//     another case is the same subject;
//   - an unknown kind or outcome, and a reason that is not a short word, are
//     not kept;
//   - the prune deletes rows older than 90 days and keeps the 90th day
//     (control), also on a day with no new event;
//   - past the row cap the oldest refused rows go first: a guessing flood
//     cannot push a sign-in or a revocation out;
//   - past the pending bound new rows fold into the day's overflow row.
// In process: the connector sign-in's revocations (an owner's disconnect, a
// credits key revoked, a token revoked by its app) land as grant-revoked rows
// with their reason, and a grant made lands as grant-issued.
// Booted (FREE_MODE, wallet sign-in on): a wallet sign-in, a refused one and
// a sign-out land in the record, read on /__operator/sign-in-record.json (404
// without the operator token) and in the document on disk, which holds no
// token, wallet or address.
import "./lib/offline-stores.js";
import "./lib/credits-guards-table.js";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { createSiweMessage } from "viem/siwe";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

const DIR = mkdtempSync(join(tmpdir(), "sign-in-record-"));
process.on("exit", () => rmSync(DIR, { recursive: true, force: true }));
const FILE = join(DIR, "offline.json");
process.env.SIGN_IN_RECORD_FILE = FILE;
delete process.env.STATE_DATABASE_URL;

const R = await import("../src/sign-in-record.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DAY = 86_400_000;
const readDoc = () => { try { const j = JSON.parse(readFileSync(FILE, "utf8")); return j?.rows ? j : (j?.body ?? j); } catch { return null; } };
const rowsOf = () => Object.values(readDoc()?.rows || {});
console.log(`# kept ${R.SIGN_IN_RECORD_KEEP_DAYS} days, at most ${R.SIGN_IN_RECORD_MAX_ROWS} rows, ${R.SIGN_IN_RECORD_PENDING_MAX} unwritten rows at once`);
ok(R.SIGN_IN_RECORD_KEEP_DAYS === 90, "rows are kept 90 days");

// ---- offline ----------------------------------------------------------------
const now = Date.parse("2026-12-16T12:00:00Z");
const WALLET = "0xAbCdEf0123456789aBcDeF0123456789AbCdEf01";
{
  R._resetSignInRecordForTests();
  R.noteSignInEvent("connector-sign-in", { outcome: "fail", ip: "203.0.113.9", subject: "email:Victim@Example.com", reason: "bad", now });
  R.noteSignInEvent("connector-sign-in", { outcome: "fail", ip: "203.0.113.9", subject: "email:victim@example.com", reason: "bad", now: now + 1000 });
  R.noteSignInEvent("wallet-sign-in", { ip: "198.51.100.7", subject: `wallet:${WALLET}`, now });
  R.noteSignInEvent("grant-revoked", { ip: null, subject: "key:abcdef012345", reason: "key-revoked", now });
  ok(R.noteSignInEvent("not-a-kind", { ip: "1.2.3.4", now }) === false && R.noteSignInEvent("wallet-sign-in", { outcome: "maybe", now }) === false, "an unknown kind or outcome is not kept");
  R.noteSignInEvent("wallet-sign-in", { outcome: "fail", ip: "198.51.100.8", reason: "the caller's own <text>", now });
  const f = await R.flushSignInRecord({ now });
  ok(f.ok && f.flushed, "the pending rows fold into the document");
  const rows = rowsOf();
  const failed = rows.find((r) => r.kind === "connector-sign-in");
  ok(rows.length === 4 && failed?.n === 2 && failed.first === now && failed.last === now + 1000 && failed.reason === "bad", `one row per day, kind, outcome, client, subject and reason, counted; an email in another case is one subject (${rows.length} rows, n=${failed?.n})`);
  ok(rows.every((r) => /^[0-9a-f]{16}$|^-$/.test(r.client) && /^[0-9a-f]{16}$|^-$/.test(r.subject)), "each client and subject is a 16-hex digest, or - for none");
  ok(rows.find((r) => r.kind === "grant-revoked")?.client === "-", "an event no request raised names no client");
  ok(!rows.find((r) => r.kind === "wallet-sign-in" && r.outcome === "fail")?.reason, "a reason that is not a short word of ours is not kept");
  ok(rows.find((r) => r.kind === "wallet-sign-in" && r.outcome === "ok")?.subject === R.signInSubjectDigest(`wallet:${WALLET.toLowerCase()}`), "a wallet in either case is one subject");
  const text = readFileSync(FILE, "utf8");
  ok(!/victim|example\.com|abcdef012345|0xabcdef|203\.0\.113|198\.51\.100/i.test(text), "the document holds no email, key id, wallet or address");
  const v = await R.signInRecordView({ kind: "connector-sign-in", now });
  ok(v.total === 1 && v.keepDays === 90 && v.rows[0].first === new Date(now).toISOString(), "the view filters by kind, states the period and prints the times");
  ok((await R.signInRecordView({ subject: "email:victim@example.com", now })).total === 1, "the view finds an account's rows by its digest, never by name");
}
{
  // The prune: the 90th day is kept, the 91st deleted, with no new event.
  R._resetSignInRecordForTests();
  R.noteSignInEvent("balance-sign-in", { ip: "192.0.2.1", subject: "email:old@x.test", now: now - 90 * DAY });
  R.noteSignInEvent("balance-sign-in", { ip: "192.0.2.1", subject: "email:edge@x.test", now: now - 89 * DAY });
  await R.flushSignInRecord({ now: now - 89 * DAY });
  ok(rowsOf().length >= 2, "rows of two days are written");
  const p = await R.pruneSignInRecord({ now });
  const days = rowsOf().map((r) => r.day);
  ok(p.ok && p.removed >= 1 && !days.includes(new Date(now - 90 * DAY).toISOString().slice(0, 10)) && days.includes(new Date(now - 89 * DAY).toISOString().slice(0, 10)), `the daily prune deletes rows past 90 days and keeps the 90th day (removed ${p.removed})`);
}
{
  // Past the row cap, the oldest refused rows go first.
  R._resetSignInRecordForTests();
  const capFile = join(DIR, "cap.json");
  process.env.SIGN_IN_RECORD_FILE = capFile;
  R._resetSignInRecordForTests();
  R.noteSignInEvent("grant-revoked", { ip: "192.0.2.9", subject: "key:aaaaaaaaaaaa", reason: "owner", now: now - 1000 });
  R.noteSignInEvent("wallet-sign-in", { ip: "192.0.2.9", subject: `wallet:${WALLET}`, now: now - 1000 });
  await R.flushSignInRecord({ now: now - 1000 });
  const rounds = Math.ceil((R.SIGN_IN_RECORD_MAX_ROWS + 500) / R.SIGN_IN_RECORD_PENDING_MAX);
  for (let b = 0; b < rounds; b++) {
    for (let i = 0; i < R.SIGN_IN_RECORD_PENDING_MAX; i++) R.noteSignInEvent("connector-sign-in", { outcome: "fail", ip: `2001:db8:${b}:${i.toString(16)}::1`, now: now + b * 20_000 + i });
    await R.flushSignInRecord({ now: now + b * 20_000 + 600 });
  }
  const v = await R.signInRecordView({ now: now + 900_000, limit: R.SIGN_IN_RECORD_MAX_ROWS });
  ok(v.total === R.SIGN_IN_RECORD_MAX_ROWS, `a guessing flood fills the record to its cap (${v.total})`);
  ok(v.rows.some((r) => r.kind === "grant-revoked") && v.rows.some((r) => r.kind === "wallet-sign-in"), "the flood does not push the older revocation and sign-in out: refused rows go first");
  process.env.SIGN_IN_RECORD_FILE = FILE;
  R._resetSignInRecordForTests();
}
// What anyone can raise and have answered ok (a code asked for, a sign-out
// with a made-up cookie, a sign-in with a wallet made for it) never pushes an
// email sign-in, a grant or a revocation out, in the record or while unwritten.
{
  const genuine = [["balance-sign-in", "email:a@shop.test"], ["connector-sign-in", "email:a@shop.test"], ["grant-issued", "grant:g1"], ["grant-revoked", "grant:g1"], ["credits-key-revoked", "key:aaaaaaaaaaaa"]];
  const row = (kind, i, at) => ({ day: new Date(at).toISOString().slice(0, 10), kind, outcome: "ok", client: i.toString(16).padStart(16, "0"), subject: "-", n: 1, first: at, last: at });
  const keyOf = (r) => `${r.day}|${r.kind}|${r.outcome}|${r.client}|${r.subject}|`;
  for (const kind of ["balance-code", "connector-code", "balance-sign-out", "wallet-sign-in"]) {
    const rows = {};
    genuine.forEach(([k], i) => { const r = row(k, i, now - 5_000); rows[keyOf(r)] = r; });
    const wallet = row("wallet-sign-in", 999_999, now - 5_000); rows[keyOf(wallet)] = wallet;
    for (let i = 0; i < R.SIGN_IN_RECORD_MAX_ROWS; i++) { const r = row(kind, 1000 + i, now + i); rows[keyOf(r)] = r; }
    const kept = Object.values(R.pruneSignInRows(rows, now + 60_000));
    ok(kept.length === R.SIGN_IN_RECORD_MAX_ROWS && genuine.every(([k]) => kept.some((r) => r.kind === k)), `a flood of ${kind} rows answered ok sheds itself, never an email sign-in, a grant or a revocation`);
    if (kind !== "wallet-sign-in") ok(kept.some((r) => r.kind === "wallet-sign-in"), `nor does ${kind} push a wallet sign-in out`);
  }
  R._resetSignInRecordForTests();
  for (let i = 0; i < R.SIGN_IN_RECORD_PENDING_MAX + 40; i++) R.noteSignInEvent("connector-code", { ip: `10.${i >> 8}.${i & 255}.1`, subject: `email:u${i}@x.test`, now });
  for (const [k, subject] of genuine) R.noteSignInEvent(k, { ip: "192.0.2.77", subject, now });
  const v = await R.signInRecordView({ now, limit: R.SIGN_IN_RECORD_MAX_ROWS });
  ok(genuine.every(([k]) => v.rows.some((r) => r.kind === k && r.client !== "overflow" && r.subject !== "-")) && v.rows.find((r) => r.client === "overflow")?.kind === "connector-code", "past the unwritten bound a code flood folds into its own overflow row; a genuine row keeps its client and account");
  R._resetSignInRecordForTests();
}
{
  R._resetSignInRecordForTests();
  for (let i = 0; i < R.SIGN_IN_RECORD_PENDING_MAX + 40; i++) R.noteSignInEvent("balance-code", { outcome: "limited", ip: `10.${i >> 8}.${i & 255}.1`, now });
  const v = await R.signInRecordView({ now, limit: R.SIGN_IN_RECORD_MAX_ROWS });
  const overflow = v.rows.find((r) => r.client === "overflow");
  ok(overflow?.n === 40, `past ${R.SIGN_IN_RECORD_PENDING_MAX} unwritten rows, new rows fold into the overflow row (overflow n=${overflow?.n})`);
  R._resetSignInRecordForTests();
}

// ---- in process: the connector sign-in's grants ------------------------------
{
  const { createMcpOAuth } = await import("../src/mcp-oauth.js");
  const { createMemoryLimits } = await import("../src/shared-limits.js");
  const memStore = (body) => { const s = { body }; s.read = async () => ({ ok: true, body: structuredClone(s.body) }); s.update = async (fn) => { const r = fn(structuredClone(s.body)); if (r && typeof r === "object") s.body = r; return { ok: true }; }; return s; };
  const [g1, g2] = [randomBytes(16).toString("hex"), randomBytes(16).toString("hex")];
  const doc = { codes: {}, tokens: {}, grants: {
    [g1]: { keyId: "111111111111", email: "one@example.com", clientName: "One", capUsd: 5, createdAt: "2026-12-16T10:00:00.000Z" },
    [g2]: { keyId: "222222222222", email: "two@example.com", clientName: "Two", capUsd: 5, createdAt: "2026-12-16T10:00:00.000Z" },
  } };
  const seen = [];
  const limits = createMemoryLimits();
  const oa = createMcpOAuth({ credits: { balancesForEmail: async () => [], grantSpentToday: async () => 0 }, store: memStore(doc), clientStore: memStore({ clients: {} }), requestStore: memStore({ reqs: {} }), secret: "s".repeat(32), baseUrl: "https://agent402.tools", limits, sendEmail: async () => true, log: () => {}, record: (kind, o) => seen.push({ kind, ...o }) });
  ok(await oa.revokeForEmail("one@example.com", g1) === true, "the owner disconnects app one");
  ok(await oa.revokeForKey("222222222222") === 1, "a revoked credits key ends app two");
  ok(await oa.revokeForEmail("one@example.com", g1) === false, "CONTROL: disconnecting it again ends nothing");
  const rev = seen.filter((e) => e.kind === "grant-revoked");
  ok(rev.length === 2 && rev[0].reason === "owner" && rev[0].subject === "key:111111111111" && rev[1].reason === "key-revoked" && rev[1].subject === "key:222222222222", `each revocation is recorded once, with its reason and the key it was made from (${rev.map((e) => `${e.reason}/${e.subject}`).join(", ")})`);
  const marks = await Promise.all([g1, g2].map((g) => limits.flagGet("mcpo-grant-out", g)));
  ok(marks.every((m) => m.ok && m.until > Date.now()), "each revoked grant is marked in the shared store");
}

// ---- booted -------------------------------------------------------------------
const BOOT_FILE = join(DIR, "boot.json");
const TOKEN = randomBytes(24).toString("hex");
const SITE = "http://sign-in-record.example";
const srv = await bootServer({ stores: "sign-in-record", env: { FREE_MODE: "true", BASE_URL: SITE, AGENT402_OPERATOR_TOKEN: TOKEN, TRUST_PROXY_HOPS: "1", SIGN_IN_RECORD_FILE: BOOT_FILE, SIGN_IN_RECORD_FLUSH_MS: "1000", SIWE_SESSION_SECRET: randomBytes(32).toString("hex") } });
try {
  const B = srv.url;
  const xff = (ip) => ({ "x-forwarded-for": ip });
  ok((await fetch(`${B}/__operator/sign-in-record.json`)).status === 404, "the record route answers 404 without the operator token");
  ok((await fetch(`${B}/__operator/sign-in-record.json?token=${TOKEN}`)).status === 404, "and with the token in the query string");
  const alice = privateKeyToAccount(generatePrivateKey());
  const n = await (await fetch(`${B}/api/wallet-session/nonce`, { headers: xff("198.51.100.20") })).json();
  const message = createSiweMessage({ domain: n.domain, address: alice.address, statement: n.statement, uri: n.uri, version: "1", chainId: 8453, nonce: n.nonce, issuedAt: new Date() });
  const signIn = await fetch(`${B}/api/wallet-session`, { method: "POST", headers: { "content-type": "application/json", ...xff("198.51.100.20") }, body: JSON.stringify({ message, signature: await alice.signMessage({ message }) }) });
  const session = (await signIn.json()).token;
  ok(signIn.status === 200 && typeof session === "string", `a wallet signs in (${signIn.status})`);
  const bad = await fetch(`${B}/api/wallet-session`, { method: "POST", headers: { "content-type": "application/json", ...xff("203.0.113.21") }, body: JSON.stringify({ message, signature: await alice.signMessage({ message }) }) });
  ok(bad.status === 401, `the same message again is refused (${bad.status})`);
  const out = await fetch(`${B}/api/wallet-session`, { method: "DELETE", headers: { "x-wallet-session": session, ...xff("198.51.100.20") } });
  ok(out.status === 200, `the wallet signs out (${out.status})`);
  const v = await (await fetch(`${B}/__operator/sign-in-record.json`, { headers: { "x-operator-token": TOKEN } })).json();
  const rows = v.rows || [];
  const inOk = rows.find((r) => r.kind === "wallet-sign-in" && r.outcome === "ok");
  const inFail = rows.find((r) => r.kind === "wallet-sign-in" && r.outcome === "fail");
  const outRow = rows.find((r) => r.kind === "wallet-sign-out");
  ok(Boolean(inOk && inFail && outRow), `a sign-in, a refused sign-in and a sign-out are in the record (${rows.map((r) => `${r.kind}/${r.outcome}`).join(", ")})`);
  ok(inOk?.subject === outRow?.subject && /^[0-9a-f]{16}$/.test(inOk?.subject || "") && inFail?.subject === "-" && inFail?.reason === "nonce_unknown", `the sign-in and sign-out name one wallet digest; the refusal names none, with its reason (${inFail?.reason})`);
  ok(v.keepDays === 90 && Array.isArray(v.kinds) && v.kinds.includes("grant-revoked"), `the route states the period (${v.keepDays} days) and the kinds`);
  ok((await (await fetch(`${B}/__operator/sign-in-record.json?kind=wallet-sign-out`, { headers: { "x-operator-token": TOKEN } })).json()).total === 1, "?kind= narrows the rows");
  ok(await waitUntil(() => { try { const j = JSON.parse(readFileSync(BOOT_FILE, "utf8")); return Object.keys(j?.rows || j?.body?.rows || {}).length >= 3; } catch { return false; } }, { deadlineMs: 8_000, stepMs: 100 }), "the rows reach the durable document on the server's timer");
  let text = ""; try { text = readFileSync(BOOT_FILE, "utf8"); } catch { /* checked above */ }
  ok(text && !text.includes(session) && !text.toLowerCase().includes(alice.address.toLowerCase().slice(2)) && !/198\.51\.100|203\.0\.113/.test(text), "the document holds no token, wallet or address");
} finally { await srv.stop(); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
