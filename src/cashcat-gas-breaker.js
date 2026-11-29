// The gas breaker for CASHCAT settles on Robinhood Chain (src/cashcat-accept.js,
// src/robinhood-relayer.js). Our relayer pays the gas of every CASHCAT payment it
// submits; a submission that is mined and then reverts, or mined without the
// token's Transfer to the treasury, spends that gas and sells nothing. This
// counts that gas, per payer and for everyone, over a rolling window, and while
// a count is at or over its bound the CASHCAT accept is left out of that
// payer's 402s (or everyone's): they pay in USDG, which is offered exactly as
// before. Nobody is refused: no request is answered differently except that one
// accept is not in its 402.
//
// Counted: only gas a mined receipt proves was spent on a settle that did not
// sell (its gasUsed times its effective gas price). A send whose receipt has not
// been read is not known to have failed and is not counted.
//
// Shared across replicas through the state database's documents table (the
// store the relayer's lease and the gas order already use): each failed settle
// is one key (its transaction hash) merged into one document, so two replicas
// never overwrite each other's entries and a resent result is counted once.
// Reads are answered from the last copy this process holds; a refresh is
// started when one is due and never waited for. No state database: this
// process's own count.

/** The rolling window the counts cover. */
export const CASHCAT_GAS_WINDOW_MS = 24 * 60 * 60_000;
/** Gas (wei) one payer's failed CASHCAT settles may spend in the window before
 *  the CASHCAT accept is left out of that payer's 402s. */
export const CASHCAT_GAS_PAYER_MAX_WEI = 20_000_000_000_000n;
/** Gas (wei) every payer's failed CASHCAT settles may spend in the window
 *  before the CASHCAT accept is left out of every 402. */
export const CASHCAT_GAS_GLOBAL_MAX_WEI = 200_000_000_000_000n;
/** How often the shared document is read again (in the background). */
export const CASHCAT_GAS_REFRESH_MS = 30_000;
/** The document every replica merges into. */
export const CASHCAT_GAS_DOCUMENT = "cashcat-failed-gas:eip155:4663";

const lc = (s) => String(s || "").toLowerCase();
const isEvm = (a) => /^0x[0-9a-f]{40}$/.test(a);
const short = (a) => (isEvm(a) ? `${a.slice(0, 6)}...${a.slice(-4)}` : "an unread payer");

/** The state-database store, or null when there is none. */
export async function stateDbCashcatGasStore(env = process.env) {
  const { stateDbEnabled, documents } = await import("./state-db.js");
  if (!stateDbEnabled(env)) return null;
  return {
    async load() { const row = await documents.get(CASHCAT_GAS_DOCUMENT); return row?.body ?? null; },
    async merge(patch, drop) { return (await documents.mergeKeys(CASHCAT_GAS_DOCUMENT, patch, drop)).body; },
  };
}

/**
 * The breaker. `store` is { load() -> body, merge(patch, dropKeys) -> body }
 * (stateDbCashcatGasStore) or null; body is { [txHash]: { at, payer, wei } }.
 */
