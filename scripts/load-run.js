// Load run: N paid x402 calls to production from the CI burner, under a hard
// total cap. Dispatched by hand only (.github/workflows/load-run.yml).
//
// Each call picks one tool at random from the load set and sends its published
// example (the request scripts/refresh-bazaar.js builds from /openapi.json),
// paid with x402 exact. LOAD_NETWORK picks the chain: base (the default, paid
// by BURNER_KEY), solana (USDC on Solana mainnet, paid by SOLANA_BURNER_KEY) or
// both (the calls alternate, Base first). Each network's client registers only
// its own scheme and network, so a solana run can never pay on Base. Every
// signature goes to the receiving address /.well-known/x402 publishes for its
// network (payment.x402.payTo on Base, payToByNetwork.solana on Solana;
// guardPayTo), and a run that cannot read that address pays nothing. A solana
// share calls only the tools whose unpaid 402 offers an exact USDC accept on
// Solana (solanaLoadSet); a tool without one is skipped and counted. The load
// set is read from the live /api/pricing at the start of the run
// (selectLoadTools):
//   - computePayable: the server's own proof-of-work list (src/free-tier.js
//     less WALLET_ONLY_SLUGS in src/pow.js), the same signal the keep-alive's
//     zero-upstream pass reads (UPSTREAM_FREE_ONLY in scripts/refresh-bazaar.js):
//     pure CPU, no egress, no upstream key, no model;
//   - not modelBacked or aiGenerated, not quoted, model-priced or formula
//     priced, not identity-bound, not async, not multipart;
//   - not an exempt kind of the keep-alive plan (scripts/lib/keepalive-plan.js
//     exemptKind: the lasting-effect list in src/lasting-effect-slugs.js, the
//     route-execute tiers, and the rows the server flags);
//   - a fixed list price above zero and at or under LOAD_MAX_PRICE_USD.
//
// Ramp: the start rate begins at RAMP_START_FRACTION of per_second and rises
// in a straight line to per_second over LOAD_RAMP_SECONDS (default 60, 0 = no
// ramp, at most RAMP_SECONDS_MAX), so production meets the full rate only
// after a warm-up; the run's planned length (ramp included) must fit
// RUN_SECONDS_MAX (startOffsetMs).
//
// Caps, each checked before a call starts:
//   - money: what has been signed plus what in-flight calls may sign plus the
//     next call's price must stay at or under max_usd (refused above
//     HARD_MAX_USD), one total across both networks. Each call's signature is
//     held to its tool's list price on its own network (guardCappedSigning in
//     scripts/lib/buyer-guard.js), so the total signed never passes max_usd;
//   - failures: 20 non-200 answers in a row stop the run;
//   - health: /health must read ok and every status word on
//     /api/gateway-status must be a healthy word (HEALTHY_WORDS), read before
//     the first call and every HEALTH_EVERY calls.
//
// Every request carries X-Heartbeat-Token (HMAC of POW_SECRET over the UTC
// minute, the marker paid-canary.js sends), so every surface books these buys
// as ours. The run refuses to start without POW_SECRET.
//
// The log carries counts per status class, per network counts of calls,
// settled, refused (402) and failed (any other non-200), the spend, the
// p50/p95 latency, the stop reason and, for calls that threw, a short
// redacted cause (transportCauses). It runs under PUBLIC_LOG=1 in the
// workflow (scripts/lib/public-log.js), which withholds the dollar figures;
// no address or transaction hash is printed. The summary JSON goes to
// LOAD_SUMMARY_FILE through forPublicFile.
//
// Exit codes: 0 = the run reached its count or its money cap · 1 = stopped
// early (failures or health) · 2 = misconfigured (inputs, key, secret, set).
import { readFullOpenapi } from "./lib/full-openapi.js";
import { createHmac } from "node:crypto";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { exemptKind, usdMicros, microsToUsd } from "./lib/keepalive-plan.js";
import { assertOwnPaidTarget, guardCappedSigning, signedEvmValueOf, signedAtomicOf } from "./lib/buyer-guard.js";
import { knownAsset } from "../client/known-assets.js";
import { installPublicLog, figure, forPublicFile } from "./lib/public-log.js";
import { examplesFromSpec, sweepRequest } from "./refresh-bazaar.js";
import { disableVendorSpendControls } from "../src/x402-spend-controls.js";
import { WORD_KEYS, NON_WORD_FIELDS } from "../src/gateway-status-legend.js";

