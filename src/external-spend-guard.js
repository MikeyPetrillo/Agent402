import { existsSync } from "node:fs";
import { privateReadFile, privateWriteAtomic, privateLockSync } from "./private-file.js";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";
import { createJsonDocument, documentNameOf } from "./json-document.js";
import { stateDbEnabled, stateDbSchema, withStateTx, trackStoreReady } from "./state-db.js";
import { shared, sharedLimitsEnabled, sharedWrite, noteSharedLimitsDegraded, keyOf as sharedKeyOf, OP_MS } from "./shared-limits.js";
import { getSharedRedisClient } from "./shared-limit.js";
import { withLoopTimeout } from "./loop-deadline.js";
import { enabledEvmBuyerChains } from "./evm-buyer-chains.js";
// Bound what a single buyer can make us spend upstream before they have paid us.
//
// THE HOLE. @x402/express runs the handler FIRST and settles AFTER, and a <400
// response whose settlement then fails has its body discarded and returns 402.
// On the external routing path the handler PAYS A THIRD-PARTY SELLER from our
// spending wallet. So the sequence is: buyer's payment verifies, we pay the
// seller real USDC, our settlement fails, buyer is charged nothing. We are out
// the upstream spend with no revenue and no recourse.
//
// Verify-then-fail-to-settle is not hypothetical: it happens naturally when a
// payer's balance drops between the two (documented on Solana, where our own
// best buyer drained to $0 and its last four purchases "timed out"). Self-dealt
// it is an attack - the same wallet lists the seller and buys from it, so every
// drained dollar lands back in the attacker's pocket, bounded per call only by
// the tier cap. It scales with exactly the cap we want to raise.
//
// The existing guards bound WHAT we pay (canonical-USDC asset pin, tier cap
// re-checked against the live 402, a 50-settlement/3-payer reliability floor).
// None of them bound WHETHER WE GET PAID, because that is decided after the
// handler has already spent.
//
// So: a payer may carry only so much UNSETTLED upstream spend at once. Spend is
// recorded before the buy and resolved on the FINAL response - `res.on("finish")`
// with statusCode 200, i.e. after @x402/express has settled - which is the same
// rule the idempotency cache uses and for the same reason: a 200 is not revenue
// until settlement says so.
//
// Deliberately NOT a reputation system. It is a debt ceiling: pay for what you
// asked for and your exposure clears within seconds. It only ever bites a payer
// whose settlements are failing, which is the population it exists for.

/** Max unsettled upstream spend one payer may carry, in USD.
 *
 *  Sized at TWO top-tier calls (route-execute-pro covers an underlying $3.00),
 *  so a buyer can have a second call in flight while the first is still
 *  settling - agents pipeline, and refusing that would break honest traffic -
 *  while a wallet whose payments never settle is stopped after two rather than
 *  draining indefinitely.
 *
 *  MUST be re-sized whenever a higher execution tier is added, or the new tier
 *  is dead on arrival: a single call larger than this ceiling is refused for
 *  every payer, including the honest ones. That coupling is the reason the
 *  tier table points back at this constant. */
const DEFAULT_MAX_UNSETTLED_USD = Number(process.env.EXTERNAL_MAX_UNSETTLED_USD || 6.0);

/** How long an unresolved spend counts against a payer. A settlement that never
 *  reports (process restart, a response that never finished) must not bar a
 *  payer forever, but it must not clear so fast that a fast loop outruns it. */
const STALE_MS = Number(process.env.EXTERNAL_SPEND_STALE_MS || 10 * 60_000);

/** Payers exempt from the ceiling: our own canary and any operator-listed
 *  wallet. Comma-separated, lowercased for EVM. */
