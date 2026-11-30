// What each paid router call did (route-execute and its tiers), for the
// operator's report at /__operator/router-calls.json. Operator only; no public
// surface reads it, and no figure here is buyer evidence (router purchases
// never count: src/paid-rails.js, src/router-purchases.js).
//
// One row per router call that reached its handler, written when the call's
// settlement is decided (server.js onSettleOutcome), off the response path:
// the time, the tier, the final status, what the buyer paid on which rail and
// network (nothing when the call was not charged), the payer (kept here,
// shown truncated) and the ledger's own internal mark, and what the run did
// (src/tools/route-execute.js notes it on the request): one of our own tools
// served it, an outside seller was bought (its host, the chain, what our
// spending wallet signed, whether it delivered and took payment), or nothing
// was bought. Never the buyer's request body, task text or the seller's
// answer.
//
// Kept as one state document (the file without a database, the row with
// one), merged through the document's read-modify-write so two containers
// never drop each other's rows; ROUTER_CALLS_KEEP_DAYS (default 90) and
// MAX_ROWS bound it. A lost row only leaves a call out of the report, so the
// write is best effort and never touches a payment.
import { createJsonDocument } from "./json-document.js";

export const ROUTER_CALL_SLUGS = Object.freeze(["route-execute", "route-execute-plus", "route-execute-mid", "route-execute-max", "route-execute-pro"]);
const ROUTER_SET = new Set(ROUTER_CALL_SLUGS);
export const isRouterCallSlug = (slug) => ROUTER_SET.has(slug);
export const OUTCOMES = Object.freeze(["own_tool", "outside_seller", "no_seller", "refused", "failed"]);
export const MAX_DAYS = 90;
export const DEFAULT_DAYS = 30;
const DAY_MS = 86_400_000;
const MAX_ROWS = 20_000;
const FLUSH_DELAY_MS = 500;
const RETRY_MAX_MS = 60_000;
const keepMs = (env = process.env) => {
  const n = Math.floor(Number(env.ROUTER_CALLS_KEEP_DAYS));
  return (Number.isFinite(n) && n >= MAX_DAYS ? n : MAX_DAYS) * DAY_MS;
};

const hostOf = (o) => { try { return new URL(String(o)).host.toLowerCase() || null; } catch { return null; } };
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const str = (v, max = 80) => (typeof v === "string" && v ? v.slice(0, max) : null);

/** What the run did, from the final status and what the handler noted
 *  (`run`: { searched, kind: "own"|"external", ok, tool, seller, chain,
 *  spentUsd, delivered, sellerPaid, attempts }). A 404 is "no seller" only
 *  for a task that was searched; an unknown slug is a refusal. Pure. */
export function outcomeOf(status, run) {
  const s = Number(status) || 0;
  if (run?.kind === "external" && run.delivered === true) return "outside_seller";
  if (run?.kind === "own" && run.ok === true && s >= 200 && s < 300) return "own_tool";
  if (run?.kind === "external" || run?.kind === "own") return "failed";
  if (s === 404 && run?.searched === true) return "no_seller";
  if (s >= 400 && s < 500) return "refused";
  return "failed";
}

/** One stored row from a finished call. `payer` is kept whole (this store is
 *  private); the report truncates it. Pure. */
export function rowOf({ at = Date.now(), slug, status, charged = false, priceUsd = null, rail = null, network = null, payer = null, internal = false, run = null } = {}) {
  const outcome = outcomeOf(status, run);
  const external = run?.kind === "external";
  return {
    at: Number(at) || Date.now(),
    slug: str(slug, 40),
    status: Number(status) || 0,
    charged: Boolean(charged),
    priceUsd: charged ? num(priceUsd) : 0,
    rail: charged ? str(rail, 20) : null,
    network: charged ? str(network, 60) : null,
    payer: str(payer, 128),
    internal: Boolean(internal),
    outcome,
    ...(run?.kind === "own" ? { tool: str(run.tool, 80) } : {}),
    ...(external ? {
      seller: hostOf(run.seller) || str(run.seller, 120),
      chain: str(run.chain, 60),
      spentUsd: num(run.spentUsd) ?? 0,
      delivered: run.delivered === true,
      sellerPaid: run.delivered === true ? run.sellerPaid !== false : num(run.spentUsd) > 0,
      attempts: Math.max(1, Math.floor(Number(run.attempts) || 1)),
    } : {}),
  };
}

/** `0x1234…abcd`: a payer as the operator views show one, never whole. */
export function truncatePayer(p) {
  if (typeof p !== "string" || !p) return null;
  return p.length <= 12 ? `${p.slice(0, 4)}…` : `${p.slice(0, 6)}…${p.slice(-4)}`;
}

/** The window a request names: `days` back from `now` (1 to MAX_DAYS,
 *  default DEFAULT_DAYS), or a 400. */
export function windowOf({ days = DEFAULT_DAYS, now = Date.now() } = {}) {
  const raw = days === undefined || days === null || days === "" ? DEFAULT_DAYS : days;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) throw Object.assign(new Error(`days must be a whole number from 1 to ${MAX_DAYS}`), { statusCode: 400 });
  return { days: n, fromMs: now - n * DAY_MS, toMs: now };
}

/** The report over a window: each call (newest first), totals per outcome
 *  and per seller, and the ours/outside split. `isOurs(payer)` answers true,
 *  false or null (the wallet lists unreadable: that payer reads "unknown").
 *  Pure over the rows given. */
