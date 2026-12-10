// Data sources this server does not read, serve or credit: each one's terms
// bar commercial use of its data, or passing it on, without written
// permission, and the tools that read one were rebuilt on cleared sources. No tracked file outside this
// list and its guard names one (scripts/test-barred-upstreams.js scans the
// shipped code, the ops scripts, the docs, the wiki and the package READMEs),
// so a read, a credit line or a description cannot bring one back.
//
// Dependency-free.

/** Each barred source: the name it goes by, the hosts it serves from (each
 *  host and every subdomain of it is barred) and why, in a few words. */
export const BARRED_UPSTREAMS = Object.freeze([
  Object.freeze({
    name: "GoPlus",
    // The name as a word, any case, with or without a space or dash inside.
    mention: "go[\\s_-]?plus",
    hosts: Object.freeze(["gopluslabs.io"]),
    reason: "its API license bars commercial use of its data without written permission",
    replacedBy: "src/tools/token-facts.js (token-safety, token-risk, token-risk-pro)",
  }),
  Object.freeze({
    name: "Jupiter token index",
    // The source as a source (its index, API, license, credit line or a
    // setting named for it). The bare word is a token's own name in the
    // examples and is not matched.
    mention: "powered[\\s_-]by[\\s_-]jupiter|jupiter(?:'s)?[\\s_-]?(?:api|index|audit|aggregator|token[\\s_-]index|license|lookup|search)|jupiter_[a-z0-9_]+",
    hosts: Object.freeze(["jup.ag"]),
    reason: "its API license bars passing on content obtained through the API and combining it with content from other sources",
    replacedBy: "src/tools/solana-pool-price.js and the chain reads in src/tools/solana-intel-kit.js (sol-token-safety, sol-token-search, sol-price, token-brief)",
  }),
  Object.freeze({
    name: "JAXA Himawari",
    // The agency or the satellite as a word, any case, also inside a model
    // id such as jma_jaxa_himawari.
    mention: "jaxa|himawari",
    hosts: Object.freeze(["jaxa.jp"]),
    reason: "its operator tags the Himawari radiation data Commercial Use Not Allowed and bars redistribution",
    replacedBy: "src/tools/satellite-sources.js (solar-history pins Open-Meteo's satellite API to the cleared EUMETSAT, DWD and NOAA sources)",
    // The Open-Meteo satellite models that serve it: never sent. The
    // satellite's sub-point longitude and visible disk let solar-history
    // tell a place only it covers.
    openMeteoModels: Object.freeze(["jma_jaxa_himawari", "jma_jaxa_mtg_fci"]),
    disk: Object.freeze({ subLon: 140.7, maxAngleDeg: 81 }),
  }),
]);

/** Every Open-Meteo model id that serves a barred source. */
export const BARRED_OPEN_METEO_MODELS = Object.freeze(BARRED_UPSTREAMS.flatMap((u) => u.openMeteoModels ?? []));

/** The visible disks of the barred satellite sources. */
export const BARRED_SATELLITE_DISKS = Object.freeze(BARRED_UPSTREAMS.filter((u) => u.disk).map((u) => u.disk));

/** Every barred host, lowercase. */
export const BARRED_UPSTREAM_HOSTS = Object.freeze(BARRED_UPSTREAMS.flatMap((u) => u.hosts.map((h) => h.toLowerCase())));

/** Is `url` (or a bare host) on a barred host or a subdomain of one? */
export function isBarredUpstream(url) {
  let host = String(url ?? "").trim().toLowerCase();
  try { if (/^[a-z][a-z0-9+.-]*:\/\//.test(host)) host = new URL(host).hostname; } catch { return false; }
  host = host.replace(/\.$/, "");
  return BARRED_UPSTREAM_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** `s` as literal text inside a RegExp: every metacharacter, the backslash
 *  included, is escaped. */
function literal(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** A pattern that finds a barred source in text: one of its hosts (any
 *  subdomain, each host read as literal text) or its name as a word (each
 *  `mention` is a pattern written in this file). The lists default to this
 *  file's own; a test passes its own. */
export function barredMentionPattern(hostList = BARRED_UPSTREAM_HOSTS, mentions = BARRED_UPSTREAMS.map((u) => u.mention)) {
  const hosts = hostList.map(literal);
  const names = [...mentions];
  return new RegExp(`(?:(?<![a-z0-9-])(?:[a-z0-9-]+\\.)*(?:${hosts.join("|")})(?![a-z0-9-]))|(?:(?<![a-z0-9])(?:${names.join("|")})(?![a-z0-9]))`, "i");
}
