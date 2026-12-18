// A Solana payment's transaction, read before the facilitator is asked: does
// its structure pay what the 402 asked for?
//
// SVM_STRUCTURE_CHECK: unset or `off` reads nothing; `observe` reads and
// counts, and every payment goes on as before; `refuse` also answers 402
// before verify. Any other value is off.
//
// It names a payment only when the bytes alone prove it cannot settle here:
//   no_transfer        no instruction moves a token
//   not_paid_here      no transfer goes to this seller's token account
//   amount_below_price the transfers to it come to less than the price
//   transfer_unsigned  a transfer's authority is a required signer whose
//                      signature over the message does not verify
// Everything it cannot decide without a chain read passes, so the facilitator
// decides as today: bytes that do not parse, a program it does not know (a
// smart wallet makes its transfer inside its own program), a token instruction
// other than TransferChecked, a destination in a lookup table, an overpayment,
// a balance, a blockhash, another scheme.
//
// Counted on /__operator/perf.json (svmStructure): what was read, what was
// named and why, and `disagreed`, the payments this check named that the
// facilitator then verified (the public alert word reads it over the last
// SVM_DISAGREE_WINDOW_MS, 24 hours). That figure must read 0 over real traffic before
// `refuse` is set; in `refuse` mode a named payment never reaches the
// facilitator, so nothing can disagree there.
import { join } from "node:path";
import { dataRoot } from "./data-root.js";
import { createJsonDocument } from "./json-document.js";
import { svmStructureOf } from "./svm-payer.js";
import { NOT_CHARGED } from "./not-charged.js";

export const SVM_STRUCTURE_REASON = "invalid_svm_payment_structure";
/** "off", "observe" or "refuse". */
export function svmStructureMode(env = process.env) {
  const v = String(env.SVM_STRUCTURE_CHECK ?? "").trim().toLowerCase();
  return v === "observe" || v === "refuse" ? v : "off";
}

