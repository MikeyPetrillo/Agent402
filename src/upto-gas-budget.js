// A hard daily cap on sponsored Permit2 approvals (the x402 gas sponsoring
// extensions on the upto accepts, src/upto-gas-sponsoring.js), and the rule
// that an approval is sponsored only inside a payment that settles.
//
// An upto buyer whose wallet has not approved Permit2 can sign that approval
// off chain (eip2612GasSponsoring: an EIP-2612 permit) or as a raw
// transaction (erc20ApprovalGasSponsoring), and the facilitator submits it,
// paying its gas, when it settles the payment. Measured on Base (2026-12-11,
// a public RPC's estimate, block 68985245): the USDC permit that approves
// Permit2 is 95,626 gas as a transaction of its own (a plain approve is
// 56,529), at a gas price near 0.006 gwei: under a tenth of a cent each.
//
// The rule, enforced by the x402 hooks below:
//   - A payment asks for sponsorship when an extension under a sponsoring
//     key carries any field of the signed approval with a value other than
//     null (for eip2612GasSponsoring: from, asset, spender, amount, nonce,
//     deadline and signature; for erc20ApprovalGasSponsoring:
//     signedTransaction), and one whose signed field is not a string is
//     refused, uncharged. A client that copies the route's declaration
//     (description and version only) onto its payment asks for nothing, and
//     is served as any other payment.
//   - Before verification (cheap, no place taken): a payment that asks is
//     refused (nothing runs, nothing is charged) unless it pays with the upto
//     scheme and the key it names is declared on this server's 402s now
//     (X402_UPTO_GAS_SPONSORING on, the settling facilitator lists it, and the
//     day has room). So a wallet that merely appears, or a client that adds
//     the extension to an offer that never carried it, gets nothing sponsored.
//   - After a verification that passed, and before the handler runs, comes
//     admission, the only gate. The payment's place is made of its verified
//     payer and its client network and kept on its request; it is judged on
//     approvals BOOKED plus the places held by runs in flight (the pool, its
//     payer, its network's share, the reserve), and refused there,
//     uncharged, when it can have none; a payment with no verified payer, no
//     client network or no request to follow is refused there too. A place
//     admitted is never refused later: no settle is aborted for the budget,
//     so a run the handler served is never left unsold by it. The place is
//     booked into the rolling 24 h window when the settle succeeds with a
//     transaction (the approval was submitted with it), once, under the
//     place's own payer and network, and so is one a settle-failure hook
//     recovered (payments.js settledByRecovery) or a failure that may still
//     land; it is given back the moment its run ends unsettled (an error
//     answer, a canceled or failed settle).
//   - Runs that end uncharged hold their places only while they run. A
//     payment that finds every place it could take held by runs in flight
//     waits for one (at most UPTO_GAS_WAIT_MS, then gas_sponsoring_busy,
//     uncharged); a freed place goes to the waiter whose network holds the
//     fewest places in flight (its provider block's first, then its
//     network's), then to the one that came first, so a holder's next run
//     queues behind the callers already waiting. Only a payment its BOOKED
//     counts can never admit today is refused at once.
//   - One provider block cannot hold the pool with runs in flight. Runs from
//     one block (providerBlockKey, from the same limiter key: an IPv6 /32,
//     which holds 65,536 /48s, or an IPv4 /16) hold at most uptoGasBlockHeld
//     places at once (a tenth of the cap, 50 of the default 500), however many
//     networks and wallets inside it they come from; a further payment from
//     the block waits like any other and, its place still held, is refused
//     gas_sponsoring_busy after the wait. The bound: holding every place with
//     runs that each outlast UPTO_GAS_WAIT_MS (and end unsettled, so nothing
//     is booked) takes runs from cap / uptoGasBlockHeld blocks at once (ten
//     IPv6 registry allocations or IPv4 /16s at the default), and a caller
//     from a block those runs hold is the one kept waiting. What a caller
//     refused loses is the sponsorship only: the refusal is uncharged, says
//     how to approve Permit2 from the wallet, and a wallet with that approval
//     pays the same upto accept with no place needed.
//   - One payer cannot hold the pool. A verified payer runs or waits with at
//     most one sponsored payment at a time, and books at most
//     X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY sponsored approvals (default
//     UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily) in the rolling 24 h. A
//     sponsored EIP-2612 permit for an amount other than its payment's
//     permitted amount is refused before verification, uncharged
//     (gas_sponsoring_permit_amount): the payment contract would refuse it. The payment contract accepts a permit only for the
//     amount its payment moves, so a sponsored approval lets Permit2 move up
//     to that payment's amount and covers that one payment: each call from a
//     wallet that has not approved Permit2 itself asks for its own, inside
//     the same share, and a wallet that approves Permit2 once from its own
//     wallet asks for nothing and is served as any other.
//   - One network cannot hold the pool either. The client network a payment
//     comes from (an IPv6 /48, an IPv4 /24: wideNetworkKey) books and holds
//     at most perNetworkShare of the day's cap together (uptoGasNetworkDaily:
//     20 of the default 500), and a part of the pool (reserveShare, a fifth,
//     100 of the default) is kept for networks with no approval booked or
//     held today, so a party with a handful of networks books a handful of
//     networks' shares and a new network still finds a place. Nobody is refused a purchase: a
//     refused sponsorship is uncharged and its answer says how to approve
//     Permit2 from the wallet, and the route's 402 keeps offering the upto
//     accept, which a wallet with that approval pays with no sponsorship.
//   - At most X402_UPTO_GAS_SPONSOR_DAILY_MAX approvals (default
//     UPTO_GAS_SPONSOR_DEFAULTS.dailyMax) are booked in a rolling 24 h, all
//     payers together; at the cap the 402s stop declaring the keys (open()
//     reads false) and a payment that asks anyway is refused. `0` sponsors
//     nothing. The windows are shared across replicas and restarts through
//     the shared store, with this process's own copy beside them; places in
//     flight are this process's, so with several replicas the pool can be
//     passed by at most the runs the other replicas hold at the same moment.
import { createHash } from "node:crypto";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { GAS_SPONSORING_KEYS } from "./upto-gas-sponsoring.js";
import { NOT_CHARGED } from "./not-charged.js";
import { limiterKey, wideNetworkKey, providerBlockKey } from "./rate-limit.js";

