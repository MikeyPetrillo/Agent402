// The CDN's cookieless page-speed beacon (Cloudflare Web Analytics), served
// by our own pages with the site token, never injected at the edge (the
// edge's automatic injection would reach every visitor, Europe included).
//
// The switch is the token: CF_WEB_ANALYTICS_TOKEN set to a site token turns it
// on. Unset, or anything that is not a site token (32 hex characters, or the
// same in UUID form), is off: no loader on any page, no beacon host in any
// policy, no /privacy sentence. The token is public once a page carries it,
// but it is still never logged; a malformed one is named as malformed only.
//
// Who loads it: the pages carry one first-party loader for everyone (a page
// may be kept in the CDN's cache and handed to any visitor, so the page itself
// never varies by country). The loader decides in the browser, the way the
// analytics consent module does (assets/js/analytics-consent.js): a European
// or missing time zone, Global Privacy Control, or a stored "No thanks" loads
// nothing; any other visitor asks GET /api/consent-region (never cached) and
// the beacon loads only when that answer names a country outside the region
// whose visitors are asked first (src/consent-region.js: the EU, the EEA, the
// UK, Switzerland and their territories). A country the CDN could not name,
// and no country at all, load nothing (cdnRumServedTo). A bearer-link or
// operator page carries no loader (src/ledger-chrome.js cdnRumSnippet).
import { consentRegionFor } from "./consent-region.js";

export const CDN_RUM_ENV = "CF_WEB_ANALYTICS_TOKEN";
// A site token as the dashboard issues it: 32 lowercase hex characters, or
// the same 128 bits written as a UUID. Nothing longer is read at all.
export const CDN_RUM_TOKEN_RE = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const MAX_TOKEN_CHARS = 64;

let warned = false;
/** The configured site token, or "" when the switch is off or the value is not a token. */
export function cdnRumToken(env = process.env) {
  const raw = env?.[CDN_RUM_ENV];
  if (typeof raw !== "string" || raw === "") return "";
  const v = raw.length <= MAX_TOKEN_CHARS ? raw.trim().toLowerCase() : "";
  if (CDN_RUM_TOKEN_RE.test(v)) return v;
  if (!warned && env === process.env) {
    warned = true;
    console.warn(`[cdn-rum] ${CDN_RUM_ENV} is set but is not a site token; the page-speed beacon stays off`);
  }
  return "";
}

/** Whether the page-speed beacon is on (a valid site token is set). */
export const cdnRumOn = (env = process.env) => cdnRumToken(env) !== "";

/** The day /dpa's sub-processor table gained the beacon's row (src/trust-page.js):
 *  the page's "last updated" date while the beacon is on, the way a switched
 *  addition moves it (src/form-inbox-copy.js withFormInboxDate). */
export const CDN_RUM_DPA_DATE = "2026-12-15";
const DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** `html` with its "last updated" date moved to CDN_RUM_DPA_DATE while the
 *  beacon is on and that date is later than the printed one (never ahead of today). */
export function withPageSpeedDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  if (!cdnRumOn(env)) return String(html);
  return String(html).replace(DATE_LINE, (m, own) => `last updated ${CDN_RUM_DPA_DATE > own && CDN_RUM_DPA_DATE <= today ? CDN_RUM_DPA_DATE : own}.`);
}

/**
 * Whether a visitor whose request carried this CDN country header may load
 * the beacon: a named country outside the asked-first region only.
 */
export function cdnRumServedTo(country) {
  const r = consentRegionFor(country);
  return r.source === "country" && r.asksFirst === false;
}