export const LOAD_DEFAULTS = Object.freeze({ count: 10_000, maxUsd: 25, perSecond: 2 });
/** The most one run may be asked to spend; a larger max_usd is refused. */
export const HARD_MAX_USD = 40;
/** The most calls one run makes; count / per_second must also fit RUN_SECONDS_MAX. */
export const MAX_COUNT = 30_000;
/** The longest a run may be planned to last (the job step's 110-minute timeout, less margin). */
export const RUN_SECONDS_MAX = 100 * 60;
/** The fastest start rate a run may ask for, and the fastest on a network other than Base. */
export const MAX_PER_SECOND = 20;
export const MAX_PER_SECOND_NON_BASE = 5;
/** The ramp: seconds to reach per_second (0 = none), and the start rate as a share of it. */
export const DEFAULT_RAMP_SECONDS = 60;
export const RAMP_SECONDS_MAX = 600;
export const RAMP_START_FRACTION = 0.25;
/** A run stops when the p95 of its last LATENCY_WINDOW calls goes over max_p95_ms (default below). */
export const LATENCY_WINDOW = 200;
export const DEFAULT_MAX_P95_MS = 3_000;
/** The most calls in flight at once. */
export const MAX_CONCURRENCY = 64;
/** The dearest tool in the load set. */
export const LOAD_MAX_PRICE_USD = 0.005;
export const HEALTH_EVERY = 200;
export const MAX_CONSECUTIVE_FAILURES = 20;
export const CALL_TIMEOUT_MS = 60_000;
export const BASE = "eip155:8453";
export const SOLANA = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
/** The network input's choices and the networks each one pays on, in turn order. */
export const NETWORK_CHOICES = Object.freeze({ base: Object.freeze([BASE]), solana: Object.freeze([SOLANA]), both: Object.freeze([BASE, SOLANA]) });
/** The short name a network is logged under. */
export const networkLabel = (n) => (n === BASE ? "base" : n === SOLANA ? "solana" : String(n));

const positive = (raw, fallback) => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return fallback;
  const n = Number(String(raw).trim());
  return Number.isFinite(n) ? n : NaN;
};

/**
 * When call i (from 0) is due, in ms after the run's start. Without a ramp,
 * i / perSecond. With one, the rate rises linearly from RAMP_START_FRACTION
 * of perSecond to perSecond over rampSeconds: calls started by time t are
 * r0 t + (R - r0) t^2 / 2T inside the ramp, then R a second after it.
 */
export function startOffsetMs(i, { perSecond, rampSeconds = 0, startFraction = RAMP_START_FRACTION }) {
  const R = perSecond, T = rampSeconds;
  if (!(T > 0)) return (i / R) * 1000;
  const r0 = R * startFraction;
  const inRamp = (T * (r0 + R)) / 2;
  if (i >= inRamp) return (T + (i - inRamp) / R) * 1000;
  const a = (R - r0) / T;
  const t = a > 0 ? (-r0 + Math.sqrt(r0 * r0 + 2 * a * i)) / a : i / r0;
  return t * 1000;
}

/** The run's inputs from the environment, or { error } naming the one refused. */
export function parseLoadInputs(env = process.env) {
  const count = positive(env.LOAD_COUNT, LOAD_DEFAULTS.count);
  const maxUsd = positive(env.LOAD_MAX_USD, LOAD_DEFAULTS.maxUsd);
  const perSecond = positive(env.LOAD_PER_SECOND, LOAD_DEFAULTS.perSecond);
  const network = String(env.LOAD_NETWORK ?? "").trim().toLowerCase() || "base";
  if (!Object.hasOwn(NETWORK_CHOICES, network)) return { error: `network must be one of ${Object.keys(NETWORK_CHOICES).join(", ")}` };
  if (!Number.isInteger(count) || count < 1 || count > MAX_COUNT) return { error: `count must be a whole number from 1 to ${MAX_COUNT}` };
  if (!(maxUsd > 0)) return { error: "max_usd must be a positive number" };
  if (maxUsd > HARD_MAX_USD) return { error: `max_usd is over the hard cap of ${HARD_MAX_USD}; refused` };
  if (!(perSecond > 0) || perSecond > MAX_PER_SECOND) return { error: `per_second must be above 0 and at most ${MAX_PER_SECOND}` };
  if (network !== "base" && perSecond > MAX_PER_SECOND_NON_BASE) return { error: `per_second above ${MAX_PER_SECOND_NON_BASE} is for network base only` };
  const rampSeconds = positive(env.LOAD_RAMP_SECONDS, DEFAULT_RAMP_SECONDS);
  if (!Number.isInteger(rampSeconds) || rampSeconds < 0 || rampSeconds > RAMP_SECONDS_MAX) return { error: `ramp_seconds must be a whole number from 0 to ${RAMP_SECONDS_MAX}` };
  if (startOffsetMs(count - 1, { perSecond, rampSeconds }) / 1000 > RUN_SECONDS_MAX) return { error: `count / per_second (with the ramp) must fit ${RUN_SECONDS_MAX / 60} minutes` };
  const maxP95Ms = positive(env.LOAD_MAX_P95_MS, DEFAULT_MAX_P95_MS);
  if (!Number.isInteger(maxP95Ms) || maxP95Ms < 500 || maxP95Ms > 60_000) return { error: "max_p95_ms must be a whole number from 500 to 60000" };
  return { count, maxUsd, perSecond, rampSeconds, maxP95Ms, maxMicros: usdMicros(maxUsd), network, networks: [...NETWORK_CHOICES[network]] };
}

/** A fixed list price in micro-USD ("$0.002" -> 2000), or 0 when the price is not a plain figure. */
export function fixedPriceMicros(price) {
  const s = String(price ?? "").trim();
  return /^\$\d+(?:\.\d+)?$/.test(s) ? usdMicros(s) : 0;
}

