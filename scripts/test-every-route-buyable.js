#!/usr/bin/env node
// Every listed route can be bought on every leg its 402 sells it on, and its
// answer fits every store on its delivery path. Offline.
//
// The class this pins: a listed route that our own keep-alive, a listing
// pass, the canary or an ordinary buyer cannot pay on one of the legs we sell
// it on (an accept the shared client cannot read, a payment refused between
// the 402 and the facilitator, a settle that never happens), or whose answer
// is charged and then dropped by a store too small for it. Each instance used
// to be found in production one route at a time.
//
// One server boots in paid mode on port 0, offline (scripts/lib/buyability-
// preload.js), with every rail of src/rails.js configured against local stub
// facilitators that verify and settle what they are sent, the production
// facilitator order (a first and a second facilitator on Base and Solana),
// the second Solana facilitator's split (SOLANA_FACILITATOR_URL) and the
// operator-tagged settle preference. Then, for EVERY route /api/pricing
// lists, with its published example (its keep-alive fromInput when it has
// one, else its listing-pass input from scripts/listing-inputs.json, else its
// /openapi-full.json example):
//
//   1. the unpaid 402 is read and every accept it carries is a leg: a
//      (network, scheme) pair, plus the tagged Solana leg when Solana is
//      offered. Each leg's accept must be one the shared client guard
//      (scripts/lib/buyer-guard.js guardCappedSigning) reads;
//   2. each leg is paid with the client code our own buyers use:
//      scripts/refresh-bazaar.js buildPayClient and buyOnce (the keep-alive,
//      jobs followed) for exact and upto on Base; the canary's guarded
//      x402 client for exact on every other EVM chain (Arc through Circle's
//      facilitator host, redirected to the stub); and
//      scripts/registry-listing-pass.js buildPayFetchFor (plus legHeaders for
//      the tagged leg) for Solana. Stellar and Algorand are paid with the
//      payments scripts/lib/paid-wires-rig.js builds (the canary's own clients
//      for them sign against a live ledger). A fresh wallet per call, so the
//      stub's settle log says which call settled;
//   3. each leg must end 200 with a settlement at the stub, unless the route
//      carries a named exemption from the lists in code
//      (scripts/lib/keepalive-plan.js exemptKind: lasting-effect, quoted with
//      no fromInput, model-priced, route-execute), which is reported, never
//      silently passed;
//   4. each answer must fit the stores on its delivery path, their caps read
//      from their modules: the replay store (src/idempotency-limits.js
//      IDEM_MAX_BODY_BYTES, which also bounds the connector's replay of a
//      paid call) for every paid answer, and the job and task record
//      (src/job-result-ceiling.js jobResultCeilingBytes when it exists, else
//      src/mcp-tasks.js TASK_MAX_RESULT_DEFAULT_BYTES) for a route that runs
//      as a job. A size pass then buys every job route once more on Base with
//      the Video API stub answering the largest clip the code admits, so a
//      clip route's worst case meets the same stores.
//
// Upstreams are never reached: the model aggregator, the embeddings host and
// the Video API are local stubs, and the cost table is the repo's format
// example with its prices made small (a placeholder fee never refuses a
// quote). A handler that cannot answer offline (a refused outbound read, a 5xx
// from an upstream or key this boot lacks, a bundle or pack whose leg was so
// answered) answers its own published example instead, counted per slug
// (scripts/lib/buyability-preload.js); a handler that refuses its input with
// no such cause fails the leg. Nothing is spent.
//
//   node scripts/test-every-route-buyable.js
//   BUYABLE_ONLY=hash,uuid node scripts/test-every-route-buyable.js   (a local narrowing; refused under CI)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/own-stats.js";
import { createServer } from "node:http";
import { randomBytes, generateKeyPairSync } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

const T0 = Date.now();
const ROOT = new URL("..", import.meta.url);
const ONLY = String(process.env.BUYABLE_ONLY || "").split(",").map((s) => s.trim()).filter(Boolean);
if (ONLY.length && process.env.CI) { console.error("FAIL - BUYABLE_ONLY narrows the suite and is refused under CI"); process.exit(1); }
const CONCURRENCY = Math.max(1, Number(process.env.BUYABLE_CONCURRENCY) || 12);
const OPERATOR_TOKEN = "buyability-operator-token-" + randomBytes(8).toString("hex");

