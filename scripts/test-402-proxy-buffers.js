#!/usr/bin/env node
// Our 402 against the header limits buyers' stacks commonly run with.
//
// test-402-header-budget.js holds the whole header block under Node's 16 KB
// and test-402-real-clients.js has aiohttp, httpx, requests, undici and Go
// read it. This suite asks the remaining question: a buyer whose requests
// pass through a reverse proxy with default buffers. nginx reads an
// upstream's whole response head into one buffer (proxy_buffer_size, one
// memory page by default: 4 KB, 8 KB on some platforms) and answers 502
// "upstream sent too big header" past it; its large_client_header_buffers
// (4 x 8 KB) bound REQUEST headers, which a 402 does not grow.
//
// It boots THIS tree in paid mode with production's rails (eleven EVM chains,
// upto on Base, Solana, Stellar, Algorand, the Circle Gateway option, MPP
// Tempo and card, and the three Lightning wires) against local stubs, reads
// every route's unpaid 402 on a raw socket twice (as sent, and with
// X-Payment-Compact: 1), and:
//   - holds the limits the suite can hold: the full head under Node's 16 KB
//     with production's own header lines added, and every line of the
//     compact head under aiohttp's 8,190;
//   - holds what the Bazaar reads in both heads: the PAYMENT-REQUIRED header
//     carries the resource and the Bazaar extension whole (the listing is
//     harvested from it, and a buyer's payment echoes it back), so neither
//     form may be cut below it;
//   - prints, per proxy buffer size, how many routes' heads fit as sent and
//     compact. The compact header alone is about 7.5 KB, so no 402 that
//     carries the Bazaar listing fits a 4 or 8 KB proxy buffer: making it fit
//     means a third header form without the listing, a trade-off this suite
//     records rather than makes (the operator decides).
//
//   node scripts/test-402-proxy-buffers.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf, minOf } from "./lib/spread-safe.js";
import { createServer } from "node:http";
import { connect } from "node:net";
import { randomBytes } from "node:crypto";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { RAILS } from "../src/rails.js";
import { AIOHTTP_DEFAULT_LINE_BYTES, COMPACT_REQUEST_HEADER } from "../src/payment-required-compact.js";

