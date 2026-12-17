// A buyer who leaves before the answer is ready is not charged, within a
// budget (src/hangup-settlement.js is the rule; this module is its bound).
//
// Why a budget: not settling an abandoned run means the work was done and
// nobody paid. For an honest client whose timeout is shorter than a long
// route that is the right answer, and the only alternative - settle, then book
// the charge as owed and refund it - is the refund this rule exists to avoid.
// But a hang-up costs the caller nothing, so on its own it is a free run on
// repeat. The bound is money, not a refusal:
//
//   - A paid request reserves a forgiveness TICKET when its handler starts,
//     priced at what it would be charged. The ticket is granted only while
//     every key the request carries (the verified payer AND the client IP) and
//     the whole service stay inside their budgets for the window, counting
//     both runs still in flight and runs already abandoned. In-flight runs
//     count, so a burst of concurrent hang-ups cannot all be granted. A route
//     whose effect outlives the answer (a memory write, an attestation, a
//     stored verdict, a purchase from an outside seller) never gets one.
//   - A payer's FIRST hang-up in the window is forgiven whatever it costs (a
//     video or a report priced above the per-key budget included): when every
//     key the request carries (its verified payer AND its IP) holds nothing,
//     neither in flight nor abandoned, the per-key budget does not apply to
//     that ticket. The service-wide budget still does, and so does the
//     lasting-effect rule. A request with no verified payer (IP only) gets no
//     such exemption. Once that ticket is in flight or abandoned, every later
//     ticket under the same payer or IP meets the ordinary per-key budget, so
//     the bound per key per window is max(per-key budget, one call's price);
//     farming a second free call needs a fresh wallet AND a fresh IP, and all
//     of them together stop at the service-wide budget.
//   - A run whose buyer left before the first byte is recorded as ABANDONED
//     under every key it carried and globally. Nothing clears that record
//     except time: a paid success does not, because a success is exactly what
//     an attacker would interleave to reset a counter.
//   - With a granted ticket, a hang-up is not settled (no charge, no refund).
//     WITHOUT one - the budget is spent, for this wallet, this IP or everyone
//     - the request is served exactly as before this rule existed: the rail
//     settles the <400 response, and the charge the buyer never received is
//     booked as owed in the refund ledger. Nobody is ever refused service by
//     this module; running out of budget only puts the cost back on the
//     buyer, where the refund pipeline's own caps and human review apply.
//
// Keys are verified identities only: the signed EIP-3009 payer, the Tempo
// sender the gate VERIFIED (req.mppTempoSender), or the credits key, plus
// always the client IP. A client-supplied field (a Tempo credential's
// `source`) is never a key, because choosing a fresh key per request is how a
// per-key bound is walked around. A key is held only as a keyed digest of that
// identity (its kind prefix kept, so a denial can still say "ip budget"): the
// module never needs the address itself, and the persisted file below must not
// hold a list of client IPs.
//
// The ABANDONED records persist: a deploy is a restart, we deploy often, and a
// budget that every restart refills is not a bound. They are written to
// HANGUP_FORGIVE_FILE (default /data/hangup-forgiveness.json when /data exists,
// nothing otherwise; "off" disables) shortly after each abandoned run, flushed
// on shutdown, and read back at boot, pruned to the window. In-flight
// reservations are not persisted: a restart ends every run in flight. Per-key
// records carry across a restart only when the digest secret is stable
// (HANGUP_FORGIVE_SALT, else POW_SECRET, else MPP_SECRET_KEY); the
// service-wide record always does. Money is counted in integer micro-dollars.
//
// With the state database on (STATE_DATABASE_URL, src/state-db.js) the same
// records are one JSON document named "hangup-forgiveness.json": the file is
// imported once at the first boot, every persist writes the row (on the same
// debounce) and writes the file through when the volume is there, and the
// boot load is a promise the server awaits before it listens
// (loadHangupForgiveness returns at once with `loaded: false` and a `ready`
// promise in that mode). The budget survives a deploy either way.
//
// With a Redis configured (src/shared-limits.js) the budget is also shared
// across replicas as it is spent: every granted ticket is an entry in a shared
// in-flight window under each of its keys and under the service, every
// abandoned run an entry in a shared abandoned window for the budget window,
// and a reservation checks and adds in one script on Redis
// (reserveSharedTicket) against the larger of the shared and this process's
// own figures, so two replicas never both spend the last of a budget.
// Without Redis the
// reservation is synchronous as before; with it, it returns a promise of the
// ticket (the dispatcher awaits it). A shared store that does not answer
// leaves the decision to this process's own records, never a wider budget.

import { createHmac, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { privateReadFile, privateWriteAtomic, privateWriteAtomicAsync } from "./private-file.js";
import { join } from "node:path";
import { createJsonDocument } from "./json-document.js";
import { stateDbEnabled, trackStoreReady } from "./state-db.js";
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded, keyOf as sharedKeyOf, OP_MS } from "./shared-limits.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { withLoopTimeout } from "./loop-deadline.js";
import { limiterKey } from "./rate-limit.js";

