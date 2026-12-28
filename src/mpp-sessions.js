// MPP session payments: the `session` intent of the Machine Payments Protocol
// on Tempo (method "tempo", intent "session"; mpp.dev/intents/session and
// mpp.dev/payment-methods/tempo/session), as mppx's tempo.session() server
// method implements it over the TIP-1034 channel escrow precompile.
//
// A buyer locks a deposit in a channel whose payee is this server's Tempo
// payTo, then pays each call with a signed voucher: a cumulative total, never
// a transaction. This server verifies the voucher, counts the call's price
// against it, and collects on chain in aggregate.
//
// OFF unless TEMPO_SESSION_OPERATOR_KEY holds a key (mppSessionsConfigured):
// settling a channel is a transaction from the payee or from the operator the
// channel names, and the treasury key is never on this server, so every
// channel names this key's address as operator. It pays fees only; settled
// money goes from the escrow to the payTo.
//
// THE MONEY RULE. A call is charged only on a final 200, as on every rail,
// and by the same shape as prepaid credits: a HOLD before the route runs, kept
// on a final 200 and given back on anything else.
//   - The hold is mppx's own charge-on-acceptance: one store update accepts
//     the voucher and adds the call's price to the channel's `spent`. It is
//     atomic per channel across replicas (src/mpp-session-store.js), so two
//     calls on one channel can never both spend the same headroom, and a
//     content voucher must raise the accepted total, so a credential sent
//     twice buys once.
//   - Nothing moves on chain at the hold. Settlement submits the largest
//     accepted voucher AT OR BELOW `spent`, so a hold given back is never
//     collected.
//   - On a final answer other than 200 the hold is credited back to the
//     channel (once per call, by idempotency key). A credit the channel cannot
//     take (it already settled past it, or it is closing) is handed to
//     `onCreditRefused` and booked as owed.
//   - A buyer gone before the first byte: server.js recordHangupDebt decides
//     (mppSessionHungUp): credited back on a granted forgiveness ticket,
//     booked as owed otherwise, exactly as an x402 channel call. Owed only
//     once the hold is taken off the books by the atomic step a keep uses:
//     a sweep that took it first already gave the price back, and nothing
//     is owed. The call's lease runs on after the buyer leaves, until the
//     recorder decides when the route ends its answer.
//   - Every hold is written to the store's `holds` list before the route runs
//     and removed when the call is kept, given back or booked. Each names its
//     owner (this process) and a lease the serving request renews while the
//     route and its answer are still running. A hold whose lease lapsed (its
//     process stopped mid-call) is found there by the sweep and given back, so
//     a restart never leaves a buyer charged for an answer that was not sent;
//     a hold whose call is still running is never given back on its age. The
//     sweep marks a hold it takes (`reclaimed`) in one atomic step before it
//     credits, and a request keeps its hold only by an atomic step that finds
//     no such mark, so the two never both decide one call; a 200 that finds
//     its hold already taken charges the channel again under its own key.
//     A hold whose record says kept (a 200 whose keep could not take it off
//     the list) is never given back: the sweep only lists it off.
//   - The acceptance itself leaves a record: the store update that accepts a
//     content voucher and raises `spent` writes, in the same atomic step, an
//     `accepts` row naming the call, its channel and the amount `spent` rose
//     by. So a voucher accepted whose acknowledgement never came back (the
//     write landed, the answer to it was lost, or the process stopped before
//     the hold was listed) is still on the books: the gate answers 503 and
//     gives it back at once where it can read the record, and the sweep gives
//     back any record older than a call can run that no hold and no kept
//     call accounts for. A kept call marks its record kept before its hold
//     leaves (a marked record is never given back) and then removes it, so
//     only a voucher accepted and never charged for is ever given back.
//
// OUR EXPOSURE is spend accepted and not yet settled: the escrow guarantees
// it only while this server settles before a payer's close request matures
// (900 seconds on Tempo). Three caps bound it (per channel, per payer, in
// total), each decided where parallel calls cannot share one read: the
// channel cap inside the store's atomic step that raises `spent`, the payer
// and total caps on a reservation added before the hold (a shared counter,
// or this process's own) and taken off once the hold is in `spent` or did
// not happen; the wallet's channel count at the atomic step that takes a
// slot on its payer record (whose list is never cut short, so every channel
// it holds is summed). A cheap pre-flight read still answers the common
// over-cap call early. A cap that trips never refuses the buyer: the 402 it answers
// carries every other rail's offer and only the session offer is left out.
// The sweep (runMppSessionSweep) answers payer close requests with a payee
// close, settles open channels on a schedule, and drops channels that ended.
//
// Not served: identity-bound routes, routes whose effect outlives the answer,
// routes that pay an outside seller or settle before their upstream work,
// metered and long-running routes (the caller's `sessionEligible`). Streams
// (SSE, WebSocket), fee-sponsored opens, configurable-account vouchers,
// reusable challenges and the HEAD bootstrap are not offered.
import { randomUUID, randomBytes, createHash, createHmac } from "node:crypto";
import { bodyDigestOf, bodyDigestAsSentOf, bodyHasInput, readEarlierUploadDigest } from "./body-digest.js";
import { secretEqual } from "./secret-equal.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { createMemoryLimits } from "./shared-limits.js";
import { privateKeyToAccount } from "viem/accounts";
import { Challenge, Errors, Method, Receipt } from "mppx";
import { readCredential } from "./mpp-credential.js";
import { Mppx, tempo } from "mppx/server";
import { Session } from "mppx/tempo";
import { mppProblem, markMppProblem, sendMppProblem, PROBLEM_CONTENT_TYPE } from "./mpp-problem.js";
import { createSessionStore, sessionStoreMode } from "./mpp-session-store.js";
import { tempoCurrencyList, tempoTokenLabel, TEMPO_PATH_USD_ADDRESS, TEMPO_OUSD_ADDRESS } from "./tempo-currencies.js";
import { FEE_MANAGER_USER_TOKENS_ABI, TEMPO_FEE_MANAGER_ADDRESS, selfPaidFeeToken } from "./tempo-sponsor-fee-token.js";
import { usdToBaseUnits, usdToTokenDecimalString, baseUnitsToDecimalString } from "./base-units.js";
import { relayPayerScreen } from "./payer-screen-rails.js";
import { signingHalted } from "./signing-halt.js";
import { mppChallengesSuppressed } from "./mpp-fallback.js";
import { clientGoneBeforeFirstByte } from "./hangup-settlement.js";
import { NOT_CHARGED } from "./not-charged.js";
import { responseOnce } from "./response-events.js";
import { isMppSessionPollingSlug } from "./mpp-session-slugs.js";
import { isBookedAnswer } from "./chargeable-answer.js";

export const MPP_SESSION_WIRE = "mpp-session";
/** The guide page for buyers (src/guides.js), served while sessions are configured. */
export const MPP_SESSIONS_GUIDE_SLUG = "mpp-sessions";
export const MPP_SESSION_RAIL = "mpp-session";
export const TEMPO_CHAIN_ID = 4217;
export const SESSION_ESCROW = Session.Precompile.Constants.tip20ChannelEscrow;
const DECIMALS = 6;
const NONCE_KEY = "_mpp_nonce";
const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const lower = (s) => String(s || "").toLowerCase();

// ---------------------------------------------------------------------------
// Configuration. Every knob is read at call time.
// ---------------------------------------------------------------------------
const num = (env, name, dflt, min = 0) => {
  const n = Number(env[name]);
  return Number.isFinite(n) && n >= min ? n : dflt;
};
// The one knob a minted challenge's reuse key reads: the key is built on every
// 402, and reading the whole config there (a dozen environment reads, about
// 2 of the 3 us a reused challenge cost) was most of a reuse's cost.
const suggestedDepositUsdOf = (env = process.env) => num(env, "MPP_SESSION_SUGGESTED_DEPOSIT_USD", 1, 0.01);
/** The limits and cadences, in USD and seconds. */
export function mppSessionConfig(env = process.env) {
  return {
    channelMaxUsd: num(env, "MPP_SESSION_CHANNEL_MAX_UNSETTLED_USD", 2, 0.01),
    payerMaxUsd: num(env, "MPP_SESSION_PAYER_MAX_UNSETTLED_USD", 5, 0.01),
    globalMaxUsd: num(env, "MPP_SESSION_GLOBAL_MAX_UNSETTLED_USD", 50, 0.01),
    payerMaxChannels: Math.floor(num(env, "MPP_SESSION_PAYER_MAX_CHANNELS", 4, 1)),
    settleMinUsd: num(env, "MPP_SESSION_SETTLE_MIN_USD", 0.25, 0.000001),
    settleIntervalSeconds: num(env, "MPP_SESSION_SETTLE_INTERVAL_SECONDS", 600, 30),
    sweepSeconds: Math.min(300, num(env, "MPP_SESSION_SWEEP_SECONDS", 120, 15)),
    suggestedDepositUsd: suggestedDepositUsdOf(env),
    holdStaleSeconds: num(env, "MPP_SESSION_HOLD_STALE_SECONDS", 600, 1),
    // A running call's lease on its hold: renewed every third of it, never
    // longer than the stale age (so a stopped process's hold is reclaimable
    // as soon as it is stale) and never over a minute.
    holdLeaseSeconds: Math.min(60, num(env, "MPP_SESSION_HOLD_STALE_SECONDS", 600, 1)),
    operatorLowUsd: num(env, "MPP_SESSION_OPERATOR_LOW_USD", 0.5, 0),
    slugs: String(env.MPP_SESSION_SLUGS || "").split(",").map((s) => s.trim()).filter(Boolean),
  };
}
function recipientOf(env = process.env) { return env.TEMPO_RECIPIENT_ADDRESS || env.WALLET_ADDRESS || ""; }
// OUSD is taken for single charges only: a session's deposit, vouchers, close
// and refund have never been run in it, so no session offers it.
function currenciesOf(env = process.env) {
  const list = tempoCurrencyList(env).filter((a) => a.toLowerCase() !== TEMPO_OUSD_ADDRESS.toLowerCase());
  return list.length ? list : [TEMPO_PATH_USD_ADDRESS];
}
/** The currencies a session offer names, as their labels (pathUSD, USDC.e);
 *  read by /status's session rail row. */
export function mppSessionCurrencyLabels(env = process.env) { return currenciesOf(env).map((a) => tempoTokenLabel(a) || a); }

let operator = null;
let operatorFor = null;
let operatorRefusal = null;
/** The operator account TEMPO_SESSION_OPERATOR_KEY names, or null (unset, or
 *  not a 32-byte hex key: refused with the reason, never the value). */
export function mppSessionOperator(env = process.env) {
  const raw = String(env.TEMPO_SESSION_OPERATOR_KEY || "").trim();
  if (raw === operatorFor) return operator;
  operatorFor = raw;
  operator = null;
  operatorRefusal = null;
  if (!raw) return null;
  if (!KEY_RE.test(raw)) { operatorRefusal = "TEMPO_SESSION_OPERATOR_KEY is not a 0x-prefixed 32-byte hex key"; return null; }
  try { operator = privateKeyToAccount(raw); } catch { operatorRefusal = "TEMPO_SESSION_OPERATOR_KEY does not parse as a key"; }
  return operator;
}

/** Why sessions are not configured, or null when they are: the switch
 *  (operator key), a receiving address that is not the operator, the MPP
 *  secret, and a durable store. */
export function mppSessionsRefusal(env = process.env) {
  const raw = String(env.TEMPO_SESSION_OPERATOR_KEY || "").trim();
  if (!raw) return "off";
  const acct = mppSessionOperator(env);
  if (!acct) return operatorRefusal || "operator key unreadable";
  if (!env.MPP_SECRET_KEY) return "MPP_SECRET_KEY is not set";
  const recipient = recipientOf(env);
  if (!ADDRESS_RE.test(recipient)) return "no Tempo receiving address (TEMPO_RECIPIENT_ADDRESS or WALLET_ADDRESS)";
  if (lower(recipient) === lower(acct.address)) return "the operator key is the receiving address: the operator pays fees only and must be a separate key";
  if (!sessionStoreMode(env)) return "no durable store (STATE_DATABASE_URL or REDIS_URL; MPP_SESSION_STORE=memory names the single-process store)";
  return null;
}
export function mppSessionsConfigured(env = process.env) { return mppSessionsRefusal(env) === null; }

// ---------------------------------------------------------------------------
// The engine: one store, one mppx method group, one chain client.
// ---------------------------------------------------------------------------
let engine = null;
let clientFactory = null;
/** Tests: the chain client the engine uses, `(account) => viem client`. */
export function __setMppSessionClientForTests(fn) { clientFactory = fn; engine = null; }
let storeOverride = null;
/** Tests: the store the next engine uses (a restart keeps it; null clears). */
export function __setMppSessionStoreForTests(store) { storeOverride = store; engine = null; }
/** Tests: the engine's store. */
export function __mppSessionStoreForTests() { return getEngine()?.store || null; }
/** Tests: forget the engine and every cached read. */
export function __resetMppSessionsForTests() {
  engine = null; operatorFor = null; mintCache.clear(); payerCache.clear(); agg = { at: 0, unsettled: 0n, open: 0 }; sharedTally = null; localPending = 0n;
  walkFrom.holds = ""; walkFrom.accepts = ""; walkFrom.held = ""; sweepBudgetOverrideMs = null; walkPage = 500;
  Object.assign(health, { lastSweepAt: 0, lastSweepOk: 0, sweepFailures: 0, settleFailures: 0, settleFailedAt: 0, storeFailedAt: 0, operatorLow: false, unrecovered: 0, unrecoveredAt: 0, startedAt: Date.now() });
}

async function defaultClient(account) {
  const { createClient, http } = await import("viem");
  const { tempo: tempoChain } = await import("viem/chains");
  const rpcUrl = String(process.env.TEMPO_RPC_URL || "https://rpc.tempo.xyz").trim();
  return createClient({ account, chain: tempoChain, transport: http(rpcUrl, { timeout: 30_000 }) });
}

function getEngine() {
  if (engine) return engine;
  const account = mppSessionOperator();
  if (!account || !mppSessionsConfigured()) return null;
  const store = storeOverride || createSessionStore();
  if (!store) return null;
  let client = null;
  const getClient = async () => {
    if (!client) client = await (clientFactory || defaultClient)(account);
    return client;
  };
  const methods = tempo.session({
    account,
    recipient: recipientOf(),
    operator: account.address,
    currencies: currenciesOf(),
    decimals: DECIMALS,
    chainId: TEMPO_CHAIN_ID,
    unitType: "request",
    chargeOnAcceptance: true,
    store: recordingStore(store),
    getClient,
  });
  const list = Array.isArray(methods) ? methods : [methods];
  // mppx 0.24 took the settlement callback off the method: a settlement the
  // method makes on its own (a scheduled one after a charge, a close) reaches
  // 'settlement.success' on a server Mppx configured with it. This server
  // verifies and broadcasts through the methods directly, so the instance
  // exists to listen and issues no challenge; its key is random and unused.
  // The engine holds it because a method keeps its listeners weakly.
  const events = Mppx.create({ methods: list, secretKey: randomBytes(32).toString("hex"), realm: "agent402-session-settlements" });
  events.on("settlement.success", recordSessionSettlement);
  engine = { account, store, getClient, methods: list, events };
  return engine;
}

