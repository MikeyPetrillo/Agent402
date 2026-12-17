#!/usr/bin/env node
// The spend statement's per-account bound and its spent proofs hold across
// replicas (src/spend-statement.js, src/identity-read-limit.js).
//
//   node scripts/test-spend-statement-limits.js
//   REDIS_URL=redis://127.0.0.1:<port> node scripts/test-spend-statement-limits.js
//
// Module half (always): two statement services standing for two replicas
// share one store.
//   - one wallet read from both is served up to the bound, then refused 429
//     with Retry-After; CONTROL: another wallet and a credits key are served;
//   - a proof spent on one is refused on the other; CONTROL: a fresh proof is served;
//   - a proof that does not recover to the wallet it names spends nothing of
//     that wallet's bound (only a proven wallet is counted);
//   - a credits key is counted by the key the store recognized; an unknown key
//     is never counted; CONTROL: another key is served;
//   - a store that does not answer: this process's own count still bounds
//     the account, and an owner under it is served.
// Booted half (needs a REAL Redis; under CI a missing REDIS_URL fails): two
// servers on one Redis, one wallet's statements read from both, refused past
// the bound on either; a proof spent on A refused on B; CONTROL: another
// wallet read from the same address on both is served.
import "./lib/own-stats.js"; // a stats store of its own; REDIS_URL stays as the lane sets it
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { bootPaidServer } from "./lib/paid-boot.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const { createSpendStatement, spendStatementProofMessage, STATEMENT_WALLET_HEADER, STATEMENT_PROOF_HEADER, SPEND_STATEMENT_PATH, SPEND_STATEMENT_ACCOUNT_PER_MIN, SPEND_STATEMENT_ACCOUNT_PER_HOUR } = await import("../src/spend-statement.js");
const { createIdentityReadLimit, identityTag } = await import("../src/identity-read-limit.js");
const { createMemoryLimits } = await import("../src/shared-limits.js");
const { loadReceiptKeys } = await import("../src/receipt-signing.js");

const { privateKey } = generateKeyPairSync("ed25519");
const KEY_ENV = { RECEIPT_SIGNING_KEY: Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "t1-limits" };
const keys = loadReceiptKeys(KEY_ENV);
ok(SPEND_STATEMENT_ACCOUNT_PER_MIN >= 3 && SPEND_STATEMENT_ACCOUNT_PER_MIN <= 10 && SPEND_STATEMENT_ACCOUNT_PER_HOUR >= 20 && SPEND_STATEMENT_ACCOUNT_PER_HOUR <= 100, `the bound is a few a minute and tens an hour (${SPEND_STATEMENT_ACCOUNT_PER_MIN}/min, ${SPEND_STATEMENT_ACCOUNT_PER_HOUR}/hour)`);

const HOST = "limits.example";
let seq = 0;
const nowS = () => Math.floor(Date.now() / 1000);
async function proofHeaders(acct, { wallet = acct.address, host = HOST, time = nowS() - 200 + (seq++ % 400) } = {}) {
  const sig = await acct.signMessage({ message: spendStatementProofMessage({ host, wallet, time: String(time) }) });
  return { [STATEMENT_WALLET_HEADER.toLowerCase()]: wallet, [STATEMENT_PROOF_HEADER.toLowerCase()]: `${time}.${sig}` };
}
const req = (headers = {}) => ({ headers });

