// H-01/H-03: one lever halts every signing path, and the daily ceiling survives
// a restart.
//
// Both halves run their CONTROL FIRST. A guard that only ever refuses would pass
// while proving nothing, and a persistence test whose ceiling never refuses in
// the first place proves nothing either.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js"; // file backends: never the caller's database or Redis
import { readFileSync, readdirSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// A hang in this file once cost a CI lane 59 minutes before the job timed out.
// Fail fast instead: if the suite has not finished in 60 s something is stuck,
// and a stuck test should say so rather than burn a runner.
const watchdog = setTimeout(() => {
  console.error("FAIL - test-signing-halt did not finish within 60s (something is blocking)");
  process.exit(1);
}, 60_000);
watchdog.unref();

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ── H-01: the halt ──────────────────────────────────────────────────────────
const { signingHalted, assertSigningAllowed } = await import("../src/signing-halt.js");
const halted = (v) => { process.env.SIGNING_HALTED = v; return signingHalted(); };

ok(halted("") === false, "control: unset permits signing");
ok(halted("off") === false, "explicit off permits signing");
ok(halted("false") === false, "false permits signing");
ok(halted("0") === false, "0 permits signing");

ok(halted("1") === true, "1 halts");
ok(halted("true") === true, "true halts");
ok(halted("  ON  ") === true, "whitespace and case tolerated");
// The property that matters most: a typo must stop spending, not permit it.
ok(halted("disabled") === true, "a MALFORMED value HALTS - fails closed, never open");
ok(halted("no-really-off") === true, "an almost-off value halts");

process.env.SIGNING_HALTED = "1";
const { runAsRouteCall } = await import("../src/not-charged.js");
try { runAsRouteCall(() => assertSigningAllowed("a test payment")); ok(false, "halted state throws"); }
catch (e) {
  // 503 and not 4xx: a halt is our configuration, not the caller's error, and a
  // status >= 400 already cancels settlement so nobody pays to meet it.
  ok(e.statusCode === 503, `the refusal is 503, not ${e.statusCode}`);
  ok(/not attempted/i.test(e.message) && / Nothing was charged\. Try again later/.test(e.message),
    "the refusal states nothing was charged");
}
process.env.SIGNING_HALTED = "";
try { assertSigningAllowed("x"); ok(true, "permitted state does not throw"); }
catch { ok(false, "permitted state does not throw"); }

// EVERY signing path is on one list (scripts/lib/signing-paths.js) and reads the
// halt in its own body: a key loaded or a signature made anywhere else in the
// served code, or once more in a listed file, fails here rather than shipping
// unguarded. Sample code a page prints is text, not a call (codeOnly).
const { SIGNING_PATHS, SIGNING_CALL_RE } = await import("./lib/signing-paths.js");
const { codeOnly } = await import("./lib/wall-clock-timing.js");
const ROOT = new URL("../", import.meta.url);
const callsIn = (code) => { const n = {}; for (const m of codeOnly(code).matchAll(SIGNING_CALL_RE)) if (!m[1]) n[m[2]] = (n[m[2]] || 0) + 1; return n; };
const served = [];
const walk = (d) => {
  for (const e of readdirSync(new URL(d, ROOT), { withFileTypes: true })) {
    if (e.name === "node_modules" || e.name.startsWith(".")) continue;
    if (e.isDirectory()) walk(`${d}${e.name}/`);
    else if (/\.(?:m?js|cjs)$/.test(e.name) && !/^test/.test(e.name)) served.push(`${d}${e.name}`);
  }
};
for (const d of ["src/", "facilitator/", "services/", "worker/", "workers/"]) walk(d);
const sorted = (o) => JSON.stringify(Object.entries(o || {}).sort());
const offList = [];
for (const f of served) {
  const found = callsIn(readFileSync(new URL(f, ROOT), "utf8"));
  if (sorted(found) !== sorted(SIGNING_PATHS[f]?.calls)) offList.push(`${f} ${sorted(found)}`);
}
ok(served.length > 400 && offList.length === 0, `every key loaded and signature made in ${served.length} served files is on the list${offList.length ? `; add its check, then its row in scripts/lib/signing-paths.js: ${offList.join(" | ")}` : ""}`);
ok(Object.keys(SIGNING_PATHS).every((f) => served.includes(f)), "and the list names no file that is gone");
ok(sorted(callsIn("import { privateKeyToAccount } from 'viem/accounts';\nconst a = privateKeyToAccount(k); await a.signTransaction(t);")) === sorted({ privateKeyToAccount: 1, signTransaction: 1 })
  && sorted(callsIn("const page = `const a = privateKeyToAccount(process.env.KEY)`; // a.signMessage(x)")) === "[]", "control: the reader finds a new signer, and not sample code or a comment");
const READS_HALT = /\b(?:assertSigningAllowed|signingHalted)\(/;
/** The body of the first function or method named `name`: braces matched from its opening brace. */
function bodyOf(src, name) {
  const m = new RegExp(`(?:function\\s+${name}|(?<![\\w$.])${name})\\s*\\(`).exec(src);
  if (!m) return null;
  // The parameter list may hold default objects: skip to the brace after its closing parenthesis.
  let i = m.index + m[0].length, depth = 1;
  for (; i < src.length && depth; i++) { if (src[i] === "(") depth++; else if (src[i] === ")") depth--; }
  const open = src.indexOf("{", i);
  if (open < 0) return null;
  depth = 0;
  for (let j = open; j < src.length; j++) {
    if (src[j] === "{") depth++;
    else if (src[j] === "}" && --depth === 0) return src.slice(open, j + 1);
  }
  return null;
}
for (const [f, row] of Object.entries(SIGNING_PATHS)) {
  const src = readFileSync(new URL(f, ROOT), "utf8");
  ok(Boolean(row.none) !== Array.isArray(row.guards), `${f} either reads the halt or says why it need not`);
  for (const n of row.guards || []) {
    const body = bodyOf(src, n);
    ok(body && READS_HALT.test(body), `${f} ${n}() consults the halt in its own body`);
  }
}
// The Stellar facilitator's stop is in its two routes.
{
  const src = readFileSync(new URL("facilitator/index.js", ROOT), "utf8");
  for (const r of ["/verify", "/settle"]) {
    const at = src.indexOf(`app.post("${r}"`);
    const route = src.slice(at, src.indexOf("\napp.", at + 10));
    ok(at > 0 && READS_HALT.test(route) && route.indexOf("signingHalted(") < route.indexOf("withTimeout(") , `facilitator ${r} reads the halt before it asks the signer`);
  }
  // Each service holds its own copy of the rule (they install alone): same answers.
  const copies = [(await import("../facilitator/access-policy.js")).signingHalted, (await import("../services/lightning-wallet/app.js")).signingHalted];
  for (const v of ["", "off", "0", "false", "no", " OFF ", "1", "true", "disabled"]) ok(copies.every((h) => h({ SIGNING_HALTED: v }) === halted(v)), `both services read SIGNING_HALTED=${JSON.stringify(v)} as this server does`);
  delete process.env.SIGNING_HALTED;
}

// Driven: what each of the payers this stop did not reach before does now.
{
  const KEY = `0x${"11".repeat(32)}`;
  const relayer = (await import("../src/robinhood-relayer.js")).createOwnRelayerClient({ key: KEY, network: "eip155:4663", asset: `0x${"aa".repeat(20)}`, payTo: `0x${"bb".repeat(20)}`, rpcUrl: "http://127.0.0.1:9", screen: () => "clear", log: () => {} });
  const ink = (await import("../src/robinhood-relayer.js")).createOwnRelayerClient({ key: KEY, network: "eip155:57073", asset: `0x${"aa".repeat(20)}`, payTo: `0x${"bb".repeat(20)}`, rpcUrl: "http://127.0.0.1:9", screen: () => "clear", log: () => {} });
  process.env.SIGNING_HALTED = "1";
  for (const [n, r] of [["Robinhood Chain", relayer], ["Ink", ink]]) {
    const v = await r.verify({}, {}), s = await r.settle({}, {});
    ok(v.isValid === false && v.invalidReason === "own_relayer_halted" && s.success === false && s.errorReason === "own_relayer_halted" && s.nothingSent === true && s.transaction === "", `halted: the ${n} relayer refuses before the run and at settle, saying nothing was sent`);
  }
  let asked = 0;
  const settler = (await import("../src/referral-settle.js")).createReferralSettler({ facilitatorUrl: "https://fac.example", signerKey: KEY, signVerify: false, fetchImpl: async () => { asked++; return Response.json({ isValid: true, success: true, transaction: `0x${"cd".repeat(32)}` }); } });
  const rv = await settler.verify({}, {}), rs = await settler.settle({}, {});
  ok(asked === 0 && [rv, rs].every((r) => r.ok === false && r.side === "ours" && r.reason === "signing_halted" && r.ownFault === false && r.inDoubt === false && r.retryable === true), "halted: no referral request is signed or sent, and it reads as our own pause, not the buyer's fault");
  const remote = (await import("../src/lightning-wallet-remote.js")).createRemoteLightningWallet({ url: "http://127.0.0.1:9", secret: "s".repeat(40), network: "regtest", fetchImpl: async () => { asked++; throw new Error("asked"); } });
  ok((await remote.send.payInvoice({ invoice: "lnbcrt1" })).status === "failed" && asked === 0, "halted: the wallet service is not asked to pay, and the answer is the one that says nothing was sent");
  let claimed = 0;
  const { sendLightningRefund } = await import("../src/lightning-refunds.js");
  const { encodeBolt11 } = await import("../src/bolt11.js");
  const inv = { paymentHash: "ab".repeat(32), sats: 30, refundInvoice: encodeBolt11({ network: "regtest", amountMsat: 30_000n, paymentHash: "cd".repeat(32), description: "r", expirySeconds: 172_800, privateKey: Buffer.alloc(32, 7) }) };
  const send = () => sendLightningRefund({ id: 1 }, { store: { get: async () => inv }, wallet: { payInvoice: async () => ({ status: "paid", id: "x" }) }, listRefunds: () => [{ id: 1, network: "lightning", evidence: inv.paymentHash }], claimRefundForSend: async () => { claimed++; return true; }, markRefundPaid: async () => true, releaseStuckSend: async () => true });
  const held = await send();
  ok(held.status === 503 && held.body.nothingSent === true && claimed === 0, `halted: a Lightning refund is not claimed or sent (${held.status})`);
  // Controls: the same calls with the stop off.
  process.env.SIGNING_HALTED = "off";
  ok((await relayer.settle({}, {})).errorReason === "own_relayer_refused" && (await settler.verify({}, {})).ok === true && asked === 1 && (await send()).status === 200 && claimed === 1, "control: with the stop off each of them acts as before");
  delete process.env.SIGNING_HALTED;
  // Our own Stellar facilitator is not asked; an outside one still is.
  const { isOwnStellarFacilitator } = await import("../src/payments.js");
  ok(isOwnStellarFacilitator("https://fac.own.example/x402") && !isOwnStellarFacilitator("https://channels.openzeppelin.com/x402"), "a Stellar facilitator at any address but the public one is ours");
  const pay = readFileSync(new URL("src/payments.js", ROOT), "utf8");
  ok(/const stellarHalted = \(\) => signingHalted\(\) && isOwnStellarFacilitator\(stellarFacilitatorUrl\);/.test(pay) && /async verify\(paymentPayload, paymentRequirements\) \{\s*if \(!stellarHalted\(\)\) return super\.verify/.test(pay) && /primary: async \(\) => \(stellarHalted\(\)/.test(pay), "and the Stellar client reads the halt at verify and at settle");
  const ops = readFileSync(new URL("src/server/operator-index.js", ROOT), "utf8");
  const route = ops.slice(ops.indexOf('app.post("/__operator/refunds/update"'), ops.indexOf('app.get("/__operator/refunds/dormant.json"'));
  ok(/if \(action === "claim" && signingHalted\(\)\) return res\.status\(503\)/.test(route) && route.indexOf("signingHalted()") < route.indexOf("await refundRowUpdate("), "a repayment is not claimed while halted, so the refund run signs none");
}

// ── H-03: the ceiling survives a restart ────────────────────────────────────
const dir = mkdtempSync(join(tmpdir(), "spendguard-"));
process.env.WALLET_DAILY_LEDGER_FILE = join(dir, "wallet-daily-spend.json");
process.env.SOR_WALLET_DAILY_MAX_USD = "1.00";

const g1 = await import("../src/external-spend-guard.js?boot=1");
const h = g1.maySpend("0xpayer-a", 0.90, { chain: "base" });
ok(h && h.ok !== false, "control: a first spend under the cap is permitted");
g1.noteSpend("0xpayer-a", 0.90, { chain: "base" });
const refused = g1.maySpend("0xpayer-b", 0.90, { chain: "base" });
ok(refused?.ok === false, "control: the chain ceiling refuses once the day is spent");

await new Promise((r) => setTimeout(r, 2400));
ok(existsSync(process.env.WALLET_DAILY_LEDGER_FILE), "the chain ledger reached disk");

// A fresh module instance IS a restart.
const g2 = await import("../src/external-spend-guard.js?boot=2");
const after = g2.maySpend("0xpayer-c", 0.90, { chain: "base" });
ok(after?.ok === false, "after a RESTART the day is still spent - the ceiling did not reset");

// ── H-02: every signed payment leaves a per-payment record ──────────────────
{
  const dir2 = mkdtempSync(join(tmpdir(), "outbound-"));
  process.env.OUTBOUND_LEDGER_FILE = join(dir2, "outbound-spend.ndjson");
  const { recordOutbound } = await import("../src/outbound-ledger.js");

  recordOutbound({ chain: "base", payTo: "0xdead", amountAtomic: "1000", asset: "0xusdc",
                   usd: 0.001, slug: "route-execute", origin: "https://seller.example/x?key=SHOULD_NOT_APPEAR",
                   result: "delivered", tx: "0xabc" });
  // The branch that previously recorded nothing at all.
  recordOutbound({ chain: "base", payTo: "0xdead", amountAtomic: "1000",
                   usd: 0.001, slug: "route-execute", origin: "seller.example", result: "undelivered" });

  const raw = readFileSync(process.env.OUTBOUND_LEDGER_FILE, "utf8");
  const rows = raw.trim().split("\n").map((l) => JSON.parse(l));
  ok(rows.length === 2, `both payments recorded (${rows.length})`);
  ok(rows[1].result === "undelivered", "an UNDELIVERED payment is recorded - the money still left");
  ok(rows.every((r) => r.chain && r.payTo && r.amountAtomic && r.at), "every row carries when/chain/destination/amount");
  // A full URL can carry a secret in its query; only the host is kept.
  ok(!raw.includes("SHOULD_NOT_APPEAR") && rows[0].origin === "seller.example",
    "the origin is reduced to a host - a query string never reaches the ledger");
  for (const bad of ["signature", "privatekey", "authorization", "payment-signature", "mnemonic"]) {
    ok(!raw.toLowerCase().includes(bad), `no "${bad}" in the ledger`);
  }

  // Bookkeeping must never throw into a payment path that already committed.
  //
  // The unwritable path is a file used as a directory, which fails ENOTDIR
  // immediately on every platform. An earlier version used /proc/nonexistent:
  // macOS has no /proc so it returned at once, while on Linux the recursive
  // mkdir into procfs BLOCKED, and this test hung a CI lane for 59 minutes
  // before the job timed out. Never reach for a kernel filesystem to get a
  // predictable failure.
  const blocker = join(dir2, "not-a-directory");
  writeFileSync(blocker, "x");
  process.env.OUTBOUND_LEDGER_FILE = join(blocker, "x.ndjson");
  const { recordOutbound: r2 } = await import("../src/outbound-ledger.js?fresh=1");
  try { r2({ chain: "base", payTo: "0x1", amountAtomic: "1", result: "delivered" }); ok(true, "an unwritable ledger does not throw into the payment path"); }
  catch { ok(false, "an unwritable ledger does not throw into the payment path"); }

  // Pinned from source: all three outcome branches record.
  const buyer = readFileSync(new URL("../src/x402-buyer.js", import.meta.url), "utf8");
  // Delivered and undelivered only. A refusal the CHAIN proved unpaid releases
  // the hold - no value moved - so recording it in a SPEND ledger would
  // overstate what the wallet actually paid; noteSellerRefusal already tracks
  // it. The first cut recorded it and that was a counting error, not a gap.
  for (const r of ["delivered", "undelivered"]) {
    ok(new RegExp(`result: "${r}"`).test(buyer), `payX402 records the "${r}" outcome`);
  }
  ok(!/result: "refused"/.test(buyer),
    "a chain-proven refusal is NOT recorded as spend - no value moved");
}

// ── H-05: one request may not cause unbounded signatures ────────────────────
{
  const src = readFileSync(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
  ok(/MAX_PAID_ATTEMPTS/.test(src), "route-execute bounds paid attempts per request");
  ok(/__paidAttempts >= MAX_PAID_ATTEMPTS/.test(src), "the bound is checked BEFORE the pay call");
  ok(/__paidAttempts\+\+/.test(src), "only a signed attempt increments the counter");
  // The counter must be incremented at the pay site, not at the top of the loop,
  // or a candidate skipped at resolution would consume the budget.
  // The increment must be gated on payX402's own `committed` stamp, not placed
  // before the call: a pre-payment failure (unreachable seller, SSRF refusal,
  // over cap) signed nothing, and counting it would let two cheap misses starve
  // a legitimate retry. The first cut of this patch got that wrong and
  // test-route-execute caught it.
  ok(/if \(spentMaybe \|\| unanswered\) __paidAttempts\+\+/.test(src),
    "only a COMMITTED payment increments the counter (pre-payment failures are free)");
  ok(!/__paidAttempts\+\+[\s\S]{0,200}?paid = await payExternal/.test(src),
    "the counter is not incremented before the pay call");
  ok(/n >= 1 && n <= 10 \? n : 1/.test(src), "a malformed SOR_MAX_PAID_ATTEMPTS reads as 1, never unlimited");
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
