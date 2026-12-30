// The pages whose own URL is a bearer link (a paid report, a shared answer, a
// receipt, a signed alert or manage link, a checkout return, a signed
// low-balance or job-notice stop link, a credits sign-in link) and the operator
// pages. Read by the analytics shell (src/ledger-chrome.js: no Google tag and
// no page-speed beacon on these pages) and by the security headers
// (src/security-headers.js: these pages send no referrer, so the next page's
// document.referrer never carries their address). The first-party page
// counter (posthogSnippet) does load on these pages; its loader
// (assets/js/posthog-loader.js) cuts every address it sends there to the
// section, sends no page title and no error event from them, and records no
// session. assets/js/ga-loader.js, assets/js/posthog-loader.js and
// assets/js/cdn-rum-loader.js carry the same pattern, character for character
// (scripts/test-ga-snippet.js).
// Case-insensitive: the router matches paths in any case, so /R/<id> is the
// same bearer page as /r/<id>.
export const BEARER_PAGE_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|newsletter(?=\/)|marketplace\/seller-weekly-note(?=\/)|monitors\/manage|monitors\/thanks|sell\/manage|digest|__operator)(\/|$)/i;
// The pages whose query string carries a credential (a checkout session id on
// the credits account's top-up return, the sign-in state and checkout session
// on the connector's consent pages). The counters already send no query
// string but utm_*, and the page counter's loader sends no error event and no
// page title from these pages (assets/js/posthog-loader.js QUERY_BEARER_PATH,
// kept identical by scripts/test-analytics-privacy.js); the CDN's page-speed
// beacon reads the address itself, so
// it is left off these pages whatever their query (src/ledger-chrome.js
// cdnRumSnippet, src/security-headers.js cdnBeaconAllowed, and
// assets/js/cdn-rum-loader.js, which also loads nothing on any page whose
// address has a query string or a fragment). Not in BEARER_PAGE_PATH: that
// list also sets no-referrer, under which a browser without Sec-Fetch-Site
// sends Origin: null on these pages' same-origin form posts.
export const QUERY_BEARER_PAGE_PATH = /^\/(credits\/account|oauth\/consent)(\/|$)/i;
/** True for a page the page-speed beacon never runs on (by its path alone). */
export const beaconRefusedPath = (path) => BEARER_PAGE_PATH.test(String(path || "")) || QUERY_BEARER_PAGE_PATH.test(String(path || ""));