// ---- module half -------------------------------------------------------------------
{
  const reads = [];
  const auditDeps = {
    payerAuditRows: (wallet) => { reads.push(wallet); return { rows: [], matched: 0, totals: { calls: 0, paidUsd: 0 }, byTool: [], byDay: [] }; },
    receiptsForSettlements: async () => new Map(), refresh: async () => {}, refundRefresh: async () => {}, refundsForPayer: () => [],
  };
  const views = { a402_ck_one: { keyId: "aaaaaaaaaaaa", rows: [], more: false }, a402_ck_two: { keyId: "bbbbbbbbbbbb", rows: [], more: false } };
  const credits = { spendView: async (k) => views[k] || null };
  const store = createMemoryLimits();
  const counted = [];
  const replica = (s = store, tap = null) => {
    // A fixed clock in the middle of a minute: no read here crosses a window's end.
    const lim = createIdentityReadLimit("stmt-test", { perMin: 3, perHour: 5, store: s, now: () => Date.parse("2026-12-16T10:30:30Z") });
    return createSpendStatement({ credits, host: HOST, iss: "https://limits.example", signer: () => keys.signer, auditDeps, proofStore: s, limit: (subject) => { if (tap) tap.push(subject); return lim.check(subject); } });
  };
  const A = replica(store, counted), B = replica(store, counted);
  const alice = privateKeyToAccount(generatePrivateKey()), bob = privateKeyToAccount(generatePrivateKey());

  // A proof spent on one replica is refused on the other.
  const p1 = await proofHeaders(alice);
  const first = await A.answer(req(p1));
  const replay = await B.answer(req(p1));
  ok(first.status === 200 && replay.status === 401 && /already used/.test(replay.body.error), `a proof spent on one replica is refused on the other (${first.status}, then ${replay.status})`);
  // Forged proofs naming alice spend nothing of her bound.
  for (let i = 0; i < 6; i++) await B.answer(req(await proofHeaders(bob, { wallet: alice.address })));
  ok(!counted.some((s) => s !== `wallet:${alice.address.toLowerCase()}`) && counted.length === 1, `a proof that does not recover to the wallet it names is never counted (${counted.length} counted)`);
  // alice: 1 read so far; two more across replicas are under the minute bound of 3.
  const s2 = (await B.answer(req(await proofHeaders(alice)))).status;
  const s3 = (await A.answer(req(await proofHeaders(alice)))).status;
  ok(s2 === 200 && s3 === 200, `CONTROL: the owner's own reads under the bound are served on either replica (${s2}, ${s3})`);
  const over = await B.answer(req(await proofHeaders(alice)));
  const ra = Number(over.headers?.["Retry-After"]);
  ok(over.status === 429 && over.body.reason === "rate_limited" && ra >= 1 && ra <= 60 && over.body.retryAfterSeconds === ra, `past the minute bound, the account is refused 429 with Retry-After ${ra} (${over.status})`);
  ok(reads.filter((w) => w === alice.address.toLowerCase()).length === 3, `a refused read never reads the ledger (${reads.length} ledger reads)`);
  const bobOk = await A.answer(req(await proofHeaders(bob)));
  ok(bobOk.status === 200 && bobOk.body.report.wallet === bob.address.toLowerCase(), `CONTROL: another wallet is served while the first is refused (${bobOk.status})`);
  // Credits keys: counted by the key the store recognized.
  for (let i = 0; i < 5; i++) await A.answer(req({ authorization: "Bearer a402_ck_unknown" }));
  ok(!counted.some((s) => s.startsWith("credits:") && !/^credits:(aaaaaaaaaaaa|bbbbbbbbbbbb)$/.test(s)), "an unknown credits key is never counted");
  const c = [];
  for (let i = 0; i < 4; i++) c.push((await (i % 2 ? B : A).answer(req({ authorization: "Bearer a402_ck_one" }))).status);
  ok(JSON.stringify(c) === JSON.stringify([200, 200, 200, 429]), `a credits key read from both replicas is refused past the bound (${c.join(",")})`);
  ok((await B.answer(req({ authorization: "Bearer a402_ck_two" }))).status === 200, "CONTROL: another credits key is served");
  // The stored keys are digests of the account, never the account.
  ok(identityTag("stmt-test", `wallet:${alice.address.toLowerCase()}`).length === 40 && !identityTag("x", "wallet:0xabc").includes("0xabc"), "an account is counted under a digest, never by name");

  // A store that does not answer: this process's own count bounds the account.
  const dead = { counterAdd: async () => ({ ok: false, error: "down" }) };
  const lim = createIdentityReadLimit("stmt-dead", { perMin: 2, perHour: 10, store: dead });
  const seq3 = [await lim.check("wallet:0x1"), await lim.check("wallet:0x1"), await lim.check("wallet:0x1"), await lim.check("wallet:0x2")];
  ok(!seq3[0].limited && !seq3[1].limited && seq3[2].limited && !seq3[3].limited && seq3[0].shared === false, `with the store down, the process's own count bounds one account (${seq3.map((r) => (r.limited ? "429" : "200")).join(",")}) and another is served`);
  // The hour bound ends at its hour: Retry-After is the time left in it.
  const clock = { t: Date.parse("2026-12-16T10:59:00Z") };
  const hourLim = createIdentityReadLimit("stmt-hour", { perMin: 100, perHour: 2, store: createMemoryLimits(), now: () => clock.t });
  await hourLim.check("wallet:0x9"); await hourLim.check("wallet:0x9");
  const h = await hourLim.check("wallet:0x9");
  ok(h.limited && h.retryAfterSeconds === 60, `past the hour bound, Retry-After is what is left of the hour (${h.retryAfterSeconds}s)`);
  clock.t += 61_000;
  ok(!(await hourLim.check("wallet:0x9")).limited, "the next hour serves the account again");
}

