#!/usr/bin/env node
// Every paid route's unpaid 402, with every rail and every payment switch on,
// fits what a stock Node client reads, measured on the wire.
//
// Node's fetch (undici) refuses a response whose header block passes 16,384
// bytes, and the buyer then sees "fetch failed" instead of a price. A 402
// carries one x402 accept per rail in PAYMENT-REQUIRED, one MPP challenge per
// method in WWW-Authenticate, the L402 challenge, and the Lightning invoice in
// each of its three wires, so every rail switched on grows every 402. On
// 2026-12-05 production's /api/search 402 read 17,747 header bytes with the
// Lightning wires on, and Node buyers and the hosted connector failed on it.
//
// This boots THIS tree in paid mode with every rail in RAILS and BNB Chain
// (a regular accept since 2.29.15), both Tempo
// currencies, card, upto, the Circle Gateway option, the builder code, MPP
// sessions, signed offers with their second (ML-DSA-65) signature, the Base
// payment channel (batch-settlement), the CASHCAT accept (a stub Robinhood
// Chain node quoting it) and the three Lightning wires (MPP `lightning`, x402
// `lnbtc`, L402) on a test wallet, against local stubs, and:
//   - proves each of those offers is really on the 402s it reads (controls);
//   - fails when a configured payment option is left off a route without a
//     word: /api/gateway-status acceptsWithheld reads none, the cap cuts
//     nothing past its stated order, and the channel, CASHCAT and Lightning
//     entries are on every route that carries their family (until
//     2026-12-14 the channel and CASHCAT were withheld for a listing's room,
//     silently, from most production 402s), and BNB Chain's accept is on
//     every route that carries the multi-chain offer, with no network taken
//     off any 402 to make room for it;
//   - reads every catalog route's unpaid 402 over a raw socket and counts the
//     bytes up to the end of the header block, and fails any route over
//     MAX_LOCAL_HEADER_BYTES: Node's limit, less what production's 402 adds
//     to a local one (PRODUCTION_ONLY_HEADER_BYTES), less MARGIN_BYTES;
//   - has Node's own fetch, at its default limit, read the largest route's
//     402 through a relay that adds production's bytes, and (the control) fail
//     to read it once the relay pushes the block past the limit;
//   - has the hosted connector's loopback read a 402 whose header block is
//     past Node's limit, which Node's own fetch refuses;
//   - holds the signed offer and its second signature to the body: no 402
//     header names or carries either (the largest route has about a hundred
//     bytes of room, and the smallest offer is several hundred; on 2026-12-04
//     an offer header took production's block to 16.0 KB).
//
//   node scripts/test-402-header-budget.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import { createServer, request as httpRequest } from "node:http";
import { connect } from "node:net";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { generatePrivateKey } from "viem/accounts";
import { Challenge } from "mppx";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { stubChain, CC } from "./lib/cashcat-chain-rig.js";
import { RAILS } from "../src/rails.js";
import { OFFER_BODY_FIELD, OFFER_PQ_BODY_FIELD, verifyOffer, verifyOfferPostQuantum } from "../src/offer-signing.js";
import { createMcpMppLoopback } from "../src/mcp-mpp.js";

// Node's fetch reads at most this many bytes of response headers.
const NODE_LIMIT = 16_384;
// What production's 402 carries that this boot's does not, read from
// production's /api/search 402 on 2026-12-05 against this boot's (1,051): the
// CDN's and the host's own header lines, the fee payer named in both Tempo
// challenges, and a mainnet invoice's longer route hint in each Lightning
// wire. Rounded up, since some of them vary.
const PRODUCTION_ONLY_HEADER_BYTES = 1_100;
// Room left for the next offer before this suite fails.
const MARGIN_BYTES = 512;
const MAX_LOCAL_HEADER_BYTES = NODE_LIMIT - PRODUCTION_ONLY_HEADER_BYTES - MARGIN_BYTES;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const pem = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");