// The acceptance record. The gate runs a content voucher's broadcast inside
// `acceptance` naming the call; the store mppx writes through adds the record
// to the one update on that call's channel that raises `spent`, atomically
// with it (src/mpp-session-store.js `update(key, fn, { record })`). Nothing
// outside this process can write one: the id is the gate's own, and the
// amount is what `spent` rose by, never a figure the buyer sent. Each record
// carries a MAC under MPP_SECRET_KEY over its fields, so a row put in the
// store by anything other than this code (a store reachable without the
// secret) is never credited from.
const acceptance = new AsyncLocalStorage();
const spentOf = (v) => (v && typeof v.spent === "bigint" ? v.spent : 0n);
// The per-channel cap, decided on the record the store hands its atomic step
// (under the row lock, the CAS read, or the one process turn), never on a read
// taken before it: two vouchers arriving together cannot both spend the same
// headroom. A step that would raise `spent` past the cap throws this, and the
// store changes nothing.
const CHANNEL_CAP = Symbol("agent402.mppSessionChannelCap");
const channelCapError = () => Object.assign(new Error("mpp session: the channel's unsettled cap is reached"), { [CHANNEL_CAP]: true });
const isChannelCapError = (err) => { for (let e = err, i = 0; e && i < 5; e = e.cause, i++) if (e[CHANNEL_CAP]) return true; return false; };
// The channel's give-back room, decided in the same atomic step: a content
// call is accepted only while the channel's live credit markers plus its
// holds in flight (`a402Held`, each a give-back it may still ask for) are
// under CREDIT_MARKER_CAP, and the acceptance writes its own entry there, so
// every hold accepted can be given back (nothing is held otherwise).
const MARKER_ROOM = Symbol("agent402.mppSessionMarkerRoom");
const markerRoomError = () => Object.assign(new Error("mpp session: the channel has no room to give a call back"), { [MARKER_ROOM]: true });
const isMarkerRoomError = (err) => { for (let e = err, i = 0; e && i < 5; e = e.cause, i++) if (e[MARKER_ROOM]) return true; return false; };
const acceptanceMac = (id, channel, amount, at) => createHmac("sha256", String(process.env.MPP_SECRET_KEY || "")).update(`a402-mpp-session-accept\n${id}\n${channel}\n${amount}\n${at}`).digest("hex");
function recordingStore(store) {
  return {
    ...store,
    update(key, fn) {
      const ctx = acceptance.getStore();
      if (!ctx || lower(key) !== ctx.channelId) return store.update(key, fn);
      const capped = (previous) => {
        const change = fn(previous);
        if (change?.op === "set" && typeof ctx.channelMax === "bigint" && spentOf(change.value) > spentOf(previous) && unsettledOf(change.value) > ctx.channelMax) throw channelCapError();
        if (change?.op === "set" && spentOf(change.value) > spentOf(previous)) {
          if (liveMarkerCount(previous) + heldCount(previous) >= CREDIT_MARKER_CAP) throw markerRoomError();
          return { ...change, value: { ...change.value, [HELD]: { ...(change.value?.[HELD] || {}), [ctx.callId]: Date.now() } } };
        }
        return change;
      };
      return store.update(key, capped, {
        record: (previous, next) => {
          const rose = spentOf(next) - spentOf(previous);
          if (rose <= 0n) return null;
          const at = Date.now();
          return { id: ctx.callId, meta: { channel: ctx.channelId, amount: rose.toString(), at, mac: acceptanceMac(ctx.callId, ctx.channelId, rose.toString(), at) } };
        },
      });
    },
  };
}

// ---------------------------------------------------------------------------
// Health, read by the offer and by /api/gateway-status.
// ---------------------------------------------------------------------------
const health = { lastSweepAt: 0, lastSweepOk: 0, sweepFailures: 0, settleFailures: 0, settleFailedAt: 0, storeFailedAt: 0, operatorLow: false, unrecovered: 0, unrecoveredAt: 0, startedAt: Date.now() };
let agg = { at: 0, unsettled: 0n, open: 0 };
// The service-wide unsettled total, across replicas: a counter in the shared
// store (src/shared-limits.js, Redis where configured) in base units. A hold
// adds its amount in one atomic step and is taken back when that step puts
// the total over the cap; a hold given back subtracts it; the sweep sets it
// to the total it read from the channels. Unreadable, this process's own
// figure (`agg`) decides, as before.
let sharedTally = null;
// Without a shared tally: this process's reservations not yet in `agg`,
// checked and added in one synchronous step.
let localPending = 0n;
const TALLY = ["mpp-session", "unsettled"];
const TALLY_TTL_MS = 7 * 86_400_000;
async function tallyAdd(atomic) {
  if (!sharedTally) return null;
  try { const r = await sharedTally.counterAdd(TALLY[0], TALLY[1], Number(atomic), TALLY_TTL_MS); return r?.ok ? BigInt(r.value) : null; } catch { return null; }
}
async function tallySet(atomic) {
  if (!sharedTally) return;
  try {
    const cur = await sharedTally.counterGet(TALLY[0], TALLY[1]);
    if (cur?.ok) await sharedTally.counterAdd(TALLY[0], TALLY[1], Number(atomic) - Number(cur.value || 0), TALLY_TTL_MS);
  } catch { /* the next sweep sets it again */ }
}
/** The shared store the gate and the sweep keep the total and the
 *  Idempotency-Key claims in (null: this process alone). */
export function useMppSessionSharedStore(store) { sharedTally = store && typeof store.counterAdd === "function" ? store : null; }
const STORE_FAULT_HOLD_MS = 30_000;
const SETTLE_FAILING_HOLD_MS = 3600_000;
const noteStoreFault = () => { health.storeFailedAt = Date.now(); };

/** Whether an unpaid 402 may carry the session offer right now: configured,
 *  outbound signing not halted, the store answering, the total cap not
 *  reached. Synchronous and cheap: it reads only what earlier calls and the
 *  sweep left in memory. */
export function mppSessionsOffered(now = Date.now()) {
  if (!mppSessionsConfigured()) return false;
  if (signingHalted()) return false;
  if (health.storeFailedAt && now - health.storeFailedAt < STORE_FAULT_HOLD_MS) return false;
  if (agg.unsettled >= usdToBaseUnits(mppSessionConfig().globalMaxUsd, DECIMALS)) return false;
  return true;
}

/** The status word for /api/gateway-status: null while off, else "ok" or
 *  "attention" (a sweep overdue or failing, settlements failing, the operator
 *  low on fee funds, spend a payer withdrew before it was captured, signing
 *  halted, or the store not answering). `full` adds counts for the operator. */
export function mppSessionStatus({ full = false, now = Date.now() } = {}) {
  if (String(process.env.TEMPO_SESSION_OPERATOR_KEY || "").trim() === "") return null;
  const refusal = mppSessionsRefusal();
  const cfg = mppSessionConfig();
  const reasons = [];
  if (refusal) reasons.push("not-configured");
  else {
    const overdueMs = cfg.sweepSeconds * 3000;
    const since = health.lastSweepOk || health.startedAt;
    if (now - since > overdueMs) reasons.push("sweep-overdue");
    if (health.sweepFailures >= 3) reasons.push("sweep-failing");
    // Three settle failures in a row, the last within the hour: a sweep pass
    // that ends with no failed channel, or a settlement that lands, clears it.
    if (health.settleFailures >= 3 && now - health.settleFailedAt < SETTLE_FAILING_HOLD_MS) reasons.push("settle-failing");
    if (health.operatorLow) reasons.push("operator-low");
    if (health.unrecoveredAt && now - health.unrecoveredAt < 24 * 3600_000) reasons.push("unrecovered");
    if (signingHalted()) reasons.push("signing-halted");
    if (health.storeFailedAt && now - health.storeFailedAt < STORE_FAULT_HOLD_MS) reasons.push("store");
  }
  const status = reasons.length ? "attention" : "ok";
  if (!full) return { status };
  return {
    status, reasons, ...(refusal ? { refusal } : {}), offered: mppSessionsOffered(now), store: sessionStoreMode(),
    openChannels: agg.open, unsettledUsd: Number(baseUnitsToDecimalString(agg.unsettled, DECIMALS)),
    lastSweepAt: health.lastSweepOk ? new Date(health.lastSweepOk).toISOString() : null,
    sweepFailures: health.sweepFailures, settleFailures: health.settleFailures, unrecovered: health.unrecovered,
  };
}

/** What public surfaces say while sessions are offered (null otherwise). */
export function mppSessionOfferPublic() {
  if (!mppSessionsOffered()) return null;
  const cfg = mppSessionConfig();
  return {
    method: "tempo", intent: "session", network: `eip155:${TEMPO_CHAIN_ID}`,
    currencies: currenciesOf().map((a) => tempoTokenLabel(a) || a),
    escrow: SESSION_ESCROW, unitType: "request",
    suggestedDepositUsd: cfg.suggestedDepositUsd,
    statement: "/api/mpp/session/{channelId}",
  };
}

// ---------------------------------------------------------------------------
// The offer: a tempo/session challenge per currency.
// ---------------------------------------------------------------------------
/** Whether a route takes session payments: priced, marked eligible by the
 *  caller, under the per-channel cap, and, when MPP_SESSION_SLUGS is set, on
 *  that list or on the named polling list (src/mpp-session-slugs.js). */
export function mppSessionOfferedFor(item, cfg = mppSessionConfig()) {
  if (!item || item.sessionEligible !== true) return false;
  const price = Number(item.priceUsd);
  if (!(price > 0) || price > cfg.channelMaxUsd) return false;
  if (cfg.slugs.length && !cfg.slugs.includes(item.slug) && !isMppSessionPollingSlug(item.slug)) return false;
  return true;
}

// Which catalog routes take sessions: the server's own predicate
// (server.js mppSessionEligible), registered where the gate is mounted, so
// the documents (/openapi.json, a tool page) name exactly the routes whose
// 402 carries the offer.
let routeEligible = null;
/** Register the predicate `(def) => boolean` that decides a route's session
 *  eligibility (null clears it). */
export function setMppSessionRouteEligibility(fn) { routeEligible = typeof fn === "function" ? fn : null; }
/** The session offers a catalog route's 402 carries (one per currency, in
 *  mppOffersFor's shape), or [] while sessions are off or the route takes
 *  none. Reads configuration, not the moment's caps: a document describes
 *  the route, and the live 402 stays authoritative. */
export function mppSessionRouteOffers(def, priceUsd) {
  if (!def || !routeEligible || !mppSessionsConfigured()) return [];
  let eligible = false;
  try { eligible = routeEligible(def) === true; } catch { eligible = false; }
  if (!mppSessionOfferedFor({ priceUsd, slug: def.slug, sessionEligible: eligible })) return [];
  return currenciesOf().map((currency) => ({
    method: "tempo", intent: "session", currency, decimals: DECIMALS, chainId: TEMPO_CHAIN_ID, rail: "Tempo",
    description: `${tempoTokenLabel(currency) || currency} on Tempo, from a session deposit (one signed voucher per call)`,
  }));
}

/** The request a session challenge carries, in the form mppx's own request
 *  hook resolves it to (scripts/test-mpp-sessions.js holds the two equal). */
export function sessionChallengeRequest({ priceUsd, currency, description = null }, env = process.env) {
  const acct = mppSessionOperator(env);
  const cfg = mppSessionConfig(env);
  const price = Number(priceUsd);
  const deposit = Math.max(cfg.suggestedDepositUsd, price * 10);
  return {
    amount: usdToTokenDecimalString(price, DECIMALS),
    unitType: "request",
    currency,
    decimals: DECIMALS,
    recipient: recipientOf(env),
    chainId: TEMPO_CHAIN_ID,
    suggestedDeposit: usdToTokenDecimalString(deposit, DECIMALS),
    escrowContract: SESSION_ESCROW,
    operator: acct.address,
    sessionProtocol: "v2",
    ...(description ? { description: String(description).slice(0, 200) } : {}),
  };
}

// Unpaid 402s are the highest-volume answer: a session challenge is minted
// once per (route price, description) and reused for a few seconds, never
// once per request. Reuse is safe for this intent: nothing is keyed on the
// challenge id (a voucher must raise the channel's accepted total, an opening
// transaction is spent on chain), and a reused challenge always has nearly
// its whole life left.
const MINT_REUSE_MS = 20_000;
const MINT_CACHE_MAX = 2_000;
const mintCache = new Map(); // key -> { header, until }

/** Mint the session challenges for a price (a WWW-Authenticate value), or null. */
export function mintSessionChallenge({ priceUsd, description, realm, secretKey, timeoutSeconds = 300, nonce = null, now = Date.now() }) {
  const e = getEngine();
  if (!e || !secretKey || !(Number(priceUsd) > 0)) return null;
  const key = nonce === null ? `${realm}|${priceUsd}|${description || ""}|${timeoutSeconds}|${e.account.address}|${recipientOf()}|${currenciesOf().join(",")}|${suggestedDepositUsdOf()}` : null;
  const hit = key ? mintCache.get(key) : null;
  if (hit && now < hit.until) return hit.header;
  const base = nonce ?? randomUUID();
  const expires = new Date(now + timeoutSeconds * 1000);
  const header = currenciesOf().map((currency, i) => Challenge.serialize(Challenge.fromMethod(e.methods[i] || e.methods[0], {
    realm, expires, secretKey,
    meta: { [NONCE_KEY]: `${base}${i ? `.${i}` : ""}` },
    request: sessionChallengeRequest({ priceUsd, currency, description }),
  }))).join(", ");
  if (key) {
    if (hit) mintCache.delete(key);
    else if (mintCache.size >= MINT_CACHE_MAX) mintCache.delete(mintCache.keys().next().value);
    mintCache.set(key, { header, until: now + MINT_REUSE_MS });
  }
  return header;
}

// A 402's headers share one budget (a common client reads at most 16 KB of
// response headers; scripts/test-challenge-size.js): the session challenges
// are added only while PAYMENT-REQUIRED and WWW-Authenticate together stay
// under this with them, and are the first offer left out when they would not.
export const SESSION_402_HEADER_BUDGET_BYTES = 14_000;
const headerBytes = (v) => (Array.isArray(v) ? v.join(", ").length : typeof v === "string" ? v.length : 0);
const WITHHELD = Symbol("agent402.mppSessionWithheld");
/** This request's 402 leaves the session offer out (a cap tripped on it). */
function withhold(req) { req[WITHHELD] = true; }

/** OUTBOUND: add the session challenges to a 402's WWW-Authenticate, after
 *  whatever is there (a stock client pays the first challenge it can, and the
 *  one-shot offers stay first). Null when sessions are not configured. */
export function createMppSessionChallengeAppender({ realm, secretKey, priceFor }) {
  if (!mppSessionsConfigured() || !secretKey) return null;
  return function mppSessionChallengeAppender(req, res, next) {
    const origWriteHead = res.writeHead;
    res.writeHead = function mppSessionWriteHead(...args) {
      try {
        if (res.statusCode === 402 && !req[WITHHELD] && !mppChallengesSuppressed(req) && mppSessionsOffered()) {
          const item = priceFor(req.method, req.path, req);
          if (mppSessionOfferedFor(item)) {
            const header = mintSessionChallenge({ priceUsd: item.priceUsd, description: item.description, realm, secretKey });
            const existing = res.getHeader("WWW-Authenticate");
            // The L402 challenge is written after this hook (src/l402.js puts
            // it first, from the hook that runs last), so its bytes are
            // counted here before they are on the response.
            const l402Later = typeof req.__lightningOffer?.__l402Header === "string" ? req.__lightningOffer.__l402Header.length + 2 : 0;
            const used = headerBytes(existing) + headerBytes(res.getHeader("PAYMENT-REQUIRED")) + l402Later;
            if (header && used + header.length + 2 <= SESSION_402_HEADER_BUDGET_BYTES) {
              res.setHeader("WWW-Authenticate", existing ? `${existing}, ${header}` : header);
            }
          }
        }
      } catch { /* additive only */ }
      return origWriteHead.apply(this, args);
    };
    next();
  };
}