/** Why a /api/pricing row is left out of the load set, or null. */
export function loadExclusion(row, { maxPriceMicros = usdMicros(LOAD_MAX_PRICE_USD), multipartKeys = new Set() } = {}) {
  if (!row || typeof row !== "object" || typeof row.slug !== "string" || typeof row.path !== "string") return "unreadable";
  if (row.computePayable !== true) return "not pure CPU";
  if (row.modelBacked === true || row.aiGenerated === true) return "model-backed";
  if (row.quoted === true || row.pricedByModel === true || row.quoteFormula !== undefined || row.fromUsd !== undefined) return "quoted";
  if (row.identityBound === true) return "identity-bound";
  if (row.async === true) return "async";
  const kind = exemptKind(row);
  if (kind) return kind;
  if (multipartKeys.has(`${String(row.method || "").toUpperCase()} ${row.path}`)) return "multipart";
  const p = fixedPriceMicros(row.price);
  if (!(p > 0)) return "no fixed price";
  if (p > maxPriceMicros) return "over the price ceiling";
  return null;
}

/** The load set: { slug, method, path, priceMicros } for each row that passes. */
export function selectLoadTools(rows, { examples = null, maxPriceMicros = usdMicros(LOAD_MAX_PRICE_USD) } = {}) {
  const multipartKeys = new Set(examples?.multipart ? [...examples.multipart.keys()] : []);
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => loadExclusion(r, { maxPriceMicros, multipartKeys }) === null)
    .map((r) => ({ slug: r.slug, method: String(r.method || "GET").toUpperCase(), path: r.path, priceMicros: fixedPriceMicros(r.price) }))
    .sort((a, b) => a.slug.localeCompare(b.slug));
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

/** The receiving address /.well-known/x402 publishes for each network the run
 *  can pay on: { [BASE]: address | null, [SOLANA]: address | null }. */
export function publishedPayTos(manifest) {
  const x = manifest?.payment?.x402;
  const evm = x?.payTo;
  const sol = x?.payToByNetwork?.solana;
  return {
    [BASE]: typeof evm === "string" && EVM_ADDRESS.test(evm) ? evm : null,
    [SOLANA]: typeof sol === "string" && SOLANA_ADDRESS.test(sol) ? sol : null,
  };
}

/** True when an accept's payTo is the published address: EVM hex compared
 *  without case, a base58 address exactly (never case-folded). */
export function samePayTo(network, a, b) {
  if (typeof a !== "string" || typeof b !== "string" || !a || !b) return false;
  if (String(network).startsWith("eip155:")) return EVM_ADDRESS.test(a) && EVM_ADDRESS.test(b) && a.toLowerCase() === b.toLowerCase();
  return a === b;
}

/** Install the payTo pin on an x402Client: only an accept on `network` that
 *  pays `payTo` is kept, the selected accept is checked again before signing,
 *  and a signed payment to any other address is refused before it is sent. */
export function guardPayTo(client, { network, payTo, log = () => {} }) {
  if (!payTo) throw new Error(`guardPayTo needs the published receiving address for ${network}`);
  const fits = (r) => r?.network === network && samePayTo(network, r?.payTo, payTo);
  client.registerPolicy((_version, reqs) => reqs.filter((r) => {
    if (fits(r)) return true;
    log(`refusing accept ${r?.scheme}/${r?.network}: not the published receiving address`);
    return false;
  }));
  client.onBeforePaymentCreation(async ({ selectedRequirements }) => (fits(selectedRequirements) ? undefined : { abort: true, reason: "selected accept does not pay the published receiving address" }));
  client.onAfterPaymentCreation(async ({ selectedRequirements }) => {
    if (!fits(selectedRequirements)) throw new Error("signed payment refused before sending: not the published receiving address");
  });
  return client;
}

/** One network's paying client: its own scheme only (`register`), the
 *  signature capped at the tool's price on that network, the payTo pinned to
 *  the published address. `onSigned(micros)` gets what the signature commits. */
export function buildPayClient({ x402Client, network, capMicros, payTo, register, onSigned = () => {} }) {
  const client = disableVendorSpendControls(new x402Client());
  register(client);
  guardCappedSigning(client, { maxUsd: microsToUsd(capMicros), networks: [network], log: () => {} });
  guardPayTo(client, { network, payTo });
  client.onAfterPaymentCreation(async ({ paymentRequired, selectedRequirements, paymentPayload }) => {
    if (String(network).startsWith("eip155:")) {
      const v = signedEvmValueOf(paymentPayload);
      onSigned(v === null ? capMicros : Number(v));
      return;
    }
    // A Solana payload is a signed transaction with no plaintext amount; the
    // guard priced the accept before signing, so its amount is what was signed.
    const atomic = signedAtomicOf(paymentRequired?.x402Version, selectedRequirements);
    const decimals = knownAsset(network, selectedRequirements?.asset)?.decimals;
    onSigned(typeof atomic === "bigint" && decimals === 6 ? Number(atomic) : capMicros);
  });
  return client;
}

/** The accepts of a 402's PAYMENT-REQUIRED header, or null when unreadable. */
export function acceptsOfHeader(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const pr = JSON.parse(Buffer.from(value, "base64").toString("utf8"));
    return Array.isArray(pr?.accepts) ? pr.accepts : null;
  } catch { return null; }
}

/** True when the accepts hold an exact accept on `network` in an asset the
 *  known-assets table prices (USDC on Solana mainnet for SOLANA). */
