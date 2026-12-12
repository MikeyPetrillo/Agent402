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
//   - After a verification that passed, and before the handler runs, it is
//     judged on approvals already BOOKED only (the pool, its payer's share,
//     its network's share, the reserve) and refused there, uncharged, when
//     they leave no room. A run in flight takes no place in the pool or any
//     share, so a run that never settles (an error answer, a failed settle, a
//     buyer gone) holds nothing another payer is judged by. An unverified
//     payment holds nothing at all.
//   - At the settle, before the facilitator call, the payment takes its place
//     atomically (booked approvals plus the settles taken in this process,
//     with no await between the last reading and the taking), and the place
//     is booked into the rolling 24 h window when the settle succeeds with a
//     transaction (the approval was submitted with it); a settle the take
//     refuses is aborted, uncharged, so the permit is never submitted, and a
//     taken place that books nothing is given back when the request ends. A
//     settle that succeeds after its request ended is still booked, and so
//     is one a settle-failure hook recovered (payments.js settledByRecovery).
//   - One payer cannot hold the pool. A verified payer runs at most one
//     sponsored payment at a time (that place is its own: no other wallet,
//     on its network or elsewhere, is judged by it), and books at most
//     UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily sponsored approvals in the
//     rolling 24 h. The permit agent402-mcp signs approves Permit2 with no
//     limit (uint256 max), so one sponsored approval sets an unlimited Permit2
//     allowance and every later payment from that wallet asks for nothing and
//     is served as any other; a client whose permit names less needs another
//     approval sooner, inside the same share.
//   - One network cannot hold the pool either. The client network a payment
//     comes from (an IPv6 /48, an IPv4 /24: wideNetworkKey) books at most
//     perNetworkShare of the day's cap together (uptoGasNetworkDaily: 2 of
//     the default 50), and a part of the pool (reserveShare, a fifth) is kept
//     for networks with no approval booked today, so a party
//     with a handful of networks books a handful of approvals and a new
//     network still finds a place. Nobody is refused a purchase: a
//     refused sponsorship is uncharged and its answer says how to approve
//     Permit2 from the wallet, and the route's 402 keeps offering the upto
//     accept, which a wallet with that approval pays with no sponsorship.
//   - At most X402_UPTO_GAS_SPONSOR_DAILY_MAX approvals (default
//     UPTO_GAS_SPONSOR_DEFAULTS.dailyMax) are booked in a rolling 24 h, all
//     payers together; at the cap the 402s stop declaring the keys (open()
//     reads false) and a payment that asks anyway is refused. `0` sponsors
//     nothing. The windows are shared across replicas and restarts through
//     the shared store, with this process's own copy beside them; the settle
//     take is atomic within one process, so with several replicas the pool
//     can be passed by at most the settles the other replicas take at the
//     same moment.
import { createHash } from "node:crypto";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { GAS_SPONSORING_KEYS } from "./upto-gas-sponsoring.js";
import { NOT_CHARGED } from "./not-charged.js";
import { limiterKey, wideNetworkKey } from "./rate-limit.js";

export const UPTO_GAS_SPONSOR_DEFAULTS = Object.freeze({ dailyMax: 50, perPayerDaily: 2, perNetworkShare: 1 / 25, reserveShare: 1 / 5 });
/** A client network's day share of a cap of `cap` approvals: perNetworkShare of it, at least one. */
export const uptoGasNetworkDaily = (cap) => Math.max(1, Math.floor(cap * UPTO_GAS_SPONSOR_DEFAULTS.perNetworkShare));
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
/** Permit2's canonical address: the spender a wallet approves once. */
export const PERMIT2_ADDRESS = "0x000000000022D473030F116dDEE9F6B43aC78BA3";

/** The day's cap on sponsored approvals: a whole number from
 *  X402_UPTO_GAS_SPONSOR_DAILY_MAX (0 sponsors nothing); anything else reads
 *  the default. */
