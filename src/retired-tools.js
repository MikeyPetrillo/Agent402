// Retired catalog routes answer 410 Gone, naming the replacement.
//
// A retired tool used to answer the generic 404 the unknown-/api handler
// serves for guessed slugs. Third-party indexes and probes keep a route long
// after we retire it (the Bazaar carries a row until it ages out, census
// crawlers grade what the Bazaar once listed), and a 404 reads to them as a
// broken seller: "no 402, no envelope, no challenge" is the verdict one census
// mailed us on 2026-09-22 for a route retired two days earlier. A 410 says
// "gone on purpose", which is the truth, and carries the replacement so a
// buyer holding the old route can move in one step. The retired pairwise
// converters already answer this way (server.js, RETIRED_CONVERT_API_RE);
// this registry covers every other retirement.
//
// Two rules, both checked at boot by assertRetiredRegistryConsistent: a slug
// listed here must NOT be live in the catalog (a restored tool must leave
// this list, or its route would be shadowed), and a named replacement MUST be
// live (a 410 that points at another 404 is worse than no pointer).
//
// A third rule is checked in CI (scripts/test-retired-routes.js against
// scripts/published-slugs.json): every route we ever published is live,
// listed only with a key, or listed here. Retiring a route without an entry
// here fails that test.

import { stockQuoteEnabled } from "./tools/stock-provider.js";
import { kalshiToolsEnabled } from "./kalshi-switch.js";

const STOCK_ON = stockQuoteEnabled();
const KALSHI_ON = kalshiToolsEnabled();

/** Tools: /api/<slug>. `replacement` is a live catalog slug or null; an
 *  optional `note` (one sentence, plain text) is added to the 410's hint when
 *  a live tool answers a narrower question than the retired route did. */