const MICRO = 1_000_000;
const MAX_KEYS = 20_000;
const PERSIST_DEBOUNCE_MS = 2_000;
const FILE_VERSION = 1;

// Default budgets, per 24 h window, sized for micro-transactions: most
// catalog calls cost a fraction of a cent, so a quarter per key still covers
// dozens of abandoned runs from an honest short-timeout client, and the
// service-wide figure bounds what everyone together can walk away from. A
// single call priced above the per-key budget is forgiven only as the payer's
// first hang-up of the window (above); one priced above the service-wide
// budget is never forgiven: its hang-up is settled and booked as owed.
// HANGUP_FORGIVE_KEY_USD and HANGUP_FORGIVE_GLOBAL_USD override them.
export const DEFAULT_KEY_BUDGET_USD = 0.25;
export const DEFAULT_GLOBAL_BUDGET_USD = 2;

// Routes whose effect persists whether or not the answer is delivered. Not
// settling an abandoned run is only right when the run left nothing behind
// but spent compute; on these the handler has already changed something that
// a hang-up does not undo, so they never take a ticket: a hang-up is settled
// and the undelivered answer booked as owed, as before the rule existed.
//   - the memory family's writers: the wallet's namespace (keys, counters,
//     grants, remembered documents) has changed;
//   - attest: an attestation on Base is permanent and paid for in gas;
//   - feedback: the verdict is stored against the sale;
//   - price-webhook, coin-alert: the registration is kept and later delivered to;
//   - testnet-fund: the faucet drip is sent and spends the shared faucet allowance;
//   - every route that spends our own wallet (catalog `spendsOwnWallet` or
//     `paysThirdPartySeller`: the route-execute tiers, seller-payability, the
//     flight tools, decide-execute): it pays outside sellers or gas from our
//     wallet, and that payment is not returned.
// Readers in the same families (memory-read, memory-grants, memory-log,
// memory-recall, feedback-summary) leave nothing behind and follow the budget.
// scripts/test-hangup-settlement.js checks this list against the booted
// catalog: every slug must exist, every route-execute tier must be listed, and
// every memory route must be classified as a writer here or as a known reader.
// scripts/test-gateway-nanopayments.js builds every flagged catalog definition
// and fails when one is missing here (defHasLastingEffect reads the flags too).
// The list itself lives in src/lasting-effect-slugs.js (no imports), so the
// keep-alive plan reads it before any install; hasLastingEffect(slug) is
// "never forgiven" here.
// A skill pack that runs one of them as a step has its effect too
// (src/pack-step-guards.js); every server reader takes it from here.
import { LASTING_EFFECT_SLUG_LIST, hasLastingEffect as listedLastingEffect } from "./lasting-effect-slugs.js";
import { packInherits } from "./pack-step-guards.js";
export { LASTING_EFFECT_SLUG_LIST };
export function hasLastingEffect(slug) {
  return listedLastingEffect(slug) || packInherits(slug, listedLastingEffect);
}

/**
 * The same question asked of a catalog definition: its slug is listed, or its
 * flags say it spends our own wallet (`spendsOwnWallet`) or buys from an
 * outside seller (`paysThirdPartySeller`). Read by every surface that holds
 * the definition, so a flagged route is covered before anyone lists it.
 */
export function defHasLastingEffect(def) {
  return !!def && typeof def === "object" && (hasLastingEffect(def.slug) || def.spendsOwnWallet === true || def.paysThirdPartySeller === true);
}

const KEY_KINDS = new Set(["ip", "tempo", "credits"]);
let processSecret = null;
function digestSecret() {
  const s = String(process.env.HANGUP_FORGIVE_SALT || process.env.POW_SECRET || process.env.MPP_SECRET_KEY || "").trim();
  if (s) return s;
  // No stable secret: digests still work within this process, and per-key
  // records simply do not match after a restart (the service-wide one does).
  if (!processSecret) processSecret = randomBytes(32).toString("hex");
  return processSecret;
}

/** The client-address key a ticket is counted under: `ip:` and the address
 *  as limiterKey reads it (an IPv6 /64 is one client, an IPv4 address as
 *  given), so rotating addresses inside one /64 shares one budget. */
export function hangupAddressKey(ip) {
  return `ip:${limiterKey(String(ip ?? "?"))}`;
}

/** `kind:digest` for a raw identity key. The kind ("ip", "tempo", "credits",
 *  else "payer") survives so a denial can name which budget bound it. */
export function hangupKeyDigest(raw) {
  const k = String(raw);
  const i = k.indexOf(":");
  const kind = i > 0 && KEY_KINDS.has(k.slice(0, i)) ? k.slice(0, i) : "payer";
  return `${kind}:${createHmac("sha256", digestSecret()).update(k).digest("hex").slice(0, 24)}`;
}

