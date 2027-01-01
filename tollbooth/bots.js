import { readsAsKey } from "./settings.js";

// Default set of AI / LLM crawler and agent user-agents to charge.
//
// Deliberately AI-focused: traditional search indexers (Googlebot, Bingbot,
// DuckDuckBot) are NOT here (GoogleOther, Google's fetcher for work outside
// Search, is), you almost always want classic SEO indexing to
// stay free. Override the whole list with `botUserAgents`, or supply your own
// `charge(req)` predicate for full control.
export const AI_BOTS = [
  "GPTBot", "OAI-SearchBot", "ChatGPT-User",
  "ClaudeBot", "Claude-Web", "anthropic-ai", "Claude-User",
  "PerplexityBot", "Perplexity-User",
  "CCBot", "Bytespider", "Google-Extended", "Amazonbot",
  "cohere-ai", "Meta-ExternalAgent", "Meta-ExternalFetcher",
  "Applebot-Extended", "Diffbot", "Omgilibot", "ImagesiftBot",
  "YouBot", "Timpibot", "DuckAssistBot", "PetalBot",
  "FriendlyCrawler", "AI2Bot", "Scrapy", "python-requests",
  "Claude-SearchBot", "MistralAI-User", "GoogleOther", "Google-CloudVertexBot",
  "GoogleAgent-Mariner", "cohere-training-data-crawler", "FirecrawlAgent",
  "PhindBot", "PanguBot", "img2dataset", "Webzio-Extended", "YandexAdditional",
  "bedrockbot", "iaskspider", "Andibot", "Kangaroo Bot", "python-httpx",
  // Meta's AI search indexer: "navigates the web to improve AI search result
  // quality for users" (a token of its own, beside Meta-ExternalAgent and
  // Meta-ExternalFetcher). Sends "meta-webindexer/1.1".
  // Source: https://developers.facebook.com/docs/sharing/webmasters/web-crawlers
  "meta-webindexer",
  // Exa's search indexer: "the web crawler that discovers and indexes public
  // web pages for Exa". Sends "Mozilla/5.0 (compatible; ExaSearchBot/1.0;
  // +https://crawler.exa.ai/)". Source: https://crawler.exa.ai/
  "ExaSearchBot",
];

// The same agents in three groups, by what each operator says its agent is
// for, so an owner can charge one kind and leave another free (the presets
// below). Every AI_BOTS entry is in exactly one group, and the three together
// are AI_BOTS (features.test.js holds both).
//
// (a) Training and bulk collection: crawlers whose operators state model
// training or dataset building, the robots.txt control tokens for that use,
// and bulk collection tools. An agent whose operator publishes no search or
// user-triggered purpose stays here.
export const AI_TRAINING_BOTS = [
  "GPTBot", "ClaudeBot", "Claude-Web", "anthropic-ai",
  "CCBot", "Bytespider", "Google-Extended", "Amazonbot",
  "cohere-ai", "cohere-training-data-crawler", "Meta-ExternalAgent",
  "Applebot-Extended", "Diffbot", "Omgilibot", "ImagesiftBot",
  "Timpibot", "PetalBot", "FriendlyCrawler", "AI2Bot",
  "GoogleOther", "Google-CloudVertexBot", "FirecrawlAgent",
  "PanguBot", "img2dataset", "Webzio-Extended", "YandexAdditional",
  "bedrockbot", "Kangaroo Bot", "Scrapy", "python-requests", "python-httpx",
];
// (b) AI search indexers: crawlers that build the index an AI search or
// answer product cites and links from.
export const AI_SEARCH_BOTS = [
  "OAI-SearchBot", "Claude-SearchBot", "PerplexityBot", "YouBot",
  "DuckAssistBot", "PhindBot", "iaskspider", "Andibot",
  "meta-webindexer", "ExaSearchBot",
];
// (c) User-triggered fetchers: one page fetched because a person asked an
// assistant or an agent about it.
export const AI_USER_FETCHERS = [
  "ChatGPT-User", "Claude-User", "Perplexity-User",
  "Meta-ExternalFetcher", "MistralAI-User", "GoogleAgent-Mariner",
];

/** The presets: which groups the user-agent list charges. `all` is the three
 *  groups together, the same agents as AI_BOTS. */