export const offersNetwork = (accepts, network) => Array.isArray(accepts)
  && accepts.some((a) => a && a.scheme === "exact" && a.network === network && knownAsset(network, a.asset));

/** The tools a solana share may call: `probe(tool)` reads the tool's unpaid
 *  402 and returns its accepts (or null). A tool with no Solana accept, or
 *  whose 402 could not be read, is skipped and counted. */
export async function solanaLoadSet(tools, probe, { concurrency = 4 } = {}) {
  const verdicts = new Array(tools.length);
  let next = 0;
  const worker = async () => {
    while (next < tools.length) {
      const i = next++;
      let accepts = null;
      try { accepts = await probe(tools[i]); } catch { accepts = null; }
      verdicts[i] = offersNetwork(accepts, SOLANA);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, tools.length)) }, worker));
  const kept = tools.filter((_, i) => verdicts[i] === true);
  const skipped = tools.filter((_, i) => verdicts[i] !== true).map((t) => t.slug);
  return { tools: kept, skipped };
}

/** The status words read as healthy. Any other word stops the run. */
export const HEALTHY_WORDS = Object.freeze(new Set([
  "ok", "on", "off", "fresh", "clear", "none", "publics", "fallback", "idle", "starting",
  "unconfigured", "disabled", "verify-only", "observe", "refuse",
]));

/** Every status word in a /api/gateway-status answer: [path, word]. */
export function statusWords(body) {
  const out = [];
  const walk = (v, path, depth) => {
    if (!v || typeof v !== "object" || depth > 4) return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && WORD_KEYS.includes(k)) out.push([`${path}.${k}`, x]);
      else if (x && typeof x === "object" && !Array.isArray(x)) walk(x, `${path}.${k}`, depth + 1);
    }
  };
  for (const [field, v] of Object.entries(body || {})) {
    if (NON_WORD_FIELDS.includes(field)) continue;
    if (typeof v === "string") out.push([field, v]);
    else walk(v, field, 0);
  }
  return out;
}

/** Why production does not read healthy, or null. `health` and `gateway` are
 *  the parsed answers, or null when the read failed. */
export function healthVerdict(health, gateway) {
  if (!health || typeof health !== "object") return "health: unreadable";
  if (health.ok !== true) return "health: not ok";
  if (!gateway || typeof gateway !== "object") return "gateway-status: unreadable";
  const words = statusWords(gateway);
  if (!words.length) return "gateway-status: no status words";
  const bad = words.find(([, w]) => !HEALTHY_WORDS.has(w));
  return bad ? `gateway-status: ${bad[0]} reads ${bad[1]}` : null;
}

/** The marker paid-canary.js sends: HMAC(POW_SECRET, "heartbeat:<UTC minute>"). */
export function heartbeatToken(secret, nowMs = Date.now()) {
  return createHmac("sha256", secret).update(`heartbeat:${Math.floor(nowMs / 60_000)}`).digest("base64url").slice(0, 32);
}

/** A fetch that adds the marker to every request, the paid retry included:
 *  built as a Request so the payment header the x402 client set is kept. */
export function markInternal(fetchImpl, secret, now = Date.now) {
  if (!secret) throw new Error("markInternal needs POW_SECRET");
  return (input, init) => {
    const req = new Request(input, init);
    req.headers.set("X-Heartbeat-Token", heartbeatToken(secret, now()));
    return fetchImpl(req);
  };
}

/** The Solana scheme's config: our own RPC when SOLANA_RPC_URL is an https
 *  address, else none (the scheme's public default). */
export function solanaRpcConfig(raw) {
  const v = String(raw ?? "").trim();
  if (!v) return undefined;
  let u; try { u = new URL(v); } catch { return undefined; }
  return u.protocol === "https:" ? { rpcUrl: v } : undefined;
}

/** How long one read blockhash is reused: well inside its life of about 60 s
 *  (150 slots), so a payment signed against it still lands at settlement. */
export const BLOCKHASH_REUSE_MS = 20_000;

/** One recent blockhash shared by every Solana call of a run, so the run's own
 *  RPC reads stay a handful whatever its pace (the scheme otherwise reads one
 *  per payment, which the 12-11 run lost 47 calls to). `fetchLatest()` gives
 *  { blockhash, lastValidBlockHeight }. A value is reused for `reuseMs`
 *  from the moment its read began; past that one read is made, and calls
 *  that arrive meanwhile wait on the same read. A refused read is retried with
 *  backoff, then thrown (that call fails; the next call reads again). */