function exemptSet() {
  return new Set(
    String(process.env.EXTERNAL_SPEND_EXEMPT || "")
      .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
}

// payer -> [{ usd, at, settled }]
const ledger = new Map();
let seq = 0;

// ---- the GLOBAL unsettled ceiling ------------------------------------------------
// The per-payer ceiling is only as strong as the payer key: a buyer who can
// present a fresh key per call (a fresh wallet, a fresh IP) gets a fresh
// ceiling each time. This bound does not care who the buyer is: every
// non-exempt spend is also booked in one window across all payers, with the
// same unsettled-and-recent rule as the per-payer rows, and a spend that would
// take the total past the ceiling is refused with its own code
// (`global_unsettled_ceiling`) so the caller can word it as a pause for every
// buyer. Only unsettled spend counts: a settled payment removes its row at
// once, a spend lowered to what was actually paid lowers it, and a row nobody
// resolves ages out with the same window as the per-payer rows, so the total
// cannot creep upward over time and memory is bounded by one window's calls.
//
// The default is the sum of the chain wallets' daily ceilings (a disabled
// chain counted at the default chain ceiling): no lower than everything the
// spending wallets may pay out in their window, so ordinary routing never
// meets it and it bites only when paid-out, not-settled-back spend piles up
// across many payers. `EXTERNAL_MAX_UNSETTLED_GLOBAL_USD` overrides it; `0` or
// `off` disables it; a malformed value reads as unset, never as off.
// The state is one word on /api/gateway-status (globalUnsettledStatus).
const GLOBAL_NEAR_FRACTION = 0.75;
const GLOBAL_REFUSING_HOLD_MS = 60_000;
let lastGlobalRefusalAt = 0;
// [{ id, usd, at, settled }]
let globalRows = [];
const GLOBAL_KEY = "all";

// ---- the shared half of the PER-PAYER ledger ------------------------------------
// The chain ledger below is shared through the state database. The per-payer
// unsettled ledger was this process's alone, so each replica let a payer carry
// the whole ceiling once more. With a Redis configured (src/shared-limits.js)
// every unsettled spend is also an entry in a shared window per payer (weight =
// micro-dollars, inside STALE_MS), lowered when the real price is known and
// removed when the payment settles, and a decision reads that window first:
// the exposure is the larger of this process's figure and the shared one.
// maySpend and reserveSpend return promises in that mode too (route-execute and
// the kits await them already); without Redis and without the database they
// stay synchronous. A store that does not answer leaves the decision to this
// process's own rows.
const SHARED = sharedLimitsEnabled();
const SHARED_PROC = `${process.pid}-${randomBytes(3).toString("hex")}`;
const CONTROL = "external-spend-guard";
const microOf = (usd) => Math.round((Number(usd) || 0) * 1e6);
async function sharedPayerExposureUsd(k, now) {
  if (!k) return null;
  const r = await shared.windowRead("esg-payer", k, { windowMs: STALE_MS, now });
  if (!r.ok) { noteSharedLimitsDegraded(CONTROL, r); return null; }
  return r.sum / 1e6;
}

// The reservation itself is ONE script on the shared store: prune the window,
// sum it, and add this spend only when the larger of that sum and this
// process's own figure plus the spend stays within the ceiling. Two replicas
// reserving for one payer at once queue on Redis, so the shared window never
// holds more than the ceiling (a read followed by a separate add let each
// replica pass on the same reading). A store that does not answer leaves the
// decision to the read-then-book path below (this process's rows bound it).
// Entries are encoded as shared-limits.js encodes them (`<micro>|<member>`),
// so its window reads and removals see the same rows.
// KEYS[1] = window; ARGV: cutoff, windowMs, encodedMember, score, capMicro, floorMicro, weightMicro
const WINDOW_RESERVE = `
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1])
local items = redis.call('ZRANGE', KEYS[1], 0, -1)
local sum = 0
for i = 1, #items do sum = sum + (tonumber(string.match(items[i], '^(%-?%d+)|')) or 1) end
local base = math.max(sum, tonumber(ARGV[6]))
if base + tonumber(ARGV[7]) > tonumber(ARGV[5]) then return { 0, sum } end
redis.call('ZADD', KEYS[1], ARGV[4], ARGV[3])
redis.call('PEXPIRE', KEYS[1], ARGV[2])
return { 1, sum }`;
const payerRefusal = (exposure, maxUnsettledUsd) => ({
  ok: false,
  code: "payer_unsettled_ceiling",
  exposure,
  reason:
    `this wallet already has $${exposure.toFixed(3)} of upstream spend from earlier calls that no payment has covered (it has not settled, or the answer was withheld)` +
    ` (ceiling $${maxUnsettledUsd}). It clears as payments settle, or within ${Math.round(STALE_MS / 60_000)} minutes.`,
});
// The refusal fields (rule code, hint, next step) live with the reason
// vocabulary in src/refusal-reason.js, a module with no stores.
export { SPEND_RULES, spendRefusalFields } from "./refusal-reason.js";
/**
 * The payer half of a reservation on the shared store, before the chain
 * check. Null when there is nothing to reserve there (no shared store, no
 * attributable payer, an exempt payer); `{ refusal }` when the ceiling has no
 * room; `{ id, reserved: true }` when the entry is in the window;
 * `{ id, reserved: false }` when the store did not answer.
 */
async function reservePayerShared(payer, usd, { maxUnsettledUsd = DEFAULT_MAX_UNSETTLED_USD, now = Date.now() } = {}) {
  if (!SHARED) return null;
  const k = keyOf(payer);
  if (!k || exemptSet().has(k.toLowerCase())) return null;
  const id = ++seq;
  const w = microOf(usd);
  const local = payerExposureUsd(k, now);
  let c = null;
  try { c = await getSharedRedisClient(); } catch { c = null; }
  if (!c) { noteSharedLimitsDegraded(CONTROL, { ok: false, error: "redis unavailable" }); return { id, reserved: false }; }
  try {
    // Loop time (src/loop-deadline.js): an answer that landed while the loop
    // was held is read, not booked as a store that did not answer.
    const r = await withLoopTimeout(c.eval(WINDOW_RESERVE, {
      keys: [sharedKeyOf("esg-payer", k)],
      arguments: [now - STALE_MS, Math.max(1, Math.round(STALE_MS)), `${w}|${SHARED_PROC}:${id}`, now, microOf(maxUnsettledUsd), microOf(local), w].map(String),
    }), OP_MS(), () => new Error("shared-limits: command timed out"));
    if (Number(r?.[0]) === 1) return { id, reserved: true, payer: k, usd: Number(usd) || 0 };
    return { refusal: payerRefusal(Math.max(local, (Number(r?.[1]) || 0) / 1e6), maxUnsettledUsd) };
  } catch (e) {
    noteSharedLimitsDegraded(CONTROL, { ok: false, error: String(e?.message || e).slice(0, 120) });
    return { id, reserved: false };
  }
}
/** Give back a shared reservation whose spend was then refused (the chain ceiling). */
function releasePayerShared(pre) {
  if (!pre?.reserved) return;
  void sharedWrite(CONTROL, shared.windowRemove("esg-payer", pre.payer, { member: `${SHARED_PROC}:${pre.id}`, weight: microOf(pre.usd) }));
}

// ---------------------------------------------------------------------------
// PER-CHAIN-WALLET DAILY CEILING.
//
// The per-payer ceiling above is keyed on the buyer (address, else Tempo payer,
// else IP), so rotating wallets or IPs sidesteps it, and the only hard bound on
// what the spending wallets (Base, Solana, Algorand, Tempo) can lose in a day
// was their balance. This is the bound that does not care who the buyer is:
// every upstream spend is ALSO booked against the CHAIN it was paid from, over
// a rolling 24 h, and a spend that would take the chain past its ceiling is refused
// with its own reason (`wallet_daily_ceiling`) so the caller can tell the buyer
// this is a global pause, not their own limit. In memory only: a restart
// resets the day, the same as the per-payer guard, and the wallet balance
// alarms remain the outer backstop.
//
// `SOR_WALLET_DAILY_MAX_USD` is the default for every chain;
// `SOR_WALLET_DAILY_MAX_USD_<CHAIN>` (BASE, SOLANA, ALGORAND, TEMPO, and each
// EVM buyer chain by name: ARC, CELO, MONAD, POLYGON, ARBITRUM, ROBINHOOD) overrides
// one; `0` or `off` disables the ceiling for that scope. A MALFORMED value is
// treated as unset - a per-chain typo falls through to the global setting, a
// global typo to the default - never as disabled (a typo must not select the
// unbounded behaviour - the fee-bid lesson).
//
// PAID BACK. The ceiling is for money the service can lose, so a spend leaves
// it once the buyer's own payment for that call has settled on a chain, the
// part of it the service keeps is at least as much and the answer was written
// in full (spendPaidBack, called through src/spend-paid-back.js, which holds
// the rule for a call's outcome and the amount that covers).
// A charge booked as owed back to its buyer is not a payment kept: its spends
// stay counted, and one cleared earlier counts again (spendOwedBack). So do a
// credits debit, a card charged for the one call and a call of our own.
// A second ceiling bounds everything paid out in the day, paid back or not:
// SOR_WALLET_DAILY_GROSS_USD (and _<CHAIN>), default PAID_OUT_MULTIPLIER times
// the chain's own ceiling; `0` or `off` disables it.
// Off unless SOR_WALLET_DAILY_PAID_BACK=on (read at call time): unset, no spend
// leaves a ceiling, a row folded earlier counts again, and the second ceiling
// is not read, so every spend is decided exactly as before.
const DEFAULT_WALLET_DAILY_MAX_USD = 25;
const PAID_OUT_MULTIPLIER = 10;
const WALLET_DAY_MS = 24 * 60 * 60_000;
export const WALLET_CHAINS = ["base", "solana", "algorand", "tempo"];

// chain -> [{ id, usd, at, o }], ages out at 24 h. Spends paid back are folded
// into one row an hour per process ({ id: "back-<hour>", back: true, n }).
const chainLedger = new Map();

// --- persistence for the CHAIN ledger (2026-09-20) ---------------------------
//
// The per-payer ledger above stays in memory ON PURPOSE: it bounds UNSETTLED
// spend over a ten-minute window, so a restart losing it is correct behaviour.
//
// The chain ledger makes a TWENTY-FOUR HOUR claim, and a claim that resets on
// every restart is not a daily ceiling - it is a ceiling per restart. This
// service deploys several times a day and every deploy zeroed the day's spend,
// so the intended $25/chain bound could be exceeded by ordinary operations with
// no bug triggered and nothing on disk to show it afterwards.
//
// Write-behind on a short debounce so the signing path never waits on disk, and
// tmp+rename so a crash mid-write cannot leave a torn file. A load failure
// starts the day at zero spent and says so LOUDLY: refusing to boot would turn
// a corrupt file into an outage, but the permissive direction must never be
// silent.
const CHAIN_LEDGER_FILE = (process.env.WALLET_DAILY_LEDGER_FILE || "/data/wallet-daily-spend.json").trim();
let persistTimer = null;

// --- the state database (2026-10-09) ------------------------------------------
//
// With STATE_DATABASE_URL set (src/state-db.js) the chain ledger is one JSON
// document named after the file ("wallet-daily-spend.json"), imported from the
// file once and written through to it. Two containers overlap during a deploy
// and both can spend, so the document is the sum of BOTH: every row carries
// the tag of the process that booked it (`o`), a write merges this process's
// rows into the stored body under a row lock (never replaces another
// container's rows), and a ceiling check reads the stored body first so the
// other container's spend counts. maySpend and noteSpend therefore return
// promises in that mode (the same objects, synchronously, without it).
const PG = stateDbEnabled();
const PROC = `${process.pid}-${randomBytes(3).toString("hex")}`;
const DOC_NAME = documentNameOf(CHAIN_LEDGER_FILE);
const chainDoc = PG ? createJsonDocument({ file: CHAIN_LEDGER_FILE, log: console.warn, writeThroughFiles: false }) : null;
let pgReady = Promise.resolve();
// Database mode: whether this process has read the chain ledger (the row, or
// the written-through file when the row could not be read). Until it has, a
// chain spend is refused: a container that booted during an outage must not
// start the day at zero spent while the other container's spend is stored.
let chainLedgerLoaded = !PG;
let pgWriting = null;
let pgWriteAgain = false;
let pgLastReadWarn = 0;

const freshRows = (rows, now) => (Array.isArray(rows) ? rows : []).filter(
  (r) => r && Number.isFinite(Number(r.usd)) && now - Number(r.at || 0) < WALLET_DAY_MS,
);

function loadChainLedger() {
  try {
    const raw = JSON.parse(privateReadFile(CHAIN_LEDGER_FILE));
    const now = Date.now();
    let restored = 0;
    for (const [chain, rows] of Object.entries(raw?.chains || {})) {
      // Re-filter against the window rather than trusting the file's own view
      // of time: a file written before a clock change must not extend the day.
      const fresh = freshRows(rows, now);
      if (fresh.length) { chainLedger.set(chain, fresh); restored += fresh.length; }
    }
    if (restored) console.log(`[spend-guard] restored ${restored} in-window spend record(s) from ${CHAIN_LEDGER_FILE}`);
  } catch (e) {
    if (e?.code !== "ENOENT") {
      console.warn(`[spend-guard] could not read ${CHAIN_LEDGER_FILE} (${e?.code || e?.message}); `
        + "THE DAY STARTS AT ZERO SPENT - the 24h ceiling is not enforced against earlier spend in this window");
    }
  }
}

/** Merge a stored body into memory: rows other processes booked replace the
 *  foreign rows held here (so spend aged out or lowered elsewhere follows),
 *  this process's own rows are kept as they are here (a pending lowering
 *  must not be undone by a stale read). */
function adoptStoredBody(body, now = Date.now()) {
  const stored = body && typeof body === "object" ? body.chains || {} : {};
  const chains = new Set([...Object.keys(stored), ...chainLedger.keys()]);
  for (const chain of chains) {
    const own = (chainLedger.get(chain) || []).filter((r) => r.o === PROC && now - r.at < WALLET_DAY_MS);
    const foreign = freshRows(stored[chain], now).filter((r) => r.o !== PROC);
    const rows = [...foreign, ...own];
    if (rows.length) chainLedger.set(chain, rows); else chainLedger.delete(chain);
  }
}

async function loadChainLedgerPg() {
  const r = await chainDoc.read({ retry: true });
  if (!r.ok) {
    // The written-through file is the next best record of the day; without
    // one, chain spends are refused until a read of the row succeeds.
    try {
      const raw = JSON.parse(privateReadFile(CHAIN_LEDGER_FILE));
      adoptStoredBody(raw);
      chainLedgerLoaded = true;
      console.warn(`[spend-guard] could not read the ${DOC_NAME} document (${chainDoc.lastError}); the day's spend is read from ${CHAIN_LEDGER_FILE} until the database answers`);
    } catch {
      console.warn(`[spend-guard] could not read the ${DOC_NAME} document (${chainDoc.lastError}) and no ledger file is readable; `
        + "external spends that book against a chain wallet are refused until the ledger is read");
    }
    return;
  }
  chainLedgerLoaded = true;
  if (!r.exists) return;
  const body = r.body;
  adoptStoredBody(body);
  let restored = 0;
  for (const rows of chainLedger.values()) restored += rows.length;
  if (restored) console.log(`[spend-guard] restored ${restored} in-window spend record(s) from the state database`);
}

/** Read the stored body before a decision (one SELECT). A failed read decides
 *  on this process's own view and says so, at most once a minute. */
async function refreshFromPg() {
  await pgReady;
  try {
    const r = await chainDoc.read();
    if (!r.ok) throw new Error(r.error || chainDoc.lastError || "unreadable");
    if (r.exists) adoptStoredBody(r.body);
    chainLedgerLoaded = true;
    return true;
  } catch (e) {
    const t = Date.now();
    if (t - pgLastReadWarn > 60_000) {
      pgLastReadWarn = t;
      console.warn(`[spend-guard] could not read the ${DOC_NAME} document (${String(e?.message || e).slice(0, 80)}); deciding on this container's own records`);
    }
    return false;
  }
}

function writeFileThrough(body) {
  try {
    if (!existsSync(dirname(CHAIN_LEDGER_FILE))) return;
    privateWriteAtomic(CHAIN_LEDGER_FILE, JSON.stringify(body), { tmp: `${CHAIN_LEDGER_FILE}.tmp` });
  } catch { /* best effort; the row is what a load reads */ }
}

/** The stored chains with this process's rows merged in (other processes' rows kept). */
function mergedChainBody(stored, now) {
  const chains = {};
  for (const chain of new Set([...Object.keys(stored || {}), ...chainLedger.keys()])) {
    const foreign = freshRows(stored?.[chain], now).filter((r) => r.o !== PROC);
    const own = (chainLedger.get(chain) || []).filter((r) => r.o === PROC && now - r.at < WALLET_DAY_MS);
    const rows = [...foreign, ...own];
    if (rows.length) chains[chain] = rows;
  }
  return { chains, at: now };
}

/** Merge this process's rows into the stored document under a row lock, so
 *  two containers' bookings add up instead of overwriting each other.
 *  Resolves true once stored; never throws. One write in flight, the newest
 *  state waiting (order kept). */
function writeChainLedgerPg() {
  if (pgWriting) { pgWriteAgain = true; return pgWriting; }
  pgWriting = (async () => {
    await pgReady;
    let okAll = true;
    do {
      pgWriteAgain = false;
      try {
        const T = (t) => `${stateDbSchema()}.${t}`;
        const merged = await withStateTx(async (client) => {
          // A row that does not exist yet cannot be locked: create it empty
          // first (a second writer's insert waits on this one), then lock it.
          await client.query(`INSERT INTO ${T("documents")} (name, body) VALUES ($1, '{"chains":{}}'::jsonb) ON CONFLICT (name) DO NOTHING`, [DOC_NAME]);
          const cur = await client.query(`SELECT body FROM ${T("documents")} WHERE name = $1 FOR UPDATE`, [DOC_NAME]);
          const now = Date.now();
          const stored = cur.rows[0]?.body && typeof cur.rows[0].body === "object" ? cur.rows[0].body.chains || {} : {};
          const chains = {};
          for (const chain of new Set([...Object.keys(stored), ...chainLedger.keys()])) {
            const foreign = freshRows(stored[chain], now).filter((r) => r.o !== PROC);
            const own = (chainLedger.get(chain) || []).filter((r) => r.o === PROC && now - r.at < WALLET_DAY_MS);
            const rows = [...foreign, ...own];
            if (rows.length) chains[chain] = rows;
          }
          const body = { chains, at: now };
          await client.query(
            `INSERT INTO ${T("documents")} (name, body) VALUES ($1, $2::jsonb)
             ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, version = ${T("documents")}.version + 1, updated_at = now()`,
            [DOC_NAME, JSON.stringify(body)],
          );
          return body;
        });
        adoptStoredBody(merged);
        writeFileThrough(merged);
      } catch (e) {
        okAll = false;
        // Bookkeeping must never break a spend decision that already happened.
        console.warn(`[spend-guard] persist to the state database failed (${String(e?.message || e).slice(0, 80)}) - the in-memory ceiling still holds`);
      }
    } while (pgWriteAgain);
    pgWriting = null;
    return okAll;
  })();
  return pgWriting;
}

// --- several processes on one ledger file (no state database) ---------------
//
// Without STATE_DATABASE_URL the file is the one record every process on this
// data directory shares, so it is kept the way the database row is: every row
// carries the tag of the process that booked it (`o`), a write reads the file
// and merges this process's rows into it (another process's rows are kept,
// never replaced), and a chain decision first folds the file in, so another
// process's spend counts against the same ceiling. A booking is written at
// once, before the buy; a lowering waits for the short debounce.
let fileWarnAt = 0;
function fileWarn(msg) {
  const t = Date.now();
  if (t - fileWarnAt < 60_000) return;
  fileWarnAt = t;
  console.warn(msg);
}
/** The stored file's chains: the body, null when absent, UNREADABLE when it
 *  is there and cannot be read (refused, a link, not JSON). */
const UNREADABLE = Symbol("unreadable");
function readChainFile() {
  try {
    const raw = JSON.parse(privateReadFile(CHAIN_LEDGER_FILE));
    if (raw && typeof raw === "object") return raw;
    throw new Error("not a ledger object");
  } catch (e) {
    if (e?.code === "ENOENT") return null;
    fileWarn(`[spend-guard] could not read ${CHAIN_LEDGER_FILE} (${e?.code || e?.message}); chain spends are refused until it can be read`);
    return UNREADABLE;
  }
}
/** File mode: fold the stored file (other processes' bookings) into memory.
 *  False when the file is there and cannot be read: the other processes'
 *  spend is unknown, so a chain spend is refused (fail closed, as the lock). */
function refreshFromFile(now = Date.now()) {
  if (PG) return true;
  const body = readChainFile();
  // Read under the lock: the booking's write in the same take merges into
  // this body rather than reading the file again (no other process can
  // write it while the lock is ours), so the lock is held for one read.
  if (fileLockDepth > 0) foldedUnderLock = { body };
  if (body === UNREADABLE) return false;
  if (body) adoptStoredBody(body, now);
  return true;
}
// The read-decide-write of a chain booking, and every merge into the file,
// run under one cross-process lock file beside the ledger
// (src/private-file.js privateLockSync): two processes can neither both pass
// a ceiling with room for one, nor write over each other's rows. A lock still
// held by a live process past FILE_LOCK_WAIT_MS refuses the spend (fail
// closed); a lock left by a dead process, or older than FILE_LOCK_STALE_MS,
// is taken over. No ledger directory at all: nothing is shared, so the
// in-memory ledger decides alone, as it always has.
const FILE_LOCK = `${CHAIN_LEDGER_FILE}.lock`;
// The wait blocks this process's event loop (privateLockSync waits
// synchronously in short slices), so it is kept short: a holder keeps the
// lock only around a few file calls. Database mode never takes this lock.
const FILE_LOCK_WAIT_MS = Math.max(50, Number(process.env.WALLET_DAILY_LEDGER_LOCK_WAIT_MS) || 250);
// FILE_LOCK_WAIT_MS bounds ONE holder; a waiter behind a line that is moving
// keeps its place up to four times that in all (privateLockSync maxWaitMs).
// A holder descheduled mid-hold on a busy machine, and the takes ahead of a
// waiter in line, added up past one bound on the whole wait although no
// holder was stuck: a spend refused because our own ledger lock was busy is
// a refusal of ours, so the wait follows the line rather than the clock.
const FILE_LOCK_MAX_WAIT_MS = 4 * FILE_LOCK_WAIT_MS;
const FILE_LOCK_STALE_MS = 10_000;
let fileLockDepth = 0;
let fileLockHeld = null; // the current take's held() while fn runs under the lock
let foldedUnderLock = null; // { body } the current take read, while fn runs under the lock
/** False when the lock this process took has been taken over since (a
 *  stale-takeover race): the decision or write in hand is abandoned. */
function fileLockStillOurs() {
  if (fileLockHolderHook) { const h = fileLockHolderHook; fileLockHolderHook = null; h(FILE_LOCK); }
  return !fileLockHeld || fileLockHeld() === true;
}
let fileLockHolderHook = null;
/** Test hook: `fn(lockPath)` runs once, under the lock, right before the next check that it is still this process's. */
export function __onFileLockCheck(fn) { fileLockHolderHook = typeof fn === "function" ? fn : null; }
/** `fn()` under the ledger file's lock: { ok: true, value } or { ok: false, why }. */
function underFileLock(fn) {
  if (PG || fileLockDepth > 0) return { ok: true, value: fn() };
  let release = null;
  try { release = privateLockSync(FILE_LOCK, { waitMs: FILE_LOCK_WAIT_MS, maxWaitMs: FILE_LOCK_MAX_WAIT_MS, staleMs: FILE_LOCK_STALE_MS }); }
  catch (e) {
    if (e?.code === "ENOENT") return { ok: true, value: fn() };
    fileWarn(`[spend-guard] could not take ${FILE_LOCK} (${e?.code || e?.message}); chain spends are refused until it can be taken`);
    return { ok: false, why: e?.code || "error" };
  }
  if (!release) {
    fileWarn(`[spend-guard] ${FILE_LOCK} was held by one process past ${FILE_LOCK_WAIT_MS} ms, or not reached in ${FILE_LOCK_MAX_WAIT_MS} ms; this chain spend is refused`);
    return { ok: false, why: "busy" };
  }
  fileLockDepth++;
  fileLockHeld = typeof release.held === "function" ? release.held : null;
  try { return { ok: true, value: fn() }; } finally { fileLockDepth--; fileLockHeld = null; foldedUnderLock = null; release(); }
}
/** File mode: a chain spend whose ledger lock could not be taken. */
function lockedRefusal(ck) {
  return {
    ok: false, code: "spend_ledger_unreadable", chain: ck,
    reason: `the ${ck} spending wallet's daily ledger is held by another process on this server, so its ceiling cannot be checked;` +
      ` external routing on ${ck} is paused for every buyer until it can.`,
  };
}
/** File mode: the shared ledger file is there and cannot be read. */
function unreadableFileRefusal(ck) {
  return {
    ok: false, code: "spend_ledger_unreadable", chain: ck,
    reason: `the ${ck} spending wallet's daily ledger could not be read, so its ceiling cannot be checked;` +
      ` external routing on ${ck} is paused for every buyer until it can.`,
  };
}
/** File mode, under the lock: the decision `d` for chain `ck`, refused when the
 *  lock was lost before the booking (the booking is not made). */
function keepIfStillLocked(d, ck) {
  if (!d?.ok || fileLockStillOurs()) return d;
  fileWarn(`[spend-guard] ${FILE_LOCK} was taken over during a decision; this chain spend is refused`);
  return lockedRefusal(ck);
}
/** File mode: decide and book `fn` under the lock when the spend books against a chain. */
function chainDecision(opts, fn) {
  const ck = chainKeyOf(opts?.chain);
  if (PG || !ck) return fn();
  const r = underFileLock(fn);
  return r.ok ? r.value : lockedRefusal(ck);
}

/** File mode: merge this process's rows into the stored file (atomic, private). */
function writeChainFile(now = Date.now()) {
  const r = underFileLock(() => writeChainFileLocked(now));
  // Not written (the lock was held past its wait): the rows count here, and
  // the next write merges them.
  if (!r.ok) persistChainLedgerSoon();
}
function writeChainFileLocked(now) {
  try {
    // The lock was taken over since it was taken: never write over the new
    // holder's file; the rows count here and the next write merges them.
    if (!fileLockStillOurs()) { persistChainLedgerSoon(); return; }
    // An unreadable file keeps the other processes' rows this process last read.
    const body = foldedUnderLock ? foldedUnderLock.body : readChainFile();
    const stored = (body && body !== UNREADABLE ? body.chains : null) || Object.fromEntries([...chainLedger.entries()]);
    // Private to this user, never through a link, a temp per process (src/private-file.js).
    privateWriteAtomic(CHAIN_LEDGER_FILE, JSON.stringify(mergedChainBody(stored, now)));
  } catch (e) {
    // Bookkeeping must never break a spend decision that already happened.
    fileWarn(`[spend-guard] persist failed (${e?.code || e?.message}) - the in-memory ceiling still holds`);
  }
}
function persistChainLedgerSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    if (PG) { void writeChainLedgerPg(); return; }
    writeChainFile();
  }, 2000);
  persistTimer.unref?.();
}

