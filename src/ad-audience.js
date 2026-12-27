// How many people search and buy here, as a seller who may place an ad is told
// it (/sell/ads and GET /api/seller-ads): three counts over the last
// AUDIENCE_DAYS whole UTC days, read in the background and served from memory.
//
//   paidCalls, payingWallets   the sales ledger (outsideAudienceAsync,
//                              src/sales-ledger.js): our own wallets, probes
//                              and tests are marked there and left out
//   toolSearches               the daily counter (recordToolSearch, src/stats.js),
//                              a count per day and surface, shared by every
//                              container. No search, caller or address is kept
//
// A figure is given only when it was read and its records cover the whole
// window (the searches: at least the last SEARCH_DAYS_MIN whole days, and as many
// as were counted, up to the window); otherwise it is absent, never zero and never an older one. Each
// carries its own days, what it holds and leaves out, and when it was read.
// None is a promise about an ad, and the texts say so (src/ad-audience-copy.js).
// Total requests are never published.
import { AI_CLASS_OF_KIND, aiAgentFor } from "./ai-agents.js";
import { OWN_UA, indexerFor, isCheckerUa } from "./traffic-classifier.js";
import { createLimiter } from "./rate-limit.js";
import { sellerAdsForSale, sellerAdsShown } from "./sponsored-switch.js";
import { AUDIENCE_DAYS, SEARCH_DAYS_MIN, AUDIENCE_FIGURES, SEARCHES_PER_ADDRESS_HOUR } from "./ad-audience-copy.js";

const DAY_MS = 86_400_000;
export const AUDIENCE_REFRESH_MS = 3_600_000;
/** A day is read once it has been over this long: every container's last counts of it have landed. */
const SETTLE_MS = 10 * 60_000;
/** Figures older than this are not served: the job that reads them has stopped. */
const KEEP_MS = 6 * 3_600_000;

const CRAWLER_UA = /bot(?![a-z])|crawl|spider|slurp|scan/i;
/**
 * May a search by this User-Agent be counted? Not one of our own tools, a
 * crawler, an index, a service checker or a scanner that says what it is. An
 * assistant that searches because a person asked it to is counted.
 */
export function countedSearcher(ua) {
  const s = typeof ua === "string" ? ua.slice(0, 512) : "";
  if (OWN_UA.test(s)) return false;
  const ai = aiAgentFor(s);
  if (ai) return AI_CLASS_OF_KIND[ai.kind] === "ai-agent";
  return !indexerFor(s) && !isCheckerUa(s) && !CRAWLER_UA.test(s);
}

const iso = (t) => new Date(t).toISOString(), dayOf = (t) => iso(t).slice(0, 10);
/** The last AUDIENCE_DAYS whole UTC days at `now`: `{ from, to }` in ms, `to` not included. */
export function audienceWindow(now) {
  const to = Math.floor((now - SETTLE_MS) / DAY_MS) * DAY_MS;
  return { from: to - AUDIENCE_DAYS * DAY_MS, to };
}

/**
 *   readSales({ from, to })   `{ calls, wallets }`; rejects when it cannot be read
 *   salesSince()              the first moment the ledger recorded a sale (ms), or null
 *   readSearchDays()          `{ [day]: { counting, searches } }`; rejects when it cannot be read
 *   countSearch(surface), markCounting()   the counter
 */
export function createAdAudience({ readSales, salesSince, readSearchDays, countSearch, markCounting, env = process.env, now = () => Date.now(), log = console.warn, limiter = createLimiter("ad-audience-search", { perMin: SEARCHES_PER_ADDRESS_HOUR, perHour: SEARCHES_PER_ADDRESS_HOUR }) }) {
  let figures = {}, reading = null;
  /** One answered search: counted while ads are shown, when it asked something and its caller is one we count. Never throws. */
  function note(surface, { query, ua, address }) {
    try {
      if (!sellerAdsShown(env) || !String(query ?? "").trim() || !countedSearcher(ua)) return;
      if (!limiter.check(address).limited) countSearch(surface);
    } catch { /* a count never fails a search */ }
  }
  async function read() {
    const { from, to } = audienceWindow(now()), next = {};
    const put = (key, count, since = from) => { if (Number.isSafeInteger(count) && count >= 0) next[key] = { count, days: Math.round((to - since) / DAY_MS), from: dayOf(since), to: dayOf(to - DAY_MS), readAt: iso(now()) }; };
    const failed = (what) => (e) => log(`[ad-audience] ${what} could not be read; not shown (${String(e?.message || e).slice(0, 120)})`);
    await Promise.all([
      (async () => {
        const since = await salesSince();
        if (!Number.isFinite(since) || since === null || since > from) return;
        const s = await readSales({ from, to });
        put("paidCalls", s.calls); put("payingWallets", s.wallets);
      })().catch(failed("paid calls")),
      (async () => {
        const days = await readSearchDays();
        // The whole days counted without a gap up to the window's end, from SEARCH_DAYS_MIN of them. The day
        // before the first must be counted too: the counter's first day is only part of one.
        let sum = 0, t = to;
        while (t > from && days[dayOf(t - DAY_MS)]?.counting && days[dayOf(t - 2 * DAY_MS)]?.counting) { t -= DAY_MS; sum += days[dayOf(t)].searches; }
        if (to - t >= SEARCH_DAYS_MIN * DAY_MS) put("toolSearches", sum, t);
      })().catch(failed("tool searches")),
    ]);
    figures = next;
  }
  /** The background pass: marks the day as counted while ads are shown, and reads the figures while an ad is sold. */
  function refresh() {
    if (!sellerAdsShown(env)) { figures = {}; return Promise.resolve(); }
    return (reading ||= (async () => { markCounting(); if (sellerAdsForSale(env)) await read(); else figures = {}; })().finally(() => { reading = null; }));
  }
  /** The figures now held, by name; those missing were not read. Never reads anything. */
  const current = () => Object.fromEntries(AUDIENCE_FIGURES.filter((k) => figures[k] && now() - Date.parse(figures[k].readAt) < KEEP_MS).map((k) => [k, { ...figures[k] }]));
  return { note, refresh, current };
}
