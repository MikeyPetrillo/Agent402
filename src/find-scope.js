// What /api/find (src/find.js findTools) reads about a query's scope, beyond
// its words. Three narrow named lists, each with controls in
// scripts/test-find-scope.js that prove every other query is ranked and
// judged exactly as before. Deterministic, bounded patterns; no model, no
// network.
//
//  1. NOT_OFFERED_ASPECTS: a part of a task this catalog does not do yet.
//     A query that asks for several checks ("website review before launch:
//     accessibility, seo, page speed") was read as a miss whole because no tool
//     mentions the one word for the part we lack, and the right tools came back
//     marked weak beside a hint that none of them does the task. When the query
//     also names another check (`others`), the aspect's words are set aside, the
//     rest is ranked and judged as its own query, and the answer names the
//     missing part in `notOffered`. A query that asks for the aspect and no
//     other check is the capability gap of the same name (src/capability-gaps.js,
//     which /api/route and route-and-execute read too): a miss unless a row is
//     named for it, with the same `notOffered` note.
//
//  2. NOT_TYPOS: real words the one-letter typo fixer must leave alone. The
//     fixer replaces a word no tool mentions with the catalog word one edit
//     away, so "contrast" became "contract" and a color-contrast question
//     ranked the smart-contract tools.
//
//  3. Off-topic families on a website query: a short query about a website
//     or SEO that names no chain, payment or API-spec word ranks the
//     blockchain, wallet, payment and API-spec tools below every other row
//     ("website audit" listed the x402 and smart-contract audits beside the
//     page audits on the shared word "audit"). The rows stay; only the order
//     changes, and only for those families.

const TEXT_MAX = 500;
const norm = (s) => ` ${String(s ?? "").slice(0, TEXT_MAX).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()} `;

// Words that name no part of a task on their own: what is left of a query
// once an aspect is set aside must hold some other word to be a task of its own.
const GENERIC_WORDS = new Set([
  "check", "checks", "checker", "checking", "test", "tests", "tester", "testing", "audit", "audits", "auditor", "auditing",
  "review", "reviews", "reviewing", "scan", "scans", "scanner", "scanning", "report", "reports", "tool", "tools",
  "website", "websites", "site", "sites", "web", "page", "pages", "webpage", "webpages", "url", "urls", "app", "apps",
  "compliance", "compliant", "conformance", "issues", "issue", "problems", "errors", "fix", "fixes", "find", "run",
  "full", "quick", "free", "online", "api", "service", "level", "levels", "aa", "aaa", "standard", "standards",
  "is", "my", "our", "the", "a", "an", "of", "for", "on", "in", "to", "and", "or", "with", "this", "that", "it",
  "me", "please", "can", "you", "do", "does", "how", "what", "i", "we", "need", "want", "before", "after",
]);

/** Parts of a task the catalog does not do. `core` must appear for the aspect
 *  to be read at all; `with` words are set aside beside it (never alone);
 *  `say` is the plain sentence the answer carries. */
export const NOT_OFFERED_ASPECTS = Object.freeze([
  Object.freeze({
    id: "accessibility",
    core: /(?<= )(?:accessibility|a11y|wcag(?: [0-9]+(?: [0-9]+)?)?)(?= )/g,
    // "a11y" and "wcag" are the web's words alone. "accessibility" is read
    // only beside a web or check word, never beside a physical place
    // ("wheelchair accessibility of venues" is another question).
    strong: / (?:a11y|wcag)(?= )/,
    context: / (?:web|website|websites|site|sites|webpage|webpages|page|pages|app|apps|url|urls|html|pdf|pdfs|document|documents|audit|audits|check|checks|checker|test|tests|testing|scan|scanner|compliance|compliant|contrast|aria|screen readers?|ui|ux|frontend|seo|launch|lighthouse|ada)(?= )/,
    // A clear web word ("our office website") wins over a place word.
    web: / (?:web|website|websites|site|sites|webpage|webpages|page|pages|app|apps|url|urls|html|pdf|pdfs|ui|frontend)(?= )/,
    physical: / (?:wheelchair|wheelchairs|venue|venues|building|buildings|transit|station|stations|parking|hotel|hotels|restaurant|restaurants|ramp|ramps|elevator|elevators|airport|airports|campus|office|offices|bathroom|bathrooms|restroom|restrooms|park|parks|trail|trails|stadium|museum|museums)(?= )/,
    with: /(?<= )(?:accessible|inaccessible|(?:colou?r )?contrast(?: ratios?)?|aria(?: labels?| roles?)?|alt text|keyboard navigation|focus order|screen readers?|section 508)(?= )/g,
    // Another website check the query names beside it: only then is the
    // aspect one part of several.
    others: / (?:seo|speed|pagespeed|performance|lighthouse|vitals|links?|launch|meta|metadata|sitemap|robots|headers|security|ssl|tls|certificate|https|redirects?|canonical|uptime|dns|spf|dmarc|favicon)(?= )/,
    say: "No accessibility (WCAG) checker here. The rows cover the rest of the request.",
    sayAlone: "No accessibility (WCAG) checker here.",
    need: "accessibility (WCAG) check of a web page",
  }),
]);