export function uptoGasSponsorDailyMax(env = process.env) {
  const raw = String(env.X402_UPTO_GAS_SPONSOR_DAILY_MAX ?? "").trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : UPTO_GAS_SPONSOR_DEFAULTS.dailyMax;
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

/**
 * The day's budget. `max()` the cap, `now()` the clock, `store` the shared
 * window (local: this process's copy, used when the shared one cannot answer).
 *
 * Only booked approvals count against the pool, a payer's share or a
 * network's share. A run in flight holds one thing: its payer's own place
 * (one sponsored run at a time per wallet), which no other payer reads. The
 * settle takes the payment's place atomically in this process (booked plus
 * the settles taken and not yet ended, judged with no await between the
 * last reading and the taking) and the settle's success books it; a settle
 * the take refuses is aborted before the facilitator call (uptoGasSettleTake).
 */
export function createUptoGasBudget({ max = () => uptoGasSponsorDailyMax(), now = () => Date.now(), store = shared, local = createMemoryLimits(), onChange = () => {}, perPayerDaily = UPTO_GAS_SPONSOR_DEFAULTS.perPayerDaily, perNetworkDaily = null, reserve = null } = {}) {
  const running = new Map(); // id -> { payer } (admitted, its run not ended): read only for the same payer
  const settling = new Map(); // id -> { payer, net } (its settle taken, not booked or ended)
  const owners = new Map(); // id -> { payer, net }, kept a while for a settle that books after its run ended
  const bookedIds = new Set(); // ids booked lately (a place is booked once)
  const mine = []; // { at, payer, net } booked by this process in the window: read with no await
  let booked = 0; // the window's count at the last read or booking
  let readAt = 0;
  const counts = { admitted: 0, taken: 0, refusedSpent: 0, refusedBusy: 0, refusedUsed: 0, refusedAtSettle: 0, booked: 0, released: 0 };
  const changed = () => { try { onChange(); } catch { /* a listener never breaks a payment */ } };
  const lower = (p) => (p ? String(p).toLowerCase() : null);

  function mineCount(pick, t) {
    while (mine.length && mine[0].at <= t - UPTO_GAS_SPONSOR_WINDOW_MS) mine.shift();
    let n = 0;
    for (const m of mine) if (pick(m)) n++;
    return n;
  }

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
  const payerKey = (p) => (p ? `payer:${p}` : null);
  const netKey = (n) => (n ? `net:${n}` : null);

  // The booked counts (pool, payer, network), read from the windows.
  async function readCounts(who, net, t) {
    const all = await readBooked(t);
    const payer = who ? await readKey(payerKey(who), t) : 0;
    const network = net ? await readKey(netKey(net), t) : 0;
    return { all, payer, network };
  }

  // The one rule, on counts: { ok } or { ok: false, reason }. `withSettling`
  // adds the settles taken in this process (the settle's atomic take only).
  function judge(cap, who, net, read, t, withSettling) {
    if (read.all === null) return { ok: false, reason: UPTO_GAS_SPENT };
    const add = (f) => (withSettling ? [...settling.values()].filter(f).length : 0);
    const all = Math.max(read.all, mineCount(() => true, t)) + add(() => true);
    const payer = who ? Math.max(read.payer, mineCount((m) => m.payer === who, t)) + add((m) => m.payer === who) : 0;
    const network = net ? Math.max(read.network, mineCount((m) => m.net === net, t)) + add((m) => m.net === net) : 0;
    const netShare = perNetworkDaily ?? uptoGasNetworkDaily(cap);
    const kept = reserve ?? uptoGasReserve(cap);
    if ((who && payer >= perPayerDaily) || (net && network >= netShare)) return { ok: false, reason: UPTO_GAS_USED_TODAY };
    if (all >= cap) return { ok: false, reason: UPTO_GAS_SPENT };
    // The reserve: a network with an approval booked today takes no place
    // from the last `kept` of the pool; those wait for new networks.
    const seen = network > 0 || (!net && all > 0);
    if (seen && all >= cap - kept) return { ok: false, reason: UPTO_GAS_USED_TODAY };
    return { ok: true };
  }
  const tally = (reason) => { if (reason === UPTO_GAS_SPENT) { counts.refusedSpent++; changed(); } else counts.refusedUsed++; };

  /** After a verification: judge the payment `id` on booked approvals only,
   *  for the verified `payer` and the client network `net` it came from, and
   *  hold its payer's own place (one sponsored run in flight per wallet):
   *  { ok } or { ok: false, reason }. Nothing held here counts for anyone else. */
  async function admit(id, { payer = null, net = null } = {}) {
    const cap = max();
    if (!(cap > 0)) { counts.refusedSpent++; return { ok: false, reason: UPTO_GAS_SPENT }; }
    if (running.has(id)) return { ok: true };
    const who = lower(payer);
    const busy = () => who && [...running.entries()].some(([k, h]) => k !== id && h.payer === who);
    if (busy()) { counts.refusedBusy++; return { ok: false, reason: UPTO_GAS_ONE_AT_A_TIME }; }
    const t = now();
    const v = judge(cap, who, net, await readCounts(who, net, t), t, false);
    if (!v.ok) { tally(v.reason); return v; }
    // Read again after the awaits: another run of the same payer may have started meanwhile.
    if (busy()) { counts.refusedBusy++; return { ok: false, reason: UPTO_GAS_ONE_AT_A_TIME }; }
    running.set(id, { payer: who });
    owners.set(id, { payer: who, net });
    if (owners.size > 4096) owners.delete(owners.keys().next().value);
    counts.admitted++;
    return { ok: true };
  }

  /** At the settle, before the facilitator call: take the payment's place
   *  atomically (booked plus the settles taken in this process, judged with
   *  no await between the last reading and the taking): { ok } or
   *  { ok: false, reason }. A refused take means the settle must not run. */
  async function take(id, { payer = null, net = null } = {}) {
    const cap = max();
    if (!(cap > 0)) { counts.refusedSpent++; counts.refusedAtSettle++; return { ok: false, reason: UPTO_GAS_SPENT }; }
    if (settling.has(id) || bookedIds.has(id)) return { ok: true };
    const own = owners.get(id) || {};
    const who = lower(payer ?? own.payer);
    const where = net ?? own.net ?? null;
    const read = await readCounts(who, where, now());
    // From here to the set: no await, so two settles in this process never both take the last place.
    if (settling.has(id) || bookedIds.has(id)) return { ok: true };
    const v = judge(cap, who, where, read, now(), true);
    if (!v.ok) { tally(v.reason); counts.refusedAtSettle++; return v; }
    settling.set(id, { payer: who, net: where });
    if (!owners.has(id)) owners.set(id, { payer: who, net: where });
    counts.taken++;
    if (booked + settling.size >= cap) changed();
    return { ok: true };
  }

  /** The payment `id` settled with a transaction: its place is booked into the windows. */
  async function book(id) {
    // A settle that succeeded after its run ended (its buyer left) is still
    // booked: the approval's gas was spent. Booked once per id.
    if (bookedIds.has(id)) { settling.delete(id); return false; }
    bookedIds.add(id);
    if (bookedIds.size > 4096) bookedIds.delete(bookedIds.values().next().value);
    const t = now();
    const own = owners.get(id) || settling.get(id) || {};
    // Counted in this process's own window in the same tick it leaves the settling set.
    mine.push({ at: t, payer: own.payer || null, net: own.net || null });
    if (mine.length > 4096) mine.shift();
    settling.delete(id);
    running.delete(id);
    owners.delete(id);
    booked++;
    counts.booked++;
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, member: id, weight: 1, now: t };
    for (const key of [ALL, payerKey(own.payer), netKey(own.net)]) {
      if (!key) continue;
      await local.windowAdd(NAME, key, args);
      try { await store.windowAdd(NAME, key, args); } catch { /* this process's copy keeps it */ }
    }
    if (!open()) changed();
    return true;
  }

  /** The request ended: its payer's place, and a settle it took that booked nothing, are given back. */
  function release(id) {
    const a = running.delete(id);
    const b = settling.delete(id);
    if (!a && !b) return false;
    counts.released++;
    changed();
    return true;
  }

  return { admit, take, book, release, open, readBooked, state: () => ({ max: max(), booked, held: running.size, settling: settling.size, readAt, ...counts }) };
}