export const UPTO_GAS_SPONSOR_DEFAULTS = Object.freeze({ dailyMax: 500, perPayerDaily: 20, perNetworkShare: 1 / 25, reserveShare: 1 / 5, blockHeldShare: 1 / 10 });
/** A client network's day share of a cap of `cap` approvals: perNetworkShare of it, at least one. */
export const uptoGasNetworkDaily = (cap) => Math.max(1, Math.floor(cap * UPTO_GAS_SPONSOR_DEFAULTS.perNetworkShare));
/** The places of a cap of `cap` that runs in flight from one provider block
 *  (providerBlockKey: an IPv6 /32, an IPv4 /16) hold at once: blockHeldShare
 *  of it, never under a network's day share (50 of the default 500). */
export const uptoGasBlockHeld = (cap) => Math.max(uptoGasNetworkDaily(cap), Math.ceil(cap * UPTO_GAS_SPONSOR_DEFAULTS.blockHeldShare));
/** The places of a cap of `cap` kept for networks with no approval today. */
export const uptoGasReserve = (cap) => Math.ceil(cap * UPTO_GAS_SPONSOR_DEFAULTS.reserveShare);
export const UPTO_GAS_SPONSOR_WINDOW_MS = 24 * 3_600_000;
const NAME = "upto-gas-sponsor";
const ALL = "all";

export const UPTO_GAS_NOT_OFFERED = "gas_sponsoring_not_offered";
export const UPTO_GAS_SPENT = "gas_sponsoring_spent";
export const UPTO_GAS_CHECK_FAILED = "gas_sponsoring_check_failed";
export const UPTO_GAS_MALFORMED = "gas_sponsoring_malformed";
export const UPTO_GAS_ONE_AT_A_TIME = "gas_sponsoring_one_at_a_time";
export const UPTO_GAS_USED_TODAY = "gas_sponsoring_used_today";
export const UPTO_GAS_FULL_NOW = "gas_sponsoring_busy";
export const UPTO_GAS_PERMIT_AMOUNT = "gas_sponsoring_permit_amount";
export const UPTO_GAS_PERMIT_MISMATCH = "gas_sponsoring_permit_mismatch";
/** Permit2's canonical address: the spender a wallet approves. */
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/** The day's cap on sponsored approvals: a whole number from
 *  X402_UPTO_GAS_SPONSOR_DAILY_MAX (0 sponsors nothing); anything else reads
 *  the default. */
export function uptoGasSponsorDailyMax(env = process.env) {
  const raw = String(env.X402_UPTO_GAS_SPONSOR_DAILY_MAX ?? "").trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : UPTO_GAS_SPONSOR_DEFAULTS.dailyMax;
}
/** One wallet's day share of sponsored approvals: a whole number from
 *  X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY (0 sponsors no wallet); anything
 *  else reads the default. */
export function uptoGasSponsorPerPayerDaily(env = process.env) {
  const raw = String(env.X402_UPTO_GAS_SPONSOR_PER_PAYER_DAILY ?? "").trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily;
}

/** A uint256 as a BigInt from any numeric form a field arrives in (a
 *  decimal or 0x hex string, a safe integer, a BigInt), or null when it is
 *  missing or not a whole number in range. An empty string is not zero. */
export function uintOf(v) {
  let n = null;
  if (typeof v === "bigint") n = v;
  else if (typeof v === "number") n = Number.isSafeInteger(v) ? BigInt(v) : null;
  else if (typeof v === "string") {
    const t = v.trim();
    if (/^(?:0x[0-9a-fA-F]{1,64}|[0-9]{1,78})$/.test(t)) { try { n = BigInt(t); } catch { n = null; } }
  }
  return n !== null && n >= 0n && n < 2n ** 256n ? n : null;
}
const sameAddress = (a, b) => typeof a === "string" && typeof b === "string" && /^0x[0-9a-fA-F]{40}$/.test(a) && a.toLowerCase() === b.toLowerCase();
const chainIdOf = (network) => { const m = /^eip155:(\d+)$/.exec(String(network || "")); return m ? BigInt(m[1]) : null; };

/**
 * The first field of a sponsored EIP-2612 permit that does not match the
 * payment it rides with, or null. Checked before verification (and again at
 * the place check, with the verified payer), uncharged, so a permit the
 * payment contract or the token would refuse at settle is never served:
 *   - amount: the permit's value equals the Permit2 authorization's permitted
 *     amount, read in any numeric form (the upto payment contract takes a
 *     permit only for that amount; agent402-mcp 0.23.2 signed the largest
 *     uint256); missing or unreadable is a mismatch;
 *   - spender: Permit2, the only spender the payment contract pulls through;
 *   - from (the owner): the Permit2 authorization's own `from` when it names
 *     one, and the verified payer when one is known;
 *   - asset (the token): the authorization's permitted token when it names one;
 *   - deadline: a whole number not already past;
 *   - nonce: a whole number (its value is the token's to judge);
 *   - chainId, when the permit carries one: the payment's network.
 * A payment whose sponsoring key is not eip2612GasSponsoring, or that carries
 * no signed permit field, is not read here.
 */