export const AGENT_PRESETS = Object.freeze({
  training: Object.freeze([...AI_TRAINING_BOTS]),
  "training+search": Object.freeze([...AI_TRAINING_BOTS, ...AI_SEARCH_BOTS]),
  all: Object.freeze([...AI_BOTS]),
});

/** The preset in force when none is set, in every build (and what `init`
 *  writes): training crawlers and AI search indexers pay, and an assistant
 *  fetching one page a person asked it for does not. */
export const DEFAULT_PRESET = "training+search";

/** A preset's name as the gate reads it; unset is DEFAULT_PRESET. */
export const presetName = (name) => String(name ?? "").trim().toLowerCase().replace(/\s+/g, "") || DEFAULT_PRESET;

/** The agents a preset charges. Unset means DEFAULT_PRESET. Throws on an unknown name. */
export function presetAgents(name) {
  const key = presetName(name);
  if (!Object.hasOwn(AGENT_PRESETS, key)) throw new TypeError(`preset (TOLLBOOTH_PRESET): the value set is not a preset. Use ${Object.keys(AGENT_PRESETS).join(", ")}.`);
  return AGENT_PRESETS[key];
}

/**
 * Build a fast case-insensitive substring matcher over a user-agent list.
 * @param {string[]} list
 * @returns {(userAgent?: string) => boolean}
 */
export function makeBotMatcher(list = AI_BOTS) {
  const needles = list.map((s) => s.toLowerCase());
  return (userAgent = "") => {
    const ua = String(userAgent).toLowerCase();
    if (!ua) return false;
    return needles.some((n) => ua.includes(n));
  };
}

/**
 * The same case-insensitive substring match, answering WHICH entry matched
 * (the first in list order) or null. Used for the per-agent counts.
 * @param {string[]} list
 * @returns {(userAgent?: string) => string | null}
 */
export function makeBotFinder(list = AI_BOTS) {
  const entries = list.map((s) => [String(s), String(s).toLowerCase()]);
  return (userAgent = "") => {
    const ua = String(userAgent).toLowerCase();
    if (!ua) return null;
    for (const [name, needle] of entries) if (ua.includes(needle)) return name;
    return null;
  };
}

// A user-agent token an operator names in a setting. Three characters at the
// least: a shorter one matches almost every user-agent, which on the free list
// would exempt nearly everyone and on the charge list charge nearly everyone.
const AGENT_TOKEN_MIN = 3;
const AGENT_TOKEN_MAX = 100;
const AGENT_LIST_MAX = 500;

/**
 * Read a list of user-agent tokens from a setting: an array, or a comma list
 * such as "GPTBot, ClaudeBot". Entries are trimmed, empty ones dropped and
 * repeats (case aside) kept once. Throws an Error naming the setting on an
 * entry that is not text, is shorter than 3 characters, longer than 100, or
 * holds a control character, and on more than 500 entries.
 * @param {string | string[] | null | undefined} value
 * @param {string} [label] the setting's name, for the error
 * @returns {string[]}
 */
export function parseAgentList(value, label = "agent list") {
  if (value == null || value === "") return [];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = [];
  const seen = new Set();
  let at = 0;
  for (const entry of raw) {
    at++;
    if (typeof entry !== "string") throw new TypeError(`${label}: every entry is a user-agent token (text), got ${typeof entry}`);
    const token = entry.trim();
    if (!token) continue;
    if (token.length < AGENT_TOKEN_MIN) throw new TypeError(`${label}: entry ${at} is too short. A token is matched anywhere in the User-Agent, so it needs at least ${AGENT_TOKEN_MIN} characters.`);
    if (token.length > AGENT_TOKEN_MAX || /[\u0000-\u001f\u007f]/.test(token)) throw new TypeError(`${label}: an entry is longer than ${AGENT_TOKEN_MAX} characters or holds a control character`);
    const key = token.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(token);
  }
  if (out.length > AGENT_LIST_MAX) throw new TypeError(`${label}: at most ${AGENT_LIST_MAX} entries`);
  return out;
}