// ---- booted half: two servers on one Redis -----------------------------------------
if (!process.env.REDIS_URL) {
  if (process.env.CI) { ok(false, "REDIS_URL is not set under CI: the booted half needs a real Redis"); }
  else console.log("# booted half skipped: set REDIS_URL=redis://127.0.0.1:<port> to run it against a local redis-server");
} else {
  const BASE = `https://${HOST}`;
  // Paid mode: the statement is signed with the receipt key, which a free-mode server does not load.
  const env = {
    ...KEY_ENV, BASE_URL: BASE, POSTHOG_API_KEY: "",
    REDIS_URL: process.env.REDIS_URL,
    SHARED_LIMITS_PREFIX: `stmtlim-${process.pid}-${randomBytes(4).toString("hex")}`,
  };
  const [a, b] = await Promise.all([bootPaidServer({ label: "stmt-limits-a", env }), bootPaidServer({ label: "stmt-limits-b", env })]);
  try {
    const get = async (srv, headers) => { const r = await fetch(`${srv.url}${SPEND_STATEMENT_PATH}`, { headers }); return { status: r.status, retryAfter: r.headers.get("retry-after"), body: await r.json().catch(() => null) }; };
    const carol = privateKeyToAccount(generatePrivateKey()), dave = privateKeyToAccount(generatePrivateKey());
    // The minute window is wall-clock: start the run with most of a minute
    // left, so every read below lands in one window.
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 40_000) await new Promise((r) => setTimeout(r, left + 500));
    const p = await proofHeaders(carol);
    const r1 = await get(a, p), r2 = await get(b, p);
    ok(r1.status === 200 && r2.status === 401 && /already used/.test(r2.body?.error || ""), `a proof spent on server A is refused on server B (${r1.status}, then ${r2.status})`);
    const statuses = [];
    for (let i = 0; i < SPEND_STATEMENT_ACCOUNT_PER_MIN - 1; i++) statuses.push((await get(i % 2 ? a : b, await proofHeaders(carol))).status);
    ok(statuses.every((s) => s === 200), `CONTROL: the owner's reads under the bound are served across both servers (${statuses.join(",")})`);
    const over = await get(b, await proofHeaders(carol));
    ok(over.status === 429 && Number(over.retryAfter) >= 1 && Number(over.retryAfter) <= 60 && over.body?.reason === "rate_limited", `one wallet read ${SPEND_STATEMENT_ACCOUNT_PER_MIN} times across two servers is refused on the next (${over.status}, Retry-After ${over.retryAfter})`);
    const overA = await get(a, await proofHeaders(carol));
    ok(overA.status === 429, `and on the other server too (${overA.status})`);
    const d1 = await get(a, await proofHeaders(dave)), d2 = await get(b, await proofHeaders(dave));
    ok(d1.status === 200 && d2.status === 200 && d2.body?.report?.wallet === dave.address.toLowerCase(), `CONTROL: another wallet from the same address is served on both (${d1.status}, ${d2.status})`);
  } finally {
    await Promise.all([a, b].map((s) => s.stop().catch(() => {})));
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