export function sponsoredPermitMismatch(paymentPayload, { now = Date.now(), payer = null, network = null } = {}) {
  const ext = extensionsOf(paymentPayload);
  const info = ext ? infoOf(ext, "eip2612GasSponsoring") : null;
  if (!info || typeof info !== "object") return null;
  if (!SPONSORED_APPROVAL_FIELDS.eip2612GasSponsoring.some((f) => Object.hasOwn(info, f) && given(info[f]))) return null;
  const auth = paymentPayload?.payload?.permit2Authorization;
  const permitted = auth && typeof auth === "object" ? auth.permitted : null;
  const value = uintOf(info.amount);
  if (value === null) return "amount";
  if (permitted && given(permitted.amount)) {
    const want = uintOf(permitted.amount);
    if (want === null || want !== value) return "amount";
  }
  if (!sameAddress(info.spender, PERMIT2_ADDRESS)) return "spender";
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(info.from ?? ""))) return "from";
  if (auth && given(auth.from) && !sameAddress(info.from, auth.from)) return "from";
  if (payer && /^0x[0-9a-fA-F]{40}$/.test(String(payer)) && !sameAddress(info.from, payer)) return "from";
  if (permitted && given(permitted.token) && !sameAddress(info.asset, permitted.token)) return "asset";
  const deadline = uintOf(info.deadline);
  if (deadline === null || deadline <= BigInt(Math.floor(now / 1000))) return "deadline";
  if (uintOf(info.nonce) === null) return "nonce";
  if (given(info.chainId)) {
    const want = chainIdOf(network ?? paymentPayload?.accepted?.network);
    const got = uintOf(info.chainId);
    if (got === null || (want !== null && got !== want)) return "chainId";
  }
  return null;
}
/** Whether a sponsored EIP-2612 permit's amount differs from its payment's
 *  permitted amount (or does not read). Kept for its readers; the full check
 *  is sponsoredPermitMismatch. */
export function sponsoredPermitAmountMismatch(paymentPayload) {
  return sponsoredPermitMismatch(paymentPayload) === "amount";
}

// The signed fields each sponsoring key's info carries when a payment really
// asks (the x402 gas sponsoring extensions); the route's own declaration
// (description, version) carries none of them.
export const SPONSORED_APPROVAL_FIELDS = Object.freeze({
  eip2612GasSponsoring: Object.freeze(["from", "asset", "spender", "amount", "nonce", "deadline", "signature"]),
  erc20ApprovalGasSponsoring: Object.freeze(["signedTransaction"]),
});
// A signed field is read as given whenever it holds any value but null: the
// facilitator reads these fields by truthiness and coerces what it reads (an
// array ["0"] reads "0"), so a field this server cannot read as asked must
// never read as "asks for nothing" here.
const given = (v) => v !== null && v !== undefined;

const infoOf = (ext, k) => (ext[k] && typeof ext[k] === "object" ? ext[k].info : null);
const extensionsOf = (paymentPayload) => {
  const ext = paymentPayload && typeof paymentPayload === "object" ? paymentPayload.extensions : null;
  return ext && typeof ext === "object" ? ext : null;
};

/** The sponsoring key a payment payload asks for (its `extensions`, with any
 *  signed field of the approval in the key's info), or null. */
export function sponsoredApprovalOf(paymentPayload) {
  const ext = extensionsOf(paymentPayload);
  if (!ext) return null;
  for (const k of GAS_SPONSORING_KEYS) {
    if (!Object.hasOwn(ext, k)) continue;
    const info = infoOf(ext, k);
    const fields = SPONSORED_APPROVAL_FIELDS[k] || [];
    if (info && typeof info === "object" && fields.some((f) => Object.hasOwn(info, f) && given(info[f]))) return k;
  }
  return null;
}

/** Whether a sponsoring key's info holds a signed field that is given but
 *  not a string (a number, an array, an object): such a payment is refused,
 *  uncharged, whatever the switch says. */
export function sponsoredApprovalMalformed(paymentPayload) {
  const ext = extensionsOf(paymentPayload);
  if (!ext) return false;
  for (const k of GAS_SPONSORING_KEYS) {
    if (!Object.hasOwn(ext, k)) continue;
    const info = infoOf(ext, k);
    if (!info || typeof info !== "object") continue;
    for (const f of SPONSORED_APPROVAL_FIELDS[k] || []) if (Object.hasOwn(info, f) && given(info[f]) && typeof info[f] !== "string") return true;
  }
  return false;
}

/** The scheme a payment pays with (its requirements, else what it accepted). */
const schemeOf = (ctx) => String(ctx?.requirements?.scheme ?? ctx?.paymentPayload?.accepted?.scheme ?? "");

/** One payment's place: the digest of its verified payer, its signed payload
 *  and its extension. */