// ---------------------------------------------------------------------------
// Inbound: the credential, its binding, the caps.
// ---------------------------------------------------------------------------
function deserialize(authorizationHeader) {
  if (typeof authorizationHeader !== "string" || !/^payment\s/i.test(authorizationHeader)) return null;
  try { return readCredential(authorizationHeader); } catch { return null; }
}
/** True for a well-formed credential bound to a tempo/session challenge. */
export function isMppSessionCredential(authorizationHeader) {
  const c = deserialize(authorizationHeader);
  return c?.challenge?.method === "tempo" && c?.challenge?.intent === "session";
}

/** Why a session challenge is not one this server issued for its own payTo
 *  and operator, or null when it is. Pure, never throws. mppx verifies a
 *  credential against the challenge it echoes; that the challenge is OURS is
 *  the host's check, and this is it. */
export function sessionChallengeNotOurs(ch, { secretKey, realm, now = Date.now(), env = process.env } = {}) {
  if (!ch || ch.method !== "tempo" || ch.intent !== "session") return "not a tempo/session challenge";
  if (!secretKey) return "this server has no MPP secret configured";
  let verified = false;
  try { verified = Challenge.verify(ch, { secretKey }); } catch { verified = false; }
  if (!verified) return "challenge id does not HMAC-verify - not minted by this server";
  if (realm && ch.realm !== realm) return "challenge realm is not ours";
  const exp = Date.parse(ch.expires);
  if (!Number.isFinite(exp) || exp <= now) return "challenge expired";
  const r = ch.request || {};
  const d = r.methodDetails || {};
  if (!currenciesOf(env).map(lower).includes(lower(r.currency))) return "challenge currency is not one this server offers";
  if (!recipientOf(env) || lower(r.recipient) !== lower(recipientOf(env))) return "challenge recipient is not this server's payTo";
  if (Number(d.chainId) !== TEMPO_CHAIN_ID) return "challenge chain is not Tempo mainnet";
  if (lower(d.escrowContract) !== lower(SESSION_ESCROW)) return "challenge escrow is not the canonical one";
  const acct = mppSessionOperator(env);
  if (!acct || lower(d.operator) !== lower(acct.address)) return "challenge operator is not this server's";
  if (r.unitType !== "request") return "challenge unit is not a request";
  if (d.feePayer) return "challenge asks for fee sponsorship this server does not offer";
  if (!/^\d+$/.test(String(r.amount || ""))) return "challenge amount is not an integer base-units string";
  return null;
}

const usdOf = (atomic) => Number(baseUnitsToDecimalString(atomic, DECIMALS));
const unsettledOf = (ch) => (ch && !ch.finalized && ch.spent > ch.settledOnChain ? ch.spent - ch.settledOnChain : 0n);

// The payer's other channels' unsettled total, cached a few seconds: a cap is
// a breaker, and one read per call per channel would cost more than it saves.
const payerCache = new Map(); // payer -> { at, byChannel: Map(channelId -> unsettled) }
const PAYER_CACHE_MS = 5_000;
const PAYER_CACHE_MAX = 5_000;
const payerKey = (payer) => `payer:${lower(payer)}`;
// The payer record: `channels`, every channel the wallet holds (never cut
// short: the count cap bounds it), and `pending`, channel id -> the time a
// slot reserved for a channel being opened lapses. A slot is taken in the
// same atomic step that counts the wallet's channels, so parallel opens
// cannot share one free slot.
const PAYER_SLOT_TTL_MS = 10 * 60_000;
const listedOf = (rec) => (Array.isArray(rec?.channels) ? rec.channels.map(lower) : []);
function pendingOf(rec, now) {
  const out = {};
  const p = rec?.pending && typeof rec.pending === "object" ? rec.pending : {};
  for (const [id, until] of Object.entries(p)) if (Number(until) > now) out[lower(id)] = Number(until);
  return out;
}
// Every id the payer's totals read: listed channels and channels opening.
const payerIdsOf = (rec, now) => [...new Set([...listedOf(rec), ...Object.keys(pendingOf(rec, now))])];
async function payerChannels(store, payer, now = Date.now()) {
  const key = lower(payer);
  const hit = payerCache.get(key);
  if (hit && now - hit.at < PAYER_CACHE_MS) return hit;
  const rec = await store.get(payerKey(payer));
  const ids = payerIdsOf(rec, now);
  const byChannel = new Map();
  for (const id of ids) {
    const ch = await store.get(id);
    if (ch && !ch.finalized) byChannel.set(lower(id), unsettledOf(ch));
  }
  const entry = { at: now, byChannel };
  if (payerCache.size >= PAYER_CACHE_MAX) payerCache.delete(payerCache.keys().next().value);
  payerCache.set(key, entry);
  return entry;
}
// The payer's unsettled total read now from every channel it holds (no
// cache): the figure the per-payer reservation below is decided on.
async function payerUnsettledNow(store, payer, now = Date.now()) {
  const rec = await store.get(payerKey(payer));
  const ids = payerIdsOf(rec, now);
  const chans = await Promise.all(ids.map((id) => store.get(id)));
  const byChannel = new Map();
  let total = 0n;
  chans.forEach((ch, i) => { if (ch && !ch.finalized) { const u = unsettledOf(ch); byChannel.set(lower(ids[i]), u); total += u; } });
  if (payerCache.size >= PAYER_CACHE_MAX) payerCache.delete(payerCache.keys().next().value);
  payerCache.set(lower(payer), { at: now, byChannel });
  return total;
}
/** Take a slot for a channel the payer's list does not hold yet, decided in
 *  one atomic step on the payer record: the listed channels (less the ones
 *  read ended just before) and the live slots are counted, and the slot is
 *  added only under `maxChannels`. Resolves "listed" (already held, or being
 *  opened by another call), "reserved" (this call holds the slot: noted or
 *  released after the broadcast) or "full". */
async function reservePayerChannel(store, payer, channelId, maxChannels, now = Date.now()) {
  const id = lower(channelId);
  const hit = payerCache.get(lower(payer));
  if (hit && now - hit.at < PAYER_CACHE_MS && hit.byChannel.has(id)) return "listed";
  const rec = await store.get(payerKey(payer));
  const ids = listedOf(rec);
  const chans = await Promise.all(ids.map((c) => store.get(c)));
  const ended = new Set(ids.filter((c, i) => !chans[i] || chans[i].finalized));
  if (ids.includes(id) && !ended.has(id)) return "listed";
  const out = await store.update(payerKey(payer), (cur) => {
    const listed = listedOf(cur);
    const channels = listed.filter((c) => !ended.has(c));
    const pending = pendingOf(cur, now);
    const pruned = channels.length !== listed.length || Object.keys(pending).length !== Object.keys(cur?.pending || {}).length;
    const keep = (result) => (pruned ? { op: "set", value: { channels, pending }, result } : { op: "noop", result });
    if (channels.includes(id) || pending[id]) return keep("listed");
    if (channels.length + Object.keys(pending).length >= maxChannels) return keep("full");
    return { op: "set", value: { channels, pending: { ...pending, [id]: now + PAYER_SLOT_TTL_MS } }, result: "reserved" };
  });
  payerCache.delete(lower(payer));
  if (out !== "reserved" && out !== "full" && out !== "listed") throw new Error("mpp session: the payer's channel slot was not decided");
  return out;
}
/** A channel the broadcast opened (or used) joins the payer's list; its slot,
 *  if any, becomes the listing. Nothing is ever dropped to make room. */
async function notePayerChannel(store, payer, channelId) {
  const id = lower(channelId);
  await store.update(payerKey(payer), (cur) => {
    const channels = listedOf(cur);
    const pending = pendingOf(cur, Date.now());
    const slot = id in pending;
    delete pending[id];
    if (channels.includes(id) && !slot) return { op: "noop", result: undefined };
    return { op: "set", value: { channels: channels.includes(id) ? channels : [...channels, id], pending }, result: undefined };
  });
  payerCache.delete(lower(payer));
}
/** A slot whose broadcast did not complete goes back. */
async function releasePayerChannel(store, payer, channelId) {
  const id = lower(channelId);
  await store.update(payerKey(payer), (cur) => {
    const pending = pendingOf(cur, Date.now());
    if (!(id in pending)) return { op: "noop", result: undefined };
    delete pending[id];
    return { op: "set", value: { channels: listedOf(cur), pending }, result: undefined };
  });
  payerCache.delete(lower(payer));
}
async function dropPayerChannel(store, payer, channelId) {
  if (!payer) return;
  await store.update(payerKey(payer), (cur) => {
    if (!cur) return { op: "noop", result: undefined };
    const channels = listedOf(cur).filter((c) => c !== lower(channelId));
    const pending = pendingOf(cur, Date.now());
    delete pending[lower(channelId)];
    return channels.length || Object.keys(pending).length ? { op: "set", value: { channels, pending }, result: undefined } : { op: "delete", result: undefined };
  });
  payerCache.delete(lower(payer));
}

// ---------------------------------------------------------------------------
// The settlement record: every settlement transaction that moved spend from a
// channel to the payTo (a scheduled or early settle, the buyer's close, a
// close this server made inside the grace), by its hash, with the amount it
// paid. The daily MPP reconcile (src/mpp-reconcile.js) reads it against the
// transfers the chain shows into the payTo: a session sale names no
// transaction of its own, so these are the session wire's settlements.
// ---------------------------------------------------------------------------
const SETTLEMENT_KEEP_MS = 35 * 86_400_000;
const TX_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
async function recordSessionSettlement(ctx) {
  const e = getEngine();
  if (!e || !TX_HASH_RE.test(String(ctx?.txHash || ""))) return;
  let delta;
  try { delta = BigInt(ctx.delta); } catch { return; }
  if (delta <= 0n) return;
  try { await e.store.settlements.add(lower(ctx.txHash), { channel: lower(ctx.channelId), delta: delta.toString(), trigger: String(ctx.trigger || "settle").slice(0, 20), at: Date.now() }); }
  catch { noteStoreFault(); }
}
/** The session settlements recorded in [sinceMs, untilMs), as
 *  `{ tx, channel, deltaAtomic, decimals, trigger, at }`, or null while
 *  sessions are off (the reconcile then has no session leg). */
export async function mppSessionSettlements(sinceMs = 0, untilMs = Infinity) {
  const e = getEngine();
  if (!e) return null;
  const rows = await listAll(e.store.settlements);
  return rows
    .filter((r) => Number(r.at) >= sinceMs && Number(r.at) < untilMs && /^\d+$/.test(String(r.delta || "")))
    .map((r) => ({ tx: r.id, channel: r.channel, deltaAtomic: String(r.delta), decimals: DECIMALS, trigger: r.trigger || null, at: Number(r.at) }));
}

// ---------------------------------------------------------------------------
// Settlement of one channel, one holder at a time across replicas.
// ---------------------------------------------------------------------------
const NOTHING_TO_SETTLE = /nothing to settle|no voucher to settle/i;
/** Settle `channelId` now: the largest accepted voucher at or below spend.
 *  Returns "settled", "nothing", "busy" (another holder is settling) or
 *  "failed". Never throws. */
