#!/usr/bin/env node
// Naming Gateway batched networks past the default ones (arc, base) never
// takes another offer off a 402 and never grows a 402 past its budget.
//
// A batched accept on a network beyond the defaults is charged to the route's
// 402 budget with room kept for the MPP session challenge
// (src/gateway-nanopayments.js GATEWAY_EXTRA_RESERVE_BYTES; src/payments.js),
// because src/mpp-sessions.js leaves the session offer out first when a 402's
// headers would pass its budget. This boots THIS tree twice with every rail and
// switch on (the configuration scripts/test-402-header-budget.js measures),
// once with the default networks and once naming every network Gateway settles
// that our plain offer carries, reads every route's unpaid 402 in each, and
// fails when, on any route:
//   - an offer the default boot carried is missing (a session challenge, a
//     Lightning wire, an MPP challenge, any accept);
//   - an accept other than a batched one beyond the defaults differs (its
//     payTo aside, as each boot makes its own test wallets, and a Lightning
//     accept's invoice and refund token, minted per request);
//   - the header block passes the budget test-402-header-budget.js holds.
// The control that a named network does ride where a route has room is in
// scripts/test-gateway-nanopayments.js (a route with room carries Polygon, the
// same route with none does not).
//
//   node scripts/test-gateway-extra-networks-402.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { connect } from "node:net";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { generatePrivateKey } from "viem/accounts";
import { Challenge } from "mppx";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import { RAILS } from "../src/rails.js";
import { GATEWAY_NETWORK_NAMES, GATEWAY_BUDGET_FREE_CAIP2, DEFAULT_NETWORKS } from "../src/gateway-nanopayments.js";
import { USDC_DOMAIN_BY_NETWORK } from "../src/evm-usdc-domain.js";

// The budget scripts/test-402-header-budget.js holds every route to.
const MAX_LOCAL_HEADER_BYTES = 16_384 - 1_100 - 512;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const pem = (k) => Buffer.from(k.export({ type: "pkcs8", format: "pem" })).toString("base64");

const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const ARC = "eip155:5042", BASE = "eip155:8453";
const FACILITATOR_ADDRESS = "0x000000000000000000000000000000000000bEEF";
const exact = (network, extra) => ({ x402Version: 2, scheme: "exact", network, ...(extra ? { extra } : {}) });
const SUPPORTED = {
  "/supported": [
    ...RAILS.filter((r) => r.chainId && r.caip2 !== ARC).map((r) => exact(r.caip2)),
    { x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: FACILITATOR_ADDRESS } },
    exact(SOL, { feePayer: "FAC42xNoVBZctsRJqwNcRZnXCwmGZvfHcZLD7hQPXuwu" }),
  ],
  "/avm/supported": [exact(RAILS.find((r) => r.name === "Algorand").caip2, { feePayer: "A".repeat(58) })],
  "/up/api.circle.com/v1/facilitator/x402/supported": [{ ...exact(ARC, { name: "USDC", version: "2" }), asset: USDC_DOMAIN_BY_NETWORK[ARC].asset }],
  // Gateway lists its batched kind on every network the option can name.
  "/up/gateway-api.circle.com/v1/x402/supported": Object.values(GATEWAY_NETWORK_NAMES).map((n) => exact(n, { name: "GatewayWalletBatched", version: "1", verifyingContract: FACILITATOR_ADDRESS, minValiditySeconds: 604800, assets: [{ symbol: "USDC", address: USDC_DOMAIN_BY_NETWORK[n].asset, decimals: 6 }] })),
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