export function sponsoredApprovalId(paymentPayload, payer = "") {
  let text = "";
  try { text = JSON.stringify([String(payer || "").toLowerCase(), paymentPayload?.payload ?? null, paymentPayload?.extensions ?? null]); } catch { text = String(Math.random()); }
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/** How long a verified payment waits for a place held by a run in flight before it is refused sponsorship. */
export const UPTO_GAS_WAIT_MS = 20_000;
/** The longest a place is held for a run that reports no end (a backstop: every run ends through a hook). */
export const UPTO_GAS_HOLD_MAX_MS = 15 * 60_000;
const MAX_WAITING = 512;

/**
 * The day's budget. `max()` the cap, `now()` the clock, `store` the shared
 * window (local: this process's copy, used when the shared one cannot answer).
 *
 * Admission is the only gate. A place is a request's own object
 * ({ payer, net }, made by place() and kept on the request as
 * __uptoGasPlace): it is judged once, at admission, on approvals BOOKED plus
 * the places held by runs in flight in this process, for the pool, its payer
 * and its client network, and a place admitted is never refused later. It is
 * booked when its settle succeeds (book(place)) and given back when its run
 * ends unsettled (end(place)). A payment that finds every place it could take
 * held by runs in flight waits for one (at most UPTO_GAS_WAIT_MS); a freed
 * place goes to the waiter whose client network holds the fewest places in
 * flight, then to the one that came first, so runs that end uncharged hand
 * their places on in turn and never keep a waiting caller out. Only a
 * payment its booked counts can never admit today is refused at once.
 */
export function createUptoGasBudget({ max = () => uptoGasSponsorDailyMax(), now = () => Date.now(), store = shared, local = createMemoryLimits(), onChange = () => {}, perPayerDaily = () => uptoGasSponsorPerPayerDaily(), perNetworkDaily = null, perBlockHeld = null, reserve = null, waitMs = UPTO_GAS_WAIT_MS, holdMaxMs = UPTO_GAS_HOLD_MAX_MS, maxWaiting = MAX_WAITING } = {}) {
  const running = new Set(); // places admitted whose run has not ended
  const waiting = []; // { place, read, seq, resolve, timer }: verified payments waiting for a place
  let seq = 0;
  const mine = []; // { at, payer, net } booked by this process in the window: read with no await
  let booked = 0; // the window's count at the last read or booking
  let readAt = 0;
  const counts = { admitted: 0, waited: 0, refusedSpent: 0, refusedBusy: 0, refusedUsed: 0, refusedFull: 0, refusedUnplaced: 0, booked: 0, released: 0 };
  const changed = () => { try { onChange(); } catch { /* a listener never breaks a payment */ } };
  const lower = (p) => (p ? String(p).toLowerCase() : null);
  const netShareOf = (cap) => perNetworkDaily ?? uptoGasNetworkDaily(cap);
  // Never under the network share this budget runs with: a block holds at least what one of its networks may.
  const blockHeldOf = (cap) => perBlockHeld ?? Math.max(netShareOf(cap), uptoGasBlockHeld(cap));

  function mineCount(pick, t) {
    while (mine.length && mine[0].at <= t - UPTO_GAS_SPONSOR_WINDOW_MS) mine.shift();
    let n = 0;
    for (const m of mine) if (pick(m)) n++;
    return n;
  }
  const heldBy = (pick) => { let n = 0; for (const p of running) if (pick(p)) n++; return n; };

  // The larger of the shared window and this process's copies: a booking the
  // shared store missed while it could not answer still counts here.
  async function readBooked(t = now()) {
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, now: t };
    let r = null;
    try { r = await store.windowRead(NAME, ALL, args); } catch { r = null; }
    const own = await local.windowRead(NAME, ALL, args);
    const of = (x) => (x?.ok ? Number(x.count) || 0 : null);
    const a = of(r), b = of(own);
    const n = a === null && b === null ? null : Math.max(a ?? 0, b ?? 0, mineCount(() => true, t));
    if (n !== null) { booked = n; readAt = t; }
    return n;
  }

  /** Whether the day has room for one more sponsored approval (sync; booked only, at the last reading). */
  function open() {
    const cap = max();
    return cap > 0 && booked < cap;
  }

  // One key's booked count in the window: the larger of the shared store's and this process's.
  async function readKey(key, t) {
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, now: t };
    let r = null;
    try { r = await store.windowRead(NAME, key, args); } catch { r = null; }
    const own = await local.windowRead(NAME, key, args);
    return Math.max(r?.ok ? Number(r.count) || 0 : 0, own?.ok ? Number(own.count) || 0 : 0);
  }
  const payerKey = (p) => `payer:${p}`;
  const netKey = (n) => `net:${n}`;

  // The booked counts (pool, payer, network), read from the windows.
  async function readCounts(pl, t) {
    const all = await readBooked(t);
    const payer = await readKey(payerKey(pl.payer), t);
    const network = await readKey(netKey(pl.net), t);
    return { all, payer, network };
  }

  // The one rule, on counts: { ok } or { ok: false, reason }. `withHeld`
  // adds the places held by runs in flight in this process (admission's
  // judgment); without it, booked approvals alone (whether the payment could
  // be admitted today at all).
  // `pre` (a handoff's counts, countsNow): the same figures read from maps
  // counted once, so a handoff never rescans the running set per waiter.
  function judge(cap, pl, read, t, withHeld, pre = null) {
    if (read.all === null) return { ok: false, reason: UPTO_GAS_SPENT };
    let all, payer, network;
    if (pre) {
      const h = withHeld ? pre.held : null;
      all = Math.max(read.all, pre.mine.all) + (h ? h.all : 0);
      payer = Math.max(read.payer, pre.mine.payer.get(pl.payer) || 0) + (h ? h.payer.get(pl.payer) || 0 : 0);
      network = Math.max(read.network, pre.mine.net.get(pl.net) || 0) + (h ? h.net.get(pl.net) || 0 : 0);
    } else {
      const add = (f) => (withHeld ? heldBy(f) : 0);
      all = Math.max(read.all, mineCount(() => true, t)) + add(() => true);
      payer = Math.max(read.payer, mineCount((m) => m.payer === pl.payer, t)) + add((p) => p.payer === pl.payer);
      network = Math.max(read.network, mineCount((m) => m.net === pl.net, t)) + add((p) => p.net === pl.net);
    }
    const kept = reserve ?? uptoGasReserve(cap);
    if (payer >= (typeof perPayerDaily === "function" ? perPayerDaily() : perPayerDaily) || network >= netShareOf(cap)) return { ok: false, reason: UPTO_GAS_USED_TODAY };
    if (all >= cap) return { ok: false, reason: UPTO_GAS_SPENT };
    // The reserve: a network with an approval booked or held today takes no
    // place from the last `kept` of the pool; those wait for new networks.
    if (network > 0 && all >= cap - kept) return { ok: false, reason: UPTO_GAS_USED_TODAY };
    // One provider block's runs in flight hold at most blockHeldOf(cap) places
    // at once, however many networks inside it they come from: past that a
    // payment from the block waits (held places only; booked ones are judged
    // per network above), so the rest of the pool stays open to other blocks.
    const blockHeld = withHeld ? (pre ? pre.held.block.get(pl.block) || 0 : heldBy((p) => p.block === pl.block)) : 0;
    if (withHeld && blockHeld >= blockHeldOf(cap)) return { ok: false, reason: UPTO_GAS_FULL_NOW };
    return { ok: true };
  }
  const tally = (reason) => {
    if (reason === UPTO_GAS_SPENT) { counts.refusedSpent++; changed(); }
    else if (reason === UPTO_GAS_ONE_AT_A_TIME) counts.refusedBusy++;
    else if (reason === UPTO_GAS_FULL_NOW) counts.refusedFull++;
    else counts.refusedUsed++;
  };
  // One sponsored payment per payer at a time, held or waiting.
  const busy = (pl) => [...running].some((p) => p !== pl && p.payer === pl.payer) || waiting.some((w) => w.place !== pl && w.place.payer === pl.payer);

  function start(pl) {
    pl.state = "running";
    running.add(pl);
    counts.admitted++;
    // A backstop only: every run ends through a hook (its booking, a settle
    // failure, a cancel, the response's end); one that reported none gives its place back here.
    const t = setTimeout(() => end(pl), holdMaxMs);
    if (typeof t?.unref === "function") t.unref();
    pl.timer = t;
  }

  function settleWaiter(w, verdict) {
    const i = waiting.indexOf(w);
    if (i < 0) return;
    waiting.splice(i, 1);
    clearTimeout(w.timer);
    if (verdict.ok) start(w.place);
    else { w.place.state = "ended"; tally(verdict.reason); }
    w.resolve(verdict);
  }

  // Hand freed places on: waiters in order of the places their network holds
  // in flight (fewest first), then of arrival; a waiter its booked counts can
  // no longer admit today is refused, one that does not fit yet keeps waiting.
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  // One pass over the running set and this process's bookings in the window.
  function countsNow(t) {
    mineCount(() => false, t); // drops bookings past the window
    const held = { all: running.size, payer: new Map(), net: new Map(), block: new Map() };
    for (const p of running) { bump(held.payer, p.payer); bump(held.net, p.net); bump(held.block, p.block); }
    const mineC = { all: mine.length, payer: new Map(), net: new Map() };
    for (const m of mine) { bump(mineC.payer, m.payer); bump(mineC.net, m.net); }
    return { held, mine: mineC };
  }
  function pump() {
    if (!waiting.length) return;
    const cap = max();
    const t = now();
    // The places held in flight and booked here, per payer, network and
    // provider block, counted once per handoff (outside the sort and the
    // judgments), and kept current as this handoff admits waiters.
    const pre = countsNow(t);
    const heldOf = new Map(pre.held.net);
    const blockOf = new Map(pre.held.block);
    const order = [...waiting].sort((a, b) => (blockOf.get(a.place.block) || 0) - (blockOf.get(b.place.block) || 0) || (heldOf.get(a.place.net) || 0) - (heldOf.get(b.place.net) || 0) || a.seq - b.seq);
    for (const w of order) {
      const never = cap > 0 ? judge(cap, w.place, w.read, t, false, pre) : { ok: false, reason: UPTO_GAS_SPENT };
      if (!never.ok) settleWaiter(w, never);
      else if (judge(cap, w.place, w.read, t, true, pre).ok) {
        settleWaiter(w, { ok: true });
        pre.held.all++;
        bump(pre.held.payer, w.place.payer);
        bump(pre.held.net, w.place.net);
        bump(pre.held.block, w.place.block);
      }
    }
  }

  /** A request's place: its verified payer (case folded), the client network
   *  it pays from and that network's provider block (the network itself when none is given). */
  function place({ payer = null, net = null, block = null } = {}) {
    const n = net ? String(net) : null;
    return { payer: lower(payer), net: n, block: block ? String(block) : n, state: "new", timer: null };
  }

  /** After a verification: judge the place on approvals booked plus places
   *  held in flight (the pool, its payer, its network, the reserve). Resolves
   *  { ok } (the place is held until book or end) or { ok: false, reason }.
   *  A place with no known payer or client network is refused here. */
  async function admit(pl) {
    if (!pl || typeof pl !== "object" || pl.state !== "new") return { ok: false, reason: UPTO_GAS_CHECK_FAILED };
    const cap = max();
    if (!(cap > 0)) { counts.refusedSpent++; pl.state = "ended"; return { ok: false, reason: UPTO_GAS_SPENT }; }
    if (!pl.payer || !pl.net) { counts.refusedUnplaced++; pl.state = "ended"; return { ok: false, reason: UPTO_GAS_CHECK_FAILED }; }
    pl.state = "judging";
    if (busy(pl)) { tally(UPTO_GAS_ONE_AT_A_TIME); pl.state = "ended"; return { ok: false, reason: UPTO_GAS_ONE_AT_A_TIME }; }
    const read = await readCounts(pl, now());
    // From here to the decision: no await, so two admissions in this process never take the same last place.
    if (pl.state !== "judging") return { ok: false, reason: UPTO_GAS_FULL_NOW };
    if (busy(pl)) { tally(UPTO_GAS_ONE_AT_A_TIME); pl.state = "ended"; return { ok: false, reason: UPTO_GAS_ONE_AT_A_TIME }; }
    const t = now();
    const never = judge(cap, pl, read, t, false);
    if (!never.ok) { tally(never.reason); pl.state = "ended"; return never; }
    if (judge(cap, pl, read, t, true).ok) { start(pl); return { ok: true }; }
    const sameNet = waiting.filter((w) => w.place.net === pl.net).length;
    const sameBlock = waiting.filter((w) => w.place.block === pl.block).length;
    if (waiting.length >= maxWaiting || sameNet >= netShareOf(cap) * 4 || sameBlock >= blockHeldOf(cap) * 4) { tally(UPTO_GAS_FULL_NOW); pl.state = "ended"; return { ok: false, reason: UPTO_GAS_FULL_NOW }; }
    pl.state = "waiting";
    counts.waited++;
    return new Promise((resolve) => {
      const w = { place: pl, read, seq: seq++, resolve, timer: null };
      w.timer = setTimeout(() => settleWaiter(w, { ok: false, reason: UPTO_GAS_FULL_NOW }), waitMs);
      waiting.push(w);
    });
  }

  /** The place's settle succeeded with a transaction: it is booked into the
   *  windows under the place's own payer and network, once per place. A
   *  settle that books after its run ended (a recovered or late one) is booked too. */
  async function book(pl) {
    if (!pl || typeof pl !== "object" || pl.state === "booked" || !pl.payer || !pl.net) return false;
    if (pl.state === "waiting") { const w = waiting.find((x) => x.place === pl); if (w) settleWaiter(w, { ok: false, reason: UPTO_GAS_FULL_NOW }); }
    pl.state = "booked";
    clearTimeout(pl.timer);
    running.delete(pl);
    const t = now();
    // Counted in this process's own window in the same tick it leaves the running set.
    mine.push({ at: t, payer: pl.payer, net: pl.net });
    if (mine.length > 4096) mine.shift();
    booked++;
    counts.booked++;
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, member: `${t}:${seq++}:${Math.random().toString(36).slice(2)}`, weight: 1, now: t };
    for (const key of [ALL, payerKey(pl.payer), netKey(pl.net)]) {
      await local.windowAdd(NAME, key, args);
      try { await store.windowAdd(NAME, key, args); } catch { /* this process's copy keeps it */ }
    }
    pump();
    if (!open()) changed();
    return true;
  }

  /** The place's run ended without a booking (an uncharged answer, a failed
   *  or canceled settle, its buyer gone while it waited): the place is given
   *  back and handed on to the next waiter. */
  function end(pl) {
    if (!pl || typeof pl !== "object") return false;
    if (pl.state === "waiting") {
      const w = waiting.find((x) => x.place === pl);
      if (w) settleWaiter(w, { ok: false, reason: UPTO_GAS_FULL_NOW });
      return true;
    }
    if (pl.state === "new" || pl.state === "judging") { pl.state = "ended"; return false; }
    if (pl.state !== "running") return false;
    pl.state = "ended";
    clearTimeout(pl.timer);
    running.delete(pl);
    counts.released++;
    pump();
    changed();
    return true;
  }

  return { place, admit, book, end, open, readBooked, state: () => ({ max: max(), booked, held: running.size, waiting: waiting.length, readAt, ...counts }) };
}