export async function settleMppSessionChannel(channelId, { log = console.warn } = {}) {
  const e = getEngine();
  if (!e || signingHalted()) return "failed";
  const lockKey = `settle-lock:${lower(channelId)}`;
  const owner = randomUUID();
  let held = false;
  try {
    held = await e.store.tryClaim(lockKey, Date.now() + 120_000, owner);
    if (!held) return "busy";
    const client = await e.getClient();
    await Session.Server.settle(e.store, client, channelId, { account: e.account, onSessionSettlement: recordSessionSettlement });
    health.settleFailures = 0;
    return "settled";
  } catch (err) {
    if (err?.name === "SettlementCheckpointError") { health.settleFailures = 0; return "settled"; }
    if (NOTHING_TO_SETTLE.test(String(err?.message || ""))) return "nothing";
    health.settleFailures++;
    health.settleFailedAt = Date.now();
    try { log(`[mpp-session] settle failed for channel ${String(channelId).slice(0, 12)}: ${String(err?.shortMessage || err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
    return "failed";
  } finally {
    if (held) { try { await e.store.releaseClaim(lockKey, owner); } catch { /* the claim expires on its own */ } }
  }
}
const withTimeout = (p, ms) => new Promise((resolve) => {
  const t = setTimeout(() => resolve("timeout"), ms);
  t.unref?.();
  p.then((v) => { clearTimeout(t); resolve(v); }, () => { clearTimeout(t); resolve("failed"); });
});

// ---------------------------------------------------------------------------
// One charged call: kept on a final 200, given back otherwise.
// ---------------------------------------------------------------------------
const CALL = Symbol("agent402.mppSessionCall");
/** The session call a request was charged as, or null. Own symbol only. */
export function mppSessionCallOf(req) {
  return req !== null && typeof req === "object" && Object.hasOwn(req, CALL) ? req[CALL] : null;
}

/** Whether a session call's hold is kept as a charge: its answer ended 200
 *  (isBookedAnswer, src/chargeable-answer.js: the one answer the sale booking
 *  books; a 3xx gives the hold back) with the buyer still there. Synchronous, so the books and the gate read
 *  the same verdict whichever finish listener runs first. */
export function mppSessionCallKept(req, res) {
  const call = mppSessionCallOf(req);
  if (!call) return false;
  if (call.state === "charged") return true;
  return call.state === "held" && isBookedAnswer(res?.statusCode) && !isStoredAnswer(res) && !clientGoneBeforeFirstByte(req);
}
// An answer served again from the idempotency store (src/idempotency.js): the
// first serving was the charge, so this one's hold goes back, as a credits
// hold does.
function isStoredAnswer(res) {
  try { return String(res.getHeader("X-Idempotent-Replay") ?? "").toLowerCase() === "true" || String(res.getHeader("X-Replayed-Answer") ?? "") === "1"; } catch { return false; }
}
/** Give back the hold of a session call whose route never ran (the buyer was
 *  gone before the call started). No ticket is needed: nothing was spent.
 *  True when this call gave it back; false for any other request. */
export function releaseMppSessionCall(req, httpStatus = 499) {
  const call = mppSessionCallOf(req);
  return call && typeof call.giveBack === "function" ? call.giveBack(httpStatus) : false;
}
// The owner every hold this process writes names, and the hold's lease.
const HOLD_OWNER = randomUUID();
const leaseLive = (h, now) => Number(h?.leaseUntil) > now;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
// A call whose buyer left before the first byte keeps its lease while its
// route runs, at most this long (a route that never ends its answer).
const HANGUP_LEASE_CAP_MS = 30 * 60_000;
// How often a hung-up call's owed branch asks a store that does not answer.
let keepRounds = { rounds: 10, pauseMs: 2_000 };
/** Tests: the owed branch's rounds and pause (null restores the defaults). */
export function __setMppSessionKeepRoundsForTests(v) { keepRounds = v ? { ...keepRounds, ...v } : { rounds: 10, pauseMs: 2_000 }; }
/** Renew a running call's lease on its hold. Resolves "renewed", "taken"
 *  (the sweep reclaimed it, or it is off the list) or "unknown". */
async function renewHold(call, leaseMs) {
  const e = getEngine();
  if (!e) return "unknown";
  try {
    return await e.store.holds.update(call.callId, (cur) => (cur && !cur.reclaimed
      ? { op: "set", value: { ...cur, owner: HOLD_OWNER, leaseUntil: Date.now() + leaseMs }, result: "renewed" }
      : { op: "noop", result: "taken" }));
  } catch { noteStoreFault(); return "unknown"; }
}
/** The serving request keeps its hold: removed in one atomic step that finds
 *  no sweep's mark on it. Its acceptance record is marked kept FIRST, so a
 *  record that outlives the hold is never read as a call to give back (nor is
 *  its hold: the sweep reads the mark); it is then removed. Resolves "mine",
 *  "taken" (a sweep reclaimed it, or it is off the list), "unknown" (marked
 *  kept, but the store did not answer the take; the hold stays and no sweep
 *  gives it back) or "unmarked" (the mark did not land; nothing changed). */
async function keepHold(call) {
  const e = getEngine();
  if (!e) return "unknown";
  const take = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await e.store.holds.update(call.callId, (cur) => (cur && !cur.reclaimed
          ? { op: "delete", result: "mine" }
          : { op: "noop", result: "taken" }));
      } catch { noteStoreFault(); await pause(200 * (attempt + 1)); }
    }
    return "unknown";
  };
  // The mark is conditional in the record's own atomic step: a record a
  // give-back claimed (or already decided and removed) is never marked kept,
  // so the keep and the give-back never both decide one acceptance.
  const markKept = async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await e.store.accepts.update(call.callId, (cur) => {
          if (cur?.kept) return { op: "noop", result: "marked" };
          if (!cur || cur.returning || cur.returned) return { op: "noop", result: "claimed" };
          return { op: "set", value: { ...cur, kept: Date.now() }, result: "marked" };
        });
      } catch { noteStoreFault(); await pause(200 * (attempt + 1)); }
    }
    return "failed";
  };
  // The hold leaves the books only once its record says kept. A record the
  // give-back claimed first: its price went (or is going) back under the
  // call's own key, so this 200 is "taken" and charged again under its own.
  const mark = await markKept();
  if (mark === "failed") return "unmarked";
  if (mark === "claimed") return "taken";
  const kept = await take();
  if (kept === "mine") {
    try { await e.store.accepts.remove(call.callId); } catch { noteStoreFault(); }
    // Served and kept: its room for a give-back goes back to the channel.
    await releaseHeld(call);
  }
  return kept;
}
/** A sweep takes a hold whose lease lapsed: marked `reclaimed` in one atomic
 *  step, so a request that ends after it cannot also keep it. Resolves
 *  "reclaimed", "live" (the lease is running) or "gone". */
async function reclaimHold(id, now) {
  const e = getEngine();
  return e.store.holds.update(id, (cur) => {
    if (!cur) return { op: "noop", result: "gone" };
    if (leaseLive(cur, now)) return { op: "noop", result: "live" };
    return cur.reclaimed ? { op: "noop", result: "reclaimed" } : { op: "set", value: { ...cur, reclaimed: now }, result: "reclaimed" };
  });
}
/** A 200 whose hold a sweep already gave back: the credit is settled first
 *  under the call's own key (so it is applied once, whoever asked), then the
 *  price is charged to the channel again under the call's recharge key, so
 *  the answer served is collected. A refusal is marked served (charged once,
 *  owed nothing). The hold then leaves through decideHold (served). Resolves
 *  "recharged", "kept", or why neither. */
async function rechargeTakenCall(call, log) {
  const e = getEngine();
  if (!e) return "failed";
  const how = await creditMppSessionCall(call);
  let label = `credit-${how}`;
  if (how === "credited") {
    try {
      await Session.Server.charge(e.store, call.channelId, call.amountAtomic, { idempotencyKey: `a402-recharge:${call.callId}` });
      label = "recharged";
    } catch (err) {
      try { log(`[mpp-session] the recharge of a call served after its hold was given back failed: ${String(err?.shortMessage || err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
      label = "failed";
    }
  }
  if (how === "unknown") {
    // The store did not answer the credit: the hold stays for the sweep
    // (decideHold's unknown rule), marked served on its own row, so the sweep
    // decides it as this 200 would (credit, then recharge; a refusal marked
    // served), never as a call that may not have run. A mark that does not
    // land either: the hold leaves as kept (a served call is never owed and
    // never given back blind), and the call is named for the operator.
    if (await markHoldServed(call)) { await decideHold(call, how, { served: "yes" }); return label; }
    await decideHold(call, "kept");
    return "credit-unknown-unmarked";
  }
  await decideHold(call, how, { served: "yes" });
  if (how === "declined" || how === "capacity") {
    // One already booked owed (a call older than any call may answer) is
    // named for the operator.
    const r = call.declineMark;
    label = r === "claimed" || r === "served" ? "kept" : `credit-declined-${r}`;
  }
  return label;
}

/** A 200's hold, left for the sweep, says so on its own row. Resolves
 *  whether the mark is there. Never throws. */
async function markHoldServed(call) {
  const e = getEngine();
  if (!e) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await e.store.holds.update(call.callId, (cur) => (!cur ? { op: "noop", result: false }
        : cur.served ? { op: "noop", result: true }
        : { op: "set", value: { ...cur, served: Date.now() }, result: true }));
    } catch { noteStoreFault(); await pause(200 * (attempt + 1)); }
  }
  return false;
}

/** Whether an acceptance record is one this server wrote for a call: its MAC
 *  verifies, a channel id, a positive integer amount no dearer than a session
 *  carries, a time. Anything else is never credited from. */
function acceptanceShapeOk(rec, cfg = mppSessionConfig()) {
  if (!rec || !CHANNEL_ID_RE.test(String(rec.channel || ""))) return false;
  if (!/^\d{1,30}$/.test(String(rec.amount || "")) || !Number.isSafeInteger(rec.at)) return false;
  const want = Buffer.from(acceptanceMac(rec.id, rec.channel, rec.amount, rec.at), "hex");
  const got = Buffer.from(/^[0-9a-f]{64}$/.test(String(rec.mac || "")) ? rec.mac : "", "hex");
  if (!secretEqual(got, want)) return false;
  const amount = BigInt(rec.amount);
  return amount > 0n && amount <= usdToBaseUnits(cfg.channelMaxUsd, DECIMALS);
}

/** Give back the call an acceptance record names (a voucher accepted whose
 *  call never ran or was never decided), under the call's own credit key, so
 *  a credit already made for it is not made again. Resolves "credited",
 *  "declined" (booked through `onCreditRefused`), "kept" (its call was served:
 *  never given back), "malformed", "missing" (no
 *  record: nothing was accepted, or it is already decided), "returned" (its
 *  give-back was decided before: nothing more is credited), "unknown" or
 *  "failed". Never throws. */
export async function reconcileMppSessionAcceptance(callId, { onCreditRefused = () => {}, log = console.warn } = {}) {
  const e = getEngine();
  if (!e) return "failed";
  let rec;
  try { rec = await e.store.accepts.get(String(callId)); } catch { noteStoreFault(); return "unknown"; }
  if (!rec) return "missing";
  // A record its call marked kept: that call was served and charged, so it
  // is never given back; the leftover record only leaves the books.
  if (rec.kept) {
    try { await e.store.accepts.remove(String(callId)); } catch { noteStoreFault(); }
    return "kept";
  }
  if (!acceptanceShapeOk(rec)) {
    try { log(`[mpp-session] an acceptance record of an unknown shape was not credited from and was dropped (${String(callId).slice(0, 12)})`); } catch { /* logging only */ }
    try { await e.store.accepts.remove(String(callId)); } catch { noteStoreFault(); }
    return "malformed";
  }
  // Claimed for the give-back in the record's own atomic step: a keep that
  // comes after reads the claim and never marks the record kept. A record
  // whose give-back is already decided (its removal did not land) only
  // leaves the books: never credited again, whatever the channel's credit
  // markers still hold.
  let claim;
  try {
    claim = await e.store.accepts.update(String(callId), (cur) => {
      if (!cur) return { op: "noop", result: "missing" };
      if (cur.kept) return { op: "noop", result: "kept" };
      if (cur.returned) return { op: "noop", result: "returned" };
      // A late hold marked it running (GIVEBACK_LATE_HOLD): its call is the
      // hold's to decide, until the mark is older than a hold can be young.
      if (!cur.returning && Number(cur.running) > Date.now() - mppSessionConfig().holdStaleSeconds * 1000) return { op: "noop", result: "running" };
      return cur.returning ? { op: "noop", result: "claimed" } : { op: "set", value: { ...cur, returning: Date.now() }, result: "claimed" };
    });
  } catch { noteStoreFault(); return "unknown"; }
  if (claim === "missing" || claim === "running") return claim;
  if (claim === "kept") {
    try { await e.store.accepts.remove(String(callId)); } catch { noteStoreFault(); }
    return claim;
  }
  if (claim === "returned") {
    // Decided and booked: its record and any hold leave the books, and its
    // entry settles.
    const done = { channelId: lower(rec.channel), callId: String(callId), creditOutcome: Promise.resolve(String(rec.returned)) };
    await decideHold(done, "returned");
    return claim;
  }
  const call = { channelId: lower(rec.channel), callId: String(callId), amountAtomic: BigInt(rec.amount) };
  const how = await creditMppSessionCall(call);
  // Its call never ran (a record no hold accounts for), so a refusal is owed:
  // booked once, by every ask that finds the mark (one evidence). The mark on
  // the record (written once the outcome is final) only spares a later pass
  // the channel's step. The decision is the channel's: only the ask that made
  // it reports the give-back; any other read it back and reports "returned".
  const r = await decideHold(call, how, {
    served: "no",
    book: (h) => onCreditRefused({ tx: `mpp-session-credit:${call.callId}`, wire: MPP_SESSION_WIRE, network: "tempo", payer: null, priceUsd: usdOf(call.amountAtomic) }, h),
    onFinal: () => e.store.accepts.update(String(callId), (cur) => (cur && !cur.returned
      ? { op: "set", value: { ...cur, returned: how }, result: true }
      : { op: "noop", result: false })).catch(() => noteStoreFault()),
  });
  if (how === "unknown") return how;
  if (r === "left" && (how === "declined" || how === "capacity") && !["claimed", "booking", "booked", "served"].includes(call.declineMark)) return "unknown";
  return call.creditDecided ? how : "returned";
}

/** Give a call's hold back to its channel, once. Resolves one of the four
 *  outcomes of a credit attempt:
 *   - "credited": the channel took the price back;
 *   - "declined": the channel cannot take it (settled past it, closing or
 *     closed);
 *   - "capacity": the channel holds as many credit markers as it may, so
 *     it cannot take the price back either: a refusal like "declined",
 *     recorded on the channel the same way, never retried, and never a
 *     store fault (it pauses no offer and moves no status word);
 *   - "unknown": the store did not answer (the write may or may not have
 *     landed; the same key answers on retry).
 *  Never throws. Once it resolves, `call.creditDecided` says whether this ask
 *  made the decision (true) or read one made before (false). What the hold
 *  becomes is decided from the outcome by decideHold, never here.
 *
 *  Exactly once, whatever the timing and whatever the faults: the decision
 *  is written into the channel's own record, in the same atomic step as the
 *  credit, under the call's id (`a402GiveBacks`), and an ask that finds it
 *  there changes nothing and reads it back. The channel's credit markers
 *  expire after a day; this entry is kept while a give-back can be asked
 *  again (keptGiveBacks: never before it settles), so a record whose removal
 *  failed is never credited twice. */
export async function creditMppSessionCall(call) {
  if (!call || call.amountAtomic <= 0n) { if (call) call.creditDecided ??= false; return "credited"; }
  if (call.creditOutcome) return call.creditOutcome;
  const e = getEngine();
  if (!e) return "unknown";
  // A request that has run longer than a decision is kept never asks for its
  // own credit: its hold is left to the sweep, which decides from the books.
  if (Number(call.startedAt) > 0 && Date.now() - call.startedAt > CALL_ASK_MAX_MS) {
    health.unrecovered++;
    health.unrecoveredAt = Date.now();
    return "unknown";
  }
  call.creditOutcome = (async () => {
    for (let attempt = 0; attempt < 3; attempt++) {
      const step = { prior: null, decided: false, capacity: false };
      try {
        const r = await Session.Server.credit(giveBackStore(e.store, call.callId, step), call.channelId, call.amountAtomic, { idempotencyKey: `a402-call:${call.callId}`, maxMarkers: CREDIT_MARKER_MAX });
        if (step.prior) { call.creditDecided = false; return step.prior; }
        if (r?.status !== "unknown") { call.creditDecided = step.decided; return r?.status === "credited" ? "credited" : "declined"; }
      } catch (err) {
        if (step.prior) { call.creditDecided = false; return step.prior; }
        // The marker cap: written down on the channel in the step that found
        // it (giveBackStore), final, and the channel's answer, not a fault.
        if (step.capacity && isMarkerCapacityError(err)) { call.creditDecided = true; return "capacity"; }
        noteStoreFault();
      }
      await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
    }
    return "unknown";
  })();
  return call.creditOutcome;
}
// The channel's credit markers: a give-back writes one that lives a day. A
// content call is accepted only while live markers plus holds in flight
// (`a402Held`) are under CREDIT_MARKER_CAP (recordingStore, in the
// acceptance's own atomic step); the give-back's credit step trades the
// call's entry for its marker in one step, and every other end of a hold
// takes the entry off (releaseHeld), so each accepted hold has its marker's
// room. mppx refuses a credit past CREDIT_MARKER_MAX ("capacity"): the slack
// over the cap is for the recharge of a 200 whose hold a sweep took, the one
// marker no hold reserves.
const CREDIT_MARKER_CAP = 1024;
const CREDIT_MARKER_MAX = CREDIT_MARKER_CAP + 64;
const HELD = "a402Held";
const heldCount = (channel) => Object.keys(channel?.[HELD] && typeof channel[HELD] === "object" ? channel[HELD] : {}).length;
const withoutHeld = (channel, callId) => {
  if (!channel?.[HELD]?.[callId]) return channel;
  const held = { ...channel[HELD] };
  delete held[callId];
  return { ...channel, [HELD]: held };
};
/** A hold that ended without a give-back (kept, or decided before) takes its
 *  call's entry off the channel's holds in flight. Never throws; one that
 *  does not land is recounted by the sweep (reconcileHeld). */
async function releaseHeld(call) {
  const e = getEngine();
  if (!e || !call?.channelId) return false;
  try {
    return await e.store.update(lower(call.channelId), (cur) => (cur?.[HELD]?.[call.callId]
      ? { op: "set", value: withoutHeld(cur, call.callId), result: true }
      : { op: "noop", result: false }));
  } catch { noteStoreFault(); return false; }
}
const isMarkerCapacityError = (err) => /idempotency marker capacity/i.test(String(err?.message || ""));
function liveMarkerCount(channel, now = Date.now()) {
  let n = 0;
  for (const m of Object.values(channel?.idempotencyMarkers || {})) if (Number(m?.expiresAt) > now) n++;
  return n;
}

// The give-back decisions a channel's record keeps, by call id. An entry
// leaves only once it is SETTLED (its acceptance record and its hold both
// left the books, so no sweep can ask for it again: the record is written
// once per call, and a hold added after it left is turned away at the gate,
// GIVEBACK_LATE_HOLD) and then only after GIVEBACK_SETTLED_KEEP_MS, longer
// than any call this server lets ask for its own credit (CALL_ASK_MAX_MS).
// An unsettled entry is never dropped, whatever the count: those are bounded
// by store faults, never by how many calls a payer makes.
const GIVEBACKS = "a402GiveBacks";
const GIVEBACK_SETTLED_KEEP_MS = 2 * 86_400_000;
const CALL_ASK_MAX_MS = 86_400_000;
function keptGiveBacks(map, now) {
  return Object.fromEntries(Object.entries(map && typeof map === "object" ? map : {})
    .filter(([, v]) => !(Number(v?.settledAt) > 0) || Number(v.settledAt) > now - GIVEBACK_SETTLED_KEEP_MS));
}
/** A give-back whose record and hold both left the books: its entry may age
 *  out (keptGiveBacks). Never throws; a mark that does not land keeps it. */
async function settleGiveBack(call) {
  const e = getEngine();
  if (!e || !call?.channelId) return;
  try {
    await e.store.update(lower(call.channelId), (cur) => {
      const g = cur?.[GIVEBACKS]?.[call.callId];
      if (!g || Number(g.settledAt) > 0) return { op: "noop", result: false };
      const now = Date.now();
      const entries = keptGiveBacks(cur[GIVEBACKS], now);
      entries[call.callId] = { ...g, settledAt: now };
      return { op: "set", value: { ...cur, [GIVEBACKS]: entries }, result: true };
    });
  } catch { noteStoreFault(); }
}
// A refusal (declined or capacity) is owed back once, and never for a call
// that was served. Its entry on the channel takes marks in atomic steps:
// `booking` (an ask that knows the call was not served claims the booking),
// then `booked` once the owed row is written; or `served` (a 200 that ended
// after a sweep took its hold and the channel could not take it back:
// charged once, owed nothing). An ask that finds `booking` without `booked`
// books it again under the same evidence (the claimer's row may not have
// been written: its claim's answer was lost, or it stopped), and the refund
// ledger writes that evidence once. The one path that cannot know whether
// its call is still running, the sweep's give-back of a hold whose lease
// lapsed, books only once the call is older than any call may still answer
// (DECLINE_BOOK_AFTER_MS, past CALL_ASK_MAX_MS, the age after which a call no
// longer takes the `served` mark for itself).
const DECLINE_BOOK_AFTER_MS = CALL_ASK_MAX_MS + 3_600_000;
/** One atomic mark on a call's refusal. `mark` "booking" resolves "claimed"
 *  (this ask set it), "booking" (claimed before, not yet booked), "booked",
 *  "served", "none" (no refusal on the channel for the call) or "unknown";
 *  "booked" (set once the row is written) resolves "claimed", "booked" or
 *  "served";
 *  "served" resolves "claimed", "served", "booking" or "booked". Never
 *  throws. */
async function markDecline(call, mark) {
  const e = getEngine();
  if (!e) return "unknown";
  try {
    return await e.store.update(lower(call.channelId), (cur) => {
      const g = cur?.[GIVEBACKS]?.[call.callId];
      if (!g || g.outcome === "credited") return { op: "noop", result: "none" };
      const set = () => ({ op: "set", value: { ...cur, [GIVEBACKS]: { ...cur[GIVEBACKS], [call.callId]: { ...g, [mark]: Date.now() } } }, result: "claimed" });
      if (Number(g.booked) > 0) return { op: "noop", result: "booked" };
      if (Number(g.served) > 0) return { op: "noop", result: "served" };
      if (mark === "booked") return set();
      if (Number(g.booking) > 0) return { op: "noop", result: "booking" };
      return set();
    });
  } catch { noteStoreFault(); return "unknown"; }
}
/** Tests: the decline marks of a call. */
export function __markMppSessionDeclineForTests(call, mark) { return markDecline(call, mark); }
/** The decline marks of a call as they stand, read only. Resolves "booked",
 *  "served", "booking", "unmarked", "none" (no refusal on the channel for the call) or
 *  "unknown". Never throws. */
async function readDecline(call) {
  const e = getEngine();
  if (!e) return "unknown";
  try {
    const g = (await e.store.get(lower(call.channelId)))?.[GIVEBACKS]?.[call.callId];
    if (!g || g.outcome === "credited") return "none";
    return Number(g.booked) > 0 ? "booked" : Number(g.served) > 0 ? "served" : Number(g.booking) > 0 ? "booking" : "unmarked";
  } catch { noteStoreFault(); return "unknown"; }
}

/**
 * THE ONE PLACE A HOLD LEAVES THE BOOKS. No other path in this module removes
 * a hold or the acceptance record beside it after a give-back was asked for
 * (scripts/test-mpp-sessions.js holds the source to it); the keep's own
 * atomic take (keepHold) is the one other way off the list, for a 200.
 *
 * `how` is what was decided for the call:
 *  - a credit attempt's outcome (creditMppSessionCall): "credited",
 *    "declined", "capacity" or "unknown";
 *  - "kept": its call was served and kept (its record says so);
 *  - "returned": its give-back was decided, and booked, by an earlier ask
 *    whose removal did not land;
 *  - "elsewhere": its acceptance record's own give-back decides the call (a
 *    hold listed late, GIVEBACK_LATE_HOLD): the hold alone leaves;
 *  - "unrecorded": a hold past every ask whose give-back no store holds:
 *    listed off for the operator, never credited blind.
 * `served` is what the asker knows of the call:
 *  - "no": not served (it never ran, ended other than 200, or its buyer left
 *    before the first byte): a refusal is owed;
 *  - "unknown": the sweep, which cannot tell whether a call still running
 *    ends 200: a refusal is owed only once the call is older than any call
 *    may answer (`ageMs` past DECLINE_BOOK_AFTER_MS), or once an ask that
 *    knew has marked it booked or served;
 *  - "yes": a 200 whose hold a sweep took: a refusal is marked served
 *    (charged once, owed nothing), and the hold leaves whatever the store
 *    answered, so no later ask gives back or books a call that was served.
 *
 * Otherwise the hold leaves only on a final outcome and, for a refusal
 * ("declined" or "capacity"), only once the channel's entry carries its
 * `booked` or `served` mark: "unknown" leaves the hold listed for the sweep
 * and books nothing, and so does a mark the store did not take. The ask that
 * claims the booking (`booking`), or finds it claimed and not yet booked,
 * books it through `book(how)` and then marks it `booked`, always under the
 * one evidence every path uses (`mpp-session-credit:<call id>`, written once
 * by the refund ledger), so a claim whose acknowledgement was lost is still
 * booked, and once. `onFinal`
 * runs once the outcome is final, before the removal. Resolves "removed",
 * "stuck" (final, but the removal did not land) or "left"; never throws.
 */
async function decideHold(call, how, { served = "no", book = null, ageMs = 0, onFinal = null } = {}) {
  let final = false;
  if (how === "credited" || how === "kept" || how === "returned" || how === "elsewhere" || how === "unrecorded") final = true;
  else if (how === "declined" || how === "capacity") {
    if (served === "yes") {
      call.declineMark = await markDecline(call, "served");
      final = true;
    } else {
      const owed = served === "no" || ageMs > DECLINE_BOOK_AFTER_MS;
      const r = owed ? await markDecline(call, "booking") : await readDecline(call);
      call.declineMark = r;
      if (r === "claimed" || r === "booking") {
        // Claimed now, or claimed before and not yet booked: the row is
        // written (once, by its evidence), then marked booked. A mark that
        // does not land leaves the hold: the next ask books it again under
        // the same evidence.
        if (typeof book === "function") { try { book(how); } catch { /* booking only */ } }
        final = (await markDecline(call, "booked")) !== "unknown";
      } else if (r === "booked" || r === "served") final = true;
    }
  }
  // "unknown" is never final, a served call's included: its hold stays for
  // the sweep (a 200's hold carries its `served` mark, rechargeTakenCall).
  if (!final) return "left";
  // An end with no give-back of its own takes the call's hold in flight off
  // the channel (a credit's own step already traded it for its marker).
  if (how === "kept" || how === "returned" || how === "unrecorded") await releaseHeld(call);
  if (typeof onFinal === "function") { try { await onFinal(); } catch { /* the removal decides */ } }
  // "stuck": decided, but the removal did not land (the next ask reads the
  // same decision back and removes it).
  return (await removeHold(call, how === "elsewhere" ? "hold" : "both")) ? "removed" : "stuck";
}
/** decideHold's removal: the hold, and unless `what` is "hold" the
 *  acceptance record beside it (then its give-back entry is settled). Either
 *  one left behind by a failed write is decided again by the sweep, under
 *  the same key: the channel's entry answers. */
async function removeHold(call, what) {
  const e = getEngine();
  if (!e) return false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      if (what === "hold") await e.store.holds.remove(call.callId);
      else { await Promise.all([e.store.accepts.remove(call.callId), e.store.holds.remove(call.callId)]); await settleGiveBack(call); }
      return true;
    } catch { noteStoreFault(); await pause(200 * (attempt + 1)); }
  }
  return false;
}
/** The store a credit is made through: the channel's update step reads the
 *  call's recorded give-back first (found: nothing changes, `step.prior` is
 *  its outcome) and otherwise writes the credit's outcome beside the credit,
 *  in the one atomic step (`step.decided` when this step made it). */
