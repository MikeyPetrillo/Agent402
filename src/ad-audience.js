// How many people read, search and buy here, as a seller who may place an ad is told
// it (/sell/ads and GET /api/seller-ads): four counts over the last
// AUDIENCE_DAYS whole UTC days, read in the background and served from memory.
//
//   pageViews                  the daily counter (recordPageViews, src/stats.js) of
//                              the browser's page view events, read at our own
//                              analytics relay (src/page-views.js). Until it
//                              holds the whole window, the dated figure of
//                              AD_PAGE_VIEWS (`source` "analytics") while that
//                              is valid; with none, the count from
//                              SEARCH_DAYS_MIN whole days
//   paidCalls, payingWallets   the sales ledger (outsideAudienceAsync,
//                              src/sales-ledger.js): our own wallets, probes
//                              and tests are marked there and left out
//   toolSearches               the daily counter (recordToolSearch, src/stats.js),
//                              a count per day and surface, shared by every
//                              container. No search, caller or address is kept
//
// A figure is given only when it was read and its records cover the whole
// window (the searches and page views: at least the last SEARCH_DAYS_MIN whole days, and as many
// as were counted, up to the window); otherwise it is absent, never zero and never an older one. Each
// carries its own days, what it holds and leaves out, and when it was read.
// None is a promise about an ad, and the texts say so (src/ad-audience-copy.js).
// Total requests are never published.
import { AI_CLASS_OF_KIND, aiAgentFor } from "./ai-agents.js";
import { OWN_UA, indexerFor, isCheckerUa } from "./traffic-classifier.js";
import { createLimiter } from "./rate-limit.js";
import { sellerAdsForSale, sellerAdsShown } from "./sponsored-switch.js";
import { countedViewer, pageViewsIn, startingPageViews } from "./page-views.js";
import { AUDIENCE_DAYS, SEARCH_DAYS_MIN, AUDIENCE_FIGURES, SEARCHES_PER_ADDRESS_HOUR, VIEWS_PER_ADDRESS_HOUR } from "./ad-audience-copy.js";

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
 *   readViewDays()            `{ [day]: { counting, views } }`; rejects when it cannot be read
 *   countSearch(surface), countViews(n), markCounting()   the counters
 */
export function createAdAudience({ readSales, salesSince, readSearchDays, readViewDays = async () => ({}), countSearch, countViews = () => {}, markCounting, env = process.env, now = () => Date.now(), log = console.warn, limiter = createLimiter("ad-audience-search", { perMin: SEARCHES_PER_ADDRESS_HOUR, perHour: SEARCHES_PER_ADDRESS_HOUR }), viewLimiter = createLimiter("ad-audience-view", { perMin: VIEWS_PER_ADDRESS_HOUR, perHour: VIEWS_PER_ADDRESS_HOUR }) }) {
  let figures = {}, heldAt = 0, reading = null;
  /** One answered search: counted while ads are shown, when it asked something and its caller is one we count. Never throws. */
  function note(surface, { query, ua, address }) {
    try {
      if (!sellerAdsShown(env) || !String(query ?? "").trim() || !countedSearcher(ua)) return;
      if (!limiter.check(address).limited) countSearch(surface);
    } catch { /* a count never fails a search */ }
  }
  /** One relayed analytics body, already answered: the page views it holds are counted while ads are shown. Never rejects. */
  async function noteViews(body, { ua, address, key, baseUrl }) {
    try {
      if (!sellerAdsShown(env) || !countedViewer(ua)) return;
      let n = 0;
      for (let left = await pageViewsIn(body, { key, baseUrl }); left > 0 && !viewLimiter.check(address).limited; left--) n++;
      if (n) countViews(n);
    } catch { /* a count never fails a relay */ }
  }
  /** The whole days counted without a gap up to `to`, from SEARCH_DAYS_MIN of them: `{ sum, since }`, else null. The day
   *  before the first must be counted too: the counter's first day is only part of one. */
  function counted(days, field, { from, to }) {
    let sum = 0, t = to;
    while (t > from && days[dayOf(t - DAY_MS)]?.counting && days[dayOf(t - 2 * DAY_MS)]?.counting) { t -= DAY_MS; sum += days[dayOf(t)][field]; }
    return to - t >= SEARCH_DAYS_MIN * DAY_MS ? { sum, since: t } : null;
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
        const own = counted(await readSearchDays(), "searches", { from, to });
        if (own) put("toolSearches", own.sum, own.since);
      })().catch(failed("tool searches")),
      (async () => {
        // The entered figure stays until our own count covers the same number of
        // days: a few days beside 30 would read as a fall in use.
        const start = startingPageViews(env, now());
        if (start) next.pageViews = { ...start, source: "analytics" };
        const own = counted(await readViewDays(), "views", { from, to });
        if (!own || (start && own.since > from)) return;
        put("pageViews", own.sum, own.since); next.pageViews.source = "own count";
      })().catch(failed("page views")),
    ]);
    figures = next; heldAt = now();
  }
  /** The background pass: marks the day as counted while ads are shown, and reads the figures while an ad is sold. */
  function refresh() {
    if (!sellerAdsShown(env)) { figures = {}; return Promise.resolve(); }
    return (reading ||= (async () => { markCounting(); if (sellerAdsForSale(env)) await read(); else figures = {}; })().finally(() => { reading = null; }));
  }
  /** The figures now held, by name; those missing were not read. Never reads anything. */
  const current = () => Object.fromEntries(AUDIENCE_FIGURES.filter((k) => figures[k] && now() - heldAt < KEEP_MS).map((k) => [k, { ...figures[k] }]));
  return { note, noteViews, refresh, current };
}