// ---- the connector's loopback reads a 402 past Node's limit (no boot) ------
{
  const big = createServer((req, res) => { req.resume(); res.writeHead(402, { "content-type": "application/json", "x-offer": "o".repeat(NODE_LIMIT + 4_000) }); res.end("{\"x402Version\":2}"); });
  await new Promise((r) => big.listen(0, "127.0.0.1", r));
  const port = big.address().port;
  let nodeRead = "read";
  try { await fetch(`http://127.0.0.1:${port}/api/search?q=a`); } catch (e) { nodeRead = String(e?.cause?.code || e?.message); }
  ok(nodeRead === "UND_ERR_HEADERS_OVERFLOW", `control: Node's own fetch refuses a header block past ${NODE_LIMIT} bytes (${nodeRead})`);
  const loop = createMcpMppLoopback({ port });
  const r = await loop({ def: { route: "GET /api/search", slug: "search" }, params: { q: "a" } }).catch((e) => ({ error: String(e?.cause?.code || e?.message) }));
  ok(r.status === 402 && r.json?.x402Version === 2 && r.headers.get("x-offer").length === NODE_LIMIT + 4_000, `the connector's loopback reads that 402 whole (${r.status ?? r.error})`);
  big.closeAllConnections?.(); big.close();
}

// ---- one facilitator stub for every rail, and Circle's two hosts behind it --
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ARC = "eip155:5042", BASE = "eip155:8453", BNB = "eip155:56";
const CIRCLE_USDC = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [ARC]: "0x3600000000000000000000000000000000000000" };
const FACILITATOR_ADDRESS = "0x000000000000000000000000000000000000bEEF";
const exact = (network, extra) => ({ x402Version: 2, scheme: "exact", network, ...(extra ? { extra } : {}) });
const SUPPORTED = {
  "/supported": [
    ...RAILS.filter((r) => r.chainId && r.caip2 !== ARC).map((r) => exact(r.caip2)),
    exact(BNB),
    { x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: FACILITATOR_ADDRESS } },
    exact(SOL, { feePayer: "FAC42xNoVBZctsRJqwNcRZnXCwmGZvfHcZLD7hQPXuwu" }),
    // The channel kind on Base, with the receiver authorizer the facilitator holds.
    { x402Version: 2, scheme: "batch-settlement", network: BASE, extra: { receiverAuthorizer: "0x00000000000000000000000000000000000a1b2c", withdrawDelay: 86400 } },
  ],
  "/avm/supported": [exact(RAILS.find((r) => r.name === "Algorand").caip2, { feePayer: "A".repeat(58) })],
  "/up/api.circle.com/v1/facilitator/x402/supported": [{ ...exact(ARC, { name: "USDC", version: "2" }), asset: CIRCLE_USDC[ARC] }],
  "/up/gateway-api.circle.com/v1/x402/supported": [BASE, ARC].map((n) => exact(n, { name: "GatewayWalletBatched", version: "1", verifyingContract: FACILITATOR_ADDRESS, minValiditySeconds: 604800, assets: [{ symbol: "USDC", address: CIRCLE_USDC[n], decimals: 6 }] })),
};
const stub = createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    const kinds = SUPPORTED[req.url.split("?")[0]];
    res.writeHead(kinds ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(kinds ? { x402Version: 2, kinds, extensions: [], signers: {} } : {}));
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${stub.address().port}`;
// Robinhood Chain's node for the CASHCAT quote (pinned pools, token code).
const chain = stubChain();
await new Promise((r) => chain.server.listen(0, "127.0.0.1", r));

const rig = await bootPaidWires({ label: "402-header-budget", env: {
  BASE_URL: "https://agent402.tools", // the host rides in every resource URL and realm
  // BNB Chain as production runs it: it joins the multi-chain offer below.
  BNB_RAIL: "on", BNB_PAYMENT_TOKENS: "usd1",
  PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand",
  PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, ALGORAND_FACILITATOR_URL: `${F}/avm`,
  CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key",
  X402_UPTO_NETWORKS: BASE, BASE_BUILDER_CODE: "bc_challenge", GATEWAY_NANOPAYMENTS: "on", CIRCLE_FACILITATOR_API_KEY: "stub-key",
  UPSTREAM_STUB_HOSTS: "api.circle.com,gateway-api.circle.com", UPSTREAM_STUB_URL: F, NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
  // Key-gated routes mount with placeholders (only the unpaid 402 is read).
  X_BEARER_TOKEN: "placeholder", NEYNAR_API_KEY: "placeholder", TYPESAFE_API_KEY: "placeholder", BRAVE_API_KEY: "placeholder", RUGCHECK_TOOLS: "on", OPENROUTER_TTS_ENABLED: "true",
  TEMPO_CURRENCY: "usdc,pathusd",
  // The Base channel and the CASHCAT accept, as production configures them.
  X402_BATCH_SETTLEMENT_NETWORKS: BASE, X402_BATCH_SETTLEMENT_STORE: "memory",
  ROBINHOOD_CASHCAT_ACCEPT: "on", ROBINHOOD_RELAYER_KEY: generatePrivateKey(), ROBINHOOD_CASHCAT_MIN_PRICE_USD: "0", ROBINHOOD_RELAYER_MIN_PRICE_USD: "0",
  EVM_RPC_4663: `http://127.0.0.1:${chain.server.address().port}`,
  STRIPE_SECRET_KEY: "sk_test_header_budget_placeholder", STRIPE_PROFILE_ID: "profile_header_budget",
  // MPP sessions offered as production runs them after this release: an
  // operator key and no MPP_SESSION_SLUGS allowlist (pinned empty, so a shell
  // that sets one cannot narrow the routes measured).
  TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory", MPP_SESSION_SLUGS: "",
  OFFER_SIGNING_KEY: pem(generateKeyPairSync("ed25519").privateKey), OFFER_SIGNING_KEY_ID: "o1-header-budget",
  OFFER_PQ_SIGNING_KEY: pem(generateKeyPairSync("ml-dsa-65").privateKey), OFFER_PQ_SIGNING_KEY_ID: "opq1-header-budget",
  // The three Lightning wires on a test wallet held in memory; the sweep below
  // asks for one invoice per GET route, so the per-address mint pace is raised.
  MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`,
  LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", LIGHTNING_MINT_MAX_PER_IP_MIN: "10000", LIGHTNING_MINT_MAX_PER_MIN: "100000",
} });
const { hostname: HOST, port: PORT } = new URL(rig.url);

/** One unpaid request on a raw socket: the header block's bytes as sent (status
 *  line through the blank line), and the parsed headers. */
const rawRead = (path, method) => new Promise((resolve, reject) => {
  const s = connect({ host: HOST, port: Number(PORT) });
  let buf = Buffer.alloc(0);
  const done = (v) => { s.destroy(); resolve(v); };
  s.setTimeout(20_000, () => { s.destroy(); reject(new Error("timeout")); });
  s.on("error", reject);
  s.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.subarray(0, end + 4).toString("latin1");
    const [statusLine, ...lines] = head.slice(0, -4).split("\r\n");
    const headers = {};
    for (const l of lines) { const i = l.indexOf(":"); headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
    done({ status: Number(statusLine.split(" ")[1]), bytes: end + 4, headers, head });
  });
  const body = method === "POST" ? "{}" : "";
  s.write(`${method} ${path} HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
});

