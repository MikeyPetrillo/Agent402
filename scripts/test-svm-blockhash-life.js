// What a Solana payment has left is read from the cluster's own list of recent
// blockhashes (src/svm-blockhash-life.js), not assumed:
//   - a blockhash's place in the list and the slot time give its expiry;
//   - the run's window ends inside it (src/rail-validity.js), where the fixed
//     45 s gave a run longer than the payment lived once slots got faster;
//   - the outside-seller leg of the router ends inside it too;
//   - a quick call on a nearly spent payment still runs;
//   - nothing waits for a read, reads are paced, and a list that does not
//     answer, a newer blockhash and a durable nonce fall back as before.
// Offline: the chain is a stand-in with the figures measured on 2026-12-17.
import "./lib/offline-stores.js";
import { serverSource } from "./lib/server-source.js";
import { randomBytes } from "node:crypto";
import { base58Encode } from "../src/svm-payer.js";
import { createSvmBlockhashLife, parseRecentBlockhashes, noteSvmPayment, svmPaymentExpiresAt, svmBlockhashLifeStatus, BLOCKHASH_LIFE_BLOCKS } from "../src/svm-blockhash-life.js";
import { createRailValidityGuard, railPaymentLife, SVM_BLOCKHASH_LIFE_SECONDS, RAIL_SETTLE_ALLOWANCE_SECONDS } from "../src/rail-validity.js";
import { runWindowEndsAt } from "../src/evm-validity.js";
import { runWindowCeilingMs } from "../src/run-window-ceiling.js";
import { svmLegBudgetMs, SVM_BUDGET_MS_DEFAULT } from "../src/tools/route-execute.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- a cluster: a new blockhash every slot, the last 150 held -----------------
const SLOT_S = 60 / 282; // 2026-12-17: 282 slots a minute over ten samples, one of them 332
const chain = Array.from({ length: 400 }, () => randomBytes(32)); // index = slot
const T0 = 1_800_000_000_000;
let clock = T0;
const slotAt = (t) => 200 + Math.floor((t - T0) / 1000 / SLOT_S);
const sysvarAt = (slot) => {
  const held = Array.from({ length: BLOCKHASH_LIFE_BLOCKS }, (_, i) => chain[slot - i]);
  const d = Buffer.alloc(8 + 40 * held.length);
  d.writeBigUInt64LE(BigInt(held.length), 0);
  held.forEach((h, i) => h.copy(d, 8 + 40 * i));
  return d.toString("base64");
};
const asked = [];
let down = false;
const rpc = async (method) => {
  asked.push(method);
  if (down) throw new Error("no answer");
  return method === "getAccountInfo" ? { value: { data: [sysvarAt(slotAt(clock)), "base64"] } } : [{ numSlots: 332, samplePeriodSecs: 60 }, ...Array.from({ length: 9 }, () => ({ numSlots: 276.4, samplePeriodSecs: 60 }))];
};
// A wire transaction: one signature, a header, keys, the blockhash, one instruction.
const tx = (blockhash, { nonce = false } = {}) => Buffer.concat([
  Buffer.from([1]), Buffer.alloc(64), Buffer.from([1, 0, 1, 2]), randomBytes(32), nonce ? Buffer.alloc(32) : randomBytes(32), blockhash,
  Buffer.from(nonce ? [1, 1, 0, 4, 4, 0, 0, 0] : [1, 1, 0, 1, 9]),
]).toString("base64");
const pay = (blockhash, opts) => ({ x402Version: 2, accepted: { scheme: "exact", network: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp" }, payload: { transaction: tx(blockhash, opts) } });
const header = (p) => ({ headers: { "payment-signature": Buffer.from(JSON.stringify(p)).toString("base64") }, header(n) { return this.headers[String(n).toLowerCase()]; }, __a402ArrivedAt: clock });

const list = parseRecentBlockhashes(sysvarAt(200));
ok(list?.length === 150 && list[0] === base58Encode(chain[200]) && list[149] === base58Encode(chain[51]), "the account's layout reads as 150 blockhashes, newest first");
ok(parseRecentBlockhashes("") === null && parseRecentBlockhashes(Buffer.alloc(40).toString("base64")) === null && parseRecentBlockhashes(null) === null, "anything else reads as no list");

// ---- the reading ------------------------------------------------------------------
const life = createSvmBlockhashLife({ rpc, now: () => clock, gapMs: 0 });
const fresh = pay(chain[199]); // signed one slot ago, as a stock client does
ok(life.expiresAt(fresh) === null && asked.length === 0, "before any read the answer is none: the caller keeps its fixed figure");
life.note(fresh);
await life._settled();
const real = T0 + (199 + BLOCKHASH_LIFE_BLOCKS - 200) * SLOT_S * 1000; // the slot that drops it
const got = life.expiresAt(fresh);
ok(Math.abs(got - real) <= SLOT_S * 2000, `a blockhash one slot old has ${((got - T0) / 1000).toFixed(1)} s left, the chain's own figure (${((real - T0) / 1000).toFixed(1)} s), not ${SVM_BLOCKHASH_LIFE_SECONDS}`);
const aged = pay(chain[100]);
const before = asked.length;
life.note(aged);
ok(Math.abs(life.expiresAt(aged) - (T0 + 50 * SLOT_S * 1000)) <= SLOT_S * 2000 && asked.length === before, "one signed a hundred slots earlier is in the same list: its shorter life is known with no new read");
clock += 10_000;
ok(life.expiresAt(fresh) === got, "time passing does not move an expiry already read");

// ---- never in the way ---------------------------------------------------------------
ok(life.expiresAt(pay(chain[slotAt(clock)])) === null, "a blockhash newer than the list is not guessed at");
ok(life.expiresAt(pay(chain[199], { nonce: true })) === null, "a durable nonce has no clock: none");
const evm = { x402Version: 2, accepted: { network: "eip155:8453" }, payload: {} };
const n0 = asked.length;
life.note(evm); life.note(null); life.note({ accepted: { network: "solana:x" }, payload: { transaction: "AQAB" } }); life.note(pay(chain[199], { nonce: true }));
ok(asked.length === n0, "an EVM payment, an unreadable one and a durable nonce ask the chain nothing");
{
  let reads = 0, release;
  const held = new Promise((r) => { release = r; });
  const paced = createSvmBlockhashLife({ rpc: async (m) => { if (m === "getAccountInfo") reads++; await held; return rpc(m); }, gapMs: 1 });
  for (let i = 0; i < 200; i++) paced.note(pay(randomBytes(32)));
  ok(reads === 1, "two hundred payments at once start one read, and each returns without waiting for it");
  release();
  await paced._settled();
  ok(reads === 2, "and one more after it, for those signed since");
}
{
  down = true;
  const off = createSvmBlockhashLife({ rpc, now: () => clock, gapMs: 0 });
  off.note(fresh); await off._settled();
  ok(off.expiresAt(fresh) === null && off.status().failed === 1, "an endpoint that does not answer leaves the fixed figure, and is counted");
  down = false;
  const odd = createSvmBlockhashLife({ rpc: async (m) => (m === "getAccountInfo" ? rpc(m) : [{ numSlots: 0, samplePeriodSecs: 60 }]), now: () => clock, gapMs: 0 });
  odd.note(fresh); await odd._settled();
  ok(odd.expiresAt(fresh) === null, "a slot time that does not read is never acted on");
}
process.env.X402_SYNC_ON_START = "false";
ok((noteSvmPayment(header(fresh)), svmPaymentExpiresAt(fresh)) === null && svmBlockhashLifeStatus().reads === 0, "a boot told to make no reads makes none");

// The server starts the read where it stamps a request's arrival, once.
{
  const server = serverSource();
  ok((server.match(/noteSvmPayment\(req\)/g) || []).length === 1 && /if \(!req\.__a402ArrivedAt\) \{ req\.__a402ArrivedAt = Date\.now\(\); noteSvmPayment\(req\); \}/.test(server), "the server starts it at the request's arrival");
}

// ---- the window a run gets ------------------------------------------------------------
clock = T0;
const guardWith = (svmExpiresAt) => createRailValidityGuard({ answer: async (_r, body) => ({ status: 402, body }), refusal: (a, t) => Object.assign(new Error(t), { statusCode: 402, body: a.body }), log: () => {}, now: () => clock,
  lifeOf: (req, slug) => railPaymentLife(req, slug, { nowMs: clock, svmExpiresAt }) });
const windowed = async (p, reader) => { const req = header(p); await guardWith(reader)(req, "crypto-price"); return { req, runMs: runWindowCeilingMs(req, { nowMs: clock }) }; };
const asRead = await windowed(fresh, life.expiresAt), asFixed = await windowed(fresh, () => null);
const leftMs = real - T0;
ok(asRead.runMs < leftMs && asRead.runMs > leftMs - 8_000, `a run ends ${((leftMs - asRead.runMs) / 1000).toFixed(1)} s before the payment dies (${(asRead.runMs / 1000).toFixed(1)} s of run)`);
ok(asFixed.runMs > leftMs && runWindowEndsAt(asFixed.req) === T0 + (SVM_BLOCKHASH_LIFE_SECONDS - RAIL_SETTLE_ALLOWANCE_SECONDS) * 1000, `control: the fixed figure let it run ${(asFixed.runMs / 1000).toFixed(1)} s, past the payment's end; it stands only when nothing was read`);
ok(svmLegBudgetMs(asRead.req, { nowMs: clock, env: {} }) < leftMs && svmLegBudgetMs({}, { env: {} }) === SVM_BUDGET_MS_DEFAULT && SVM_BUDGET_MS_DEFAULT > leftMs, "the router's outside purchase ends inside the payment too, where its own default did not");
const nearlySpent = await windowed(pay(chain[200 - 145]), life.expiresAt);
ok(nearlySpent.runMs === 5_000, "a payment with a second left still gets a quick call's run: it may land, and is refused no more than before");
{
  const { sellerWindowEndsAt, evmSellerSignBy, sellerSettleableMs, EVM_SELLER_ALLOWANCE_MS } = await import("../src/evm-validity.js");
  const r = nearlySpent.req, at = { nowMs: clock };
  ok(svmLegBudgetMs(r, { nowMs: clock, env: {} }) === 0 && sellerSettleableMs(r, at) < EVM_SELLER_ALLOWANCE_MS && evmSellerSignBy(r, at) < clock, `and pays no seller: its budget for one ends with the payment, not with that minimum (${svmLegBudgetMs(r, { nowMs: clock, env: {} })} ms)`);
  ok(sellerWindowEndsAt(asRead.req) === runWindowEndsAt(asRead.req) && sellerWindowEndsAt({}) === null, "control: a payment with its life ahead pays a seller up to its run's own window");
}
let refused = null;
try { await guardWith(life.expiresAt)(header(fresh), "research"); } catch (e) { refused = e; }
ok(refused?.statusCode === 402 && refused.body.charged === false && refused.body.paymentRemainingSeconds === Math.floor((got - T0) / 1000), "a report is refused before its run as before, and now names the true seconds left");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