// User-agents people's browsers send. A charge token found in any of them
// would charge people, so it is refused (parseChargeList).
const BROWSER_UAS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 OPR/127.0.0.0",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:146.0) Gecko/20100101 Firefox/146.0",
  "Mozilla/5.0 (Windows NT 10.0; WOW64; Trident/7.0; rv:11.0) like Gecko",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Vivaldi/7.7",
  "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0",
  "Mozilla/5.0 (X11; CrOS x86_64 14541.0.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPad; CPU OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/143.0.0.0 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) FxiOS/146.0 Mobile/15E148 Safari/605.1.15",
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 Instagram 400.0.0.0 [FBAN/FBIOS;FBAV/500.0.0.0]",
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 16; Pixel 10 Build/BP3A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Linux; Android 16; SAMSUNG SM-S938B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (Android 16; Mobile; rv:146.0) Gecko/146.0 Firefox/146.0",
  "Mozilla/5.0 (Linux; Android 13; en-US) AppleWebKit/537.36 (KHTML, like Gecko) UCBrowser/13.4 Mobile Safari/537.36",
].map((ua) => ua.toLowerCase());

/** A list of agents to charge: parseAgentList, and no token that is part of a
 *  common browser's User-Agent ("Mozilla", "Chrome"), which would charge
 *  people. With `knownFree: false`, no token either that a search engine, a
 *  link preview or a monitor sends ("bot"): the owner confirms those first. */
export function parseChargeList(value, label = "chargeAgents (TOLLBOOTH_CHARGE_AGENTS)", { knownFree = true } = {}) {
  const list = parseAgentList(value, label);
  // The entry is named by its place in the list, never by its text.
  for (const [at, token] of list.entries()) {
    if (BROWSER_UAS.some((ua) => ua.includes(token.toLowerCase()))) throw new TypeError(`${label}: entry ${at + 1} is part of the User-Agent people's browsers send, so it would charge people. Name the crawler itself, for example SomeBot.`);
  }
  if (!knownFree) for (const [at, token] of list.entries()) {
    const hits = knownFreeHits(token);
    if (hits) throw new TypeError(`${label}: entry ${at + 1} charges ${hits}, which read free. A search engine that is charged can drop the site from its results. Name the crawler you mean, for example SomeBot. To charge them on purpose, set TOLLBOOTH_CHARGE_KNOWN_FREE=true (chargeKnownFree: true).`);
  }
  return list;
}

/**
 * Who the user-agent list charges, from the settings: `charged` is the base
 * list plus `chargeAgents`; `free` is `freeAgents`. The base list is
 * `botUserAgents` when the caller gives one, else the `preset`'s agents
 * (unset: DEFAULT_PRESET). A request whose User-Agent
 * matches a free entry is not charged, whatever else it matches: free wins
 * over charge.
 * @returns {{ charged: string[], free: string[] }}
 */
export function resolveAgentLists({ botUserAgents, preset, chargeAgents, chargeKnownFree = false, freeAgents } = {}) {
  const add = parseChargeList(chargeAgents, undefined, { knownFree: Boolean(chargeKnownFree) });
  if (Array.isArray(botUserAgents)) parseChargeList(botUserAgents, "botUserAgents");
  const free = parseAgentList(freeAgents, "freeAgents (TOLLBOOTH_FREE_AGENTS)");
  const base = Array.isArray(botUserAgents) ? botUserAgents : [...presetAgents(preset)];
  const have = new Set(base.map((s) => String(s).toLowerCase()));
  return { charged: [...base, ...add.filter((t) => !have.has(t.toLowerCase()))], free };
}

/**
 * What an owner who chose no preset is told at start: the assistants the
 * default leaves free, by name, and the setting that charges them. Before
 * 0.15.0 they paid, so an update must not stop that income without a word
 * (nothing here can tell an update from a new install, so it says how it is).
 * "" once the owner has chosen: a preset, a list or a charge() of their own,
 * mode "all" (which charges everyone), or every assistant named in
 * chargeAgents or freeAgents.
 */