if (PG) pgReady = trackStoreReady(loadChainLedgerPg().catch(() => {}));
else loadChainLedger();

const chainKeyOf = (chain) => (typeof chain === "string" && chain.trim() ? chain.trim().toLowerCase() : null);

function parseCeiling(raw) {
  if (raw == null || String(raw).trim() === "") return undefined; // not set
  const s = String(raw).trim();
  if (/^off$/i.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return undefined; // malformed reads as unset, never as off
  return n === 0 ? null : n;
}

/** The daily ceiling for a chain in USD, or null when disabled. Read at call
 *  time so an operator can move it without a redeploy of this module's state. */
export function walletDailyCeilingUsd(chain) {
  const k = chainKeyOf(chain);
  const per = k ? parseCeiling(process.env[`SOR_WALLET_DAILY_MAX_USD_${k.toUpperCase()}`]) : undefined;
  if (per !== undefined) return per;
  const all = parseCeiling(process.env.SOR_WALLET_DAILY_MAX_USD);
  return all === undefined ? DEFAULT_WALLET_DAILY_MAX_USD : all;
}

/** Whether a spend the buyer's settled payment covered leaves its chain's daily ceiling. */
export const paidBackOn = (env = process.env) => String(env?.SOR_WALLET_DAILY_PAID_BACK ?? "").trim().toLowerCase() === "on";

/** The ceiling on everything paid out on a chain in 24 h, or null when disabled. */
export function walletDailyPaidOutCeilingUsd(chain) {
  const k = chainKeyOf(chain);
  const per = k ? parseCeiling(process.env[`SOR_WALLET_DAILY_GROSS_USD_${k.toUpperCase()}`]) : undefined;
  if (per !== undefined) return per;
  const all = parseCeiling(process.env.SOR_WALLET_DAILY_GROSS_USD);
  if (all !== undefined) return all;
  const own = walletDailyCeilingUsd(chain);
  return own == null ? null : own * PAID_OUT_MULTIPLIER;
}

function pruneChain(k, now) {
  const rows = (chainLedger.get(k) || []).filter((r) => now - r.at < WALLET_DAY_MS);
  if (rows.length) chainLedger.set(k, rows); else chainLedger.delete(k);
  return rows;
}

/** The global unsettled ceiling in USD, or null when disabled (read at call time). */
export function globalUnsettledCeilingUsd() {
  const v = parseCeiling(process.env.EXTERNAL_MAX_UNSETTLED_GLOBAL_USD);
  return v === undefined ? defaultGlobalUnsettledUsd() : v;
}
/** The default global ceiling: the sum of the chain wallets' daily ceilings,
 *  every EVM chain SOR_EVM_CHAINS lists included (read at call time), so a
 *  listed chain never pays out past a ceiling that left it out. */
export function defaultGlobalUnsettledUsd() {
  const chains = [...new Set([...WALLET_CHAINS, ...enabledEvmBuyerChains()])];
  return chains.reduce((sum, c) => sum + (walletDailyCeilingUsd(c) ?? DEFAULT_WALLET_DAILY_MAX_USD), 0);
}

/**
 * One word for the global ceiling, never a figure: "ok", "near" (at or past
 * three quarters of it), "refusing" (at it, or a spend was refused on it in
 * the last minute) or "off". Every replica's unsettled total when a shared
 * store answers, else this process's.
 */
export async function globalUnsettledStatus(now = Date.now()) {
  const ceiling = globalUnsettledCeilingUsd();
  if (ceiling == null) return { status: "off" };
  let exposure = globalExposureUsd(now);
  if (SHARED) {
    try {
      const r = await shared.windowRead("esg-global", GLOBAL_KEY, { windowMs: STALE_MS, now });
      if (r.ok) exposure = Math.max(exposure, r.sum / 1e6);
    } catch { /* this process's figure stands */ }
  }
  if (exposure >= ceiling || now - lastGlobalRefusalAt < GLOBAL_REFUSING_HOLD_MS) return { status: "refusing" };
  if (exposure >= ceiling * GLOBAL_NEAR_FRACTION) return { status: "near" };
  return { status: "ok" };
}

/** Unsettled upstream spend across every non-exempt payer, in USD (this process). */
export function globalExposureUsd(now = Date.now()) {
  globalRows = globalRows.filter((r) => !r.settled && now - r.at < STALE_MS);
  return globalRows.reduce((s, r) => s + r.usd, 0);
}

/** Upstream spend on a chain in the last 24 h that no buyer's payment has covered. */
export function walletDailySpentUsd(chain, now = Date.now()) {
  const k = chainKeyOf(chain);
  if (!k) return 0;
  const on = paidBackOn();
  return pruneChain(k, now).reduce((s, r) => s + (on && r.back === true ? 0 : r.usd), 0);
}
/** Everything paid out on a chain in the last 24 h, paid back or not. */
export function walletDailyPaidOutUsd(chain, now = Date.now()) {
  const k = chainKeyOf(chain);
  if (!k) return 0;
  return pruneChain(k, now).reduce((s, r) => s + r.usd, 0);
}

/**
 * The buyer's payment for a call settled for `usd`: the spends of
 * that call it covers in full leave their chain's daily ceiling. A spend it
 * does not cover, whose answer was withheld, or whose call's charge is owed
 * back (spendOwedBack) stays. Call it through src/spend-paid-back.js, which
 * reads the call's final outcome; never on a handler's success.
 */
export function spendPaidBack(handles, usd, now = Date.now()) {
  if (!paidBackOn()) return;
  let left = microOf(usd), changed = false;
  for (const handle of new Set(Array.isArray(handles) ? handles : [handles])) {
    if (!handle?.chain || handle.withheld === true || handle.owedBack === true) continue;
    const rows = chainLedger.get(handle.chain) || [];
    const row = rows.find((r) => r.id === handle.id && r.o === PROC && r.back !== true);
    if (!row || microOf(row.usd) > left) continue;
    left -= microOf(row.usd);
    const id = `back-${Math.floor(now / 3600_000)}`;
    const kept = rows.filter((r) => r !== row);
    const sum = kept.find((r) => r.id === id && r.o === PROC);
    // The folded row ages from its newest spend, so none leaves the day early.
    if (sum) { sum.usd += row.usd; sum.n += 1; sum.at = Math.max(sum.at, row.at); }
    else kept.push({ id, usd: row.usd, at: row.at, o: PROC, back: true, n: 1 });
    chainLedger.set(handle.chain, kept);
    // What spendOwedBack needs to count this spend again.
    handle.paidBack = { fold: id, usd: row.usd, at: row.at };
    changed = true;
  }
  if (changed) persistChainLedgerSoon();
}

/**
 * The buyer's charge for a call is owed back (booked in the refund ledger: an
 * answer that never reached the buyer). Its spends are money no payment
 * covers: none of them leaves a ceiling afterwards, and one that already left
 * counts again, as its own row at its own time. Whatever the switch says,
 * so a rule switched on later never reads an owed charge as kept.
 */
export function spendOwedBack(handles) {
  let changed = false;
  for (const handle of new Set(Array.isArray(handles) ? handles : [handles])) {
    if (!handle || typeof handle !== "object") continue;
    handle.owedBack = true;
    const was = handle.paidBack;
    if (!handle.chain || !was) continue;
    delete handle.paidBack;
    const rows = chainLedger.get(handle.chain) || [];
    const sum = rows.find((r) => r.id === was.fold && r.o === PROC && r.back === true);
    if (!sum) continue; // aged out of the day with its hour
    // The hour's row keeps its time (the newest spend folded into it): what
    // stays in it is counted as paid out no shorter than before.
    sum.usd = Math.max(0, sum.usd - was.usd);
    sum.n = Math.max(0, (sum.n || 1) - 1);
    const kept = sum.n === 0 ? rows.filter((r) => r !== sum) : rows;
    kept.push({ id: handle.id, usd: was.usd, at: was.at, o: PROC });
    chainLedger.set(handle.chain, kept);
    changed = true;
  }
  // Counted spend went up, as a booking raises it: stored at once, so another
  // process's next decision reads it.
  if (changed) { if (PG) void writeChainLedgerPg(); else writeChainFile(); }
  return changed;
}

const keyOf = (payer) => {
  if (typeof payer !== "string" || !payer.trim()) return null;
  // EVM addresses are case-insensitive; base58/Stellar/Algorand are NOT, and
  // folding them merges distinct payers (same rule as src/payer.js).
  const p = payer.trim();
  return /^0x[0-9a-fA-F]{40}$/.test(p) ? p.toLowerCase() : p;
};

function prune(rows, now) {
  return rows.filter((r) => !r.settled && now - r.at < STALE_MS);
}

/** Current unsettled exposure for a payer, in USD. */
export function payerExposureUsd(payer, now = Date.now()) {
  const k = keyOf(payer);
  if (!k) return 0;
  const rows = prune(ledger.get(k) || [], now);
  if (rows.length) ledger.set(k, rows); else ledger.delete(k);
  return rows.reduce((s, r) => s + r.usd, 0);
}

/**
 * May this payer make us spend `usd` upstream right now?
 *
 * An UNKNOWN payer (free mode, a non-EIP-3009 rail we cannot attribute) is
 * allowed: refusing there would break every legitimate buyer on a rail whose
 * payer we cannot read, and the tier cap still bounds a single call. This is a
 * per-payer debt ceiling, not an identity requirement.
 */
export function maySpend(payer, usd, opts = {}) {
  if (!PG && !SHARED) return foldFileFor(opts) ? decideSpend(payer, usd, opts) : unreadableFileRefusal(chainKeyOf(opts.chain));
  if (!PG) return withSharedExposure(payer, opts).then((o) => (foldFileFor(o) ? decideSpend(payer, usd, o) : unreadableFileRefusal(chainKeyOf(opts.chain))));
  // With the state database: the stored body (both containers' bookings) is
  // read before the ceiling is applied. One small read per spend decision.
  return refreshFromPg().then(() => withSharedExposure(payer, opts)).then((o) => unreadableRefusal(o) || decideSpend(payer, usd, o));
}
/** File mode: a decision on a chain reads the shared ledger file first; false when it is there and unreadable. */
function foldFileFor(opts = {}) {
  if (!PG && chainKeyOf(opts.chain)) return refreshFromFile(Number.isFinite(opts.now) ? opts.now : Date.now());
  return true;
}
/** `opts` with the payer's shared exposure folded in (unchanged without a shared store). */
async function withSharedExposure(payer, opts = {}) {
  if (!SHARED) return opts;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const exposure = await sharedPayerExposureUsd(keyOf(payer), now);
  return withSharedGlobal(exposure == null ? opts : { ...opts, sharedExposureUsd: exposure });
}
/** `opts` with every replica's global unsettled total folded in. */
async function withSharedGlobal(opts = {}) {
  if (!SHARED) return opts;
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const r = await shared.windowRead("esg-global", GLOBAL_KEY, { windowMs: STALE_MS, now });
  if (!r.ok) { noteSharedLimitsDegraded(CONTROL, r); return opts; }
  return { ...opts, sharedGlobalExposureUsd: r.sum / 1e6 };
}

/** Database mode: a chain spend while the day's ledger has never been read is refused. */
function unreadableRefusal(opts = {}) {
  const ck = chainKeyOf(opts.chain);
  if (!PG || chainLedgerLoaded || !ck) return null;
  return {
    ok: false, code: "spend_ledger_unreadable", chain: ck,
    reason: `the ${ck} spending wallet's daily ledger could not be read, so its ceiling cannot be checked;` +
      ` external routing on ${ck} is paused for every buyer until it can.`,
  };
}

/**
 * Check the ceilings and book the spend in ONE step: the decision and the
 * booking cannot be split by another call's decision, so two calls in flight
 * cannot both pass a ceiling that has room for one. Returns the decision
 * with `handle` (as noteSpend returns it) when it is ok. Synchronous without
 * the state database; with it, a promise, and the chain ledger row is locked
 * (SELECT ... FOR UPDATE) from the read to the write, so two containers'
 * reservations queue on it.
 */
export function reserveSpend(payer, usd, opts = {}) {
  if (!PG) {
    if (!SHARED) {
      return chainDecision(opts, () => {
        if (!foldFileFor(opts)) return unreadableFileRefusal(chainKeyOf(opts.chain));
        const d = keepIfStillLocked(decideSpend(payer, usd, opts), chainKeyOf(opts.chain));
        return d.ok ? { ...d, handle: noteSpend(payer, usd, opts) } : d;
      });
    }
    return (async () => {
      const now = Number.isFinite(opts.now) ? opts.now : Date.now();
      const pre = await reservePayerShared(payer, usd, { ...opts, now });
      if (pre?.refusal) return pre.refusal;
      // Reserved: the window holds it, so the payer check below reads only
      // this process's rows. Not reserved (store away): the read-then-book path.
      const o = pre?.reserved ? await withSharedGlobal({ ...opts, now }) : await withSharedExposure(payer, { ...opts, now });
      // No await from the fold to the booking (which writes the file), all
      // under the ledger file's lock.
      const out = chainDecision(opts, () => {
        if (!foldFileFor(o)) return unreadableFileRefusal(chainKeyOf(opts.chain));
        const d = keepIfStillLocked(decideSpend(payer, usd, o), chainKeyOf(opts.chain));
        return d.ok ? { ...d, handle: bookLocal(keyOf(payer), chainKeyOf(opts.chain), Number(usd) || 0, now, pre) } : d;
      });
      if (!out.ok) releasePayerShared(pre);
      return out;
    })();
  }
  return reserveSpendPg(payer, usd, opts);
}
let reserveReadHook = null;
async function reserveSpendPg(payer, usd, opts0) {
  await pgReady;
  const now = Number.isFinite(opts0.now) ? opts0.now : Date.now();
  const pre = await reservePayerShared(payer, usd, { ...opts0, now });
  if (pre?.refusal) return pre.refusal;
  const opts = pre?.reserved ? await withSharedGlobal(opts0) : await withSharedExposure(payer, opts0);
  const ck = chainKeyOf(opts.chain);
  const amount = Number(usd) || 0;
  if (!ck) {
    const d = decideSpend(payer, usd, { ...opts, now });
    if (!d.ok) { releasePayerShared(pre); return d; }
    return { ...d, handle: bookLocal(keyOf(payer), null, amount, now, pre) };
  }
  let booked = null;
  try {
    const out = await withStateTx(async (client) => {
      const T = (t) => `${stateDbSchema()}.${t}`;
      // A row that does not exist yet cannot be locked: create it empty
          // first (a second writer's insert waits on this one), then lock it.
          await client.query(`INSERT INTO ${T("documents")} (name, body) VALUES ($1, '{"chains":{}}'::jsonb) ON CONFLICT (name) DO NOTHING`, [DOC_NAME]);
          const cur = await client.query(`SELECT body FROM ${T("documents")} WHERE name = $1 FOR UPDATE`, [DOC_NAME]);
      if (reserveReadHook) await reserveReadHook();
      const storedBody = cur.rows[0]?.body && typeof cur.rows[0].body === "object" ? cur.rows[0].body : { chains: {} };
      adoptStoredBody(storedBody, now);
      chainLedgerLoaded = true;
      // No await from here to the booking: the decision and the rows it adds are one step.
      const d = decideSpend(payer, usd, { ...opts, now });
      if (!d.ok) { releasePayerShared(pre); return d; }
      booked = bookLocal(keyOf(payer), ck, amount, now, pre);
      const body = mergedChainBody(storedBody.chains || {}, now);
      await client.query(
        `INSERT INTO ${T("documents")} (name, body) VALUES ($1, $2::jsonb)
         ON CONFLICT (name) DO UPDATE SET body = EXCLUDED.body, version = ${T("documents")}.version + 1, updated_at = now()`,
        [DOC_NAME, JSON.stringify(body)],
      );
      writeFileThrough(body);
      return { ...d, handle: booked };
    });
    return out;
  } catch (e) {
    // The booking already counts here when the failure came after it; the
    // next write carries it to the row.
    if (booked) { void writeChainLedgerPg(); return { ok: true, handle: booked }; }
    const t = Date.now();
    if (t - pgLastReadWarn > 60_000) { pgLastReadWarn = t; console.warn(`[spend-guard] reservation against the state database failed (${String(e?.message || e).slice(0, 80)}); deciding on this container's own records`); }
    const refused = unreadableRefusal(opts);
    if (refused) { releasePayerShared(pre); return refused; }
    const d = decideSpend(payer, usd, { ...opts, now });
    if (!d.ok) { releasePayerShared(pre); return d; }
    const handle = bookLocal(keyOf(payer), ck, amount, now, pre);
    void writeChainLedgerPg();
    return { ...d, handle };
  }
}
/**
 * reserveSpend's shape from a separate check and book, for callers that
 * inject their own maySpend/noteSpend (tests, stubs). The real guard's
 * reserveSpend is the one that is a single step.
 */
export function composeReserve(may, note) {
  return async (payer, usd, opts) => {
    const d = await may(payer, usd, opts);
    if (!d?.ok) return d;
    return { ...d, handle: await note(payer, usd, opts) };
  };
}
/** Test-only: awaited between the locked read and the decision of a reservation. */
export function __onReserveRead(fn) { reserveReadHook = typeof fn === "function" ? fn : null; }
function decideSpend(payer, usd, { maxUnsettledUsd = DEFAULT_MAX_UNSETTLED_USD, now = Date.now(), chain = null, walletDailyMaxUsd, maxPaidOutUsd, sharedExposureUsd = null, maxGlobalUnsettledUsd, sharedGlobalExposureUsd = null } = {}) {
  // The chain-wallet ceiling is checked FIRST and for every caller, attributable
  // payer or not: it bounds the wallet, not the buyer. `code` is the field a
  // caller branches on - the per-payer refusal below carries none.
  const ck = chainKeyOf(chain);
  if (ck) {
    const ceiling = walletDailyMaxUsd !== undefined ? walletDailyMaxUsd : walletDailyCeilingUsd(ck);
    if (ceiling != null) {
      const spent = walletDailySpentUsd(ck, now);
      const next = spent + (Number(usd) || 0);
      if (next > ceiling) {
        return {
          ok: false,
          code: "wallet_daily_ceiling",
          chain: ck,
          spentUsd: spent,
          ceilingUsd: ceiling,
          reason:
            `the ${ck} spending wallet has reached its daily ceiling ($${spent.toFixed(3)} of $${ceiling} in the last 24 h);` +
            ` external routing on ${ck} is paused for every buyer, not this wallet in particular, until earlier spend ages out of the window.`,
        };
      }
    }
  }
  if (ck && paidBackOn()) {
    const most = maxPaidOutUsd !== undefined ? maxPaidOutUsd : walletDailyPaidOutCeilingUsd(ck);
    const out = most == null ? 0 : walletDailyPaidOutUsd(ck, now);
    if (most != null && out + (Number(usd) || 0) > most) {
      return {
        ok: false, code: "wallet_daily_ceiling", chain: ck, spentUsd: out, ceilingUsd: most,
        reason:
          `the ${ck} spending wallet has paid out the most it may in a day ($${out.toFixed(3)} of $${most} in the last 24 h);` +
          ` external routing on ${ck} is paused for every buyer, not this wallet in particular, until earlier spend ages out of the window.`,
      };
    }
  }
  const k = keyOf(payer);
  const exempt = Boolean(k) && exemptSet().has(k.toLowerCase());
  // The global unsettled ceiling: every non-exempt spend, attributable or not.
  if (!exempt) {
    const gc = maxGlobalUnsettledUsd !== undefined ? maxGlobalUnsettledUsd : globalUnsettledCeilingUsd();
    if (gc != null) {
      const gexp = Math.max(globalExposureUsd(now), Number.isFinite(sharedGlobalExposureUsd) ? sharedGlobalExposureUsd : 0);
      if (gexp + (Number(usd) || 0) > gc) {
        lastGlobalRefusalAt = now;
        return {
          ok: false,
          code: "global_unsettled_ceiling",
          exposure: gexp,
          ceilingUsd: gc,
          reason:
            `upstream spend from recent calls whose payments have not settled yet has reached the service-wide ceiling ($${gc});` +
            " external routing is paused for every buyer, not this wallet in particular, until those settle or age out.",
        };
      }
    }
  }
  if (!k) return { ok: true, reason: "payer not attributable - bounded by the tier cap and the global ceiling" };
  if (exempt) return { ok: true, reason: "exempt" };
  // The shared figure (every replica's unsettled spend for this payer) when
  // it was read, never below this process's own.
  const exposure = Math.max(payerExposureUsd(k, now), Number.isFinite(sharedExposureUsd) ? sharedExposureUsd : 0);
  const next = exposure + (Number(usd) || 0);
  if (next > maxUnsettledUsd) return payerRefusal(exposure, maxUnsettledUsd);
  return { ok: true, exposure };
}

/** Record an upstream spend as UNSETTLED against the payer, and against the
 *  chain wallet it is paid from when `chain` is given. Returns a handle to
 *  resolve later. The third argument is either a timestamp (legacy) or
 *  `{ now, chain }`. A spend with no attributable payer AND no chain records
 *  nothing (null); with a chain it still counts toward that wallet's day. */
export function noteSpend(payer, usd, opts = undefined) {
  const o = typeof opts === "number" ? { now: opts } : (opts && typeof opts === "object" ? opts : {});
  const now = Number.isFinite(o.now) ? o.now : Date.now();
  const k = keyOf(payer);
  const ck = chainKeyOf(o.chain);
  if (!k && !ck) return PG ? Promise.resolve(null) : null;
  const handle = bookLocal(k, ck, Number(usd) || 0, now);
  if (!PG) return handle;
  // The booking reaches the database BEFORE the buy, so the other container's
  // next ceiling check counts it. A failed write is logged by the writer and
  // retried with the next one; the spend still counts here meanwhile.
  return (ck ? writeChainLedgerPg() : Promise.resolve(true)).then(() => handle);
}

/** Add the rows for one spend to the in-memory ledgers (synchronous). With
 *  `pre` (reservePayerShared) the spend keeps that id, and a payer entry it
 *  already put in the shared window is not added again. */
function bookLocal(k, ck, amount, now, pre = null) {
  const id = pre?.id || ++seq;
  const global = !(k && exemptSet().has(k.toLowerCase()));
  if (global) {
    globalExposureUsd(now); // prune
    globalRows.push({ id, usd: amount, at: now, settled: false });
    if (SHARED) void sharedWrite(CONTROL, shared.windowAdd("esg-global", GLOBAL_KEY, { windowMs: STALE_MS, member: `${SHARED_PROC}:${id}`, weight: microOf(amount), now, score: now }));
  }
  if (k) {
    const rows = prune(ledger.get(k) || [], now);
    rows.push({ id, usd: amount, at: now, settled: false });
    ledger.set(k, rows);
    // The shared entry reaches the store before the buy (the write is sent
    // now; the other replica's next read counts it); its member names this
    // process so the lowering and the settlement below find it.
    if (SHARED && !pre?.reserved) void sharedWrite(CONTROL, shared.windowAdd("esg-payer", k, { windowMs: STALE_MS, member: `${SHARED_PROC}:${id}`, weight: microOf(amount), now, score: now }));
  }
  if (ck) {
    const rows = pruneChain(ck, now);
    rows.push({ id, usd: amount, at: now, o: PROC });
    chainLedger.set(ck, rows);
    if (!PG) writeChainFile(now);
  }
  return { payer: k, id, chain: ck, global };
}

/**
 * Correct a recorded spend to what was ACTUALLY paid, once that is known.
 *
 * The authorize-and-book step runs BEFORE the seller quotes, so it has to book
 * the worst case the call could cost (the tier cap). Booking the seller's
 * DECLARED price instead would let one document set our own debt ceiling: since
 * 2026-08-29 a route's resolved price comes from the origin's own current
 * declaration, so a seller declaring $0.0001 while quoting $0.005 on the live
 * 402 would have each call count as a fiftieth of its real exposure. The per-
 * call spend is bounded either way (payExternal re-checks maxAtomic against the
 * accept it signs), but the CEILING is what stops a run of them.
 *
 * Only ever lowers: the booked figure is the cap, and nothing may exceed it.
 */
export function adjustSpend(handle, usd) {
  if (!handle || typeof handle !== "object") return;
  const actual = Number(usd);
  if (!Number.isFinite(actual) || actual < 0) return;
  if (handle.global) {
    const g = globalRows.find((r) => r.id === handle.id);
    if (g && actual < g.usd) {
      const before = g.usd;
      g.usd = actual;
      if (SHARED) {
        const member = `${SHARED_PROC}:${handle.id}`;
        void sharedWrite(CONTROL, shared.windowRemove("esg-global", GLOBAL_KEY, { member, weight: microOf(before) }))
          .then(() => sharedWrite(CONTROL, shared.windowAdd("esg-global", GLOBAL_KEY, { windowMs: STALE_MS, member, weight: microOf(actual), now: Date.now(), score: g.at })));
      }
    }
  }
  const lower = (rows, own = false) => {
    // Every process numbers its own rows (the database row and the shared file
    // hold several processes'), so a chain row is matched by this process's tag as well as its id.
    const row = rows?.find((r) => r.id === handle.id && (!own || r.o === PROC));
    if (row && actual < row.usd) row.usd = actual;
  };
  if (handle.payer) {
    const row = ledger.get(handle.payer)?.find((r) => r.id === handle.id);
    const before = row?.usd;
    lower(ledger.get(handle.payer));
    if (SHARED && row && actual < before) {
      // Replace the entry at the same time with the lower weight.
      const member = `${SHARED_PROC}:${handle.id}`;
      void sharedWrite(CONTROL, shared.windowRemove("esg-payer", handle.payer, { member, weight: microOf(before) }))
        .then(() => sharedWrite(CONTROL, shared.windowAdd("esg-payer", handle.payer, { windowMs: STALE_MS, member, weight: microOf(actual), now: Date.now(), score: row.at })));
    }
  }
  if (handle.chain) { lower(chainLedger.get(handle.chain), true); persistChainLedgerSoon(); }
}

/**
 * Resolve a recorded spend once the FINAL response is known.
 *
 * `settled` must come from the post-settlement status (res.on("finish") with
 * statusCode === 200), never from the handler's own return: the handler
 * succeeding is precisely the state that precedes a settlement failure.
 */
export function resolveSpend(handle, settled) {
  // An answer the router withheld is never part of what the buyer pays
  // (route-execute marks the handle), so a settled run does not clear it.
  if (handle?.withheld === true) return;
  if (settled && handle?.global) {
    const g = globalRows.find((r) => r.id === handle.id && !r.settled);
    if (g) {
      g.settled = true;
      globalRows = globalRows.filter((r) => !r.settled);
      if (SHARED) void sharedWrite(CONTROL, shared.windowRemove("esg-global", GLOBAL_KEY, { member: `${SHARED_PROC}:${handle.id}`, weight: microOf(g.usd) }));
    }
  }
  if (!handle?.payer) return;
  const rows = ledger.get(handle.payer);
  if (!rows) return;
  const row = rows.find((r) => r.id === handle.id);
  if (!row) return;
  if (settled) {
    row.settled = true;
    const left = rows.filter((r) => !r.settled);
    if (left.length) ledger.set(handle.payer, left); else ledger.delete(handle.payer);
    if (SHARED) void sharedWrite(CONTROL, shared.windowRemove("esg-payer", handle.payer, { member: `${SHARED_PROC}:${handle.id}`, weight: microOf(row.usd) }));
  }
  // NOT settled: the row stays as exposure until it ages out. That is the
  // whole point - an unpaid spend must keep counting against the payer.
}

/** Operator view: who currently owes us upstream spend. Counts only. */
export function exposureSnapshot(now = Date.now()) {
  const out = [];
  for (const [payer, rows] of ledger) {
    const live = prune(rows, now);
    if (!live.length) continue;
    out.push({ payer, unsettledUsd: Number(live.reduce((s, r) => s + r.usd, 0).toFixed(6)), calls: live.length });
  }
  return out.sort((a, b) => b.unsettledUsd - a.unsettledUsd);
}

/** Counts only: what each chain wallet has spent upstream in the last 24 h
 *  against its ceiling. Built for the status reporters (x402-buyer's
 *  `avmBuyerStatus` and friends could carry it); never a payer, never a key. */
export function walletDailyStatus(now = Date.now()) {
  refreshFromFile(now);
  const chains = {};
  for (const k of new Set([...WALLET_CHAINS, ...chainLedger.keys()])) {
    const rows = pruneChain(k, now);
    const sumOf = (list) => Number(list.reduce((s, r) => s + r.usd, 0).toFixed(6));
    const on = paidBackOn();
    const spentUsd = sumOf(on ? rows.filter((r) => r.back !== true) : rows), paidOutUsd = sumOf(rows);
    const paidOutCeilingUsd = on ? walletDailyPaidOutCeilingUsd(k) : null;
    const ceilingUsd = walletDailyCeilingUsd(k);
    chains[k] = {
      spentUsd, calls: rows.reduce((n, r) => n + (r.back === true ? r.n || 1 : 1), 0), ceilingUsd, paidOutUsd, paidOutCeilingUsd,
      remainingUsd: ceilingUsd == null ? null : Number(Math.max(0, ceilingUsd - spentUsd).toFixed(6)),
      paused: (ceilingUsd != null && spentUsd >= ceilingUsd) || (paidOutCeilingUsd != null && paidOutUsd >= paidOutCeilingUsd),
    };
  }
  return { windowMs: WALLET_DAY_MS, chains };
}

/** Test-only. */
export function __reset() {
  if (SHARED) { for (const k of ledger.keys()) void shared.windowClear("esg-payer", k); void shared.windowClear("esg-global", GLOBAL_KEY); }
  ledger.clear(); chainLedger.clear(); globalRows = []; lastGlobalRefusalAt = 0; seq = 0;
  if (!PG) return undefined;
  // With the state database the document row goes too, so a test starts clean.
  return pgReady.then(() => withStateTx((c) => c.query(`DELETE FROM ${stateDbSchema()}.documents WHERE name = $1`, [DOC_NAME]))).catch(() => {});
}
/** Resolves once the first load from the state database is done (at once without one). */
export function __ready() { return pgReady; }
/** Resolves once every queued ledger write has landed (at once without a database). */
export async function __flush() { while (pgWriting) await pgWriting; }
export const __backend = PG ? "pg" : "file";
/** Whether the per-payer ledger is written through to the shared store. */
export const __sharedPayerLedger = SHARED;
export const __config = { DEFAULT_MAX_UNSETTLED_USD, STALE_MS, DEFAULT_WALLET_DAILY_MAX_USD, WALLET_DAY_MS };
