#!/usr/bin/env node
// agent402-tollbooth: an open-source, self-hostable x402 "pay-per-crawl" gate.
//
// Put it in front of any site or API: human visitors pass through free, while
// AI crawlers / agents must pay per request, either in USDC over the x402
// protocol, or for free by solving a proof-of-work (no wallet, no signup, no
// account). Use it two ways:
//
//   1. Express middleware:   app.use(createTollbooth({ ... }))
//   2. Reverse proxy (CLI):  TOLLBOOTH_UPSTREAM=https://your-site.com npx agent402-tollbooth
//
// The proof-of-work rail works out of the box with zero configuration. To also
// accept USDC, set `payTo` and supply `verifyX402` (wire it to the standard
// x402 server middleware / your facilitator, see REFERENCE.md).
import { readFileSync, realpathSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { hostname, networkInterfaces } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { createPow } from "./pow.js";
import { CLIENT_TRUST_HEADERS } from "./strip-headers.js";
import { createProxy as proxyTo, isWebSocketRequest, canRelayWebSockets, MAX_HEADER_BYTES } from "./proxy.js";
import { makeBotMatcher, makeBotFinder, makeKnownFreeFinder, AI_BOTS, isHealthPath, asksForAnother, parseAgentList, resolveAgentLists, chargesKnownFreeNotice, defaultPresetNotice, presetAgents, presetName, parseChargeList, parseFreePaths, makeFreePathMatcher, sitemapPaths, makeStrictRule, whoPays, whoIsWho } from "./bots.js";
import { memorySink, withUncounted, AGENT_PART } from "./sinks.js";
import { createPaymentLog, amountText, dollarsOf, PAYMENT_LOG_DEFAULT } from "./payments.js";
import { createAgentTally, agentField, agentLabel, NO_USER_AGENT, agentTopN, isNonBrowserAgent, limitAgents, loadAgents, publicStats } from "./agents.js";
import { NODE_OPTIONS, KNOWN_ENV, unknownOptions, unknownEnv, describeUnknown, isNearMiss, shownArgument, argumentProblem, allowUnknownEnv, readBool, settingsHelp, valueProblems, isBlank, withoutBlanks, readObserve, readHealthPaths, blankNote, readPrice, readPayTo, readFilePath, readMode, readPowBits, readTimeLimit, readHttpUrl, readTrustProxy, readPaymentLog, readAgentTopN, readPerBit, readReplayStore, readChainIds, priceNote, observeUnclear } from "./settings.js";
import { createOutcomes, withTimeLimit, readsAsNoAnswer, readsAsAlreadyUsed, readRefusal, VERIFY_TIMEOUT_DEFAULT_MS, SETTLE_TIMEOUT_DEFAULT_MS } from "./payment-outcomes.js";
import { paymentOfHeaders, notTakenUp, plainRefusal, rememberUntil, signedBytesId, hashText } from "./payment-id.js";
import { createPaymentAlert } from "./alerts.js";
import { describe402 } from "./edge.js";
import { createStatsFile } from "./file-stats.js";
import { challengesFromPaymentRequired, translateCredential, receiptFromPaymentResponse, isMppCredential, DEFAULT_MPP_CHAIN_IDS } from "./mpp.js";
import { tempoConfig, mintTempoChallenges, parseTempoCredential, checkTempoBinding, tempoRelay, relayInput, broadcastIdempotencyKey, tempoReceiptHeader, tempoProblem, confirmTempoSettlement } from "./tempo.js";

// The paths an empty-User-Agent health check may read free (healthPaths).
export const DEFAULT_HEALTH_PATHS = Object.freeze(["/healthz", "/health"]);

export { AI_BOTS, AI_TRAINING_BOTS, AI_SEARCH_BOTS, AI_USER_FETCHERS, AGENT_PRESETS, presetAgents, makeBotMatcher, makeBotFinder, parseAgentList, resolveAgentLists, SEARCH_ENGINE_BOTS, LINK_PREVIEW_BOTS, MONITOR_BOTS, KNOWN_FREE_GROUPS, DEFAULT_FREE_PATHS, parseFreePaths, makeFreePathMatcher } from "./bots.js";
export { publicStats, agentLabel } from "./agents.js";
export { SETTINGS, KNOWN_ENV } from "./settings.js";
export { createPow, leadingZeroBits } from "./pow.js";
export { memorySink, kvStatsSink, httpStatsSink } from "./sinks.js";
export { sqliteReplayStore, redisReplayStore } from "./replay.js";
export { challengesFromPaymentRequired, translateCredential, receiptFromPaymentResponse, DEFAULT_MPP_CHAIN_IDS } from "./mpp.js";
export { tempoConfig, mintTempoChallenges, parseTempoCredential, checkTempoBinding, tempoRelay, toBaseUnits, resolveTempoToken, TEMPO_USDC_E, TEMPO_PATHUSD, TEMPO_OUSD, TEMPO_TOKENS, TEMPO_DEFAULT_CURRENCIES, TEMPO_MAINNET_CHAIN_ID } from "./tempo.js";

// P1.5 / FR4-10: a first-party `verifyX402` built from a standard @x402/express
// payment middleware, that OWNS timeout + cancellation. The gate calls
// verifyX402(req, opts) and puts an AbortSignal on `opts.signal` (aborted when
// the gate's own verify timeout fires); this wrapper honors it, once the signal
// aborts (or its own optional backstop timeout fires) it settles the verify
// promise immediately and reports NOT-verified, so a slow middleware can't leave
// the gate hanging or produce a charged-then-denied result after the gate has
// returned 402. Grants on next(); denies when the middleware writes a 402.
//
// DEPRECATED (0.7.0) - use `createTollbooth({ x402: paymentMiddleware })` instead.
// @x402/express v2's default `authorization` flow verifies BEFORE the handler
// but SETTLES AFTER the handler ends the response (it wraps res.end and awaits
// it). This wrapper hands the middleware a stub response that the real handler
// never ends, so with a v2 middleware it grants on verify and the settlement
// never runs: the buyer is served and never charged. It only ever settled with
// v1 middlewares that settled before calling next(). Kept for those callers;
// warns once at construction. The `x402` option delegates to the middleware
// with the REAL response, so verify, handler and settle happen in the
// middleware's own order, exactly once.
//
// LIMITATION (documented): @x402/express settles by BROADCASTING and exposes no
// cancel hook, so this wrapper cannot abort an on-chain settle already in flight.
// Keep TOLLBOOTH_VERIFY_TIMEOUT_MS comfortably above your settle latency so the
// abort is a backstop, not the normal path; or front it with a facilitator that
// supports cancellation.
let warnedVerifierFromExpress = false;
export function x402VerifierFromExpress(paymentMiddleware, { timeoutMs } = {}) {
  if (typeof paymentMiddleware !== "function") {
    throw new TypeError("x402VerifierFromExpress: paymentMiddleware must be a function");
  }
  if (!warnedVerifierFromExpress) {
    warnedVerifierFromExpress = true;
    console.warn("[agent402-tollbooth] x402VerifierFromExpress is deprecated: with @x402/express v2 (settle-after-handler) it grants on verify and never settles. Pass the middleware as createTollbooth({ x402: paymentMiddleware }) instead.");
  }
  const verifier = (req, opts = {}) => new Promise((resolve, reject) => {
    const signal = opts?.signal;
    let done = false;
    let timer = null;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      fn(v);
    };
    const onAbort = () => finish(resolve, false); // gate timed out → treat as not verified
    if (signal?.aborted) return finish(resolve, false);
    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (timeoutMs > 0) timer = setTimeout(() => finish(resolve, false), timeoutMs);
    // Minimal response shim: the middleware calls next() to GRANT, or writes a
    // 402 via status/json/send/end to DENY.
    const res = {
      setHeader() { return this; }, getHeader() {}, removeHeader() { return this; }, getHeaders() { return {}; },
      status() { return this; }, json() { finish(resolve, false); return this; },
      send() { finish(resolve, false); return this; }, end() { finish(resolve, false); return this; },
      writeHead() { return this; }, write() { return true; }, flushHeaders() {},
    };
    try {
      Promise.resolve(paymentMiddleware(req, res, () => finish(resolve, true))).catch((e) => finish(reject, e));
    } catch (e) { finish(reject, e); }
  });
  verifier.seesNoSettlement = true;
  return verifier;
}

// Middleware mode hands the request on to the operator's own handlers, so it
// strips what the proxy strips before next(): the gate's own signals always
// (no proxy in front ever sets them), and the forwarding, client-address and
// scheme headers, X-Forwarded-For among them, unless the request came from a
// proxy the app trusts (Express's `trust proxy` setting names it; with none
// set, no peer is trusted). A trusted proxy's forwarding headers are the ones
// req.ip and req.protocol read, so they are left for the app; any other
// client's are its own words and are removed.
const GATE_SIGNAL_HEADERS = new Set(["x-tollbooth-paid", "x-tollbooth-error", "x-pow-error"]);
const FORWARDING_HEADERS = new Set([...CLIENT_TRUST_HEADERS, "x-forwarded-for"].filter((h) => !GATE_SIGNAL_HEADERS.has(h)));
// The three Express itself reads (req.ip, req.hostname, req.protocol). A hop
// count or `true` trusts whatever peer connects, by position and not by
// address, so it keeps these and no other header a client can write.
const EXPRESS_READS = new Set(["x-forwarded-for", "x-forwarded-host", "x-forwarded-proto"]);
// A function of the operator's own is asked about addresses no proxy has (the
// documentation ranges): one that trusts them reads the position, not the address.
const NO_PROXY_ADDRESSES = ["192.0.2.1", "203.0.113.1", "2001:db8::1"];
const trustNamesNoAddress = (req) => {
  try {
    const t = req.app?.get?.("trust proxy");
    return t === true || typeof t === "number" || (typeof t === "function" && NO_PROXY_ADDRESSES.some((a) => Boolean(t(a, 0))));
  } catch { return true; }
};
function peerIsTrustedProxy(req) {
  try {
    const trust = req.app?.get?.("trust proxy fn");
    const peer = req.socket?.remoteAddress || req.connection?.remoteAddress;
    return typeof trust === "function" && !!peer && trust(peer, 0) === true;
  } catch { return false; }
}
export function stripInboundTrustHeaders(req) {
  const headers = req?.headers;
  if (!headers || typeof headers !== "object") return;
  const drop = !peerIsTrustedProxy(req) ? new Set([...GATE_SIGNAL_HEADERS, ...FORWARDING_HEADERS])
    : trustNamesNoAddress(req) ? new Set([...GATE_SIGNAL_HEADERS, ...[...FORWARDING_HEADERS].filter((h) => !EXPRESS_READS.has(h))])
      : GATE_SIGNAL_HEADERS;
  let removed = false;
  for (const k of Object.keys(headers)) {
    if (drop.has(k.toLowerCase())) { delete headers[k]; removed = true; }
  }
  // rawHeaders is [name, value, name, value, ...]: the same names leave it too.
  if (removed && Array.isArray(req.rawHeaders)) {
    const kept = [];
    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      if (!drop.has(String(req.rawHeaders[i]).toLowerCase())) kept.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
    }
    try { req.rawHeaders = kept; } catch { /* a read-only rawHeaders keeps its copy */ }
  }
}

/**
 * Create the tollbooth middleware: (req, res, next), for Express or a plain
 * node:http server (call it with a `next` that runs your own handler).
 * @param {object} [config]
 * @param {string} [config.price="$0.001"]     advertised price per request
 * @param {string|null} [config.payTo]         wallet for the x402 quote (enables USDC rail)
 * @param {string} [config.network="base"]     x402 network (e.g. base, or robinhood / eip155:4663 for USDG)
 * @param {string} [config.asset="USDC"]        stablecoin symbol in the quote (USDG on Robinhood Chain)
 * @param {boolean} [config.pow=true]          enable the free proof-of-work rail
 * @param {number} [config.powDifficulty]      PoW difficulty in leading zero bits
 * @param {object} [config.replayStore]        shared single-use PoW backend, `{ claim(token, expiresAtMs) => boolean|Promise<boolean> }`.
 *                                             Default is THIS PROCESS'S memory; required for multi-worker / multi-instance / serverless. See replay.js.
 * @param {string[]} [config.botUserAgents]    user-agents to charge (default: the preset's agents)
 * @param {"training"|"training+search"|"all"} [config.preset] which groups of AI agents the list charges: training crawlers only,
 *                                             training crawlers and AI search indexers, or those and user-triggered fetchers
 *                                             (default "training+search"; "all" is the same agents as AI_BOTS; env TOLLBOOTH_PRESET)
 * @param {string[]|string} [config.chargeAgents] user-agent tokens to charge on top of that list (array or comma list; env TOLLBOOTH_CHARGE_AGENTS)
 * @param {string[]|string} [config.freeAgents]   user-agent tokens exempt from the charge in every mode; a free entry wins over a charge entry (env TOLLBOOTH_FREE_AGENTS)
 * @param {(req)=>boolean} [config.charge]     custom "should this client pay?" predicate
 * @param {(req)=>boolean} [config.free]       custom force-allow predicate (wins over charge)
 * @param {(req, requirements)=>boolean|Promise<boolean>} [config.verifyX402]  legacy verify-only USDC check (deprecated for settle-after-handler middlewares; see `x402`)
 * @param {Function} [config.x402]              an @x402/express `paymentMiddleware(...)` (or compatible (req,res,next)) that owns
 *                                             verify + settle. The gate delegates paid requests to it with the REAL response, so
 *                                             settlement runs in the middleware's own order (v2: after the handler), and it lifts
 *                                             the middleware's PAYMENT-REQUIRED onto the gate's 402 so stock x402 v2 clients can pay.
 * @param {boolean} [config.mpp]               accept MPP (Machine Payments Protocol) clients too - default true when `x402` is set.
 *                                             Adds WWW-Authenticate: Payment challenges to the 402 and settles Authorization: Payment
 *                                             credentials through the same `x402` middleware (evm/charge on the chains it advertises).
 * @param {string} [config.mppSecret]          HMAC secret binding MPP challenge ids (default: powSecret / TOLLBOOTH_SECRET, else per-process random)
 * @param {number[]|"all"} [config.mppNetworks] EVM chain ids to offer as MPP challenges (default Base + Celo, what a stock mppx client can sign)
 * @param {string} [config.resourceBaseUrl]    absolute base for the x402 `resource`/PoW binding
 * @param {string} [config.message]            human-readable note included in the 402
 * @param {boolean} [config.observe]           observe-only: classify, count, never 402 (deploy a week before enforcing)
 * @param {object} [config.statsSink]          pluggable durable-stats sink (default: in-memory). See sinks.js.
 * @param {number} [config.agentTopN=20]       how many unmatched non-browser user-agents the stats show (0 to 100; env TOLLBOOTH_AGENT_TOP_N)
 * @param {number} [config.paymentLog=500]    how many payments the record keeps, for at most 90 days (0 to 5000, 0 for none; env TOLLBOOTH_PAYMENT_LOG). Read it with gate.payments()
 * @param {number} [config.verifyTimeoutMs=10000] how long the payment service gets to check a payment; past it the client gets a 503, not charged (env TOLLBOOTH_VERIFY_TIMEOUT_MS)
 * @param {number} [config.settleTimeoutMs=20000] how long a settlement gets before the client is told its outcome is not known yet (env TOLLBOOTH_SETTLE_TIMEOUT_MS)
 */
/** Tempo config from env (null when TOLLBOOTH_TEMPO_API_KEY is unset). */
export function tempoFromEnv(env = process.env) {
  const apiKey = (env.TOLLBOOTH_TEMPO_API_KEY || "").trim();
  if (!apiKey) return null;
  const recipient = (env.TOLLBOOTH_TEMPO_RECIPIENT || env.TOLLBOOTH_PAYTO || "").trim();
  const currencies = (env.TOLLBOOTH_TEMPO_CURRENCY || "").split(",").map((s) => s.trim()).filter(Boolean);
  const splits = (env.TOLLBOOTH_TEMPO_SPLITS || "").split(",").map((s) => s.trim()).filter(Boolean).map((pair) => {
    const [recipient, amount] = pair.split(":").map((x) => x.trim());
    return { recipient, amount };
  });
  return {
    apiKey, recipient,
    ...(currencies.length ? { currencies } : {}),
    ...(splits.length ? { splits } : {}),
    ...(env.TOLLBOOTH_TEMPO_API_BASE ? { apiBaseUrl: env.TOLLBOOTH_TEMPO_API_BASE } : {}),
  };
}

// The gate writes its own answers with Node's response API (statusCode,
// setHeader, end), so it runs under a plain node:http server as well as under
// Express. Where Express's helpers are present they are used as before, so an
// Express app's answers are unchanged.
function sendJson(res, status, body) {
  if (typeof res.status === "function" && typeof res.json === "function") return res.status(status).json(body);
  const text = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(text));
  return res.end(text);
}

// An x402 payment middleware is written for Express: it reads req.header(),
// req.path, req.protocol, req.originalUrl and req.query, and answers with
// res.status(), res.json() and res.send(). Under a plain node:http server
// those are missing, so the gate adds the few it needs, built on Node's own
// API, before it hands the request to the middleware. Nothing is replaced on
// an Express request, which already has them all.
function expressShape(req, res, protocol) {
  if (typeof res.status !== "function") res.status = function status(code) { res.statusCode = code; return res; };
  if (typeof res.json !== "function") {
    res.json = function json(body) {
      const text = JSON.stringify(body);
      if (!res.getHeader("Content-Type")) res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.end(text);
      return res;
    };
  }
  if (typeof res.send !== "function") {
    res.send = function send(body) {
      if (body != null && typeof body === "object" && !Buffer.isBuffer(body)) return res.json(body);
      res.end(body == null ? "" : body);
      return res;
    };
  }
  const header = (name) => { const v = req.headers[String(name).toLowerCase()]; return Array.isArray(v) ? v.join(", ") : v; };
  if (typeof req.header !== "function") req.header = header;
  if (typeof req.get !== "function") req.get = header;
  if (req.originalUrl === undefined) req.originalUrl = req.url || "/";
  if (req.path === undefined || req.query === undefined) {
    let u = null;
    try { u = new URL(req.originalUrl || "/", "http://internal.invalid"); } catch { /* keep the raw target */ }
    if (req.path === undefined) req.path = u ? u.pathname : String(req.originalUrl || "/").split("?")[0];
    if (req.query === undefined) req.query = u ? Object.fromEntries(u.searchParams) : {};
  }
  if (req.protocol === undefined) req.protocol = protocol;
}

// Set when the CLI has already warned that its payTo has no facilitator.
let cliWarnedUnsettled = false;
let saidDefaultPreset = false; // once a process, however many gates it makes
// The per-process replay warning is said once per process, however many gates
// are made (the bundled proxy says it in its own words and sets this).
let warnedProcessReplay = false;
// Unknown TOLLBOOTH_* names that are not near a real one are named once.
let warnedUnknownEnv = false;
/** The value of `replayStore` (or TOLLBOOTH_REPLAY_STORE) that says "one
 *  process, on purpose": the in-memory record, with no warning. */
export const MEMORY_REPLAY = "memory";


// How long a client is told to wait when the payment service did not answer.
const PAYMENT_RETRY_SECONDS = 30;
// A request with no payment only needs the price: it never waits on the
// payment service longer than this, and once that service was too slow the
// next ones do not wait at all for a while.
const UNPAID_WAIT_MS = 3_000;
const UNPAID_SKIP_MS = 15_000;
// When the "facilitator is not answering" line was last printed (at most once a minute).
let warnedPaymentDown = 0;

// Said on a 402 for a payment that buys nothing here.
const ALREADY_USED_NOTE = "This payment already paid for a page, and that page was sent. One payment buys one page: sign a new payment for this one.";
const OTHER_REQUEST_NOTE = "This payment was sent with another request, and it may have been taken for that one. One payment buys one page: send that same request again to get its page, or sign a new payment for this one.";
const EARLIER_PAYMENT_NOTE = "An earlier attempt with this same payment got no answer from the payment service, so it may have been charged. Check the wallet's transfers before signing a new payment.";
const USED_ELSEWHERE_NOTE = "The payment service says this payment was already used, and this gate has no record of the page it bought. It may have been charged: check the wallet's transfers, and ask the site, before signing a new payment.";
// What a refusal says of money: false when nothing can have been taken, else
// "unknown" with the words to go by.
const NOT_CHARGED = " You were not charged on x402.";
const MAYBE_EARLIER = " Nothing was taken for this request. If you sent this same payment before, it may have been charged then: check the wallet's transfers before signing a new one.";
const UNPROVEN_NOTE = "not proven: the payment service said this payment was used before, and this gate has no record of sending it. Look for the transfer";
const UNSURE_NOTE = "not proven: this settlement was refused, and this gate cannot tell whether the payment was taken before it started. Look for the transfer";
/** The short id of a payment's row, from its key in the record of outcomes.
 *  A header that names no payment may be good many times: a row each. */
const rowId = (key, named = true) => (named ? String(key) : hashText(`${key} ${randomBytes(8).toString("hex")}`)).slice(-40).slice(0, 12);
/** A base64 JSON header as an object, or null. */
const decodeJsonHeader = (value) => { try { const o = JSON.parse(Buffer.from(String(value || ""), "base64").toString("utf8")); return o && typeof o === "object" ? o : null; } catch { return null; } };

/** The transaction a Payment-Receipt header names, or "". */
const tempoReference = (value) => { try { return String(JSON.parse(Buffer.from(String(value || ""), "base64url").toString("utf8"))?.reference || ""); } catch { return ""; } };
/** Who pays what, read from a payment header the settlement service checks. */
function paymentDetails(header) {
  const p = decodeJsonHeader(header);
  const auth = p?.payload?.authorization || p?.payload?.permit2Authorization || {};
  const accepted = p?.accepted || {};
  const units = accepted.amount ?? auth.value;
  return {
    ...(accepted.asset ? { amount: amountText(units, accepted.asset) } : {}),
    ...(accepted.network || p?.network ? { network: accepted.network || p.network } : {}),
    ...(auth.from ? { payer: auth.from } : {}),
  };
}

/** An x402 v2 PAYMENT-REQUIRED header (base64 JSON) with `resource.url` set
 *  to `url`. The header is returned unchanged when it cannot be read. */
export function withPublicResource(header, url) {
  try {
    const obj = JSON.parse(Buffer.from(String(header), "base64").toString("utf8"));
    if (!obj || typeof obj !== "object") return header;
    if (obj.resource && typeof obj.resource === "object") {
      if (obj.resource.url === url) return header;
      obj.resource = { ...obj.resource, url };
    } else if (typeof obj.resource === "string") {
      if (obj.resource === url) return header;
      obj.resource = url;
    } else return header;
    return Buffer.from(JSON.stringify(obj), "utf8").toString("base64");
  } catch { return header; }
}