export function defaultPresetNotice({ botUserAgents, preset, mode, charge, lists }) {
  if (botUserAgents || String(preset ?? "").trim() || mode === "all" || typeof charge === "function") return "";
  const named = makeBotMatcher([...lists.charged, ...lists.free]);
  const left = AI_USER_FETCHERS.filter((a) => !named(a));
  if (!left.length) return "";
  // Under 400 characters: the dashboard cuts a longer notice.
  return `No preset is set, so assistants opening a page because a person asked read free: ${left.join(", ")}. To charge them, set TOLLBOOTH_PRESET=all (preset: "all" in code). To keep this and stop the notice, set TOLLBOOTH_PRESET=${DEFAULT_PRESET}.`;
}

// Whether a request path is one of the configured health paths, for the
// empty-User-Agent health-check exemption. Shared by the Node middleware
// (index.js) and the edge (edge.js). It reads the RAW path a router matches
// and compares it exactly, and one with a query is no health path: a router resolves no dot segment
// or percent escape the way a URL parser does, so a path holding "%" or a "."
// or ".." segment is never a health path, even when it normalizes to one.
export function isHealthPath(rawPath, healthSet) {
  if (!healthSet || !healthSet.size) return false;
  const path = plainPath(rawPath);
  return path !== null && healthSet.has(path);
}

/** The path of a request target that can only mean the file it names, or null.
 *  A site may choose its page by the query ("/robots.txt?p=1" is page 1 on
 *  many), and a server may read a "%" escape, a backslash, a ";", an "&", a
 *  "#", a "." or ".." segment or an empty one as part of another address. */