/** Every catalog route's unpaid 402 under one network list: slug -> { bytes, offers }. */
async function readAll(networks, label) {
  const rig = await bootPaidWires({ label, env: {
  BASE_URL: "https://agent402.tools", // the host rides in every resource URL and realm
  PAYMENT_NETWORKS: "base,polygon,arbitrum,monad,avalanche,sei,optimism,robinhood,celo,ink,arc,solana,stellar,algorand",
  PAYAI_FACILITATOR_URL: F, INK_FACILITATOR_URL: F, MONAD_FACILITATOR_URL: F, ROBINHOOD_FACILITATOR_URL: F, ALGORAND_FACILITATOR_URL: `${F}/avm`,
  CELO_FACILITATOR_URL: F, CELO_FACILITATOR_KEY: "stub-key", SOLVADOR_FACILITATOR_URL: F, SOLVADOR_KEY: "stub-key",
  X402_UPTO_NETWORKS: BASE, BASE_BUILDER_CODE: "bc_challenge", GATEWAY_NANOPAYMENTS: "on", GATEWAY_NANOPAYMENT_NETWORKS: networks, CIRCLE_FACILITATOR_API_KEY: "stub-key",
  UPSTREAM_STUB_HOSTS: "api.circle.com,gateway-api.circle.com", UPSTREAM_STUB_URL: F, NETWORK_PRICE_PREMIUMS: "", NETWORK_PRICE_FLOORS: "",
  // Key-gated routes mount with placeholders (only the unpaid 402 is read).
  X_BEARER_TOKEN: "placeholder", NEYNAR_API_KEY: "placeholder", TYPESAFE_API_KEY: "placeholder", BRAVE_API_KEY: "placeholder", RUGCHECK_TOOLS: "on", OPENROUTER_TTS_ENABLED: "true",
  TEMPO_CURRENCY: "usdc,pathusd",
  STRIPE_SECRET_KEY: "sk_test_header_budget_placeholder", STRIPE_PROFILE_ID: "profile_header_budget",
  // MPP sessions offered as production runs them after this release: an
  // operator key and no MPP_SESSION_SLUGS allowlist (pinned empty, so a shell
  // that sets one cannot narrow the routes measured).
  TEMPO_SESSION_OPERATOR_KEY: generatePrivateKey(), MPP_SESSION_STORE: "memory", MPP_SESSION_SLUGS: "",
  OFFER_SIGNING_KEY: pem(generateKeyPairSync("ed25519").privateKey), OFFER_SIGNING_KEY_ID: "o1-header-budget",
  // The three Lightning wires on a test wallet held in memory; the sweep below
  // asks for one invoice per GET route, so the per-address mint pace is raised.
  MPP_LIGHTNING: "on", X402_LNBTC: "on", L402: "on", LIGHTNING_NETWORK: "mainnet", LIGHTNING_WALLET_MNEMONIC: `test-fake:${randomBytes(6).toString("hex")}`,
  LIGHTNING_MEMORY_STORE: "on", LIGHTNING_TEST_RATE_USD: "90000", LIGHTNING_MINT_MAX_PER_IP_MIN: "10000", LIGHTNING_MINT_MAX_PER_MIN: "100000",
} });
  const { hostname: HOST, port: PORT } = new URL(rig.url);
  const rawRead = (path, method) => new Promise((resolve, reject) => {
    const s = connect({ host: HOST, port: Number(PORT) });
    let buf = Buffer.alloc(0);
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
      s.destroy();
      resolve({ status: Number(statusLine.split(" ")[1]), bytes: end + 4, headers });
    });
    const body = method === "POST" ? "{}" : "";
    s.write(`${method} ${path} HTTP/1.1\r\nHost: ${HOST}:${PORT}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
  });
  const out = new Map();
  try {
    const pricing = await (await fetch(`${rig.url}/api/pricing`)).json();
    const queue = (pricing.endpoints || []).filter((e) => e.path && e.method);
    const worker = async () => {
      while (queue.length) {
        const e = queue.shift();
        const r = await rawRead(e.path, e.method).catch(() => null);
        if (!r || r.status !== 402 || !r.headers["payment-required"]) continue;
        let pr = null;
        try { pr = JSON.parse(Buffer.from(r.headers["payment-required"], "base64").toString("utf8")); } catch { pr = null; }
        const accepts = (pr?.accepts || []).map((a) => {
          const extraNet = a.extra?.name === "GatewayWalletBatched" && !GATEWAY_BUDGET_FREE_CAIP2.has(a.network);
          return { key: `${a.scheme}|${a.network}|${a.extra?.name || ""}`, extraNet, text: JSON.stringify({ ...a, payTo: undefined, extra: a.extra && typeof a.extra === "object" ? { ...a.extra, invoice: undefined, refundToken: undefined } : a.extra }) };
        });
        const www = r.headers["www-authenticate"] || "";
        let list = [];
        try { list = Challenge.deserializeList(www.replace(/^L402 [^,]*, [^,]*(, |$)/, "")); } catch { list = []; }
        const challenges = [...(/^L402 |, L402 /.test(www) ? ["l402"] : []), ...list.map((c) => `${c.method}:${c.intent || ""}`)].sort();
        out.set(e.slug, { bytes: r.bytes, accepts, challenges });
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally { await rig.stop(); }
  return out;
}

let code = 1;
try {
  const all = Object.keys(GATEWAY_NETWORK_NAMES).join(",");
  ok(all.split(",").length > DEFAULT_NETWORKS.split(",").length, `the option can name networks past the defaults (${all})`);
  const before = await readAll(DEFAULT_NETWORKS, "gw-extra-default");
  const after = await readAll(all, "gw-extra-all");
  ok(before.size > 400 && after.size === before.size, `both boots answered every paid 402 (${before.size}, ${after.size})`);
  const sessionsBefore = [...before.values()].filter((r) => r.challenges.includes("tempo:session")).length;
  ok(sessionsBefore > 100, `control: the session offer is on many routes (${sessionsBefore})`);
  const lostOffer = [], changed = [], over = [];
  let extras = 0;
  for (const [slug, b] of before) {
    const a = after.get(slug);
    if (!a) { lostOffer.push(`${slug} (no 402)`); continue; }
    for (const c of b.challenges) if (!a.challenges.includes(c)) lostOffer.push(`${slug} ${c}`);
    const keep = (r) => r.accepts.filter((x) => !x.extraNet).map((x) => x.text).join("\n");
    if (keep(a) !== keep(b)) {
      changed.push(slug);
      if (changed.length === 1) { const x = keep(b).split("\n"), y = keep(a).split("\n"); const i = x.findIndex((l, k) => l !== y[k]); console.log(`   first difference on ${slug}:\n   - ${x[i]}\n   + ${y[i]}`); }
    }
    extras += a.accepts.filter((x) => x.extraNet).length;
    if (a.bytes > MAX_LOCAL_HEADER_BYTES) over.push(`${slug} ${a.bytes}`);
  }
  ok(lostOffer.length === 0, `naming every network takes no offer off any route${lostOffer.length ? `: ${lostOffer.slice(0, 8).join(", ")}` : ""}`);
  ok(changed.length === 0, `every other accept is unchanged on every route${changed.length ? `: ${changed.slice(0, 8).join(", ")}` : ""}`);
  ok(over.length === 0, `every route's 402 stays at most ${MAX_LOCAL_HEADER_BYTES} bytes${over.length ? `: ${over.slice(0, 5).join(", ")}` : ""}`);
  console.log(`   batched accepts beyond the default networks carried with every rail on: ${extras}`);
  code = fail ? 1 : 0;
} finally {
  stub.closeAllConnections?.(); stub.close();
}
console.log(`\ntest-gateway-extra-networks-402: ${pass} passed, ${fail} failed`);
process.exit(code);