function giveBackStore(store, callId, step) {
  const markerKey = `credit:a402-call:${callId}`;
  return {
    ...store,
    update: (key, fn, opts) => store.update(key, (cur) => {
      step.prior = null;
      step.decided = false;
      // Always run: the credit reads its own answer from this run.
      const change = fn(cur);
      const prior = cur?.[GIVEBACKS]?.[callId];
      if (prior) {
        step.prior = prior.outcome === "credited" ? "credited" : prior.outcome === "capacity" ? "capacity" : "declined";
        return { op: "noop", result: step.prior === "credited" ? { status: "credited", channel: cur, replayed: true } : { status: "declined", reason: prior.outcome, channel: cur, replayed: true } };
      }
      // The channel's marker cap: the refusal is written down in this same
      // step, so it is final and read back by every later ask (mppx then
      // throws its capacity error, which the asker reads as "capacity").
      if (cur && change?.result === "capacity") {
        step.capacity = true;
        step.decided = true;
        const entries = keptGiveBacks(cur[GIVEBACKS], Date.now());
        entries[callId] = { outcome: "capacity", at: Date.now() };
        return { op: "set", value: { ...withoutHeld(cur, callId), [GIVEBACKS]: entries }, result: "capacity" };
      }
      if (!cur || !change || change.op === "delete") return change;
      const base = change.op === "set" ? change.value : cur;
      const marker = base?.idempotencyMarkers?.[markerKey];
      if (!marker || marker.outcome === "charged") return change;
      // A marker this step wrote is this step's decision; one already there
      // was decided before (it is written down here all the same).
      const had = cur?.idempotencyMarkers?.[markerKey];
      step.decided = !had || String(had.expiresAt) !== String(marker.expiresAt);
      const now = Date.now();
      const entries = keptGiveBacks(base[GIVEBACKS], now);
      entries[callId] = { outcome: String(marker.outcome), at: now };
      // The call's hold in flight becomes its marker, in this same step.
      const value = { ...withoutHeld(base, callId), [GIVEBACKS]: entries };
      const answer = change.result && typeof change.result === "object" && "channel" in change.result ? { ...change.result, channel: value } : change.result;
      return { op: "set", value, result: answer };
    }, opts),
  };
}

// The decision for each hung-up request, kept off the request object.
const hungUpDecided = new WeakMap();
/**
 * A buyer who left before the first byte of a session call's answer. The hold
 * goes back to the channel only where every other rail would not have taken
 * the charge: a GRANTED forgiveness ticket recorded as abandoned (`spent`, so
 * the budget bounds the credit), no connector that merely stopped waiting
 * (`reason` null) and no lasting effect. Anything else keeps the charge:
 * the answer is `{ deferred: true, decided }`, and `decided` resolves once the
 * hold is taken atomically, to `{ row }` for the caller to book as owed, or to
 * `{ credited: true, outcome }` when a sweep took the hold first (its credit
 * is the outcome; nothing is owed). Asked again after that, the final answer
 * is returned. A credit the channel cannot take is handed to
 * `onCreditRefused(row, how)`. One decision per request: exactly one of
 * credit, owed or keep.
 */
export function mppSessionHungUp(req, { forgiven = false, spent = false, lastingEffect = false, reason = null, row = {}, onCredited = () => {}, onCreditRefused = () => {}, log = console.warn } = {}) {
  const call = mppSessionCallOf(req);
  if (!call) return null;
  const prior = hungUpDecided.get(req);
  if (prior) return prior;
  // Already decided by the answer's own end (kept, or given back): nothing more.
  if (call.state !== "held") return call.state === "charged" ? null : { credited: true, outcome: call.creditOutcome || Promise.resolve("credited") };
  // A sweep already took the hold (its lease lapsed while the call ran): it is
  // given back under the call's own key, never also booked as owed.
  // The buyer left before the first byte: nothing was served, so a refusal is
  // owed, booked under the one evidence every ask books it under, so one
  // refusal is one row whoever decides it. Whatever the outcome, the hold
  // leaves only through decideHold: an "unknown" books nothing and leaves it
  // to the sweep, which asks under the same key.
  const settle = (how) => decideHold(call, how, {
    served: "no",
    book: (h) => onCreditRefused({ ...row, tx: `mpp-session-credit:${call.callId}`, wire: MPP_SESSION_WIRE, network: "tempo", payer: call.payer ?? row.payer ?? null, priceUsd: call.priceUsd }, h),
  });
  if (call.reclaimed) {
    call.state = "hung-up";
    call.stopLease?.();
    const answer = { credited: true, outcome: creditMppSessionCall(call).then(async (how) => { await settle(how); return how; }) };
    hungUpDecided.set(req, answer);
    return answer;
  }
  const owed = { ...row, tx: `mpp-session-hangup:${call.callId}`, wire: MPP_SESSION_WIRE };
  let answer;
  if (forgiven === true && spent === true && lastingEffect !== true && !reason) {
    call.state = "hung-up";
    // Decided here, so the lease stops: a credit that does not land leaves
    // the hold to the sweep, which asks under the same key (applied once).
    call.stopLease?.();
    const outcome = creditMppSessionCall(call).then(async (how) => {
      if (how === "credited") { try { onCredited(); } catch { /* booking only */ } }
      await settle(how);
      return how;
    });
    answer = { credited: true, outcome };
  } else {
    // The charge stands, but only once this request takes the hold off the
    // books in the one atomic step a keep uses (its record marked kept first):
    // a sweep that took it first gave the price back, and that credit is the
    // one outcome, with no owed row. The lease runs until the take is decided.
    call.state = "hung-up-charged";
    const decided = (async () => {
      let how = "unmarked";
      for (let round = 0; round < keepRounds.rounds && (how === "unknown" || how === "unmarked"); round++) {
        how = await keepHold(call);
        if (how === "unknown" || how === "unmarked") await pause(keepRounds.pauseMs);
      }
      return how;
    })().then((how) => {
      call.stopLease?.();
      let final;
      if (how === "mine" || how === "unknown") {
        // Off the books, or marked kept (no sweep gives a kept hold back): owed.
        final = { row: owed };
      } else if (how === "taken") {
        // The sweep's credit, asked again under the same key: applied once.
        final = { credited: true, outcome: creditMppSessionCall(call).then(async (c) => { await settle(c); return c; }) };
      } else {
        // The kept mark reported failure on every try: the hold stays listed
        // with its lease stopped. If the mark truly did not land, the sweep
        // gives it back; if it landed unacknowledged, the sweep reads it kept
        // and nothing is owed or given back. Neither is booked blindly: the
        // call is counted unrecovered (the status word reads attention) and
        // named for the operator to reconcile by hand.
        health.unrecovered++;
        health.unrecoveredAt = Date.now();
        try { log(`[mpp-session] UNRECOVERED: a hang-up's hold could not be decided (store did not answer); reconcile call ${call.callId} on channel ${call.channelId} by hand`); } catch { /* logging only */ }
        final = { credited: true, outcome: Promise.resolve("left-to-sweep") };
      }
      hungUpDecided.set(req, final);
      return final;
    });
    answer = { deferred: true, decided };
  }
  hungUpDecided.set(req, answer);
  return answer;
}

const problemOf = (err) => {
  // An mppx payment error words itself for the buyer; anything else is ours.
  if (err instanceof Errors.PaymentError && typeof err.toProblemDetails === "function") {
    const doc = err.toProblemDetails();
    const status = Number(doc?.status);
    return { type: doc.type, title: doc.title, status: status >= 400 && status < 500 ? status : 402, detail: String(doc.detail || doc.title || "Payment verification failed.").slice(0, 300) };
  }
  return null;
};
function sendProblemDoc(res, doc) {
  res.status(doc.status || 402);
  res.setHeader("Content-Type", PROBLEM_CONTENT_TYPE);
  res.setHeader("Cache-Control", "no-store");
  return res.send(JSON.stringify(doc));
}

