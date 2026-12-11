// In-memory payment store: the last hour of events (for the live page and its
// replay) plus per-minute rollups for 24 hours of stats. Nothing persists; a
// restart backfills the hour from the chain.
const HOUR = 3600_000, DAY = 24 * HOUR;
const MAX_EVENTS = 30_000;

// A payer counts toward a seller's distinct payers only with at least this
// much paid to that seller in the window. The count alone never ranks a
// seller: fresh addresses are free to mint and a seller can pay its own
// address from many of them, so the "By payers" board is ordered by what the
// counted payers paid that seller, with the payer count shown beside it.
export const BUYER_MIN_USD = 0.001;

export function makeStore({ now = () => Date.now(), internalPayers = new Set() } = {}) {
  const events = [];            // oldest first
  const seen = new Set();       // tx:logIndex
  const minutes = new Map();    // minute -> { x402:{n,usd}, mpp:{n,usd}, sellers: Map(key->{n,usd,chain}) }
  const buyers = new Map();     // chain:payer -> last ts
  const sellerBuyers = new Map(); // seller key -> Map(payer -> [[minute, usd], ...]), for each seller's distinct buyers
  let sellerBuyerPairs = 0;
  const MAX_SELLER_BUYER_PAIRS = 200_000;
  const startedAt = now();

  function add(ev) {
    const id = `${ev.chain}:${ev.tx}:${ev.logIndex}`;
    if (seen.has(id)) return false;
    seen.add(id);
    ev.id = id;
    // Keep order by time: backfill arrives newest first beside live events,
    // so insert in place (binary search) rather than re-sort.
    if (!events.length || events[events.length - 1].ts <= ev.ts) events.push(ev);
    else {
      let lo = 0, hi = events.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (events[mid].ts <= ev.ts) lo = mid + 1; else hi = mid; }
      events.splice(lo, 0, ev);
    }
    const m = Math.floor(ev.ts / 60_000);
    const b = minutes.get(m) || { x402: { n: 0, usd: 0 }, mpp: { n: 0, usd: 0 }, sellers: new Map() };
    b[ev.chain].n++; b[ev.chain].usd += ev.amountUsd;
    const s = b.sellers.get(ev.seller.key) || { n: 0, usd: 0, chain: ev.chain };
    s.n++; s.usd += ev.amountUsd;
    b.sellers.set(ev.seller.key, s);
    minutes.set(m, b);
    const bk = `${ev.chain}:${ev.payer}`;
    buyers.set(bk, Math.max(buyers.get(bk) || 0, ev.ts));
    // Our own wallets (INTERNAL_PAYERS) are drawn as every payment is, and are
    // never a seller's buyer.
    if (!internalPayers.has(String(ev.payer || "").toLowerCase())) {
      let sb = sellerBuyers.get(ev.seller.key);
      if (!sb) { sb = new Map(); sellerBuyers.set(ev.seller.key, sb); }
      let paid = sb.get(ev.payer);
      if (paid === undefined) { paid = []; sb.set(ev.payer, paid); sellerBuyerPairs++; }
      const minute = Math.floor(ev.ts / 60_000), usd = Number(ev.amountUsd) || 0;
      const last = paid[paid.length - 1];
      if (last && last[0] === minute) last[1] += usd;
      else { paid.push([minute, usd]); paid.sort((a, b) => a[0] - b[0]); if (paid.length > 1440) paid.splice(0, paid.length - 1440); }
    }
    prune();
    return true;
  }

  function prune() {
    const t = now();
    while (events.length && (t - events[0].ts > HOUR || events.length > MAX_EVENTS)) seen.delete(events.shift().id);
    const cut = Math.floor((t - DAY) / 60_000);
    for (const m of minutes.keys()) if (m < cut) minutes.delete(m);
    if (buyers.size > 200_000) for (const [k, ts] of buyers) if (t - ts > DAY) buyers.delete(k);
    if (sellerBuyerPairs > MAX_SELLER_BUYER_PAIRS) dropOldSellerBuyers(t);
  }

  const lastPaidAt = (paid) => (paid.length ? (paid[paid.length - 1][0] + 1) * 60_000 : 0);

  // Past the bound, pairs older than a day go first; if that is not enough,
  // pairs older than an hour (the 24-hour buyer counts then read low, never high).
  function dropOldSellerBuyers(t) {
    for (const age of [DAY, HOUR]) {
      for (const [k, sb] of sellerBuyers) {
        for (const [p, paid] of sb) if (t - lastPaidAt(paid) > age) { sb.delete(p); sellerBuyerPairs--; }
        if (!sb.size) sellerBuyers.delete(k);
      }
      if (sellerBuyerPairs <= MAX_SELLER_BUYER_PAIRS) return;
    }
  }

  /** Stats for one scope ("x402", "mpp" or "all") over a window. */
  function window(scope, ms, sellerInfo, buyerCounts) {
    const t = now(), cut = Math.floor((t - ms) / 60_000);
    let n = 0, usd = 0;
    const bySeller = new Map();
    for (const [m, b] of minutes) {
      if (m < cut) continue;
      for (const c of ["x402", "mpp"]) if (scope === "all" || scope === c) { n += b[c].n; usd += b[c].usd; }
      for (const [k, s] of b.sellers) {
        if (scope !== "all" && s.chain !== scope) continue;
        const e = bySeller.get(k) || { n: 0, usd: 0 };
        e.n += s.n; e.usd += s.usd;
        bySeller.set(k, e);
      }
    }
    let unique = 0;
    for (const [k, ts] of buyers) if (t - ts <= ms && (scope === "all" || k.startsWith(scope + ":"))) unique++;
    const rows = [...bySeller.entries()].map(([k, v]) => { const b = buyerCounts.get(k); return [k, { ...v, buyers: b?.n || 0, buyersUsd: b?.usd || 0 }]; });
    const pick = (cmp) => [...rows].sort(cmp).slice(0, 8).map(([k, v]) => ({ ...sellerInfo(k), payments: v.n, usd: +v.usd.toFixed(4), buyers: v.buyers }));
    return {
      payments: n, usd: +usd.toFixed(4), buyers: unique,
      topSellers: pick((a, b) => b[1].usd - a[1].usd || b[1].n - a[1].n),
      topSellersByCalls: pick((a, b) => b[1].n - a[1].n || b[1].usd - a[1].usd),
      topSellersByBuyers: pick((a, b) => b[1].buyersUsd - a[1].buyersUsd || b[1].buyers - a[1].buyers || b[1].usd - a[1].usd),
    };
  }

  function perMinute(scope) {
    const t = now(), from = Math.floor(t / 60_000) - 5;
    let n = 0;
    for (const [m, b] of minutes) if (m >= from && m < Math.floor(t / 60_000)) for (const c of ["x402", "mpp"]) if (scope === "all" || scope === c) n += b[c].n;
    return +(n / 5).toFixed(1);
  }

  return {
    add,
    recent: (limit = 5000) => events.slice(-limit),
    stats(sellerInfo) {
      const out = { startedAt, coverage24hSince: Math.max(startedAt - HOUR, now() - DAY) };
      // Each seller's distinct buyers in the hour and the day, and what they
      // paid it, read in one pass: a payer counts with at least BUYER_MIN_USD
      // paid to that seller in the window. Minutes older than a day are
      // dropped as they are read.
      const t = now(), b1 = new Map(), b24 = new Map();
      const hourCut = Math.floor((t - HOUR) / 60_000), dayCut = Math.floor((t - DAY) / 60_000);
      for (const [k, sb] of sellerBuyers) {
        let h = 0, d = 0, paidH = 0, paidD = 0;
        for (const paid of sb.values()) {
          while (paid.length && paid[0][0] < dayCut) paid.shift();
          let usdH = 0, usdD = 0;
          for (const [m, usd] of paid) { usdD += usd; if (m >= hourCut) usdH += usd; }
          if (usdD >= BUYER_MIN_USD - 1e-12) { d++; paidD += usdD; }
          if (usdH >= BUYER_MIN_USD - 1e-12) { h++; paidH += usdH; }
        }
        if (h) b1.set(k, { n: h, usd: paidH }); if (d) b24.set(k, { n: d, usd: paidD });
      }
      for (const scope of ["all", "x402", "mpp"]) out[scope] = { perMinute: perMinute(scope), h1: window(scope, HOUR, sellerInfo, b1), h24: window(scope, DAY, sellerInfo, b24) };
      return out;
    },
    size: () => events.length,
  };
}