export function sharedBlockhash({ fetchLatest, reuseMs = BLOCKHASH_REUSE_MS, now = Date.now, attempts = 3, backoffMs = 1_000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  let cached = null;
  let pending = null;
  const read = async () => {
    let err;
    for (let a = 0; a < attempts; a++) {
      const at = now();
      try {
        const v = await fetchLatest();
        const blockhash = typeof v?.blockhash === "string" ? v.blockhash : "";
        const height = String(v?.lastValidBlockHeight ?? "");
        if (!blockhash || !/^\d+$/.test(height)) throw new Error("unreadable blockhash");
        cached = { at, value: { blockhash, lastValidBlockHeight: height } };
        return cached.value;
      } catch (e) {
        err = e;
        if (a < attempts - 1) await sleep(backoffMs * 2 ** a);
      }
    }
    throw err;
  };
  return async () => {
    if (cached && now() - cached.at < reuseMs) return cached.value;
    if (!pending) pending = read().finally(() => { pending = null; });
    return pending;
  };
}

/** A Solana scheme that signs against the shared blockhash: `inner` (one
 *  ExactSvmScheme for the whole run, so its mint read is cached too) gets the
 *  accept with the blockhash in its extra, which it reads in place of its own
 *  RPC read. The accept the payment names (`accepted`) is the one selected,
 *  unchanged; an accept that already carries a blockhash is passed through. */
export function withSharedBlockhash(inner, blockhash) {
  return {
    scheme: inner.scheme,
    ...(typeof inner.findDefaultAsset === "function" ? { findDefaultAsset: (...a) => inner.findDefaultAsset(...a) } : {}),
    async createPaymentPayload(version, req, ctx) {
      const given = req?.extra?.recentBlockhash;
      if (typeof given === "string" && given) return inner.createPaymentPayload(version, req, ctx);
      const bh = await blockhash();
      return inner.createPaymentPayload(version, { ...req, extra: { ...(req?.extra || {}), recentBlockhash: bh.blockhash, lastValidBlockHeight: bh.lastValidBlockHeight } }, ctx);
    },
  };
}

/** Null when the key's address is the expected payer (exact, never
 *  case-folded) or none is expected, else the refusal. */
export function payerMismatch(expected, actual) {
  const want = String(expected ?? "").trim();
  if (!want) return null;
  return want === String(actual ?? "") ? null : "SOLANA_BURNER_KEY is not the key of LOAD_SOLANA_PAYER";
}

/** The class a call's answer is counted under. */
export function statusClass(status) {
  if (!Number.isInteger(status)) return "transport";
  if (status === 402) return "402";
  if (status === 429) return "429";
  return `${Math.floor(status / 100)}xx`;
}

export function percentile(sorted, p) {
  if (!sorted.length) return null;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[i];
}

/**
 * The run loop, with every effect handed in (tested offline against stubs).
 *   callOnce(tool, capMicros, network) -> { status, settled, signedMicros, latencyMs }
 *     signs at most capMicros (the tool's price) on `network` and never throws.
 *   readHealth() -> null when healthy, else the reason.
 * Call i pays on networks[i % networks.length] and picks its tool from that
 * network's set (toolsByNetwork[network], else `tools`). One money total
 * covers every network. Calls start at most perSecond a second (rising to it
 * over rampSeconds from RAMP_START_FRACTION of it; 0 = no ramp), at most
 * `concurrency` at once.
 */
export async function runLoad({
  tools, count, maxMicros, perSecond, callOnce, readHealth, rampSeconds = 0,
  networks = [BASE], toolsByNetwork = null,
  concurrency = Math.min(MAX_CONCURRENCY, Math.max(2, Math.ceil(perSecond * 4))), maxP95Ms = Infinity,
  healthEvery = HEALTH_EVERY, maxConsecutiveFailures = MAX_CONSECUTIVE_FAILURES,
  random = Math.random, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  onProgress = null, healthRecheckMs = 5_000,
}) {
  const s = {
    started: 0, completed: 0, settled: 0, byClass: {}, byTool: {}, byNetwork: {}, transportCauses: {},
    signedMicros: 0, settledMicros: 0, reservedMicros: 0, peakCommittedMicros: 0,
    latencies: [], consecutiveFailures: 0, stopReason: null,
  };
  const inflight = new Set();
  const stop = (reason) => { if (!s.stopReason) s.stopReason = reason; };
  const poolOf = (n) => (toolsByNetwork ? toolsByNetwork[n] : tools);
  if (!Array.isArray(networks) || !networks.length) { stop("no network"); return finish(); }
  for (const n of networks) {
    s.byNetwork[networkLabel(n)] = { calls: 0, settled: 0, refused: 0, failed: 0 };
    const pool = poolOf(n);
    if (!Array.isArray(pool) || !pool.length) { stop(networks.length > 1 ? `empty tool set on ${networkLabel(n)}` : "empty tool set"); return finish(); }
  }

  const recent = [];
  const first = await readHealth();
  if (first) stop(`health before start: ${first}`);
  const t0 = now();

  for (let i = 0; i < count && !s.stopReason; i++) {
    if (i > 0 && i % healthEvery === 0) {
      // One unhealthy read is read again after a short wait: a status word
      // that reads unknown for one request (its reader threw) does not end a
      // run, a word that stays unhealthy does.
      let why = await readHealth();
      if (why) { await sleep(healthRecheckMs); why = await readHealth(); }
      if (why) { stop(why); break; }
    }
    if (s.stopReason) break;
    const network = networks[i % networks.length];
    const pool = poolOf(network);
    const tool = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))];
    const committed = s.signedMicros + s.reservedMicros;
    if (committed + tool.priceMicros > maxMicros) { stop("money cap"); break; }
    const due = t0 + startOffsetMs(i, { perSecond, rampSeconds }) - now();
    if (due > 0) await sleep(due);
    while (inflight.size >= concurrency) await Promise.race(inflight);
    if (s.stopReason) break;
    s.reservedMicros += tool.priceMicros;
    s.peakCommittedMicros = Math.max(s.peakCommittedMicros, s.signedMicros + s.reservedMicros);
    s.started++;
    const p = (async () => {
      let r;
      try { r = await callOnce(tool, tool.priceMicros, network); } catch { r = { status: null, settled: false, signedMicros: tool.priceMicros, latencyMs: null }; }
      s.reservedMicros -= tool.priceMicros;
      // A signature is held to the tool's price; a figure above it is counted at the price.
      const signed = Math.min(tool.priceMicros, Math.max(0, Number(r?.signedMicros) || 0));
      s.signedMicros += signed;
      if (r?.status === 200 && r?.settled === true) { s.settled++; s.settledMicros += signed; }
      const cls = statusClass(r?.status);
      s.byClass[cls] = (s.byClass[cls] || 0) + 1;
      if (cls === "transport") {
        const c = typeof r?.cause === "string" && r.cause ? r.cause : "unknown";
        if (s.transportCauses[c] || Object.keys(s.transportCauses).length < 20) s.transportCauses[c] = (s.transportCauses[c] || 0) + 1;
      }
      const t = (s.byTool[tool.slug] ||= {});
      t[cls] = (t[cls] || 0) + 1;
      const nc = s.byNetwork[networkLabel(network)];
      nc.calls++;
      if (r?.status === 200 && r?.settled === true) nc.settled++;
      else if (r?.status === 402) nc.refused++;
      else if (r?.status !== 200) nc.failed++;
      if (Number.isFinite(r?.latencyMs)) {
        s.latencies.push(r.latencyMs);
        recent.push(r.latencyMs);
        if (recent.length > LATENCY_WINDOW) recent.shift();
        if (recent.length === LATENCY_WINDOW && !s.stopReason) {
          const p95 = percentile([...recent].sort((a, b) => a - b), 95);
          if (p95 > maxP95Ms) stop(`p95 latency ${p95} ms over ${maxP95Ms} ms (last ${LATENCY_WINDOW} calls)`);
        }
      }
      s.completed++;
      if (r?.status === 200) s.consecutiveFailures = 0;
      else if (++s.consecutiveFailures >= maxConsecutiveFailures) stop(`${maxConsecutiveFailures} failures in a row`);
      if (onProgress && s.completed % 1000 === 0) onProgress(s);
    })();
    inflight.add(p);
    p.finally(() => inflight.delete(p));
  }
  await Promise.all(inflight);
  if (!s.stopReason) stop("completed");
  return finish();

  function finish() {
    const sorted = [...s.latencies].sort((a, b) => a - b);
    return {
      stopReason: s.stopReason, started: s.started, completed: s.completed, settled: s.settled,
      byClass: s.byClass, byTool: s.byTool, byNetwork: s.byNetwork, transportCauses: s.transportCauses,
      signedMicros: s.signedMicros, settledMicros: s.settledMicros, peakCommittedMicros: s.peakCommittedMicros,
      p50Ms: percentile(sorted, 50), p95Ms: percentile(sorted, 95),
    };
  }
}

