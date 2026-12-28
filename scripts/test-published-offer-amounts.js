#!/usr/bin/env node
// No published payment offer states a zero or empty amount for a paid route.
//
//   node scripts/test-published-offer-amounts.js
//
// Boots a paid server with every method on that a suite can switch on (x402
// on Base; MPP evm, tempo in two currencies, stripe and lightning with the
// test wallet at a fixed rate) and reads every surface that states a price
// for a route:
//   - /openapi.json: each paid operation's x-payment-info (price and every
//     entry of offers);
//   - /api/pricing: each paid route's row price;
//   - the machine documents (/api/pricing, /.well-known/x402, /api/rails, the
//     conformance document) and the hosted connector's payment.info and
//     server.describe: any object there that pairs an amount with a currency,
//     an asset, a method or a scheme;
//   - every paid operation's unpaid 402: each x402 accept and each MPP
//     challenge, and the MPP methods it offers, which must be the ones the
//     operation's x-payment-info lists.
// An amount must be a number above zero. The one other answer is null, and
// only where the offer says why: a route priced per request (price.mode
// dynamic) or an offer priced at a rate (amountUsd, the dollar price the 402
// converts when it is issued, above zero). A route whose list price is zero is
// free and is not read.
//
// Why: /openapi.json published the Lightning offer as "amount":"0" on every
// route under $0.50: the dollar price was converted at the sat's 0 decimals,
// as if a sat were a dollar. An agent or an index reading it could take the
// route as free over Lightning, or build a zero-sat payment. The Lightning
// 402 also proves the published dollar price is the one it converts.
import "./lib/offline-stores.js";
import { randomBytes } from "node:crypto";
import { Challenge } from "mppx";
import { bootPaidServer } from "./lib/paid-boot.js";
import { usdToSats } from "../src/btc-usd-rate.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sample = (xs) => `${xs.length}${xs.length ? `: ${xs.slice(0, 6).join("; ")}` : ""}`;

/** True when v states an amount above zero (a number, or a decimal string). */
const positiveAmount = (v) => (typeof v === "number" || (typeof v === "string" && /^\s*[0-9]+(\.[0-9]+)?\s*$/.test(v))) && Number(v) > 0;

/** The reason an offer's amount is refused, or null when it is fine.
 *  `dynamic`: the route is priced per request, so a null amount is truthful. */
function offerAmountFault(offer, { dynamic = false } = {}) {
  if (!offer || typeof offer !== "object") return "not an object";
  const a = offer.amount;
  if (a === null && dynamic) return null;
  if (a === null && positiveAmount(offer.amountUsd)) return null;
  if (a === null) return "amount null with no amountUsd and no dynamic price";
  if (!positiveAmount(a)) return `amount ${JSON.stringify(a)}`;
  return null;
}

/** Every object under `doc` that pairs an amount with what it is paid in. */
function offerLike(doc, at = "$", out = []) {
  if (Array.isArray(doc)) { doc.forEach((v, i) => offerLike(v, `${at}[${i}]`, out)); return out; }
  if (!doc || typeof doc !== "object") return out;
  if (Object.hasOwn(doc, "amount") && ["currency", "asset", "method", "scheme"].some((k) => Object.hasOwn(doc, k))) out.push({ at, offer: doc });
  for (const [k, v] of Object.entries(doc)) {
    // A tool's example input or answer is the tool's data, not an offer.
    if (k === "example" || k === "examples" || k === "input" || k === "output") continue;
    offerLike(v, `${at}.${k}`, out);
  }
  return out;
}

const RATE = String(20_000 + Math.floor(Math.random() * 180_000));
const SEED = randomBytes(6).toString("hex");
const env = {
  MPP_SECRET_KEY: randomBytes(16).toString("hex"),
  TEMPO_API_KEY: "test-tempo-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD", TEMPO_CURRENCY: "usdc,pathusd",
  STRIPE_SECRET_KEY: "sk_test_offer_amounts", STRIPE_PROFILE_ID: "profile_test_offer_amounts",
  MPP_LIGHTNING: "on", LIGHTNING_NETWORK: "regtest", LIGHTNING_WALLET_MNEMONIC: `test-fake:${SEED}`, LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: RATE,
  LIGHTNING_MINT_MAX_PER_IP_MIN: "10000", LIGHTNING_MINT_MAX_PER_MIN: "1000000",
  AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
};
const priceOf = (s) => Number(String(s ?? "").replace(/[^0-9.]/g, "")) || 0;
const pathOf = (p) => p.replace(/\{[^}]+\}/g, "x");