export const RETIRED_TOOLS = Object.freeze({
  // 2026-12-01: the preview chat route, whose one model its provider withdrew.
  // The standard chat route answers the same request shape on current models.
  "v1-chat-ox": { retiredAt: "2026-12-01", replacement: "v1-chat", route: "/v1/ox/chat/completions" },
  // 2026-11-23: code execution is no longer offered.
  "code-run": { retiredAt: "2026-11-23", replacement: null, note: "Code execution is no longer offered." },
  "code-run-pro": { retiredAt: "2026-11-23", replacement: null, note: "Code execution is no longer offered." },
  // A replacement is named only when it answers the SAME question as the
  // retired route (the same quantity for the same subject, possibly over a
  // stated narrower range). A tool that answers a neighboring question is not
  // one: that route retires with no pointer.
  //
  // 2026-11-23: routes with no or near-no use whose source reads are not
  // kept. The two day-walk SQL routes ran onchain-sql's own query over more
  // days per call, so onchain-sql is named; fred-release-observations read
  // every series of one release, and us-macro-series reads one of them by ID.
  // Every other route here answers a question no live tool answers (raw
  // Solana RPC, X post counts and trends, Farcaster,
  // the crypto options book, Solana swap routing and token profiles, image
  // judgment, FRED search, metadata and the release calendar, crypto
  // headlines, avatar lookup), so it names none.
  "solana-rpc": { retiredAt: "2026-11-23", replacement: null, note: "Nothing live serves raw Solana JSON-RPC; the sol-token tools read Solana token prices, pairs and risk facts." },
  "onchain-sql-week": { retiredAt: "2026-11-23", replacement: "onchain-sql" },
  "onchain-sql-range": { retiredAt: "2026-11-23", replacement: "onchain-sql" },
  "x-post-counts": { retiredAt: "2026-11-23", replacement: null, note: "x-search-recent returns the matching posts from the last 7 days, not counts by period." },
  "x-trends": { retiredAt: "2026-11-23", replacement: null },
  ...Object.fromEntries([
    "fc-cast-search", "fc-cast-metrics", "fc-channel-feed", "farcaster-profile", "fc-trending", "fc-user-casts",
    "fc-cast", "fc-cast-replies", "fc-channel", "fc-user-search", "farcaster-by-address",
  ].map((s) => [s, { retiredAt: "2026-11-23", replacement: null }])),
  "options-summary": { retiredAt: "2026-11-23", replacement: null },
  "crypto-options-chain": { retiredAt: "2026-11-23", replacement: null },
  "options-ticker": { retiredAt: "2026-11-23", replacement: null },
  "sol-swap-quote": { retiredAt: "2026-11-23", replacement: null },
  "sol-token-lookup": { retiredAt: "2026-11-23", replacement: null, note: "sol-token-search resolves a mint, ticker or name to its Solana pairs; sol-price reads a mint's USD price." },
  "judge-vision": { retiredAt: "2026-11-23", replacement: null, route: "/v1/judge/vision" },
  "judge-locate": { retiredAt: "2026-11-23", replacement: null, route: "/v1/judge/locate" },
  // judge is listed only while a judgment backend is configured, so the
  // pointer to it rides in the note rather than as the replacement.
  "judge-long": { retiredAt: "2026-11-23", replacement: null, route: "/v1/judge/long", note: "POST /v1/judge asks the same typed questions of a shorter document." },
  "fred-release-calendar": { retiredAt: "2026-11-23", replacement: null },
  "fred-search": { retiredAt: "2026-11-23", replacement: null, note: "us-macro-series reads a series' observations when you already hold its ID." },
  "fred-series-info": { retiredAt: "2026-11-23", replacement: null, note: "us-macro-series reads a series' observations by ID; nothing live returns its metadata." },
  "fred-release-observations": { retiredAt: "2026-11-23", replacement: "us-macro-series" },
  // 2026-11-24: renamed so the route carries no third party's mark; the same
  // inputs and answer at the new route.
  "fred-series": { retiredAt: "2026-11-24", replacement: "us-macro-series" },
  "crypto-news": { retiredAt: "2026-11-23", replacement: null, note: "search-news answers a news search for any query." },
  "gravatar-check": { retiredAt: "2026-11-23", replacement: null },
  // 2026-11-22: the market tick read (GET /api/market/tick, published under the
  // segment "market"). It had no source of its own: each coin figure was
  // crypto-price's answer, which reads up to 25 coins in one call.
  market: { retiredAt: "2026-11-22", replacement: "crypto-price" },
  // 2026-11-17: the three open-map geocoding tools. geocode took a street
  // address; place-lookup finds places (cities, towns, regions), and answers
  // a street address found: false, so it is not a replacement. Nothing live
  // turns coordinates into a postal address or searches points of interest.
  geocode: { retiredAt: "2026-11-17", replacement: null },
  "reverse-geocode": { retiredAt: "2026-11-17", replacement: null },
  "place-search": { retiredAt: "2026-11-17", replacement: null },
  // 2026-11-17: the three second-provider search tools; the first-party
  // search, answer and extract tools serve the same questions.
  "exa-search": { retiredAt: "2026-11-17", replacement: "search" },
  "exa-answer": { retiredAt: "2026-11-17", replacement: "answer" },
  "exa-contents": { retiredAt: "2026-11-17", replacement: "extract" },
  // 2026-11-16: the routes that read an open DeFi analytics source, and the
  // spot exchange order book. The DEX volume ranking ranked DEXes across every
  // chain over periods up to all time; dex-volume-board ranks one network's
  // DEXes over 24 hours from its top pools, a narrower question, so the route
  // names none and its `note` (read in the 410's hint) says what is live. The stablecoin list ranked every
  // peg by circulating supply, per chain; the depeg watch carries no supply
  // figure and covers USD pegs only, so it is not a replacement. Locked
  // value (by protocol, chain or rollup), pool yields and their history,
  // protocol fees, supply history, on-chain options volume and a spot order
  // book have none: the market-cap screens, lending rates and the perpetual
  // book answer different questions, so those routes name no replacement.
  "defi-yields": { retiredAt: "2026-11-16", replacement: null },
  "defi-yield-history": { retiredAt: "2026-11-16", replacement: null },
  "defi-protocols": { retiredAt: "2026-11-16", replacement: null },
  "defi-protocol": { retiredAt: "2026-11-16", replacement: null },
  "defi-chains": { retiredAt: "2026-11-16", replacement: null },
  "defi-chain-tvl-history": { retiredAt: "2026-11-16", replacement: null },
  "stablecoins": { retiredAt: "2026-11-16", replacement: null },
  "stablecoin-supply-history": { retiredAt: "2026-11-16", replacement: null },
  "defi-fees": { retiredAt: "2026-11-16", replacement: null },
  "defi-dex-volume": { retiredAt: "2026-11-16", replacement: null, note: "dex-volume-board ranks one network's DEXes by their share of 24h volume across its top pools; nothing live ranks DEXes across every chain or over 7 days or longer." },
  "defi-tvl": { retiredAt: "2026-11-16", replacement: null },
  "dex-top-pools": { retiredAt: "2026-11-16", replacement: null },
  "l2-tvl": { retiredAt: "2026-11-16", replacement: null },
  "options-volume": { retiredAt: "2026-11-16", replacement: null },
  "crypto-orderbook": { retiredAt: "2026-11-16", replacement: null },
  // 2026-09-24: the Polymarket tools. The nearest live question is a Kalshi
  // read; a Kalshi market is a different venue, so each names the closest tool,
  // only while it is listed (KALSHI_TOOLS=on, src/kalshi-switch.js).
  "polymarket-search": { retiredAt: "2026-09-24", replacement: KALSHI_ON ? "kalshi-markets" : null },
  "polymarket-market": { retiredAt: "2026-09-24", replacement: KALSHI_ON ? "kalshi-event" : null },
  "polymarket-orderbook": { retiredAt: "2026-09-24", replacement: KALSHI_ON ? "kalshi-markets" : null },
  "polymarket-price-history": { retiredAt: "2026-09-24", replacement: KALSHI_ON ? "kalshi-live-data" : null },
  // 2026-09-22: the paid explorer upstream these five bought per call was
  // removed. Where another live tool answers the nearest question it is named;
  // no live EVM tool ranks a token's holders, so token-holders names none.
  "contract-inspect": { retiredAt: "2026-09-22", replacement: "contract-source" },
  "address-profile": { retiredAt: "2026-09-22", replacement: "wallet-balance" },
  "token-info": { retiredAt: "2026-09-22", replacement: "token-metadata" },
  "token-holders": { retiredAt: "2026-09-22", replacement: null },
  "tx-inspect": { retiredAt: "2026-09-22", replacement: "tx-receipt" },
  // 2026-09-20: equities moved onto a licensed feed that serves none of these.
  // (Its pointer, the crypto options chain, retired on 2026-11-23.)
  "options-chain": { retiredAt: "2026-09-20", replacement: null },
  // The replacement is named only while it is listed (an active stock
  // provider, src/tools/stock-provider.js).
  "premarket-quote": { retiredAt: "2026-09-20", replacement: STOCK_ON ? "stock-quote" : null },
  "stock-dividends": { retiredAt: "2026-09-20", replacement: null },
  "earnings-calendar": { retiredAt: "2026-09-20", replacement: null },
  "dividend-calendar": { retiredAt: "2026-09-20", replacement: null },
  // 2026-11-21: the whole upstream id list, paged, with nothing computed
  // here; coin-search resolves a name or ticker to its ids.
  "coins-list": { retiredAt: "2026-11-21", replacement: "coin-search" },
  // 2026-12-01: each served one of the upstream's id lists with nothing
  // computed here. rwa-markets finds an asset by name or symbol (`q`) and
  // answers a computed board; rwa-issuer finds an issuer by `name`.
  "rwa-list": { retiredAt: "2026-12-01", replacement: "rwa-markets" },
  "rwa-issuers": { retiredAt: "2026-12-01", replacement: "rwa-issuer" },
  // 2026-09-11: a composite that never sold; the company-dossier pack runs the
  // same five calls.
  "research-company": { retiredAt: "2026-09-11", replacement: "skill-company-dossier" },
  // 2026-09-03: outbound messaging, withdrawn the day it shipped.
  "email-send": { retiredAt: "2026-09-03", replacement: null },
  "sms-send": { retiredAt: "2026-09-03", replacement: null },
  "voice-call": { retiredAt: "2026-09-03", replacement: null },
  // 2026-08-26: the upstream went key-only.
  "price-pyth": { retiredAt: "2026-08-26", replacement: "price-coingecko" },
  // 2026-08-25: the free-tier retirement (zero external use in 30 days).
  "calendar-diff": { retiredAt: "2026-08-25", replacement: "business-days" },
  "case-convert": { retiredAt: "2026-08-25", replacement: null },
  "char-frequency": { retiredAt: "2026-08-25", replacement: null },
  "cron-explain": { retiredAt: "2026-08-25", replacement: "cron-next" },
  "jaccard-similarity": { retiredAt: "2026-08-25", replacement: null },
  "lorem-ipsum": { retiredAt: "2026-08-25", replacement: null },
  "slug-generate": { retiredAt: "2026-08-25", replacement: "slugify" },
  "string-similarity": { retiredAt: "2026-08-25", replacement: null },
  "text-similarity": { retiredAt: "2026-08-25", replacement: null },
  "word-frequency": { retiredAt: "2026-08-25", replacement: null },
  "word-wrap": { retiredAt: "2026-08-25", replacement: null },
  "workday-count": { retiredAt: "2026-08-25", replacement: "business-days" },
  // The same cut emptied the encoding, math, string and color kits.
  "color-convert": { retiredAt: "2026-08-25", replacement: "color" },
  "xml-validate": { retiredAt: "2026-08-25", replacement: "xml-to-json" },
  ...Object.fromEntries([
    "base-detect", "binary-text", "braille-convert", "color-blindness", "color-contrast", "color-name",
    "color-palette", "combinatorics", "constant-compare", "group-by", "hkdf-expand", "ipv6-expand",
    "json-to-xml", "matrix-multiply", "mod-arithmetic", "nato-phonetic", "pbkdf2", "phone-format",
    "prime-factorize", "punycode-convert", "scrypt-derive", "soundex", "uuid-v5",
  ].map((s) => [s, { retiredAt: "2026-08-25", replacement: null }])),
  // 2026-08-19: the upstream removed the endpoint.
  "nft-sales": { retiredAt: "2026-08-19", replacement: null },
  // 2026-06-12: the spreadsheet parser dependency was removed.
  "xlsx-to-csv": { retiredAt: "2026-06-12", replacement: null },
  "xlsx-to-json": { retiredAt: "2026-06-12", replacement: null },
});