export function createCashcatGasBreaker({ store = null, now = () => Date.now(), log = console.warn, windowMs = CASHCAT_GAS_WINDOW_MS, payerMaxWei = CASHCAT_GAS_PAYER_MAX_WEI, globalMaxWei = CASHCAT_GAS_GLOBAL_MAX_WEI, refreshMs = CASHCAT_GAS_REFRESH_MS } = {}) {
  let entries = {}; // txHash -> { at, payer, wei }
  let lastLoad = -Infinity;
  let loading = null;
  const pausedLogged = new Set(); // "global" or a payer, while paused

  const live = (e, t) => e && Number(e.at) > t - windowMs && Number(e.at) <= t + 60_000;
  const weiOf = (e) => { try { const w = BigInt(String(e?.wei ?? "0")); return w > 0n ? w : 0n; } catch { return 0n; } };
  function adopt(body) {
    if (body && typeof body === "object" && !Array.isArray(body)) entries = { ...entries, ...body };
  }
  function totals(t = now()) {
    let global = 0n;
    const byPayer = new Map();
    for (const e of Object.values(entries)) {
      if (!live(e, t)) continue;
      const w = weiOf(e);
      global += w;
      const p = lc(e.payer);
      if (isEvm(p)) byPayer.set(p, (byPayer.get(p) || 0n) + w);
    }
    return { global, byPayer };
  }
  function expired(t = now()) {
    return Object.keys(entries).filter((k) => !live(entries[k], t));
  }
  function kick() {
    if (!store || loading || now() - lastLoad < refreshMs) return loading;
    lastLoad = now();
    loading = Promise.resolve().then(() => store.load()).then((body) => { adopt(body); for (const k of expired()) delete entries[k]; })
      .catch((e) => log(`[cashcat] gas breaker: the shared count could not be read (${String(e?.message || e).slice(0, 80)}); this process's count stands`))
      .finally(() => { loading = null; });
    return loading;
  }
  function noteTransitions(t = now()) {
    const { global, byPayer } = totals(t);
    const g = global >= globalMaxWei;
    if (g && !pausedLogged.has("global")) { pausedLogged.add("global"); log("[cashcat] gas breaker: failed CASHCAT settles have spent the window's gas bound for everyone; the CASHCAT accept is left out of every 402 until the window moves past them (USDG is unchanged)"); }
    if (!g) pausedLogged.delete("global");
    for (const k of [...pausedLogged]) if (k !== "global" && !((byPayer.get(k) || 0n) >= payerMaxWei)) pausedLogged.delete(k);
    for (const [p, w] of byPayer) {
      if (w >= payerMaxWei && !pausedLogged.has(p)) { pausedLogged.add(p); log(`[cashcat] gas breaker: failed CASHCAT settles from payer ${short(p)} have spent its gas bound; the CASHCAT accept is left out of that payer's 402s until the window moves past them (USDG is unchanged)`); }
    }
  }

  return {
    /** Book one failed settle's gas (a mined receipt's figure). */
    async noteFailedSettle({ payer, wei, transaction } = {}) {
      const tx = lc(transaction);
      let w;
      try { w = BigInt(String(wei ?? "0")); } catch { return false; }
      if (!/^0x[0-9a-f]{64}$/.test(tx) || !(w > 0n)) return false;
      const e = { at: now(), payer: isEvm(lc(payer)) ? lc(payer) : null, wei: w.toString() };
      if (!entries[tx]) entries[tx] = e;
      const drop = expired();
      for (const k of drop) delete entries[k];
      if (store) {
        try { adopt(await store.merge({ [tx]: entries[tx] || e }, drop)); for (const k of expired()) delete entries[k]; }
        catch (err) { log(`[cashcat] gas breaker: the failed settle could not be shared (${String(err?.message || err).slice(0, 80)}); this process counts it`); }
      }
      noteTransitions();
      return true;
    },
    /** Whether the CASHCAT accept is left out for `payer` now, and why. */
    pausedFor(payer = null, t = now()) {
      kick();
      const { global, byPayer } = totals(t);
      if (global >= globalMaxWei) return { paused: true, scope: "global" };
      const p = lc(payer);
      if (isEvm(p) && (byPayer.get(p) || 0n) >= payerMaxWei) return { paused: true, scope: "payer" };
      return { paused: false, scope: null };
    },
    /** True while every payer's CASHCAT accept is left out. */
    globalPaused(t = now()) { return this.pausedFor(null, t).scope === "global"; },
    kick,
    /** Test hook: the store has been read. */
    async synced() { lastLoad = -Infinity; await kick(); },
  };
}

let breaker = null;
/** The breaker the CASHCAT accept reads (set when the accept turns on). */
export function setCashcatGasBreaker(b) { breaker = b || null; }
export function cashcatGasBreaker() { return breaker; }