const srv = await bootPaidServer({ label: "offer-amounts", env });
try {
  const B = srv.url;
  // ---- 1. /openapi.json x-payment-info
  const openapi = await (await fetch(`${B}/openapi-full.json`)).json();
  const ops = [];
  for (const [path, item] of Object.entries(openapi.paths || {})) {
    for (const [method, op] of Object.entries(item)) if (op?.["x-payment-info"]) ops.push({ method: method.toUpperCase(), path, op, info: op["x-payment-info"] });
  }
  const paid = ops.filter((o) => priceOf(o.op["x-price"]) > 0);
  ok(paid.length >= 400, `openapi lists the paid catalog (${paid.length} paid operations, ${ops.length - paid.length} free)`);
  const priceFaults = [], offerFaults = [], methods = new Set();
  for (const { method, path, info } of paid) {
    const dynamic = info.price?.mode === "dynamic";
    if (dynamic ? !(positiveAmount(info.price.min) && positiveAmount(info.price.max)) : !positiveAmount(info.price?.amount)) priceFaults.push(`${method} ${path} price ${JSON.stringify(info.price)}`);
    for (const o of info.offers || []) {
      methods.add(o.method);
      const why = offerAmountFault(o, { dynamic });
      if (why) offerFaults.push(`${method} ${path} ${o.method}/${o.intent} ${o.currency}: ${why}`);
      if (o.amount === null && o.amountUsd != null && !dynamic && Number(o.amountUsd) !== Number(info.price.amount)) offerFaults.push(`${method} ${path} ${o.method}: amountUsd ${o.amountUsd} is not the route's price ${info.price.amount}`);
    }
  }
  ok(["tempo", "evm", "stripe", "lightning"].every((m) => methods.has(m)), `the boot publishes every MPP method this suite switches on (${[...methods].join(", ")})`);
  ok(priceFaults.length === 0, `every paid operation's x-payment-info price is above zero (faults ${sample(priceFaults)})`);
  ok(offerFaults.length === 0, `every paid operation's x-payment-info offer states an amount above zero, or null with its dollar price or a per-request price (faults ${sample(offerFaults)})`);
  const lnOps = paid.filter((o) => (o.info.offers || []).some((x) => x.method === "lightning"));
  ok(lnOps.length > 0 && lnOps.every((o) => o.info.protocols.some((p) => p.mpp?.method === "lightning")), `a route offering lightning names it in protocols too (${lnOps.length} routes)`);

  // ---- 2. The machine documents and the connector
  const docs = {};
  for (const p of ["/api/pricing", "/.well-known/x402", "/api/rails", "/.well-known/agent402-conformance.json"]) {
    const r = await fetch(`${B}${p}`);
    if (r.ok && /json/.test(r.headers.get("content-type") || "")) docs[p] = await r.json();
  }
  const rpc = async (name, args = {}) => {
    const r = await fetch(`${B}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    const t = await r.text();
    const line = t.startsWith("{") ? t : (t.split("\n").find((l) => l.startsWith("data:")) || "").slice(5);
    try { return JSON.parse(line); } catch { return null; }
  };
  for (const name of ["payment.info", "server.describe"]) {
    const res = await rpc(name);
    const sc = res?.result?.structuredContent;
    const text = res?.result?.content?.find((c) => c.type === "text")?.text;
    let parsed = sc ?? null;
    if (!parsed && text) { try { parsed = JSON.parse(text); } catch { parsed = null; } }
    if (parsed) docs[`mcp ${name}`] = parsed;
  }
  ok(Object.keys(docs).length >= 5, `the machine documents and the connector answer (${Object.keys(docs).join(", ")})`);
  const docFaults = [];
  let docOffers = 0;
  for (const [name, doc] of Object.entries(docs)) {
    for (const { at, offer } of offerLike(doc)) {
      docOffers++;
      const why = offerAmountFault(offer, { dynamic: offer.mode === "dynamic" });
      if (why) docFaults.push(`${name} ${at}: ${why}`);
    }
  }
  // /api/pricing states each route's price on its row: above zero on every
  // route the openapi document lists as paid.
  const paidRoutes = new Set(paid.map((o) => `${o.method} ${o.path}`));
  const rows = (docs["/api/pricing"]?.endpoints || []).filter((e) => paidRoutes.has(`${e.method} ${e.path}`));
  ok(rows.length >= 400, `/api/pricing lists the paid routes (${rows.length})`);
  for (const e of rows) if (!(priceOf(e.price) > 0)) docFaults.push(`/api/pricing ${e.method} ${e.path}: price ${JSON.stringify(e.price)}`);
  ok(docFaults.length === 0, `no machine document or connector answer states an offer at zero or empty (${docOffers} read; faults ${sample(docFaults)})`);

  // ---- 3. Every paid operation's unpaid 402
  const liveFaults = [], methodFaults = [];
  let read = 0, lnRead = 0;
  const queue = [...paid];
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const { method, path, info } = queue.shift();
      const r = await fetch(`${B}${pathOf(path)}`, method === "GET" ? {} : { method, headers: { "content-type": "application/json" }, body: "{}" });
      if (r.status !== 402) { await r.arrayBuffer(); continue; }
      read++;
      const prh = r.headers.get("payment-required");
      if (prh) {
        let pr = null;
        try { pr = JSON.parse(Buffer.from(prh, "base64").toString("utf8")); } catch { liveFaults.push(`${method} ${path}: PAYMENT-REQUIRED does not decode`); }
        for (const a of pr?.accepts || []) if (!positiveAmount(a.amount ?? a.maxAmountRequired)) liveFaults.push(`${method} ${path} x402 ${a.scheme}/${a.network}: amount ${JSON.stringify(a.amount ?? a.maxAmountRequired)}`);
      }
      const www = r.headers.get("www-authenticate") || "";
      const chs = www ? Challenge.fromHeadersList(new Headers({ "WWW-Authenticate": www })) : [];
      // The methods the 402 offers are the methods x-payment-info lists, on
      // every route and for every MPP method: a document that leaves one out
      // hides a way to pay, and one that adds one promises an offer the 402
      // withholds.
      const kinds = (xs) => [...new Set(xs)].sort().join(",");
      const offered = kinds(chs.map((c) => `${c.method}/${c.intent || "charge"}`));
      const listed = kinds((info.offers || []).map((o) => `${o.method}/${o.intent}`));
      if (offered !== listed) methodFaults.push(`${method} ${path}: 402 [${offered}] vs x-payment-info [${listed}]`);
      for (const c of chs) {
        if (!positiveAmount(c.request?.amount)) liveFaults.push(`${method} ${path} mpp ${c.method}/${c.intent}: amount ${JSON.stringify(c.request?.amount)}`);
        if (c.method === "lightning") {
          lnRead++;
          const o = (info.offers || []).find((x) => x.method === "lightning");
          const sats = Number(c.request?.amount);
          if (!o) liveFaults.push(`${method} ${path}: the 402 offers lightning and x-payment-info does not`);
          else if (info.price?.mode === "dynamic") {
            const lo = usdToSats(Number(info.price.min), Number(RATE)), hi = usdToSats(Number(info.price.max), Number(RATE));
            if (!(sats >= lo && sats <= hi)) liveFaults.push(`${method} ${path}: lightning 402 asks ${sats} sats, outside the published range at the rate (${lo}..${hi})`);
          } else {
            const want = usdToSats(Number(o.amountUsd), Number(RATE));
            if (sats !== want) liveFaults.push(`${method} ${path}: lightning 402 asks ${sats} sats; the published amountUsd ${o.amountUsd} at the rate is ${want}`);
          }
        }
      }
      await r.arrayBuffer();
    }
  }));
  ok(read >= 400, `the unpaid 402s were read (${read})`);
  ok(lnRead > 0, `lightning challenges were among them (${lnRead})`);
  ok(methodFaults.length === 0, `every paid route's 402 offers exactly the MPP methods its x-payment-info lists (faults ${sample(methodFaults)})`);
  ok(liveFaults.length === 0, `every 402 accept and challenge asks an amount above zero, each lightning challenge is published, and its invoice is the published dollar price at the rate (faults ${sample(liveFaults)})`);
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