/** The retired tools served outside /api, by their whole path: an entry's
 *  `route` is where its 410 answers instead of /api/<slug>. */
export const RETIRED_ROUTE_SLUGS = Object.freeze(Object.fromEntries(
  Object.entries(RETIRED_TOOLS).filter(([, e]) => e.route).map(([slug, e]) => [e.route.toLowerCase(), slug]),
));

/** Skill packs: /api/skill/<slug>. The catalog slug is `skill-<slug>`. */
export const RETIRED_PACKS = Object.freeze({
  // 2026-11-24: renamed with its one tool (fred-series is us-macro-series).
  "fred-snapshot": { retiredAt: "2026-11-24", replacement: "skill-macro-snapshot" },
  "market-open": { retiredAt: "2026-09-20", replacement: null },
  "agent-outreach": { retiredAt: "2026-09-03", replacement: null },
  ...Object.fromEntries([
    "a11y-audit", "content-clean", "content-quality", "csv-profile", "data-convert", "data-interchange",
    "finance-calc", "identity-mint", "investment-decision", "jwt-forensics", "meeting-scheduler", "rag-prep",
    "regex-test", "retirement-planning", "savings-goal", "validator-suite", "webhook-debug", "xml-json",
  ].map((s) => [s, { retiredAt: "2026-08-25", replacement: null }])),
  // 2026-07-06: packs that wrapped one tool, withdrawn two days after launch.
  // Where that one tool is live it is named.
  "checksum-suite": { retiredAt: "2026-07-06", replacement: "checksum" },
  "hash-verify": { retiredAt: "2026-07-06", replacement: "checksum" },
  "lorem-gen": { retiredAt: "2026-07-06", replacement: "lorem" },
  "password-audit": { retiredAt: "2026-07-06", replacement: "password-strength" },
  "qr-gen": { retiredAt: "2026-07-06", replacement: "qr" },
  "semver-check": { retiredAt: "2026-07-06", replacement: "semver" },
  "text-transform": { retiredAt: "2026-07-06", replacement: "case" },
  "uuid-suite": { retiredAt: "2026-07-06", replacement: "uuid" },
  "color-palette": { retiredAt: "2026-07-06", replacement: null },
  "date-math": { retiredAt: "2026-07-06", replacement: null },
  "encoding-suite": { retiredAt: "2026-07-06", replacement: null },
  "math-suite": { retiredAt: "2026-07-06", replacement: null },
});