// ---------------------------------------------------------------------------
// This process is offline too: the buyers' clients reach only loopback. The
// Solana client's two chain reads (the mint, a recent blockhash) are answered
// here, as a mainnet RPC would answer them.
const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const BASE = "eip155:8453";
const { base58Encode, svmTransferAuthority } = await import("../src/svm-payer.js");
const { ALGORAND_MAINNET_CAIP2 } = await import("../src/avm-network.js");
const { ARC_CAIP2, ARC_USDC } = await import("../src/circle-facilitator.js");
const { STELLAR_USDC_ISSUER } = await import("../src/stellar-confirm.js");
const stellar = await import("@stellar/stellar-sdk");
const algosdk = (await import("algosdk")).default;
const realFetch = globalThis.fetch;
const solRpc = (body) => {
  const out = (result) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body?.id ?? 1, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (body?.method === "getAccountInfo") {
    const data = Buffer.alloc(82);
    data.writeUInt32LE(0, 0); data.writeBigUInt64LE(10n ** 15n, 36); data[44] = 6; data[45] = 1;
    return out({ context: { slot: 1 }, value: { data: [data.toString("base64"), "base64"], executable: false, lamports: 1461600, owner: "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", rentEpoch: 0, space: 82 } });
  }
  if (body?.method === "getLatestBlockhash") return out({ context: { slot: 1 }, value: { blockhash: base58Encode(randomBytes(32)), lastValidBlockHeight: 1000 } });
  return out(null);
};
globalThis.fetch = async function offlineClient(input, init) {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  if (/^(127\.0\.0\.1|localhost|\[::1\])$/.test(url.hostname)) return realFetch(input, init);
  if (url.hostname === "api.mainnet-beta.solana.com") {
    let body = null; try { body = JSON.parse(typeof init?.body === "string" ? init.body : await new Request(input, init).text()); } catch { /* none */ }
    return solRpc(body);
  }
  throw new TypeError(`offline test: the buyer tried to reach ${url.hostname}`);
};