const reqOf = (ctx) => ctx?.transportContext?.request?.adapter?.req || null;
const placeOf = (req) => (req && Object.hasOwn(req, "__uptoGasPlace") && req.__uptoGasPlace && typeof req.__uptoGasPlace === "object" ? req.__uptoGasPlace : null);
const budgetOf = (req) => (req && Object.hasOwn(req, "__uptoGasBudget") ? req.__uptoGasBudget : null);

/** The refusal a hook guard gives when a check below throws, or when a payment's place cannot be known. */
export const UPTO_GAS_CHECK_REFUSAL = Object.freeze({ reason: UPTO_GAS_CHECK_FAILED, message: `The sponsored-approval check could not run for this payment. ${NOT_CHARGED} Retry shortly, or approve Permit2 from the paying wallet.` });

// How a wallet pays with no sponsorship: one approval of Permit2 from the wallet itself.
export const APPROVE_PERMIT2_HOW = `To pay now, approve Permit2 (${PERMIT2_ADDRESS}) once as a spender of the payment's token from the paying wallet, one approve transaction it sends itself, then pay again with the upto scheme and no gas sponsoring extension; a wallet with that approval is served as any other. A route that also offers the exact scheme takes it with no approval.`;
// What a sponsored approval allows and how what it leaves is undone, in every
// refusal that speaks of a wallet's sponsored approvals
// (scripts/test-claim-registry.js).
export const PERMIT2_ALLOWANCE_TERMS = `A sponsored approval lets Permit2 (${PERMIT2_ADDRESS}) move up to that payment's amount of that token from the wallet on that network, and Permit2 moves only what the payment's own signature allows. To revoke what an approval leaves, set the token's allowance for Permit2 to 0 with an approve transaction from the wallet, which needs a little of that network's gas token.`;
// Why a wallet needs a sponsored approval on a call whose Permit2 allowance is
// short, until it approves Permit2 itself (a settle below the ceiling can leave
// enough allowance for a cheaper next call, which then carries no permit).
const EACH_CALL = "Each call from a wallet that has not approved Permit2 itself takes its own sponsored approval when its Permit2 allowance is short; a wallet that approves Permit2 once from its own wallet needs none.";
const PERMIT_AMOUNT_MESSAGE = `This payment's sponsored Permit2 approval is for an amount other than the payment's own, and the payment contract takes a permit only for the payment's own amount. ${NOT_CHARGED} agent402-mcp 0.23.3 signs the permit for the payment's own amount: update with npx -y agent402-mcp@latest. ${APPROVE_PERMIT2_HOW}`;
const permitMismatchMessage = (field) => `This payment's sponsored Permit2 approval does not match the payment it rides with (its ${field}), so it could not settle. ${NOT_CHARGED} Sign the permit from the paying wallet, for Permit2 as spender, for the payment's own token and amount, with a deadline still ahead. ${APPROVE_PERMIT2_HOW}`;
const NOT_OFFERED_MESSAGE = `This payment asks for its Permit2 approval's gas to be sponsored, which this server does not offer now. ${NOT_CHARGED} ${APPROVE_PERMIT2_HOW}`;
const MALFORMED_MESSAGE = `This payment's sponsored Permit2 approval carries a signed field that is not a string. ${NOT_CHARGED} Send each signed field as a string. ${APPROVE_PERMIT2_HOW}`;
const SPENT_MESSAGE = `Sponsored Permit2 approvals for today are used up. ${NOT_CHARGED} ${APPROVE_PERMIT2_HOW}`;
const ONE_AT_A_TIME_MESSAGE = `This wallet already has a sponsored Permit2 approval in flight; one runs at a time. ${NOT_CHARGED} Retry when that call ends. ${EACH_CALL} ${PERMIT2_ALLOWANCE_TERMS} ${APPROVE_PERMIT2_HOW}`;
const USED_TODAY_MESSAGE = `This wallet, or the network it pays from, has had its share of sponsored Permit2 approvals for today. ${NOT_CHARGED} ${EACH_CALL} A wallet can approve Permit2 itself now, or pay with the exact scheme where the route offers it. ${PERMIT2_ALLOWANCE_TERMS} ${APPROVE_PERMIT2_HOW}`;
const FULL_NOW_MESSAGE = `Every sponsored Permit2 approval this payment could take is held by calls in flight, and none came free while it waited. ${NOT_CHARGED} Retry shortly. ${APPROVE_PERMIT2_HOW}`;
// Every refusal's words, for the claim registry's check.
export const UPTO_GAS_MESSAGES = Object.freeze({ permitAmount: PERMIT_AMOUNT_MESSAGE, notOffered: NOT_OFFERED_MESSAGE, malformed: MALFORMED_MESSAGE, spent: SPENT_MESSAGE, oneAtATime: ONE_AT_A_TIME_MESSAGE, usedToday: USED_TODAY_MESSAGE, fullNow: FULL_NOW_MESSAGE });
const MESSAGE_OF = Object.freeze({ [UPTO_GAS_SPENT]: SPENT_MESSAGE, [UPTO_GAS_ONE_AT_A_TIME]: ONE_AT_A_TIME_MESSAGE, [UPTO_GAS_USED_TODAY]: USED_TODAY_MESSAGE, [UPTO_GAS_FULL_NOW]: FULL_NOW_MESSAGE, [UPTO_GAS_CHECK_FAILED]: UPTO_GAS_CHECK_REFUSAL.message });
/** The client network a request pays from, as the per-network places key it (an IPv6 /48, an IPv4 /24), or null. */
export const clientNetworkOf = (req) => { const ip = req?.ip || req?.socket?.remoteAddress || ""; return ip ? wideNetworkKey(limiterKey(String(ip))) : null; };
/** The provider block a request pays from (an IPv6 /32, an IPv4 /16), from the same limiter key, or null. */
export const clientBlockOf = (req) => { const ip = req?.ip || req?.socket?.remoteAddress || ""; return ip ? providerBlockKey(limiterKey(String(ip))) : null; };

