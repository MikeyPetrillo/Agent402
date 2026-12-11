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
//   - A payment that asks for sponsorship is refused before verification
//     (nothing runs, nothing is charged) unless the key it names is declared
//     on this server's 402s now (X402_UPTO_GAS_SPONSORING on, the settling
//     facilitator lists it, and the day has room). So a wallet that merely
//     appears, or a client that adds the extension to an offer that never
//     carried it, gets nothing sponsored.
//   - Admitted, it takes one place in the day before verification. The place
//     is booked into the rolling 24 h window when the facilitator is asked to
//     settle (the approval's gas may be spent from then on), and given back
//     when the request ends without that settle: a refused verification, a
//     handler error (no settle), a buyer gone.
//   - At most X402_UPTO_GAS_SPONSOR_DAILY_MAX approvals (default
//     UPTO_GAS_SPONSOR_DEFAULTS.dailyMax) are booked or held in a rolling 24 h,
//     all payers together; at the cap the 402s stop declaring the keys
//     (open() reads false) and a payment that asks anyway is refused. `0`
//     sponsors nothing. The window is shared across replicas and restarts
//     through the shared store, with this process's own copy beside it.
import { createHash } from "node:crypto";
import { shared, createMemoryLimits } from "./shared-limits.js";
import { GAS_SPONSORING_KEYS } from "./upto-gas-sponsoring.js";
import { NOT_CHARGED } from "./not-charged.js";

export const UPTO_GAS_SPONSOR_DEFAULTS = Object.freeze({ dailyMax: 50 });
export const UPTO_GAS_SPONSOR_WINDOW_MS = 24 * 3_600_000;
/** How long the place of a request whose buyer left stays held (longer than any run). */
export const UPTO_GAS_ABANDONED_HOLD_MS = 15 * 60_000;
const NAME = "upto-gas-sponsor";
const ALL = "all";

export const UPTO_GAS_NOT_OFFERED = "gas_sponsoring_not_offered";
export const UPTO_GAS_SPENT = "gas_sponsoring_spent";
export const UPTO_GAS_CHECK_FAILED = "gas_sponsoring_check_failed";

/** The day's cap on sponsored approvals: a whole number from
 *  X402_UPTO_GAS_SPONSOR_DAILY_MAX (0 sponsors nothing); anything else reads
 *  the default. */
export function uptoGasSponsorDailyMax(env = process.env) {
  const raw = String(env.X402_UPTO_GAS_SPONSOR_DAILY_MAX ?? "").trim();
  const n = Number(raw);
  return raw && Number.isInteger(n) && n >= 0 ? n : UPTO_GAS_SPONSOR_DEFAULTS.dailyMax;
}

/** The sponsoring key a payment payload asks for (its `extensions`), or null. */
export function sponsoredApprovalOf(paymentPayload) {
  const ext = paymentPayload && typeof paymentPayload === "object" ? paymentPayload.extensions : null;
  if (!ext || typeof ext !== "object") return null;
  for (const k of GAS_SPONSORING_KEYS) if (Object.hasOwn(ext, k) && ext[k] !== undefined && ext[k] !== null) return k;
  return null;
}

