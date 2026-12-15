// The pages whose own URL is a bearer link (a paid report, a shared answer, a
// receipt, a signed alert or manage link, a checkout return, a signed
// low-balance or job-notice stop link, a credits sign-in link) and the operator
// pages. Read by the analytics shell (src/ledger-chrome.js: no counter tag on
// these pages) and by the security headers (src/security-headers.js: these
// pages send no referrer, so the next page's document.referrer never carries
// their address). assets/js/ga-loader.js and assets/js/posthog-loader.js carry
// the same pattern, character for character (scripts/test-ga-snippet.js).
// Case-insensitive: the router matches paths in any case, so /R/<id> is the
// same bearer page as /r/<id>.
export const BEARER_PAGE_PATH = /^\/(r|m|reports\/public|answers|alerts(?=\/)|followups|credits\/thanks|credits\/low-balance|credits\/account\/verify|notify\/stop|monitors\/manage|monitors\/thanks|digest|__operator)(\/|$)/i;
