#!/usr/bin/env node
// scripts/test-challenge-size.js against a booted target with MPP sessions
// (src/mpp-sessions.js) and signed offers (src/offer-signing.js) both on.
//
// The ceiling suite reads production, where both are off until their
// switches are set; this one boots THIS tree in paid mode with every rail in
// RAILS, both Tempo currencies, upto, the Circle Gateway option and the builder
// code (facilitators stubbed), so each 402 is the size production's is, proves
// the 402s carry the session challenge and the signed offer, and then runs the
// ceiling suite unchanged against it.
//
// The bar: every 402's total response headers, with what the CDN in front of
// production adds counted in, stay at or under 15,484 bytes, which leaves 900
// under the 16,384 a Node client reads.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { createServer, request } from "node:http";
import { generateKeyPairSync } from "node:crypto";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import { Challenge } from "mppx";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { OFFER_BODY_FIELD, OFFER_JWKS_PATH, verifyOffer } from "../src/offer-signing.js";
import { RAILS } from "../src/rails.js";

// 16,384 less the 900 bytes every 402 leaves free.
const MAX_TOTAL_HEADER_BYTES = 16_384 - 900;
// What production's 402 carries that this boot's does not, in bytes, read from
// production's 402s: the CDN's and the host's own header lines, less the
// connection lines a direct boot sends, and the fee payer named in both Tempo
// challenges. About 640 together; rounded up, since some of them vary.
const PRODUCTION_ONLY_HEADER_BYTES = 700;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const pem = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");

// One facilitator stub for every rail, and Circle's two hosts behind it.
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

const rig = await bootPaidWires({ label: "challenge-size-sessions", env: {
  BASE_URL: "https://agent402.tools", // the host rides in every resource URL
  PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand",
  PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, ALGORAND_FACILITATOR_URL: `${F}/avm`,
  CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key",
  X402_UPTO_NETWORKS: BASE, BASE_BUILDER_CODE: "bc_challenge", GATEWAY_NANOPAYMENTS: "on", CIRCLE_FACILITATOR_API_KEY: "stub-key",
  UPSTREAM_STUB_HOSTS: "api.circle.com,gateway-api.circle.com", UPSTREAM_STUB_URL: F, NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
  // Key-gated routes mount with placeholders (only the unpaid 402 is read).
  X_BEARER_TOKEN: "placeholder", NEYNAR_API_KEY: "placeholder", TYPESAFE_API_KEY: "placeholder", BRAVE_API_KEY: "placeholder", RUGCHECK_TOOLS: "on", OPENROUTER_TTS_ENABLED: "true",
  TEMPO_CURRENCY: "usdc,pathusd",
  TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory",
  OFFER_SIGNING_KEY: pem(generateKeyPairSync("ed25519").privateKey), OFFER_SIGNING_KEY_ID: "o1-challenge-size",
} });
// A raised header limit: an oversized 402 is what this suite measures.
const read = (path, method) => new Promise((resolve, reject) => {
  const q = request(`${rig.url}${path}`, { method, headers: { "content-type": "application/json" }, maxHeaderSize: 262144, timeout: 20000 }, (r) => {
    let text = ""; r.setEncoding("utf8"); r.on("data", (c) => { text += c; }); r.on("end", () => resolve({ status: r.statusCode, headers: r.headers, rawHeaders: r.rawHeaders, text }));
  });
  q.on("timeout", () => q.destroy(new Error("timeout")));
  q.on("error", reject);
  q.end(method === "POST" ? "{}" : undefined);
});
let code = 1;
try {
  // Live control: the extras the ceiling is judged with are really on the 402s.
  const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
  const { keys } = await (await fetch(`${rig.url}${OFFER_JWKS_PATH}`)).json();
  const endpoints = (pricing.endpoints || []).filter((e) => e.path && e.method);
  let withSession = 0, withOffer = 0, read402 = 0, biggest = { total: 0 };
  const noOffer = [], badOffer = [], networks = new Set();
  for (const e of endpoints) {
    const r = await read(e.path, e.method).catch(() => null);
    if (!r || r.status !== 402) continue;
    read402++;
    let list = [];
    try { list = Challenge.deserializeList(r.headers["www-authenticate"] || ""); } catch { list = []; }
    if (list.some((c) => c.method === "tempo" && c.intent === "session")) withSession++;
    let body = {}, pr = null;
    try { body = JSON.parse(r.text); pr = JSON.parse(Buffer.from(r.headers["payment-required"], "base64").toString("utf8")); } catch { /* reported below */ }
    for (const a of pr?.accepts || []) networks.add(a.network);
    if (body[OFFER_BODY_FIELD]) {
      withOffer++;
      if (!verifyOffer(body[OFFER_BODY_FIELD], { keys, method: e.method, paymentRequired: pr }).valid) badOffer.push(e.slug);
    } else noOffer.push(e.slug);
    let total = 20 + PRODUCTION_ONLY_HEADER_BYTES;
    for (const s of r.rawHeaders) total += s.length + 2;
    if (total > biggest.total) biggest = { total, slug: e.slug };
  }
  ok(read402 > 100, `the booted target answered ${read402} paid 402s`);
  ok(RAILS.every((r) => networks.has(r.caip2)), `they offer every rail${RAILS.every((r) => networks.has(r.caip2)) ? "" : ` (missing ${RAILS.filter((r) => !networks.has(r.caip2)).map((r) => r.name).join(", ")})`}`);
  ok(withSession > 0, `${withSession} of them carry the session challenge`);
  ok(withOffer === read402, `${withOffer} of ${read402} carry a signed offer${noOffer.length ? ` (none on ${noOffer.slice(0, 5).join(", ")})` : ""}`);
  ok(badOffer.length === 0, `every signed offer verifies against its own 402${badOffer.length ? ` (not on ${badOffer.slice(0, 5).join(", ")})` : ""}`);
  ok(biggest.total <= MAX_TOTAL_HEADER_BYTES, `the largest 402 is ${biggest.total} total header bytes as production serves it (${biggest.slug}; at most ${MAX_TOTAL_HEADER_BYTES})`);
  // The ceiling suite itself, unchanged, against the booted target.
  const r = spawnSync(process.execPath, [fileURLToPath(new URL("./test-challenge-size.js", import.meta.url))], {
    env: { ...process.env, TARGET_URL: rig.url, CHALLENGE_LOCAL_BOOT: "", MAX_TOTAL_HEADER_BYTES: String(MAX_TOTAL_HEADER_BYTES - PRODUCTION_ONLY_HEADER_BYTES) }, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  const out = `${r.stdout || ""}${r.stderr || ""}`;
  for (const line of out.split("\n")) if (/^(FAIL|WARNING|largest|ok - no )/.test(line)) console.log(`  | ${line}`);
  ok(r.status === 0 && /^OK: /m.test(out), `the ceiling suite passes against the target with sessions and offers on (exit ${r.status})`);
  ok(!/SKIPPED: nothing to measure/.test(out), "the ceiling suite measured paid 402s, not a free-mode boot");
  code = fail ? 1 : 0;
} finally {
  await rig.stop();
  stub.closeAllConnections?.(); stub.close();
}
console.log(`\ntest-challenge-size-sessions: ${pass} passed, ${fail} failed`);
process.exit(code);