/** One payment's place: the digest of its signed payload and its extension. */
export function sponsoredApprovalId(paymentPayload) {
  let text = "";
  try { text = JSON.stringify([paymentPayload?.payload ?? null, paymentPayload?.extensions ?? null]); } catch { text = String(Math.random()); }
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * The day's budget. `max()` the cap, `now()` the clock, `store` the shared
 * window (local: this process's copy, used when the shared one cannot answer).
 */
export function createUptoGasBudget({ max = () => uptoGasSponsorDailyMax(), now = () => Date.now(), store = shared, local = createMemoryLimits(), onChange = () => {} } = {}) {
  const held = new Map(); // id -> at (admitted, not yet booked or given back)
  let booked = 0; // the window's count at the last read or booking
  let readAt = 0;
  const counts = { admitted: 0, refusedSpent: 0, booked: 0, released: 0 };
  const changed = () => { try { onChange(); } catch { /* a listener never breaks a payment */ } };

  // The larger of the shared window and this process's copy: a booking the
  // shared store missed while it could not answer still counts here.
  async function readBooked(t = now()) {
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, now: t };
    let r = null;
    try { r = await store.windowRead(NAME, ALL, args); } catch { r = null; }
    const mine = await local.windowRead(NAME, ALL, args);
    const of = (x) => (x?.ok ? Number(x.count) || 0 : null);
    const a = of(r), b = of(mine);
    const n = a === null && b === null ? null : Math.max(a ?? 0, b ?? 0);
    if (n !== null) { booked = n; readAt = t; }
    return n;
  }

  /** Whether the day has room for one more sponsored approval (sync; the last reading). */
  function open() {
    const cap = max();
    return cap > 0 && booked + held.size < cap;
  }

  /** Take one place for the payment `id` before its verification: { ok } or { ok: false, reason }. */
  async function admit(id) {
    const cap = max();
    if (!(cap > 0)) { counts.refusedSpent++; return { ok: false, reason: UPTO_GAS_SPENT }; }
    if (held.has(id)) return { ok: true };
    const n = await readBooked();
    if (n === null || n + held.size >= cap) { counts.refusedSpent++; changed(); return { ok: false, reason: UPTO_GAS_SPENT }; }
    held.set(id, now());
    counts.admitted++;
    if (!open()) changed();
    return { ok: true };
  }

  /** The facilitator is asked to settle the payment `id`: its place is booked into the window. */
  async function book(id) {
    if (!held.delete(id)) return false;
    const t = now();
    const args = { windowMs: UPTO_GAS_SPONSOR_WINDOW_MS, member: id, weight: 1, now: t };
    await local.windowAdd(NAME, ALL, args);
    try { await store.windowAdd(NAME, ALL, args); } catch { /* this process's copy keeps it */ }
    booked++;
    counts.booked++;
    return true;
  }

  /** The request ended without a settle: the place is given back. */
  function release(id) {
    if (!held.delete(id)) return false;
    counts.released++;
    changed();
    return true;
  }

  /** The buyer's connection closed before its response finished: the run may
   *  still settle, so the place is held until it is booked or `holdMs` passes. */
  function releaseLater(id, holdMs = UPTO_GAS_ABANDONED_HOLD_MS) {
    if (!held.has(id)) return false;
    const t = setTimeout(() => release(id), holdMs);
    if (typeof t.unref === "function") t.unref();
    return true;
  }

  return { admit, book, release, releaseLater, open, readBooked, state: () => ({ max: max(), booked, held: held.size, readAt, ...counts }) };
}

const reqOf = (ctx) => ctx?.transportContext?.request?.adapter?.req || null;

/** The refusal a hook guard gives when the verify check below throws. */
export const UPTO_GAS_CHECK_REFUSAL = Object.freeze({ reason: UPTO_GAS_CHECK_FAILED, message: `The sponsored-approval check could not run for this payment. ${NOT_CHARGED} Retry shortly, or approve Permit2 from the paying wallet.` });

/**
 * The beforeVerify check (payments.js wraps it in refusingHook). `declared()`
 * is the keys the 402s declare now (empty while the switch is off, the
 * facilitator does not list a key, or the day is spent); `budget` a
 * createUptoGasBudget; `responseOnce` the response-end helper
 * (src/response-events.js).
 */
export function uptoGasVerifyCheck({ budget, declared, responseOnce }) {
  return async (ctx) => {
    const key = sponsoredApprovalOf(ctx?.paymentPayload);
    if (!key) return undefined;
    if (!declared().includes(key)) {
      return { abort: true, reason: UPTO_GAS_NOT_OFFERED, message: `This payment asks for its Permit2 approval's gas to be sponsored, which this server does not offer now. ${NOT_CHARGED} Approve Permit2 from the paying wallet, or pay with the exact scheme.` };
    }
    const id = sponsoredApprovalId(ctx.paymentPayload);
    const a = await budget.admit(id);
    if (!a.ok) {
      return { abort: true, reason: a.reason, message: `Sponsored Permit2 approvals for today are used up. ${NOT_CHARGED} Approve Permit2 from the paying wallet, or pay with the exact scheme.` };
    }
    const req = reqOf(ctx);
    const res = req?.res;
    // No request to follow: nothing can book the place, so it is not kept.
    if (!req || !res || typeof responseOnce !== "function") { budget.release(id); return undefined; }
    try { Object.defineProperty(req, "__uptoGasPlace", { value: id, configurable: true, writable: true }); } catch { budget.release(id); return undefined; }
    // Given back when the request ends without the settle having been asked;
    // a request whose buyer left first keeps it a while (its run may still settle).
    responseOnce(res, "close", () => (res.writableFinished === false ? budget.releaseLater(id) : budget.release(id)));
    return undefined;
  };
}

/**
 * The beforeSettle note (payments.js wraps it in passingHook and registers it
 * after the settle-sent mark, the last hook that can abort a settle): the
 * payment's place is booked, since the facilitator is asked to settle it.
 */
export function uptoGasBookNote(budget) {
  return (ctx) => {
    const req = reqOf(ctx);
    const id = req && Object.hasOwn(req, "__uptoGasPlace") ? req.__uptoGasPlace : null;
    return id ? budget.book(id).then(() => undefined) : undefined;
  };
}
