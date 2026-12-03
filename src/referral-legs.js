// The split legs of each proven /ref sale, for the operator's books.
//
// A /ref payment goes to the network's split contract, which pays our
// merchant's share to our payout wallet and the rest to the legs its routed
// event names (src/referral-proof.js reads the receipt). The sales ledger
// books one row at the net (`.claude/rules/payments.md`, the rail
// `referral`); this keeps, per proven payment, what the receipt showed: the
// gross, the event's four leg words, the merchant amount and every transfer
// out of the contract with its recipient address. So totals per recipient
// address per year can be produced from our own records.
//
// AFTER-THE-FACT SCREEN. Who the contract pays besides us is the network's
// choice, made inside the settlement, so no check before the sale can see
// it. Each recorded payment's recipients are therefore read against the
// sanctions list once the receipt is proven (`screen`), and every stored
// payment again whenever `rescreen` runs (the list changes; a payment
// recorded while no list was loaded has not been read yet). A recipient on
// the list is reported once per payment and address (`onListed`: the server
// writes a sanctions event an operator reviews); the result is kept on the
// row (`screened`). The sale stands as booked either way, and a screen that
// throws or has no list never fails a record: the row reads `unscreened`
// and the next rescreen reads it.
//
// Operator only: nothing here reaches a public surface. With a state database
// each payment is one `records` row (collection `referral-legs`, id the
// payment's replay key, so a second write of the same payment replaces it);
// without one the last MEMORY_MAX are kept in this process.
//
// RETENTION. A row is a money record beside the sale it splits, so it is kept
// as long as the sales ledger keeps that sale (`src/ledger-retention.js`:
// LEDGER_RETENTION_SALES_YEARS, never under 7), long enough for every
// per-year total, refund and audit read. Past that, the rescreen no longer
// reads it, and removes it only while LEDGER_RETENTION=apply (otherwise it is
// counted, as the ledger's own dry run counts). A row with a listed finding,
// or one never screened, is kept and read at any age. The rescreen reads the
// store a page at a time and yields to the event loop every YIELD_EVERY rows.
import { stateDbEnabled, records } from "./state-db.js";
import { retentionSettings, yearsBefore } from "./ledger-retention.js";

export const LEGS_COLLECTION = "referral-legs";
const MEMORY_MAX = 2000;
const RECENT = 20;
const PAGE = 1000;
export const YIELD_EVERY = 1000;
const yieldTurn = () => new Promise((resolve) => setImmediate(resolve));
const ADDR = /^0x[0-9a-f]{40}$/;
const UNITS = /^\d{1,78}$/;

/** The stored shape of one proven payment's split, or null when it is not one. */
export function legsRow({ key, slug, payer, tx, split, at }) {
  if (!key || !split || typeof split !== "object") return null;
  const units = (v) => (UNITS.test(String(v ?? "")) ? String(v) : null);
  const legs = Array.isArray(split.legs) ? split.legs.slice(0, 8).map(units) : [];
  const recipients = Array.isArray(split.recipients)
    ? split.recipients.slice(0, 16).filter((r) => ADDR.test(String(r?.to || "").toLowerCase()) && units(r?.amount)).map((r) => ({ to: String(r.to).toLowerCase(), amount: String(r.amount) }))
    : [];
  return {
    key: String(key).slice(0, 200), slug: String(slug || "").slice(0, 120), payer: String(payer || "").slice(0, 64), tx: String(tx || "").slice(0, 80),
    gross: units(split.gross), merchant: units(split.merchant), legs, recipients, at: Number(at) || Date.now(),
  };
}

/** Per recipient address, the sum and count of transfers in one UTC year. */
export function totalsByRecipient(rows, year) {
  const y = Number(year);
  const out = new Map();
  for (const r of rows) {
    if (!r || new Date(Number(r.at)).getUTCFullYear() !== y) continue;
    for (const t of r.recipients || []) {
      const o = out.get(t.to) || { to: t.to, units: 0n, transfers: 0 };
      try { o.units += BigInt(t.amount); o.transfers++; } catch { continue; }
      out.set(t.to, o);
    }
  }
  return [...out.values()].sort((a, b) => (b.units > a.units ? 1 : b.units < a.units ? -1 : 0)).map((o) => ({ to: o.to, units: o.units.toString(), transfers: o.transfers }));
}

/**
 * One row's recipients against the list. `screen(address)` answers true
 * (listed), false (not listed) or null (no list to read). Returns
 * `{ result: "clear" | "listed" | "unscreened", listed: [address] }`.
 */
export function screenRecipients(row, screen) {
  const listed = [];
  let unread = typeof screen !== "function";
  for (const r of row?.recipients || []) {
    if (unread) break;
    let v = null;
    try { v = screen(r.to); } catch { v = null; }
    if (v === true) { if (!listed.includes(r.to)) listed.push(r.to); } else if (v !== false) unread = true;
  }
  // A listed recipient is a finding whatever else could not be read.
  return { result: listed.length ? "listed" : unread ? "unscreened" : "clear", listed };
}