/**
 * A refusal, uncharged. The x402 core keeps only the reason code in the 402,
 * so the words go to the buyer through `remember` (payments.js passes the
 * verify hint's rememberHint): the 402 to the request carrying this payment
 * says how to pay with no sponsorship. The offer, its upto accept included,
 * is the route's own and unchanged.
 */
function refusal(ctx, reason, message, remember) {
  if (typeof remember === "function") {
    try { remember(ctx?.paymentPayload, { reason: String(reason).replace(/_/g, "-"), retry: "rebuild-payment", hint: message }); } catch { /* the words never decide a payment */ }
  }
  return { abort: true, reason, message };
}

/**
 * The beforeVerify check (payments.js wraps it in refusingHook): cheap, and it
 * takes no place. A payment that asks for sponsorship is refused unless it
 * pays with the upto scheme, names a key `declared()` lists now (empty while
 * the switch is off, the facilitator does not list a key, or the day is
 * spent) and the day reads open.
 */
export function uptoGasVerifyCheck({ budget, declared, remember = null }) {
  return async (ctx) => {
    const key = sponsoredApprovalOf(ctx?.paymentPayload);
    if (!key) return undefined;
    if (sponsoredApprovalMalformed(ctx?.paymentPayload)) return refusal(ctx, UPTO_GAS_MALFORMED, MALFORMED_MESSAGE, remember);
    if (schemeOf(ctx) !== "upto" || !declared().includes(key)) return refusal(ctx, UPTO_GAS_NOT_OFFERED, NOT_OFFERED_MESSAGE, remember);
    const off = sponsoredPermitMismatch(ctx?.paymentPayload, { network: ctx?.requirements?.network });
    if (off === "amount") return refusal(ctx, UPTO_GAS_PERMIT_AMOUNT, PERMIT_AMOUNT_MESSAGE, remember);
    if (off) return refusal(ctx, UPTO_GAS_PERMIT_MISMATCH, permitMismatchMessage(off), remember);
    if (!budget.open()) return refusal(ctx, UPTO_GAS_SPENT, SPENT_MESSAGE, remember);
    return undefined;
  };
}