const NODE_LIMIT = 16_384;
// Production's own header lines a local boot lacks (test-402-header-budget.js).
const PRODUCTION_ONLY_HEADER_BYTES = 1_100;
export const PROXY_BUFFERS = Object.freeze([4_096, 8_192]);

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ARC = "eip155:5042", BASE = "eip155:8453";
const CIRCLE_USDC = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [ARC]: "0x3600000000000000000000000000000000000000" };
const FACILITATOR_ADDRESS = "0x000000000000000000000000000000000000bEEF";
const exact = (network, extra) => ({ x402Version: 2, scheme: "exact", network, ...(extra ? { extra } : {}) });
const SUPPORTED = {
  "/supported": [
    ...RAILS.filter((r) => r.chainId && r.caip2 !== ARC).map((r) => exact(r.caip2)),
    { x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: FACILITATOR_ADDRESS } },
    exact(SOL, { feePayer: "FAC42xNoVBZctsRJqwNcRZnXCwmGZvfHcZLD7hQPXuwu" }),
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

const rig = await bootPaidWires({ label: "402-proxy-buffers", env: {
  BASE_URL: "https://agent402.tools",
  PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand",
  PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, ALGORAND_FACILITATOR_URL: `${F}/avm`,
  CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key",
  X402_UPTO_NETWORKS: BASE, BASE_BUILDER_CODE: "bc_challenge", GATEWAY_NANOPAYMENTS: "on", CIRCLE_FACILITATOR_API_KEY: "stub-key",
  UPSTREAM_STUB_HOSTS: "api.circle.com,gateway-api.circle.com", UPSTREAM_STUB_URL: F, NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
  X_BEARER_TOKEN: "placeholder", BRAVE_API_KEY: "placeholder",
  TEMPO_CURRENCY: "usdc,pathusd",
  STRIPE_SECRET_KEY: "sk_test_proxy_buffers_placeholder", STRIPE_PROFILE_ID: "profile_proxy_buffers",
  MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`,
  LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", LIGHTNING_MINT_MAX_PER_IP_MIN: "10000", LIGHTNING_MINT_MAX_PER_MIN: "100000",
} });
const { hostname: HOST, port: PORT } = new URL(rig.url);

/** One unpaid request on a raw socket: the head's bytes as sent, its lines and headers. */
const rawRead = (path, method, extra = "") => new Promise((resolve, reject) => {
  const s = connect({ host: HOST, port: Number(PORT) });
  let buf = Buffer.alloc(0);
  s.setTimeout(20_000, () => { s.destroy(); reject(new Error("timeout")); });
  s.on("error", reject);
  s.on("data", (c) => {
    buf = Buffer.concat([buf, c]);
    const end = buf.indexOf("\r\n\r\n");
    if (end < 0) return;
    const head = buf.subarray(0, end).toString("latin1");
    const [statusLine, ...lines] = head.split("\r\n");
    const headers = {};
    for (const l of lines) { const i = l.indexOf(":"); headers[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim(); }
    s.destroy();
    resolve({ status: Number(statusLine.split(" ")[1]), bytes: end + 4, longestLine: maxOf(lines.map((l) => l.length)), headers });
  });
  const body = method === "POST" ? "{}" : "";
  s.write(`${method} ${path} HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n${extra}Connection: close\r\n\r\n${body}`);
});
const prOf = (h) => { try { return JSON.parse(Buffer.from(h["payment-required"] || "", "base64").toString("utf8")); } catch { return null; } };

let code = 1;
try {
  const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
  const queue = (pricing.endpoints || []).filter((e) => e.path && e.method);
  const rows = [];
  const worker = async () => {
    while (queue.length) {
      const e = queue.shift();
      const full = await rawRead(e.path, e.method).catch(() => null);
      if (!full || full.status !== 402 || !full.headers["payment-required"]) continue;
      const compact = await rawRead(e.path, e.method, `${COMPACT_REQUEST_HEADER}: 1\r\n`).catch(() => null);
      rows.push({ slug: e.slug, full, compact, fullPr: prOf(full.headers), compactPr: compact ? prOf(compact.headers) : null });
    }
  };
  await Promise.all(Array.from({ length: 3 }, worker));
  ok(rows.length > 400, `the booted target answered ${rows.length} paid 402s`);
  const maxAccepts = maxOf(rows.map((r) => r.fullPr?.accepts?.length || 0));
  ok(maxAccepts >= 15, `the full 402 carries production's accepts (up to ${maxAccepts})`);

  // What the Bazaar reads stays in both forms.
  const noListing = rows.filter((r) => !r.fullPr?.extensions?.bazaar || !r.fullPr?.resource || !r.compactPr?.extensions?.bazaar || JSON.stringify(r.compactPr.extensions.bazaar) !== JSON.stringify(r.fullPr.extensions.bazaar) || JSON.stringify(r.compactPr.resource) !== JSON.stringify(r.fullPr.resource));
  ok(noListing.length === 0, `both heads carry the resource and the Bazaar extension whole${noListing.length ? ` (not on ${noListing.slice(0, 4).map((r) => r.slug).join(", ")})` : ""}`);

  // The limits held.
  const nodeOver = rows.filter((r) => r.full.bytes + PRODUCTION_ONLY_HEADER_BYTES > NODE_LIMIT);
  ok(nodeOver.length === 0, `Node (${NODE_LIMIT} bytes per head): every full head fits with production's lines added${nodeOver.length ? ` (over: ${nodeOver.slice(0, 4).map((r) => `${r.slug} ${r.full.bytes}`).join(", ")})` : ""}`);
  const lineOver = rows.filter((r) => !r.compact || r.compact.longestLine > AIOHTTP_DEFAULT_LINE_BYTES);
  ok(lineOver.length === 0, `aiohttp (${AIOHTTP_DEFAULT_LINE_BYTES} bytes per line): every compact head's lines fit${lineOver.length ? ` (over: ${lineOver.slice(0, 4).map((r) => `${r.slug} ${r.compact?.longestLine}`).join(", ")})` : ""}`);
  const grew = rows.filter((r) => r.compact && r.compact.bytes > r.full.bytes);
  ok(grew.length === 0, "the compact head is never larger than the full one");
  ok(rows.some((r) => r.full.longestLine > AIOHTTP_DEFAULT_LINE_BYTES), "control: some full head has a line past aiohttp's limit (the compact form is what that client reads)");

  // The proxy buffers: measured and printed, the trade-off recorded.
  const fullMax = maxOf(rows.map((r) => r.full.bytes + PRODUCTION_ONLY_HEADER_BYTES));
  const compactMax = maxOf(rows.map((r) => (r.compact?.bytes || 0) + PRODUCTION_ONLY_HEADER_BYTES));
  const compactMin = minOf(rows.map((r) => (r.compact?.bytes || 0) + PRODUCTION_ONLY_HEADER_BYTES));
  for (const buf of PROXY_BUFFERS) {
    const fullFit = rows.filter((r) => r.full.bytes + PRODUCTION_ONLY_HEADER_BYTES <= buf).length;
    const compactFit = rows.filter((r) => r.compact && r.compact.bytes + PRODUCTION_ONLY_HEADER_BYTES <= buf).length;
    console.log(`   proxy buffer ${buf} bytes: full head fits on ${fullFit} of ${rows.length} routes, compact on ${compactFit}`);
  }
  console.log(`   head bytes as production serves them: full up to ${fullMax}, compact ${compactMin} to ${compactMax}`);
  ok(fullMax > compactMax && compactMax > 0, "the measurements were taken (full and compact heads read on every route)");
  code = fail ? 1 : 0;
} finally {
  await rig.stop();
  stub.closeAllConnections?.(); stub.close();
}
console.log(`\ntest-402-proxy-buffers: ${pass} passed, ${fail} failed`);
process.exit(code);