export function createReferralLegs({ db = stateDbEnabled(), store = records, log = console, screen = null, onListed = null, now = Date.now, env = process.env } = {}) {
  const memory = [];
  let recorded = 0, failures = 0;
  const screenCounts = { listed: 0, unscreened: 0, lastRescreenAt: 0, reported: 0 };

  // Screen one row in place. Returns the addresses newly found listed (not
  // reported for this row before), each reported through onListed.
  function screenRow(row) {
    if (typeof screen !== "function") return [];
    const before = Array.isArray(row.screened?.listed) ? row.screened.listed : [];
    const s = screenRecipients(row, screen);
    // An address once found listed stays on the row, whatever the list says later.
    const listed = [...new Set([...before, ...s.listed])];
    row.screened = { at: now(), result: listed.length ? "listed" : s.result, listed };
    const fresh = listed.filter((a) => !before.includes(a));
    for (const to of fresh) {
      const amount = (row.recipients.find((r) => r.to === to) || {}).amount || null;
      screenCounts.reported++;
      try { log.error?.(`[referral-legs] a split leg of a settled referral sale was paid to an address on the sanctions list (${row.slug}, transaction ${String(row.tx).slice(0, 18)}): recorded for an operator's review`); } catch { /* logging only */ }
      try { Promise.resolve(onListed?.({ key: row.key, slug: row.slug, tx: row.tx, payer: row.payer, to, amount, at: row.at })).catch(() => {}); } catch { /* a report that fails never fails the record */ }
    }
    return fresh;
  }

  async function record(input) {
    const row = legsRow(input);
    if (!row) return false;
    screenRow(row);
    memory.push(row);
    if (memory.length > MEMORY_MAX) memory.splice(0, memory.length - MEMORY_MAX);
    if (!db) { recorded++; return true; }
    try { await store.put(LEGS_COLLECTION, row.key, row); recorded++; return true; } catch (e) {
      failures++;
      try { log.warn?.(`[referral-legs] a split record was not written (${String(e?.message || e).slice(0, 120)}); kept in memory`); } catch { /* logging only */ }
      return false;
    }
  }

  /** Each stored page of rows in turn (the database's when there is one, else this process's). */
  async function* pages() {
    if (!db) { yield memory.slice(); return; }
    let after = "";
    for (let i = 0; i < 1000; i++) {
      const page = await store.list(LEGS_COLLECTION, { limit: PAGE, after });
      yield page.map((p) => p.body);
      if (page.length < PAGE) break;
      after = page[page.length - 1].id;
    }
  }
  /** Every stored row (the database's when there is one, else this process's). */
  async function allRows() {
    const out = [];
    for await (const page of pages()) for (const row of page) out.push(row);
    return out;
  }
  const readingOf = (row) => `${row.screened?.result || ""}|${(row.screened?.listed || []).join(",")}`;

  /**
   * Read every stored payment's recipients against the list as it is now.
   * A row whose reading changed is written back. Resolves
   * `{ rows, listed, unscreened, newlyListed }`; never throws.
   */
  async function rescreen() {
    const out = { rows: 0, listed: 0, unscreened: 0, newlyListed: 0, pastRetention: 0, removed: 0, read: typeof screen === "function" };
    if (!out.read) return out;
    const keep = retentionSettings(env);
    const cutoff = yearsBefore(now(), keep.salesYears);
    let seen = 0;
    try {
      for await (const page of pages()) {
        for (const row of page) {
          if (++seen % YIELD_EVERY === 0) await yieldTurn();
          if (!row || !Array.isArray(row.recipients)) continue;
          const result = row.screened?.result;
          if (Number(row.at) < cutoff && result !== "listed" && result !== "unscreened" && result !== undefined) {
            out.pastRetention++;
            if (db && keep.apply && !keep.off && typeof store.del === "function") {
              try { if (await store.del(LEGS_COLLECTION, row.key)) out.removed++; } catch { failures++; }
            }
            continue;
          }
          out.rows++;
          const was = readingOf(row);
          out.newlyListed += screenRow(row).length;
          if (row.screened.result === "listed") out.listed++;
          else if (row.screened.result === "unscreened") out.unscreened++;
          if (db && readingOf(row) !== was) {
            try { await store.put(LEGS_COLLECTION, row.key, row); } catch { failures++; }
          }
        }
      }
    } catch { return { ...out, read: false }; }
    screenCounts.listed = out.listed;
    screenCounts.unscreened = out.unscreened;
    screenCounts.lastRescreenAt = now();
    return out;
  }

  /** Counts and the latest rows, for /__operator/referral.json. */
  function view() {
    const held = memory.filter((r) => r.screened?.result === "listed").length, unread = memory.filter((r) => r.screened?.result === "unscreened").length;
    return { store: db ? "database" : "memory", recorded, failures, recent: memory.slice(-RECENT).reverse(),
      screen: typeof screen === "function" ? { listedSinceBoot: held, unscreenedSinceBoot: unread, reported: screenCounts.reported, lastRescreen: screenCounts.lastRescreenAt ? { at: screenCounts.lastRescreenAt, listed: screenCounts.listed, unscreened: screenCounts.unscreened } : null } : null };
  }

  async function totals(year) {
    return { year: Number(year), byRecipient: totalsByRecipient(await allRows(), year) };
  }

  return { record, view, totals, allRows, rescreen };
}