/** The exit code a finished run ends with. */
export const exitCodeOf = (stopReason) => (stopReason === "completed" || stopReason === "money cap" ? 0 : 1);

async function readJson(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { signal: AbortSignal.timeout(20_000) });
    if (!r.ok) { await r.text().catch(() => ""); return null; }
    return await r.json();
  } catch { return null; }
}

/** The paid call the run loop makes: one fresh client per call on the call's
 *  network (buildPayClient), registered by `registerByNetwork[network]`, pinned
 *  to `payToByNetwork[network]`. A network with no registration or no
 *  published address pays nothing. Never throws. */
export function makeCallOnce({ x402Client, wrapFetchWithPayment, fetchImpl, examples, target, registerByNetwork, payToByNetwork, timeoutMs = CALL_TIMEOUT_MS }) {
  return async (tool, capMicros, network = BASE) => {
    let signedMicros = 0;
    const started = Date.now();
    try {
      const register = registerByNetwork?.[network];
      const payTo = payToByNetwork?.[network];
      if (typeof register !== "function" || !payTo) return { status: null, settled: false, signedMicros: 0, latencyMs: null };
      const client = buildPayClient({ x402Client, network, capMicros, payTo, register, onSigned: (m) => { signedMicros = m; } });
      const payFetch = wrapFetchWithPayment(fetchImpl, client);
      const { url, init } = await sweepRequest(tool, examples, { target });
      const res = await payFetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
      const settled = Boolean(res.headers.get("payment-response") || res.headers.get("x-payment-response"));
      await res.arrayBuffer().catch(() => null);
      return { status: res.status, settled, signedMicros, latencyMs: Date.now() - started };
    } catch (e) {
      return { status: null, settled: false, signedMicros, latencyMs: null, cause: transportCause(e) };
    }
  };
}

/** A short cause for a call that threw, safe for a public log: the error's
 *  name and the first words of its message (and its cause's), with URLs (a
 *  bare host and path too, written with no scheme), key parameters, long
 *  base58, hex or token runs and digits beyond a status code removed. Three
 *  general rules close the class: everything after a credential label
 *  (`API key:`, `Authorization:`, `token=`, `password:` and the like, and the
 *  word after `Bearer`) is dropped, and any word that holds a slash, a
 *  question mark or an `@` (a path, a query, an IP address and port with a
 *  path, a user and password before a host) is dropped whole. */