const TOKEN_PROGRAMS = new Set(["TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]);
const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
// Programs that move no token, whatever their data.
const INERT_PROGRAMS = new Set([
  "ComputeBudget111111111111111111111111111111",
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr",
  "Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo",
  "L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95", // Lighthouse (wallet guards)
]);
const IX_TRANSFER_CHECKED = 12;

const ataCache = new Map();
async function tokenAccountOf(owner, mint, tokenProgram) {
  const key = `${owner}|${mint}|${tokenProgram}`;
  let hit = ataCache.get(key);
  if (!hit) {
    const kit = await import("@solana/kit");
    const enc = kit.getAddressEncoder();
    [hit] = await kit.getProgramDerivedAddress({ programAddress: kit.address(ATA_PROGRAM), seeds: [owner, tokenProgram, mint].map((a) => enc.encode(kit.address(a))) });
    if (ataCache.size > 200) ataCache.clear();
    ataCache.set(key, hit);
  }
  return hit;
}

/**
 * Why this payment cannot settle for these requirements, or null (it can, or
 * the bytes alone do not say). Never throws.
 */
export async function svmStructureProblem(paymentPayload, requirements) {
  try {
    if (requirements?.scheme !== "exact" || !String(requirements.network || "").startsWith("solana:")) return null;
    const { payTo, asset } = requirements;
    const price = BigInt(requirements.amount);
    if (typeof payTo !== "string" || typeof asset !== "string" || price <= 0n) return null;
    const s = svmStructureOf(paymentPayload?.payload?.transaction);
    if (!s) return null;
    const transfers = [];
    for (const ix of s.instructions) {
      if (ix.program === null) return null;
      if (INERT_PROGRAMS.has(ix.program)) continue;
      // Creating a token account (no data, 0 or 1) and advancing a nonce move no token.
      if (ix.program === ATA_PROGRAM && (ix.data.length === 0 || (ix.data.length === 1 && ix.data[0] <= 1))) continue;
      if (ix.program === SYSTEM_PROGRAM && ix.data.length === 4 && ix.data.readUInt32LE(0) === 4) continue;
      if (!TOKEN_PROGRAMS.has(ix.program) || ix.data[0] !== IX_TRANSFER_CHECKED || ix.data.length < 9 || ix.accounts.length < 4) return null;
      if (ix.accounts[2] === null || ix.accounts[1] === null) return null; // in a lookup table
      transfers.push(ix);
    }
    if (!transfers.length) return "no_transfer";
    let paid = 0n, here = 0;
    for (const t of transfers) {
      const [, mint, destination] = t.accounts;
      if (mint !== asset || (destination !== payTo && destination !== await tokenAccountOf(payTo, asset, t.program))) continue;
      here++;
      paid += t.data.readBigUInt64LE(1);
    }
    if (!here) return "not_paid_here";
    if (paid < price) return "amount_below_price";
    // The fee payer (account 0) signs at the facilitator, so its slot is empty here.
    return transfers.some((t) => s.signedBy(t.accounts[3]) === false) ? "transfer_unsigned" : null;
  } catch { return null; }
}

const HINTS = Object.freeze({
  no_transfer: { reason: "wrong-recipient", text: "The transaction holds no token transfer, so it pays nothing." },
  not_paid_here: { reason: "wrong-recipient", text: "The transaction's transfer does not go to the token account of the payTo address, for the asset, that the accepts entry names." },
  amount_below_price: { reason: "amount-below-price", text: "The transaction transfers less than the amount the accepts entry names." },
  transfer_unsigned: { reason: null, text: "The wallet that owns the tokens has not signed this transaction, or signed a different one." },
});
/** The buyer's words for one problem. */
export function svmStructureHint(problem) {
  const h = HINTS[problem];
  return { reason: h.reason, retry: "rebuild-payment", hint: `${h.text} ${NOT_CHARGED} Build the payment again from this response's accepts entry and sign it.` };
}

const counts = { read: 0, named: {}, disagreed: 0, refused: 0 };
/**
 * How long one disagreement keeps the alert word at `disagreed`: 24 hours.
 * A quiet window returns it to ok without a restart, and a deploy that fixes
 * nothing does not clear it any sooner than the window would.
 */
export const SVM_DISAGREE_WINDOW_MS = 24 * 60 * 60 * 1000;
const DISAGREE_KEEP = 1000;
const disagreedAt = []; // times of recent disagreements, oldest first
const recentDisagreements = (now) => {
  while (disagreedAt.length && disagreedAt[0] <= now - SVM_DISAGREE_WINDOW_MS) disagreedAt.shift();
  return disagreedAt.length;
};

// The counts across restarts, per UTC day, in one state document (the state
// database when one is configured, a file under the data root otherwise): the
// move from observe to refuse is decided on every payment read, not on the ones
// since the last deploy. Counted in memory, folded in on a timer and at the
// drain (flushSvmStructureCounts), so no payment waits on the store; a failed
// write keeps its counts for the next one. Never a wallet or a transaction.
export const SVM_STRUCTURE_DOC = "svm-structure-counts";
export const SVM_STRUCTURE_KEEP_DAYS = 90;
const FLUSH_MS = 60_000;
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const utcDay = (t) => new Date(t).toISOString().slice(0, 10);
const int = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
const PROBLEMS = Object.keys(HINTS);
let doc = null;
const docOf = () => (doc ||= createJsonDocument({ name: SVM_STRUCTURE_DOC, file: join(dataRoot(), "svm-structure-counts.json"), log: () => {} }));
const emptyBody = () => ({ days: {}, lastDisagreedAt: 0 });
let pending = emptyBody(); // counted here, not yet in the store
let stored = null;         // the store's body as last read or written; null = not read yet
let timer = null, flushing = null;

/** `b` with `add`'s counts added, days past the keep dropped. */
function foldCounts(b, add, now) {
  const out = emptyBody();
  const from = utcDay(now - (SVM_STRUCTURE_KEEP_DAYS - 1) * 86_400_000);
  for (const src of [b, add]) {
    out.lastDisagreedAt = Math.max(out.lastDisagreedAt, int(src?.lastDisagreedAt));
    for (const [d, row] of Object.entries(src?.days || {})) {
      if (!DAY_RE.test(d) || d < from || !row || typeof row !== "object") continue;
      const into = (out.days[d] ||= { read: 0, disagreed: 0, refused: 0, named: {} });
      for (const k of ["read", "disagreed", "refused"]) into[k] += int(row[k]);
      for (const p of PROBLEMS) if (int(row.named?.[p])) into.named[p] = int(into.named[p]) + int(row.named[p]);
    }
  }
  return out;
}
function note(field, now, problem = null) {
  const row = (pending.days[utcDay(now)] ||= { read: 0, disagreed: 0, refused: 0, named: {} });
  if (field === "named") row.named[problem] = int(row.named[problem]) + 1; else row[field]++;
  if (field === "disagreed") pending.lastDisagreedAt = Math.max(pending.lastDisagreedAt, now);
  if (!timer) { timer = setInterval(() => { void flushSvmStructureCounts(); }, FLUSH_MS); timer.unref?.(); }
}
/** Fold the counts not yet kept into the store. Never throws; a failed write keeps them. */
export async function flushSvmStructureCounts({ now = Date.now() } = {}) {
  while (flushing) await flushing;
  const batch = pending;
  if (!Object.keys(batch.days).length) return { ok: true, flushed: false };
  pending = emptyBody();
  flushing = (async () => {
    let r = null;
    try { r = await docOf().update((b) => foldCounts(b, batch, now), { fallback: null }); } catch { r = null; }
    if (r?.ok) { stored = r.body; return { ok: true, flushed: true }; }
    pending = foldCounts(batch, pending, now);
    return { ok: false };
  })();
  try { return await flushing; } finally { flushing = null; }
}
/** Read the kept counts, so the first answer after a restart carries them. */
export async function loadSvmStructureCounts() {
  try {
    const r = await docOf().read({ quiet: true });
    if (r?.ok && stored === null) stored = r.exists ? r.body : emptyBody();
  } catch { /* the next flush reads them */ }
}
/** Every payment counted and kept, this process's unwritten ones included. `stored` false: the store was not read yet. */
function keptCounts(now) {
  const all = foldCounts(stored, pending, now);
  const days = Object.keys(all.days).sort();
  const out = { stored: stored !== null, since: days[0] || null, read: 0, named: {}, disagreed: 0, refused: 0, days: all.days };
  for (const d of days) {
    const row = all.days[d];
    for (const k of ["read", "disagreed", "refused"]) out[k] += row[k];
    for (const [p, n] of Object.entries(row.named)) out.named[p] = (out.named[p] || 0) + n;
  }
  return out;
}
const lastDisagreedAt = () => Math.max(int(stored?.lastDisagreedAt), pending.lastDisagreedAt);
/** True while a disagreement, this process's or one kept from before a restart, is inside the window. */
const disagreedLately = (now) => recentDisagreements(now) > 0 || (lastDisagreedAt() > 0 && now - lastDisagreedAt() < SVM_DISAGREE_WINDOW_MS && lastDisagreedAt() <= now);

/** The mode and its counts for the operator view (never a wallet or a transaction): this process's, and `kept` across restarts. */
export function svmStructureStatus({ now = Date.now() } = {}) {
  return { mode: svmStructureMode(), ...counts, named: { ...counts.named }, disagreedInWindow: recentDisagreements(now), windowHours: SVM_DISAGREE_WINDOW_MS / 3_600_000, kept: keptCounts(now) };
}
/** Test seam: what a restart forgets, after the kept counts landed. */
export function __restartSvmStructureForTest() {
  if (timer) { clearInterval(timer); timer = null; }
  Object.assign(counts, { read: 0, named: {}, disagreed: 0, refused: 0 }); disagreedAt.length = 0;
  pending = emptyBody(); stored = null; doc = null;
}

/**
 * The `svmStructure` word on /api/gateway-status: status is the mode (off,
 * observe, refuse); alert reads `disagreed` while there was,
 * within the last SVM_DISAGREE_WINDOW_MS, a payment the check named that the
 * facilitator then verified (the check is wrong about a shape that settles:
 * never set `refuse` on that reading), else ok, across restarts. The operator
 * also gets the counts: the process's totals, the disagreements inside the
 * window, and `kept`, every payment read since the first day kept.
 */
export function svmStructureWord({ full = false, now = Date.now() } = {}) {
  const word = { status: svmStructureMode(), alert: disagreedLately(now) ? "disagreed" : "ok" };
  return full ? { ...word, ...svmStructureStatus({ now }) } : word;
}

/** The before-verify read on an x402 resource server; registers nothing while off. */
export function registerSvmStructureCheck(server, { mode = svmStructureMode(), remember = () => {}, log = console, now = () => Date.now() } = {}) {
  if (mode !== "observe" && mode !== "refuse") return server;
  const named = new WeakMap();
  void loadSvmStructureCounts();
  server.onBeforeVerify(async (ctx) => {
    const problem = await svmStructureProblem(ctx?.paymentPayload, ctx?.requirements);
    if (String(ctx?.requirements?.network || "").startsWith("solana:")) { counts.read++; note("read", now()); }
    if (!problem) return undefined;
    counts.named[problem] = (counts.named[problem] || 0) + 1;
    note("named", now(), problem);
    if (mode === "observe") { named.set(ctx.paymentPayload, problem); return undefined; }
    counts.refused++;
    note("refused", now());
    const h = svmStructureHint(problem);
    try { remember(ctx.paymentPayload, { ...h, network: ctx.requirements.network }); } catch { /* the refusal still answers */ }
    return { abort: true, reason: SVM_STRUCTURE_REASON, message: h.hint };
  });
  if (mode === "observe") server.onAfterVerify(async (ctx) => {
    const problem = ctx?.result?.isValid === true && ctx.paymentPayload && typeof ctx.paymentPayload === "object" ? named.get(ctx.paymentPayload) : null;
    if (!problem) return;
    counts.disagreed++;
    note("disagreed", now());
    disagreedAt.push(now());
    if (disagreedAt.length > DISAGREE_KEEP) disagreedAt.shift();
    log.warn(`[svm-structure] a payment read as ${problem} verified; the check is wrong about it, keep SVM_STRUCTURE_CHECK at observe`);
  });
  return server;
}
