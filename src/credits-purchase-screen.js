// The sanctions screen of a credits purchase paid from a wallet
// (src/credits-purchase.js). Stricter than a per-call payment's screen, since
// a purchase loads a balance: it answers in three states and the route goes
// on only at "clear".
//
//   clear        both lists are held, neither is older than the bound, and
//                no address given is on either, or on this server's blocklist
//   listed       an address is on a list (the route refuses, records it, and
//                sends nothing)
//   blocked      an address is on this server's own blocklist
//   unavailable  a list is not loaded, or is older than the bound (the route
//                answers 503 with Retry-After and sends nothing)
//
// The two lists are the ones the credits refund screen reads
// (src/credits.js walletRefundScreen): the EVM payment-party set
// (src/sanctions-screen.js) and the full address map (src/tools/sanctions-kit.js).
// An address in EVM form listed under any asset counts as listed.
import { screenAddresses, sanctionsScreenOperatorView } from "./sanctions-screen.js";
import { sanctionsAddressListed, sanctionsStatus } from "./tools/sanctions-kit.js";
import { blockedWalletAmong } from "./wallet-blocklist-extra.js";

/** A list older than this is not screened against on this route. */
export const PURCHASE_LIST_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const EVM_RE = /^0x[0-9a-fA-F]{40}$/;

export function createPurchaseScreen({
  evmScreen = screenAddresses,
  fullListed = sanctionsAddressListed,
  // Each answers { fetchedAt (ISO or ms, null when not loaded), publishDate }.
  evmAge = () => { const v = sanctionsScreenOperatorView(); return { fetchedAt: v.lastLoadedAt, publishDate: v.publishDate || null }; },
  fullAge = () => { const p = sanctionsStatus().payoutScreen || {}; return { fetchedAt: p.fetchedAt || null, publishDate: p.publishDate || null }; },
  blockedAmong = blockedWalletAmong,
  maxAgeMs = PURCHASE_LIST_MAX_AGE_MS,
  now = () => Date.now(),
} = {}) {
  const msOf = (t) => (typeof t === "number" ? t : typeof t === "string" ? Date.parse(t) : NaN);
  /** Why the lists cannot be screened against now, or null. */
  function listsUnavailable() {
    const t = now();
    for (const [name, read] of [["evm", evmAge], ["full", fullAge]]) {
      let age;
      try { age = read(); } catch { return `${name} list unread`; }
      const at = msOf(age?.fetchedAt);
      if (!Number.isFinite(at)) return `${name} list not loaded`;
      if (t - at > maxAgeMs) return `${name} list older than the bound`;
    }
    return null;
  }
  /** The verdict for a set of addresses (an empty set asks only whether the lists can be read). */
  function screen(addresses) {
    const why = listsUnavailable();
    if (why) return { verdict: "unavailable", why };
    let publishDate = null, fetchedAt = null;
    try { const e = evmAge(); publishDate = e.publishDate || null; fetchedAt = Number.isFinite(msOf(e.fetchedAt)) ? new Date(msOf(e.fetchedAt)).toISOString() : null; } catch { /* stated as null */ }
    const list = [...new Set((Array.isArray(addresses) ? addresses : []).filter((a) => typeof a === "string" && EVM_RE.test(a)).map((a) => a.toLowerCase()))];
    for (const a of list) {
      const evm = evmScreen([a]).reason, full = fullListed(a).reason;
      if (evm === "listed" || full === "listed") return { verdict: "listed", address: a, publishDate, fetchedAt };
      if (evm === "unavailable" || full === "unavailable") return { verdict: "unavailable", why: "a list did not answer" };
    }
    const blocked = blockedAmong(list);
    if (blocked) return { verdict: "blocked", address: blocked, publishDate, fetchedAt };
    return { verdict: "clear", publishDate, fetchedAt };
  }
  /** Both lists' fetch times and publication dates in one string: it moves when either list is refreshed. */
  function listsMark() {
    const part = (read) => { try { const a = read(); return `${a?.fetchedAt ?? ""}@${a?.publishDate ?? ""}`; } catch { return "unread"; } };
    return `${part(evmAge)}|${part(fullAge)}`;
  }
  return { screen, listsUnavailable, listsMark };
}