function plainPath(target) {
  const [path, ...query] = String(target == null ? "" : target).split("?");
  if (query.join("?") || !path.startsWith("/") || path.length > 2048 || !/^[!-~]+$/.test(path) || /[%\\;&#]/.test(path)) return null;
  const segs = path.split("/");
  return segs.some((seg, i) => seg === "." || seg === ".." || (seg === "" && i > 0 && i < segs.length - 1)) ? null : path;
}

// Some servers read "_" in a header's name as "-": each name in every spelling.
const spellings = (name) => name.split("-").reduce((all, part) => all.flatMap((a) => [`${a}-${part}`, `${a}_${part}`]), [""]).map((n) => n.slice(1)).filter((n, i, all) => all.indexOf(n) === i);
const METHOD_HEADERS = ["x-http-method-override", "x-http-method", "x-method-override"].flatMap(spellings);
const ADDRESS_HEADERS = ["x-original-url", "x-rewrite-url", "x-override-url"].flatMap(spellings);
const PROXY_NOTES = ["x-original-uri", "x-forwarded-uri"].flatMap(spellings);
/** Whether a request carries a header some servers follow in place of its own
 *  method or address. One that says the same as the request changes nothing: a
 *  proxy in front may add it to every request. Two of them are what a proxy
 *  notes down and no server is known to follow; there the same file under a
 *  folder ("/blog/robots.txt") is what a proxy that takes the folder off
 *  writes, and changes nothing either. */
export function asksForAnother(target, get) {
  if (METHOD_HEADERS.some((h) => { const v = String(get(h) || "").trim(); return v && !/^(get|head)$/i.test(v); })) return true;
  const says = (h) => String(get(h) || "").trim().replace(/^https?:\/\/[^/?#]*/i, "");
  const differs = (h) => { const v = says(h); return (v || String(get(h) || "").trim()) && v !== String(target); };
  const underFolder = (v) => plainPath(v) === v && plainPath(target) === target && v.endsWith(target) && !v.slice(0, -target.length).includes(".");
  return ADDRESS_HEADERS.some(differs) || PROXY_NOTES.some((h) => differs(h) && !underFolder(says(h)));
}

// ---- Known agents the gate leaves free, by what they are for ----
//
// None of these agents is on the charged list, so "bots" mode passes them, and
// "strict" mode leaves them free by these lists (unless the owner's charge
// list names one). The stats name them in groups of their own, in place of the
// unmatched list. A name is the client's own word: nothing here verifies that
// a request saying Googlebot comes from Google (REFERENCE.md says how to).
// An AI_BOTS entry is matched first (Applebot-Extended and GoogleOther are AI
// agents; Applebot and Googlebot are search engines).

/** Classic search engine crawlers: indexing a site so people can find it. */
export const SEARCH_ENGINE_BOTS = [
  "Googlebot", "Google-InspectionTool", "Storebot-Google", "AdsBot-Google", "Mediapartners-Google",
  "APIs-Google", "FeedFetcher-Google", "Google-Site-Verification",
  "bingbot", "BingPreview", "msnbot", "adidxbot", "MicrosoftPreview",
  "DuckDuckBot", "Bravebot", "YandexBot", "YandexImages", "YandexMobileBot", "Baiduspider", "Applebot",
  "Slurp", "Sogou", "SeznamBot", "Qwantbot", "Qwantify", "MojeekBot", "Yeti", "NaverBot",
  "ia_archiver", "archive.org_bot",
];
/** Link preview fetchers: one fetch of a page someone shared, to draw its card. */
export const LINK_PREVIEW_BOTS = [
  "facebookexternalhit", "Facebot", "Twitterbot", "Slackbot", "Slack-ImgProxy", "LinkedInBot",
  "Discordbot", "WhatsApp", "TelegramBot", "Pinterestbot", "Pinterest/", "redditbot",
  "SkypeUriPreview", "vkShare", "Embedly", "Iframely", "Mastodon", "Bluesky Cardyb",
  "Snap URL Preview", "Google-PageRenderer",
];
/** Uptime and performance monitors: a check that the site answers. */
export const MONITOR_BOTS = [
  "UptimeRobot", "Pingdom", "StatusCake", "Site24x7", "Better Uptime", "BetterStack",
  "Datadog", "NewRelicPinger", "GoogleStackdriverMonitoring", "Uptime-Kuma", "updown.io",
  "Checkly", "HetrixTools", "Chrome-Lighthouse", "GTmetrix", "Nagios", "Zabbix",
  "kube-probe", "ELB-HealthChecker", "GoogleHC", "Cloudflare-Healthchecks", "Cloudflare-Traffic-Manager",
];
/** The three groups by name, as the stats show them (`agents.known`). */
export const KNOWN_FREE_GROUPS = Object.freeze({
  search: Object.freeze([...SEARCH_ENGINE_BOTS]),
  preview: Object.freeze([...LINK_PREVIEW_BOTS]),
  monitor: Object.freeze([...MONITOR_BOTS]),
});

// What some of them send in full: a token can sit in the text around the name.
const KNOWN_FREE_UAS = [
  ["search", "Googlebot", "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"],
  ["search", "bingbot", "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)"],
  ["search", "DuckDuckBot", "DuckDuckBot/1.1; (+http://duckduckgo.com/duckduckbot.html)"],
  ["search", "YandexBot", "Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)"],
  ["search", "Applebot", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/13.1.1 Safari/605.1.15 (Applebot/0.1; +http://www.apple.com/go/applebot)"],
  ["search", "Baiduspider", "Mozilla/5.0 (compatible; Baiduspider/2.0; +http://www.baidu.com/search/spider.html)"],
  ["preview", "facebookexternalhit", "facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)"],
  ["preview", "Slackbot", "Slackbot-LinkExpanding 1.0 (+https://api.slack.com/robots)"],
  ["preview", "Twitterbot", "Twitterbot/1.0"],
  ["preview", "LinkedInBot", "LinkedInBot/1.0 (compatible; Mozilla/5.0; Apache-HttpClient +http://www.linkedin.com)"],
  ["preview", "Discordbot", "Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)"],
  ["preview", "TelegramBot", "TelegramBot (like TwitterBot)"],
  ["monitor", "UptimeRobot", "Mozilla/5.0+(compatible; UptimeRobot/2.0; http://www.uptimerobot.com/)"],
  ["monitor", "Pingdom", "Pingdom.com_bot_version_1.4_(http://www.pingdom.com/)"],
];
const GROUP_WORDS = { search: "search engines", preview: "link previews", monitor: "uptime monitors" };
/** Every known free agent as [group, name, user-agent]. */
const knownFreeSamples = () => [...KNOWN_FREE_UAS, ...Object.entries(KNOWN_FREE_GROUPS).flatMap(([group, list]) => list.filter((n) => !KNOWN_FREE_UAS.some(([, name]) => name === n)).map((n) => [group, n.replace(/\/$/, ""), n]))];
// The owner's own list as the start lines name it. An entry that reads as a key
// is not shown, and nor is a list that reads as a recovery phrase.
const ownNames = (list) => (readsAsKey(list.join(" ")) ? `${list.length} entries, not shown in case they are a recovery phrase` : someOf(list.map((n) => (readsAsKey(n) ? "one not shown, in case it is a key" : n)), 8));
const someOf = (list, most = 3) => (list.length > most ? `${list.slice(0, most).join(", ")} and ${list.length - most} more` : list.join(", "));
/** The known free agents a charge token would also charge, in words, or "". */
function knownFreeHits(token) {
  const t = token.toLowerCase(), hits = {};
  for (const [group, name, ua] of knownFreeSamples()) if (ua.toLowerCase().includes(t)) (hits[group] ||= []).push(name);
  return Object.entries(hits).map(([group, names]) => `${GROUP_WORDS[group]} (${someOf(names)})`).join(" and ");
}

/** What an owner is told whose own list (botUserAgents) charges some of them, or "". */
export function chargesKnownFreeNotice(list) {
  const hits = [...new Set((Array.isArray(list) ? list : []).map((t) => knownFreeHits(String(t))).filter(Boolean))].slice(0, 3).join("; ");
  return hits ? `botUserAgents charges ${hits}. A search engine that is charged can drop the site from its results.` : "";
}

/**
 * Which known free group a user-agent belongs to: `{ group, name }` (the
 * group's key and the list entry that matched) or null.
 * @returns {(userAgent?: string) => { group: "search" | "preview" | "monitor", name: string } | null}
 */
export function makeKnownFreeFinder() {
  const finders = Object.entries(KNOWN_FREE_GROUPS).map(([group, list]) => [group, makeBotFinder([...list])]);
  return (userAgent = "") => {
    for (const [group, find] of finders) {
      const name = find(userAgent);
      if (name) return { group, name: name.replace(/\/$/, "") };
    }
    return null;
  };
}

/**
 * Whether a request reads as a person's browser, for "strict" mode: a
 * browser's User-Agent (Mozilla, Opera Mini, or a text browser such as Lynx),
 * and one more sign a browser sends.
 *   a page: an Accept that names text/html
 *   anything a page loads (style sheets, images, scripts, fetch calls): the
 *   Sec-Fetch-* headers, which browsers set themselves on https and localhost
 *   where those are missing (a page on plain http, an older browser): an
 *   Accept for a style sheet or an image, or a Referer on this same site
 * A reading of headers, not proof: a bot can send every one of them.
 * @param {(name: string) => string | null | undefined} get reads a request header
 * @returns {boolean}
 */
export function looksLikeBrowser(get) {
  const h = (name) => String(get(name) ?? "");
  if (!/mozilla\/[45]\.0|^opera\/\d|^(lynx|links|elinks|w3m)\b/i.test(h("user-agent"))) return false;
  const accept = h("accept");
  if (/text\/html/i.test(accept)) return true;
  if (/^(cors|navigate|no-cors|same-origin|websocket)$/i.test(h("sec-fetch-mode")) || /^(cross-site|same-origin|same-site|none)$/i.test(h("sec-fetch-site"))) return true;
  if (/^\s*(text\/css|image\/)/i.test(accept)) return true;
  const referer = h("referer"), host = h("host").toLowerCase();
  if (!referer || !host) return false;
  try { return new URL(referer).host.toLowerCase() === host; } catch { return false; }
}

/**
 * Whether "strict" mode charges a request (the free lists, free paths and
 * health checks are read before this). An agent on the charge list pays,
 * whatever it looks like. Free: a browser; a search engine, link preview
 * fetcher or monitor; an AI agent the preset leaves free (an assistant
 * fetching a page a person asked for). Everything else pays.
 */
export function makeStrictRule({ charged, usesPreset }) {
  const isCharged = makeBotMatcher(charged);
  const isLeftFree = usesPreset ? makeBotMatcher(AI_BOTS) : () => false;
  const knownFree = makeKnownFreeFinder();
  return (get) => {
    const ua = String(get("user-agent") ?? "");
    if (isCharged(ua)) return true;
    if (knownFree(ua) || isLeftFree(ua)) return false;
    return !looksLikeBrowser(get);
  };
}

/** Who pays and who is free, in plain words: two phrases for the CLI's start
 *  lines. Every kind of client is put to the gate's own rule (`charges`, asked
 *  with a request's headers), so the lines say what the gate does. `agents` is
 *  a gate's { charged, free, preset }. */
export function whoIsWho({ agents, charges }) {
  const pays = [], free = [];
  const asks = (ua) => charges({ "user-agent": ua, accept: "*/*" });
  /** One kind: all of it on one side, or its members on the two. */
  const sort = (words, members) => {
    const [yes, no] = [members.filter(([, ua]) => asks(ua)), members.filter(([, ua]) => !asks(ua))].map((l) => [...new Set(l.map(([n]) => n))]);
    if (!no.length) pays.push(words);
    else if (!yes.length) free.push(words);
    else { pays.push(`some ${words} (${someOf(yes, 8)})`); free.push(`other ${words}`); }
  };
  const people = BROWSER_UAS.filter((ua) => charges({ "user-agent": ua, accept: "text/html" }));
  const everyone = people.length === BROWSER_UAS.length;
  if (everyone) pays.push("EVERY client, people included"); else free.push("people");
  if (people.length && !everyone) pays.push("SOME PEOPLE'S BROWSERS");
  const named = (list) => list.map((n) => [n, n]);
  const kinds = [...Object.keys(KNOWN_FREE_GROUPS).map((g) => [GROUP_WORDS[g], knownFreeSamples().filter(([group]) => group === g).map(([, n, ua]) => [n, ua])]),
    ["AI training crawlers", named(AI_TRAINING_BOTS)], ["AI search indexers", named(AI_SEARCH_BOTS)], ["assistants opening a page because a person asked", named(AI_USER_FETCHERS)]];
  for (const [words, members] of kinds) sort(words, members);
  if (everyone) { pays.length = 1; free.length = 0; } // but for the agents the owner exempts, named below
  // The owner's own names that are in none of these kinds.
  const known = makeBotMatcher([...AI_BOTS, ...KNOWN_FREE_GROUPS.search, ...KNOWN_FREE_GROUPS.preview, ...KNOWN_FREE_GROUPS.monitor]);
  const added = agents.charged.filter((a) => !known(a) && asks(a));
  if (added.length && !everyone) pays.push(`the agents you added (${ownNames(added)})`);
  if (agents.free.length) free.push(`the agents you named (${ownNames(agents.free)})`);
  if (!everyone) (asks("SomeOtherProgram/1.0") ? pays : free).push("any other client that is not a browser");
  if (!everyone && charges({ accept: "*/*" })) pays.push("a client that names no user agent");
  return { pays: pays.join(", ") || "nobody", free: free.join(", ") || "nobody" };
}

/** Who a mode charges, in the words of the start line. */
export function whoPays(mode) {
  if (mode === "all") return "EVERY client, people and search engines included";
  if (mode === "strict") return "AI bots and any other client that is not a browser (search engines, link previews and monitors are free)";
  return "AI bots";
}

// ---- Paths every client reads free (freePaths) ----
//
// The files a crawler reads to behave: robots.txt tells it what it may fetch,
// a sitemap what exists, /.well-known/ holds discovery documents, and many
// crawlers treat a 4xx on robots.txt as "no rules". A 402 there turns a polite
// crawler into one with no rules, so these are served free by default, in
// every mode, to every client.
export const DEFAULT_FREE_PATHS = Object.freeze([
  "/robots.txt", "/*sitemap*.xml", "/*sitemap*.xml.gz", "/sitemap.txt",
  "/sitemap/*.xml", "/sitemap/*.xml.gz", "/sitemaps/*.xml", "/sitemaps/*.xml.gz", "/.well-known/*",
  "/favicon.ico", "/ads.txt", "/app-ads.txt", "/security.txt", "/llms.txt", "/llms-full.txt",
]);
const FREE_PATH_MAX = 200;
const FREE_PATH_LIST_MAX = 100;

/**
 * Read the free-path list from a setting: an array, or a comma list such as
 * "/robots.txt,/feeds/*". `off` (or an empty array) means none; unset or
 * empty text means the default list. Each entry is a path that starts with "/". A "*" stands
 * for any run of characters inside one path segment; an entry ending in "/*"
 * covers everything under that folder. Throws an Error naming the setting on
 * an entry that is not a path, and on "/*" alone (that would free the whole
 * site: use observe mode for that).
 * @param {string | string[] | null | undefined} value
 * @param {string} [label]
 * @returns {string[]}
 */
export function parseFreePaths(value, label = "freePaths (TOLLBOOTH_FREE_PATHS)") {
  if (value === undefined || value === null) return [...DEFAULT_FREE_PATHS];
  if (typeof value === "string" && ["off", "none"].includes(value.trim().toLowerCase())) return [];
  // Set to nothing is not "none": it would charge a crawler for robots.txt.
  if (typeof value === "string" && !value.replace(/[\s,]/g, "")) return [...DEFAULT_FREE_PATHS];
  const raw = Array.isArray(value) ? value : String(value).split(",");
  const out = [];
  let at = 0;
  for (const entry of raw) {
    at++;
    if (typeof entry !== "string") throw new TypeError(`${label}: every entry is a path (text), got ${typeof entry}`);
    const p = entry.trim();
    if (!p) continue;
    if (!p.startsWith("/") || p.length > FREE_PATH_MAX || !/^[A-Za-z0-9._~\-/*]+$/.test(p)) throw new TypeError(`${label}: entry ${at} is not a path. An entry starts with "/" and holds letters, digits, ".", "_", "~", "-", "/" and "*".`);
    if (p.split("/").some((seg, i, all) => seg === "." || seg === ".." || (seg === "" && i > 0 && i < all.length - 1))) throw new TypeError(`${label}: entry ${at} is not a path the gate can match: no "." or ".." segment and no "//".`);
    if (/^\/\*+$/.test(p)) throw new TypeError(`${label}: entry ${at} would make every path free. To charge nothing, use observe mode.`);
    if (!out.includes(p)) out.push(p);
  }
  if (out.length > FREE_PATH_LIST_MAX) throw new TypeError(`${label}: at most ${FREE_PATH_LIST_MAX} entries`);
  return out;
}

/** The sitemaps a robots.txt names, as free paths: at most 20, each one exact
 *  path that ends .xml, .xml.gz or .txt and carries no query. Anything else on
 *  the line ("/?sitemap=1", a page) is left out, so the line cannot make a page
 *  free. */
export function sitemapPaths(robotsText) {
  const out = [];
  for (const line of String(robotsText || "").slice(0, 512 * 1024).split(/\r?\n|\r/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (!m) continue;
    let u;
    try { u = new URL(m[1]); } catch { continue; }
    if (!/^https?:$/.test(u.protocol) || u.search || !/\.(xml|xml\.gz|txt)$/i.test(u.pathname) || u.pathname.includes("*")) continue;
    try { for (const p of parseFreePaths([u.pathname], "robots.txt")) if (!out.includes(p)) out.push(p); } catch { continue; }
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Whether a raw request path is one of the free paths. Like isHealthPath, it
 * reads the path a router matches and refuses anything a site could answer with
 * another page: a query, and what plainPath() names. In a folder or a pattern,
 * a script's name (".php") is refused too: what follows it is the script's own.
 * @param {string[]} list entries from parseFreePaths
 * @returns {(rawPath: string) => boolean}
 */
export function makeFreePathMatcher(list = DEFAULT_FREE_PATHS) {
  const exact = new Set();
  const patterns = [];
  for (const entry of list) {
    if (!entry.includes("*")) { exact.add(entry); continue; }
    const under = entry.endsWith("/*");
    const body = under ? entry.slice(0, -2) : entry;
    const source = body.split("*").map((s) => s.replace(/[.\\+?^${}()|[\]]/g, "\\$&")).join("[^/]*");
    patterns.push(new RegExp(`^${source}${under ? "/.+" : ""}$`));
  }
  if (!exact.size && !patterns.length) return () => false;
  return (rawPath) => {
    const path = plainPath(rawPath);
    if (path === null) return false;
    if (exact.has(path)) return true;
    return !/\.(php\d?|phtml|phar|cgi|pl|aspx?|jspx?)(\/|$)/i.test(path) && patterns.some((re) => re.test(path));
  };
}