/** Docs pages (/docs/<Slug>) whose wiki page was removed with the product it
 *  described: a 410 with the date, never the not-found page, so an index or
 *  a link elsewhere reads "gone on purpose". `replacement` is a live docs
 *  slug or null. A slug here must not be a wiki page again
 *  (scripts/test-retired-hrefs.js). */
export const RETIRED_DOCS = Object.freeze({
  // 2026-11-23: with code-run and code-run-pro.
  "Code-Execution": { retiredAt: "2026-11-23", replacement: null, note: "Code execution is no longer offered." },
});

/** The retired docs entry a /docs slug names, in any case, or null. */
export function retiredDocFor(slug) {
  const s = String(slug || "");
  if (!/^[A-Za-z0-9-]{1,80}$/.test(s)) return null;
  const key = Object.keys(RETIRED_DOCS).find((k) => k.toLowerCase() === s.toLowerCase());
  return key ? { kind: "doc", slug: key, ...RETIRED_DOCS[key] } : null;
}

/** The pairwise convert-<from>-to-<to> routes (server.js, RETIRED_CONVERT_API_RE)
 *  were retired into POST /api/unit-convert on this date. */
export const RETIRED_CONVERTERS_AT = "2026-07-13";

/** The retirement headers every 410 for a retired route carries, so a client
 *  or monitor reads "retired" from the headers alone: `Sunset` (RFC 8594) is
 *  the retirement date as an HTTP-date, and `Link rel="successor-version"`
 *  names the replacement's absolute URL when there is one. A bare 410 says
 *  only "gone"; these say since when and where to go. */