/**
 * The afterVerify admission (payments.js wraps it in refusingHook; it runs
 * before the handler), the only gate: a verified payment that asks for
 * sponsorship gets a place made of its verified payer and its client
 * network, kept on its request as __uptoGasPlace (never looked up elsewhere),
 * judged on approvals booked plus places held in flight, and refused here,
 * uncharged, when it can have none. A payment with no request to follow, no
 * verified payer or no client network is refused here too. An admitted place
 * is never refused later: its settle books it, and its run's end (a cancel, a
 * settle failure, the response finishing, a buyer gone while it waited)
 * gives it back. `responseOnce` is the response-end helper
 * (src/response-events.js).
 */
export function uptoGasPlaceCheck({ budget, responseOnce, remember = null }) {
  return async (ctx) => {
    if (!ctx?.result?.isValid) return undefined;
    const key = sponsoredApprovalOf(ctx?.paymentPayload);
    if (key && sponsoredApprovalMalformed(ctx?.paymentPayload)) return refusal(ctx, UPTO_GAS_MALFORMED, MALFORMED_MESSAGE, remember);
    if (!key || schemeOf(ctx) !== "upto") return undefined;
    const off = sponsoredPermitMismatch(ctx?.paymentPayload, { payer: ctx.result.payer || null, network: ctx?.requirements?.network });
    if (off === "amount") return refusal(ctx, UPTO_GAS_PERMIT_AMOUNT, PERMIT_AMOUNT_MESSAGE, remember);
    if (off) return refusal(ctx, UPTO_GAS_PERMIT_MISMATCH, permitMismatchMessage(off), remember);
    const req = reqOf(ctx);
    const res = req?.res;
    // No request to follow: no place can be booked or given back, so none is admitted.
    if (!req || !res || typeof responseOnce !== "function") return refusal(ctx, UPTO_GAS_CHECK_FAILED, UPTO_GAS_CHECK_REFUSAL.message, remember);
    const pl = budget.place({ payer: ctx.result.payer || null, net: clientNetworkOf(req), block: clientBlockOf(req) });
    try {
      Object.defineProperty(req, "__uptoGasPlace", { value: pl, configurable: true, writable: true });
      Object.defineProperty(req, "__uptoGasBudget", { value: budget, configurable: true, writable: true });
    } catch { return refusal(ctx, UPTO_GAS_CHECK_FAILED, UPTO_GAS_CHECK_REFUSAL.message, remember); }
    // The response finishing ends the run (its settle, if any, came first).
    // A buyer gone ends only a wait: a run it left keeps its place until its
    // settle books it or its run ends, since the settle may still come.
    responseOnce(res, "finish", () => { budget.end(pl); });
    responseOnce(res, "close", () => { if (pl.state === "waiting" || pl.state === "new" || pl.state === "judging") budget.end(pl); });
    const a = await budget.admit(pl);
    if (!a.ok) return refusal(ctx, a.reason, MESSAGE_OF[a.reason] || SPENT_MESSAGE, remember);
    return undefined;
  };
}