// ---------------------------------------------------------------------------
// Stub facilitators (one server, one path prefix each) and the model upstream.
const solFeePayer = () => base58Encode(randomBytes(32));
const FAC = {
  cdp: { solana: solFeePayer() },
  payai: { solana: solFeePayer() },
  sol2: { solana: solFeePayer() },
  celo: {}, monad: {}, ink: {}, robinhood: {},
  stellar: {}, avm: {}, circle: {},
};
// Stellar and Algorand payments as the paid-wires rig builds them
// (scripts/lib/paid-wires-rig.js): the signed blob names its payer here.
const manualPayers = new Map();
const blobOf = (p) => (typeof p.transaction === "string" ? p.transaction : Array.isArray(p.paymentGroup) ? p.paymentGroup[0] : null);
const settled = new Map(); // payer (lower-case) -> [{ fac, network, scheme, amount }]
const facLog = { verify: 0, settle: 0 };
const payerOf = (j) => {
  const p = j?.paymentPayload?.payload || {};
  if (p.authorization?.from) return String(p.authorization.from).toLowerCase();
  if (p.permit2Authorization?.from) return String(p.permit2Authorization.from).toLowerCase();
  if (manualPayers.has(blobOf(p))) return manualPayers.get(blobOf(p));
  if (typeof p.transaction === "string") { try { return svmTransferAuthority(p.transaction)?.authority || ""; } catch { return ""; } }
  return "";
};
const kindsOf = (name, evmNets) => {
  const k = [];
  if (name === "cdp" || name === "payai") {
    for (const n of evmNets.filter((x) => ["eip155:8453", "eip155:137", "eip155:42161"].includes(x))) k.push({ x402Version: 2, scheme: "exact", network: n });
    k.push({ x402Version: 2, scheme: "upto", network: BASE, extra: { facilitatorAddress: UPTO_FACILITATOR } });
  }
  const own = { celo: "eip155:42220", monad: "eip155:143", ink: "eip155:57073", robinhood: "eip155:4663" }[name];
  if (own) k.push({ x402Version: 2, scheme: "exact", network: own });
  if (FAC[name]?.solana) k.push({ x402Version: 2, scheme: "exact", network: SOL, extra: { feePayer: FAC[name].solana } });
  if (name === "stellar") k.push({ x402Version: 2, scheme: "exact", network: "stellar:pubnet", extra: { areFeesSponsored: true } });
  if (name === "avm") k.push({ x402Version: 2, scheme: "exact", network: ALGORAND_MAINNET_CAIP2 });
  if (name === "circle") k.push({ x402Version: 2, scheme: "exact", network: ARC_CAIP2, asset: ARC_USDC.asset, extra: { name: "USDC", version: "2" } });
  return k;
};
let EVM_NETS = [];
let clipBytes = 4096;
let videoContentHits = 0;
// A 10 s 720p clip with sound, as measured (src/job-result-ceiling.js on the
// branch that bounds the download says the same); used only where the code
// sets no bound of its own.
const MEASURED_CLIP_BYTES = 25 * 1000 * 1000;
const clips = new Map();
const clipOf = (n) => { if (!clips.has(n)) clips.set(n, Buffer.alloc(n, 0x42)); return clips.get(n); };
const UPTO_FACILITATOR = "0x" + randomBytes(20).toString("hex");
const readBody = (req) => new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c).toString("utf8"))); });
const stubHits = new Map();
const stub = createServer(async (req, res) => {
  stubHits.set(req.method + " " + req.url, (stubHits.get(req.method + " " + req.url) || 0) + 1);
  const body = await readBody(req);
  const reply = (status, obj, type = "application/json") => { res.writeHead(status, { "content-type": type }); res.end(typeof obj === "string" || Buffer.isBuffer(obj) ? obj : JSON.stringify(obj)); };
  let j = {}; try { j = JSON.parse(body || "{}"); } catch { /* not JSON */ }
  // Circle's facilitator (Arc) is reached at its fixed host through the
  // preload's UPSTREAM_STUB_HOSTS redirect.
  const path = req.url.split("?")[0].replace(/^\/up\/api\.circle\.com\/v1\/facilitator\/x402\//, "/fac/circle/");
  let m = /^\/fac\/([a-z0-9]+)\/(supported|verify|settle)$/.exec(path);
  if (m) {
    const [, name, kind] = m;
    if (kind === "supported") {
      const kinds = kindsOf(name, EVM_NETS);
      const signers = FAC[name]?.solana ? { [SOL]: [FAC[name].solana] } : {};
      return reply(200, { x402Version: 2, kinds, extensions: ["bazaar"], signers });
    }
    const payer = payerOf(j);
    const network = j?.paymentRequirements?.network || "";
    if (kind === "verify") { facLog.verify++; return reply(200, { isValid: true, payer }); }
    facLog.settle++;
    const tx = network.startsWith("solana:") ? base58Encode(randomBytes(64)) : "0x" + randomBytes(32).toString("hex");
    const row = { fac: name, network, scheme: j?.paymentRequirements?.scheme || "", amount: String(j?.paymentRequirements?.amount || "") };
    if (!settled.has(payer)) settled.set(payer, []);
    settled.get(payer).push(row);
    return reply(200, { success: true, transaction: tx, network, payer });
  }
  // Balance reads: every payer holds plenty (the in-flight cover reads them).
  m = /^\/algod\/v2\/accounts\/([A-Z2-7]{58})\/assets\/(\d+)$/.exec(path);
  if (m) return reply(200, { "asset-holding": { amount: 1e12, "asset-id": Number(m[2]), "is-frozen": false }, round: 1 });
  m = /^\/horizon\/accounts\/(G[A-Z2-7]{55})$/.exec(path);
  if (m) return reply(200, { id: m[1], balances: [{ balance: "5.0000000", asset_type: "native" }, { balance: "100000.0000000", asset_type: "credit_alphanum4", asset_code: "USDC", asset_issuer: STELLAR_USDC_ISSUER }] });
  if (path.startsWith("/horizon")) return reply(404, {});
  if (path === "/rpc") return reply(200, { jsonrpc: "2.0", id: j.id ?? 1, result: "0x0" });
  // The model aggregator (OPENROUTER_STUB_URL) and the embeddings host (OPENAI_STUB_URL).
  if (path.startsWith("/llm")) {
    if (/chat\/completions$/.test(path)) return reply(200, { id: "gen-stub", object: "chat.completion", created: Math.floor(Date.now() / 1000), model: j.model || "stub/model", choices: [{ index: 0, message: { role: "assistant", content: "A stub answer from the local model upstream." }, finish_reason: "stop" }], usage: { prompt_tokens: 12, completion_tokens: 9, total_tokens: 21, cost: 0.00002 } });
    if (/\/embeddings$/.test(path)) { const n = Array.isArray(j.input) ? j.input.length : 1; return reply(200, { object: "list", data: Array.from({ length: n }, (_, index) => ({ object: "embedding", index, embedding: [0.01, 0.02, 0.03] })), model: j.model || "text-embedding-3-small", usage: { prompt_tokens: n, total_tokens: n } }); }
    if (/\/images$/.test(path)) return reply(200, { created: Math.floor(Date.now() / 1000), data: [{ b64_json: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
    if (/audio\/speech/.test(path)) return reply(200, Buffer.alloc(2048, 7), "audio/mpeg");
    // The Video API: a submit finished at once, its status, and the clip
    // (clipBytes long: small in the leg pass, the worst case in the size pass).
    if (req.method === "POST" && /\/videos$/.test(path)) return reply(200, { id: `vid_${randomBytes(6).toString("hex")}`, status: "completed", usage: { cost: 0 } });
    if (/\/videos\/[^/]+\/content$/.test(path)) { videoContentHits++; return reply(200, clipOf(clipBytes), "video/mp4"); }
    if (/\/videos\/[^/]+$/.test(path)) return reply(200, { id: path.split("/").pop(), status: "completed", usage: { cost: 0 } });
    if (/\/endpoints$/.test(path)) return reply(200, { data: { endpoints: [] } });
    return reply(200, { data: [] });
  }
  reply(404, { error: "no such route on the stub" });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const F = `http://127.0.0.1:${stub.address().port}`;

// ---------------------------------------------------------------------------
// The rails we sell (src/rails.js), offered in the boot under their names.
const { RAILS } = await import("../src/rails.js");
const { NETWORKS } = await import("../src/payments.js");
const nameOf = Object.fromEntries(Object.entries(NETWORKS).map(([n, c]) => [c, n]));
const railNames = RAILS.map((r) => nameOf[r.caip2]).filter(Boolean);
EVM_NETS = RAILS.map((r) => r.caip2).filter((c) => c.startsWith("eip155:"));

// The cost table: the repo's format example (placeholders only), every
// price in it made small. The suite judges the payment path, not a margin, so
// no quote may be refused because a placeholder fee exceeds a list price; the
// factors, shares and token bounds keep their values.
const KEEP = new Set(["markup", "gemini4CacheWriteFactor", "maxShare", "minSaving", "aboveTokens"]);
const small = (v, k) => (typeof v === "number" ? (KEEP.has(k) ? v : v / 1e4)
  : Array.isArray(v) ? v.map((x) => small(x))
  : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([kk, x]) => [kk, small(x, kk)])) : v);
const costDir = mkdtempSync(join(tmpdir(), "buyability-costs-"));
const costFile = join(costDir, "costs.json");
writeFileSync(costFile, JSON.stringify(small(JSON.parse(readFileSync(new URL("docs/example-upstream-costs.json", ROOT), "utf8")))));
process.on("exit", () => { try { rmSync(costDir, { recursive: true, force: true }); } catch { /* gone */ } });

const srv = await bootServer({
  stores: "every-route-buyable",
  args: ["--import", "./scripts/lib/buyability-preload.js"],
  timeoutMs: 180_000,
  env: {
    BUYABILITY_TEST: "1", FREE_MODE: "", NODE_ENV: "test",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: railNames.join(","),
    SOLANA_WALLET_ADDRESS: base58Encode(randomBytes(32)), SOLANA_TOKEN_ACCOUNT_CHECK: "off", SOLANA_RPCS: `${F}/rpc`,
    FACILITATOR_URL: "", CDP_FACILITATOR_URL: `${F}/fac/cdp`, PAYAI_FACILITATOR_URL: `${F}/fac/payai`,
    SOLANA_FACILITATOR_URL: `${F}/fac/sol2`, SOLANA_FACILITATOR_SHARE: "50",
    CELO_FACILITATOR_URL: `${F}/fac/celo`, CELO_FACILITATOR_KEY: "stub-key", MONAD_FACILITATOR_URL: `${F}/fac/monad`,
    INK_FACILITATOR_URL: `${F}/fac/ink`, ROBINHOOD_FACILITATOR_URL: `${F}/fac/robinhood`,
    X402_UPTO_NETWORKS: BASE, AGENT402_BASE_RPC: `${F}/rpc`, FACILITATOR_GAS_CHECK: "off",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", CDP_SQL_API_KEY_ID: "", CDP_SQL_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", PAYMENT_SETTLE_FALLBACK: "",
    CIRCLE_FACILITATOR_API_KEY: "stub-key", ROBINHOOD_RELAYER_KEY: "", INK_RELAYER_KEY: "", FIRST_CALL_ALLOWANCE: "", GATEWAY_NANOPAYMENTS: "",
    MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "",
    // Listed only when switched on, as production has it: its keep-alive input is bought here too.
    BATCH_JOBS: "on",
    STELLAR_WALLET_ADDRESS: stellar.Keypair.random().publicKey(), STELLAR_FACILITATOR_URL: `${F}/fac/stellar`, STELLAR_FACILITATOR_KEY: "stub-key",
    STELLAR_HORIZON_URL: `${F}/horizon`, STELLAR_HORIZON_URLS: `${F}/horizon`, STELLAR_FALLBACK_FACILITATOR_URL: "", STELLAR_FALLBACK_FACILITATOR_KEY: "",
    ALGORAND_WALLET_ADDRESS: algosdk.generateAccount().addr.toString(), ALGORAND_FACILITATOR_URL: `${F}/fac/avm`, ALGORAND_ALGOD_URLS: `${F}/algod`,
    ALGORAND_RELAY_URL: "", ALGORAND_RELAY_TOKEN: "", ALGORAND_UPSTREAM_BUYER_ADDRESS: "", AVM_SUBCENT_GATE: "off",
    UPSTREAM_STUB_URL: F, UPSTREAM_STUB_HOSTS: "api.circle.com",
    REDIS_URL: "", TARGET_URL: "", AGENT402_OPERATOR_TOKEN: OPERATOR_TOKEN,
    OPENROUTER_API_KEY: "sk-or-buyability-never-used", OPENROUTER_STUB_URL: `${F}/llm`, OPENAI_STUB_URL: `${F}/llm`, OPENAI_API_KEY: "sk-buyability-never-used",
    OPENROUTER_TTS_ENABLED: "true", X_BEARER_TOKEN: "buyability", APOLLO_API_KEY: "buyability", BRAVE_API_KEY: "buyability", BRAVE_ANSWERS_API_KEY: "buyability",
    UPSTREAM_COSTS_JSON: "", UPSTREAM_COSTS_FILE: costFile,
    STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_PAYWALL_PROBES_PER_CYCLE: "0",
    RECEIPT_SIGNING_KEY: "", RECEIPT_SIGNING_KEY_ID: "", POSTHOG_API_KEY: "",
    MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", REVENUE_LEDGER: "off",
  },
}).catch((e) => { console.error(`FAIL - the server did not boot: ${String(e.message).slice(-2000)}`); process.exit(1); });
const URL0 = srv.url;
console.log(`booted in ${Math.round((Date.now() - T0) / 1000)} s on ${URL0}`);

// ---------------------------------------------------------------------------
// The buyers' own code, pointed at this server.
process.env.TARGET_URL = URL0;
process.env.MAX_SPEND_USD = "1000";
process.env.REFRESH_MAX_ACCEPT_USD = "1000";
const CAP_USD = 1000;
const rb = await import("./refresh-bazaar.js");
const lp = await import("./registry-listing-pass.js");
const { exemptKind, fromInputOf } = await import("./lib/keepalive-plan.js");
const { slowPreferOf } = await import("./lib/slow-route-buy.js");
const { guardCappedSigning, checkAccept, KNOWN_EVM_NETWORKS, assertOwnPaidTarget } = await import("./lib/buyer-guard.js");
// Every buyer below signs against this suite's own loopback boot, never another origin.
assertOwnPaidTarget(process.env.TARGET_URL, "test-every-route-buyable", { throwOnRefuse: true });
const { disableVendorSpendControls } = await import("../src/x402-spend-controls.js");
const { IDEM_MAX_BODY_BYTES } = await import("../src/idempotency-limits.js");
const { TASK_MAX_RESULT_DEFAULT_BYTES } = await import("../src/mcp-tasks.js");
const ceilingMod = await import("../src/job-result-ceiling.js").catch(() => null);
const jobCapOf = (slug) => (typeof ceilingMod?.jobResultCeilingBytes === "function" ? ceilingMod.jobResultCeilingBytes(slug) : TASK_MAX_RESULT_DEFAULT_BYTES);
const { x402Client } = await import("@x402/core/client");
const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { generatePrivateKey, privateKeyToAccount } = await import("viem/accounts");
// The clients announce each wallet they build; one per call here.
const quietLog = console.log;
console.log = (...a) => { if (/^Paying via /.test(String(a[0]))) return; quietLog(...a); };
const quietErr = console.error;
console.error = (...a) => { if (/^(refusing accept|  the Permit2 allowance)/.test(String(a[0]))) return; quietErr(...a); };

const fastSleep = (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 200)));
const decode = (h) => { try { return JSON.parse(Buffer.from(String(h), "base64").toString("utf8")); } catch { return null; } };

/** One paid call through a pay-capable fetch, the way the keep-alive makes
 *  it (scripts/refresh-bazaar.js buyOnce: a slow route's job is followed). */
async function buy(payFetch, req, t) {
  const r = await rb.buyOnce(payFetch, req.url, req.init, { plainFetch: fetch, target: URL0, sleep: fastSleep, maxSeconds: t.asyncMaxSeconds });
  let bytes = null, text = r.text || "";
  if (r.job) {
    const kept = r.job.result?.body ?? r.job.result ?? null;
    bytes = kept == null ? null : Buffer.byteLength(JSON.stringify(kept));
    if (r.status !== 200) text = JSON.stringify(r.job.error ?? r.job).slice(0, 300);
  } else if (r.res) {
    const buf = Buffer.from(await r.res.arrayBuffer().catch(() => new ArrayBuffer(0)));
    bytes = buf.length;
    if (r.status !== 200) text = buf.toString("utf8").slice(0, 300);
  }
  return { status: r.status, bytes, text, job: !!r.job, note: r.note || null };
}

const evmClient = (key, network, scheme) => {
  const client = disableVendorSpendControls(new x402Client());
  registerExactEvmScheme(client, { signer: privateKeyToAccount(key) });
  guardCappedSigning(client, { maxUsd: CAP_USD, networks: [...KNOWN_EVM_NETWORKS], log: () => {} });
  client.registerPolicy((_v, reqs) => reqs.filter((r) => r.network === network && r.scheme === scheme));
  return client;
};
const solKey = () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const d = Buffer.from(privateKey.export({ format: "jwk" }).d, "base64url");
  const x = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
  return JSON.stringify([...d, ...x]);
};

/** The legs a 402 sells a route on, each with the client that pays it. */
const LEGS = {
  // The keep-alive's client (refresh-bazaar.js buildPayClient), Base only.
  base: async (req, t, accept) => {
    const key = generatePrivateKey();
    const client = await rb.buildPayClient(null, { key, readAllowance: async () => 10n ** 30n, readNonce: async () => 0n });
    client.registerPolicy((_v, reqs) => reqs.filter((r) => r.network === BASE && r.scheme === accept.scheme));
    const out = await buy(wrapFetchWithPayment(fetch, client), req, t);
    return { ...out, payer: privateKeyToAccount(key).address.toLowerCase() };
  },
  // The canary's guarded exact client, on every other EVM chain.
  evm: async (req, t, accept) => {
    const key = generatePrivateKey();
    const out = await buy(wrapFetchWithPayment(fetch, evmClient(key, accept.network, accept.scheme)), req, t);
    return { ...out, payer: privateKeyToAccount(key).address.toLowerCase() };
  },
  // The listing pass's client (registry-listing-pass.js buildPayFetchFor);
  // the tagged leg carries its settle-via headers and the operator token.
  solana: async (req, t, accept, { tagged = false } = {}) => {
    const { payFetch, address } = await lp.buildPayFetchFor("solana", solKey(), () => ({ caip2: SOL, atomic: 10n ** 12n }));
    const init = tagged ? { ...req.init, headers: { ...(req.init.headers || {}), ...lp.legHeaders("payai", OPERATOR_TOKEN) } } : req.init;
    const out = await buy(payFetch, { ...req, init }, t);
    return { ...out, payer: address };
  },
  // Stellar and Algorand: the payment the paid-wires rig builds, sent on the
  // route's own accept (the canary's clients need a live ledger to sign).
  stellar: async (req, t, accept) => {
    const payer = stellar.Keypair.random().publicKey();
    const build = (a) => {
      const args = [new stellar.Address(payer).toScVal(), new stellar.Address(a.payTo).toScVal(), stellar.nativeToScVal(BigInt(a.amount), { type: "i128" })];
      const call = new stellar.xdr.InvokeContractArgs({ contractAddress: new stellar.Address(a.asset).toScAddress(), functionName: "transfer", args });
      const entry = new stellar.xdr.SorobanAuthorizationEntry({ credentials: stellar.xdr.SorobanCredentials.sorobanCredentialsAddress(new stellar.xdr.SorobanAddressCredentials({ address: new stellar.Address(payer).toScAddress(), nonce: stellar.xdr.Int64.fromString(String(Date.now() * 1000 + Math.floor(Math.random() * 1000))), signatureExpirationLedger: 1000, signature: stellar.xdr.ScVal.scvBytes(Buffer.alloc(64, 7)) })), rootInvocation: new stellar.xdr.SorobanAuthorizedInvocation({ function: stellar.xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations: [] }) });
      const b = new stellar.TransactionBuilder(new stellar.Account(stellar.Keypair.random().publicKey(), "1"), { fee: "100", networkPassphrase: stellar.Networks.PUBLIC });
      b.addOperation(stellar.Operation.invokeContractFunction({ contract: a.asset, function: "transfer", args, auth: [entry] }));
      const xdr = b.setTimeout(300).build().toXDR();
      manualPayers.set(xdr, payer.toLowerCase());
      return { transaction: xdr };
    };
    const out = await buy(manualPayFetch(accept, build), req, t);
    return { ...out, payer: payer.toLowerCase() };
  },
  avm: async (req, t, accept) => {
    const account = algosdk.generateAccount();
    const sp = { fee: 1000, flatFee: true, minFee: 1000, firstValid: 1000, lastValid: 2000, genesisID: "mainnet-v1.0", genesisHash: new Uint8Array(Buffer.from("wGHE2Pwdvd7S12BL5FaOP20EGYesN73ktiC1qzkkit8=", "base64")) };
    let seq = 0;
    const build = (a) => {
      const stx = Buffer.from(algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({ sender: account.addr, receiver: a.payTo, amount: Number(a.amount), assetIndex: Number(a.asset), suggestedParams: sp, note: new Uint8Array(Buffer.from(`n${seq++}`)) }).signTxn(account.sk)).toString("base64");
      manualPayers.set(stx, account.addr.toString().toLowerCase());
      return { paymentGroup: [stx], paymentIndex: 0 };
    };
    const out = await buy(manualPayFetch(accept, build), req, t);
    return { ...out, payer: account.addr.toString().toLowerCase() };
  },
};
/** A fetch that answers a 402 by paying the accept on `like`'s network and
 *  scheme with the payload `build` makes (one payment per paid request). */
function manualPayFetch(like, build) {
  return async (url, init = {}) => {
    const first = await fetch(url, init);
    if (first.status !== 402) return first;
    const pr = decode(first.headers.get("payment-required"));
    await first.arrayBuffer().catch(() => {});
    const a = (pr?.accepts || []).find((x) => x.network === like.network && x.scheme === like.scheme);
    if (!a) return new Response(JSON.stringify({ error: `the paid request's 402 offers no ${like.scheme} on ${like.network}` }), { status: 402 });
    const header = Buffer.from(JSON.stringify({ x402Version: 2, resource: pr.resource, accepted: a, payload: build(a) })).toString("base64");
    return fetch(url, { ...init, headers: { ...(init.headers || {}), "payment-signature": header } });
  };
}
const legOf = (a) => (a.network === BASE ? "base" : a.network.startsWith("eip155:") ? "evm" : a.network === SOL ? "solana"
  : a.network === "stellar:pubnet" ? "stellar" : a.network === ALGORAND_MAINNET_CAIP2 ? "avm" : null);

let exitCode = 0;
const failures = [];
const exempted = [];
const sizeFailures = [];
let legsPaid = 0, legsOk = 0;
const legCount = new Map();
try {
  const pricing = await (await realFetch(`${URL0}/api/pricing`)).json();
  const offered = pricing.payment?.networks || [];
  const missingRails = railNames.filter((n) => !offered.includes(n));
  const spec = await (await realFetch(`${URL0}/openapi-full.json`)).json();
  const examples = rb.examplesFromSpec(spec);
  const inputs = lp.parseInputs(JSON.parse(readFileSync(new URL("scripts/listing-inputs.json", ROOT), "utf8")), "scripts/listing-inputs.json");
  const clip = new Uint8Array(await (await realFetch(`${URL0}/fixtures/sample-speech.wav`)).arrayBuffer());
  const rows = (pricing.endpoints || []).map((e) => ({
    ...e,
    method: String(e.method || "GET").toUpperCase(),
    prefer: slowPreferOf(e.async, { method: e.method }),
    asyncMaxSeconds: Number(e.async?.maxSeconds) || null,
    priceUsd: Number(String(e.price || "").replace(/[^0-9.]/g, "")) || 0,
  })).filter((e) => !ONLY.length || ONLY.includes(e.slug));
  if (!ONLY.length && rows.length < 400) throw new Error(`/api/pricing listed ${rows.length} routes`);
  // A route's listing-pass input stands in for its example (never over a fromInput).
  for (const r of rows) {
    const key = `${r.method} ${r.path}`;
    const purposeful = lp.purposefulInputFor(r, inputs);
    if (purposeful && !fromInputOf(r)) examples.set(key, purposeful);
  }
  const requestOf = (t) => rb.sweepRequest(t, examples, { target: URL0, clip: async () => clip });

  // The job front holds a client to a few jobs at once (one address here),
  // so the async routes take turns under it; the rest run CONCURRENCY wide.
  let jobSlots = 3;
  const jobWaiters = [];
  const takeJobSlot = () => (jobSlots > 0 ? (jobSlots--, Promise.resolve()) : new Promise((r) => jobWaiters.push(r)));
  const giveJobSlot = () => { const w = jobWaiters.shift(); if (w) w(); else jobSlots++; };
  let cursor = 0;
  await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
    while (cursor < rows.length) {
      const t = rows[cursor++];
      if (t.async) await takeJobSlot();
      try { await routeLegs(t); } finally { if (t.async) giveJobSlot(); }
    }
  }));
  async function routeLegs(t) {
    {
      const route = `${t.method} ${t.path}`;
      const exempt = exemptKind(t);
      let pr = null, unpaid = 0;
      try {
        const q = await requestOf(t);
        const r = await realFetch(q.url, { ...q.init, signal: AbortSignal.timeout(60_000) });
        unpaid = r.status;
        await r.arrayBuffer();
        pr = decode(r.headers.get("payment-required"));
      } catch (e) { failures.push(`${route}: the unpaid 402 could not be read (${e?.message || e})`); return; }
      const accepts = Array.isArray(pr?.accepts) ? pr.accepts : [];
      if (unpaid !== 402 || !accepts.length) {
        (exempt ? exempted : failures).push(`${route}: its published example answers ${unpaid} unpaid${accepts.length ? "" : " with no accept"}${exempt ? ` (exempt: ${exempt})` : ""}`);
        return;
      }
      const legs = [];
      for (const a of accepts) {
        const kind = legOf(a);
        if (!kind) { failures.push(`${route}: ${a.scheme} on ${a.network} is offered and no buyer of ours pays it`); continue; }
        legs.push({ id: `${a.scheme}@${nameOf[a.network] || a.network}`, kind, accept: a });
        if (kind === "solana") legs.push({ id: `${a.scheme}@solana+tagged`, kind, accept: a, tagged: true });
      }
      for (const leg of legs) {
        legCount.set(leg.id, (legCount.get(leg.id) || 0) + 1);
        const c = checkAccept(pr.x402Version, leg.accept, { maxUsd: CAP_USD, networks: [leg.accept.network], schemes: [leg.accept.scheme] });
        if (!c.ok) { failures.push(`${route} [${leg.id}]: the shared client guard cannot read the accept (${c.reason})`); continue; }
        legsPaid++;
        let out;
        try {
          out = await LEGS[leg.kind](await requestOf(t), t, leg.accept, { tagged: !!leg.tagged });
        } catch (e) { out = { status: 0, text: String(e?.message || e).slice(0, 300) }; }
        const s = (settled.get(out.payer) || []).filter((x) => x.network === leg.accept.network);
        const ok = out.status === 200 && s.length >= 1;
        if (ok) legsOk++;
        else {
          const why = `${route} [${leg.id}]: ${out.status === 200 ? "answered 200 with no settlement at the facilitator" : `answered ${out.status}${out.note ? ` (${out.note})` : ""} ${String(out.text || "").replace(/\s+/g, " ").slice(0, 220)}`}`;
          (exempt ? exempted : failures).push(exempt ? `${why} (exempt: ${exempt})` : why);
          continue;
        }
        // The stores on the delivery path.
        if (Number.isFinite(out.bytes)) {
          if (out.bytes > IDEM_MAX_BODY_BYTES) sizeFailures.push(`${route} [${leg.id}]: its ${out.bytes}-byte answer is over the replay store's ${IDEM_MAX_BODY_BYTES} (src/idempotency-limits.js IDEM_MAX_BODY_BYTES; the connector's replay too)`);
          if (t.async && out.bytes > jobCapOf(t.slug)) sizeFailures.push(`${route} [${leg.id}]: its ${out.bytes}-byte answer is over the job record's ${jobCapOf(t.slug)} bytes`);
        }
      }
    }
  }

  // The size pass. A clip is the one answer whose size the stub chooses, so
  // each job route is bought once more on Base, one at a time, with the
  // Video API answering the largest clip the code admits: the job record and,
  // bought without Prefer, the replay store must hold its answer. The bound is
  // VIDEO_CLIP_MAX_BYTES where the download is held to one
  // (src/job-result-ceiling.js); without one, a 10 s 720p clip with sound as
  // measured (about 25 MB), the size the 12-15 job result was dropped at.
  const worstClip = Number(ceilingMod?.VIDEO_CLIP_MAX_BYTES) || MEASURED_CLIP_BYTES;
  const legPassStandIns = await (await realFetch(`${URL0}/__buyability/stand-ins`)).json().catch(() => ({}));
  const standInsBefore = (slug) => Number(legPassStandIns[slug]?.count) || 0;
  const sized = [];
  clipBytes = worstClip;
  for (const t of rows.filter((r) => r.async)) {
    const route = `${t.method} ${t.path}`;
    const before = videoContentHits;
    const q = await requestOf(t);
    const out = await LEGS.base(q, t, { network: BASE, scheme: "exact" }).catch((e) => ({ status: 0, text: String(e?.message || e) }));
    if (videoContentHits === before) continue; // not a clip route: its answer was measured in the leg pass
    sized.push(t.slug);
    // The worst case is the handler's own answer, never its stand-in.
    const stoodIn = async () => Number((await (await realFetch(`${URL0}/__buyability/stand-ins`)).json().catch(() => ({})))[t.slug]?.count) || 0;
    if (await stoodIn() > standInsBefore(t.slug)) { sizeFailures.push(`${route} [size, job]: the handler failed on a ${worstClip}-byte clip (answered by its stand-in)`); continue; }
    if (out.status !== 200) { sizeFailures.push(`${route} [size, job]: a ${worstClip}-byte clip answered ${out.status}${out.note ? ` (${out.note})` : ""} ${String(out.text || "").replace(/\s+/g, " ").slice(0, 200)}`); }
    else if (out.bytes > jobCapOf(t.slug)) sizeFailures.push(`${route} [size, job]: its ${out.bytes}-byte answer is over the job record's ${jobCapOf(t.slug)} bytes`);
    const headers = Object.fromEntries(Object.entries(q.init.headers || {}).filter(([k]) => !/^prefer$/i.test(k)));
    const sync = await LEGS.base({ ...q, init: { ...q.init, headers } }, { ...t, asyncMaxSeconds: t.asyncMaxSeconds }, { network: BASE, scheme: "exact" }).catch((e) => ({ status: 0, text: String(e?.message || e) }));
    if (sync.job) continue; // the route answers only as a job: the replay store keeps its 202
    if (sync.status !== 200) sizeFailures.push(`${route} [size, direct]: a ${worstClip}-byte clip answered ${sync.status} ${String(sync.text || "").replace(/\s+/g, " ").slice(0, 200)}`);
    else if (sync.bytes > IDEM_MAX_BODY_BYTES) sizeFailures.push(`${route} [size, direct]: its ${sync.bytes}-byte answer is over the replay store's ${IDEM_MAX_BODY_BYTES} (src/idempotency-limits.js IDEM_MAX_BODY_BYTES; the connector's replay too)`);
  }
  clipBytes = 4096;
  console.log(`size pass: ${sized.length} clip route(s) at ${worstClip} bytes: ${sized.join(", ") || "none"}`);

  const standIns = await (await realFetch(`${URL0}/__buyability/stand-ins`)).json().catch(() => ({}));
  console.log(`routes: ${rows.length}; legs: ${[...legCount].map(([k, v]) => `${k} ${v}`).join(", ")}`);
  console.log(`paid legs: ${legsPaid}, settled 200: ${legsOk}; stand-in answers on ${Object.keys(standIns).length} route(s); stub verify ${facLog.verify}, settle ${facLog.settle}`);
  // A stand-in is a handler this offline boot cannot run (src/ is not
  // changed): its route's payment path is proven, its handler is the sweeps'.
  if (process.env.BUYABLE_VERBOSE || ONLY.length) console.log(`stand-ins: ${Object.entries(standIns).map(([k, v]) => `${k} x${v.count}${v.hosts.length ? ` (${v.hosts.slice(0, 3).join(" ")})` : ""}`).join(", ") || "none"}`);
  if (missingRails.length) failures.push(`rails of src/rails.js not offered by the boot: ${missingRails.join(", ")}`);
  // Grouped by leg, a few lines each (BUYABLE_SHOW raises the number), so a
  // class failing on every route reads as one line of counts.
  const groupOf = (f) => /\[([^\]]+)\]/.exec(f)?.[1] || "route";
  const show = Number(process.env.BUYABLE_SHOW) || 8;
  const report = (list, label, out) => {
    const groups = new Map();
    for (const f of list) { const g = groupOf(f); if (!groups.has(g)) groups.set(g, []); groups.get(g).push(f); }
    for (const [g, fs] of groups) {
      out(`${label} [${g}]: ${fs.length}`);
      for (const f of fs.slice(0, show)) out(`${label} - ${f}`);
      if (fs.length > show) out(`${label}   ... ${fs.length - show} more on [${g}]`);
    }
  };
  report(exempted, "exempt", console.log);
  const all = [...failures, ...sizeFailures];
  report(all, "FAIL", console.error);
  console.log(`${all.length ? "FAILED" : "OK"}: ${all.length} failure(s) in ${Math.round((Date.now() - T0) / 1000)} s`);
  exitCode = all.length ? 1 : 0;
} catch (e) {
  console.error(`FAIL - ${e?.stack || e}`);
  exitCode = 1;
} finally {
  await srv.stop();
  stub.closeAllConnections?.();
  await new Promise((r) => stub.close(r));
  if (process.env.BUYABLE_VERBOSE) console.log(JSON.stringify([...stubHits]));
  if (process.env.BUYABLE_VERBOSE) console.log(srv.log().slice(-Number(process.env.BUYABLE_VERBOSE) || -6000));
  process.exit(exitCode);
}