export function routerCallsReport(rows, { fromMs, toMs, days }, isOurs = () => false) {
  const inWindow = (Array.isArray(rows) ? rows : []).filter((r) => r && r.at >= fromMs && r.at < toMs).sort((a, b) => b.at - a.at);
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, { calls: 0, chargedUsd: 0, spentUsd: 0 }]));
  const bySeller = {};
  const byPayer = { ours: 0, outside: 0, unknown: 0 };
  const calls = inWindow.map((r) => {
    let payerOrigin = "outside";
    if (r.internal) payerOrigin = "ours";
    else if (!r.payer) payerOrigin = r.charged ? "unknown" : "outside";
    else {
      let m = null;
      try { m = isOurs(r.payer); } catch { m = null; }
      payerOrigin = m === true ? "ours" : m === false ? "outside" : "unknown";
    }
    byPayer[payerOrigin]++;
    const o = byOutcome[r.outcome] || (byOutcome[r.outcome] = { calls: 0, chargedUsd: 0, spentUsd: 0 });
    o.calls++;
    o.chargedUsd += Number(r.priceUsd) || 0;
    o.spentUsd += Number(r.spentUsd) || 0;
    if (r.seller) {
      const s = bySeller[r.seller] || (bySeller[r.seller] = { calls: 0, delivered: 0, notDelivered: 0, spentUsd: 0, chains: [] });
      s.calls++;
      if (r.delivered) s.delivered++; else s.notDelivered++;
      s.spentUsd += Number(r.spentUsd) || 0;
      if (r.chain && !s.chains.includes(r.chain)) s.chains.push(r.chain);
    }
    return {
      at: new Date(r.at).toISOString(),
      slug: r.slug,
      status: r.status,
      priceUsd: r.priceUsd,
      rail: r.rail,
      network: r.network,
      payer: truncatePayer(r.payer),
      payerOrigin,
      outcome: r.outcome,
      ...(r.tool ? { tool: r.tool } : {}),
      ...(r.seller !== undefined ? { seller: r.seller, chain: r.chain, spentUsd: r.spentUsd, delivered: r.delivered, sellerPaid: r.sellerPaid, attempts: r.attempts } : {}),
    };
  });
  const round = (x) => Math.round(x * 1e6) / 1e6;
  for (const o of Object.values(byOutcome)) { o.chargedUsd = round(o.chargedUsd); o.spentUsd = round(o.spentUsd); }
  for (const s of Object.values(bySeller)) s.spentUsd = round(s.spentUsd);
  return {
    days, from: new Date(fromMs).toISOString(), to: new Date(toMs).toISOString(),
    total: calls.length, byOutcome, bySeller, byPayerOrigin: byPayer, calls,
  };
}

/** The store: `record` a finished call, `rows` for the report. */
export function createRouterCallStore({ file = null, now = Date.now, log = null, env = process.env } = {}) {
  const doc = file ? createJsonDocument({ file, log: (m) => { if (typeof log === "function") log(m); } }) : null;
  let memory = []; // rows when there is no document
  let pending = [];
  let saveTimer = null, flushing = null, retryMs = 0, failureLogged = false;
  const prune = (list, t) => {
    const floor = t - keepMs(env);
    const kept = list.filter((r) => r && Number(r.at) >= floor);
    return kept.length > MAX_ROWS ? kept.slice(kept.length - MAX_ROWS) : kept;
  };
  const mergeInto = (body, batch, t) => {
    const cur = body && typeof body === "object" && Array.isArray(body.rows) ? body.rows : [];
    return { version: 1, rows: prune(cur.concat(batch).sort((a, b) => a.at - b.at), t) };
  };
  function persist(delayMs = FLUSH_DELAY_MS) {
    if (!doc || saveTimer || flushing) return;
    saveTimer = setTimeout(() => { saveTimer = null; void flush(); }, delayMs);
    saveTimer.unref?.();
  }
  /** Write every row recorded so far; resolves true once they are stored. */
  function flush() {
    if (!doc || !pending.length) return Promise.resolve(true);
    if (flushing) return flushing;
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    flushing = (async () => {
      const batch = pending; pending = [];
      const r = await doc.update((b) => mergeInto(b, batch, now()), { fallback: null });
      if (!r.ok) {
        pending = batch.concat(pending);
        if (!failureLogged && typeof log === "function") { failureLogged = true; log(`[router-calls] could not write ${file}: ${String(r.error || doc.lastError || "").slice(0, 120)}`); }
        retryMs = retryMs ? Math.min(RETRY_MAX_MS, retryMs * 2) : 1000;
        return false;
      }
      failureLogged = false; retryMs = 0;
      return true;
    })().finally(() => { flushing = null; if (pending.length) persist(retryMs || FLUSH_DELAY_MS); });
    return flushing;
  }
  /** Record one finished call (rowOf's input). Never throws. */
  function record(input) {
    try {
      const row = rowOf({ at: now(), ...input });
      if (!row.slug || !isRouterCallSlug(row.slug)) return false;
      if (!doc) { memory = prune(memory.concat([row]), now()); return true; }
      pending.push(row);
      persist();
      return true;
    } catch { return false; }
  }
  /** Every stored row plus the ones not written yet. */
  async function rows() {
    if (!doc) return memory.slice();
    const r = await doc.read();
    const stored = r.ok && r.exists && Array.isArray(r.body?.rows) ? r.body.rows : [];
    if (!r.ok && !pending.length) throw Object.assign(new Error("the router call records could not be read"), { statusCode: 503 });
    return stored.concat(pending);
  }
  return { record, rows, flush };
}

let instance = null;
/** The server's store (ROUTER_CALLS_FILE, or the volume's default). */
export function routerCallStore() {
  if (!instance) instance = createRouterCallStore({ file: process.env.ROUTER_CALLS_FILE || "/data/router-calls.json", log: (m) => console.warn(m) });
  return instance;
}
/** Record one finished router call; best effort, never throws. */
export function recordRouterCall(input) {
  try { return routerCallStore().record(input); } catch { return false; }
}