export function transportCause(e) {
  const part = (x) => {
    if (!x) return "";
    const name = String(x?.name || "Error").slice(0, 40);
    const msg = String(x?.message ?? x).slice(0, 2000)
      // A credential label: the rest of the message is the credential.
      .replace(/\b(api[-_ ]?key|x-api-key|access[-_ ]?token|authorization|auth|token|secret|password|passwd|credentials?|key)\s*[:=][^]*$/i, "$1: <key>")
      .replace(/\bbearer\s+\S+/gi, "Bearer <key>")
      .replace(/\b[a-z][a-z0-9+.-]{0,15}:\/\/\S+/gi, "<url>")
      // A host and path with no scheme (an RPC address whose path holds its key).
      .replace(/\b[a-z0-9](?:[a-z0-9-]{0,62}\.)+[a-z]{2,63}(?::\d{1,5})?[/?]\S*/gi, "<url>")
      .replace(/\b(?:api[-_]?key|access[-_]?token|token|key|secret|auth)=[^\s&]+/gi, "<key>")
      // Any word holding a path, a query or a user before a host, with no scheme.
      .replace(/[^\s/?@]*[/?@]\S*/g, "<url>")
      .replace(/\b(0x)?[0-9a-fA-F]{16,}\b/g, "<hex>")
      .replace(/\b[1-9A-HJ-NP-Za-km-z]{24,}\b/g, "<b58>")
      .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{24,}(?![A-Za-z0-9_-])/g, "<token>")
      .replace(/\s+/g, " ").trim().slice(0, 80);
    return `${name}: ${msg}`;
  };
  const head = part(e);
  const inner = e?.cause ? part(e.cause) : "";
  return inner ? `${head} <- ${inner}`.slice(0, 200) : head;
}

/** The unpaid 402's accepts for one tool (its published example, no payment). */
export async function probeAccepts(tool, { fetchImpl, examples, target, timeoutMs = 20_000 }) {
  const { url, init } = await sweepRequest(tool, examples, { target });
  const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  await res.arrayBuffer().catch(() => null);
  return res.status === 402 ? acceptsOfHeader(res.headers.get("payment-required")) : null;
}