export function retirementHeaders(retiredAt, successorUrl = null) {
  const headers = {};
  const t = Date.parse(`${retiredAt}T00:00:00Z`);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(retiredAt || "")) && Number.isFinite(t)) headers.Sunset = new Date(t).toUTCString();
  if (successorUrl) headers.Link = `<${successorUrl}>; rel="successor-version"`;
  return headers;
}

/** `s` without its trailing slashes, read from the end in one pass (a
 *  regex anchored at the end backtracks on a long run of interior slashes). */
function trimTrailingSlashes(s) {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47) end -= 1;
  return s.slice(0, end);
}

/** The retired entry a request path names, or null. Reads the first path
 *  segment after /api/ (or /api/skill/), so a trailing segment or query does
 *  not turn a retired route back into a 404. */
export function retiredEntryFor(path) {
  // A retired route outside /api (the /v1 judge previews) is matched whole,
  // a trailing slash and the case aside.
  const whole = trimTrailingSlashes(String(path || "").split("?")[0]).toLowerCase();
  if (Object.hasOwn(RETIRED_ROUTE_SLUGS, whole)) {
    const slug = RETIRED_ROUTE_SLUGS[whole];
    return { kind: "tool", slug, ...RETIRED_TOOLS[slug] };
  }
  const m = /^\/api\/(skill\/)?([a-z0-9-]+)/i.exec(String(path || ""));
  if (!m) return null;
  const slug = m[2].toLowerCase();
  if (m[1]) return Object.hasOwn(RETIRED_PACKS, slug) ? { kind: "pack", slug, ...RETIRED_PACKS[slug] } : null;
  return Object.hasOwn(RETIRED_TOOLS, slug) ? { kind: "tool", slug, ...RETIRED_TOOLS[slug] } : null;
}

