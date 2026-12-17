#!/usr/bin/env node
// POST /v1/judge/long-context on a booted PAID server: the wiring the kit
// suite (test-judge-long-context.js) cannot see.
//
//   - the 402 on Base asks exactly this body's quote (judgeLongQuote): upto
//     first at the ceiling, exact at the estimate, a small body the list price
//     on both and a long one more, and /v1/judge's 402 still asks its one list
//     price for any body it takes;
//   - an upto payment the SDK client signs at the ceiling settles the billed
//     tokens' price (the stub bills 1,000), under the ceiling, and the sale is
//     booked at that amount;
//   - a body past the global 100 KB parser is read (the route's own parser)
//     and quoted, never answered 413;
//   - an exact payment at the estimate is served and settled at it, the call
//     reaches the upstream once with TypeSafe's long-context header, and the
//     sale is booked at the estimate;
//   - decided again at settlement: a payment signed for a short body's quote,
//     sent with a long body, is answered 402 at the paywall, never verified,
//     settled or sent upstream;
//   - /api/pricing lists the route as quoted with its range.
// Offline: a stub facilitator and a stub TypeSafe endpoint; the cost table is
// the example table (placeholder numbers); no payment leaves the machine.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { bootServer } from "./lib/boot-server.js";
import { ownStoreEnv } from "./lib/own-stores.js";

const EXAMPLE = fileURLToPath(new URL("../docs/example-upstream-costs.json", import.meta.url));
process.env.UPSTREAM_COSTS_FILE = EXAMPLE;
delete process.env.UPSTREAM_COSTS_JSON;
process.env.TYPESAFE_API_KEY = "test-typesafe-key";
const { judgeLongQuote, judgeLongPriceUsd, LONG_CONTEXT_HEADER, JUDGE_PRICE_USD } = await import("../src/tools/judge-kit.js");

const PAYER = "0x00000000000000000000000000000000000000b4";
const TREASURY = "0x000000000000000000000000000000000000dEaD";
const BASE_NET = "eip155:8453";
const TMP = mkdtempSync(join(tmpdir(), "judge-long-paid-"));
const STORES = ownStoreEnv("judge-long-paid");
let pass = 0, srv = null, facilitator = null, upstream = null;
const serverLog = () => (srv?.log() || "").split("\n").filter((l) => l.trim()).slice(-60).map((l) => l.slice(0, 300));
const cleanup = () => { srv?.child.kill("SIGKILL"); facilitator?.close(); upstream?.close(); try { rmSync(TMP, { recursive: true, force: true }); } catch { /* gone */ } try { rmSync(dirname(STORES.CREDITS_DIR), { recursive: true, force: true }); } catch { /* gone */ } };
const fail = (m) => {
  console.error("FAIL:", m);
  if (serverLog().length) { console.error("--- server output (last lines) ---"); for (const l of serverLog()) console.error(l); }
  cleanup(); process.exit(1);
};
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const micro = (usd) => String(Math.round(usd * 1e6));

let verifies = 0, settles = 0, txn = 0;
const FAC_ADDR = "0x00000000000000000000000000000000000fAc01";
const settled = [];
facilitator = createServer((req, res) => {
  let body = ""; req.on("data", (c) => (body += c)); req.on("end", () => {
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    let b = {}; try { b = JSON.parse(body || "{}"); } catch { b = {}; }
    const payer = b?.paymentPayload?.payload?.authorization?.from || b?.paymentPayload?.payload?.permit2Authorization?.from || PAYER;
    if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }, { x402Version: 2, scheme: "upto", network: BASE_NET, extra: { facilitatorAddress: FAC_ADDR } }], extensions: [], signers: {} });
    if (req.url === "/verify") { verifies++; return reply(200, { isValid: true, payer }); }
    if (req.url === "/settle") { settles++; txn++; settled.push({ scheme: b?.paymentRequirements?.scheme, amount: b?.paymentRequirements?.amount }); return reply(200, { success: true, transaction: "0x" + txn.toString(16).padStart(64, "0"), network: BASE_NET, payer }); }
    return reply(404, {});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;
// TypeSafe's endpoint: answers every question with a noul and records the header.
const upstreamCalls = [];
upstream = createServer((req, res) => {
  let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => {
    let j = {}; try { j = JSON.parse(b); } catch { /* answered below */ }
    upstreamCalls.push({ longContext: req.headers[LONG_CONTEXT_HEADER.toLowerCase()] ?? null, stateChars: String(j.state || "").length });
    const answers = Object.fromEntries(Object.keys(j.questions || {}).map((id) => [id, { type: "noul", noul: 0.7 }]));
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ model: "jev-1.14.0", answers, usage: { input_tokens: 1000, output_tokens: 2 } }));
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UP_PORT = upstream.address().port;
const SALES_DB = join(TMP, "sales.db");