/** A setting from the environment. One set to nothing reads as not set. */
const setting = (name) => (isBlank(process.env[name]) ? undefined : process.env[name]);
// Set when the CLI has already named the settings that are set to nothing.
let saidBlank = false;

export function createTollbooth(given = {}) {
  // An option set to nothing (mode: process.env.MY_MODE || "") reads as not
  // given, but for `observe`, where nothing means watch (readObserve).
  const { config, blank } = withoutBlanks(given);
  const {
    price = setting("TOLLBOOTH_PRICE") || "$0.001",
    payTo = setting("TOLLBOOTH_PAYTO") || null,
    network = setting("TOLLBOOTH_NETWORK") || "base",
    // Any stablecoin the operator's facilitator settles. USDC on the default
    // chains; set TOLLBOOTH_NETWORK=robinhood (or eip155:4663) with
    // TOLLBOOTH_ASSET=USDG to charge crawlers in USDG on Robinhood Chain.
    asset = setting("TOLLBOOTH_ASSET") || "USDC",
    pow: powOption = true,
    // Payment strictness. false (the default, unchanged): a charged client is
    // asked to pay and is also offered the proof-of-work, so it can pass by
    // solving it (a fraction of a second of CPU) in place of paying. true: a
    // charged client must pay; no proof-of-work is offered or accepted.
    // TOLLBOOTH_PAYMENT_REQUIRED=true.
    paymentRequired: paymentRequiredOption = setting("TOLLBOOTH_PAYMENT_REQUIRED"),
    powDifficulty,
    powSecret,
    // Shared single-use record for solved proof-of-work tokens. Unset means
    // per-process memory, which is only single-use within ONE process: a stable
    // TOLLBOOTH_SECRET (needed so tokens verify across workers at all) then makes
    // one solve redeemable once per worker inside the token TTL. Pass a store
    // from replay.js for any deploy with more than one process.
    replayStore: replayStoreOption,
    // The list of user-agents the gate charges. Unset: the preset's agents.
    botUserAgents,
    // Which groups of AI agents that list holds (bots.js): "training" (training
    // crawlers and bulk collection tools), "training+search" (those and AI
    // search indexers; the default, as `init` writes it) or "all" (those and
    // user-triggered fetchers). A botUserAgents list given in code is
    // used as it is, in place of a preset from the environment.
    preset = config.botUserAgents ? undefined : setting("TOLLBOOTH_PRESET"),
    // Who pays, changed without code: user-agent tokens (an array, or a comma
    // list) charged on top of the list above, and tokens exempt from the
    // charge. A request whose User-Agent matches a free entry is not charged
    // in any mode, whatever else it matches: free wins over charge. A
    // User-Agent is the client's own word, so a free entry exempts anyone who
    // sends it.
    chargeAgents = setting("TOLLBOOTH_CHARGE_AGENTS"),
    // The owner's yes to charging search engines, link previews and monitors.
    chargeKnownFree = readBool(setting("TOLLBOOTH_CHARGE_KNOWN_FREE"), "TOLLBOOTH_CHARGE_KNOWN_FREE"),
    freeAgents = setting("TOLLBOOTH_FREE_AGENTS"),
    // Who pays. Default "bots" = the original behavior (charge AI crawler UAs).
    //  "all":    charge every client except a `free()` match (UA detection is
    //             not a security boundary; this stops relying on it).
    //  "strict": charge every listed AI crawler and anything else that isn't a
    //             browser, a page's own files included in what a browser is
    //             (bots.js looksLikeBrowser). Search engines, link previews and
    //             monitors stay free unless the charge list names them.
    // An explicit charge()/free() still wins over the mode.
    mode = setting("TOLLBOOTH_MODE") || "bots",
    // Paths a health check reads (HAProxy httpchk and raw HTTP/1.0 probes send
    // no User-Agent): an empty-UA GET or HEAD of one passes free in "bots" and
    // "strict" modes. TOLLBOOTH_HEALTH_PATHS (comma list; "off" for none).
    healthPaths: healthPathsOption = setting("TOLLBOOTH_HEALTH_PATHS"),
    // Paths every client reads free with GET or HEAD, in every mode: the
    // files a crawler needs to behave (robots.txt, sitemaps, /.well-known/,
    // favicon.ico, ads.txt, security.txt, llms.txt; bots.js DEFAULT_FREE_PATHS).
    // An array or a comma list; [] or "off" for none. TOLLBOOTH_FREE_PATHS.
    freePaths = setting("TOLLBOOTH_FREE_PATHS"),
    charge,
    free,
    verifyX402,
    x402 = null,
    mpp = config.mpp ?? (setting("TOLLBOOTH_MPP") ? !/^\s*(false|0|no|off)\s*$/i.test(setting("TOLLBOOTH_MPP")) : !!x402),
    mppSecret,
    mppNetworks = setting("TOLLBOOTH_MPP_NETWORKS")
      ? (setting("TOLLBOOTH_MPP_NETWORKS").trim().toLowerCase() === "all" ? "all" : setting("TOLLBOOTH_MPP_NETWORKS").split(",").map((s) => Number(s.trim())).filter(Number.isInteger))
      : DEFAULT_MPP_CHAIN_IDS,
    // Native MPP on Tempo (0.9.0): { apiKey, recipient, currency|currencies,
    // splits: [{recipient, amount}], decimals, chainId, apiBaseUrl }. Settles
    // through Tempo's relay, independent of `x402` - a tollbooth can charge in
    // USDC.e and OUSD on Tempo (the default pair; `currency`/`currencies` take
    // a token address or the names usdc, pathusd, ousd) with no x402
    // facilitator at all. From env:
    // TOLLBOOTH_TEMPO_API_KEY + TOLLBOOTH_TEMPO_RECIPIENT (+ TOLLBOOTH_TEMPO_CURRENCY,
    // TOLLBOOTH_TEMPO_SPLITS="0xabc:0.0002,0xdef:0.0001").
    tempo = config.tempo !== undefined ? config.tempo : tempoFromEnv(process.env),
    resourceBaseUrl = setting("TOLLBOOTH_RESOURCE_BASE") || "",
    // Adaptive proof-of-work: raise difficulty as charged-request load climbs, so
    // high-volume abuse pays escalating CPU regardless of how it disguises itself.
    // Off by default, behavior is unchanged unless explicitly enabled.
    adaptive = config.adaptive ?? readBool(setting("TOLLBOOTH_ADAPTIVE"), "TOLLBOOTH_ADAPTIVE"),
    adaptivePerBit = Number(setting("TOLLBOOTH_ADAPTIVE_PER_BIT")) || 300, // +1 bit per N charged req/min
    maxDifficulty,
    // Observe-only mode: classify every request as charge-vs-free and count it,
    // but always let it through (never return 402). Use it to measure a site's
    // bot traffic for a week before flipping the meter on. Off by default.
    // Read as the CLI reads it ("true", "off"); a value that is no yes or no
    // watches, and says so.
    observe: observeOption,
    // Pluggable durable-stats sink. Default = in-memory (current behavior).
    // See sinks.js for kvStatsSink (Cloudflare KV) and httpStatsSink.
    statsSink,
    // A file the counts are kept in, so they survive a restart with no sink
    // of your own: read at start, written at most every few seconds and on
    // exit, each write a new file renamed over the old one. One process per
    // file. TOLLBOOTH_STATS_FILE.
    statsFile = setting("TOLLBOOTH_STATS_FILE") || "",
    // How many unmatched non-browser user-agents the stats show (default 20,
    // at most 100; 0 keeps none).
    agentTopN: agentTopNOption = setting("TOLLBOOTH_AGENT_TOP_N"),
    // How many payments the record keeps (payments.js). 0 keeps none.
    paymentLog = setting("TOLLBOOTH_PAYMENT_LOG"),
    // Told when payments keep failing (alerts.js): a function, and an address
    // the same words are sent to. Both off unless set; the log line and the
    // dashboard's banner are always on. TOLLBOOTH_ALERT_WEBHOOK.
    onPaymentAlert,
    alertWebhook = setting("TOLLBOOTH_ALERT_WEBHOOK"),
    // What the 402 says. Unset: a sentence naming what this gate takes
    // (describe402): a payment, a proof-of-work, or both.
    message: messageOption,
    // Time limits on the payment service. Past the first the client is told
    // 503, not charged; past the second, that the outcome is not known yet.
    verifyTimeoutMs = setting("TOLLBOOTH_VERIFY_TIMEOUT_MS") || VERIFY_TIMEOUT_DEFAULT_MS,
    settleTimeoutMs = setting("TOLLBOOTH_SETTLE_TIMEOUT_MS") || SETTLE_TIMEOUT_DEFAULT_MS,
    // true (or TOLLBOOTH_ALLOW_UNKNOWN=true): an option or a TOLLBOOTH_*
    // variable this version does not read is a warning, not an error.
    allowUnknown = allowUnknownEnv(process.env),
  } = config;

  // A misspelt name must not pass silently: with "observ: true" (or
  // TOLLBOOTH_OBSERV=true) the gate would charge while its owner asked it to
  // watch. An unknown option is an error. So is a TOLLBOOTH_* variable one or
  // two letters from a real setting; any other unknown TOLLBOOTH_* name may
  // be a variable of the application's own, and is named once in a warning.
  const unknownOpts = unknownOptions(config, NODE_OPTIONS);
  const strays = unknownEnv(process.env);
  const slips = strays.filter((n) => isNearMiss(n, KNOWN_ENV));
  if (unknownOpts.length || slips.length) {
    const parts = [];
    if (unknownOpts.length) parts.push(`unknown option${unknownOpts.length > 1 ? "s" : ""} ${describeUnknown(unknownOpts, NODE_OPTIONS)}`);
    if (slips.length) parts.push(`unknown environment variable${slips.length > 1 ? "s" : ""} ${describeUnknown(slips, KNOWN_ENV)}`);
    const text = `createTollbooth: ${parts.join("; ")}`;
    if (!allowUnknown) throw new TypeError(`${text}. Fix the name, or pass allowUnknown: true (TOLLBOOTH_ALLOW_UNKNOWN=true) to start anyway.`);
    console.warn(`[agent402-tollbooth] ${text} (ignored)`);
  }
  const others = strays.filter((n) => !slips.includes(n));
  if (others.length && !allowUnknown && !warnedUnknownEnv) {
    warnedUnknownEnv = true;
    console.warn(`[agent402-tollbooth] no setting is named ${others.join(", ")}: the gate does not read ${others.length > 1 ? "them" : "it"}. If this is a variable of your own, set TOLLBOOTH_ALLOW_UNKNOWN=true and this line is not printed.`);
  }
  const watching = readObserve(observeOption, process.env);
  const observe = watching.observe;
  const paymentRequired = readBool(paymentRequiredOption, "paymentRequired (TOLLBOOTH_PAYMENT_REQUIRED)");
  const healthPaths = readHealthPaths(healthPathsOption, DEFAULT_HEALTH_PATHS);
  const pow = Boolean(powOption) && !paymentRequired;

  // A value the gate cannot use is an error naming it, never a silent default
  // (settings.js): a mode it does not know, a price that is no price.
  readMode(mode, "mode (TOLLBOOTH_MODE)");
  readPrice(price, "price (TOLLBOOTH_PRICE)");
  for (const [name, fn] of [["free", free], ["charge", charge]]) if (fn !== undefined && fn !== null && typeof fn !== "function") throw new TypeError(`${name} is a function: it is called with each request and answers true or false. To name agents or paths use ${name === "free" ? "freeAgents or freePaths" : "chargeAgents"}.`);
  for (const [value, name, read] of [
    [agentTopNOption, "agentTopN (TOLLBOOTH_AGENT_TOP_N)", readAgentTopN],
    [config.adaptivePerBit ?? setting("TOLLBOOTH_ADAPTIVE_PER_BIT"), "adaptivePerBit (TOLLBOOTH_ADAPTIVE_PER_BIT)", readPerBit],
    [replayStoreOption == null ? setting("TOLLBOOTH_REPLAY_STORE") : null, "TOLLBOOTH_REPLAY_STORE", readReplayStore],
    [config.mppNetworks === undefined ? setting("TOLLBOOTH_MPP_NETWORKS") : null, "TOLLBOOTH_MPP_NETWORKS", readChainIds],
    [setting("TOLLBOOTH_ALLOW_UNKNOWN"), "TOLLBOOTH_ALLOW_UNKNOWN", readBool],
  ]) if (value !== undefined && value !== null && value !== "") read(value, name);
  if (payTo) readPayTo(payTo, "payTo (TOLLBOOTH_PAYTO)", network);
  if (resourceBaseUrl) readHttpUrl(resourceBaseUrl, "resourceBaseUrl (TOLLBOOTH_RESOURCE_BASE)");
  if (powDifficulty !== undefined) readPowBits(powDifficulty, "powDifficulty");
  else if (setting("TOLLBOOTH_POW_BITS")) readPowBits(setting("TOLLBOOTH_POW_BITS"), "TOLLBOOTH_POW_BITS");
  const verifyLimit = readTimeLimit(verifyTimeoutMs, "verifyTimeoutMs (TOLLBOOTH_VERIFY_TIMEOUT_MS)");
  const settleLimit = readTimeLimit(settleTimeoutMs, "settleTimeoutMs (TOLLBOOTH_SETTLE_TIMEOUT_MS)");
  // Payments whose settlement did not answer in time (payment-outcomes.js).
  const outcomes = createOutcomes();
  const startedAt = Date.now();
  let skipUnpaidUntil = 0;

  // A quote nothing can settle: payTo with no x402 middleware and no
  // verifier advertises USDC that no request can pay. Said once at start (the
  // CLI says it in its own words, so it is not repeated there).
  if (payTo && !x402 && typeof verifyX402 !== "function" && !cliWarnedUnsettled) {
    console.warn("[agent402-tollbooth] WARNING: payTo is set but there is no x402 middleware (createTollbooth({ x402: paymentMiddleware(...) }) with a facilitator) and no verifyX402, so nothing can verify or settle a USDC payment: the 402 advertises a quote that every paid request is refused on. Pass a settling x402 middleware, or drop payTo.");
  }
  // Throws on a token too short to mean anything (bots.js parseAgentList).
  if (config.botUserAgents && config.preset) throw new TypeError("createTollbooth: pass botUserAgents (a list of your own) or preset (one of the built-in groups), not both");
  const agentLists = resolveAgentLists({ botUserAgents, preset, chargeAgents, chargeKnownFree, freeAgents });
  const isBot = makeBotMatcher(agentLists.charged);
  const isFreeAgent = agentLists.free.length ? makeBotMatcher(agentLists.free) : () => false;
  const freePathList = parseFreePaths(freePaths);
  const isListedPath = makeFreePathMatcher(freePathList);
  // Sitemaps the site's own robots.txt names (gate.freeSitemaps).
  let isNamedSitemap = () => false, namedSitemaps = [];
  const isFreePath = (path) => isListedPath(path) || isNamedSitemap(path);
  // `replayStore: "memory"` (or TOLLBOOTH_REPLAY_STORE=memory) is the operator
  // saying this gate runs in one process: the in-memory record, no warning.
  const memoryAcknowledged = replayStoreOption === MEMORY_REPLAY
    || (replayStoreOption == null && String(setting("TOLLBOOTH_REPLAY_STORE") || "").trim().toLowerCase() === MEMORY_REPLAY);
  if (typeof replayStoreOption === "string" && replayStoreOption !== MEMORY_REPLAY) {
    throw new TypeError(`createTollbooth: replayStore must be a store with claim(token, expiresAtMs) or the string "${MEMORY_REPLAY}"`);
  }
  const replayStore = replayStoreOption === MEMORY_REPLAY ? undefined : replayStoreOption;
  // A stable secret is what lets a token minted by one process verify on
  // another, and it is the one thing a several-process deploy must set. With
  // it and the default in-memory record, one solved token is accepted once
  // per process until it expires (pow.js, replay.js). Nothing here can count
  // the processes behind a load balancer, so the stable secret is the signal:
  // said once per process, with the exact option for each case.
  const stableSecret = Boolean(powSecret || setting("TOLLBOOTH_SECRET"));
  if (pow && stableSecret && !replayStore && !memoryAcknowledged && !warnedProcessReplay) {
    warnedProcessReplay = true;
    console.warn(`[agent402-tollbooth] WARNING: a stable secret is set (TOLLBOOTH_SECRET or powSecret) and solved proof-of-work tokens are recorded in this process's memory only. If more than one process or instance shares the secret, one solved token is accepted once per process until it expires (5 minutes). Several processes: pass a shared store, createTollbooth({ replayStore: sqliteReplayStore(db) }) or redisReplayStore(client) from "agent402-tollbooth/replay" (TOLLBOOTH_REPLAY_SQLITE=<path> for the bundled proxy). One process: say so with createTollbooth({ replayStore: "${MEMORY_REPLAY}" }) or TOLLBOOTH_REPLAY_STORE=${MEMORY_REPLAY}, and this line is not printed.`);
  }
  const powEngine = pow ? createPow({ difficulty: powDifficulty, secret: powSecret, replayStore }) : null;
  if (x402 && typeof x402 !== "function") throw new TypeError("createTollbooth: `x402` must be an Express middleware function");
  // MPP rides the x402 middleware (settlement authority) - without one there
  // is nothing to settle an MPP credential with, so it stays off.
  const mppOn = !!(mpp && x402);
  // Challenge ids are HMAC-bound; a stable secret is needed across workers.
  // Same caveat as PoW: per-process random works for one process only.
  const mppKey = mppOn
    ? String(mppSecret || powSecret || setting("TOLLBOOTH_MPP_SECRET") || setting("TOLLBOOTH_SECRET") || randomBytes(32).toString("hex"))
    : null;
  if (mppOn && !(mppSecret || powSecret || setting("TOLLBOOTH_MPP_SECRET") || setting("TOLLBOOTH_SECRET"))) {
    console.warn("[agent402-tollbooth] MPP enabled with a per-process random secret - set TOLLBOOTH_SECRET (or mppSecret) for multi-worker deploys.");
  }
  const tempoCfg = tempo ? tempoConfig(tempo) : null; // throws on a bad config - never boot a gate that mints unpayable challenges
  const tempoKey = tempoCfg
    ? (mppKey || String(mppSecret || powSecret || setting("TOLLBOOTH_MPP_SECRET") || setting("TOLLBOOTH_SECRET") || randomBytes(32).toString("hex")))
    : null;
  if (tempoCfg && !mppKey && !(mppSecret || powSecret || setting("TOLLBOOTH_MPP_SECRET") || setting("TOLLBOOTH_SECRET"))) {
    console.warn("[agent402-tollbooth] Tempo enabled with a per-process random secret - set TOLLBOOTH_SECRET (or mppSecret) for multi-worker deploys.");
  }
  const tempoRelayClient = tempoCfg ? tempoRelay(tempoCfg) : null;
  // What this gate can take from a charged client. A payTo with nothing to
  // verify or settle it is a quote nobody can pay, so it is not a rail.
  const canSettle = Boolean(x402 || (payTo && typeof verifyX402 === "function") || tempoCfg);
  const message = messageOption ?? describe402({ pow, paid: canSettle, asset: x402 || (payTo && typeof verifyX402 === "function") ? asset : "USDC" });
  if (!pow && !canSettle) {
    console.warn(`[agent402-tollbooth] WARNING: ${paymentRequired ? "payment is required (paymentRequired / TOLLBOOTH_PAYMENT_REQUIRED)" : "proof-of-work is off (pow: false)"} and nothing here can take a payment (no x402 middleware, no verifyX402, no Tempo rail), so every charged client gets a 402 it has no way to answer. People and free agents are served as before.`);
  }
  // Things an operator should know, shown with the stats.
  const notices = [];
  const note = (text) => { notices.push(text); console.warn(`[agent402-tollbooth] ${text}`); };
  if (watching.note) note(watching.note);
  if (blank.length) note(`${blank.join(", ")}: set to nothing in code, so read as not set.`);
  const blankEnv = saidBlank ? "" : blankNote(process.env, "lib");
  if (blankEnv) { saidBlank = true; console.warn(`[agent402-tollbooth] ${blankEnv}`); }
  if (payTo && priceNote(price)) note(priceNote(price));
  if (chargesKnownFreeNotice(botUserAgents)) note(chargesKnownFreeNotice(botUserAgents));
  const presetSaid = defaultPresetNotice({ botUserAgents, preset, mode, charge, lists: agentLists });
  if (presetSaid) {
    if (saidDefaultPreset) notices.push(presetSaid); else note(presetSaid);
    saidDefaultPreset = true;
  }
  if (tempoCfg && !memoryAcknowledged && !(replayStore && typeof replayStore.claim === "function")) {
    console.warn("[agent402-tollbooth] WARNING: Tempo rail enabled with NO shared replayStore - each Tempo credential is single-use PER PROCESS only. With more than one process or instance, one credential is accepted once per process until its challenge expires. Pass replayStore (sqliteReplayStore / redisReplayStore, or TOLLBOOTH_REPLAY_SQLITE for the CLI) for any multi-process deploy.");
  }
  // Single-use record for tempo credentials (challenge id), sharing the
  // operator's replayStore when given (same atomic `claim` contract as PoW).
  const tempoSeen = new Map(); // id -> expiresAt (in-process fallback)
  const tempoClaim = async (id, expiresAtMs) => {
    if (replayStore && typeof replayStore.claim === "function") return replayStore.claim(`tempo:${id}`, expiresAtMs);
    const now = Date.now();
    for (const [k, exp] of tempoSeen) if (exp <= now) tempoSeen.delete(k);
    if (tempoSeen.has(id)) return false;
    tempoSeen.set(id, expiresAtMs);
    return true;
  };

  // Passive analytics, never affects request handling, just counts what happens.
  // `mem` is an always-on in-process mirror so `.stats()` stays synchronous for
  // single-process Node deployments. A durable `statsSink` (KV/HTTP) is written
  // through alongside and is the source of truth for `.snapshot()`.
  // With statsFile the counts held in that file are read first, so they go
  // on from where the last process stopped (file-stats.js).
  const statsStore = statsFile ? createStatsFile(readFilePath(statsFile, "statsFile (TOLLBOOTH_STATS_FILE)")) : null;
  const saved = statsStore ? statsStore.load() : null;
  const mem = memorySink(saved?.counters);
  const sink = statsSink || mem;
  const writeThrough = statsSink && statsSink !== mem;
  // Never let a buggy custom sink throw inside the request path, stats are
  // non-critical and must not be able to break a payment decision.
  const incr = (k, n = 1) => {
    try { mem.incr(k, n); } catch { /* ignore */ }
    if (writeThrough) { try { sink.incr(k, n); } catch { /* ignore */ } }
    if (statsStore) statsStore.touch();
  };

  // Per-agent counts (agents.js): which listed agents make up the traffic, and
  // which non-browser user-agents no list entry matches. Aggregate only, in
  // bounded maps; `agentTopN` (TOLLBOOTH_AGENT_TOP_N, default 20, at most 100)
  // is how many unmatched user-agents a snapshot shows, and 0 turns that list
  // off (no unmatched user-agent text is kept at all).
  const topN = agentTopN(agentTopNOption);
  const tally = createAgentTally();
  if (saved?.agents) { try { loadAgents(tally, saved.agents); } catch { /* a file that cannot be read starts the counts again */ } }
  // The record of payments (payments.js): this process's own, kept in the
  // stats file when there is one.
  const payments = createPaymentLog({ max: paymentLog === undefined || paymentLog === null || paymentLog === "" ? PAYMENT_LOG_DEFAULT : readPaymentLog(paymentLog, "paymentLog (TOLLBOOTH_PAYMENT_LOG)"), saved: saved?.payments });
  outcomes.loadUsed(saved?.used);
  // Whether this gate would know it if this payment had been taken before: it
  // has kept every payment since before this one could have been, and no other
  // process takes payments beside it. A header that names no payment took none.
  const knowsAll = (who) => !who || Boolean(!statsStore?.shared && !["x402", "tempo"].some((r) => [who.id, ...(who.also || [])].some((id) => outcomes.get(`${r} ${id}`)?.unproven)) && who.from > 0 && who.from + 1000 > (statsStore ? statsStore.since : startedAt) && !(replayStore && typeof replayStore.claim === "function"));
  /** Write what is known of the payments down now (file-stats.js commit). */
  const writeDown = () => (statsStore ? statsStore.commit() : null);
  const findCharged = makeBotFinder(agentLists.charged);
  const findKnown = makeBotFinder([...agentLists.free, ...AI_BOTS]);
  const findKnownFree = makeKnownFreeFinder();
  const noteAgent = (kind, name) => {
    tally.add(kind, name);
    if (writeThrough && sink.agentFields) { try { sink.incr(agentField(kind, name)); } catch { /* ignore */ } }
  };
  /** Count the request under its agent's name. Answers the name when it is one
   *  the settings charge: what becomes of the request is counted under it too. */
  const countAgent = (userAgent, charges) => {
    try {
      const ua = String(userAgent || "");
      // No User-Agent at all: charged, unless it reads a free path.
      if (!ua.trim() && charges) { noteAgent("charged", NO_USER_AGENT); return NO_USER_AGENT; }
      const listed = findCharged(ua);
      if (listed && !isFreeAgent(ua)) { noteAgent("charged", listed); return listed; }
      const known = findKnown(ua);
      if (known) return noteAgent("notCharged", known);
      // Search engines, link previews and monitors: named in groups of their
      // own, never in the unmatched list.
      const free = findKnownFree(ua);
      if (free) return noteAgent(free.group, free.name);
      if (topN > 0 && isNonBrowserAgent(ua)) noteAgent("unmatched", ua);
    } catch { /* counts never break a request */ }
  };

  // One payment, from the moment it is taken up to its verdict. Only a
  // settlement that is known to have landed counts as paid; one with no
  // verdict is counted by itself until there is one. Each verdict counts once.
  const PAID_COUNTER = { x402: "x402Paid", mpp: "mppPaid", "mpp-tempo": "tempoPaid" };
  const paymentOf = (req, rail, details = {}, id = "") => {
    const base = { rail, network, amount: String(price), path: String(req.originalUrl || req.url || "/").split(/[?#]/)[0], ...details, ...(id ? { id } : {}) };
    const ua = String(req.headers["user-agent"] || "");
    base.agent = findCharged(ua) || findKnown(ua) || findKnownFree(ua)?.name || agentLabel(ua);
    return payOf(base);
  };
  // A payment has one row, however often it is sent: a later try writes to it.
  const payOf = (base) => {
    let row = payments.find(base.id);
    // Only an unknown one, or a settled one, was counted for good.
    const stateOf = (r) => (r?.unproven ? "unproven" : r && (r.outcome === "unknown" || r.outcome === "settled") ? r.outcome : "");
    let state = stateOf(row);
    // Two copies of one payment, signed twice, may be answered at once and
    // write to one row: what the row says by now is what counts.
    const readRow = () => { const r = payments.find(base.id); if (r) { row = r; state = stateOf(r); } };
    const put = (outcome, more = {}) => {
      if (state === "unknown" && outcome !== "unknown") incr("outcomeResolved");
      state = outcome;
      const given = Object.fromEntries(Object.entries(more).filter(([, v]) => v !== undefined && v !== null && v !== ""));
      if (row && payments.holds(row)) payments.update(row, { note: "", unproven: "", marked: "", ...given, outcome }); else row = payments.add({ ...base, ...given, outcome });
      if (statsStore) statsStore.touch();
    };
    const guarded = (fn) => (...a) => { try { readRow(); fn(...a); } catch { /* the record never breaks an answer */ } };
    const settled = (r, more) => {
      if (state === "settled") return;
      put("settled", { transaction: r?.transaction || r?.txHash, payer: r?.payer, network: r?.network, ...more });
      incr(PAID_COUNTER[base.rail] || "x402Paid");
      noteAgent("paid", base.agent);
    };
    return {
      base,
      get isSettled() { return state === "settled"; },
      get isUnknown() { return state === "unknown" || state === "unproven"; },
      settled: guarded((r) => { settled(r); alerts.good(); }),
      unknown: guarded((note) => { if (state !== "unknown" && state !== "settled") { incr("outcomeUnknown"); put("unknown", { note }); } alerts.fail("unknown", note); }),
      /** The payment service says it was used before, and this gate never sent it. Shown, and not counted. */
      unproven: guarded((note = UNPROVEN_NOTE) => { if (state !== "unknown" && state !== "settled" && state !== "unproven") { put("unknown", { unproven: "yes", note }); state = "unproven"; } }),
      // Once it is unknown whether the money moved, neither a refusal nor a
      // failed page is proof that it did not: the row stays as it is.
      /** The verdict of the settlement that made it unknown, come late: that is proof. */
      withdrawn: guarded((note) => { if (state !== "settled") put("refused", { note }); }),
      refused: guarded((note) => { if (state !== "unproven" && state !== "unknown" && state !== "settled") put("refused", { note }); alerts.fail("refused", note); }),
      notTaken: guarded((status) => { if (state !== "unproven" && state !== "unknown" && state !== "settled") put("not taken", { note: status === 499 ? "the client left before the page was ready" : `the page answered ${status}` }); if (status >= 500) alerts.fail("page", `the page answered ${status}`); }),
      /** The owner looked it up. */
      marked: (taken) => {
        const marked = state === "unproven" ? "unproven" : "unknown";
        if (taken) settled(null, { note: "marked settled by the owner", marked }); else put("not taken", { note: "marked not taken by the owner", marked });
      },
      /** The owner takes the mark back: as it was before it. */
      unmarked: () => {
        const was = row.marked;
        if (row.outcome === "settled") { incr(PAID_COUNTER[base.rail] || "x402Paid", -1); tally.less("paid", base.agent); }
        if (was === "unknown") incr("outcomeResolved", -1);
        state = was;
        payments.update(row, { outcome: "unknown", marked: "", unproven: was === "unproven" ? "yes" : "", note: was === "unproven" ? UNPROVEN_NOTE : "the owner's mark was taken back" });
      },
    };
  };

  if (alertWebhook) readHttpUrl(alertWebhook, "alertWebhook (TOLLBOOTH_ALERT_WEBHOOK)", "https://hooks.example/...");
  if (onPaymentAlert !== undefined && onPaymentAlert !== null && typeof onPaymentAlert !== "function") throw new TypeError("onPaymentAlert is a function: it is called with { text, failures, since, last, reason }");
  const alerts = createPaymentAlert({ onAlert: onPaymentAlert || null, webhook: alertWebhook ? String(alertWebhook).trim() : "" });

  // Payments the last process did not finish. One that was on its way to be
  // settled may have been taken: its row says so, and the same payment sent
  // again is served if it was.
  const takeUp = (open) => {
    for (const { key, entry, row } of outcomes.loadUnfinished(open)) {
      entry.payment = payOf({ ...row, rail: PAID_COUNTER[row.rail] ? row.rail : "x402", id: typeof row.id === "string" && row.id ? row.id : rowId(key) });
      if (entry.state === "settled") entry.payment.settled(null);
      else if (entry.unproven) entry.payment.unproven();
      else if (!entry.payment.isUnknown) entry.payment.unknown("the gate stopped before the payment service answered");
    }
  };
  takeUp(saved?.open);
  if (statsStore) {
    statsStore.bind(() => ({ counters: mem.snapshot(), agents: tally.dump(), payments: payments.dump(), used: outcomes.used(2000), open: outcomes.unfinished(1000) }), (theirs) => {
      // The gate that held the file has stopped: its counts and this one's are
      // added up, and a payment that is in both records is one payment.
      for (const [k, v] of Object.entries(memorySink(theirs.counters).snapshot())) if (typeof v === "number" && v > 0) mem.incr(k, v);
      loadAgents(tally, theirs.agents);
      payments.merge(theirs.payments, (their, ours) => {
        const open = (r) => r.outcome === "unknown" && !r.unproven;
        if (open(their)) mem.incr("outcomeResolved");
        if (their.outcome !== "settled") { if (ours.unproven && open(their)) { mem.incr("outcomeResolved", -1); payments.update(ours, { unproven: "", ...their }); } return; }
        if (ours.outcome === "settled") { mem.incr(PAID_COUNTER[their.rail] || "x402Paid", -1); return; }
        if (open(ours)) mem.incr("outcomeResolved");
        payments.update(ours, { note: "", unproven: "", marked: "", ...their });
      });
      outcomes.loadUsed(theirs.used);
      takeUp(theirs.open);
    });
    // Written once now, so a file that cannot be is known at the start.
    statsStore.touch();
    statsStore.save();
  }

  const strictCharges = makeStrictRule({ charged: agentLists.charged, usesPreset: !Array.isArray(botUserAgents) });
  const healthSet = new Set(healthPaths);
  const targetOf = (req) => req.originalUrl || req.url || "/";
  const readsWhatItNames = (req) => !asksForAnother(targetOf(req), (name) => req.headers[name]);
  const isHealthCheck = (req) => {
    if (!healthSet.size || String(req.headers["user-agent"] || "").trim()) return false;
    const m = String(req.method || "GET").toUpperCase();
    if (m !== "GET" && m !== "HEAD") return false;
    // The raw path the router matches (originalUrl survives a mounted app's
    // rewrite of req.url), compared exactly: see isHealthPath.
    return readsWhatItNames(req) && isHealthPath(targetOf(req), healthSet);
  };
  const isFreeRead = (req) => {
    const m = String(req.method || "GET").toUpperCase();
    return (m === "GET" || m === "HEAD") && isFreePath(targetOf(req)) && readsWhatItNames(req);
  };
  const shouldCharge = (req) => {
    try {
      if (typeof free === "function" && free(req)) return false;
      // An exempt agent (freeAgents) is not charged in any mode.
      if (isFreeAgent(String(req.headers["user-agent"] || ""))) return false;
      // robots.txt and the other free paths are read free in every mode.
      if (isFreeRead(req)) return false;
      if (typeof charge === "function") return Boolean(charge(req));
    } catch { return true; /* fail closed: charge on predicate error */ }
    if (mode === "all") return true;
    // A health check with no User-Agent passes free (healthPaths).
    if (isHealthCheck(req)) return false;
    // strict: a listed AI crawler pays even when it sends a browser-like UA and
    // an HTML Accept; anything else that is not a browser, a search engine, a
    // link preview or a monitor pays too (bots.js makeStrictRule).
    if (mode === "strict") return strictCharges((name) => req.headers[name]);
    // "bots" (default): a listed AI crawler pays, and so does a request with
    // no User-Agent at all (no browser sends none: the strict-mode rule).
    const ua = String(req.headers["user-agent"] || "");
    return !ua.trim() || isBot(ua);
  };

  // Sliding-window of recent charged requests → adaptive PoW difficulty.
  const baseDifficulty = powEngine?.difficulty ?? (Number(setting("TOLLBOOTH_POW_BITS")) || 18);
  const ceilDifficulty = Math.min(Number(maxDifficulty) || baseDifficulty + 6, 32);
  const ADAPT_WINDOW_MS = 60_000;
  let chargedWindow = [];
  const difficultyNow = () => {
    if (!adaptive) return baseDifficulty;
    const cut = Date.now() - ADAPT_WINDOW_MS;
    if (chargedWindow.length > 100_000) chargedWindow = chargedWindow.filter((t) => t > cut); // hard bound
    else while (chargedWindow.length && chargedWindow[0] < cut) chargedWindow.shift();
    return Math.min(baseDifficulty + Math.floor(chargedWindow.length / Math.max(1, adaptivePerBit)), ceilDifficulty);
  };
  // The scheme of the public address, for a request that does not carry one
  // (a plain node:http request has no req.protocol): the configured
  // resourceBaseUrl's, else https, the gate's long-standing default.
  const publicProtocol = (() => { try { return new URL(resourceBaseUrl).protocol === "http:" ? "http" : "https"; } catch { return "https"; } })();
  const resourceOf = (req) => {
    // Canonicalize to path+search (matches the edge impl) so the PoW binding is
    // stable and not confusable via a raw/abnormal request target.
    const raw = req.originalUrl || req.url || "/";
    let pathAndSearch = raw;
    try { const u = new URL(raw, "http://internal.invalid"); pathAndSearch = u.pathname + u.search; } catch { /* keep raw */ }
    // F18: bind the canonical ORIGIN, not just path+query, so a proof minted for
    // /x on site A cannot be replayed on site B. Prefer a configured
    // resourceBaseUrl; otherwise derive the origin from the request host (same
    // site => same origin; a different host => a different resource). Reusing one
    // TOLLBOOTH_SECRET across sites should ALSO use a unique secret per site.
    const origin = resourceBaseUrl
      ? resourceBaseUrl.replace(/\/$/, "")
      : `${req.protocol || publicProtocol}://${String(req.headers?.host || (req.get && req.get("host")) || "").toLowerCase()}`;
    return origin + pathAndSearch;
  };

  // The terms in an x402 v2 PAYMENT-REQUIRED header, as the 402's body says
  // them. The x402 middleware has a price of its own, and it is the one that
  // is taken, so the body is made from the header. Null when there is none.
  let termsDiffer = false;
  const priceGiven = config.price !== undefined || Boolean(setting("TOLLBOOTH_PRICE"));
  const quotedTerms = (header, resource) => {
    const asked = decodeJsonHeader(header)?.accepts;
    if (!Array.isArray(asked) || !asked.length) return null;
    const out = asked.filter((a) => a && typeof a === "object").slice(0, 20).map((a) => {
      const known = dollarsOf(a.amount ?? a.maxAmountRequired, a.asset);
      const chain = String(a.network || ""), here = CLI_NETWORKS[String(network).toLowerCase()] === chain ? network : Object.keys(CLI_NETWORKS).find((n) => CLI_NETWORKS[n] === chain) || chain;
      const same = known && Number(known.price.slice(1)) === Number(String(price).replace("$", ""));
      if (known && !same && !termsDiffer) {
        termsDiffer = true;
        if (priceGiven) note(`Clients are asked ${known.price}, the price in the x402 middleware, not the ${String(price)} set as price${config.price === undefined ? " (TOLLBOOTH_PRICE)" : ""} for this gate. Set the two to the same amount, or leave the gate's out.`);
      }
      return { scheme: a.scheme || "exact", network: here, maxAmountRequired: same ? String(price) : known?.price || String(a.amount ?? a.maxAmountRequired ?? ""), asset: known?.asset || a.asset, payTo: a.payTo, resource };
    });
    return out.length ? out : null;
  };

  function tollbooth(req, res, next) {
    stripInboundTrustHeaders(req);
    incr("requests");
    const charges = shouldCharge(req);
    const agentName = countAgent(req.headers["user-agent"], charges);
    // What became of this request: counted once, in one of REQUEST_PARTS, and
    // under the agent's name.
    let counted = false;
    const part = (k) => {
      if (counted) return;
      counted = true;
      incr(k);
      if (agentName) { try { noteAgent(`split.${AGENT_PART[k]}`, agentName); } catch { /* counts never break a request */ } }
    };
    if (!charges) { part("freeAllowed"); return next(); }
    // Observe-only: classify as would-charge but let it through. Lets operators
    // measure bot traffic on a live site before turning on enforcement.
    if (observe) { part("wouldCharge"); res.setHeader("X-Tollbooth-Observed", "would-charge"); return next(); }
    res.once?.("close", () => part("clientLeft")); // nothing else was counted by then
    const resource = resourceOf(req);
    // F18: the PoW challenge additionally binds the HTTP METHOD, so a proof
    // solved for GET /x can't be replayed against POST /x. The x402 `resource`
    // stays a plain URL (below) for wire compatibility.
    const powResource = `${(req.method || "GET").toUpperCase()} ${resource}`;

    // `headers` = extra response headers to carry on the 402 (the x402
    // middleware's own PAYMENT-REQUIRED and, when MPP is on, the derived
    // WWW-Authenticate: Payment challenges).
    const send402 = (extra = {}, headers = {}, as = "asked") => {
      incr("charged");
      part(as);
      if (adaptive) chargedWindow.push(Date.now());
      const body = {
        error: "Payment Required",
        message,
        // What the payment header beside this body asks: one price, said twice.
        accepts: quotedTerms(headers["PAYMENT-REQUIRED"], resource) || (payTo && !termsDiffer
          ? [{ scheme: "exact", network, maxAmountRequired: String(price), asset, payTo, resource }]
          : []),
        ...extra,
      };
      if (powEngine) body.proofOfWork = powEngine.challenge(powResource, difficultyNow());
      // Native Tempo challenge(s) on every 402, next to whatever evm challenges
      // the x402 rail lifted - a stock mppx client pays whichever it speaks.
      if (tempoCfg) {
        const tempoWww = mintTempoChallenges({ price, realm: mppRealm(req), secretKey: tempoKey, tempo: tempoCfg });
        if (tempoWww) headers = { ...headers, "WWW-Authenticate": [headers["WWW-Authenticate"], tempoWww].filter(Boolean).join(", ") };
      }
      for (const [k, v] of Object.entries(headers)) { if (v != null && v !== "") res.setHeader(k, v); }
      // Never stored: a cached 402 would be handed to a person.
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 402, body);
    };
    // The payment service (the x402 facilitator, the Tempo relay) did not
    // answer. Nothing was settled, because settlement only follows a verified
    // payment and a served response. Two cases:
    //   no payment on the request: the client still gets the 402 challenge,
    //   proof-of-work included, so the free path never waits on that service;
    //   a payment on the request: 503 with Retry-After and "not charged", so
    //   the client retries the same payment in place of reading a refusal.
    const paymentUnavailable = (rail, credentialSent, who = null) => {
      incr("paymentUnavailable");
      res.setHeader("X-Tollbooth-Error", `${rail}-unavailable`);
      if (!credentialSent) return send402({ paymentUnavailable: true });
      part("paymentNoAnswer");
      alerts.fail("unavailable");
      res.setHeader("Retry-After", String(PAYMENT_RETRY_SECONDS));
      res.setHeader("Cache-Control", "no-store");
      const certain = knowsAll(who);
      const body = {
        error: "Payment service unavailable",
        message: `${rail === "tempo" ? "The Tempo relay did not answer, so the payment was not broadcast." : `The payment could not be checked because the service that settles it did not answer.${certain ? NOT_CHARGED : MAYBE_EARLIER}`} Send the same request again in ${PAYMENT_RETRY_SECONDS} seconds.${powEngine ? " The proof-of-work in this response is accepted in the meantime." : ""}`,
        charged: certain ? false : "unknown",
        retryAfterSeconds: PAYMENT_RETRY_SECONDS,
      };
      if (powEngine) body.proofOfWork = powEngine.challenge(powResource, difficultyNow());
      sendJson(res, 503, body);
    };
    // A settlement was started and no verdict came back in time. The transfer
    // may have landed, so this never says "not charged".
    const outcomeUnknown = (rail, payment, note, entry) => {
      payment?.unknown(note);
      part("paymentPending");
      writeDown(); // a gate killed after this answer still has it in its counts
      // The time to come back is a promise: a request at or after it asks
      // again at once (meetPayment), an earlier one is told what is left of it.
      const now = Date.now();
      if (entry && !(entry.retryAt > now)) entry.retryAt = now + PAYMENT_RETRY_SECONDS * 1000;
      const seconds = entry ? Math.max(1, Math.ceil((entry.retryAt - now) / 1000)) : PAYMENT_RETRY_SECONDS;
      res.setHeader("X-Tollbooth-Error", `${rail}-outcome-unknown`);
      res.setHeader("Retry-After", String(seconds));
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 503, {
        error: "Payment outcome unknown",
        message: `Your payment was sent for settlement and no answer came back in time, so it may have been charged. Do not sign a new payment yet: send this same request, with the same payment, again in ${seconds} seconds. The same payment can be taken only once, and if it went through you are served.`,
        charged: "unknown",
        retryAfterSeconds: seconds,
      });
    };
    // A copy of a payment whose first request is still being answered.
    const stillServing = (rail) => {
      part("paymentPending");
      res.setHeader("X-Tollbooth-Error", `${rail}-in-progress`);
      res.setHeader("Retry-After", String(PAYMENT_RETRY_SECONDS));
      res.setHeader("Cache-Control", "no-store");
      sendJson(res, 503, {
        error: "Payment in progress",
        message: `Another request with this same payment is being answered. One payment buys one page. If that answer does not reach you, send this same request, with the same payment, again in ${PAYMENT_RETRY_SECONDS} seconds.`,
        charged: "unknown",
        retryAfterSeconds: PAYMENT_RETRY_SECONDS,
      });
    };
    // Why a payment was turned away, said in the 402 beside the terms.
    const turnedDown = (reason, charged = false) => ({ payment: { accepted: false, charged, reason } });
    // The same for a refusal by the payment service, or by the site's own
    // check: "not charged" is said only of a payment this gate would know of.
    const refusal = (lead, who, code) => (readsAsAlreadyUsed(code) ? turnedDown(USED_ELSEWHERE_NOTE, "unknown")
      : knowsAll(who) ? turnedDown(`${lead}${NOT_CHARGED}`) : turnedDown(`${lead}${MAYBE_EARLIER}`, "unknown"));
    // The page a payment bought is on its way. Sent whole, the payment is used
    // (or forgotten, when `keep` is false: another record holds it single-use).
    // When the connection closes first the page is still owed, and the same
    // request with the same payment gets it, at most five times.
    const deliver = (entry, key, keep = true) => {
      if (!entry) return;
      entry.serve();
      const { turn } = entry;
      const over = (whole) => {
        if (entry.turn !== turn || entry.state !== "serving") return;
        if (res.statusCode < 400) entry.sent = (entry.sent || 0) + 1;
        if (!whole && entry.sent < 5) return entry.end("settled");
        if (!whole && res.statusCode >= 400) return entry.end("settled");
        if (!keep) return outcomes.forget(entry.key, entry);
        entry.end("used");
        return writeDown();
      };
      if (typeof res.once !== "function") return over(true);
      if (res.destroyed) return over(false);
      res.once("finish", () => over(res.statusCode < 400));
      res.once("close", () => over(Boolean(res.writableFinished) && res.statusCode < 400));
    };
    // Content already paid for, still owed: serve it with the receipt the
    // settlement gave. An answer that fails leaves it owed.
    // What an MPP client reads, made from what the settlement said.
    const mppReceipt = (receipt, paidBy) => { const made = paidBy === "mpp" && receipt?.["PAYMENT-RESPONSE"] ? receiptFromPaymentResponse(String(receipt["PAYMENT-RESPONSE"])) : null; return made ? { "Payment-Receipt": made } : {}; };
    const serveOwed = async (entry, key, paidBy) => {
      entry.serve(); // taken up at once: a copy that comes now waits
      if (!(await firstToSettle(entry, key))) { entry.end("used"); writeDown(); return send402(turnedDown(ALREADY_USED_NOTE, "earlier"), {}, "paymentReused"); }
      const receipt = entry.receipt || {};
      entry.payment ||= paymentOf(req, paidBy, {}, rowId(key));
      entry.payment.settled(decodeJsonHeader(receipt["PAYMENT-RESPONSE"]) || { transaction: tempoReference(receipt["Payment-Receipt"]) });
      part("paidServed");
      deliver(entry, key, Boolean(entry.proof));
      res.setHeader("X-Tollbooth-Paid", paidBy);
      for (const [k, v] of Object.entries({ ...mppReceipt(receipt, paidBy), ...receipt })) res.setHeader(k, v);
      return next();
    };
    // The payment service says it was used before, and this gate never sent it.
    // The client may well have been charged, so the owner gets to see it.
    const usedBefore = (entry, payment) => {
      if (!entry || entry.doubt) return;
      entry.unproven = true;
      entry.payment = payment;
      payment.unproven();
      entry.end("unknown");
      writeDown(); // its row and its count, for a gate killed after this answer
    };
    // Take a payment up before anything is asked about it, so a copy that
    // arrives in the same moment waits for this one.
    const asked = hashText(powResource); // the request, as the record keeps it: no address, no query
    const claimPayment = (key, who, names) => {
      if (!who) return null;
      const entry = outcomes.open(key, "checking", { names, also: names && names[0] !== key ? undefined : who.also?.map((id) => `x402 ${id}`), request: asked, proof: who.proof, keepUntil: rememberUntil(who.expires) });
      // Its row may say more than the memory still does.
      const row = payments.find(rowId(key));
      if (row?.unproven) entry.unproven = true; else if (row?.outcome === "unknown") entry.doubt = true;
      return entry;
    };
    // It bought nothing: it may be tried again. One that may have been taken
    // stays remembered as that.
    const letGo = (entry, key) => { if (!entry) return; const { flight } = entry; if (entry.doubt || entry.unproven) entry.end("unknown"); else outcomes.forget(entry.key, entry); if (flight) writeDown(); };
    // The payment is about to be sent for settlement: written down first, so
    // that a process that dies in the middle leaves a record of it. With a
    // shared store the other processes can tell too. Null when there is
    // nothing to wait for.
    const aboutToSettle = (entry, key) => {
      entry.flight = true;
      const waits = [writeDown()];
      if (entry.request && !entry.announced && typeof replayStore?.claim === "function") {
        entry.announced = true;
        waits.push(withTimeLimit(Promise.resolve().then(() => replayStore.claim(`sent:${hashText(`${key} ${entry.proof}`)}:${entry.request}`, entry.keepUntil)), 2000).then((r) => {
          if (r.value === false) entry.doubt = entry.lost = true; // another process sent it, and it came back
        }).catch(() => {}));
      }
      const all = waits.filter(Boolean);
      return all.length ? Promise.all(all) : null;
    };
    // `run(entry, again)` for a payment that is to be checked: at once when it
    // is new, else once what is known of it allows that. `turnAway(note)`
    // answers one that buys nothing here.
    // It is the same payment as any that shares a name with it.
    const keysOf = (key, who) => (who?.also ? [key, ...who.also.map((id) => `x402 ${id}`)] : [key]);
    // `loose`: the check behind this rail may give no answer about a signature
    // nobody has verified (outcomes.place).
    const find = (key, who, loose) => {
      const names = keysOf(key, who);
      if (!loose || !who) return { at: key, e: outcomes.get(outcomes.known(names)) };
      const at = outcomes.place(names, `x402 ${hashText(`${who.id} ${who.proof}`)}`, who.proof);
      return { at, names, e: outcomes.get(at === key ? outcomes.known(names) : at) };
    };
    const withPayment = (key, who, rail, paidBy, run, turnAway, loose = false) => { const f = find(key, who, loose); return f.e ? meetPayment(key, who, rail, paidBy, run, turnAway, loose) : run(claimPayment(f.at, who, f.names), false); };
    const meetPayment = async (key, who, rail, paidBy, run, turnAway, loose) => {
      const stop = Date.now() + settleLimit;
      for (;;) {
        const { e, at, names } = find(key, who, loose);
        if (!e) return run(claimPayment(at, who, names), false);
        const mine = !who || (e.request === asked && e.proof === who.proof);
        if (e.state === "used") return turnAway(ALREADY_USED_NOTE);
        if (e.state === "pending" && !mine) return turnAway(OTHER_REQUEST_NOTE);
        if (e.state === "pending" || e.state === "checking" || e.state === "serving") {
          const now = Date.now();
          // It came back when it was told to, and the first settlement still
          // has not ended: ask again now. The chain takes one signed payment
          // once, so whichever of the two lands, the money moves once.
          if (e.state === "pending" && e.retryAt <= now) { e.again(); return run(e, true); }
          const wait = Math.min(stop, e.state === "pending" && e.retryAt ? e.retryAt : stop) - now;
          if (now >= stop) return e.state === "pending" ? outcomeUnknown(rail, e.payment, undefined, e) : stillServing(rail);
          await withTimeLimit(e.done, Math.max(1, wait));
          continue;
        }
        if (!mine) {
          if (e.state === "unsent" && rail !== "tempo") { outcomes.forget(key, e); continue; }
          return turnAway(OTHER_REQUEST_NOTE);
        }
        if (e.state === "settled") return serveOwed(e, key, paidBy);
        e.again();
        return run(e, true);
      }
    };
    // With a shared store, the first process to have a payment settled is the
    // one that serves it: a payment service that answers a repeat with the
    // same transaction does not make another process serve a second page.
    // A store that gives no answer never holds a paid page back.
    const firstToSettle = async (entry, key) => {
      if (!outcomes.take(entry)) return false; // a copy with another signature was
      if (!entry?.proof || entry.shared || typeof replayStore?.claim !== "function") return true;
      for (const k of [entry.key || key, ...(entry.also || [])]) {
        const got = await withTimeLimit(Promise.resolve().then(() => replayStore.claim(`paid:${k.slice(-40)}`, entry.keepUntil)), 2000).catch(() => null);
        if (got?.value === false) return false;
      }
      entry.shared = true;
      return true;
    };

    // Native Tempo rail: validate with the relay BEFORE the handler, buffer
    // the handler's response, broadcast ONLY after a <400 response (the same
    // settle-after-handler discipline @x402/express enforces), then replay
    // the buffered response with a Payment-Receipt. A refused credential gets
    // the gate's 402 with fresh challenges plus an RFC 9457 `problem`.
    const tempoRail = async (cred) => {
      const reject = (kind, detail, charged, as = "paymentRefused") => { res.setHeader("X-Tollbooth-Error", `tempo-${kind}`); return send402({ problem: tempoProblem(kind, detail), ...turnedDown(detail, charged) }, {}, as); };
      const checkChain = tempoCfg.confirmSettlement || ((c) => confirmTempoSettlement(c, { rpcUrl: tempoCfg.confirmRpcUrl, fetchImpl: tempoCfg.fetch }));
      const confirmed = async () => (tempoCfg.confirm ? (await withTimeLimit(Promise.resolve().then(() => checkChain(cred)), settleLimit).catch(() => null))?.value : null);
      // The same credential again, after an attempt that got no answer
      // (payment-outcomes.js). It was already found to be ours and claimed.
      const signed = cred.payload.type === "proof" ? "" : cred.payload.signature || cred.payload.hash;
      const expires = Date.parse(cred.challenge.expires) || 0;
      const who = { id: signed ? signedBytesId(signed) : hashText(req.headers.authorization), proof: hashText(`${cred.challenge.id} ${signed ? String(signed).trim().toLowerCase() : req.headers.authorization}`), expires, from: expires ? expires - tempoCfg.timeoutSeconds * 1000 : 0 };
      const key = `tempo ${who.id}`;
      const again402 = (note) => { res.setHeader("X-Tollbooth-Error", "tempo-invalid-challenge"); return send402({ problem: tempoProblem("invalid-challenge", `Challenge is invalid: this credential was already used. ${note}`), ...turnedDown(note, "earlier") }, {}, "paymentReused"); };
      return withPayment(key, who, "tempo", "mpp-tempo", (entry, again) => payTempo(cred, key, entry, { who, again, reject, confirmed }), again402);
    };
    const payTempo = async (cred, key, entry, { who, again, reject: refuse, confirmed }) => {
      const prior = again ? entry : null;
      const payment = prior?.payment || paymentOf(req, "mpp-tempo", { network: "tempo", amount: `${String(price)}`, payer: String(cred.source || "").split(":").pop() }, rowId(key));
      entry.payment = payment;
      // It buys nothing. One that may have been taken is not refused: what
      // became of it is not known.
      const reject = (kind, detail, charged) => {
        const { doubt } = entry;
        // One the relay refused was good enough to be asked about, and may be
        // sent again: its challenge stays taken up by it.
        if (kind === "verification-failed" && !doubt && readsAsAlreadyUsed(detail)) {
          usedBefore(entry, payment);
          return refuse(kind, detail, "unknown", "paymentUsedBefore");
        }
        if (kind === "verification-failed" && !doubt) { entry.end("unsent"); writeDown(); } else letGo(entry, key);
        return doubt ? outcomeUnknown("tempo", payment, undefined, entry) : refuse(kind, detail, charged ?? (knowsAll(who) ? false : "unknown"));
      };
      if (entry.doubt) {
        const landed = await confirmed();
        if (landed?.txId) {
          entry.end("settled", { "Payment-Receipt": tempoReceiptHeader({ method: "tempo", reference: landed.txId }) });
          return serveOwed(entry, key, "mpp-tempo");
        }
        // Not on the chain: the broadcast below is the same signed
        // transaction under the same idempotency key, so it lands once.
      }
      const binding = prior ? { ok: true } : checkTempoBinding(cred, { secretKey: tempoKey, realm: mppRealm(req), price, tempo: tempoCfg });
      if (!binding.ok) return reject(/below this route's price/.test(binding.reason) ? "payment-insufficient" : "invalid-challenge", `Challenge is invalid: ${binding.reason}. Request the resource again for a fresh challenge.`);
      let claimed = Boolean(prior);
      if (!prior) try { claimed = await tempoClaim(cred.challenge.id, Date.parse(cred.challenge.expires) || Date.now() + 300_000); } catch { claimed = false; }
      // One signed transaction pays once, whichever challenge it is sent with.
      if (claimed && !prior) { const signed = cred.payload.signature || cred.payload.hash; try { claimed = !signed || cred.payload.type === "proof" || await tempoClaim(`tx:${signedBytesId(signed)}`, Date.now() + 24 * 3_600_000); } catch { claimed = false; } }
      if (!claimed) return reject("invalid-challenge", "Challenge is invalid: this credential was already used or is in flight. Request the resource again for a fresh challenge.", "unknown");
      const input = relayInput(cred);
      // A credential already broadcast once is not validated again: the relay
      // may refuse a transaction the chain has taken.
      const v = entry.doubt ? { ok: true } : await withTimeLimit(Promise.resolve().then(() => tempoRelayClient.validate(input)), verifyLimit)
        .then((r) => (r.timedOut ? { ok: false, error: `relay unreachable: no answer in ${verifyLimit} ms` } : r.value))
        .catch((e) => ({ ok: false, error: `relay unreachable: ${String(e?.message || e)}` }));
      if (!v.ok && /^relay unreachable|^relay HTTP 5\d\d/.test(String(v.error || ""))) {
        // The relay did not answer (or answered 5xx): not a verdict on the
        // payment. Nothing was broadcast.
        console.warn(`[agent402-tollbooth] tempo relay did not answer validate (${req.method} ${req.url}) - answered 503, nothing broadcast: ${v.detail || v.error}`);
        entry.end("unsent"); // the same credential may be sent again
        return paymentUnavailable("tempo", true, who);
      }
      if (!v.ok) {
        // Operator log gets the relay's full message (`detail`); the buyer's
        // 402 problem gets status + code only (`error`) - never an upstream body.
        console.warn(`[agent402-tollbooth] tempo credential rejected by validate (${req.method} ${req.url}): ${v.detail || v.error}`);
        alerts.fail("refused", v.error);
        return reject("verification-failed", `Payment verification failed: ${String(v.error || "the Tempo relay rejected the credential").slice(0, 160)}.`);
      }
      // Buffer the handler's response (writeHead/write/end/flushHeaders) -
      // Node's real 'finish' never fires while end is buffered, so the sync
      // primitive is a promise resolved inside the buffered end.
      const originalWriteHead = res.writeHead.bind(res);
      const originalWrite = res.write.bind(res);
      const originalEnd = res.end.bind(res);
      const originalFlushHeaders = typeof res.flushHeaders === "function" ? res.flushHeaders.bind(res) : null;
      let buffered = [];
      let settled = false;
      let endCalled;
      const endPromise = new Promise((resolve) => { endCalled = resolve; });
      const restore = () => {
        settled = true;
        res.writeHead = originalWriteHead; res.write = originalWrite; res.end = originalEnd;
        if (originalFlushHeaders) res.flushHeaders = originalFlushHeaders;
      };
      res.writeHead = (...a) => { if (!settled) { buffered.push(["writeHead", a]); return res; } return originalWriteHead(...a); };
      res.write = (...a) => { if (!settled) { buffered.push(["write", a]); return true; } return originalWrite(...a); };
      res.end = (...a) => { if (!settled) { buffered.push(["end", a]); endCalled(); return res; } return originalEnd(...a); };
      if (originalFlushHeaders) res.flushHeaders = () => { if (!settled) { buffered.push(["flushHeaders", []]); return; } return originalFlushHeaders(); };
      const replay = () => {
        for (const [fn, a] of buffered) {
          if (fn === "writeHead") originalWriteHead(...a);
          else if (fn === "write") originalWrite(...a);
          else if (fn === "flushHeaders") { if (originalFlushHeaders) originalFlushHeaders(); }
          else originalEnd(...a);
        }
        buffered = [];
      };
      const keepHeaders = new Set(res.getHeaderNames?.() || []);
      // Nothing was broadcast: the same credential may be sent again.
      const notSent = (status) => {
        payment.notTaken(status);
        part("paymentNotTaken");
        entry.end(entry.doubt ? "unknown" : "unsent");
      };
      let gone = false;
      const left = () => { if (!settled && !buffered.some(([m]) => m === "end")) { gone = true; notSent(499); } };
      res.once?.("close", left);
      try { next(); } catch (err) { notSent(500); restore(); return next(err); }
      await endPromise;
      if (gone) { restore(); return; }
      if (res.statusCode >= 400) { notSent(res.statusCode); restore(); replay(); return; } // handler failed: never broadcast, nobody charged
      await aboutToSettle(entry, key);
      const { turn } = entry;
      const sent = Promise.resolve().then(() => tempoRelayClient.broadcast(input, { idempotencyKey: broadcastIdempotencyKey(input) }))
        .catch((e) => ({ ok: false, error: `relay unreachable: ${String(e?.message || e)}` }));
      const first = await withTimeLimit(sent, settleLimit);
      let b = first.timedOut ? { ok: false, error: `relay unreachable: no answer in ${settleLimit} ms` } : first.value;
      if (!b.ok && tempoCfg.confirm) {
        // The relay's verdict and the chain's truth can diverge (measured
        // live 2026-08-20: a yParity-style v byte the node normalizes makes
        // the relay's post-broadcast hash check fail a payment that SETTLED;
        // the buyer retried into a double charge). Ask the chain whether this
        // credential's own transaction landed before discarding the response,
        // exact txid derivation from the signed bytes, verification never a
        // re-broadcast, fails closed to the 402. See tempo.js.
        const landed = await confirmed();
        if (landed?.txId) {
          console.warn(`[agent402-tollbooth] tempo relay reported settlement failure but the credential's transaction SETTLED on-chain (${req.method} ${req.url} tx=${landed.txId}) - honouring the settlement (verified from the chain, nothing re-broadcast). Relay said: ${b.detail || b.error}`);
          b = { ok: true, receipt: { method: "tempo", reference: landed.txId } };
        }
      }
      // An earlier broadcast of this payment landed while this one waited.
      if (!b.ok && entry.receipt?.["Payment-Receipt"]) b = { ok: true, receipt: { method: "tempo", reference: tempoReference(entry.receipt["Payment-Receipt"]) } };
      // A refusal that was given before the broadcast is one. Any other may
      // follow a transaction that landed (measured, see above).
      const said = b.ok ? "" : first.timedOut ? "none" : readRefusal(b.error);
      if (said === "used" && entry.lost) b = { ok: true, receipt: { method: "tempo", reference: "" } }; // the broadcast before this one used it
      if (!b.ok && (said !== "refused" || entry.doubt)) {
        // No verdict: the transaction may still land. The body is held back,
        // the client told so, and the same credential sent again is settled
        // by the chain's record or by the same broadcast, never a second one.
        console.warn(`[agent402-tollbooth] tempo relay gave no verdict on the broadcast (${req.method} ${req.url}) - answered 503, outcome not known: ${b.detail || b.error}`);
        if (first.timedOut) {
          entry.pend();
          sent.then((late) => {
            if (late.ok) payment.settled({ transaction: late.receipt?.reference });
            const receipt = late.ok ? { "Payment-Receipt": tempoReceiptHeader(late.receipt) } : null;
            // Asked again since (entry.turn): only good news still matters.
            if (entry.turn !== turn) { if (receipt) { entry.receipt ||= receipt; if (entry.state === "unknown" || entry.state === "pending") entry.end("settled"); } } else entry.end(receipt ? "settled" : "unknown", receipt || undefined);
            writeDown();
          });
        } else { if (said !== "used") entry.lost = true; entry.end("unknown"); }
        buffered = [];
        restore();
        for (const name of res.getHeaderNames?.() || []) { if (!keepHeaders.has(name)) res.removeHeader(name); }
        res.statusCode = 200;
        return outcomeUnknown("tempo", payment, said === "none" ? "the relay gave no answer" : `the relay answered ${b.error}`, entry);
      }
      if (!b.ok) {
        // Broadcast failed AFTER a successful handler: discard the body, 402
        // (mirrors @x402/express's settle-failure path). Loud - this is the
        // one path that can be our latency rather than the relay's verdict.
        console.warn(`[agent402-tollbooth] tempo broadcast failed after a successful handler (${req.method} ${req.url}) - answered 402, not charged: ${b.detail || b.error}`);
        if (knowsAll(who)) payment.refused(b.error); else payment.unproven(UNSURE_NOTE);
        buffered = [];
        restore();
        writeDown();
        return reject("verification-failed", `Payment verification failed: Tempo settlement was not accepted (${String(b.error || "no relay detail").slice(0, 160)}).`);
      }
      payment.settled({ transaction: b.receipt?.reference });
      restore();
      part("paidServed");
      entry.receipt = { "Payment-Receipt": tempoReceiptHeader(b.receipt) };
      deliver(entry, key);
      res.setHeader("Payment-Receipt", entry.receipt["Payment-Receipt"]);
      res.setHeader("X-Tollbooth-Paid", "mpp-tempo");
      replay();
    };

    // Paid rail, middleware mode: delegate to the operator's x402 middleware
    // with the REAL response so verify -> handler -> settle run in ITS order,
    // exactly once. Its 402 (no/invalid payment) is intercepted and replaced by
    // the gate's 402 - same body contract as ever (accepts + proofOfWork +
    // message) plus the middleware's PAYMENT-REQUIRED header lifted verbatim,
    // so a stock x402 v2 client can pay a tollbooth-gated site, and - when MPP
    // is on - WWW-Authenticate: Payment challenges derived from that same
    // header, so a stock mppx client can too. Anything the middleware writes
    // that is NOT a 402 (facilitator 5xx, its own paywall HTML) passes through
    // untouched: it is the operator's stack answering, not ours to rewrite.
    const middlewareRail = () => {
      // A plain node:http request and response get the Express helpers the
      // payment middleware calls (expressShape); an Express pair is untouched.
      expressShape(req, res, publicProtocol);
      // ---- MPP inbound: Authorization: Payment -> PAYMENT-SIGNATURE ----
      // Only when the request is not already speaking x402 (pass-through is
      // the no-regression rule), and only a credential whose challenge id
      // HMAC-verifies as OURS. Anything else is ignored: the middleware
      // answers 402 and the interceptor below mints fresh challenges.
      let viaMpp = false;
      if (mppOn && !req.headers["payment-signature"] && !req.headers["x-payment"] && isMppCredential(req.headers.authorization)) {
        const sig = translateCredential(req.headers.authorization, { secretKey: mppKey });
        if (sig) {
          req.headers["payment-signature"] = sig;
          delete req.headers.authorization; // consumed - never let it be double-read downstream
          viaMpp = true;
        }
      }
      // ---- What the settlement said, read as the answer goes out ----
      // The middleware sets PAYMENT-RESPONSE after settlement and then replays
      // the handler's buffered writeHead, so hooking writeHead HERE (before the
      // middleware wraps it) sees the settled header at replay time. That is
      // where a payment counts as paid and the answer is marked so, and where
      // an MPP client gets its Payment-Receipt. Nothing is marked before.
      const paidBy = viaMpp ? "mpp" : "x402";
      let payment = null; // set once the middleware has taken the payment up
      let taken = null;   // and its entry in `outcomes`
      const origWriteHead = res.writeHead;
      res.writeHead = function tollboothPaidWriteHead(...args) {
        try {
          if (payment && !res.headersSent) readVerdict(typeof args[0] === "number" ? args[0] : res.statusCode);
        } catch { /* marks are additive - never break the response */ }
        return origWriteHead.apply(this, args);
      };
      let gateAnswers = false; // the gate writes this answer itself: it is no verdict
      const readVerdict = (status) => {
        if (gateAnswers) return;
        const header = res.getHeader("PAYMENT-RESPONSE") || res.getHeader("X-PAYMENT-RESPONSE");
        const said = decodeJsonHeader(header);
        if (status < 400 && said?.success === true) payment.settled(said);
        else if (status < 400) payment.unknown("the payment middleware reported no settlement");
        if (said?.success === true && taken) taken.receipt = { "PAYMENT-RESPONSE": String(header) };
        if (status < 400) { part("paidServed"); deliver(taken, key, Boolean(who)); writeDown(); }
        else if (payment.isSettled && taken?.state === "checking") { part("paidServed"); taken.end("settled"); } // taken, and the page failed: still owed
        if (payment.isSettled) res.setHeader("X-Tollbooth-Paid", paidBy);
        const receipt = viaMpp && status === 200 && header && !res.getHeader("Payment-Receipt") ? receiptFromPaymentResponse(String(header)) : null;
        if (receipt) res.setHeader("Payment-Receipt", receipt);
      };
      const credential = req.headers["payment-signature"] || req.headers["x-payment"];
      const credentialSent = !!credential;
      // The payment's own name (payment-id.js): the same on every path.
      const named = credentialSent ? paymentOfHeaders(req.headers["payment-signature"], req.headers["x-payment"]) : null;
      // A request for a channel's money back goes to the middleware, which
      // answers it by itself. It is no payment and never gets the page.
      const refund = Boolean(named?.refund);
      const who = refund ? null : named;
      const key = `x402 ${who?.id || hashText(`${powResource} ${credential}`)}`;
      // Turned away without asking the payment service about it: the request
      // goes on as one with no payment, so the answer carries the terms again.
      const turnAway = (note) => {
        for (const h of ["payment-signature", "x-payment"]) delete req.headers[h];
        return askMiddleware(null, false, { paying: false, extra: turnedDown(note, note === ALREADY_USED_NOTE || note === OTHER_REQUEST_NOTE ? "earlier" : false), as: note === ALREADY_USED_NOTE || note === OTHER_REQUEST_NOTE ? "paymentReused" : "paymentRefused" });
      };
      if (notTakenUp(who)) return turnAway(notTakenUp(who));
      if (credentialSent) return withPayment(key, who, "x402", paidBy, askMiddleware, turnAway);
      // The payment service was too slow a moment ago: a request with no
      // payment gets its 402 and proof-of-work without waiting on it again.
      if (Date.now() < skipUnpaidUntil) return paymentUnavailable("x402", false);
      return askMiddleware(null, false);

      function askMiddleware(entry, again, { paying = credentialSent, extra = {}, as = "asked" } = {}) {
      const prior = again ? entry : undefined;
      let mine = entry; // this attempt's own entry, opened late for a payment with no name
      const own = () => { if (!mine) { mine = outcomes.open(key, "checking"); turn = mine.turn; } return mine; };
      let turn = entry?.turn;
      // ---- 402 interceptor around the real response ----
      // The middleware answers "no/invalid payment" with res.status(402) +
      // setHeader(PAYMENT-REQUIRED ...) + json({}) (or send(html) for its
      // paywall). Swallow THAT write and emit the gate's 402 instead, carrying
      // the headers it set. Everything else reaches the real response.
      let intercepting = true;
      let granted = false;
      // Set once the gate has answered by itself because the payment service
      // was too slow: whatever the middleware still writes goes nowhere.
      let closed = false;
      // The client left before its page was ready: nothing is settled for it.
      let gone = false, handlerEnded = false, settleAnswered = false;
      // The answer is held while the shared store says who settled first.
      let holding = null;
      const late = new Map();
      const headersBefore = new Set(res.getHeaderNames?.() || []);
      const dropNewHeaders = () => { for (const name of res.getHeaderNames?.() || []) if (!headersBefore.has(name)) res.removeHeader(name); };
      const raw = {};
      for (const m of ["writeHead", "write", "flushHeaders", "end"]) {
        if (typeof res[m] !== "function") continue;
        raw[m] = res[m].bind(res);
        res[m] = (...args) => {
          const nothing = m === "write" ? true : res;
          if (closed) return nothing;
          if (holding) { holding.push([m, args]); return nothing; }
          if (granted && handlerEnded && who && !mine?.shared && typeof replayStore?.claim === "function" && res.statusCode < 400 && !res.headersSent && settlement()?.success === true) {
            clearTimeout(timer);
            holding = [[m, args]];
            firstToSettle(mine, key).then((first) => {
              const held = holding;
              holding = null;
              if (first) { for (const [name, a] of held) raw[name](...a); return; }
              mine.end("used"); // another process served its page
              answerNow(() => send402(turnedDown(ALREADY_USED_NOTE, "earlier"), termsAgain(), "paymentReused"));
            });
            return nothing;
          }
          // A response whose client has gone never writes its head, so the
          // verdict is read here: the page is owed when it was paid for.
          if (granted && handlerEnded && res.destroyed && !res.headersSent) { try { readVerdict(res.statusCode); } catch { /* as above */ } }
          return raw[m](...args);
        };
      }
      if (paying) res.once?.("close", () => {
        if (handlerEnded || closed || res.writableFinished) return;
        gone = true;
        if (!granted) closed = true;
        else payment?.notTaken(499);
        clearTimeout(timer);
        if (mine?.state === "checking" && mine.turn === turn && !payment?.isSettled) letGo(mine, key);
      });
      const realStatus = res.status.bind(res);
      const realJson = res.json.bind(res);
      const realSend = res.send.bind(res);
      const realEnd = res.end;
      let timer = null;
      const restore = () => { clearTimeout(timer); intercepting = false; res.status = realStatus; res.json = realJson; res.send = realSend; res.end = realEnd; };
      // Answer now, while the middleware still holds the response, and close
      // the response to it. What it sets afterwards is kept in `late`, where
      // the outcome of the settlement is read.
      // False when an answer is already on its way: nothing is changed then
      // (this runs from a timer, where a throw would end the process).
      const answerNow = (answer) => {
        clearTimeout(timer);
        if (res.headersSent) return false;
        intercepting = false;
        res.status = realStatus; res.json = realJson; res.send = realSend;
        Object.assign(res, raw);
        dropNewHeaders();
        res.statusMessage = undefined;
        gateAnswers = true;
        answer();
        closed = true;
        for (const [k, v] of Object.entries(res.getHeaders?.() || {})) late.set(k, v);
        const nothing = () => res;
        Object.assign(res, {
          status: nothing, json: nothing, send: nothing, end: nothing, writeHead: nothing, flushHeaders: nothing, write: () => true,
          setHeader: (k, v) => { late.set(String(k).toLowerCase(), v); return res; },
          getHeader: (k) => late.get(String(k).toLowerCase()),
          hasHeader: (k) => late.has(String(k).toLowerCase()),
          removeHeader: (k) => { late.delete(String(k).toLowerCase()); },
          getHeaders: () => Object.fromEntries(late),
          getHeaderNames: () => [...late.keys()],
        });
        return true;
      };
      // What the middleware's PAYMENT-RESPONSE header says of the settlement.
      const settlementHeader = () => res.getHeader("PAYMENT-RESPONSE") || res.getHeader("X-PAYMENT-RESPONSE");
      const settlement = () => decodeJsonHeader(settlementHeader());
      const unavailable = () => {
        if (paying) letGo(mine, key);
        if (paying && mine?.doubt) return outcomeUnknown("x402", mine.payment, undefined, mine);
        if (paying) return paymentUnavailable("x402", true, who);
        incr("paymentUnavailable");
        res.setHeader("X-Tollbooth-Error", "x402-unavailable");
        return send402({ paymentUnavailable: true, ...extra }, {}, as);
      };
      // The terms once more, for a payment whose settlement was refused: the
      // ones it named, which the middleware found to be this page's own.
      const termsAgain = (why = "") => {
        const accepted = decodeJsonHeader(credential)?.accepted;
        const out = {};
        const said = settlementHeader();
        if (said && why) out["PAYMENT-RESPONSE"] = String(said);
        if (accepted && typeof accepted === "object") {
          out["PAYMENT-REQUIRED"] = Buffer.from(JSON.stringify({ x402Version: 2, error: why || "payment already used", resource: { url: resource }, accepts: [accepted] }), "utf8").toString("base64");
          const www = mppOn ? challengesFromPaymentRequired(out["PAYMENT-REQUIRED"], { secretKey: mppKey, realm: mppRealm(req), chainIds: mppNetworks }) : null;
          if (www) out["WWW-Authenticate"] = www;
        }
        return out;
      };
      // A payment that may have been taken, refused now for a reason that
      // proves nothing of it. While its signature is good the client is told
      // to send it again; after that it can only look.
      let sentStatus = 503; // what the client was told, for the log
      const stillUnknown = (held, reason) => {
        held.end("unknown");
        const usedElsewhere = !held.lost && readsAsAlreadyUsed(reason);
        const mayCome = !usedElsewhere && (!who?.expires || who.expires > Date.now());
        sentStatus = mayCome ? 503 : 402;
        if (mayCome) { outcomeUnknown("x402", held.payment, reason, held); return void writeDown(); }
        held.payment?.unknown(reason);
        writeDown();
        return send402({ ...turnedDown(usedElsewhere ? USED_ELSEWHERE_NOTE : `The payment was not accepted: ${plainRefusal(reason)}.`, "unknown"), earlierPayment: EARLIER_PAYMENT_NOTE }, termsAgain(String(reason || "").slice(0, 200)), "paymentRefused");
      };
      const finish402 = () => {
        // Collect the middleware's 402 headers before restoring; the gate's
        // own send402 re-applies them on top of its body.
        const lifted = {};
        for (const name of ["PAYMENT-REQUIRED", "payment-required", "X-PAYMENT-REQUIRED", "x-payment-required"]) {
          const v = res.getHeader(name);
          if (v) lifted[name.toUpperCase() === "PAYMENT-REQUIRED" ? "PAYMENT-REQUIRED" : name] = String(v);
        }
        const reason = decodeJsonHeader(lifted["PAYMENT-REQUIRED"])?.error;
        // A 402 whose reason is that the facilitator gave no answer is not a
        // refusal of the payment: nothing was checked and nothing settled.
        if (paying && readsAsNoAnswer(reason)) return finishUnavailable();
        skipUnpaidUntil = 0;
        // This payment was sent for settlement before with no answer, and is
        // now refused as used: that settlement landed, and the page is owed.
        if (prior && (prior.receipt || (prior.lost && readsAsAlreadyUsed(reason)))) {
          restore();
          dropNewHeaders();
          res.statusCode = 200;
          return serveOwed(prior, key, paidBy);
        }
        // It may have been taken before, and this refusal is no proof either
        // way: the answer is the same as it was.
        if (paying && mine?.doubt) {
          restore();
          dropNewHeaders();
          res.statusCode = 200;
          return stillUnknown(mine, reason);
        }
        // The middleware names the address the request arrived at (behind a
        // proxy, an internal one). The header says what the body says: the
        // public URL.
        if (lifted["PAYMENT-REQUIRED"]) lifted["PAYMENT-REQUIRED"] = withPublicResource(lifted["PAYMENT-REQUIRED"], resource);
        if (mppOn && lifted["PAYMENT-REQUIRED"]) {
          const www = challengesFromPaymentRequired(lifted["PAYMENT-REQUIRED"], { secretKey: mppKey, realm: mppRealm(req), chainIds: mppNetworks });
          if (www) lifted["WWW-Authenticate"] = www;
        }
        restore();
        // The middleware may have set a Content-Type for its own body; the
        // gate answers JSON.
        try { res.removeHeader("Content-Type"); } catch { /* ignore */ }
        if (!paying) return send402(extra, lifted, as);
        const before = Boolean(who && readsAsAlreadyUsed(reason));
        if (before) usedBefore(own(), prior?.payment || paymentOf(req, paidBy, paymentDetails(credential), rowId(key)));
        else letGo(mine, key);
        // A header that names no payment is not a payment that failed.
        if (who) alerts.fail("refused", reason);
        return send402(refusal(`The payment was not accepted: ${plainRefusal(reason)}.`, who, reason), lifted, before ? "paymentUsedBefore" : "paymentRefused");
      };
      // Pass-through never drops the middleware's own wrappers: on grant,
      // @x402/express has already captured these guards as its "original"
      // methods and installed its own buffering wrappers on top (that is how
      // settle-after-handler works). Replacing them would leave the middleware
      // waiting forever for a res.end it never sees - i.e. serve without
      // settling. Only the 402 path restores (nothing is wrapped there).
      // A 5xx the middleware writes BEFORE it granted is its facilitator
      // failing (it could not read /supported, or verify did not answer): the
      // handler has not run and nothing was settled. The gate answers in its
      // own words (paymentUnavailable) in place of a bare 500.
      const noteDown = (what) => {
        if (!warnedPaymentDown || Date.now() - warnedPaymentDown > 60_000) {
          warnedPaymentDown = Date.now();
          console.warn(`[agent402-tollbooth] ${what} (${req.method} ${req.url}): its facilitator is not answering. Clients without a payment still get the 402 with its proof-of-work; a payment attempt gets 503 and is not charged on x402.`);
        }
      };
      const finishUnavailable = () => {
        noteDown(`the x402 middleware answered ${res.statusCode} before taking a payment`);
        restore();
        for (const name of ["Content-Type", "PAYMENT-REQUIRED", "X-PAYMENT-REQUIRED"]) { try { res.removeHeader(name); } catch { /* ignore */ } }
        unavailable();
      };
      // After the handler ended with a good answer, the middleware settles and
      // then either sends that answer or writes one of its own: the settlement
      // failed. A refusal passes through as it is. No verdict (a dropped
      // connection, a 5xx, an answer that is no answer) may have been charged.
      const settlementFailed = (body) => {
        settleAnswered = true;
        clearTimeout(timer);
        const s = settlement();
        const reason = s?.errorReason || s?.errorMessage;
        if (res.headersSent) return false;
        const code = reason || (s ? "" : body?.error === "settlement_failed" ? "" : body?.error);
        const said = res.statusCode >= 500 ? "none" : readRefusal(code);
        const held = own();
        held.payment = payment;
        // Settled by an attempt before this one, whose answer was lost.
        if (held.receipt || (held.lost && said === "used")) { sendMade(held); return true; }
        if (said === "refused" && !held.doubt && !held.unproven) {
          const certain = knowsAll(who);
          if (certain) payment?.refused(code); else payment?.unproven(UNSURE_NOTE);
          const headers = termsAgain(String(code || "settlement refused").slice(0, 200));
          letGo(held, key);
          writeDown();
          console.warn(`[agent402-tollbooth] a settlement was refused (${req.method} ${req.url}): answered 402, the page was not sent. ${String(code || "").slice(0, 160)}`);
          return answerNow(() => send402(turnedDown(`The payment was not taken: ${plainRefusal(code)}. The page was not sent${certain ? " and you were not charged on x402." : `.${MAYBE_EARLIER}`}`, certain ? false : "unknown"), headers, "paymentRefused"));
        }
        // No verdict, or one that does not say what became of the money. A
        // nonce that was used by someone else buys nothing here: only a
        // settlement of this gate's own that lost its answer does (lost).
        if (said !== "used") held.lost = true;
        const out = answerNow(() => stillUnknown(held, code || "the payment service gave no answer"));
        console.warn(`[agent402-tollbooth] a settlement ended with no verdict (${req.method} ${req.url}): answered ${out ? sentStatus : "nothing more"}, outcome not known. ${String(code || "").slice(0, 160)}`);
        return out;
      };
      // The payment is already in the wallet and the page is made: it is the
      // page the handler wrote for this request, kept as it wrote it. (The
      // handler is not run again: on a router next() goes on past it.)
      const page = { calls: [], end: [], status: 200, message: undefined, headers: {} };
      const sendMade = (held) => {
        closed = true; // what the middleware still writes goes nowhere
        held.serve();
        firstToSettle(held, key).then((first) => answerNow(() => {
          if (!first) { held.end("used"); writeDown(); return send402(turnedDown(ALREADY_USED_NOTE, "earlier"), termsAgain(), "paymentReused"); }
          payment?.settled(decodeJsonHeader(held.receipt?.["PAYMENT-RESPONSE"]));
          payment = null; // read already: nothing is counted twice as it is sent
          for (const [k, v] of Object.entries(page.headers)) if (v !== undefined) res.setHeader(k, v);
          for (const [k, v] of Object.entries({ ...mppReceipt(held.receipt, paidBy), ...held.receipt })) res.setHeader(k, v);
          res.setHeader("Cache-Control", /private|no-store/i.test(String(page.headers["cache-control"] || "")) ? page.headers["cache-control"] : "private");
          res.setHeader("X-Tollbooth-Paid", paidBy);
          res.statusCode = page.status;
          res.statusMessage = page.message;
          part("paidServed");
          deliver(held, key, Boolean(who));
          writeDown();
          for (const [m, a] of page.calls) raw[m]?.(...a);
          raw.end(...page.end);
          return undefined;
        })).catch((e) => { console.error(`[agent402-tollbooth] a page that was paid for could not be sent (${req.method} ${req.url}): ${String(e?.message || e).slice(0, 160)}. The same payment gets it.`); held.end("settled"); if (!res.headersSent) answerNow(() => outcomeUnknown("x402", null, undefined, held)); else res.destroy?.(); });
      };
      const guard = (write) => (...args) => {
        if (closed) return res;
        if (intercepting && !granted && res.statusCode === 402) { finish402(); return res; }
        if (intercepting && !granted && res.statusCode >= 500) { finishUnavailable(); return res; }
        if (refund && intercepting) part("asked"); // the middleware's own answer: no page, no payment
        if (granted && handlerEnded && !settleAnswered) {
          clearTimeout(timer);
          if (res.statusCode >= 400 && settlementFailed(args[0])) return res;
          settleAnswered = true;
        }
        return write(...args);
      };
      res.status = (code) => { realStatus(code); return res; };
      res.json = guard(realJson);
      res.send = guard(realSend);
      res.end = guard(realEnd);
      const guardedEnd = res.end;
      // The settlement is taking too long: tell the client the outcome is not
      // known, let the settlement run on, and read its result when it ends.
      let running = null, lateTurn = 0, doubtBefore = false;
      const settleTooSlow = () => {
        if (closed || settleAnswered || res.headersSent) return;
        // An earlier settlement of this payment landed while this one waited:
        // it is paid for, and the page is made.
        if (own().receipt) { own().payment = payment; return void sendMade(own()); }
        running = own();
        doubtBefore = running.doubt;
        running.pend();
        running.payment = payment;
        lateTurn = running.turn;
        console.warn(`[agent402-tollbooth] a settlement took longer than ${settleLimit} ms (${req.method} ${req.url}): answered 503, outcome not known yet. The same payment sent again is served if it landed.`);
        answerNow(() => outcomeUnknown("x402", payment, `no answer in ${settleLimit} ms`, running));
      };
      const settlementEnded = () => {
        clearTimeout(timer);
        if (!running) return;
        const s = settlement();
        const receipt = s?.success === true ? { "PAYMENT-RESPONSE": String(settlementHeader()) } : null;
        if (receipt) running.payment?.settled(s);
        if (running.turn !== lateTurn) {
          // The client came back and it was asked again since: only the news
          // that it landed still matters.
          if (receipt) { running.receipt ||= receipt; if (running.state === "unknown" || running.state === "pending") running.end("settled"); }
          return void writeDown();
        }
        if (running.state !== "pending") return;
        if (receipt) running.end("settled", receipt);
        // Its own late verdict, on a payment nobody was in doubt about before.
        else if (!doubtBefore && s?.success === false && readRefusal(s.errorReason || s.errorMessage) === "refused") {
          running.payment?.withdrawn(s.errorReason || s.errorMessage);
          outcomes.forget(key, running);
        } else running.end("unknown");
        writeDown();
      };
      // The middleware calls next() for a request it does not price at all
      // (@x402/express: a method or path outside its routes, OPTIONS on a
      // wildcard), not only for a verified payment. This gate has already
      // decided the request pays, so next() grants only with a payment on the
      // request AND evidence the middleware took it: it buffered the response
      // to settle after the handler (res.end wrapped), or set a settlement
      // header already. Anything else is answered with the gate's 402.
      const paymentTaken = () => res.end !== guardedEnd || !!settlementHeader();
      let refusedLate = false;
      const grant = (failure) => {
        // The handler threw: the middleware hands its error on and settles nothing.
        if (failure && granted) {
          payment?.notTaken(500);
          part("paymentNotTaken");
          letGo(mine, key);
          if (req.app || res.headersSent) return next(failure);
          return sendJson(res, 500, { error: "The page could not be served. The payment was not taken." });
        }
        if (refund && !closed) {
          letGo(mine, key);
          answerNow(() => send402(refusal(notTakenUp(named), null), {}, "paymentRefused"));
          throw new Error("agent402-tollbooth: a refund request buys no page");
        }
        if (closed) {
          // The answer has gone out ("not charged"), so the handler does not
          // run. Throwing is how the middleware is told not to settle. One
          // that settled already has taken the payment: the page is owed.
          if (settlementHeader() && paying) {
            const owed = outcomes.get(key) || claimPayment(key, who) || own();
            owed.payment = paymentOf(req, paidBy, paymentDetails(credential), rowId(key, Boolean(who)));
            if (settlement()?.success === true) owed.payment.settled(settlement());
            owed.end("settled", { "PAYMENT-RESPONSE": String(settlementHeader()) });
            return void writeDown();
          }
          if (refusedLate) return undefined;
          refusedLate = true;
          throw new Error("agent402-tollbooth: the payment check took too long and was already answered");
        }
        if (!paying || !paymentTaken()) {
          if (granted || res.headersSent) return undefined;
          restore();
          if (paying) letGo(mine, key);
          res.setHeader("X-Tollbooth-Error", paying ? "x402-payment-not-taken" : "x402-route-not-priced");
          return send402(paying ? refusal("This gate takes no payment for this address or method.", who) : extra, {}, paying ? "paymentRefused" : as);
        }
        clearTimeout(timer);
        granted = true;
        intercepting = false;
        payment = prior?.payment || paymentOf(req, paidBy, paymentDetails(credential), rowId(key, Boolean(who)));
        taken = own();
        taken.payment = payment;
        if (settlement()?.success === true) payment.settled(settlement()); // a middleware that settles first
        if (res.end !== guardedEnd) {
          // The middleware's own buffering end, called through: this only
          // learns when the handler is done and the settlement starts.
          const bufferedEnd = res.end;
          // What the handler writes is kept beside the middleware's own copy
          // (the same buffers), for a payment that turns out to be in already.
          let waiting = false; // the handler is done, and the payment is being written down
          for (const m of ["writeHead", "write", "flushHeaders"]) {
            const held = res[m];
            if (typeof held !== "function") continue;
            res[m] = (...args) => {
              if (waiting) return m === "write" ? true : res;
              if (handlerEnded) return held.apply(res, args);
              if (res.headersSent) page.calls.length = 0; else page.calls.push([m, args]);
              return held.apply(res, args);
            };
          }
          res.end = (...args) => {
            if (waiting) return res;
            if (handlerEnded) return bufferedEnd.apply(res, args);
            if (gone) res.statusCode = 499; // nobody is there to get the page: the middleware settles nothing for an error
            handlerEnded = true;
            const failed = res.statusCode >= 400 && !res.headersSent;
            if (failed) { payment.notTaken(res.statusCode); part("paymentNotTaken"); if (!gone && !payment.isSettled) letGo(taken, key); }
            Object.assign(page, { end: args, status: res.statusCode, message: res.statusMessage, headers: { ...(res.getHeaders?.() || {}) } });
            const settleNow = () => {
              const out = bufferedEnd.apply(res, args);
              if (res.headersSent) settleAnswered = true; // sent already: this middleware does not hold the answer back
              else if (res.statusCode < 400) timer = setTimeout(settleTooSlow, settleLimit);
              else settleAnswered = true; // nothing is settled for a failed answer
              return out;
            };
            const wait = failed || res.headersSent || payment.isSettled ? null : aboutToSettle(taken, key);
            if (!wait) return settleNow();
            waiting = true;
            wait.then(() => { waiting = false; settleNow(); });
            return res;
          };
        }
        return next();
      };
      const checkLimit = paying ? verifyLimit : Math.min(UNPAID_WAIT_MS, verifyLimit);
      timer = setTimeout(() => {
        if (granted || !intercepting || res.headersSent) return;
        if (!paying) skipUnpaidUntil = Date.now() + UNPAID_SKIP_MS;
        noteDown(`the x402 middleware gave no answer in ${checkLimit} ms`);
        answerNow(unavailable);
      }, checkLimit);
      // A middleware that throws before it granted has taken no payment: the
      // client without one gets the 402 (proof-of-work included), a payment
      // attempt gets the 503.
      let out;
      try {
        out = x402(req, res, grant);
      } catch (e) {
        if (closed || granted || res.headersSent) return undefined;
        restore();
        return unavailable();
      }
      return Promise.resolve(out).then(() => { if (closed || settleAnswered) settlementEnded(); }, () => {
        settlementEnded();
        if (closed || granted || res.headersSent) return; // the middleware's own settle-failure 402 already went out
        restore();
        unavailable();
      });
      }
    };
    const mppRealm = (r) => {
      // Protection-space identifier for the challenge: the site's host, or the
      // configured resource base's host - the same origin the PoW binds.
      try { if (resourceBaseUrl) return new URL(resourceBaseUrl).host; } catch { /* fall through */ }
      return String(r.headers?.host || (r.get && r.get("host")) || "tollbooth").toLowerCase();
    };

    // Paid rail: x402 (USDC). Settlement verification is operator-supplied so
    // we reuse the standard, audited x402 stack rather than reinvent it. Reached
    // either directly or after the free rail declined, so it lives in a function
    // the (possibly async) proof-of-work branch can hand control back to.
    const paidRail = () => {
      // A HEAD answer has no page in it, so no payment is taken for one: it is
      // answered with the terms, and the payment is still good for the GET.
      if (req.method === "HEAD") {
        for (const h of ["payment-signature", "x-payment"]) delete req.headers[h];
        if (/^\s*Payment\s/i.test(String(req.headers.authorization || ""))) delete req.headers.authorization;
      }
      if (tempoCfg) {
        const cred = parseTempoCredential(req.headers.authorization);
        if (cred) return tempoRail(cred);
      }
      if (x402) return middlewareRail();
      const payHeader = req.headers["x-payment"] || req.headers["payment-signature"];
      if (payTo && typeof verifyX402 === "function" && payHeader) {
        // Bound verification time so a slow/hung verifier can't exhaust resources.
        // F19: pass an AbortSignal and ABORT it on timeout, so a slow verifier that
        // also SETTLES can stop before it moves money. Whether it did is not known
        // here, so the answer says so, and its late result is remembered: the
        // same payment sent again is served if it was taken.
        const who = paymentOfHeaders(req.headers["payment-signature"], req.headers["x-payment"]);
        const key = `x402 ${who?.id || hashText(`${powResource} ${payHeader}`)}`;
        const turnAway = (note) => send402(turnedDown(note, "earlier"), {}, "paymentReused");
        if (notTakenUp(who)) return send402(turnedDown(notTakenUp(who)), {}, "paymentRefused");
        const check = async (given, again) => {
          const entry = given || outcomes.open(key, "checking");
          const payment = (again && entry.payment) || paymentOf(req, "x402", paymentDetails(payHeader), rowId(key, Boolean(who)));
          entry.payment = payment;
          // It answers yes or no. A no is not proof that nothing was taken:
          // it may be this payment's earlier settlement that made it a no.
          const notKnown = (note) => { entry.end("unknown"); writeDown(); return outcomeUnknown("x402", payment, note, entry); };
          // It may settle, so the payment is written down first.
          if (who && !verifyX402.seesNoSettlement) await aboutToSettle(entry, key);
          const { turn } = entry;
          // An earlier check of this payment settled it while this one waited.
          // Read from this entry, never from the payment's row: a row outlives
          // the record that the payment was used.
          const landed = () => entry.landed === true && entry.state !== "used";
          let served = false;
          const ac = new AbortController();
          const work = Promise.resolve().then(() => verifyX402(req, { price, network, asset, payTo, resource, signal: ac.signal }));
          try {
            const r = await withTimeLimit(work, verifyLimit);
            ac.abort(); // resolved, or out of time: cancel anything still in flight
            if (!r.value && landed()) return serveOwed(entry, key, "x402");
            if (r.timedOut) {
              entry.pend();
              // A late no says nothing once an earlier check has settled it.
              const open = () => entry.turn === turn && entry.state === "pending";
              work.then((ok) => {
                if (ok) payment.settled(null);
                if (ok && !outcomes.take(entry)) entry.end("used"); // its page went to a copy with another signature
                else if (ok && (entry.state === "unknown" || entry.state === "pending")) entry.end("settled");
                else if (ok && entry.state === "checking") entry.landed = true;
                else if (!ok && open()) entry.end("unknown");
                writeDown();
              }, () => { if (open()) entry.end("unknown"); });
              return outcomeUnknown("x402", payment, `no answer in ${verifyLimit} ms`, entry);
            }
            if (r.value) {
              if (!(await firstToSettle(entry, key))) { entry.end("used"); writeDown(); return turnAway(ALREADY_USED_NOTE); }
              // A verifier made by x402VerifierFromExpress cannot see a settlement (its note above).
              if (verifyX402.seesNoSettlement) payment.unknown("verified; this verifier cannot see the settlement");
              else { payment.settled(null); res.setHeader("X-Tollbooth-Paid", "x402"); }
              part("paidServed");
              deliver(entry, key, Boolean(who));
              writeDown();
              served = true;
            }
            if (served) return next();
            if (entry.doubt) return notKnown("the payment check refused it");
            letGo(entry, key);
            if (who) alerts.fail("refused", "the payment check refused it");
            return send402(turnedDown(`The payment was not accepted: the payment check refused it.${MAYBE_EARLIER}`, "unknown"), {}, "paymentRefused");
          } catch (e) {
            ac.abort();
            if (served) return next(e); // the site's own error, after a payment that was good
            if (res.headersSent) return undefined;
            // What it threw is read like a payment service's own reason.
            const said = readRefusal(e?.message);
            if (landed()) return serveOwed(entry, key, "x402");
            // Sent before, and that answer was lost: it is what used it.
            if (entry.lost && said === "used") return serveOwed(entry, key, "x402");
            if (who && said !== "refused" && said !== "used") entry.lost = true;
            if (entry.lost || entry.doubt) return notKnown("the payment check gave no verdict");
            if (who && said === "used") { usedBefore(entry, payment); return send402(turnedDown(USED_ELSEWHERE_NOTE, "unknown"), {}, "paymentUsedBefore"); }
            letGo(entry, key);
            res.setHeader("X-Tollbooth-Error", "x402-verify-failed");
            if (who) alerts.fail("refused", e?.message);
            return send402(turnedDown(who ? `The payment was not accepted: ${plainRefusal(e?.message)}.${MAYBE_EARLIER}` : "The payment could not be checked.", "unknown"), {}, "paymentRefused");
          }
        };
        return withPayment(key, who, "x402", "x402", check, turnAway, true);
      }

      return send402();
    };

    // Free rail: proof-of-work.
    const powHeader = req.headers["x-pow-solution"];
    if (powEngine && powHeader) {
      const afterPow = (r) => {
        if (r.ok) { part("powSolved"); res.setHeader("X-Tollbooth-Paid", "pow"); return next(); }
        res.setHeader("X-Pow-Error", r.reason);
        return paidRail();
      };
      // pow.verify is synchronous with the default in-process replay store and
      // returns a promise when a shared store (SQLite/Redis) answers with one.
      // Branch on the shape instead of awaiting unconditionally: the default path
      // must keep resolving inside this tick, because a synchronous caller (and
      // our own single-process tests) would otherwise see the middleware return
      // before it has decided anything.
      const r = powEngine.verify(powHeader, powResource);
      if (r && typeof r.then === "function") {
        // A rejected verify would leave the request hanging with no response, so
        // it degrades to the same refusal the store-throw path produces.
        return r.then(afterPow, () => afterPow({ ok: false, reason: "replay store unavailable" }));
      }
      return afterPow(r);
    }

    return paidRail();
  }

  tollbooth.shouldCharge = shouldCharge;
  tollbooth.freePaths = [...freePathList];
  /** Free the sitemaps a robots.txt names (its text), in place of those of an
   *  earlier call. Answers their paths. */
  tollbooth.freeSitemaps = (robotsText) => {
    namedSitemaps = sitemapPaths(robotsText);
    isNamedSitemap = namedSitemaps.length ? makeFreePathMatcher(namedSitemaps) : () => false;
    return [...namedSitemaps];
  };
  tollbooth.paymentRequired = Boolean(paymentRequired);
  tollbooth.notices = notices;
  // What this gate takes from a charged client. `mppNetworks` is the list of
  // EVM chain ids an MPP challenge is minted for ("all" for every one).
  tollbooth.rails = { pow: Boolean(powEngine), x402: Boolean(x402 || (payTo && typeof verifyX402 === "function")), mpp: mppOn, mppNetworks: mppOn ? mppNetworks : [], tempo: Boolean(tempoCfg) };
  // The lists in force (copies): what the user-agent list charges and exempts.
  tollbooth.agents = { charged: [...agentLists.charged], free: [...agentLists.free], preset: botUserAgents ? null : presetName(preset) };
  tollbooth.mode = mode;
  tollbooth.pow = powEngine;
  tollbooth.observe = observe;
  // Live counters for operators: how much traffic, how much was charged, and how
  // it was settled. A point-in-time snapshot (never mutated by the caller).
  // .stats() is sync (in-process mirror). .snapshot() is async (durable sink).
  const allNotices = () => { const file = statsStore?.problem(); return file ? [file, ...notices] : [...notices]; };
  tollbooth.stats = () => ({ ...withUncounted(mem.snapshot()), agents: tally.snapshot(topN), alert: alerts.state(), difficultyNow: difficultyNow(), observe, notices: allNotices() });
  // The record of payments, the newest first. Private: it names wallets. It is
  // not part of stats(), which a site may show to anyone.
  tollbooth.payments = (limit) => payments.list(limit);
  /** The owner looked a payment up (its transaction, or the wallet) and says
   *  what became of it: `outcome` is "settled" or "not taken". Only a payment
   *  whose outcome is unknown can be marked. Settled: the same payment sent
   *  again gets its page. Not taken: it may be tried again. "unknown" takes a
   *  mark back, as long as it bought no page since. Answers the row,
   *  or throws with the reason. */
  tollbooth.markPayment = (id, outcome) => {
    if (!["settled", "not taken", "unknown"].includes(outcome)) throw new TypeError('markPayment: the outcome is "settled" or "not taken", or "unknown" to take a mark back');
    const row = payments.find(String(id || "").trim().toLowerCase());
    if (!row) throw new Error(`no payment in the record has that id`);
    const undo = outcome === "unknown";
    if (undo && !row.marked) throw new Error(`payment ${row.id} is ${row.outcome}, and not by a mark of yours: there is nothing to take back`);
    if (!undo && row.outcome !== "unknown") throw new Error(`payment ${row.id} is already ${row.outcome}: only one whose outcome is unknown can be marked${row.marked ? ". To take your mark back: payments mark <id> undo" : ""}`);
    const [key, entry] = outcomes.find((k) => (outcomes.get(k)?.payment?.base.id || rowId(k)) === row.id) || [];
    if (entry && (entry.state === "pending" || entry.state === "checking" || entry.state === "serving")) throw new Error(`payment ${row.id} is being settled at this moment: look again in a minute`);
    const payment = entry?.payment || payOf({ ...row });
    if (undo) {
      if (entry?.state === "used") throw new Error(`payment ${row.id} has bought its page since you marked it, so the mark stays`);
      const unproven = row.marked === "unproven";
      payment.unmarked();
      if (entry) { entry.lost = Boolean(entry.wasLost) && !unproven; entry.unproven = unproven; entry.end("unknown"); }
    } else {
      payment.marked(outcome === "settled");
      if (entry) {
        entry.wasLost = entry.lost;
        if (outcome === "settled") entry.end("settled"); else { entry.doubt = entry.lost = entry.unproven = false; entry.end("unsent"); }
      }
    }
    writeDown();
    return { ...payments.find(row.id) };
  };
  // The same stats for a page anyone can read: no user-agent text a visitor sent.
  tollbooth.publicStats = () => publicStats({ ...tollbooth.stats(), notices: [...(statsStore?.problem() ? ["The stats file has a problem: the gate's log says which."] : []), ...notices] });
  // What is wrong with the stats file, or "".
  tollbooth.statsFileProblem = () => statsStore?.problem() || "";
  // A sink that keeps the per-agent counts itself (kvStatsSink) answers with
  // them, summed across processes; any other sink's snapshot gets this
  // process's own tally.
  tollbooth.snapshot = async () => {
    const s = await sink.snapshot();
    return { ...withUncounted(s), agents: s && s.agents ? limitAgents(s.agents, topN) : tally.snapshot(topN), alert: alerts.state(), difficultyNow: difficultyNow(), observe, notices: allNotices() };
  };
  // Swallow flush errors, flush() is typically wired to ctx.waitUntil on the
  // edge; an unhandled rejection there pollutes logs without affecting the
  // already-sent response.
  tollbooth.flush = async () => {
    try { if (sink.flush) await sink.flush(); } catch { /* ignore */ }
    if (statsStore) statsStore.save();
  };
  /** Write the stats file a last time and let go of it, before another gate is
   *  started on the same file. (A process that exits does this by itself.) */
  tollbooth.close = async () => { await tollbooth.flush(); statsStore?.close(); };
  return tollbooth;
}

/** The reverse proxy (proxy.js), a handler for Express or a plain node:http
 *  server, mounted after the gate. In an Express app, `trust proxy` says which
 *  peers' X-Forwarded-* headers are believed. For WebSockets, pass its
 *  `upgrade` to your server: server.on("upgrade", proxy.upgrade). */
export function createProxy(upstream, opts = {}) {
  return proxyTo(upstream, { isTrusted: peerIsTrustedProxy, ...opts });
}

// Chain names the CLI accepts for TOLLBOOTH_NETWORK, to CAIP-2. A raw
// `eip155:<id>` passes through. USDC-settling EVM chains only: the middleware
// built below registers @x402/evm's exact scheme, whose default money parser
// knows USDC on these networks; anything else (USDG on Robinhood Chain,
// Solana, Stellar, Algorand) needs the library API with the matching scheme.
export const CLI_NETWORKS = {
  base: "eip155:8453", "base-sepolia": "eip155:84532", polygon: "eip155:137", arbitrum: "eip155:42161",
  optimism: "eip155:10", avalanche: "eip155:43114", celo: "eip155:42220", sei: "eip155:1329", monad: "eip155:143",
};

// The optional settlement packages, and the one command that installs them.
export const X402_PEERS = Object.freeze(["@x402/express", "@x402/core/server", "@x402/evm/exact/server"]);
export const X402_PEERS_INSTALL = "npm i @x402/express @x402/core @x402/evm";

const peerMissing = (e) => e?.code === "ERR_MODULE_NOT_FOUND" || e?.code === "MODULE_NOT_FOUND";

/** Load optional peer packages, all from one place: this package's own
 *  install tree when every one resolves there, else the folder the gate was
 *  started from. `npx agent402-tollbooth` runs a copy in npm's cache, which
 *  cannot see ./node_modules, so packages installed beside tollbooth.env are
 *  read from the working directory. Never one from each place: the x402
 *  packages hand objects to each other, and two copies of one do not match.
 *  Returns { from: "package" | "cwd", modules }; throws the first not-found
 *  error when neither place holds them all. */
export async function loadPeers(specs, { cwd = process.cwd() } = {}) {
  let missing = null;
  try {
    const modules = [];
    for (const spec of specs) modules.push(await import(spec));
    return { from: "package", modules };
  } catch (e) {
    if (!peerMissing(e)) throw e;
    missing = e;
  }
  try {
    const requireFromCwd = createRequire(join(cwd, "package.json"));
    return { from: "cwd", modules: specs.map((spec) => requireFromCwd(spec)) };
  } catch (e) {
    if (!peerMissing(e)) throw e;
    throw missing || e;
  }
}

/** Build a real @x402/express v2 middleware from env for the CLI, or null.
 *
 *  Before 0.8.0, TOLLBOOTH_PAYTO in CLI mode only ADVERTISED a quote: the gate
 *  had no verifier there, so every request that carried a payment was refused
 *  with a fresh 402 - a price nobody could pay, and the operator saw no error.
 *  With TOLLBOOTH_FACILITATOR_URL set as well, the CLI now constructs the
 *  standard @x402/express stack (verify -> proxy the request -> settle only on
 *  a <400 response, in the middleware's own order, exactly once) and hands it
 *  to createTollbooth({ x402 }), which also mints MPP challenges and accepts
 *  Authorization: Payment credentials by default - so `npx agent402-tollbooth`
 *  takes money over BOTH wires from env alone. @x402/* are optional peers
 *  (this package stays dependency-free otherwise); asking for settlement
 *  without them installed FAILS the start (fail closed: the operator believes
 *  they are charging).
 *
 *  Exported (with an injectable `env`) so the test can drive the same code the
 *  CLI runs, not a copy of it. */
export async function buildCliX402Middleware(env = process.env, { cwd = process.cwd() } = {}) {
  const payTo = env.TOLLBOOTH_PAYTO || "";
  const facilitatorUrl = env.TOLLBOOTH_FACILITATOR_URL || "";
  // Coinbase's facilitator (CDP) authenticates every verify/settle call with
  // a short-lived JWT signed by a CDP API key, so a static header cannot
  // reach it; @coinbase/x402's createFacilitatorConfig mints them. With the
  // two keys set the CLI settles through CDP (no fee is taken from the
  // payment; CDP's own free tier is 1,000 settlements a month, then $0.001
  // each), no URL needed. This is
  // the path a Coinbase Business account uses to get paid by agents.
  const cdpKeys = env.TOLLBOOTH_CDP_API_KEY_ID && env.TOLLBOOTH_CDP_API_KEY_SECRET;
  if (!payTo) return null;
  if (!facilitatorUrl && !cdpKeys) {
    cliWarnedUnsettled = true;
    console.warn("⚠ TOLLBOOTH_PAYTO is set without TOLLBOOTH_FACILITATOR_URL (or TOLLBOOTH_CDP_API_KEY_ID/SECRET): the 402 advertises a USDC quote but nothing here can verify or settle a payment, so every paid request is refused. Set TOLLBOOTH_FACILITATOR_URL (a public x402 facilitator that settles your network - keyless free tiers exist; https://x402.org/facilitator for base-sepolia) to actually charge, over x402 and MPP.");
    return null;
  }
  const asset = (env.TOLLBOOTH_ASSET || "USDC").toUpperCase();
  if (asset !== "USDC") {
    console.error(`✖ TOLLBOOTH_FACILITATOR_URL is set but TOLLBOOTH_ASSET is not USDC: the CLI's built-in settlement registers @x402/evm's exact USDC scheme only. For another token use the library API - createTollbooth({ x402: paymentMiddleware(...) }) with the scheme your facilitator settles - or set TOLLBOOTH_ASSET=USDC. Refusing to start rather than advertise a quote it cannot settle.`);
    process.exit(1);
  }
  const rawNet = String(env.TOLLBOOTH_NETWORK || "base").trim().toLowerCase();
  const network = /^eip155:\d+$/.test(rawNet) ? rawNet : CLI_NETWORKS[rawNet];
  if (!network) {
    console.error(`✖ TOLLBOOTH_NETWORK is not a chain the CLI can settle USDC on. Known: ${Object.keys(CLI_NETWORKS).join(", ")}, or a raw eip155:<chainId>. Refusing to start.`);
    process.exit(1);
  }
  let x402Express, HTTPFacilitatorClient, x402ResourceServer, ExactEvmScheme;
  try {
    const peers = await loadPeers(X402_PEERS, { cwd });
    x402Express = peers.modules[0];
    ({ HTTPFacilitatorClient, x402ResourceServer } = peers.modules[1]);
    ({ ExactEvmScheme } = peers.modules[2]);
  } catch (e) {
    console.error(`✖ TOLLBOOTH_FACILITATOR_URL or TOLLBOOTH_CDP_API_KEY_ID/SECRET is set, so this gate must settle x402 payments, but the x402 packages are not installed (${String(e?.message || e).slice(0, 120)}). Run this in ${cwd}, the folder you start the gate from, then start it again: ${X402_PEERS_INSTALL} . Refusing to start rather than advertise a quote it cannot settle.`);
    process.exit(1);
  }
  const { paymentMiddleware } = x402Express;
  // Optional facilitator auth headers, sent on /verify, /settle and /supported
  // alike (facilitators disagree on the header name, so the operator names it).
  let authHeaders = null;
  if (env.TOLLBOOTH_FACILITATOR_HEADERS) {
    try { authHeaders = JSON.parse(env.TOLLBOOTH_FACILITATOR_HEADERS); } catch { console.error("✖ TOLLBOOTH_FACILITATOR_HEADERS must be a JSON object of header name -> value. Refusing to start."); process.exit(1); }
  }
  let cdpConfig = null;
  if (cdpKeys) {
    if (facilitatorUrl || authHeaders) console.warn("⚠ TOLLBOOTH_CDP_API_KEY_ID/SECRET are set, so TOLLBOOTH_FACILITATOR_URL / TOLLBOOTH_FACILITATOR_HEADERS are ignored: settlement goes through Coinbase's facilitator.");
    let createFacilitatorConfig;
    try { ({ createFacilitatorConfig } = (await loadPeers(["@coinbase/x402"], { cwd })).modules[0]); } catch (e) {
      console.error(`✖ TOLLBOOTH_CDP_API_KEY_ID/SECRET are set, so this gate must settle through Coinbase's facilitator, but @coinbase/x402 is not installed (${String(e?.message || e).slice(0, 120)}). Run this in ${cwd}, the folder you start the gate from, then start it again: npm i @coinbase/x402`);
      process.exit(1);
    }
    cdpConfig = createFacilitatorConfig(env.TOLLBOOTH_CDP_API_KEY_ID, env.TOLLBOOTH_CDP_API_KEY_SECRET);
    // Prove the key can sign BEFORE claiming to settle: createFacilitatorConfig
    // validates nothing, and a key that cannot mint a JWT would otherwise boot
    // "settling via Coinbase CDP" and answer every paid request 500 (nobody
    // charged, every agent turned away). Minting one JWT is local, no network.
    try { await cdpConfig.createAuthHeaders(); } catch (e) {
      const why = String(e?.message || e).replace(env.TOLLBOOTH_CDP_API_KEY_SECRET, "<secret>").slice(0, 160);
      console.error(`✖ TOLLBOOTH_CDP_API_KEY_SECRET cannot sign a facilitator request (${why}). Check the CDP API key secret; nothing is being charged.`);
      process.exit(1);
    }
  }
  const verifyLimit = Number(env.TOLLBOOTH_VERIFY_TIMEOUT_MS) || VERIFY_TIMEOUT_DEFAULT_MS;
  const client = new HTTPFacilitatorClient(cdpConfig || {
    url: facilitatorUrl,
    ...(authHeaders ? { createAuthHeaders: async () => ({ verify: authHeaders, settle: authHeaders, supported: authHeaders }) } : {}),
  });
  const resourceServer = new x402ResourceServer(client).register(network, new ExactEvmScheme());
  const price = env.TOLLBOOTH_PRICE || "$0.001";
  const routes = {
    // Every method, every path (the proxy forwards them all); no verb prefix
    // means "*" in @x402/core's matcher. Never a bazaar extension on a wildcard.
    "/*": { accepts: [{ scheme: "exact", network, price, payTo }], description: "agent402-tollbooth: paid access for automated clients", mimeType: "application/json" },
  };
  // The facilitator's /supported list is read in the background, never waited
  // for: the site behind this gate is up as soon as the port is bound, whether
  // that service answers or not. Until it has answered once, a client with no
  // payment gets the 402 with its proof-of-work and a payment gets the 503,
  // not charged; each payment attempt asks again. A facilitator that does not
  // settle "exact" on this network (x402.org's settles testnets only, for
  // example) is said once in one line naming both, and the gate serves on:
  // stopping would take the site down with it. Older @x402/express releases
  // without these exports keep the library's own start-up check.
  const x = x402Express;
  if (typeof x.paymentMiddlewareFromHTTPServer !== "function" || typeof x.x402HTTPResourceServer !== "function") return paymentMiddleware(routes, resourceServer);
  const where = cdpConfig ? "Coinbase's facilitator" : facilitatorUrl;
  let ready = null, asking = null, refusedAt = 0, saidMismatch = false, saidDown = false;
  const ask = () => {
    if (asking) return asking;
    if (refusedAt && Date.now() - refusedAt < 60_000) return Promise.reject(new Error(`${where} does not settle this network`));
    const httpServer = new x.x402HTTPResourceServer(resourceServer, routes);
    asking = withTimeLimit(Promise.resolve().then(() => httpServer.initialize()), verifyLimit).then((r) => {
      if (r.timedOut) throw new Error(`no answer in ${verifyLimit} ms`);
      if (saidDown || saidMismatch) console.warn(`[agent402-tollbooth] ${where} answered: taking x402 payments on ${rawNet}`);
      // Initialized here, so the middleware does not repeat the check.
      ready = x.paymentMiddlewareFromHTTPServer(httpServer, undefined, undefined, false);
    }).catch((e) => {
      if (isFatalSettleConfigError(e)) {
        refusedAt = Date.now();
        const why = String(e?.message || e).split("\n").map((l) => l.trim()).filter(Boolean).slice(-1)[0]?.replace(/^-\s*/, "") || "";
        if (!saidMismatch) console.error(`✖ ${where} does not settle "exact" payments on ${rawNet} (${network})${why ? `: ${why.slice(0, 200)}` : ""}. Point TOLLBOOTH_FACILITATOR_URL at a facilitator that settles ${rawNet}, or set TOLLBOOTH_NETWORK to a network it settles (https://x402.org/facilitator settles base-sepolia for a dry run). The site stays up and people are served; NO PAYMENT CAN BE TAKEN until this is fixed.`);
        saidMismatch = true;
        gateNotice.current = `No payment can be taken: ${where} does not settle payments on ${rawNet}. Change TOLLBOOTH_FACILITATOR_URL or TOLLBOOTH_NETWORK.`;
      } else if (!saidDown) {
        saidDown = true;
        const cause = e?.cause?.message ? `${e.message} ${e.cause.message}` : String(e?.message || e);
        console.warn(`⚠ Could not read the networks ${where} settles (${cause.split("\n")[0].slice(0, 160)}). The gate serves the site either way, and the next paid request asks again.`);
      }
      throw e;
    }).finally(() => { asking = null; });
    asking.catch(() => {});
    return asking;
  };
  const gateNotice = { current: "" };
  const settle = async (req, res, next) => {
    if (!ready) await ask();
    return ready(req, res, next);
  };
  settle.notice = () => (ready ? "" : gateNotice.current);
  settle.start = ask;
  ask();
  return settle;
}

/** True for an x402 start-up error that no retry fixes: the facilitator does
 *  not support the configured scheme and network. */
function isFatalSettleConfigError(e) {
  const name = e?.name || e?.constructor?.name || "";
  return name === "RouteConfigurationError" || name === "FacilitatorCapabilityError";
}

/** Whether `upstream` is the address this gate itself listens on. */
function leadsHere(upstream, port) {
  const u = new URL(upstream);
  if (!port || Number(u.port || (u.protocol === "https:" ? 443 : 80)) !== port) return false;
  const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h === "::1" || h === "::" || h === "0.0.0.0" || h.startsWith("127.") || h === hostname().toLowerCase()) return true;
  return Object.values(networkInterfaces()).flat().some((a) => a?.address?.toLowerCase() === h);
}

async function startCli() {
  // A setting name the gate does not read is refused before anything starts:
  // TOLLBOOTH_OBSERV=true would otherwise start a gate that charges.
  if (!allowUnknownEnv(process.env)) {
    const unknown = unknownEnv(process.env);
    if (unknown.length) {
      console.error(`✖ unknown setting${unknown.length > 1 ? "s" : ""}: ${describeUnknown(unknown, KNOWN_ENV)}. The gate reads no setting by ${unknown.length > 1 ? "those names" : "that name"} (npx agent402-tollbooth --help lists the main ones, REFERENCE.md all of them). Refusing to start. To start anyway, set TOLLBOOTH_ALLOW_UNKNOWN=true.`);
      process.exit(1);
    }
  }
  // Spaces around a value are not part of it.
  for (const name of ["UPSTREAM", "RESOURCE_BASE", "PAYTO", "PRICE", "NETWORK", "ASSET", "MODE", "FACILITATOR_URL", "TEMPO_RECIPIENT"]) if (process.env[`TOLLBOOTH_${name}`]) process.env[`TOLLBOOTH_${name}`] = process.env[`TOLLBOOTH_${name}`].trim();
  // A value the gate cannot use refuses the start, every one of them named.
  const wrong = valueProblems(process.env);
  if (wrong.length) {
    for (const w of wrong) console.error(`✖ ${w}`);
    console.error("Refusing to start.");
    process.exit(1);
  }
  // A setting set to nothing is named, with what the gate does instead, and
  // from here on it is not set.
  const blanks = blankNote(process.env, "cli");
  if (blanks) console.warn(`⚠ ${blanks}`);
  saidBlank = true;
  for (const name of KNOWN_ENV) if (name !== "TOLLBOOTH_OBSERVE" && isBlank(process.env[name])) delete process.env[name];
  const upstream = process.env.TOLLBOOTH_UPSTREAM;
  // PORT=0 asks the OS for a free port (the banner prints the bound one); only
  // an unset PORT is 4021.
  const rawPort = String(process.env.PORT ?? "").trim();
  const port = rawPort !== "" ? Number(rawPort) : 4021;
  const _secret = process.env.TOLLBOOTH_SECRET;
  if (!_secret) {
    console.warn("⚠ TOLLBOOTH_SECRET not set: proof-of-work tokens use a random per-process secret: they won't survive a restart and will be rejected across multiple workers/instances. Set a stable TOLLBOOTH_SECRET in production.");
  } else if (/^change-me/i.test(_secret) || _secret === "change-me-to-a-long-random-string") {
    // FATAL, not a warning. The placeholder is published in our own deploy
    // template, so anyone can read it, mint a token with difficulty 0 and walk
    // through the gate without doing any work - the operator believes they are
    // charging while everything is free. A warning scrolls past in a container
    // log; refusing to start cannot be missed, and it fails CLOSED.
    console.error("✖ TOLLBOOTH_SECRET is the public placeholder from the deploy template. It is readable by anyone, so proof-of-work tokens can be forged and your gate bypassed for free. Refusing to start. Generate a real secret: openssl rand -hex 32");
    process.exit(1);
  }
  // A stable secret makes one solved token verifiable by EVERY process sharing
  // it, and the single-use record defaults to this process's memory, so behind a
  // load balancer, or under `cluster`, one solve buys a free request per process
  // for the token's lifetime. TOLLBOOTH_REPLAY_SQLITE points every process at one
  // claim table and closes that. Opt-in, because a single-process proxy (the
  // common case for this CLI) needs no file and no extra dependency.
  let replayStore;
  const replayPath = process.env.TOLLBOOTH_REPLAY_SQLITE;
  if (replayPath) {
    const { sqliteReplayStore } = await import("./replay.js");
    // node:sqlite is built in (Node 22.5+); better-sqlite3 covers older Node and
    // is what many operators already have installed. Neither is a dependency of
    // this package: the store is opt-in, so its driver is too.
    // Loading a driver and opening the file fail for different reasons, and
    // the refusal names the right one: a file the process cannot open
    // (EACCES, a missing folder) is a path problem, not a missing driver.
    let open = null;
    try {
      const { DatabaseSync } = await import("node:sqlite");
      open = (f) => new DatabaseSync(f);
    } catch {
      try {
        const { default: Database } = await import("better-sqlite3");
        open = (f) => new Database(f);
      } catch { open = null; }
    }
    if (!open) {
      // The operator asked for a shared store; starting without one would leave
      // the replay hole open while the config says it is closed. Fail closed.
      console.error(`✖ TOLLBOOTH_REPLAY_SQLITE was set but no SQLite driver could be loaded. Run Node 22.5+ (built-in node:sqlite) or install better-sqlite3. Refusing to start.`);
      process.exit(1);
    }
    let db;
    try { db = open(replayPath); } catch (e) {
      const code = e?.code || e?.errcode || "";
      const why = String(e?.message || e).split("\n")[0].replaceAll(replayPath, "the file").slice(0, 200);
      console.error(`✖ TOLLBOOTH_REPLAY_SQLITE could not be opened (${why}${code && !why.includes(String(code)) ? `, ${code}` : ""}). Check that the folder exists and that this process can read and write it and the file. Refusing to start.`);
      process.exit(1);
    }
    try {
      // busy_timeout matters more than it looks: a claim that hits SQLITE_BUSY
      // throws, pow.js fails closed on a throw, and the refusal lands on a
      // crawler that did the work. WAL is best-effort because converting a
      // brand-new file needs an exclusive lock a sibling worker may hold
      // (measured: 2 of 160 simultaneous boots lost that lock); the winner writes
      // the mode into the file, so the losers inherit it and nothing is lost.
      db.exec("PRAGMA busy_timeout = 5000");
      try { db.exec("PRAGMA journal_mode = WAL"); } catch { /* a sibling worker is setting it */ }
      replayStore = sqliteReplayStore(db);
    } catch (e) {
      // Not retried: the failure this actually produces is a permanently broken
      // file (for example an orphaned -wal/-shm left beside a deleted database),
      // which no number of attempts clears. Refuse to start rather than serve
      // with per-process-only replay protection while the config claims otherwise.
      console.error(`✖ TOLLBOOTH_REPLAY_SQLITE could not be initialized: ${String(e.message).replaceAll(replayPath, "the file")}. If a stale -wal / -shm pair of that file is present without its database, remove them. Refusing to start.`);
      process.exit(1);
    }
    console.log(`shared proof-of-work replay store: sqlite ${replayPath}`);
  } else if (_secret && String(process.env.TOLLBOOTH_REPLAY_STORE || "").trim().toLowerCase() !== MEMORY_REPLAY) {
    // Said here in the proxy's words, so the gate below does not say it again.
    warnedProcessReplay = true;
    console.warn("⚠ No shared proof-of-work replay store (TOLLBOOTH_REPLAY_SQLITE unset): solved tokens are single-use PER PROCESS only. Fine for one process; behind a load balancer or under `cluster`, one solve is redeemable once per process within its 5-minute TTL. Several processes: set TOLLBOOTH_REPLAY_SQLITE=<path> to one file they all open. One process: set TOLLBOOTH_REPLAY_STORE=memory and this line is not printed.");
  }
  // Who pays, from settings (TOLLBOOTH_CHARGE_AGENTS, TOLLBOOTH_FREE_AGENTS):
  // a list that cannot be read refuses the start, with the entry named.
  let cliChargeAgents = [];
  try {
    presetAgents(process.env.TOLLBOOTH_PRESET);
    cliChargeAgents = parseChargeList(process.env.TOLLBOOTH_CHARGE_AGENTS, "TOLLBOOTH_CHARGE_AGENTS", { knownFree: readBool(process.env.TOLLBOOTH_CHARGE_KNOWN_FREE, "TOLLBOOTH_CHARGE_KNOWN_FREE") });
    parseAgentList(process.env.TOLLBOOTH_FREE_AGENTS, "TOLLBOOTH_FREE_AGENTS");
    parseFreePaths(process.env.TOLLBOOTH_FREE_PATHS, "TOLLBOOTH_FREE_PATHS");
    // An on/off setting that is no on or off word refuses the start.
    for (const name of ["TOLLBOOTH_OBSERVE", "TOLLBOOTH_PAYMENT_REQUIRED", "TOLLBOOTH_ADAPTIVE"]) readBool(process.env[name], name);
  } catch (e) {
    console.error(`✖ ${e?.message || e} Refusing to start.`);
    process.exit(1);
  }
  // The owner's own page for a site that does not answer, read once.
  let errorPage = "";
  if (process.env.TOLLBOOTH_ERROR_PAGE) {
    const file = process.env.TOLLBOOTH_ERROR_PAGE.trim();
    try {
      errorPage = readFileSync(file, "utf8");
      if (!errorPage.trim() || errorPage.length > 2_000_000) throw new Error(errorPage.trim() ? "it is larger than 2 MB" : "it is empty");
    } catch (e) {
      console.error(`✖ TOLLBOOTH_ERROR_PAGE could not be used (${e?.code || e?.message || e}). Refusing to start.`);
      process.exit(1);
    }
  }
  const { default: express } = await import("express");
  const app = express();
  app.disable("x-powered-by"); // the site's own headers are the ones a visitor sees
  // The proxies in front whose X-Forwarded-* headers are true, by address.
  const trusted = readTrustProxy(process.env.TOLLBOOTH_TRUST_PROXY, "TOLLBOOTH_TRUST_PROXY");
  if (trusted.length) app.set("trust proxy", trusted);
  if (upstream && leadsHere(upstream, port)) {
    console.error(`✖ TOLLBOOTH_UPSTREAM is this gate's own address (PORT ${port}), so every request would go round in a circle. Point it at your site, on its own port. Refusing to start.`);
    process.exit(1);
  }
  const x402mw = await buildCliX402Middleware();
  // Listing (init.js): a discovery document at /.well-known/x402 naming
  // TOLLBOOTH_LIST_PATHS at the gate's own price, served only while the gate
  // settles, and an x402 index's paywall probe and router are charged like any
  // other agent, so the listed price is the one a buyer is asked.
  const { discoveryDocument, DISCOVERY_PATH, LISTING_AGENT_TOKENS } = await import("./init.js");
  const listPaths = String(process.env.TOLLBOOTH_LIST_PATHS || "").split(",").map((s) => s.trim()).filter((p) => p.startsWith("/") && p !== "/");
  const listed = listPaths.length > 0 && !!x402mw;
  if (listPaths.length && !x402mw) console.warn(`⚠ TOLLBOOTH_LIST_PATHS is set but this gate does not settle payments (set TOLLBOOTH_PAYTO and TOLLBOOTH_FACILITATOR_URL), so ${DISCOVERY_PATH} is not served and the site is not listable.`);
  // The public address of the site. Without one the 402 names the address
  // each request arrived at (its Host header). It is never the upstream's
  // address: that is the origin behind this gate, and no client is told it.
  const publicBase = String(process.env.TOLLBOOTH_RESOURCE_BASE || "").trim();
  if (upstream && !publicBase) {
    console.warn("⚠ TOLLBOOTH_RESOURCE_BASE is not set (init --public-url): the 402 names the address each request arrives at, taken from its Host header. Behind a CDN or a proxy that rewrites Host, set it to the public address of the site, e.g. TOLLBOOTH_RESOURCE_BASE=https://your-site.example, so quotes and proof-of-work tokens name that address.");
  }
  const gate = createTollbooth({ resourceBaseUrl: publicBase, replayStore, ...(x402mw ? { x402: x402mw } : {}), ...(listed ? { chargeAgents: [...cliChargeAgents, ...LISTING_AGENT_TOKENS] } : {}) });
  if (listed) {
    app.get(DISCOVERY_PATH, (req, res) => {
      // The published origin is the operator's configured base. Without one,
      // the document names the host this request reached; that copy is the
      // caller's own view, so a shared cache never keeps it (no-store).
      const configured = String(process.env.TOLLBOOTH_RESOURCE_BASE || "").trim();
      const base = configured || `${req.protocol}://${String(req.headers.host || "").toLowerCase()}`;
      res.set("Cache-Control", configured ? "public, max-age=300" : "no-store");
      if (!configured) res.set("Vary", "Host");
      res.json(discoveryDocument({ base, paths: listPaths, price: process.env.TOLLBOOTH_PRICE || "$0.001", network: process.env.TOLLBOOTH_NETWORK || "base", payTo: process.env.TOLLBOOTH_PAYTO, asset: (process.env.TOLLBOOTH_ASSET || "USDC").toUpperCase() }));
    });
  }
  // Operator analytics, aggregate counts only (no per-request data), mounted
  // before the gate so they're always reachable and never themselves charged.
  // Two opt-in admin tokens (legacy `TOLLBOOTH_STATS_TOKEN` covers /stats only;
  // `TOLLBOOTH_ADMIN_TOKEN` covers both the HTML dashboard AND /stats). If
  // neither is set the surfaces remain public (aggregate counts only, current
  // behavior) so existing deploys don't break. Comparison is timing-safe.
  const { dashboardHtml } = await import("./dashboard.js");
  const { createAdminAuth, tooMany, loginPageHtml, LOGIN_PATH, LOGOUT_PATH } = await import("./admin-auth.js");
  const ADMIN_TOKEN = process.env.TOLLBOOTH_ADMIN_TOKEN || "";
  const STATS_TOKEN = process.env.TOLLBOOTH_STATS_TOKEN || "";
  if (!ADMIN_TOKEN) {
    console.warn(`⚠ TOLLBOOTH_ADMIN_TOKEN not set: the /__tollbooth analytics dashboard is ${STATS_TOKEN ? "behind TOLLBOOTH_STATS_TOKEN" : "publicly reachable (aggregate counts by group only: no per-request or payer data, and no user-agent text a visitor sent; the list of unmatched user-agents is shown only with a token)"}. Set TOLLBOOTH_ADMIN_TOKEN to make it private.`);
  }
  // Two ways in (admin-auth.js): a header for scripts (Authorization: Bearer
  // <token>, or X-Admin-Token), and a sign-in form for a browser that sets a
  // one-hour session cookie. The token is never read from a URL.
  const onHeldUp = (from) => console.warn(`⚠ Five wrong dashboard tokens in a minute from ${from || "one address"}: no token from there is read until the minute is over${trusted.length ? "." : ", yours included if you come from the same address. Behind a proxy everyone does: name it in TOLLBOOTH_TRUST_PROXY, and each visitor is told apart."}`);
  const auth = createAdminAuth({ admin: ADMIN_TOKEN, stats: STATS_TOKEN, onHeldUp });
  const headerOf = (req) => (name) => { const v = req.headers[name]; return Array.isArray(v) ? v.join(", ") : (v || ""); };
  const publicIsHttps = /^https:/i.test(publicBase);
  // Only ever ADDS the cookie's Secure mark, so a forged header gains nothing.
  const overHttps = (req) => Boolean(req.socket?.encrypted) || publicIsHttps || String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase() === "https";
  const privateHeaders = (res) => { res.setHeader("Cache-Control", "no-store"); res.setHeader("Referrer-Policy", "no-referrer"); res.setHeader("X-Frame-Options", "DENY"); res.setHeader("X-Content-Type-Options", "nosniff"); };
  const client = (req) => (trusted.length ? req.ip : "") || req.socket?.remoteAddress || "";
  const refuse = (req, res, retryAfter = 0) => {
    privateHeaders(res);
    if (retryAfter > 0) { res.setHeader("Retry-After", String(retryAfter)); return res.status(429).type("text/plain").send(tooMany(retryAfter)); }
    if (/text\/html/i.test(String(req.headers.accept || ""))) {
      const inUrl = /[?&]token=/.test(String(req.originalUrl || ""));
      return res.status(401).type("html").send(loginPageHtml(inUrl ? "A token in the address is not read. Enter it here." : ""));
    }
    res.setHeader("WWW-Authenticate", 'Bearer realm="tollbooth"');
    return res.status(401).type("text/plain").send("Unauthorized");
  };
  app.get("/__tollbooth", async (req, res) => {
    const who = await auth.authorize(headerOf(req), client(req));
    if (auth.enabled && !auth.allows(who.scope, auth.adminSet ? "admin" : "stats")) return refuse(req, res, who.retryAfter);
    privateHeaders(res);
    res.type("html").send(dashboardHtml({ signedIn: auth.enabled }));
  });
  app.get("/__tollbooth/stats", async (req, res) => {
    // Either ADMIN_TOKEN or STATS_TOKEN unlocks /stats; either being set turns
    // the endpoint from public to gated, and the presented value must match
    // ONE of the configured tokens. With neither set the endpoint is public
    // and answers counts by group only: the unmatched user-agent rows are
    // text visitors sent, and are shown only behind a token.
    const who = await auth.authorize(headerOf(req), client(req));
    if (auth.enabled && !auth.allows(who.scope, "stats")) return refuse(req, res, who.retryAfter);
    privateHeaders(res);
    const s = auth.enabled ? gate.stats() : gate.publicStats();
    const notice = x402mw?.notice?.();
    if (notice) s.notices = [notice, ...s.notices];
    if (auth.enabled) s.payments = gate.payments(100); else s.paymentsHidden = true;
    res.json(s);
  });
  // The record of payments for `agent402-tollbooth payments`, and the owner's
  // word on one of them. Only with the admin token, in a header: a browser's
  // session does not reach it, so no page can.
  const { PAYMENTS_PATH } = await import("./payments-cli.js");
  const owner = async (req, res) => {
    privateHeaders(res);
    const who = await auth.authorize((name) => (name === "cookie" ? "" : headerOf(req)(name)), client(req));
    if (auth.adminSet && who.scope === "admin") return true;
    if (who.retryAfter) res.setHeader("Retry-After", String(who.retryAfter));
    res.status(who.retryAfter ? 429 : 401).json({ error: auth.adminSet ? "Send the header Authorization: Bearer with TOLLBOOTH_ADMIN_TOKEN." : "Set TOLLBOOTH_ADMIN_TOKEN to use this." });
    return false;
  };
  app.get(PAYMENTS_PATH, async (req, res) => { if (await owner(req, res)) res.json({ payments: gate.payments(5000) }); });
  app.post(PAYMENTS_PATH, express.json({ limit: "4kb" }), async (req, res) => {
    if (!(await owner(req, res))) return;
    try {
      const marked = gate.markPayment(req.body?.id, req.body?.outcome);
      console.log(`payment ${marked.id} marked ${marked.outcome} by the owner`);
      res.json({ marked });
    } catch (e) { res.status(409).json({ error: String(e?.message || e) }); }
  });
  app.post(LOGIN_PATH, (req, res) => {
    // The form body, read here with a small cap (no body parser is mounted).
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (c) => { size += c.length; if (size > auth.bodyMax) { over = true; return; } chunks.push(c); });
    req.on("error", () => { if (!res.headersSent) res.status(400).end(); });
    req.on("end", async () => {
      const r = await auth.login({
        body: over ? "x".repeat(auth.bodyMax + 1) : Buffer.concat(chunks).toString("utf8"),
        client: client(req),
        secure: overHttps(req),
        origin: String(req.headers.origin || ""),
        host: String(req.headers.host || ""),
        contentType: String(req.headers["content-type"] || ""),
      }).catch(() => ({ status: 400, note: "That request could not be read." }));
      privateHeaders(res);
      if (r.status === 303) { res.setHeader("Set-Cookie", r.cookie); return res.redirect(303, "/__tollbooth"); }
      if (r.status === 404) return res.status(404).type("text/plain").send("Not Found");
      if (r.retryAfter) res.setHeader("Retry-After", String(r.retryAfter));
      res.status(r.status).type("html").send(loginPageHtml(r.note));
    });
  });
  app.post(LOGOUT_PATH, (req, res) => {
    privateHeaders(res);
    res.setHeader("Set-Cookie", auth.logoutCookie({ secure: overHttps(req) }));
    res.redirect(303, "/__tollbooth");
  });
  if (upstream && !publicBase && !trusted.length) {
    // A proxy in front that ends TLS, and nothing here that says so: a site
    // that sends http visitors to https would send them round for ever.
    let said = false;
    app.use((req, _res, next) => {
      if (!said && /^https/i.test(String(req.headers["x-forwarded-proto"] || ""))) {
        said = true;
        console.warn("⚠ A proxy in front says visitors use https (X-Forwarded-Proto), and this gate has no setting that lets it believe that, so the site is told http. If the site sends http visitors to https, they go round in a circle. Set TOLLBOOTH_RESOURCE_BASE to the site's public https address, or name the proxy in TOLLBOOTH_TRUST_PROXY.");
      }
      next();
    });
  }
  app.use(gate);
  if (!upstream) {
    const bare = "No site is behind this gate: TOLLBOOTH_UPSTREAM is not set, so every visitor, people included, gets a line of JSON and not a web page. Set TOLLBOOTH_UPSTREAM to your site's address, for example http://localhost:3000.";
    console.warn(`⚠ ${bare.toUpperCase().slice(0, 28)}${bare.slice(28)}`);
    gate.notices.push(bare);
  }
  const proxy = upstream ? createProxy(upstream, { publicUrl: publicBase, upstreamHost: String(process.env.TOLLBOOTH_UPSTREAM_HOST || "").trim().toLowerCase() || "auto", maxBody: Number(process.env.TOLLBOOTH_MAX_BODY_BYTES) || 0, errorPage }) : null;
  if (proxy) {
    app.use(proxy);
  } else {
    app.use((_req, res) => res.json({ ok: true, note: "Bare tollbooth gate (no TOLLBOOTH_UPSTREAM set). This answer means the request passed the gate (free, paid or solved); it is not a verifier response." }));
  }
  // "listening" is printed once the port is bound, never before: Express calls
  // a listen callback for an error too, so the event is what is read here.
  let bound = false;
  // WebSockets are relayed to the site, not gated. An Upgrade header that asks
  // for anything else is an ordinary request, which only a Node with
  // shouldUpgradeCallback can tell apart.
  const relays = Boolean(proxy) && canRelayWebSockets();
  const server = createServer({ maxHeaderSize: MAX_HEADER_BYTES, ...(relays ? { shouldUpgradeCallback: isWebSocketRequest } : {}) }, app);
  server.requestTimeout = 0; // a long upload is not cut; one that stands still is (proxy.js)
  const relayed = new Set();
  if (relays) server.on("upgrade", (req, socket, head) => { relayed.add(socket); socket.once("close", () => relayed.delete(socket)); proxy.upgrade(req, socket, head); });
  server.listen(port, () => {
    bound = true;
    // The banner names what this gate does: the rails it takes, MPP only when
    // a challenge is minted on this network, and "observing" when it charges nothing.
    const assetName = process.env.TOLLBOOTH_ASSET || "USDC";
    const netName = String(process.env.TOLLBOOTH_NETWORK || "base").trim().toLowerCase();
    const chainId = Number((/^eip155:(\d+)$/.exec(CLI_NETWORKS[netName] || netName) || [])[1]);
    const mppHere = gate.rails.mpp && (gate.rails.mppNetworks === "all" || (Array.isArray(gate.rails.mppNetworks) && gate.rails.mppNetworks.includes(chainId)));
    const paidLabel = x402mw ? `${mppHere ? "x402 + MPP" : "x402"} (${assetName}, settling via ${process.env.TOLLBOOTH_CDP_API_KEY_ID && process.env.TOLLBOOTH_CDP_API_KEY_SECRET ? "Coinbase CDP" : process.env.TOLLBOOTH_FACILITATOR_URL})` : (process.env.TOLLBOOTH_PAYTO ? `x402 quote only (${assetName}, NOT settling - set TOLLBOOTH_FACILITATOR_URL)` : "");
    const rails = [gate.rails.pow ? "proof-of-work" : "", paidLabel, gate.rails.tempo ? "MPP on Tempo" : ""].filter(Boolean).join(" + ")
      || "nothing (no payment method and no proof-of-work: a charged client has no way through)";
    // The BOUND port, so PORT=0 (let the OS pick) prints something a caller can use.
    const boundPort = server.address()?.port ?? port;
    const who = whoPays(gate.mode);
    if (gate.observe) console.log(`agent402-tollbooth listening on :${boundPort}, observing only (TOLLBOOTH_OBSERVE${observeUnclear(process.env) ? " is empty" : "=true"}): every request is served and no 402 is sent. With observe off it would charge ${who} via ${rails}`);
    else console.log(`agent402-tollbooth listening on :${boundPort}, charging ${who} via ${rails}`);
    if (process.env.TOLLBOOTH_PAYTO) console.log(`  price: $${String(process.env.TOLLBOOTH_PRICE || "$0.001").replace("$", "")} per request, paid to ${process.env.TOLLBOOTH_PAYTO} on ${netName}${netName === "base-sepolia" || netName === "eip155:84532" ? " (test money: Base Sepolia is a test network)" : ""}`);
    if (gate.rails.tempo) console.log(`  on Tempo: paid to ${process.env.TOLLBOOTH_TEMPO_RECIPIENT || process.env.TOLLBOOTH_PAYTO}`);
    if (x402mw && gate.rails.mpp && !mppHere) console.log(`  MPP: no challenge is sent on ${netName} (TOLLBOOTH_MPP_NETWORKS lists the chains an MPP challenge is minted for; default Base and Celo)`);
    if (gate.paymentRequired) console.log("  payment required: no proof-of-work is offered (TOLLBOOTH_PAYMENT_REQUIRED=true)");
    if (process.env.TOLLBOOTH_STATS_FILE) console.log(gate.statsFileProblem() ? `  counts: see the warning about ${process.env.TOLLBOOTH_STATS_FILE} above` : `  counts kept in ${process.env.TOLLBOOTH_STATS_FILE}`);
    else if (x402mw || gate.rails.tempo) console.warn("⚠ TOLLBOOTH_STATS_FILE is not set: the record of payments is lost at a restart, and with it what is known of a payment whose answer had not come yet. Set it to a file that outlives the process, for example TOLLBOOTH_STATS_FILE=/var/lib/tollbooth/stats.json.");
    if (upstream) console.log(`  proxying → ${upstream}${relays ? "" : " (WebSockets are not relayed on this Node version: use 22.21, 24.9 or later)"}`);
    const people = whoIsWho({ charges: (headers) => gate.shouldCharge({ method: "GET", url: "/a-page", headers }), agents: { ...gate.agents, charged: gate.agents.charged.filter((a) => !listed || !LISTING_AGENT_TOKENS.includes(a)) } });
    console.log(`  who ${gate.observe ? "would pay" : "pays"}: ${people.pays}`);
    console.log(`  who is free: ${people.free}`);
    if (listed) console.log(`  listing ${listPaths.join(", ")} at ${DISCOVERY_PATH} (the index's own checkers, ${LISTING_AGENT_TOKENS.join(" and ")}, are charged like any agent)`);
  });
  // The sitemaps the site's robots.txt names are free too, unless the owner
  // gave a list of free paths. Read in the background: at start, then hourly,
  // and again after a minute when the site did not answer.
  if (upstream && !process.env.TOLLBOOTH_FREE_PATHS) {
    const { readRobots } = await import("./init.js");
    const learn = async () => {
      const read = await readRobots(upstream, { userAgent: "agent402-tollbooth" });
      if (!read.error) gate.freeSitemaps(read.text);
      setTimeout(learn, read.error ? 60_000 : 3_600_000).unref();
    };
    learn();
  }
  // Evidence for a process that leaves without being told to. Four times
  // (2026-08-19, 08-22, 08-26, 08-27; CI only, never locally) the CLI printed the
  // banner above and then exited 0 with no signal and no --trace-exit stack: the
  // event loop drained under a LISTENING server, which should be impossible while
  // the handle is ref'd. `beforeExit` is the one hook that fires exactly then;
  // naming the live handles and the server's own state at that instant is the
  // record every earlier occurrence lacked. Costs nothing in a healthy process
  // (it never fires while the server listens).
  server.on("close", () => console.error("[agent402-tollbooth] http server closed"));
  server.on("error", (e) => {
    if (bound) return console.error(`[agent402-tollbooth] http server error: ${e?.code || ""} ${e?.message || e}`);
    const why = e?.code === "EADDRINUSE" ? "another program is already using that port. Stop it, or set PORT to a free one (PORT=0 picks one)"
      : e?.code === "EACCES" ? "this user may not use that port. Set PORT to one above 1023" : String(e?.message || e);
    console.error(`✖ could not listen on port ${port}: ${why}. Nothing was started.`);
    process.exit(1);
  });
  // A clean stop on SIGTERM or SIGINT (a container stop, Ctrl-C): stop
  // accepting connections, let the requests in flight finish (a paid request
  // settles only after its answer, so cutting one drops a payment the buyer
  // signed), then exit 0. A request still running after
  // TOLLBOOTH_SHUTDOWN_GRACE_MS (default 10000, at most 120000) is cut and the
  // exit code is 1. A second signal during the wait exits at once.
  const rawGrace = Number(setting("TOLLBOOTH_SHUTDOWN_GRACE_MS") ?? NaN);
  const graceMs = Number.isFinite(rawGrace) && rawGrace >= 0 ? Math.min(rawGrace, 120_000) : 10_000;
  let stopping = false;
  const stop = (signal) => {
    if (stopping) { console.error(`[agent402-tollbooth] ${signal} again: exiting now`); process.exit(1); }
    stopping = true;
    console.error(`[agent402-tollbooth] ${signal}: no new connections; waiting up to ${graceMs} ms for requests in flight`);
    const cut = setTimeout(() => {
      console.error(`[agent402-tollbooth] requests still running after ${graceMs} ms: closing them`);
      server.closeAllConnections?.();
      process.exit(1);
    }, graceMs);
    server.close(() => { clearTimeout(cut); console.error("[agent402-tollbooth] stopped cleanly"); process.exit(0); });
    // A keep-alive socket goes idle when its last answer is sent: close it
    // then, rather than waiting out the client's keep-alive.
    server.closeIdleConnections?.();
    for (const socket of relayed) socket.destroy();
    setInterval(() => server.closeIdleConnections?.(), 100).unref();
  };
  process.on("SIGTERM", () => stop("SIGTERM"));
  process.on("SIGINT", () => stop("SIGINT"));
  process.on("beforeExit", (code) => {
    let active = "?";
    try { active = JSON.stringify(process.getActiveResourcesInfo()); } catch { /* older node */ }
    console.error(`[agent402-tollbooth] event loop drained (exit code ${code}) while listening=${server.listening} address=${JSON.stringify(server.address())} active=${active}`);
  });
}