const reqOf = (ctx) => ctx?.transportContext?.request?.adapter?.req || null;

/** The refusal a hook guard gives when the verify check below throws. */
export const UPTO_GAS_CHECK_REFUSAL = Object.freeze({ reason: UPTO_GAS_CHECK_FAILED, message: `The sponsored-approval check could not run for this payment. ${NOT_CHARGED} Retry shortly, or approve Permit2 from the paying wallet.` });

// How a wallet pays with no sponsorship: one approval of Permit2 from the wallet itself.
export const APPROVE_PERMIT2_HOW = `To pay now, approve Permit2 (${PERMIT2_ADDRESS}) once as a spender of the payment's token from the paying wallet, one approve transaction it sends itself, then pay again with the upto scheme and no gas sponsoring extension; a wallet with that approval is served as any other. A route that also offers the exact scheme takes it with no approval.`;
// What a sponsored approval allows and how it is undone, in every refusal
// that names the approval's unlimited allowance (scripts/test-claim-registry.js).
export const PERMIT2_ALLOWANCE_TERMS = `A sponsored approval lets Permit2 (${PERMIT2_ADDRESS}) move an unlimited amount of that token from the wallet on that network; Permit2 still moves only what each payment's own signature allows. To revoke it, set the token's allowance for Permit2 to 0 with an approve transaction from the wallet, which needs a little of that network's gas token.`;
const NOT_OFFERED_MESSAGE = `This payment asks for its Permit2 approval's gas to be sponsored, which this server does not offer now. ${NOT_CHARGED} ${APPROVE_PERMIT2_HOW}`;
const MALFORMED_MESSAGE = `This payment's sponsored Permit2 approval carries a signed field that is not a string. ${NOT_CHARGED} Send each signed field as a string. ${APPROVE_PERMIT2_HOW}`;
const SPENT_MESSAGE = `Sponsored Permit2 approvals for today are used up. ${NOT_CHARGED} ${APPROVE_PERMIT2_HOW}`;
const ONE_AT_A_TIME_MESSAGE = `This wallet already has a sponsored Permit2 approval in flight; one runs at a time. ${NOT_CHARGED} Retry when that call ends; once it settles the wallet's Permit2 allowance has no limit and its next payment needs no sponsorship. ${PERMIT2_ALLOWANCE_TERMS} ${APPROVE_PERMIT2_HOW}`;
const USED_TODAY_MESSAGE = `This wallet, or the network it pays from, has had its share of sponsored Permit2 approvals for today. ${NOT_CHARGED} One sponsored approval sets an unlimited Permit2 allowance on the wallet's token, so a wallet that had one pays every later call with no gas sponsoring extension; any other wallet approves Permit2 once itself, or pays with the exact scheme where the route offers it. ${PERMIT2_ALLOWANCE_TERMS} ${APPROVE_PERMIT2_HOW}`;
// Every refusal's words, for the claim registry's check.
export const UPTO_GAS_MESSAGES = Object.freeze({ notOffered: NOT_OFFERED_MESSAGE, malformed: MALFORMED_MESSAGE, spent: SPENT_MESSAGE, oneAtATime: ONE_AT_A_TIME_MESSAGE, usedToday: USED_TODAY_MESSAGE });
const MESSAGE_OF = Object.freeze({ [UPTO_GAS_SPENT]: SPENT_MESSAGE, [UPTO_GAS_ONE_AT_A_TIME]: ONE_AT_A_TIME_MESSAGE, [UPTO_GAS_USED_TODAY]: USED_TODAY_MESSAGE });
/** The client network a request pays from, as the per-network places key it (an IPv6 /48, an IPv4 /24), or null. */
export const clientNetworkOf = (req) => { const ip = req?.ip || req?.socket?.remoteAddress || ""; return ip ? wideNetworkKey(limiterKey(String(ip))) : null; };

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
    if (!budget.open()) return refusal(ctx, UPTO_GAS_SPENT, SPENT_MESSAGE, remember);
    return undefined;
  };
}