/** Does the normalized text name the aspect's core word? */
const namesCore = (a, text) => { a.core.lastIndex = 0; const hit = a.core.test(text); a.core.lastIndex = 0; return hit; };
/** Does the normalized query ask for the aspect: its core word, read in a
 *  web or check context (or a word that is the web's alone), never beside a
 *  physical place? */
const asksFor = (a, text) => namesCore(a, text) && (a.web.test(text) || !a.physical.test(text)) && (a.strong.test(text) || a.context.test(text));

/** The aspects a query asks for, and the query with their words set aside.
 *  `restHasTask` is true only when the rest names another check of the
 *  aspect's own list and holds a word that is not generic. */
export function notOfferedIn(query) {
  let text = norm(query);
  const found = [];
  let others = false;
  for (const a of NOT_OFFERED_ASPECTS) {
    if (!asksFor(a, text)) continue;
    a.with.lastIndex = 0;
    text = ` ${text.replace(a.core, " ").replace(a.with, " ").replace(/ +/g, " ").trim()} `;
    if (a.others.test(text)) others = true;
    found.push(a);
  }
  if (!found.length) return null;
  const rest = text.trim();
  const restHasTask = others && rest.split(" ").some((w) => w && w.length > 1 && !GENERIC_WORDS.has(w));
  return { aspects: found, rest, restHasTask };
}

/** The capability-gap reading (src/capability-gaps.js): the query names the
 *  aspect and no other check beside it. `n` is the gap module's normalized
 *  text (lower case, single spaces, a space at each end). */
export function asksAspectAlone(id, n) {
  const a = NOT_OFFERED_ASPECTS.find((x) => x.id === id);
  if (!a || !asksFor(a, n)) return false;
  a.with.lastIndex = 0;
  const rest = ` ${n.replace(a.core, " ").replace(a.with, " ").replace(/ +/g, " ").trim()} `;
  return !a.others.test(rest);
}

/** A row named for the aspect (slug or name, normalized as above). */
export function namesAspect(id, n) {
  const a = NOT_OFFERED_ASPECTS.find((x) => x.id === id);
  return !!a && namesCore(a, n);
}

/** The answer's field for the aspects a query asked for. `outsideSellers`
 *  is the router's search for the part among indexed sellers: a link to
 *  look, not a claim that one sells it. */
export function notOfferedField(found, { alone = false, baseUrl = "" } = {}) {
  return found.aspects.map((a) => ({
    aspect: a.id, note: alone ? a.sayAlone : a.say, need: a.need,
    ...(baseUrl ? { outsideSellers: `${baseUrl}/api/route?q=${encodeURIComponent(a.need)}&include=external` } : {}),
  }));
}

/** The hint an answer that served the rest of the query carries. */
export function notOfferedHint(notOffered, how) {
  return `${notOffered.map((n) => n.note).join(" ")} To ask for ${notOffered.length > 1 ? "them" : "it"}: ${how}.`;
}

// Real words of six letters or more that sit one edit from a catalog word
// and must never be "corrected" into it.
export const NOT_TYPOS = Object.freeze(new Set([
  "contrast", // -> contract
  "contrasts", // -> contracts
]));

// A website or SEO question, asked in a few words: a pasted description
// says "the page" and "site" of other things, and names its own family anyway.
const WEB_SCOPE_MAX_WORDS = 16;
const WEB_SCOPE_RE = / (?:website|websites|site|sites|webpage|webpages|web page|web pages|landing page|homepage|home page|seo|page speed|pagespeed|lighthouse|core web vitals|broken links|meta tags|sitemap|before launch|launch check)(?= )/;
// Words that keep the other families in scope.
const OTHER_SCOPE_RE = / (?:x402|mpp|payment|payments|pay|paywall|paid|wallet|wallets|token|tokens|contract|contracts|smart|solidity|chain|onchain|blockchain|crypto|nft|nfts|defi|eth|ethereum|base|solana|usdc|api|apis|openapi|swagger|spec|specs|endpoint|endpoints|graphql|schema)(?= )/;
const OFF_WEB_CATEGORIES = new Set(["crypto", "token", "wallet", "payments", "exchange", "bridge"]);
const OFF_WEB_SLUG_WORDS = new Set(["x402", "contract", "solidity", "wallet", "token", "openapi", "nft", "defi", "mpp"]);

/** On a website query that names no chain, payment or API word: a function
 *  that reads 1 for a row of the off-topic families, else null. */
export function offWebScope(query) {
  const text = norm(query);
  if (text.trim().split(" ").length > WEB_SCOPE_MAX_WORDS || !WEB_SCOPE_RE.test(text) || OTHER_SCOPE_RE.test(text)) return null;
  return (t) => (OFF_WEB_CATEGORIES.has(String(t?.category || "")) || String(t?.slug || "").split("-").some((w) => OFF_WEB_SLUG_WORDS.has(w)) ? 1 : 0);
}