/** A relay that adds `pad` bytes of header lines to every answer, as the edge in front of production does. */
async function paddingRelay(pad) {
  const relay = createServer((req, res) => {
    const up = httpRequest(`${rig.url}${req.url}`, { method: req.method, headers: req.headers, maxHeaderSize: 262_144 }, (r) => {
      const headers = { ...r.headers };
      delete headers["content-length"]; delete headers.connection; delete headers["keep-alive"]; delete headers["transfer-encoding"];
      // `X-Edge-Pad: <value>\r\n` is the name, ": ", the value and CRLF.
      headers["x-edge-pad"] = "p".repeat(Math.max(1, pad - "X-Edge-Pad: \r\n".length));
      res.writeHead(r.statusCode, headers);
      r.pipe(res);
    });
    up.on("error", () => { res.writeHead(502); res.end(); });
    req.pipe(up);
  });
  await new Promise((r) => relay.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${relay.address().port}`, close: () => { relay.closeAllConnections?.(); relay.close(); } };
}

const isCashcat = (a) => String(a?.asset || "").toLowerCase() === CC.toLowerCase();
let code = 1;
try {
  // The CASHCAT accept joins a 402 once the first quote is read.
  const quoted = await waitUntil(async () => {
    const r = await fetch(`${rig.url}/api/uuid`);
    await r.arrayBuffer();
    try { return JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8")).accepts.some(isCashcat); } catch { return false; }
  }, { deadlineMs: 90_000, stepMs: 1000 });
  ok(quoted, "the CASHCAT quote is read and its accept is on a 402");
  const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
  const endpoints = (pricing.endpoints || []).filter((e) => e.path && e.method);
  const rows = [];
  const unanswered = [];
  // The accept any stock x402 buyer can pay: exact, USDC on Base under the
  // token's own signing domain, to be settled by a facilitator (not the
  // batched Gateway accept, which shares the network and the token).
  const isPlainBaseUsdc = (a) => a.scheme === "exact" && a.network === BASE && String(a.asset).toLowerCase() === CIRCLE_USDC[BASE].toLowerCase() && a.extra?.name === "USD Coin" && !a.extra?.verifyingContract;
  const queue = [...endpoints];
  const seen = { lnbtc: 0, l402: 0, mppLightning: 0, tempo: 0, evm: 0, session: 0, card: 0, gateway: 0, upto: 0, offer: 0, channel: 0, cashcat: 0 };
  const networks = new Set();
  const worker = async () => {
    while (queue.length) {
      const e = queue.shift();
      const r = await rawRead(e.path, e.method).catch(() => null);
      if (!r || r.status !== 402 || !r.headers["payment-required"]) { unanswered.push(`${e.slug} (${r ? r.status : "no answer"})`); continue; }
      const row = { slug: e.slug, path: e.path, method: e.method, bytes: r.bytes, session: false, lightning: 0, lnbtc: false, mppLightning: false, nets: new Set(), gatewayArc: false, gatewayBase: false, channel: false, cashcat: false, usdg4663: false, upto: false, accepts: 0, quoted: !!e.quoted, offerHeaders: Object.keys(r.headers).filter((n) => /offer/i.test(n) && n !== "x-payment-offers"), head: r.head };
      rows.push(row);
      let pr = null;
      try { pr = JSON.parse(Buffer.from(r.headers["payment-required"], "base64").toString("utf8")); } catch { /* counted as missing below */ }
      row.accepts = pr?.accepts?.length || 0;
      for (const a of pr?.accepts || []) {
        networks.add(a.network);
        row.nets.add(a.network);
        if (isPlainBaseUsdc(a)) row.basePlain = true;
        if (a.scheme === "upto" && a.network === BASE && String(a.asset).toLowerCase() === CIRCLE_USDC[BASE].toLowerCase()) row.baseUpto = true;
        if (a.network === ARC && a.extra?.name === "GatewayWalletBatched") row.gatewayArc = true;
        if (a.network === BASE && a.extra?.name === "GatewayWalletBatched") row.gatewayBase = true;
        if (String(a.network).startsWith("lnbtc:")) { seen.lnbtc++; row.lightning++; row.lnbtc = true; }
        if (a.scheme === "batch-settlement") { seen.channel++; row.channel = true; }
        if (isCashcat(a)) { seen.cashcat++; row.cashcat = true; }
        else if (a.network === "eip155:4663" && a.scheme === "exact") row.usdg4663 = true;
        if (a.extra?.name === "GatewayWalletBatched") seen.gateway++;
        if (a.scheme === "upto") { seen.upto++; row.upto = true; }
      }
      const www = r.headers["www-authenticate"] || "";
      if (/^L402 |, L402 /.test(www)) { seen.l402++; row.lightning++; }
      let list = [];
      try { list = Challenge.deserializeList(www.replace(/^L402 [^,]*, [^,]*(, |$)/, "")); } catch { list = []; }
      for (const c of list) {
        if (c.method === "lightning") { seen.mppLightning++; row.lightning++; row.mppLightning = true; }
        if (c.method === "tempo" && c.intent === "session") { seen.session++; row.session = true; }
        else if (c.method === "tempo") seen.tempo++;
        if (c.method === "evm") seen.evm++;
        if (c.method === "stripe") seen.card++;
      }
    }
  };
  await Promise.all(Array.from({ length: 4 }, worker));
  // Live controls: each offer this bound is judged with is on the 402s.
  ok(rows.length > 400, `the booted target answered ${rows.length} paid 402s`);
  const missingRails = RAILS.filter((r) => !networks.has(r.caip2)).map((r) => r.name);
  ok(missingRails.length === 0, `they offer every rail${missingRails.length ? ` (missing ${missingRails.join(", ")})` : ""}`);
  // Whatever else a 402 carries or the 16-accept cap takes from it, every paid
  // route keeps the plain Base USDC exact accept, and every priced route
  // answered a 402 to be read.
  ok(isPlainBaseUsdc({ scheme: "exact", network: BASE, asset: CIRCLE_USDC[BASE], extra: { name: "USD Coin", version: "2" } }) && !isPlainBaseUsdc({ scheme: "exact", network: BASE, asset: CIRCLE_USDC[BASE], extra: { name: "GatewayWalletBatched", verifyingContract: "0x1" } }) && !isPlainBaseUsdc({ scheme: "upto", network: BASE, asset: CIRCLE_USDC[BASE], extra: { name: "USD Coin" } }) && !isPlainBaseUsdc({ scheme: "exact", network: "eip155:137", asset: CIRCLE_USDC[BASE], extra: { name: "USD Coin" } }), "control: the plain Base accept is told from the batched one, from upto and from another network");
  ok(unanswered.length === 0, `every priced route answered a 402 (${endpoints.length - unanswered.length} of ${endpoints.length})${unanswered.length ? `: ${unanswered.slice(0, 8).join(", ")}` : ""}`);
  // The two routes that take only a metered payment for the bodies they are
  // priced on (paymentRefusal in their kits: an exact payment is refused
  // there before every gate) offer upto on Base USDC and no exact accept at
  // all. No other route may be without the plain accept.
  const UPTO_ONLY = ["policy-finder", "room-types-batch"];
  const noBasePlain = rows.filter((r) => !r.basePlain).map((r) => r.slug).sort();
  ok(rows.length > 600 && JSON.stringify(noBasePlain) === JSON.stringify(UPTO_ONLY), `a plain Base USDC exact accept is on every paid route but the two that take only a metered payment (${rows.length - noBasePlain.length} of ${rows.length}; without it: ${noBasePlain.join(", ") || "none"})`);
  const uptoOnly = rows.filter((r) => UPTO_ONLY.includes(r.slug));
  ok(uptoOnly.length === UPTO_ONLY.length && uptoOnly.every((r) => r.baseUpto && r.accepts === 1), `and those two offer upto on Base USDC alone (${uptoOnly.map((r) => `${r.slug}: ${r.accepts} accept, upto ${!!r.baseUpto}`).join("; ")})`);
  // BNB Chain is a regular accept: on every route whose 402 carries the
  // multi-chain offer, and no such 402 is short a network for it.
  const multi = rows.filter((r) => r.nets.has("eip155:137"));
  const noBnb = multi.filter((r) => !r.nets.has(BNB)).map((r) => r.slug);
  ok(multi.length > 600 && noBnb.length === 0, `BNB Chain's accept is on every route that carries the multi-chain offer (${multi.length - noBnb.length} of ${multi.length})${noBnb.length ? `: missing on ${noBnb.slice(0, 5).join(", ")}` : ""}`);
  // (An EVM-only route names every EVM network; any other, every network.)
  const evmNets = [...RAILS.filter((r) => r.chainId).map((r) => r.caip2), BNB], everyNet = [...RAILS.map((r) => r.caip2), BNB];
  const owed = (r) => (r.nets.has(SOL) ? everyNet : evmNets);
  const short = multi.filter((r) => owed(r).some((n) => !r.nets.has(n))).map((r) => `${r.slug} (${owed(r).filter((n) => !r.nets.has(n)).join(" ")})`);
  ok(multi.some((r) => !r.nets.has(SOL)) && short.length === 0, `and each of them names every network of its family: none gave way to another accept${short.length ? `: ${short.slice(0, 5).join(", ")}` : ""}`);
  ok(seen.lnbtc > 0 && seen.l402 > 0 && seen.mppLightning > 0, `the three Lightning wires are on (lnbtc ${seen.lnbtc}, L402 ${seen.l402}, MPP lightning ${seen.mppLightning})`);
  ok(seen.tempo > 0 && seen.evm > 0 && seen.session > 0 && seen.card > 0, `MPP Tempo, evm, session and card challenges are on (${seen.tempo}, ${seen.evm}, ${seen.session}, ${seen.card})`);
  ok(seen.gateway > 0 && seen.upto > 0, `the Gateway batched and upto accepts are on (${seen.gateway}, ${seen.upto})`);
  // Nothing configured is left off a route without a word.
  const gs = await (await fetch(`${rig.url}/api/gateway-status`)).json();
  ok(gs.acceptsWithheld?.status === "none", `/api/gateway-status acceptsWithheld reads none: no configured accept is left off for a listing's room (${JSON.stringify(gs.acceptsWithheld)})`);
  ok(["none", "by-order"].includes(gs.capDropped?.status), `the 16-accept cap cuts nothing past its stated order (${JSON.stringify(gs.capDropped)})`);
  // The channel and CASHCAT ride on most routes: every fixed-price route that
  // carries the 4663 USDG accept and the channel carries CASHCAT (a route
  // priced per request, or a metered tier that offers upto, carries none:
  // src/cashcat-accept.js cashcatRouteEligible),
  // and every route with MPP lightning carries the x402 lnbtc entry.
  // (540 and 582 of 669 on 2026-12-25: with BNB Chain a GET route that
  // carries the Lightning entry announces 17 accepts, and the channel gives
  // way there by the cap's order, 70 routes.)
  ok(seen.channel >= 520 && seen.cashcat >= 560, `the Base channel and CASHCAT are on most routes (${seen.channel} and ${seen.cashcat} of ${rows.length})`);
  const noCashcat = rows.filter((r) => !r.quoted && !r.upto && r.channel && r.usdg4663 && !r.cashcat).map((r) => r.slug);
  ok(noCashcat.length === 0, `every fixed-price route with the channel and the 4663 USDG accept carries CASHCAT${noCashcat.length ? ` (missing on ${noCashcat.slice(0, 5).join(", ")})` : ""}`);
  const noChannel = rows.filter((r) => r.cashcat && !r.channel && r.accepts < 16).map((r) => r.slug);
  // The cap's second entry is reached only after its first: a 402 without
  // the Gateway batched accept on Arc is a full one that gave the channel up.
  const arcGatewayCut = rows.filter((r) => r.gatewayBase && !r.gatewayArc);
  ok(arcGatewayCut.length <= 3 && arcGatewayCut.every((r) => r.accepts === 16 && !r.channel && r.nets.has(ARC) && r.upto), `the Gateway batched accept on Arc gives way only on a full 402 that offers upto and has given the channel up, and Arc's exact accept stays (${arcGatewayCut.map((r) => r.slug).join(", ") || "none"})`);
  ok(noChannel.length === 0, `every route with CASHCAT carries the channel unless the cap's order took it at 16 accepts${noChannel.length ? ` (missing on ${noChannel.slice(0, 5).join(", ")})` : ""}`);
  const noLnbtc = rows.filter((r) => r.method === "GET" && r.mppLightning && !r.lnbtc).map((r) => r.slug);
  ok(noLnbtc.length === 0 && rows.some((r) => r.lnbtc && r.cashcat && r.nets.has(BNB)), `every GET route with MPP lightning carries the lnbtc entry, beside CASHCAT and BNB Chain's accept${noLnbtc.length ? ` (missing on ${noLnbtc.slice(0, 5).join(", ")})` : ""}`);
  const lnChannel = rows.filter((r) => r.lnbtc && r.channel).map((r) => r.slug);
  ok(lnChannel.length === 0 || rows.filter((r) => r.lnbtc && r.channel).every((r) => r.accepts <= 16), `a 402 with the lnbtc entry is at most 16 accepts: where it announces 17 the Base channel gave way (${rows.filter((r) => r.lnbtc && !r.channel).length} routes)`);
  rows.sort((a, b) => b.bytes - a.bytes);
  const largest = rows[0];
  // With no allowlist, sessions are offered on every eligible route, not a
  // named few, and the largest 402 is measured with a session challenge and
  // all three Lightning wires on it.
  // 443 of 669 on 2026-12-25 (479 before BNB Chain's accept was on every
  // route): the session challenges are the first offer left out of a 402
  // whose headers would pass their budget (src/mpp-sessions.js
  // SESSION_402_HEADER_BUDGET_BYTES), and with one more accept that is 40
  // more POST routes that also carry the Lightning challenges, less 4
  // GET routes that carry them again (the channel's bytes left those). Held near the measure, so a
  // further offer that pushes sessions off more routes fails here.
  ok(rows.filter((r) => r.session).length >= 435, `MPP sessions are offered with no allowlist (${rows.filter((r) => r.session).length} of ${rows.length} routes)`);
  const largestGet = rows.find((r) => r.method === "GET");
  ok(largest.session && largestGet.session && largestGet.lightning >= 3, `the largest 402 (${largest.slug}) carries a session challenge, and the largest GET 402 (${largestGet.slug}) a session challenge and every Lightning wire (session ${largestGet.session}, Lightning ${largestGet.lightning})`);
  const bodyRes = await fetch(`${rig.url}${largest.path}`, { method: largest.method, headers: { "content-type": "application/json" }, ...(largest.method === "POST" ? { body: "{}" } : {}) });
  const largestPr = JSON.parse(Buffer.from(bodyRes.headers.get("payment-required") || "", "base64").toString("utf8") || "null");
  const body = await bodyRes.json().catch(() => ({}));
  const keysDoc = await (await fetch(`${rig.url}/.well-known/agent402-offer-jwks.json`)).json().catch(() => ({}));
  const offerV = verifyOffer(body[OFFER_BODY_FIELD], { keys: keysDoc.keys, paymentRequired: largestPr, method: largest.method });
  ok(offerV.valid && offerV.record.accepts.length === largestPr?.accepts?.length, `the largest 402's body carries the signed offer over every accept it quotes (${offerV.reason || `${offerV.record.accepts.length} digests`})`);
  const pqV = verifyOfferPostQuantum(body[OFFER_BODY_FIELD], body[OFFER_PQ_BODY_FIELD], { keys: keysDoc.postQuantum?.keys || [] });
  ok(pqV.valid, `and its second (ML-DSA-65) signature, which verifies (${pqV.reason || pqV.kid})`);
  // Body only: no 402 names an offer header, and the largest one's header
  // block carries neither signature (nor any part of either).
  const offerHeaderRoutes = rows.filter((r) => r.offerHeaders.length);
  ok(offerHeaderRoutes.length === 0, `no 402 carries an offer header${offerHeaderRoutes.length ? `: ${offerHeaderRoutes.slice(0, 3).map((r) => `${r.slug} ${r.offerHeaders.join(",")}`).join("; ")}` : ""}`);
  const sigParts = [body[OFFER_BODY_FIELD], body[OFFER_PQ_BODY_FIELD]].filter((v) => typeof v === "string").flatMap((v) => v.split(".")).filter((p) => p.length > 40);
  const leaked = rows.filter((r) => sigParts.some((p) => r.head.includes(p)));
  ok(sigParts.length >= 4 && leaked.length === 0, `no 402 header block carries either signature or its record${leaked.length ? `: ${leaked.slice(0, 3).map((r) => r.slug).join(", ")}` : ""}`);

  // The bound, on every route.
  console.log(`   largest 402 header blocks: ${rows.slice(0, 5).map((r) => `${r.slug} ${r.bytes}`).join(", ")}`);
  const over = rows.filter((r) => r.bytes > MAX_LOCAL_HEADER_BYTES);
  ok(over.length === 0, `every route's 402 header block is at most ${MAX_LOCAL_HEADER_BYTES} bytes on the wire (largest ${largest.slug} ${largest.bytes}, ${largest.bytes + PRODUCTION_ONLY_HEADER_BYTES} as production serves it, Node reads ${NODE_LIMIT})${over.length ? `: over on ${over.slice(0, 5).map((r) => `${r.slug} ${r.bytes}`).join(", ")}` : ""}`);

  // Node's own fetch reads the largest route's 402 with production's bytes added...
  const read = async (pad) => {
    const relay = await paddingRelay(pad);
    try {
      const r = await fetch(`${relay.url}${largest.path}`, { method: largest.method, headers: { "content-type": "application/json" }, ...(largest.method === "POST" ? { body: "{}" } : {}) });
      const pr = JSON.parse(Buffer.from(r.headers.get("payment-required") || "", "base64").toString("utf8") || "null");
      await r.arrayBuffer();
      return { status: r.status, accepts: pr?.accepts?.length || 0 };
    } catch (e) { return { error: String(e?.cause?.code || e?.message) }; } finally { relay.close(); }
  };
  const asProd = await read(PRODUCTION_ONLY_HEADER_BYTES);
  ok(asProd.status === 402 && asProd.accepts > 10, `Node's fetch reads ${largest.slug}'s 402 with production's ${PRODUCTION_ONLY_HEADER_BYTES} bytes added (${asProd.status ?? asProd.error}, ${asProd.accepts || 0} accepts)`);
  // ...and, the control, refuses it once the block is past its limit.
  const past = await read(NODE_LIMIT - largest.bytes + 64);
  ok(past.error === "UND_ERR_HEADERS_OVERFLOW", `control: past ${NODE_LIMIT} bytes the same read fails (${past.error || past.status})`);
  code = fail ? 1 : 0;
} finally {
  await rig.stop();
  stub.closeAllConnections?.(); stub.close();
  chain.server.closeAllConnections?.(); chain.server.close();
}
console.log(`\ntest-402-header-budget: ${pass} passed, ${fail} failed`);
process.exit(code);