/**
 * The afterVerify check (payments.js wraps it in refusingHook; it runs before
 * the handler): a verified payment that asks for sponsorship is judged on
 * approvals already booked (the pool, its payer's share, its client network's
 * share, the reserve) and refused, uncharged, when they leave no room. It
 * takes no place in the pool or any share: the one thing it holds is its
 * payer's own place (one sponsored run in flight per wallet), which no other
 * wallet reads, given back the moment the response ends; `responseOnce` is
 * the response-end helper (src/response-events.js). A run that never settles
 * holds nothing anyone else is judged by.
 */
export function uptoGasPlaceCheck({ budget, responseOnce, remember = null }) {
  return async (ctx) => {
    if (!ctx?.result?.isValid) return undefined;
    const key = sponsoredApprovalOf(ctx?.paymentPayload);
    if (key && sponsoredApprovalMalformed(ctx?.paymentPayload)) return refusal(ctx, UPTO_GAS_MALFORMED, MALFORMED_MESSAGE, remember);
    if (!key || schemeOf(ctx) !== "upto") return undefined;
    const id = sponsoredApprovalId(ctx.paymentPayload, ctx.result.payer);
    const req = reqOf(ctx);
    const a = await budget.admit(id, { payer: ctx.result.payer || null, net: clientNetworkOf(req) });
    if (!a.ok) return refusal(ctx, a.reason, MESSAGE_OF[a.reason] || SPENT_MESSAGE, remember);
    const res = req?.res;
    // No request to follow: nothing can take or book a place, so none is kept.
    if (!req || !res || typeof responseOnce !== "function") { budget.release(id); return undefined; }
    try {
      Object.defineProperty(req, "__uptoGasPlace", { value: id, configurable: true, writable: true });
      Object.defineProperty(req, "__uptoGasBudget", { value: budget, configurable: true, writable: true });
    } catch { budget.release(id); return undefined; }
    // Given back the moment the response ends (finished or its buyer gone),
    // with any settle place the request took that booked nothing; a settle
    // that succeeds later still books.
    responseOnce(res, "finish", () => { budget.release(id); });
    responseOnce(res, "close", () => { budget.release(id); });
    return undefined;
  };
}