function capturedRequestOf(req, baseUrl) {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (typeof v === "string") headers.set(k, v);
    else if (Array.isArray(v)) headers.set(k, v.join(", "));
  }
  const url = new URL(req.originalUrl || req.url || "/", baseUrl || "http://localhost");
  const len = Number(req.headers?.["content-length"]);
  return { headers, hasBody: (Number.isFinite(len) && len > 0) || req.headers?.["transfer-encoding"] !== undefined, method: req.method, url };
}

/**
 * INBOUND gate for `Authorization: Payment` credentials on a tempo/session
 * challenge. Mounted before the Tempo charge gate (which refuses every
 * session credential as not its own). Null when sessions are not configured.
 *
 * @param {object} o
 * @param {string} o.secretKey MPP_SECRET_KEY
 * @param {string} o.realm this server's host
 * @param {string} o.baseUrl this server's public origin
 * @param {(method, path, req) => object|null} o.priceFor the route's price and `sessionEligible`
 * @param {(req) => object|null} [o.preValidate] an input refusal `{ status, body, headers }` before any charge
 * @param {(req, row, how) => void} [o.onCreditRefused] book a hold the channel could not take back
 * @param {(req, call) => void} [o.onCharged] a call kept on a final 200
 */
export function createMppSessionGate({ secretKey, realm, baseUrl, priceFor, preValidate = null, onCreditRefused = () => {}, onCharged = () => {}, log = console.warn, shared = null } = {}) {
  if (!mppSessionsConfigured() || !secretKey) return null;
  if (shared) useMppSessionSharedStore(shared);
  // Idempotency-Key on a session call. A voucher is a new credential on every
  // call (it must raise the channel's total), so the key cannot bind to it as
  // it does to an x402 payment: it binds to the channel, the route, the query
  // and the body. A key already served on that channel, or one whose first
  // call is still running, is refused BEFORE anything is held, so a replay
  // never charges twice; a call that did not end 200 frees its key for a retry.
  const idem = shared || createMemoryLimits();
  // Per-payer reservations in flight (the shared store across replicas, else
  // this process's own): a call adds its price before its hold and takes it
  // off once the hold is in the channel's `spent` (or did not happen).
  const localLimits = createMemoryLimits();
  const PAYER_PENDING = "mpp-session-payer-pending", PAYER_PENDING_TTL_MS = 10 * 60_000;
  const IDEM_SERVED_MS = 24 * 3_600_000, IDEM_RUNNING_MS = 10 * 60_000;
  const idemKeyOf = (req, channelId, { asSent = false } = {}) => {
    const k = req.headers?.["idempotency-key"];
    if (typeof k !== "string" || !k || k.length > 256) return null;
    const url = String(req.originalUrl || req.url || "");
    const qs = url.includes("?") ? url.slice(url.indexOf("?")) : "";
    let body = "-";
    try { body = req.body && typeof req.body === "object" && bodyHasInput(req.body) ? (asSent ? bodyDigestAsSentOf(req) : bodyDigestOf(req)) : "-"; } catch { body = "-"; }
    return createHash("sha256").update(`${channelId}\n${req.method} ${req.path}${qs}\n${body}\n${k}`).digest("hex");
  };
  // Two refusals. A credential that is wrong is answered here. A session that
  // cannot be used for THIS call (a cap, an ineligible route, sessions paused)
  // is not a refusal of the buyer: the credential is set aside and the request
  // goes on as an unpaid one, so the 402 it gets is the route's own, with
  // every other rail's offer, the session offer left out, and the reason.
  const refuse402 = (req, res, detail, { kind = "verification-failed", hint, drop = false, retryAfter = 0, next = null } = {}) => {
    if (retryAfter > 0) res.setHeader("Retry-After", String(retryAfter));
    const problem = mppProblem(kind, detail, { status: 402, hint });
    if (drop && typeof next === "function") {
      withhold(req);
      delete req.headers.authorization;
      req.mppTempoCredential = false;
      markMppProblem(req, res, problem);
      return next();
    }
    return sendMppProblem(res, problem);
  };
  return async function mppSessionGate(req, res, next) {
    const auth = req.headers?.authorization;
    const credential = deserialize(auth);
    if (credential?.challenge?.method !== "tempo" || credential?.challenge?.intent !== "session") return next();
    req.mppTempoCredential = true;
    const e = getEngine();
    if (!e) return refuse402(req, res, `Session payments are not available on this server right now. ${NOT_CHARGED}`, { kind: "method-unsupported", drop: true, next });
    const notOurs = sessionChallengeNotOurs(credential.challenge, { secretKey, realm });
    if (notOurs) return refuse402(req, res, `This credential does not answer a session challenge this server issued (${notOurs}). ${NOT_CHARGED}`, { kind: "invalid-challenge", hint: "Request the resource again and pay a fresh challenge." });
    const payload = credential.payload || {};
    const action = payload.action;
    if (!["open", "voucher", "topUp", "close"].includes(action)) return refuse402(req, res, `The credential names no session action. ${NOT_CHARGED}`, { kind: "invalid-payload" });
    const item = priceFor(req.method, req.path, req);
    const cfg = mppSessionConfig();
    // A close or a top-up is about the channel, not the route: the stock client
    // sends both as a POST to the URL it last paid, which for a GET tool is no
    // route of its own, and a channel must close whatever is offered now.
    const managing = action === "close" || action === "topUp";
    if (!managing && !mppSessionOfferedFor(item, cfg)) return refuse402(req, res, `This route does not take session payments. ${NOT_CHARGED} Pay it with one of the offers in this answer.`, { kind: "method-unsupported", drop: true, next });
    const captured = capturedRequestOf(req, baseUrl);
    const content = (action === "open" || action === "voucher") && isContentRequest(captured);
    const challengeAmount = BigInt(credential.challenge.request.amount);
    if (content) {
      const expected = usdToBaseUnits(Number(item.priceUsd), DECIMALS);
      if (challengeAmount < expected) return refuse402(req, res, `The challenge this credential answers is priced below this route. ${NOT_CHARGED}`, { kind: "payment-insufficient", hint: "Request this resource again and pay its own challenge." });
      if (usdOf(challengeAmount) > cfg.channelMaxUsd) return refuse402(req, res, `This call is priced above what a session carries. ${NOT_CHARGED}`, { kind: "method-unsupported", drop: true, next });
      // The route's own input check, before anything is held.
      if (typeof preValidate === "function") {
        const bad = preValidate(req);
        if (bad) {
          for (const [k, v] of Object.entries(bad.headers || {})) if (typeof v === "string") res.setHeader(k, v);
          return res.status(bad.status || 400).json(bad.body || { error: "invalid input" });
        }
      }
    }
    // The payer the channel names (proved below: the descriptor hashes to the
    // channel id, and the channel is read from chain) and the voucher signer.
    const src = /^did:pkh:eip155:\d+:(0x[0-9a-fA-F]{40})$/.exec(String(credential.source || ""));
    const named = [payload.descriptor?.payer, payload.descriptor?.authorizedSigner, payload.authorizedSigner, src?.[1]].filter((a) => ADDRESS_RE.test(String(a || "")) && BigInt(a) !== 0n);
    const screened = relayPayerScreen(named, "before session validate");
    if (screened) return sendMppProblem(res, mppProblem("verification-failed", `This payment cannot be accepted. ${NOT_CHARGED}`, { status: 403 }));
    const channelId = lower(payload.channelId);
    const method = e.methods[0];
    let parsed;
    try { parsed = { ...credential, payload: method.schema.credential.payload.parse(payload) }; }
    catch { return refuse402(req, res, `The credential payload is malformed. ${NOT_CHARGED}`, { kind: "invalid-payload" }); }
    const request = credential.challenge.request;
    let payer = null;
    try {
      // Non-mutating: signatures, the descriptor against the channel id, the
      // channel's state on chain.
      await method.validate({ credential: parsed, operation: "validate", request });
      const stored = await e.store.get(channelId);
      payer = lower(stored?.payer || payload.descriptor?.payer || src?.[1] || "") || null;
      if (action === "open" || action === "voucher") {
        // Caps, before the hold. Over the channel cap: settle now, bounded,
        // and read again.
        const channelMax = usdToBaseUnits(cfg.channelMaxUsd, DECIMALS);
        const amount = content ? challengeAmount : 0n;
        let unsettled = unsettledOf(stored);
        if (content && unsettled + amount > channelMax) {
          await withTimeout(settleMppSessionChannel(channelId, { log }), 10_000);
          unsettled = unsettledOf(await e.store.get(channelId));
          if (unsettled + amount > channelMax) return refuse402(req, res, `This session has reached its unsettled limit while a settlement is pending. ${NOT_CHARGED} Pay this call with another offer in this answer, or retry shortly.`, { kind: "payment-required", drop: true, retryAfter: 30, next });
        }
        if (payer) {
          const mine = await payerChannels(e.store, payer);
          if (action === "open" && !mine.byChannel.has(channelId) && mine.byChannel.size >= cfg.payerMaxChannels) return refuse402(req, res, `This wallet already holds the most sessions this server keeps open at once, so the channel was not opened. ${NOT_CHARGED} Use an open session or another offer in this answer.`, { kind: "payment-required", drop: true, next });
          let others = 0n;
          for (const [id, u] of mine.byChannel) if (id !== channelId) others += u;
          if (content && others + unsettled + amount > usdToBaseUnits(cfg.payerMaxUsd, DECIMALS)) return refuse402(req, res, `This wallet's sessions have reached their unsettled limit while settlements are pending. ${NOT_CHARGED} Pay this call with another offer in this answer, or retry shortly.`, { kind: "payment-required", drop: true, retryAfter: 30, next });
        }
        if (content && agg.unsettled + amount > usdToBaseUnits(cfg.globalMaxUsd, DECIMALS)) return refuse402(req, res, `Session payments are paused while settlements catch up. ${NOT_CHARGED} Pay this call with another offer in this answer.`, { kind: "payment-required", drop: true, retryAfter: 60, next });
      }
      if (signingHalted() && (action === "close" || action === "open")) return refuse402(req, res, `Session payments are paused. ${NOT_CHARGED}`, { kind: "method-unsupported", drop: true, retryAfter: 60, next });
      // Supervised from before its first charge.
      if (action === "open" || action === "voucher") await e.store.open.add(channelId, { at: Date.now() });
    } catch (err) {
      const doc = problemOf(err);
      if (doc) return sendProblemDoc(res, doc);
      noteStoreFault();
      try { log(`[mpp-session] could not check a credential: ${String(err?.shortMessage || err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
      res.setHeader("Retry-After", "5");
      return sendMppProblem(res, mppProblem("internal-payment-error", `The session could not be checked just now, so no run was started. ${NOT_CHARGED} Retry the same request.`, { status: 503 }));
    }
    // An Idempotency-Key already served on this channel, or still running:
    // refused before anything is held (above, at the gate's top).
    const idemKey = content ? idemKeyOf(req, channelId) : null;
    let idemClaimed = false;
    const freeIdem = () => { if (idemClaimed) { idemClaimed = false; void idem.counterClear("mpp-session-idem", idemKey).catch(() => {}); } };
    if (idemKey) {
      try {
        let served = await idem.flagGet("mpp-session-idem-served", idemKey);
        // Served before a body's fields were read in sorted order (src/body-digest.js).
        await readEarlierUploadDigest(req);
        const was = idemKeyOf(req, channelId, { asSent: true });
        if (!(served?.ok && served.until > Date.now()) && was !== idemKey) served = await idem.flagGet("mpp-session-idem-served", was);
        if (served?.ok && served.until > Date.now()) return res.status(409).json({ error: `This Idempotency-Key was already served on this session, with this route and body. Nothing was held for this voucher, and it was not accepted. ${NOT_CHARGED}`, code: "idempotency_key_served" });
        const c = await idem.counterAdd("mpp-session-idem", idemKey, 1, IDEM_RUNNING_MS);
        if (c?.ok && c.value > 1) return res.status(409).json({ error: `A call with this Idempotency-Key is still running on this session. Nothing was held for this voucher, and it was not accepted. ${NOT_CHARGED} Retry once it ends.`, code: "idempotency_key_in_flight" });
        idemClaimed = Boolean(c?.ok);
      } catch { /* an unread store keeps the gate's other protections */ }
    }
    // The service-wide total, reserved across replicas before the hold (with
    // no shared tally, against this process's own total in one step).
    let reserved = false, localReserved = false;
    const releaseLocal = () => { if (localReserved) { localReserved = false; localPending = localPending > challengeAmount ? localPending - challengeAmount : 0n; } };
    if (content) {
      const globalMax = usdToBaseUnits(cfg.globalMaxUsd, DECIMALS);
      const total = await tallyAdd(challengeAmount);
      if (total !== null) {
        reserved = true;
        if (total > globalMax) {
          await tallyAdd(-challengeAmount);
          freeIdem();
          return refuse402(req, res, `Session payments are paused while settlements catch up. ${NOT_CHARGED} Pay this call with another offer in this answer.`, { kind: "payment-required", drop: true, retryAfter: 60, next });
        }
      } else {
        if (agg.unsettled + localPending + challengeAmount > globalMax) {
          freeIdem();
          return refuse402(req, res, `Session payments are paused while settlements catch up. ${NOT_CHARGED} Pay this call with another offer in this answer.`, { kind: "payment-required", drop: true, retryAfter: 60, next });
        }
        localPending += challengeAmount; localReserved = true;
      }
    }
    const unreserve = () => { releaseLocal(); if (reserved) { reserved = false; void tallyAdd(-challengeAmount); } };
    // The payer's total, reserved before the hold: this call's price is added
    // to the payer's in-flight reservations, then the payer's channels are
    // read now. A concurrent call is counted either in flight or in a
    // channel's `spent` (its reservation is taken off only once its hold is
    // there), so two calls cannot both pass on the same headroom.
    let payerPendingStore = null;
    const reservedFor = payer;
    const payerRelease = () => { if (payerPendingStore) { const st = payerPendingStore; payerPendingStore = null; void st.counterAdd(PAYER_PENDING, reservedFor, -Number(challengeAmount), PAYER_PENDING_TTL_MS).catch(() => {}); } };
    if (content && payer) {
      try {
        let r = null;
        try { r = await (shared || localLimits).counterAdd(PAYER_PENDING, payer, Number(challengeAmount), PAYER_PENDING_TTL_MS); } catch { r = null; }
        if (r?.ok) payerPendingStore = shared || localLimits;
        else { r = await localLimits.counterAdd(PAYER_PENDING, payer, Number(challengeAmount), PAYER_PENDING_TTL_MS); payerPendingStore = localLimits; }
        const pending = BigInt(Math.max(Number(challengeAmount), Number(r.value) || 0));
        const held = await payerUnsettledNow(e.store, payer);
        if (held + pending > usdToBaseUnits(cfg.payerMaxUsd, DECIMALS)) {
          payerRelease(); unreserve(); freeIdem();
          return refuse402(req, res, `This wallet's sessions have reached their unsettled limit while settlements are pending. ${NOT_CHARGED} Pay this call with another offer in this answer, or retry shortly.`, { kind: "payment-required", drop: true, retryAfter: 30, next });
        }
      } catch (err) {
        payerRelease(); unreserve(); freeIdem();
        noteStoreFault();
        try { log(`[mpp-session] could not reserve a payer's total: ${String(err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
        res.setHeader("Retry-After", "5");
        return sendMppProblem(res, mppProblem("internal-payment-error", `The session could not be checked just now, so no run was started. ${NOT_CHARGED} Retry the same request.`, { status: 503 }));
      }
    }
    // The wallet's channel count, decided at the atomic step that takes a
    // slot for a channel its list does not hold yet (the cached count above
    // only answers the common case early): parallel opens cannot share one
    // free slot, and a slot whose broadcast fails goes back.
    let slot = null;
    const slotPayer = payer;
    const slotRelease = () => { if (slot === "reserved") { slot = null; void releasePayerChannel(e.store, slotPayer, channelId).catch(() => noteStoreFault()); } };
    if (payer && (action === "open" || action === "voucher")) {
      try { slot = await reservePayerChannel(e.store, payer, channelId, cfg.payerMaxChannels); }
      catch (err) {
        payerRelease(); unreserve(); freeIdem();
        noteStoreFault();
        try { log(`[mpp-session] could not reserve a wallet's channel: ${String(err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
        res.setHeader("Retry-After", "5");
        return sendMppProblem(res, mppProblem("internal-payment-error", `The session could not be checked just now, so no run was started. ${NOT_CHARGED} Retry the same request.`, { status: 503 }));
      }
      if (slot === "full") {
        payerRelease(); unreserve(); freeIdem();
        return refuse402(req, res, `This wallet already holds the most sessions this server keeps open at once, so this channel was not ${action === "open" ? "opened" : "used"}. ${NOT_CHARGED} Use an open session or another offer in this answer.`, { kind: "payment-required", drop: true, next });
      }
    }
    // The terminal step: open or top up on chain, accept the voucher and hold
    // this call's price, or close. One store update holds the price, and for
    // a content call writes the acceptance record with it.
    const callId = randomUUID();
    // No acceptance of this call is older than this.
    const acceptStartedAt = Date.now();
    let receipt;
    try {
      const broadcast = () => method.broadcast({ credential: parsed, request, envelope: { capturedRequest: captured } });
      receipt = content ? await acceptance.run({ channelId, callId, channelMax: usdToBaseUnits(cfg.channelMaxUsd, DECIMALS) }, broadcast) : await broadcast();
    } catch (err) {
      payerRelease();
      slotRelease();
      unreserve();
      freeIdem();
      // Over the channel cap at the atomic step: nothing was accepted or held.
      // Only the session offer is set aside, as at the pre-flight check.
      if (isChannelCapError(err)) return refuse402(req, res, `This session has reached its unsettled limit while a settlement is pending. ${NOT_CHARGED} Pay this call with another offer in this answer, or retry shortly.`, { kind: "payment-required", drop: true, retryAfter: 30, next });
      // A channel that has given back as many calls as it may for a day:
      // nothing was accepted or held, and only the session offer is set aside.
      if (isMarkerRoomError(err)) return refuse402(req, res, `This session has given back as many calls as it can for now. ${NOT_CHARGED} Pay this call with another offer in this answer, or open a new session.`, { kind: "payment-required", drop: true, next });
      // A voucher accepted whose acknowledgement was lost: given back now
      // where the record reads, else by the sweep. Nothing runs either way.
      if (content) await withTimeout(reconcileMppSessionAcceptance(callId, { log, onCreditRefused: (row, how) => onCreditRefused(req, { ...row, payer }, how) }), 5_000);
      const doc = problemOf(err);
      if (doc) return sendProblemDoc(res, doc);
      noteStoreFault();
      try { log(`[mpp-session] ${action} did not complete: ${String(err?.shortMessage || err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
      res.setHeader("Retry-After", "5");
      return sendMppProblem(res, mppProblem("internal-payment-error", "The session payment could not be completed just now. No run was started. If the channel shows this call as spent, it is given back: read the session statement.", { status: 503, details: { statement: `${baseUrl || ""}/api/mpp/session/${channelId}` } }));
    }
    const after = await e.store.get(channelId).catch(() => null);
    payer = lower(after?.payer || payer || "") || null;
    // A slot taken under a payer the channel does not name goes back.
    if (slot === "reserved" && payer !== slotPayer) slotRelease();
    if (payer && (action === "open" || action === "voucher")) {
      const settled = [after?.payer, after?.authorizedSigner].filter(Boolean);
      const late = relayPayerScreen(settled, "after session validate");
      try { await notePayerChannel(e.store, payer, channelId); } catch { noteStoreFault(); }
      // The hold is in the channel's `spent` and the channel on the payer's
      // list: the in-flight reservation comes off (a read from here counts it).
      payerRelease();
      const cached = payerCache.get(payer);
      if (cached) cached.byChannel.set(channelId, unsettledOf(after));
      if (late && content) {
        // Listed after the hold: give it back and refuse.
        const call = { channelId, callId, amountAtomic: challengeAmount };
        unreserve();
        freeIdem();
        const how = await creditMppSessionCall(call);
        await decideHold(call, how, { served: "no", book: (h) => onCreditRefused(req, { tx: `mpp-session-credit:${call.callId}`, wire: MPP_SESSION_WIRE, network: "tempo", payer, priceUsd: usdOf(challengeAmount) }, h) });
        return sendMppProblem(res, mppProblem("verification-failed", `This payment cannot be accepted.${how === "credited" ? ` ${NOT_CHARGED}` : ""}`, { status: 403 }));
      }
    }
    payerRelease();
    const receiptHeader = (() => { try { return Receipt.serialize(receipt); } catch { return null; } })();
    if (action === "close") {
      try { await e.store.open.remove(channelId); await dropPayerChannel(e.store, payer, channelId); } catch { noteStoreFault(); }
    }
    if (!content) {
      unreserve();
      freeIdem();
      // Management (open with no content, top up, close): no route runs.
      if (receiptHeader) res.setHeader("Payment-Receipt", receiptHeader);
      res.setHeader("Cache-Control", "no-store");
      return res.status(204).end();
    }
    const call = {
      channelId, callId, amountAtomic: challengeAmount, priceUsd: usdOf(challengeAmount), payer,
      payTo: lower(credential.challenge.request?.recipient) || null, // the channel's payee, named on the signed receipt
      challengeId: credential.challenge.id, spent: String(receipt?.spent ?? ""), units: Number(receipt?.units) || 0, state: "held",
      startedAt: acceptStartedAt,
    };
    // The hold is on the books of the channel; write it down before the route
    // runs, with this process as its owner and a lease this request renews
    // while it runs, so a process that stops mid-call leaves it for the sweep
    // to give back. A hold that cannot be written down is given back now.
    const leaseMs = cfg.holdLeaseSeconds * 1000;
    try { await e.store.holds.add(call.callId, { channel: channelId, amount: challengeAmount.toString(), at: Date.now(), acceptedAt: acceptStartedAt, owner: HOLD_OWNER, leaseUntil: Date.now() + leaseMs }); }
    catch {
      noteStoreFault();
      unreserve();
      freeIdem();
      const how = await creditMppSessionCall(call);
      await decideHold(call, how, { served: "no", book: (h) => onCreditRefused(req, { tx: `mpp-session-credit:${call.callId}`, wire: MPP_SESSION_WIRE, network: "tempo", payer, priceUsd: call.priceUsd }, h) });
      res.setHeader("Retry-After", "5");
      return sendMppProblem(res, mppProblem("internal-payment-error", `The session could not be recorded just now, so no run was started.${how === "credited" ? ` ${NOT_CHARGED}` : ""} Retry with a fresh voucher.`, { status: 503 }));
    }
    // GIVEBACK_LATE_HOLD. A process that stalled between the acceptance and
    // its hold for half the stale age may find its acceptance already given
    // back by a sweep (only a record older than the stale age is taken, so a
    // quicker hold is always listed before any sweep can reach the record):
    // read it, and run nothing for one that is gone or claimed. Its hold
    // leaves the books; one that cannot be read is left to the sweep.
    if (Date.now() - acceptStartedAt >= cfg.holdStaleSeconds * 500) {
      // Marked running in one atomic step that finds no give-back's claim:
      // a sweep that comes after leaves it to the hold (reconcile "running").
      let mark = "unknown";
      try {
        mark = await e.store.accepts.update(callId, (cur) => (!cur ? { op: "noop", result: "gone" }
          : cur.returning || cur.returned || cur.kept ? { op: "noop", result: "claimed" }
          : { op: "set", value: { ...cur, running: Date.now() }, result: "running" }));
      } catch { noteStoreFault(); }
      const readable = mark !== "unknown";
      if (mark !== "running") {
        unreserve();
        freeIdem();
        if (readable) await decideHold({ channelId, callId }, "elsewhere");
        res.setHeader("Retry-After", "5");
        return sendMppProblem(res, mppProblem("internal-payment-error", `The session payment took too long to record, so no run was started.${readable ? ` ${NOT_CHARGED}` : " If the channel shows this call as spent, it is given back: read the session statement."} Retry with a fresh voucher.`, { status: 503 }));
      }
    }
    agg = { ...agg, unsettled: agg.unsettled + challengeAmount };
    releaseLocal();
    // The lease, renewed while the route runs and its answer is written (a
    // large answer read slowly included), until the call is decided or its
    // connection ends undecided. A renewal that finds the hold taken marks
    // the call: the sweep gave it back.
    let leaseTimer = setInterval(() => {
      void renewHold(call, leaseMs).then((r) => { if (r === "taken") { call.reclaimed = true; call.stopLease(); } });
    }, Math.max(250, Math.floor(leaseMs / 3)));
    leaseTimer.unref?.();
    let leaseCap = null;
    call.stopLease = () => {
      if (leaseTimer) { clearInterval(leaseTimer); leaseTimer = null; }
      if (leaseCap) { clearTimeout(leaseCap); leaseCap = null; }
    };
    // The hold given back (the answer did not end 200, or nothing ran).
    call.giveBack = (httpStatus) => {
      if (call.state !== "held") return false;
      call.state = "credited";
      call.stopLease();
      agg = { ...agg, unsettled: agg.unsettled > challengeAmount ? agg.unsettled - challengeAmount : 0n };
      unreserve();
      freeIdem();
      void creditMppSessionCall(call).then(async (how) => {
        // Not served: a refusal is owed. "unknown", or a mark that does not
        // land, leaves the hold listed and the sweep asks again under the
        // same key (decideHold).
        if (how === "declined" || how === "capacity") call.state = "credit-refused";
        await decideHold(call, how, { served: "no", book: (h) => onCreditRefused(req, { tx: `mpp-session-credit:${call.callId}`, wire: MPP_SESSION_WIRE, network: "tempo", payer, priceUsd: call.priceUsd, httpStatus }, h) });
      });
      return true;
    };
    Object.defineProperty(req, CALL, { value: call, enumerable: false });
    // The marks every later stage reads for a Tempo-paid request: no other
    // gate runs, and the books name the payer the channel proved.
    // The session credential is the only payment evidence on this request:
    // any x402 header that rode with it is unverified and is dropped.
    for (const h of ["payment-signature", "x-payment", "payment-identifier", "x-pow-solution"]) delete req.headers[h];
    req.tempoSettling = true;
    req.tempoSettled = true;
    req.mppTempoLedgerPayer = payer;
    req.mppTempoSender = payer;
    // The receipt rides a 200 only: on anything else the hold is given back.
    const origWriteHead = res.writeHead;
    res.writeHead = function mppSessionReceiptHead(...args) {
      try { if (isBookedAnswer(res.statusCode) && receiptHeader && !res.headersSent && !isStoredAnswer(res)) res.setHeader("Payment-Receipt", receiptHeader); } catch { /* the answer goes out regardless */ }
      return origWriteHead.apply(this, args);
    };
    // One verdict for the hold, whichever ends the answer: "finish", or a
    // "close" after the headers went out (Node emits no "finish" for an
    // answer cut off mid-body, and a buyer who read part of a 200 was served,
    // as the books read it). A close before the first byte leaves the hold
    // to the hang-up recorder, which runs when the route ends the answer
    // (src/hangup-settlement.js): the lease runs on until it decides, or
    // until the answer ends undecided, or a route that never ends reaches
    // the cap. Stopped at the close, the sweep would give back a hold whose
    // call the recorder then books as owed: refunded twice.
    responseOnce(res, "close", () => {
      if (call.state !== "held") return;
      if (res.headersSent && !res.writableFinished) { decideOnEnd(); return; }
      if (leaseTimer && !leaseCap) { leaseCap = setTimeout(() => call.stopLease(), HANGUP_LEASE_CAP_MS); leaseCap.unref?.(); }
    });
    // The answer's end after such a close: a recorder decides inside it; a
    // hold nobody decided is the sweep's from here, so its lease stops.
    const origEnd = res.end;
    res.end = function mppSessionEnd(...args) {
      const gone = clientGoneBeforeFirstByte(req);
      const out = origEnd.apply(this, args);
      if (gone && call.state === "held") call.stopLease();
      return out;
    };
    responseOnce(res, "finish", () => decideOnEnd());
    function decideOnEnd() {
      if (call.state !== "held") return;
      // A buyer gone before the first byte is the hang-up recorder's to
      // decide (mppSessionHungUp); a hold nobody decides is the sweep's.
      if (clientGoneBeforeFirstByte(req)) return;
      if (isBookedAnswer(res.statusCode) && !isStoredAnswer(res)) {
        call.state = "charged";
        // Kept only where no sweep took the hold first; one that did gave the
        // price back, so it is charged again before the hold leaves the books.
        // The lease runs until the keep is decided.
        void (async () => {
          // A store that does not answer: asked again while the lease is
          // still renewed, so the sweep cannot take a hold whose 200 went out.
          let kept = "unmarked";
          for (let round = 0; round < 10 && (kept === "unknown" || kept === "unmarked"); round++) {
            kept = await keepHold(call);
            if (kept === "unknown" || kept === "unmarked") await pause(2_000);
          }
          return kept;
        })().then(async (kept) => {
          if (kept === "taken") {
            const how = await rechargeTakenCall(call, log);
            // "credit-unknown": left, marked served, for the sweep to decide.
            if (how !== "recharged" && how !== "kept" && how !== "credit-unknown") { health.unrecovered++; health.unrecoveredAt = Date.now(); }
            try { log(`[mpp-session] a call ended 200 after a sweep gave its hold back: ${how}`); } catch { /* logging only */ }
          }
          call.stopLease();
        });
        // The key is served: a replay of it is refused before any hold.
        if (idemKey && idemClaimed) { idemClaimed = false; void idem.flagSet("mpp-session-idem-served", idemKey, Date.now() + IDEM_SERVED_MS).then(() => idem.counterClear("mpp-session-idem", idemKey)).catch(() => {}); }
        try { onCharged(req, call); } catch { /* bookkeeping only */ }
        // Collect early once a channel holds half its cap unsettled.
        const held = unsettledOf(after);
        if (held * 2n >= usdToBaseUnits(cfg.channelMaxUsd, DECIMALS)) void settleMppSessionChannel(channelId, { log });
        return;
      }
      call.giveBack(res.statusCode);
    }
    return next();
  };
}

// mppx's own rule for "this request asks for content" (a POST with no body
// and no query is a management request).
function isContentRequest(captured) {
  if (captured.method === "HEAD") return false;
  if (captured.method !== "POST") return true;
  if (captured.url?.search) return true;
  const len = captured.headers.get("content-length");
  if (len === "0" && !captured.headers.has("transfer-encoding")) return false;
  return (len !== null && len !== "0") || captured.headers.has("transfer-encoding") || captured.hasBody === true;
}

// ---------------------------------------------------------------------------
// The sweep: close requests answered, open channels settled on a schedule,
// ended channels dropped, the totals refreshed.
// ---------------------------------------------------------------------------
const ERC20_BALANCE_OF = [{ type: "function", name: "balanceOf", stateMutability: "view", inputs: [{ name: "account", type: "address" }], outputs: [{ type: "uint256" }] }];

// The sweep's time for the books (holds and acceptance records) in one pass,
// after close supervision: half the sweep's interval.
let sweepBudgetOverrideMs = null;
const sweepBudgetMs = (cfg) => sweepBudgetOverrideMs ?? Math.max(5_000, cfg.sweepSeconds * 500);
/** Tests: the sweep's time budget for the books (null: the default). */
export function __setMppSessionSweepBudgetForTests(ms) { sweepBudgetOverrideMs = ms == null ? null : Number(ms); }
// Where each walk stopped when a pass ran out of time ("" = from the start).
const walkFrom = { holds: "", accepts: "", held: "" };
let walkPage = 500;
/** Tests: the page a sweep walk reads at a time (null: the default). */
export function __setMppSessionSweepPageForTests(n) { walkPage = n == null ? 500 : Math.max(1, Number(n)); }
/** Every entry of a list, read a page at a time in id order (a list is
 *  never cut at one read's limit). */
// A page that rebuilt its list's index (a field another writer added without
// it: src/mpp-session-store.js) may have held ids before this walk's place,
// so a walk past its start reads again from the start, once per walk.
const restartsWalk = (page, after, restarted) => Boolean(page?.reindexed) && after !== "" && !restarted;
async function listAll(list) {
  let all = [];
  let after = "";
  let restarted = false;
  for (;;) {
    const size = walkPage;
    const page = await list.list({ limit: size, after });
    if (restartsWalk(page, after, restarted)) { restarted = true; all = []; after = ""; continue; }
    for (const item of page) { all.push(item); after = item.id; }
    if (page.length < size) return all;
  }
}
/** The sweep's recount of a channel's holds in flight (`a402Held`): an entry
 *  whose call has neither a hold nor an acceptance record left (its process
 *  stopped after deciding it, before the entry came off) leaves, so a channel
 *  is never held short of room by calls that ended. The entry and the
 *  record are written in one step, and a record leaves only once its call is
 *  decided; only entries older than the stale age are read. */
async function reconcileHeld(channelId, now, cfg) {
  const e = getEngine();
  const ch = await e.store.get(lower(channelId));
  const held = ch?.[HELD] && typeof ch[HELD] === "object" ? ch[HELD] : {};
  const ended = [];
  for (const [callId, at] of Object.entries(held)) {
    if (!(now - Number(at) > cfg.holdStaleSeconds * 1000)) continue;
    if (await e.store.holds.get(callId)) continue;
    if (await e.store.accepts.get(callId)) continue;
    ended.push(callId);
  }
  if (!ended.length) return 0;
  return e.store.update(lower(channelId), (cur) => {
    let next = cur;
    for (const id of ended) next = withoutHeld(next, id);
    return next === cur ? { op: "noop", result: 0 } : { op: "set", value: next, result: ended.length };
  });
}
/** Walk a list in id order, a page at a time, from where the last pass
 *  stopped, until it ends (the next pass starts over) or `outOfTime()` (the
 *  next pass resumes at the entry not reached). Resolves whether the walk
 *  reached the end. */
async function walkList(list, name, outOfTime, visit) {
  let after = walkFrom[name] || "";
  let startedAt = after;
  let restarted = false;
  for (;;) {
    const size = walkPage;
    const page = await list.list({ limit: size, after });
    if (restartsWalk(page, after, restarted)) { restarted = true; after = ""; startedAt = ""; continue; }
    for (const item of page) {
      if (outOfTime()) { walkFrom[name] = after; return false; }
      await visit(item);
      after = item.id;
    }
    if (page.length < size) {
      walkFrom[name] = "";
      // A pass that resumed mid-list reaches the start next pass.
      return startedAt === "";
    }
  }
}

/**
 * One pass over every supervised channel. Returns counts; never throws.
 * `onUnrecovered(channelId, usd)` is told of a channel whose deposit left the
 * escrow before its spend was captured.
 */
export async function runMppSessionSweep({ log = console.warn, onUnrecovered = () => {}, onCreditRefused = () => {}, now = Date.now() } = {}) {
  const e = getEngine();
  health.lastSweepAt = now;
  if (!e) return { ran: false, reason: "off" };
  if (signingHalted()) return { ran: false, reason: "signing-halted" };
  const cfg = mppSessionConfig();
  let holdsReturned = 0, holdsKept = 0, acceptsReturned = 0, holdsLeft = 0;
  try {
    // Close requests first: a payer may withdraw its whole deposit once the
    // escrow's close grace ends, so supervision never waits behind the books
    // below, however many holds they hold.
    const open = await listAll(e.store.open);
    const client = await e.getClient();
    const meta = (await e.store.get("sweep")) || {};
    const ids = open.map((o) => o.channelId);
    let supervision = { channels: [], complete: true, block: undefined };
    if (ids.length) {
      supervision = await Session.Server.superviseCloses({
        account: e.account, client, store: e.store, channelIds: ids, onSessionSettlement: recordSessionSettlement,
        ...(meta.block !== undefined ? { previousBlock: BigInt(meta.block) } : {}),
        settlementSchedule: Session.Server.resolveSettlementSchedule({ amount: usdToTokenDecimalString(cfg.settleMinUsd, DECIMALS), intervalMs: cfg.settleIntervalSeconds * 1000 }, DECIMALS),
      });
    }
    // The books below get a time budget per pass: a pass that runs out stops
    // where it is and the next pass resumes from there (the cursors walk each
    // list in pages, in id order, so every entry is reached however long the
    // list is).
    const deadline = Date.now() + sweepBudgetMs(cfg);
    const outOfTime = () => Date.now() > deadline;
    // Holds no answer ever decided (a process that stopped mid-call): stale
    // AND past their lease (age alone cannot tell a running call from a
    // stopped one), taken with one atomic mark so the request cannot keep it
    // after, and given back under the call's own key, so one a live request
    // decides first is credited once all the same.
    const holdPass = await walkList(e.store.holds, "holds", outOfTime, async (h) => {
      if (!(now - Number(h.at) > cfg.holdStaleSeconds * 1000) || !/^\d+$/.test(String(h.amount || ""))) return;
      if (leaseLive(h, now)) return;
      const call = { channelId: String(h.channel), callId: h.id, amountAtomic: BigInt(h.amount) };
      const ageMs = now - Number(h.acceptedAt ?? h.at);
      const book = (how) => onCreditRefused({ tx: `mpp-session-credit:${h.id}`, wire: MPP_SESSION_WIRE, network: "tempo", payer: null, priceUsd: usdOf(call.amountAtomic) }, how);
      // A call whose record says kept was served and charged (its keep could
      // not take the hold off the list): never given back, only listed off.
      // A record that cannot be read is asked again next pass.
      let rec;
      try { rec = await e.store.accepts.get(h.id); } catch { noteStoreFault(); return; }
      // A 200 whose credit the store did not answer (rechargeTakenCall): its
      // call was served, so it is decided as served (credit then recharge, a
      // refusal marked served), never given back or booked.
      if (h.served) {
        const label = await rechargeTakenCall(call, log);
        if (label === "recharged" || label === "kept") holdsKept++;
        else if (label !== "credit-unknown") { health.unrecovered++; health.unrecoveredAt = Date.now(); }
        return;
      }
      if (rec?.kept) {
        if ((await decideHold(call, "kept")) !== "left") holdsKept++;
        return;
      }
      // A hold whose acceptance record already left the books, for a call
      // older than any decision is sure to be kept: its give-back was decided
      // (a record leaves only with its decision), so nothing is credited from
      // it again: the recorded outcome decides it. One whose decision is no
      // longer on the channel is named for the operator, never credited blind.
      if (!rec && ageMs > CALL_ASK_MAX_MS) {
        let g = null;
        try { g = (await e.store.get(lower(h.channel)))?.[GIVEBACKS]?.[h.id] || null; } catch { noteStoreFault(); return; }
        if (!g) {
          if ((await decideHold(call, "unrecorded")) === "removed") {
            health.unrecovered++;
            health.unrecoveredAt = Date.now();
            try { log(`[mpp-session] UNRECOVERED: a hold with no acceptance record and no recorded give-back was listed off, not credited; reconcile call ${h.id} on channel ${String(h.channel)} by hand`); } catch { /* logging only */ }
          }
          return;
        }
        const recorded = g.outcome === "credited" ? "credited" : g.outcome === "capacity" ? "capacity" : "declined";
        if ((await decideHold(call, recorded, { served: "unknown", ageMs, book })) === "left") holdsLeft++;
        return;
      }
      if ((await reclaimHold(h.id, now)) !== "reclaimed") return;
      // Its call may still be running and end 200 (charged once, owed
      // nothing): a refusal is booked only once the call is older than any
      // call may answer, or once an ask that knew marked it (decideHold).
      const how = await creditMppSessionCall(call);
      if ((await decideHold(call, how, { served: "unknown", ageMs, book })) === "left") { holdsLeft++; return; }
      holdsReturned++;
      try { log(`[mpp-session] a hold with no recorded outcome was ${how === "credited" ? "given back to its channel" : `not taken back by its channel (${how}); booked as owed`}`); } catch { /* logging only */ }
    });
    // Acceptance records no hold and no kept call accounts for: a voucher
    // accepted whose acknowledgement was lost, or whose process stopped
    // before the hold was listed. A record with a hold is the hold's to
    // decide (above), read for each record itself (no snapshot of a list
    // that may be longer than one read); a young one may belong to a call
    // still starting.
    const acceptPass = await walkList(e.store.accepts, "accepts", outOfTime, async (a) => {
      if (!(now - Number(a.at) > cfg.holdStaleSeconds * 1000)) return;
      let held;
      try { held = await e.store.holds.get(a.id); } catch { noteStoreFault(); return; }
      if (held) return;
      const how = await reconcileMppSessionAcceptance(a.id, { onCreditRefused, log });
      if (how === "credited" || how === "declined" || how === "capacity") {
        acceptsReturned++;
        try { log(`[mpp-session] an accepted voucher whose call was never recorded was ${how === "credited" ? "given back to its channel" : "not taken back by its channel; booked as owed"}`); } catch { /* logging only */ }
      }
    });
    // The open channels' holds in flight, recounted from the books (an entry
    // a stopped process left would hold a channel short of room).
    const heldPass = await walkList(e.store.open, "held", outOfTime, async (o) => {
      try { await reconcileHeld(o.channelId, now, cfg); } catch { noteStoreFault(); }
    });
    let unsettled = 0n, stillOpen = 0, failed = 0, unrecovered = 0, closed = 0;
    for (const row of supervision.channels) {
      const ch = await e.store.get(row.channelId).catch(() => null);
      if (row.outcome === "unrecovered") {
        unrecovered++;
        const lost = ch && ch.spent > ch.settledOnChain ? ch.spent - ch.settledOnChain : 0n;
        health.unrecovered++;
        health.unrecoveredAt = now;
        try { log(`[mpp-session] UNRECOVERED: channel ${String(row.channelId).slice(0, 12)} left the escrow before its spend was captured`); onUnrecovered(row.channelId, usdOf(lost)); } catch { /* booking only */ }
      }
      if (["closed", "unrecovered", "finalized", "missing"].includes(row.outcome)) {
        closed++;
        await e.store.open.remove(row.channelId);
        await dropPayerChannel(e.store, ch?.payer, row.channelId);
        continue;
      }
      if (row.outcome === "failed") failed++;
      stillOpen++;
      unsettled += unsettledOf(ch);
    }
    if (supervision.complete && supervision.block !== undefined) await e.store.put("sweep", { block: supervision.block.toString(), at: now });
    // Settlement records past what any reconcile window reads.
    try { for (const r of await listAll(e.store.settlements)) if (now - Number(r.at) > SETTLEMENT_KEEP_MS) await e.store.settlements.remove(r.id); } catch { noteStoreFault(); }
    agg = { at: now, unsettled, open: stillOpen };
    // The shared total follows what the channels say (holds in flight on other
    // replicas are counted again as they end, so it never reads low for long).
    await tallySet(unsettled);
    // The operator's fee funds, in the one token its fees are paid in. The
    // settle and close it sends name no fee token and are not TIP-20
    // transfers, so the chain charges them in the operator's fee-manager
    // preference when it has one, else PathUSD (selfPaidFeeToken). A session
    // currency the fee is never paid in (USDC.e, which anyone can send to the
    // operator's public address) must not keep this alarm quiet.
    try {
      const { readContract } = await import("viem/actions");
      const pref = await readContract(client, { address: TEMPO_FEE_MANAGER_ADDRESS, abi: FEE_MANAGER_USER_TOKENS_ABI, functionName: "userTokens", args: [e.account.address] });
      const bal = await readContract(client, { address: selfPaidFeeToken(pref), abi: ERC20_BALANCE_OF, functionName: "balanceOf", args: [e.account.address] });
      health.operatorLow = bal < usdToBaseUnits(cfg.operatorLowUsd, DECIMALS);
    } catch { /* an unread balance changes nothing */ }
    if (failed) health.sweepFailures++; else health.sweepFailures = 0;
    if (supervision.complete && !failed) { health.lastSweepOk = now; health.settleFailures = 0; }
    return { ran: true, supervised: ids.length, open: stillOpen, closed, failed, unrecovered, holdsReturned, holdsKept, holdsLeft, acceptsReturned, booksComplete: holdPass && acceptPass && heldPass, unsettledUsd: usdOf(unsettled) };
  } catch (err) {
    health.sweepFailures++;
    try { log(`[mpp-session] sweep failed: ${String(err?.shortMessage || err?.message || err).slice(0, 160)}`); } catch { /* logging only */ }
    return { ran: false, reason: "error" };
  }
}

/** Start the sweep on its timer, each pass under `withLease` (one holder
 *  across replicas). Returns a stop function. */
export function startMppSessionSweep({ withLease, log = console.warn, onUnrecovered, onCreditRefused } = {}) {
  if (!mppSessionsConfigured()) return () => {};
  const every = mppSessionConfig().sweepSeconds * 1000;
  const tick = () => {
    const run = () => runMppSessionSweep({ log, onUnrecovered, onCreditRefused });
    const p = typeof withLease === "function" ? withLease("mpp-session-sweep", { ttlMs: Math.max(120_000, every) }, run) : run();
    Promise.resolve(p).catch(() => {});
  };
  // After the boot's own work: a sweep in the middle of it reads as a stall.
  const first = setTimeout(tick, Math.min(60_000, every));
  const timer = setInterval(tick, every);
  first.unref?.();
  timer.unref?.();
  return () => { clearTimeout(first); clearInterval(timer); };
}

// ---------------------------------------------------------------------------
// The statement: a channel's totals, as this server holds them.
// ---------------------------------------------------------------------------
export const CHANNEL_ID_RE = /^0x[0-9a-fA-F]{64}$/;
/** Totals for one channel (decimal token amounts), or null when unknown.
 *  Totals only: no call list, no payer, nothing the chain does not already
 *  show except what was spent and not yet settled. */
export async function mppSessionStatement(channelId) {
  const e = getEngine();
  if (!e || !CHANNEL_ID_RE.test(String(channelId || ""))) return null;
  const ch = await e.store.get(lower(channelId));
  if (!ch || ch.backend !== "precompile") return null;
  const dec = (v) => baseUnitsToDecimalString(v, DECIMALS);
  return {
    channelId: lower(channelId),
    status: ch.finalized ? "closed" : ch.closeRequestedAt !== 0n ? "closing" : "open",
    network: `eip155:${ch.chainId}`,
    currency: tempoTokenLabel(ch.token) || ch.token,
    deposit: dec(ch.deposit),
    authorized: dec(ch.highestVoucherAmount),
    spent: dec(ch.spent),
    settledOnChain: dec(ch.settledOnChain),
    unsettled: dec(unsettledOf(ch)),
    calls: ch.units,
    openedAt: ch.createdAt || null,
    lastSettlementAt: ch.lastSettlementAt || null,
  };
}