/**
 * The afterSettle note (payments.js wraps it in passingHook): the request's
 * place is booked when its settle succeeded with a transaction, the one that
 * submitted the sponsored approval, under the place's own payer and network.
 */
export function uptoGasBookNote(budget) {
  return (ctx) => {
    const r = ctx?.result;
    if (!r || r.success !== true || typeof r.transaction !== "string" || !r.transaction) return undefined;
    const pl = placeOf(reqOf(ctx));
    return pl ? budget.book(pl).then(() => undefined) : undefined;
  };
}

/**
 * The run's end with no settlement (payments.js registers it on
 * onVerifiedPaymentCanceled: the handler answered an error or threw, a later
 * afterVerify hook refused, or a beforeSettle hook aborted the settle): the
 * place is given back at once.
 */
export function uptoGasRunCanceled(budget) {
  return (ctx) => { const pl = placeOf(reqOf(ctx)); if (pl) budget.end(pl); return undefined; };
}

/**
 * A settle failure nothing recovered (payments.js registers it after every
 * onSettleFailure hook that can recover a payment): a failure that may still
 * land on chain (`mayHaveLanded(ctx)`, the late-settlement reading) is
 * booked, since its approval may have been submitted; any other gives the place back.
 */
export function uptoGasSettleFailed({ budget, mayHaveLanded = () => false }) {
  return async (ctx) => {
    const pl = placeOf(reqOf(ctx));
    if (!pl) return undefined;
    let landed = false;
    try { landed = Boolean(mayHaveLanded(ctx)); } catch { landed = true; }
    if (landed) await budget.book(pl);
    else budget.end(pl);
    return undefined;
  };
}

/**
 * The same booking for a settle an onSettleFailure hook recovered (the settle
 * fallback chain, a transfer read on chain): the x402 core returns such a
 * result straight to the middleware with no afterSettle, so payments.js calls
 * this on every recovered path, beside releaseCoverOnSettled. The budget is the
 * one that admitted the request's place; a request that holds none books nothing.
 */
export function uptoGasBookRecovered(ctx, result) {
  const budget = budgetOf(reqOf(ctx));
  if (!budget) return undefined;
  try {
    const p = uptoGasBookNote(budget)({ ...ctx, result });
    return p && typeof p.catch === "function" ? p.catch(() => undefined) : p;
  } catch { return undefined; /* never break a settlement */ }
}