const AT_SETTLE_MESSAGE = (reason) => `Sponsored Permit2 approvals were taken by other payments while this call ran, so this payment was not settled and its answer was not sent. ${NOT_CHARGED} ${reason === UPTO_GAS_USED_TODAY ? "This wallet, or the network it pays from, has had its share of sponsored approvals for today. " : ""}${APPROVE_PERMIT2_HOW}`;

/**
 * The beforeSettle take (payments.js wraps it in refusingHook and registers
 * it after every hook that may abort or skip a settle for its own reasons,
 * before the authorization claim): the request's place is taken atomically
 * against approvals booked and settles already taken in this process. A take
 * that finds no room aborts the settle before the facilitator call, so a
 * permit we will not sponsor is never submitted: the x402 core cancels the
 * payment (nothing charged, no settle-failure hook runs) and the middleware
 * answers a 402 in place of the buffered body, with the words to approve
 * Permit2 from the wallet. Concurrent settles never pass the pool or a share;
 * the price of that bound is a run the handler served that is not sold, which
 * happens only when other settles took the last places while it ran. A
 * request that holds no place (it asked for no sponsorship) passes untouched.
 */
export function uptoGasSettleTake({ budget, remember = null }) {
  return async (ctx) => {
    const req = reqOf(ctx);
    const id = req && Object.hasOwn(req, "__uptoGasPlace") ? req.__uptoGasPlace : null;
    if (!id) return undefined;
    const t = await budget.take(id);
    if (!t.ok) return refusal(ctx, t.reason, AT_SETTLE_MESSAGE(t.reason), remember);
    return undefined;
  };
}

/**
 * The afterSettle note (payments.js wraps it in passingHook): the payment's
 * place is booked only when its settle succeeded with a transaction, the one
 * that submitted the sponsored approval. A failed or skipped settle books
 * nothing, and any place it took is given back when the response ends.
 */
export function uptoGasBookNote(budget) {
  return (ctx) => {
    const r = ctx?.result;
    if (!r || r.success !== true || typeof r.transaction !== "string" || !r.transaction) return undefined;
    const req = reqOf(ctx);
    const id = req && Object.hasOwn(req, "__uptoGasPlace") ? req.__uptoGasPlace : null;
    return id ? budget.book(id).then(() => undefined) : undefined;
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
  const req = reqOf(ctx);
  const budget = req && Object.hasOwn(req, "__uptoGasBudget") ? req.__uptoGasBudget : null;
  if (!budget) return undefined;
  try {
    const p = uptoGasBookNote(budget)({ ...ctx, result });
    return p && typeof p.catch === "function" ? p.catch(() => undefined) : p;
  } catch { return undefined; /* never break a settlement */ }
}