/**
 * THE RE-SCREEN, run after each list refresh: the stored paying addresses of
 * purchases already credited are screened again. A hit freezes the whole key
 * (src/credits.js walletTopup.freezeListed) and records ONE `blocked-credit`
 * event per key and listed wallet, carrying the unspent credit THAT wallet's
 * payments still fund on the key (never the key's whole wallet-bought
 * balance, and never the same cents twice), due for report 10 business days
 * from the list's publication date. Nothing is credited, repaid or moved by
 * it. Answers { screened, hits, events }.
 *   rows()            credited purchase rows ({ id, keyId, payer, payers, tx, tokenLabel })
 *   fundedKeys({ fresh })  (fresh: read again, never a kept copy) src/credits.js walletTopup.fundedKeys ({ keyId, bySession: { purchase id: unspent cents } })
 *   freeze(keyId), recordSanctions(ev), mark(id, patch)
 */
export async function rescreenWalletFundedKeys({ rows, screen, fundedKeys, freeze, recordSanctions, mark = async () => {}, log = console.warn, now = () => Date.now() } = {}) {
  const first = screen([]);
  if (first.verdict === "unavailable") return { screened: 0, hits: 0, events: 0, skipped: "lists unavailable" };
  const credited = await rows();
  let hits = 0, screened = 0, events = 0;
  // The key a purchase's credit is on now (a balance can be combined into
  // another since: src/credits-combine.js), else the one it was bought on.
  const holderOf = (keys, row) => keys.find((k) => Object.hasOwn(k.bySession || {}, row.id) || (Array.isArray(k.sessions) && k.sessions.includes(row.id)))?.keyId || row.keyId;
  let funded = null;
  // key and listed address -> the rows that wallet paid on that key
  const groups = new Map();
  for (const row of credited) {
    if (row.listedAt) continue;
    screened++;
    const v = screen(Array.isArray(row.payers) && row.payers.length ? row.payers : [row.payer]);
    if (v.verdict !== "listed") continue;
    hits++;
    const address = v.address || row.payer;
    funded ||= await fundedKeys();
    const keyId = holderOf(funded, row);
    const k = `${keyId}|${address}`;
    const g = groups.get(k) || { keyId, address, publishDate: v.publishDate || null, rows: [] };
    g.rows.push(row);
    groups.set(k, g);
  }
  if (!groups.size) return { screened, hits, events };
  for (const g of groups.values()) {
    try { if (await freeze(g.keyId) === false) throw new Error("no key was frozen"); } catch (e) { log(`[credits-purchase] re-screen: key ${g.keyId} could not be frozen (${String(e?.message || e).slice(0, 80)}); tried again at the next refresh`); continue; }
    // Read after the freeze, when the credit can no longer move or be spent
    // by a new call: each purchase's unspent share, on whichever key holds it.
    let cents;
    try { const keys = await fundedKeys({ fresh: true }); cents = g.rows.reduce((a, r) => a + keys.reduce((n, k) => n + (Number(k.bySession?.[r.id]) || 0), 0), 0); }
    catch (e) { log(`[credits-purchase] re-screen: the credit on key ${g.keyId} could not be read (${String(e?.message || e).slice(0, 80)}); it is frozen, and recorded at the next refresh`); continue; }
    try {
      await recordSanctions({ kind: "blocked-credit", address: g.address, rail: "mpp-tempo", network: "tempo", amountUsd: cents / 100, asset: g.rows[0].tokenLabel || null, route: "/api/credits/purchases", listPublishDate: g.publishDate, via: "credits-purchase-rescreen", paymentRef: g.rows[0].tx, dueFrom: Date.parse(String(g.publishDate || "")) || null, detail: `credits purchase${g.rows.length > 1 ? "s" : ""} ${g.rows.map((r) => r.id).join(", ").slice(0, 300)}: the paying wallet was listed after the credit; key ${g.keyId} frozen, the unspent credit its payments fund is held` });
      events++;
    } catch { /* the freeze stands; the next refresh records it */ continue; }
    for (const r of g.rows) await mark(r.id, { listedAt: now(), listPublishDate: g.publishDate });
  }
  return { screened, hits, events };
}