/** The retired entry a catalog SLUG names (the MCP connector's catalog.call
 *  takes slugs, not paths), or null: `skill-<pack>` reads as a pack, any other
 *  slug as a tool. `route` is the path the HTTP 410 answers on, so a hit counts
 *  against the same route either way. */
export function retiredEntryForSlug(slug) {
  const s = String(slug || "").toLowerCase();
  if (!/^[a-z0-9-]{1,80}$/.test(s)) return null;
  const pack = /^skill-(.+)$/.exec(s);
  if (pack && Object.hasOwn(RETIRED_PACKS, pack[1])) return { kind: "pack", slug: pack[1], route: `/api/skill/${pack[1]}`, ...RETIRED_PACKS[pack[1]] };
  if (Object.hasOwn(RETIRED_TOOLS, s)) return { kind: "tool", slug: s, route: RETIRED_TOOLS[s].route || `/api/${s}`, ...RETIRED_TOOLS[s] };
  return null;
}

/**
 * The live tools a 410 or 404 suggests, by meaning rather than word overlap
 * (at most `k`, each { slug, route, price, name }):
 *   - a retired route with a live replacement: the replacement first, then
 *     matched tools in the replacement's category;
 *   - a retired route with none: only the live tools its note names (a
 *     hyphenated slug in the note's text, in its order), never a matched
 *     word, since the retirement already says nothing live answers it;
 *   - an unknown path (`gone` null): the matches, held to the category of the
 *     best one, so a shared word never pulls in an unrelated tool.
 * `defs` is the live catalog's definitions; `matches` the word matches for
 * the path, best first (each with a `slug`).
 */
export function goneSuggestions({ gone, defs, matches = [], k = 3 }) {
  const bySlug = new Map();
  for (const d of defs || []) if (d?.slug && !bySlug.has(d.slug)) bySlug.set(d.slug, d);
  const shape = (d) => ({ slug: d.slug, route: d.route, price: d.price, name: d.name });
  const live = (xs) => xs.map((m) => bySlug.get(m?.slug)).filter(Boolean);
  const take = (list) => {
    const seen = new Set();
    const out = [];
    for (const d of list) { if (seen.has(d.slug)) continue; seen.add(d.slug); out.push(shape(d)); if (out.length >= k) break; }
    return out;
  };
  if (gone) {
    const rep = gone.replacement ? bySlug.get(gone.replacement) : null;
    if (rep) return take([rep, ...live(matches).filter((d) => d.category === rep.category)]);
    const named = String(gone.note || "").toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)+/g) || [];
    return take(named.map((s) => bySlug.get(s)).filter(Boolean));
  }
  const found = live(matches);
  if (!found.length) return [];
  return take(found.filter((d) => d.category === found[0].category));
}

/** Boot guard. `liveSlugs` is the set of catalog slugs (packs as `skill-<slug>`). */
export function assertRetiredRegistryConsistent(liveSlugs) {
  const live = liveSlugs instanceof Set ? liveSlugs : new Set(liveSlugs || []);
  for (const [slug, e] of Object.entries(RETIRED_TOOLS)) {
    if (live.has(slug)) throw new Error(`retired-tools: "${slug}" is listed as retired but is live in the catalog; remove it from RETIRED_TOOLS`);
    if (e.replacement && !live.has(e.replacement)) throw new Error(`retired-tools: "${slug}" names replacement "${e.replacement}", which is not a live catalog slug`);
  }
  for (const [slug, e] of Object.entries(RETIRED_PACKS)) {
    if (live.has(`skill-${slug}`)) throw new Error(`retired-tools: pack "${slug}" is listed as retired but is live in the catalog; remove it from RETIRED_PACKS`);
    if (e.replacement && !live.has(e.replacement)) throw new Error(`retired-tools: pack "${slug}" names replacement "${e.replacement}", which is not a live catalog slug`);
  }
  return true;
}
