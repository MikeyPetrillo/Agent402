// The report and monitor storefront pages, and the free page per ticker and
// fund manager with its limiter.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import { humanReportsPage } from "../human-reports-page.js";
import { monitorThanksPage, monitorsPage } from "../monitors-page.js";
import { dossierPage, fundPage, hubPage, insiderPage, isSeededTicker, loadTeaser, normalizeManagerSlug, normalizeTicker, seededManager } from "../programmatic-pages.js";
import { createLimiter as createRateLimiter } from "../rate-limit.js";

export function registerEntityPages(app, ctx) {
const { BASE_URL, _mppSubs, clientIp } = ctx;
// @inline-begin
// The storefront PAGES are always served (they are linked from the nav and
// footer on every page); the Stripe-backed routes behind them (/api/buy,
// /api/subscribe, /api/r/:id, confirm/manage) mount only with
// STRIPE_SECRET_KEY. Without it a buy click gets a clear 503 from the API.
app.get("/reports", (_req, res) => res.set("Cache-Control", "public, max-age=120").type("html").send(humanReportsPage(BASE_URL)));
// `?product=&target=` PREFILLS the form (the deep link a delivered report and a
// delivery email carry, so the upgrade survives an email client with no JS).
// Prefill only: it fills a field in, it never creates a Stripe session, and the
// prefilled variant is not cached (it carries someone's target).
app.get("/monitors", (req, res) => {
  const product = String(req.query.product || "").slice(0, 64);
  const target = String(req.query.target || "").slice(0, 200);
  const prefill = product ? { product, target } : null;
  res.set("Cache-Control", prefill ? "no-store" : "public, max-age=120").type("html").send(monitorsPage(BASE_URL, prefill, { wallet: Boolean(_mppSubs) }));
});
app.get("/monitors/thanks", (req, res) => res.set("Cache-Control", "no-store").set("X-Robots-Tag", "noindex, nofollow").type("html").send(monitorThanksPage(String(req.query.session || ""), BASE_URL)));
// Programmatic SEO landing pages for the SEC-filing products: one free,
// crawlable page per ticker (insider / dossier) and per 13F manager (fund),
// each showing real filing data and converting to the paid report. Only the
// curated seed list is advertised (sitemap + hubs); an off-list slug renders
// when it genuinely resolves on EDGAR and 404s when it does not. Cost control
// lives in src/programmatic-pages.js (bounded cache, negative cache, EDGAR
// concurrency gate, per-page deadline); the per-IP limiter is the same
// sessionReadLimiter the other unauthenticated read routes use.
// Its OWN bucket, not sessionReadLimiter's: that one guards the Stripe-reading
// routes a paying buyer polls (/api/r/:id), and a crawler walking a few hundred
// free SEO pages must never be able to starve a checkout. The real cost bound
// for these pages is the EDGAR concurrency gate plus the 12-hour cache, so this
// limit only has to stop the absurd case.
// Generous on purpose: these are cheap cached HTML renders and a legitimate
// full-sitemap crawl is ~250 requests in one burst. The UPSTREAM bound is the
// EDGAR gate inside programmatic-pages.js (2 concurrent, queue of 8, 12-hour
// cache), not this limit, which only stops the absurd case.
// Sized so ONE legitimate full-sitemap crawl (253 pages, cold, 2 units each)
// fits comfortably, while a 50 rps spray trips within seconds. The upstream
// bound is the EDGAR gate, not this.
const programmaticLimiter = createRateLimiter("programmatic-pages", { perMin: 1200, perHour: 12000 });
// A 429 to a search-engine crawler costs us the page in the index, which is the
// whole point of these URLs, so the limiter answers 429 only with `Retry-After`
// (crawlers back off and return rather than dropping the URL), and a request the
// cache can already serve never spends budget - see `_pgLimited(req, res, free)`
// below, where the page builders report whether they touched EDGAR at all.
// PEEK, never spend: a page served from cache costs nothing upstream, so a
// crawler walking the whole sitemap must not be throttled for it. Budget is
// spent only by a build that actually reaches EDGAR (`_pgSpend` below).
const _pgLimited = (req, res) => {
  if (!programmaticLimiter.peek(clientIp(req)).limited) return false;
  res.set("Retry-After", "30");
  res.status(429).type("text").send("Too many requests, retry shortly");
  return true;
};
// Every request spends 1 (a cached hit still re-renders the page synchronously),
// and a build that reached EDGAR spends a larger amount, so the budget tracks
// real cost rather than only upstream calls.
const _pgSpend = (req, n = 1) => { try { for (let i = 0; i < n; i++) programmaticLimiter.check(clientIp(req)); } catch { /* limiter never breaks a page */ } };
// `next()` on an unresolvable slug falls through to the branded shell 404 at
// the bottom of this file - one 404 page for the whole site.
async function _programmaticEntity(req, res, next, kind) {
  if (_pgLimited(req, res)) return;
  const isFund = kind === "fund";
  const raw = isFund ? String(req.params.manager || "") : String(req.params.ticker || "");
  const slug = isFund ? normalizeManagerSlug(raw) : normalizeTicker(raw);
  if (!slug) return next();
  // One page per entity, one URL per page: /reports/insider/aapl redirects to
  // the canonical /reports/insider/AAPL rather than rendering a second copy.
  if (raw !== slug) return res.redirect(301, `/reports/${kind}/${encodeURIComponent(slug)}`);
  const seeded = isFund ? Boolean(seededManager(slug)) : isSeededTicker(slug);
  let r;
  try { r = await loadTeaser(kind, slug, { seeded }); }
  catch { r = seeded ? { status: "degraded" } : { status: "missing" }; }
  _pgSpend(req, r.cached ? 1 : 2);  // a cached render is cheap, an EDGAR build is not
  if (r.status === "missing") return next();
  const degraded = r.status === "degraded";
  // A degraded page states no numbers; keep it out of the index rather than let
  // a bad minute be what a crawler records for this entity.
  if (degraded) res.set("X-Robots-Tag", "noindex");
  const html = isFund
    ? fundPage({ slug, data: r.data || null, baseUrl: BASE_URL, degraded })
    : kind === "insider"
      ? insiderPage({ ticker: slug, data: r.data || null, baseUrl: BASE_URL, degraded })
      : dossierPage({ ticker: slug, data: r.data || null, baseUrl: BASE_URL, degraded });
  res.set("Cache-Control", degraded ? "public, max-age=60" : "public, max-age=900").type("html").send(html);
}
app.get("/reports/insider", (req, res) => { if (_pgLimited(req, res)) return; res.set("Cache-Control", "public, max-age=600").type("html").send(hubPage({ kind: "insider", baseUrl: BASE_URL })); });
app.get("/reports/fund", (req, res) => { if (_pgLimited(req, res)) return; res.set("Cache-Control", "public, max-age=600").type("html").send(hubPage({ kind: "fund", baseUrl: BASE_URL })); });
app.get("/reports/dossier", (req, res) => { if (_pgLimited(req, res)) return; res.set("Cache-Control", "public, max-age=600").type("html").send(hubPage({ kind: "dossier", baseUrl: BASE_URL })); });
app.get("/reports/insider/:ticker", (req, res, next) => { _programmaticEntity(req, res, next, "insider").catch(next); });
app.get("/reports/fund/:manager", (req, res, next) => { _programmaticEntity(req, res, next, "fund").catch(next); });
app.get("/reports/dossier/:ticker", (req, res, next) => { _programmaticEntity(req, res, next, "dossier").catch(next); });
// @inline-end
}