// --- CLI (network). Importing this module for tests runs none of this. ---
export async function main(env = process.env) {
  installPublicLog();
  const inputs = parseLoadInputs(env);
  if (inputs.error) { console.error(`load-run: ${inputs.error}`); return 2; }
  const { networks } = inputs;
  let target;
  try { target = assertOwnPaidTarget(env.TARGET_URL || "https://agent402.tools", "load-run", { env, throwOnRefuse: true }).replace(/\/+$/, ""); }
  catch (e) { console.error(String(e?.message || e)); return 2; }
  const pk = String(env.BURNER_KEY || "").trim();
  if (networks.includes(BASE) && !pk) { console.error("load-run: no BURNER_KEY; nothing is paid"); return 2; }
  const solRaw = String(env.SOLANA_BURNER_KEY || "").trim();
  if (networks.includes(SOLANA) && !solRaw) { console.error("load-run: no SOLANA_BURNER_KEY; nothing is paid"); return 2; }
  const secret = String(env.POW_SECRET || "").trim();
  if (!secret) { console.error("load-run: no POW_SECRET; the buys could not be booked as ours, so none is made"); return 2; }
  const marked = markInternal(fetch, secret);

  const [pricing, spec, manifest] = await Promise.all([
    readJson(`${target}/api/pricing`, marked), readFullOpenapi((p) => readJson(`${target}${p}`, marked)), readJson(`${target}/.well-known/x402`, marked),
  ]);
  if (!pricing || !spec) { console.error("load-run: /api/pricing or /openapi.json unreadable; nothing is paid"); return 2; }
  const payTos = publishedPayTos(manifest);
  const unpinned = networks.filter((n) => !payTos[n]);
  if (unpinned.length) { console.error(`load-run: the receiving address for ${unpinned.map(networkLabel).join(", ")} could not be read from /.well-known/x402; nothing is paid`); return 2; }
  const examples = examplesFromSpec(spec);
  const tools = selectLoadTools(pricing.endpoints, { examples });
  if (!tools.length) { console.error("load-run: the load set is empty; nothing is paid"); return 2; }
  console.log(`load-run: ${tools.length} tools in the load set (pure CPU, fixed price at or under ${LOAD_MAX_PRICE_USD} USD); network ${inputs.network}, count ${inputs.count}, ${inputs.perSecond}/s${inputs.rampSeconds ? ` (ramp ${inputs.rampSeconds} s from ${inputs.perSecond * RAMP_START_FRACTION}/s)` : ""}, cap $${figure(inputs.maxUsd, env)}`);

  const toolsByNetwork = {};
  let skippedNoSolanaAccept = 0;
  if (networks.includes(BASE)) toolsByNetwork[BASE] = tools;
  if (networks.includes(SOLANA)) {
    const sol = await solanaLoadSet(tools, (t) => probeAccepts(t, { fetchImpl: marked, examples, target }));
    toolsByNetwork[SOLANA] = sol.tools;
    skippedNoSolanaAccept = sol.skipped.length;
    console.log(`load-run: solana: ${sol.tools.length} tools offer a Solana accept; skipped (no Solana accept) ${sol.skipped.length}`);
    if (!sol.tools.length) { console.error("load-run: no tool in the load set offers a Solana accept; nothing is paid"); return 2; }
  }

  const [{ x402Client }, { wrapFetchWithPayment }] = await Promise.all([import("@x402/core/client"), import("@x402/fetch")]);
  const registerByNetwork = {};
  if (networks.includes(BASE)) {
    const [{ privateKeyToAccount }, { registerExactEvmScheme }] = await Promise.all([import("viem/accounts"), import("@x402/evm/exact/client")]);
    const account = privateKeyToAccount(pk);
    registerByNetwork[BASE] = (client) => registerExactEvmScheme(client, { signer: account, networks: [BASE] });
  }
  if (networks.includes(SOLANA)) {
    let signer;
    try {
      const [kit, { ExactSvmScheme }] = await Promise.all([import("@solana/kit"), import("@x402/svm/exact/client")]);
      const bytes = solRaw.startsWith("[") ? Uint8Array.from(JSON.parse(solRaw)) : new Uint8Array(kit.getBase58Encoder().encode(solRaw));
      signer = await kit.createKeyPairSignerFromBytes(bytes);
      // The scheme reads the mint and a recent blockhash for every payment;
      // the run shares one scheme (the mint read once) and one blockhash
      // (sharedBlockhash), read through SOLANA_RPC_URL when set.
      const svmConfig = solanaRpcConfig(env.SOLANA_RPC_URL);
      const { createRpcClient } = await import("@x402/svm");
      const rpc = createRpcClient(SOLANA, svmConfig?.rpcUrl);
      const blockhash = sharedBlockhash({ fetchLatest: async () => (await rpc.getLatestBlockhash().send()).value });
      const scheme = withSharedBlockhash(new ExactSvmScheme(signer, svmConfig), blockhash);
      registerByNetwork[SOLANA] = (client) => client.register(SOLANA, scheme);
    } catch {
      console.error("load-run: SOLANA_BURNER_KEY could not be read as a Solana key, or the Solana client is not installed; nothing is paid");
      return 2;
    }
    const wrongPayer = payerMismatch(env.LOAD_SOLANA_PAYER, signer.address);
    if (wrongPayer) { console.error(`load-run: ${wrongPayer}; nothing is paid`); return 2; }
  }
  const callOnce = makeCallOnce({ x402Client, wrapFetchWithPayment, fetchImpl: marked, examples, target, registerByNetwork, payToByNetwork: payTos });
  const readHealth = async () => healthVerdict(await readJson(`${target}/health`, marked), await readJson(`${target}/api/gateway-status`, marked));

  const startedAt = new Date().toISOString();
  const out = await runLoad({
    tools, toolsByNetwork, networks, count: inputs.count, maxMicros: inputs.maxMicros, perSecond: inputs.perSecond, rampSeconds: inputs.rampSeconds, maxP95Ms: inputs.maxP95Ms, callOnce, readHealth,
    onProgress: (s) => console.log(`progress: ${s.completed} done, by class ${JSON.stringify(s.byClass)}, settled ${s.settled}`),
  });
  const spent = microsToUsd(out.settledMicros);
  console.log(`by class: ${JSON.stringify(out.byClass)}`);
  for (const [label, c] of Object.entries(out.byNetwork)) {
    console.log(`network ${label}: calls ${c.calls}, settled ${c.settled}, refused ${c.refused}, failed ${c.failed}${label === "solana" ? `, skipped (no Solana accept) ${skippedNoSolanaAccept}` : ""}`);
  }
  console.log(`settled: ${out.settled} of ${out.completed}`);
  console.log(`spent: $${figure(spent.toFixed(6), env)} (signed $${figure(microsToUsd(out.signedMicros).toFixed(6), env)})`);
  console.log(`latency: p50 ${out.p50Ms ?? "n/a"} ms, p95 ${out.p95Ms ?? "n/a"} ms`);
  console.log(`stop reason: ${out.stopReason}`);
  if (out.transportCauses && Object.keys(out.transportCauses).length) console.log(`transport causes: ${JSON.stringify(out.transportCauses)}`);
  const file = String(env.LOAD_SUMMARY_FILE || "").trim();
  if (file) {
    const summary = {
      startedAt, endedAt: new Date().toISOString(), inputs: { count: inputs.count, perSecond: inputs.perSecond, rampSeconds: inputs.rampSeconds, maxP95Ms: inputs.maxP95Ms, network: inputs.network },
      toolCount: tools.length, stopReason: out.stopReason, started: out.started, completed: out.completed, settled: out.settled,
      byClass: out.byClass, transportCauses: out.transportCauses, byNetwork: out.byNetwork, skippedNoSolanaAccept, byTool: out.byTool, p50Ms: out.p50Ms, p95Ms: out.p95Ms,
      spentUsd: spent, signedUsd: microsToUsd(out.signedMicros), maxUsd: inputs.maxUsd,
    };
    writeFileSync(file, JSON.stringify(forPublicFile(summary, env), null, 2) + "\n");
  }
  return exitCodeOf(out.stopReason);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e) => { console.error(`load-run: ${String(e?.message || e).slice(0, 200)}`); process.exit(1); });
}