delete process.env.STATE_DATABASE_URL; delete process.env.REDIS_URL;
const booting = bootServer({
  stores: false,
  timeoutMs: 60_000,
  env: {
    ...STORES, FREE_MODE: "", NODE_ENV: "test",
    WALLET_ADDRESS: TREASURY, NETWORK: "base", PAYMENT_NETWORKS: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, PAYMENT_SETTLE_FALLBACK: "", CIRCLE_FACILITATOR_API_KEY: "", X402_UPTO_NETWORKS: BASE_NET, FIRST_CALL_ALLOWANCE: "", TRIAL_MODE: "", SOLVADOR_KEY: "", CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", PAYAI_FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`,
    NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
    OPENROUTER_API_KEY: "", OPENAI_API_KEY: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "",
    TYPESAFE_API_KEY: "test-typesafe-key", TYPESAFE_API_URL: `http://127.0.0.1:${UP_PORT}/v1/systemone`,
    UPSTREAM_COSTS_FILE: EXAMPLE, UPSTREAM_COSTS_JSON: "",
    SALES_LEDGER_DB: SALES_DB, POSTHOG_API_KEY: "",
    FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    SOLANA_LEADERBOARD: "off", LEADERBOARD_FIRST_REFRESH_DELAY_MS: "3600000", STATS_ALLOW_EPHEMERAL: "true",
  },
});