// THE BIN SYMLINK. npm links the bin as `.bin/agent402-tollbooth`, so argv[1]
// is the SYMLINK path while import.meta.url is the realpath - they never match,
// and the documented install path (`npx agent402-tollbooth`) started nothing at
// all while `node index.js` worked fine. Exactly the defect found and fixed in
// agent402-model-provider 0.1.2; it survived here because every test invokes
// index.js by path, which is the one way to call it that cannot see the bug.
// Compare the REALPATH, the way openclaw/cli.js does.
function invokedDirectly() {
  try { return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href; } catch { return false; }
}
const CLI_USAGE = `Usage: agent402-tollbooth [--config <file>] [--observe] [--payment-required]
                          [--preset <training|training+search|all>]
                          [--charge-agents <a,b>] [--charge-known-free] [--free-agents <a,b>]
                          [--free-paths </a,/b/*|off>] [--help] [--version]
       agent402-tollbooth init [--upstream <url>] [--public-url <url>] [--payto <0x...> --facilitator <url>]
                               [--price <$0.001>] [--network <base>] [--mode <bots>] [--port <4021>]
                               [--observe] [--payment-required]
                               [--preset <training|training+search|all>] [--charge-agents <a,b>] [--free-agents <a,b>]
                               [--charge-known-free] [--free-paths </a,/b/*|off>] [--stats-file <path|off>] [--no-robots-check]
                               [--list </path,...>] [--out <tollbooth.env>] [--force]
       agent402-tollbooth payments [--unknown] [--config <file>] [--url <gate>]
       agent402-tollbooth payments mark <id> <settled|not-taken|undo> [--config <file>] [--url <gate>]

payments lists what was paid, and lets you settle one whose outcome is not
known, once you have looked it up.

init reads the site's robots.txt and warns when the gate would charge an agent
that file allows by name (--no-robots-check skips the read).

init writes a working config file for one site (a fresh TOLLBOOTH_SECRET and
TOLLBOOTH_ADMIN_TOKEN, mode 0600); --config <file> (or TOLLBOOTH_CONFIG) starts
the gate from it, a setting already in the environment winning over the file.
A new config charges training crawlers and AI search indexers
(TOLLBOOTH_PRESET=training+search) and leaves user-triggered fetchers free;
--preset all charges all three groups. --observe writes a config that counts
and charges nothing, to run first.
--list serves /.well-known/x402 naming those paths so an x402 index can list
the site (only while the gate settles payments).

Runs the tollbooth as a reverse proxy (or a bare gate) configured from the
environment: AI crawlers pay per request, humans browse free.

${settingsHelp()}

The dashboard is at /__tollbooth. With TOLLBOOTH_ADMIN_TOKEN set it is private:
open it in a browser and sign in with the token, or send the header
Authorization: Bearer <token>.

A setting name the gate does not read refuses the start, with the nearest
name (TOLLBOOTH_ALLOW_UNKNOWN=true starts anyway).

REFERENCE.md in the package lists every setting: https://github.com/MikeyPetrillo/Agent402/blob/main/tollbooth/REFERENCE.md`;