function envNumber(name, dflt) {
  const raw = String(process.env[name] ?? "").trim();
  if (raw === "") return dflt;
  const n = Number(raw);
  // A malformed value reads as unset, never as a wider budget.
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/** Call-time config (a test boot sets the env before it starts the server). */
export function hangupForgivenessConfig() {
  const off = String(process.env.HANGUP_FORGIVE || "").trim().toLowerCase() === "off";
  return {
    enabled: !off,
    keyMicro: Math.round(envNumber("HANGUP_FORGIVE_KEY_USD", DEFAULT_KEY_BUDGET_USD) * MICRO),
    globalMicro: Math.round(envNumber("HANGUP_FORGIVE_GLOBAL_USD", DEFAULT_GLOBAL_BUDGET_USD) * MICRO),
    windowMs: Math.max(1_000, envNumber("HANGUP_FORGIVE_WINDOW_MS", 24 * 60 * 60 * 1000)),
  };
}

// ---- the shared half ----------------------------------------------------------
// hf-in: granted, unfinished runs (an entry per ticket per key, weight = micro,
// inside HANGUP_INFLIGHT_WINDOW_MS so a holder that died stops counting);
// hf-ab: abandoned runs inside the budget window. "global" is the service.
const SHARED = sharedLimitsEnabled();
const PROC = `${process.pid}-${randomBytes(3).toString("hex")}`;
let ticketSeq = 0;
const CONTROL = "hangup-forgiveness";
/** How long a granted, unfinished run counts as in flight on the shared store (HANGUP_INFLIGHT_WINDOW_MS). */
export const INFLIGHT_WINDOW_MS = () => Math.max(10_000, envNumber("HANGUP_INFLIGHT_WINDOW_MS", 15 * 60_000));
const GLOBAL_KEY = "global";
/** Shared view for the keys of a ticket: { inflight: Map, abandoned: Map } by key (GLOBAL_KEY included), or null. */
async function readSharedBudget(keys, now, windowMs) {
  const all = [GLOBAL_KEY, ...keys];
  const items = [];
  for (const k of all) {
    items.push({ name: "hf-in", key: k, windowMs: INFLIGHT_WINDOW_MS() });
    items.push({ name: "hf-ab", key: k, windowMs });
  }
  const r = await shared.windowReadMany(items, { now });
  if (!r.ok) { noteSharedLimitsDegraded(CONTROL, r); return null; }
  const inflight = new Map(), abandoned = new Map();
  all.forEach((k, i) => { inflight.set(k, r.results[2 * i]?.sum || 0); abandoned.set(k, r.results[2 * i + 1]?.sum || 0); });
  return { inflight, abandoned };
}
// The reservation on the shared store is ONE script over every window the
// ticket is bounded by (the service and each of its keys): prune, sum
// in-flight plus abandoned, check each budget against the larger of that sum
// and this process's own figures, and add the ticket to every in-flight
// window only when all of them have room. Two replicas granting at once
// queue on Redis instead of passing on the same reading (a read followed by
// separate adds let each replica spend the remaining budget once more). A
// store that does not answer leaves the decision to the read-then-grant path
// (readSharedBudget). Entries are encoded as shared-limits.js encodes them
// (`<micro>|<member>`), so its reads and removals see the same rows.
// KEYS: per window i (0 = service): hf-in, hf-ab.
// ARGV: inCutoff, abCutoff, inWindowMs, encodedMember, score, micro, then per
// window i: cap, floorIn, floorAb, first (1 when an empty window admits the
// ticket whatever its price: the payer's first hang-up, key windows only).
const TICKET_RESERVE = `
local function wsum(key, cutoff)
  redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
  local items = redis.call('ZRANGE', key, 0, -1)
  local s = 0
  for i = 1, #items do s = s + (tonumber(string.match(items[i], '^(%-?%d+)|')) or 1) end
  return s
end
local n = #KEYS / 2
local micro = tonumber(ARGV[6])
for i = 1, n do
  local inSum = wsum(KEYS[2 * i - 1], ARGV[1])
  local abSum = wsum(KEYS[2 * i], ARGV[2])
  local base = 6 + (i - 1) * 4
  local used = math.max(inSum, tonumber(ARGV[base + 2])) + math.max(abSum, tonumber(ARGV[base + 3]))
  local first = tonumber(ARGV[base + 4]) == 1 and used == 0
  if used + micro > tonumber(ARGV[base + 1]) and not first then return { 0, i } end
end
for i = 1, n do
  redis.call('ZADD', KEYS[2 * i - 1], ARGV[5], ARGV[4])
  redis.call('PEXPIRE', KEYS[2 * i - 1], ARGV[3])
end
return { 1, 0 }`;
/** Grant on the shared store in one step: `{ granted: true }`, `{ granted:
 *  false, index }` (0 = the service, else the ticket key at index - 1), or
 *  null when the store did not answer. */
async function reserveSharedTicket(ticket, cfg, now) {
  let c = null;
  try { c = await getSharedRedisClient(); } catch { c = null; }
  if (!c) { noteSharedLimitsDegraded(CONTROL, { ok: false, error: "redis unavailable" }); return null; }
  const windows = [GLOBAL_KEY, ...ticket.keys];
  globalAbandoned = prune(globalAbandoned, now, cfg.windowMs);
  const keys = [], perWindow = [];
  for (const k of windows) {
    keys.push(sharedKeyOf("hf-in", k), sharedKeyOf("hf-ab", k));
    if (k === GLOBAL_KEY) perWindow.push(cfg.globalMicro, globalInflight, sumOf(globalAbandoned), 0);
    else perWindow.push(cfg.keyMicro, inflightByKey.get(k) || 0, abandonedMicro(k, now, cfg.windowMs), firstEligible(ticket) ? 1 : 0);
  }
  const inMs = INFLIGHT_WINDOW_MS();
  try {
    // Loop time (src/loop-deadline.js): an answer that landed while the loop
    // was held is read, not booked as a store that did not answer.
    const r = await withLoopTimeout(c.eval(TICKET_RESERVE, {
      keys,
      arguments: [now - inMs, now - cfg.windowMs, Math.max(1, Math.round(inMs)), `${Math.trunc(ticket.micro)}|${ticket.id}`, now, ticket.micro, ...perWindow].map(String),
    }), OP_MS(), () => new Error("shared-limits: command timed out"));
    if (Number(r?.[0]) === 1) return { granted: true };
    return { granted: false, index: Math.max(0, (Number(r?.[1]) || 1) - 1) };
  } catch (e) {
    noteSharedLimitsDegraded(CONTROL, { ok: false, error: String(e?.message || e).slice(0, 120) });
    return null;
  }
}
function sharedGrant(ticket, now) {
  for (const k of [GLOBAL_KEY, ...ticket.keys]) void sharedWrite(CONTROL, shared.windowAdd("hf-in", k, { windowMs: INFLIGHT_WINDOW_MS(), member: ticket.id, weight: ticket.micro, now }));
}
function sharedSettle(ticket, abandoned, now, windowMs) {
  for (const k of [GLOBAL_KEY, ...ticket.keys]) {
    void sharedWrite(CONTROL, shared.windowRemove("hf-in", k, { member: ticket.id, weight: ticket.micro }));
    if (abandoned) void sharedWrite(CONTROL, shared.windowAdd("hf-ab", k, { windowMs, member: ticket.id, weight: ticket.micro, now }));
  }
}

const inflightByKey = new Map(); // key -> micro-dollars held by granted, unfinished runs
let globalInflight = 0;
const abandonedByKey = new Map(); // key -> [[t, micro], ...] oldest first
let globalAbandoned = []; // [[t, micro], ...] oldest first
let lastExhaustedLog = 0;

function prune(list, now, windowMs) {
  let i = 0;
  while (i < list.length && now - list[i][0] >= windowMs) i++;
  return i ? list.slice(i) : list;
}
function sumOf(list) { let s = 0; for (const [, m] of list) s += m; return s; }
function abandonedMicro(key, now, windowMs) {
  const list = abandonedByKey.get(key);
  if (!list) return 0;
  const kept = prune(list, now, windowMs);
  if (!kept.length) { abandonedByKey.delete(key); return 0; }
  if (kept !== list) abandonedByKey.set(key, kept);
  return sumOf(kept);
}
function evictIfFull() {
  if (abandonedByKey.size < MAX_KEYS) return;
  // Oldest insertion first. Forgetting a key only ever makes that key's next
  // run LESS likely to be refused forgiveness, and the global budget still
  // holds, so the bound the service relies on does not move.
  const drop = abandonedByKey.size - MAX_KEYS + 1;
  let n = 0;
  for (const k of abandonedByKey.keys()) { abandonedByKey.delete(k); if (++n >= drop) break; }
}

/** The ticket on a request, or null. Own property only: a polluted prototype
 *  must never make a request look forgiven (and therefore unsettled). */
function ticketOf(req) {
  if (!req || typeof req !== "object" || !Object.hasOwn(req, "__a402HangupTicket")) return null;
  const t = req.__a402HangupTicket;
  return t && typeof t === "object" ? t : null;
}

/** True when this request holds a GRANTED ticket: a close before the first
 *  byte cancels its charge. Every settlement point reads this through
 *  chargeCancelledForClientGone() in src/hangup-settlement.js. */
export function hangupForgiven(req) {
  return ticketOf(req)?.granted === true;
}

/** Why this request's ticket was denied ("lasting effect", "payer budget",
 *  ...), or null when it holds a granted ticket or none at all. For the log
 *  line that books an undelivered charge as owed. */
export function hangupTicketDenial(req) {
  const t = ticketOf(req);
  return t && t.granted !== true && typeof t.reason === "string" ? t.reason : null;
}

/** True when this request's ticket was granted and its run recorded as
 *  ABANDONED: the run counts against every budget the ticket was reserved
 *  under. A charge given back outside the refund ledger (a payment channel's
 *  credit) is taken only then, so the budget bounds it as it bounds every
 *  withheld charge. */
export function hangupTicketAbandoned(req) {
  const t = ticketOf(req);
  return t?.granted === true && t.state === "abandoned";
}

/** The reason an undelivered charge's owed row stores, in the words the
 *  refund planner reads (scripts/refund-run.js isRepeatHangup): the ticket's
 *  denial FIRST ("payer budget", "ip budget", "global budget", "lasting
 *  effect", ...), so a hang-up past a spent budget is held for review
 *  whatever path booked it; else the booking's own reason (a connector that
 *  stopped waiting); else "settled in flight" for a granted ticket that lost
 *  the race to a settle already sent, or "no ticket". */
export function hangupDebtReason(req, reason = null) {
  return hangupTicketDenial(req) || reason || (hangupForgiven(req) ? "settled in flight" : "no ticket");
}

/**
 * Reserve a forgiveness ticket for a paid request whose handler is starting.
 * Returns the ticket (synchronously without a shared store; a promise of it
 * with one, so `await` covers both).
 * `keys` are the verified identities it carries (falsy entries dropped);
 * `priceUsd` is what it would be charged; `slug` is the catalog route, and a
 * slug with a lasting effect (hasLastingEffect), or any route whose def says
 * it spends our own wallet before settlement (`spendsOwnWallet`, passed by the
 * caller from the catalog def), is always denied. Always
 * stores a ticket on the request (granted or not, with the reason) and
 * returns it.
 */
export function reserveHangupForgiveness(req, { keys = [], priceUsd = 0, slug = null, spendsOwnWallet = false, now = Date.now() } = {}) {
  const cfg = hangupForgivenessConfig();
  const uniq = [...new Set(keys.filter((k) => typeof k === "string" && k).map(hangupKeyDigest))];
  const micro = Math.max(0, Math.round(Number(priceUsd) * MICRO) || 0);
  const ticket = { granted: false, keys: uniq, micro, state: "denied", reason: null, id: `${PROC}:${++ticketSeq}` };
  const store = (t) => { if (req && typeof req === "object") Object.defineProperty(req, "__a402HangupTicket", { value: t, writable: true, configurable: true, enumerable: false }); return t; };
  if (!cfg.enabled) { ticket.reason = "disabled"; return store(ticket); }
  // Before any budget is read: a route that leaves something behind is never
  // forgiven, however much budget is left, and spends none of it.
  if (hasLastingEffect(slug) || spendsOwnWallet === true) { ticket.reason = "lasting effect"; return store(ticket); }
  if (!(micro > 0)) { ticket.reason = "no price"; return store(ticket); }
  // Every request carries at least the IP key; one that carries none is not
  // bounded per key, so it is never forgiven.
  if (!uniq.length) { ticket.reason = "no key"; return store(ticket); }
  // A single call priced above the service-wide budget could never be
  // forgiven, whatever else is spent: say so, and keep it from reading as (and
  // warning about) a spent service-wide budget. One priced above the per-key
  // budget goes on: it is forgiven only as the payer's first hang-up.
  if (micro > cfg.globalMicro) { ticket.reason = "over service budget"; return store(ticket); }
  // Without a verified payer there is no first-hang-up exemption, so a call
  // priced above the per-key budget could never be forgiven either.
  if (micro > cfg.keyMicro && !firstEligible(ticket)) { ticket.reason = "over per-key budget"; return store(ticket); }
  if (!SHARED) return store(decideTicket(ticket, cfg, now, null));
  return reserveSharedTicket(ticket, cfg, now).then((r) => {
    // The store did not answer: the read-then-grant path on what it can read.
    if (r === null) return readSharedBudget(uniq, now, cfg.windowMs).then((view) => store(decideTicket(ticket, cfg, now, view)));
    if (!r.granted) {
      if (r.index === 0) { ticket.reason = "global budget"; noteGlobalExhausted(now); }
      else ticket.reason = String(uniq[r.index - 1] || "").startsWith("ip:") ? "ip budget" : "payer budget";
      return store(ticket);
    }
    // Granted on the shared store (its in-flight entries are written): book it here.
    return store(grantTicket(ticket, now, { sharedDone: true }));
  });
}
function noteGlobalExhausted(now) {
  if (now - lastExhaustedLog > 60_000) {
    lastExhaustedLog = now;
    console.warn("[hangup] forgiveness budget for the whole service is spent for this window: a buyer who leaves before the answer is charged and the charge booked as owed until it clears");
  }
}
/** True when this ticket may be the payer's first hang-up of the window: it
 *  carries a verified payer key (tempo, credits or an EIP-3009 payer), not
 *  only an IP. Whether it IS the first is read per key at the decision: a key
 *  with nothing in flight and nothing abandoned. */
function firstEligible(ticket) {
  return ticket.keys.some((k) => !k.startsWith("ip:"));
}
/** Book a granted ticket in this process (and on the shared store unless the
 *  reservation script already did). */
function grantTicket(ticket, now, { sharedDone = false } = {}) {
  for (const k of ticket.keys) inflightByKey.set(k, (inflightByKey.get(k) || 0) + ticket.micro);
  globalInflight += ticket.micro;
  ticket.granted = true;
  ticket.state = "inflight";
  if (SHARED && !sharedDone) sharedGrant(ticket, now);
  return ticket;
}
/** The budget decision. `view` is the shared figures (or null): each budget
 *  is checked against the larger of this process's figure and the shared one,
 *  so a store that answers less than this process knows never widens it. */
function decideTicket(ticket, cfg, now, view) {
  const { micro } = ticket;
  globalAbandoned = prune(globalAbandoned, now, cfg.windowMs);
  const gIn = Math.max(globalInflight, view?.inflight.get(GLOBAL_KEY) || 0);
  const gAb = Math.max(sumOf(globalAbandoned), view?.abandoned.get(GLOBAL_KEY) || 0);
  if (gIn + gAb + micro > cfg.globalMicro) {
    ticket.reason = "global budget";
    noteGlobalExhausted(now);
    return ticket;
  }
  for (const k of ticket.keys) {
    const kIn = Math.max(inflightByKey.get(k) || 0, view?.inflight.get(k) || 0);
    const kAb = Math.max(abandonedMicro(k, now, cfg.windowMs), view?.abandoned.get(k) || 0);
    // The payer's first hang-up of the window: an empty key admits the ticket
    // whatever its price (the bound is in the header comment).
    if (kIn + kAb + micro > cfg.keyMicro && !(firstEligible(ticket) && kIn + kAb === 0)) {
      ticket.reason = k.startsWith("ip:") ? "ip budget" : "payer budget";
      return ticket;
    }
  }
  return grantTicket(ticket, now);
}

/**
 * Finish a request's ticket: `abandoned` when the buyer left before the first
 * byte (recorded under every key and globally, for the window), otherwise the
 * reservation is simply returned. Idempotent; a denied ticket holds nothing.
 */
export function settleHangupTicket(req, { abandoned = false, now = Date.now() } = {}) {
  const t = ticketOf(req);
  if (!t || !t.granted || t.state !== "inflight") return false;
  for (const k of t.keys) {
    const left = (inflightByKey.get(k) || 0) - t.micro;
    if (left > 0) inflightByKey.set(k, left); else inflightByKey.delete(k);
  }
  globalInflight = Math.max(0, globalInflight - t.micro);
  if (SHARED) sharedSettle(t, abandoned, now, hangupForgivenessConfig().windowMs);
  if (abandoned) {
    evictIfFull();
    for (const k of t.keys) { const list = abandonedByKey.get(k) || []; list.push([now, t.micro]); abandonedByKey.set(k, list); }
    globalAbandoned.push([now, t.micro]);
    t.state = "abandoned";
    schedulePersist();
  } else {
    t.state = "released";
  }
  return true;
}

/** Counts for the operator surface: how much of the budget is in use. */
export function hangupForgivenessStatus(now = Date.now()) {
  const cfg = hangupForgivenessConfig();
  globalAbandoned = prune(globalAbandoned, now, cfg.windowMs);
  return {
    enabled: cfg.enabled,
    windowHours: Math.round((cfg.windowMs / 3_600_000) * 100) / 100,
    perKeyBudgetUsd: cfg.keyMicro / MICRO,
    globalBudgetUsd: cfg.globalMicro / MICRO,
    abandonedInWindow: globalAbandoned.length,
    abandonedUsdInWindow: sumOf(globalAbandoned) / MICRO,
    inflightUsd: globalInflight / MICRO,
    keysTracked: abandonedByKey.size,
    persisted: persistPath() !== null || stateDbEnabled(),
    lastPersistError: lastPersistError,
    // Routes a hang-up is never forgiven on (their effect outlives the answer).
    neverForgiven: LASTING_EFFECT_SLUG_LIST,
  };
}

// ---- Persistence of the abandoned records ----

let persistTimer = null;
let persistWriting = false;
let persistAgain = false;
let lastPersistError = null;

/** Where the abandoned records live, or null when nothing is persisted. */
export function persistPath() {
  const raw = String(process.env.HANGUP_FORGIVE_FILE ?? "").trim();
  if (raw.toLowerCase() === "off") return null;
  if (raw) return raw;
  return existsSync("/data") ? join("/data", "hangup-forgiveness.json") : null;
}

function snapshotDoc(now = Date.now()) {
  const { windowMs } = hangupForgivenessConfig();
  globalAbandoned = prune(globalAbandoned, now, windowMs);
  const keys = [];
  for (const k of [...abandonedByKey.keys()]) {
    if (abandonedMicro(k, now, windowMs) > 0) keys.push([k, abandonedByKey.get(k)]);
  }
  return { v: FILE_VERSION, savedAt: now, global: globalAbandoned, keys };
}
function snapshot(now = Date.now()) { return JSON.stringify(snapshotDoc(now)); }

// The state-database document (null without a database). Built once per
// persist path, so a test that moves HANGUP_FORGIVE_FILE gets a fresh one.
export const HANGUP_DOCUMENT_NAME = "hangup-forgiveness.json";
let stateDoc = null;
let stateDocFile = undefined;
function stateDocument() {
  if (!stateDbEnabled()) return null;
  const file = persistPath();
  if (!stateDoc || stateDocFile !== file) {
    stateDoc = createJsonDocument({ name: HANGUP_DOCUMENT_NAME, file, log: console.warn });
    stateDocFile = file;
  }
  return stateDoc;
}

function schedulePersist() {
  if ((!persistPath() && !stateDbEnabled()) || persistTimer) return;
  persistTimer = setTimeout(() => { persistTimer = null; void persistNow(); }, PERSIST_DEBOUNCE_MS);
  persistTimer.unref?.();
}

/**
 * Two bodies' records as one: per list (the service-wide one and each key's),
 * every record either side holds, a record that both hold counted once (the
 * larger count of an identical [t, micro] pair), expired and malformed ones
 * dropped. A record is never removed except by the window, so this is the
 * union of two containers' records. Exported for tests.
 */
export function mergeHangupDocs(stored, mine, now = Date.now()) {
  const { windowMs } = hangupForgivenessConfig();
  const maxMicro = 1_000 * MICRO;
  const valid = (d) => d && typeof d === "object" && d.v === FILE_VERSION;
  if (!valid(stored)) return mine;
  const union = (a, b) => {
    const count = new Map();
    const take = (list, side) => {
      const seen = new Map();
      for (const e of Array.isArray(list) ? list : []) {
        const c = cleanEntry(e, now, windowMs, maxMicro); if (!c) continue;
        const k = `${c[0]}:${c[1]}`;
        seen.set(k, (seen.get(k) || 0) + 1);
      }
      for (const [k, n] of seen) { const cur = count.get(k) || [0, 0]; cur[side] = n; count.set(k, cur); }
    };
    take(a, 0); take(b, 1);
    const out = [];
    for (const [k, [x, y]] of count) { const [t, m] = k.split(":").map(Number); for (let i = 0; i < Math.max(x, y); i++) out.push([t, m]); }
    return out.sort((p, q) => p[0] - q[0]);
  };
  const keyRe = /^(ip|tempo|credits|payer):[0-9a-f]{24}$/;
  const keys = new Map();
  for (const d of [stored, mine]) for (const row of Array.isArray(d.keys) ? d.keys : []) {
    if (Array.isArray(row) && row.length === 2 && typeof row[0] === "string" && keyRe.test(row[0])) keys.set(row[0], null);
  }
  const listOf = (d, k) => (Array.isArray(d.keys) ? d.keys.find((r) => Array.isArray(r) && r[0] === k)?.[1] : null) || [];
  const keyRows = [];
  for (const k of keys.keys()) { const l = union(listOf(stored, k), listOf(mine, k)); if (l.length) keyRows.push([k, l]); }
  return { v: FILE_VERSION, savedAt: now, global: union(stored.global, mine.global), keys: keyRows };
}

/** Write the abandoned records now (the document row with a state database,
 *  else the file, tmp + rename). Never throws. With a database the write
 *  merges this container's records into the row's (a versioned
 *  read-modify-write), so two containers never drop each other's records. */
export async function persistNow() {
  const doc = stateDocument();
  if (doc) {
    const r = await doc.update((stored) => mergeHangupDocs(stored, snapshotDoc()), { fallback: null });
    lastPersistError = r.ok ? null : String(r.error || doc.lastError || "save failed").slice(0, 80);
    return r.ok;
  }
  const path = persistPath();
  if (!path) return false;
  if (persistWriting) { persistAgain = true; return false; }
  persistWriting = true;
  try {
    // Private to this user, never through a link (src/private-file.js).
    await privateWriteAtomicAsync(path, snapshot(), { mkdir: true });
    lastPersistError = null;
    return true;
  } catch (err) {
    lastPersistError = String(err?.code || err?.message || err).slice(0, 80);
    return false;
  } finally {
    persistWriting = false;
    if (persistAgain) { persistAgain = false; schedulePersist(); }
  }
}

/** Synchronous flush for shutdown. Never throws. With a state database the
 *  row write is started here and finishes during the drain (true means
 *  "started"); the file, when there is one, is still written synchronously so
 *  a rollback reads a current one. */
export function flushHangupForgiveness() {
  const doc = stateDocument();
  const path = persistPath();
  if (!path && !doc) return false;
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  if (doc) { void persistNow().catch(() => {}); }
  if (!path) return true;
  try {
    privateWriteAtomic(path, snapshot(), { mkdir: true, tmp: `${path}.tmp-${process.pid}-sync` });
    lastPersistError = null;
    return true;
  } catch (err) {
    lastPersistError = String(err?.code || err?.message || err).slice(0, 80);
    return false;
  }
}

// One [t, micro] record from the file, or null. Strict: a record from the
// future (past a minute of clock skew) or outside the window is dropped, and
// micro must be a positive whole number no larger than the service budget.
function cleanEntry(e, now, windowMs, maxMicro) {
  if (!Array.isArray(e) || e.length !== 2) return null;
  const [t, m] = e;
  if (!Number.isFinite(t) || !Number.isInteger(m) || m <= 0 || m > maxMicro) return null;
  if (t > now + 60_000 || now - t >= windowMs) return null;
  return [t, m];
}

/**
 * Read the abandoned records back at boot and merge them in, pruned to the
 * window. Anything malformed is skipped, never trusted. Returns what was
 * loaded; a missing file loads nothing.
 */
export function loadHangupForgiveness(now = Date.now()) {
  const out = { loaded: false, global: 0, keys: 0 };
  const sdoc = stateDocument();
  if (sdoc) {
    // The row (the file imported once when there is no row yet), applied when
    // it arrives; the server awaits every tracked store before it listens.
    out.ready = trackStoreReady((async () => {
      const body = await sdoc.load(null);
      if (body === null) {
        if (sdoc.lastError) { lastPersistError = `load: ${String(sdoc.lastError).slice(0, 60)}`; console.warn(`[hangup] forgiveness records not restored: ${sdoc.lastError}`); }
        return { loaded: false, global: 0, keys: 0 };
      }
      const r = applyLoadedDoc(body, now);
      if (r.loaded) console.log(`[hangup] forgiveness records restored from the state database: ${r.global} service-wide, ${r.keys} keys`);
      return r;
    })());
    return out;
  }
  const path = persistPath();
  if (!path || !existsSync(path)) return out;
  let doc;
  try { doc = JSON.parse(privateReadFile(path)); } catch (err) { lastPersistError = `load: ${String(err?.code || err?.message || err).slice(0, 60)}`; return out; }
  return applyLoadedDoc(doc, now);
}

/** The strict reader shared by the file and the document: a malformed,
 *  expired, future or oversized record is dropped, a raw key refused. */
function applyLoadedDoc(doc, now) {
  const out = { loaded: false, global: 0, keys: 0 };
  if (!doc || typeof doc !== "object" || doc.v !== FILE_VERSION) return out;
  const { windowMs } = hangupForgivenessConfig();
  // A sanity bound only: a record is never larger than the per-key budget
  // that granted it, and a budget lowered since then must not discard records
  // granted under the old one (they keep counting in full).
  const maxMicro = 1_000 * MICRO;
  const g = (Array.isArray(doc.global) ? doc.global : []).map((e) => cleanEntry(e, now, windowMs, maxMicro)).filter(Boolean);
  globalAbandoned = [...globalAbandoned, ...g].sort((a, b) => a[0] - b[0]);
  out.global = g.length;
  const rows = Array.isArray(doc.keys) ? doc.keys : [];
  for (const row of rows) {
    if (!Array.isArray(row) || row.length !== 2) continue;
    const [k, list] = row;
    if (typeof k !== "string" || !/^(ip|tempo|credits|payer):[0-9a-f]{24}$/.test(k) || !Array.isArray(list)) continue;
    const kept = list.map((e) => cleanEntry(e, now, windowMs, maxMicro)).filter(Boolean);
    if (!kept.length) continue;
    evictIfFull();
    abandonedByKey.set(k, [...(abandonedByKey.get(k) || []), ...kept].sort((a, b) => a[0] - b[0]));
    out.keys++;
  }
  out.loaded = true;
  return out;
}

/** Whether this process writes the budget through to the shared store. */
export const _hangupForgivenessShared = SHARED;
/** Test seam only. */
export function _resetHangupForgiveness() {
  inflightByKey.clear(); globalInflight = 0; abandonedByKey.clear(); globalAbandoned = []; lastExhaustedLog = 0;
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  lastPersistError = null;
  stateDoc = null; stateDocFile = undefined;
}