const post = (path, body, headers = {}) => fetch(`${B}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const decode402 = (res) => { const h = res.headers.get("payment-required"); try { return h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null; } catch { return null; } };
const quoteOf = async (path, body) => {
  const r = await post(path, body);
  const pr = decode402(r);
  const base = (pr?.accepts || []).find((a) => a.scheme === "exact" && a.network === BASE_NET && !a.extra?.verifyingContract) || null;
  const upto = (pr?.accepts || []).find((a) => a.scheme === "upto" && a.network === BASE_NET) || null;
  return { status: r.status, pr, base, upto };
};
const credential = (pr, accepted, nonce) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: pr.resource, accepted,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: PAYER, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce } },
})).toString("base64");
const saleByTx = (tx) => { const db = new Database(SALES_DB, { readonly: true }); try { return db.prepare("SELECT slug, price_usd FROM sales WHERE tx = ? ORDER BY id DESC LIMIT 1").get(tx); } finally { db.close(); } };
const waitFor = async (fn, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { try { const v = fn(); if (v) return v; } catch { /* not yet */ } await sleep(100); } return null; };
const LONG = "/v1/judge/long-context";
const q = { a: { type: "noul", instructions: "Does this describe a software defect?" } };
const body = (n) => ({ state: "d".repeat(n), questions: q });
let B = "";

try {
  srv = await booting.catch((e) => fail(`server did not boot: ${e.message}`));
  B = srv.url;
  ok((await fetch(`${B}/health`)).ok, "server booted (paid mode, stub facilitator, stub TypeSafe endpoint)");

  // 1. the 402 asks this body's quote: upto first at the ceiling, exact at the estimate
  for (const n of [40, 50_000, 300_000]) {
    const r = await quoteOf(LONG, body(n));
    const { usd, ceilingUsd } = judgeLongQuote(body(n));
    ok(r.status === 402 && r.base?.amount === micro(usd) && r.upto?.amount === micro(ceilingUsd) && r.pr.accepts[0].scheme === "upto",
      `${n} characters: upto is listed first at the ceiling $${ceilingUsd} (${r.upto?.amount}), the Base exact accept asks the estimate $${usd} (${r.base?.amount})`);
  }
  ok(judgeLongQuote(body(40)).usd === JUDGE_PRICE_USD && judgeLongQuote(body(40)).ceilingUsd === JUDGE_PRICE_USD && judgeLongQuote(body(300_000)).usd > JUDGE_PRICE_USD && judgeLongQuote(body(300_000)).ceilingUsd > judgeLongQuote(body(300_000)).usd, "control: the small body quotes the list price on both, the long one more, its ceiling over its estimate");

  // 1b. upto: the SDK client signs the ceiling; the run settles the billed tokens' price
  {
    const { x402Client } = await import("@x402/core/client");
    const { UptoEvmScheme } = await import("@x402/evm/upto/client");
    const { wrapFetchWithPayment } = await import("@x402/fetch");
    const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
    const account = privateKeyToAccount(generatePrivateKey());
    const signer = { ...account, readContract: async () => 10n ** 30n };
    const client = new x402Client((_v, accepts) => accepts.find((a) => a.scheme === "upto" && a.network === BASE_NET) || accepts[0]);
    client.register(BASE_NET, new UptoEvmScheme(signer));
    const long = body(300_000);
    const { ceilingUsd } = judgeLongQuote(long);
    const n0 = settled.length, u0 = upstreamCalls.length;
    const r = await wrapFetchWithPayment(fetch, client)(`${B}${LONG}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(long) });
    const j = await r.json().catch(() => ({}));
    const last = settled[settled.length - 1];
    const billedUsd = Math.max(JUDGE_PRICE_USD, judgeLongPriceUsd(1000));
    ok(r.status === 200 && j.pricing?.payment === "upto" && j.pricing?.tokensBilled === 1000 && j.pricing?.chargedUsd === billedUsd && upstreamCalls.length === u0 + 1,
      `an upto call is served and names the billed tokens' price (${r.status}, ${JSON.stringify(j.pricing)})`);
    ok(settled.length === n0 + 1 && last?.scheme === "upto" && last.amount === micro(billedUsd) && Number(last.amount) < Number(micro(ceilingUsd)) && r.headers.get("x-charged-usd") === billedUsd.toFixed(6),
      `it settles the billed tokens' price, under the ceiling signed (settled ${last?.amount}, ceiling ${micro(ceilingUsd)})`);
    const receiptU = (() => { try { return JSON.parse(Buffer.from(r.headers.get("payment-response") || "", "base64").toString("utf8")); } catch { return null; } })();
    const saleU = await waitFor(() => saleByTx(receiptU?.transaction));
    ok(saleU?.slug === "judge-long-context" && Math.abs(saleU.price_usd - billedUsd) < 1e-9, `the upto sale is booked at the amount settled ($${saleU?.price_usd})`);
  }
  const plain = await quoteOf("/v1/judge", body(4_000));
  ok(plain.status === 402 && plain.base?.amount === micro(JUDGE_PRICE_USD), `control: /v1/judge asks its list price (${plain.base?.amount})`);

  // 2. paid at the quote: served once upstream with the header, settled, booked at the quote
  const long = body(300_000);
  const ql = await quoteOf(LONG, long);
  const u0 = upstreamCalls.length;
  const paid = await post(LONG, long, { "payment-signature": credential(ql.pr, ql.base, "0x" + "a1".repeat(32)) });
  const paidBody = await paid.json().catch(() => ({}));
  const receipt = (() => { try { return JSON.parse(Buffer.from(paid.headers.get("payment-response") || "", "base64").toString("utf8")); } catch { return null; } })();
  const sent = upstreamCalls.slice(u0);
  const lastExact = settled[settled.length - 1];
  ok(paid.status === 200 && paidBody.longContext === true && paidBody.answers?.a?.noul === 0.7 && paidBody.pricing?.payment === "fixed" && lastExact?.scheme === "exact" && lastExact.amount === micro(judgeLongQuote(long).usd), `an exact payment at the estimate is served and settled at it (${paid.status}, settled ${lastExact?.amount})`);
  ok(sent.length === 1 && sent[0].longContext === "true" && sent[0].stateChars === 300_000, `the upstream is called once, with ${LONG_CONTEXT_HEADER}: true and the whole state (${JSON.stringify(sent)})`);
  const sale = await waitFor(() => saleByTx(receipt?.transaction));
  ok(sale?.slug === "judge-long-context" && Math.abs(sale.price_usd - judgeLongQuote(long).usd) < 1e-9, `the exact sale is booked at the estimate ($${sale?.price_usd})`);

  // 3. a short body's quote cannot pay for a long body
  const qs = await quoteOf(LONG, body(40));
  const v0 = verifies, s0 = settles, u1 = upstreamCalls.length;
  const smuggled = await post(LONG, body(300_000), { "payment-signature": credential(qs.pr, qs.base, "0x" + "b2".repeat(32)) });
  ok(smuggled.status === 402 && verifies === v0 && settles === s0 && upstreamCalls.length === u1, `a list-price payment with a long body is refused at the paywall, never verified, settled or sent upstream (${smuggled.status})`);

  // 4. /v1/judge never sends the header
  const qp = await quoteOf("/v1/judge", body(4_000));
  const u2 = upstreamCalls.length;
  const plainPaid = await post("/v1/judge", body(4_000), { "payment-signature": credential(qp.pr, qp.base, "0x" + "c3".repeat(32)) });
  ok(plainPaid.status === 200 && upstreamCalls.length === u2 + 1 && upstreamCalls[u2].longContext === null, `control: a paid /v1/judge call sends no long-context header (${plainPaid.status})`);

  // 5. /api/pricing lists the route as quoted with its range
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const row = (pricing.endpoints || []).find((e) => e.path === LONG);
  ok(row?.quoted === true && row.quoteRange?.minUsd === JUDGE_PRICE_USD && row.quoteRange?.maxUsd > JUDGE_PRICE_USD, `/api/pricing: the route is quoted, with its range (${JSON.stringify(row?.quoteRange)})`);
  const plainRow = (pricing.endpoints || []).find((e) => e.path === "/v1/judge");
  ok(plainRow && plainRow.quoted !== true, "control: /v1/judge is not a quoted route");

  console.log(`\nPASS - ${pass} checks (long-context judgment, paid)`);
  cleanup();
  process.exit(0);
} catch (e) {
  fail(`unexpected: ${e?.stack || e}`);
}