// Start-up flags that set one setting each (the flag wins over the variable).
const CLI_SETTING_FLAGS = [["--preset", "TOLLBOOTH_PRESET"], ["--charge-agents", "TOLLBOOTH_CHARGE_AGENTS"], ["--free-agents", "TOLLBOOTH_FREE_AGENTS"], ["--free-paths", "TOLLBOOTH_FREE_PATHS"]];
// Flags that switch one on/off setting on.
const CLI_SWITCH_FLAGS = [["--observe", "TOLLBOOTH_OBSERVE"], ["--charge-known-free", "TOLLBOOTH_CHARGE_KNOWN_FREE"], ["--payment-required", "TOLLBOOTH_PAYMENT_REQUIRED"]];
const CLI_FLAGS = ["--help", "-h", "--version", "-v", "--config", ...CLI_SETTING_FLAGS.map(([f]) => f), ...CLI_SWITCH_FLAGS.map(([f]) => f)];

/** The CLI's flags, answered before anything starts; false when none was given. */
async function answerCliFlags(argv = process.argv.slice(2)) {
  if (argv.some((a) => a === "--help" || a === "-h")) { process.stdout.write(`${CLI_USAGE}\n`); return true; }
  if (argv[0] === "init") {
    const { runInit, robotsAdvice } = await import("./init.js");
    try {
      const { lines, entries, robotsCheck } = runInit(argv.slice(1));
      process.stdout.write(`${lines.join("\n")}\n`);
      // After the file is written: read the site's robots.txt and say which
      // agents it allows by name that this gate would charge. Advice only: a
      // read that fails prints one line and the exit code stays 0.
      if (robotsCheck) {
        const advice = await robotsAdvice(entries);
        if (advice.length) process.stdout.write(`${advice.join("\n")}\n`);
      }
    } catch (e) {
      process.stderr.write(`✖ ${e?.message || e}\n`);
      process.exitCode = 2;
    }
    return true;
  }
  if (argv[0] === "payments") {
    try {
      const { parsePaymentsArgs, runPayments } = await import("./payments-cli.js");
      const args = parsePaymentsArgs(argv.slice(1));
      const config = args.config || process.env.TOLLBOOTH_CONFIG;
      if (config) { const { loadConfigInto } = await import("./init.js"); loadConfigInto(config); }
      const lines = await runPayments(args, {
        openFile: (statsFile) => {
          const log = console.warn;
          console.warn = () => {}; // a gate that is not started has nothing to warn of
          try { return createTollbooth({ statsFile, observe: true, replayStore: MEMORY_REPLAY }); } finally { console.warn = log; }
        },
      });
      process.stdout.write(`${lines.join("\n")}\n`);
    } catch (e) {
      process.stderr.write(`✖ ${e?.message || e}\n`);
      process.exitCode = e?.code === 2 ? 2 : 1;
    }
    return true;
  }
  // A flag the CLI does not have is refused, with the nearest one it has:
  // "--observ" must not start a gate that charges.
  const takesValue = new Set(["--config", ...CLI_SETTING_FLAGS.map(([f]) => f)]);
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (takesValue.has(a)) { i++; continue; }
    if (CLI_FLAGS.includes(a)) continue;
    if (allowUnknownEnv(process.env)) { process.stderr.write(`⚠ ${shownArgument(a)} is not something this command reads (ignored)\n`); continue; }
    process.stderr.write(`✖ ${argumentProblem(a, CLI_FLAGS, ["init", "payments"])}. Run agent402-tollbooth --help for the flags. Refusing to start.\n`);
    process.exitCode = 2;
    return true;
  }
  for (const [flag, key] of CLI_SWITCH_FLAGS) if (argv.includes(flag)) process.env[key] = "true";
  // Flags that are settings: each is its TOLLBOOTH_* variable, and a flag wins
  // over the environment and the config file.
  for (const [flag, key] of CLI_SETTING_FLAGS) {
    const i = argv.indexOf(flag);
    if (i < 0) continue;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) { process.stderr.write(`✖ ${flag} needs a value\n`); process.exitCode = 2; return true; }
    process.env[key] = v;
  }
  // --config <file> (or TOLLBOOTH_CONFIG): read the file into the environment
  // before anything reads it; a setting already set wins.
  const at = argv.indexOf("--config");
  const configPath = at >= 0 ? argv[at + 1] : process.env.TOLLBOOTH_CONFIG;
  if (at < 0 && isBlank(configPath)) { process.stderr.write("✖ TOLLBOOTH_CONFIG is set but empty, so the settings in your config file would be missed. Set it to the file, or remove it. Refusing to start.\n"); process.exitCode = 1; return true; }
  if (at >= 0 && (!configPath || configPath.startsWith("--"))) { process.stderr.write("✖ --config needs a file path\n"); process.exitCode = 2; return true; }
  if (configPath) {
    const { loadConfigInto } = await import("./init.js");
    try { loadConfigInto(configPath, process.env, { warn: (text) => process.stderr.write(`⚠ ${configPath} ${text}.\n`) }); } catch (e) {
      if (e?.problems) {
        for (const p of e.problems) process.stderr.write(`✖ ${configPath} ${p}.\n`);
        process.stderr.write("A line that is not read could be the one that keeps this gate from charging. Refusing to start.\n");
        process.exitCode = 1;
        return true;
      }
      process.stderr.write(`✖ the config file named by ${at >= 0 ? "--config" : "TOLLBOOTH_CONFIG"} could not be read${/^E[A-Z]+$/.test(e?.code) ? ` (${e.code})` : ""}. Refusing to start.\n`); process.exitCode = 1; return true;
    }
  }
  if (argv.some((a) => a === "--version" || a === "-v")) {
    const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
    process.stdout.write(`${version}\n`);
    return true;
  }
  return false;
}

if (process.argv[1] && invokedDirectly()) {
  answerCliFlags().then((answered) => { if (answered) process.exit(process.exitCode || 0); else startCli(); });
}
