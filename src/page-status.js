// What happened to one page a caller named, in one fixed word (`pageStatus`),
// and which of a page's images are photos of the page. Pure code, shared by
// page-images (src/tools/page-images.js), the skill packs built on it and the
// error fields every answer carries (src/tool-error-fields.js).
//
// PAGE STATUS. ok: the page was read. blocked: the site refused us (401 or
// 403, a bot challenge page, or its robots.txt). rate_limited: the site said
// to slow down (429, or a Retry-After on its answer). server_error: the site
// failed (5xx). not_found: 404 or 410. http_error: any other 4xx. timeout:
// the page did not load in time. dns: its host name does not resolve.
// unreachable: the connection was refused or reset. An error carries the word
// in `pageStatus`, never a silent empty list.
//
// PHOTOS. A page's images, judged one by one, with the reason each one left
// out is named in `skipped`: a tracking pixel (1 or 2 pixels, declared or
// decoded), a beacon (a .gif with a query or a pixel's file name, or a pixel
// endpoint's path), an image narrower than the caller's minWidth, a logo, icon
// or sprite (by its file name, alt text or class, or because it sits in the
// page's header or navigation), a banner (a wide, short tile in the header or
// navigation), and an image on a host that is neither the page's own site nor
// a host the page itself loads its pictures from. The page's own main picture
// (its og:image) is never a logo or a banner.
import { maxOf } from "./spread-safe.js";

export const PAGE_STATUSES = Object.freeze(["ok", "blocked", "rate_limited", "server_error", "not_found", "http_error", "timeout", "dns", "unreachable"]);
const STATUS_SET = new Set(PAGE_STATUSES);
export const isPageStatus = (v) => typeof v === "string" && STATUS_SET.has(v);

export const SKIP_REASONS = Object.freeze(["tracking_pixel", "beacon", "below_min_width", "logo", "banner", "off_host"]);

// A bot challenge the answer's own headers declare, never guessed from body
// text: a narrow named list of the edge services that say so in a header.
// Cloudflare sets cf-mitigated: challenge; Vercel's firewall sets
// x-vercel-mitigated: challenge; AWS WAF sets x-amzn-waf-action: challenge or
// captcha (that one answers 202, so an "ok" status can be a challenge too).
export const CHALLENGE_HEADERS = Object.freeze([
  ["cf-mitigated", /^challenge$/i],
  ["x-vercel-mitigated", /^challenge$/i],
  ["x-amzn-waf-action", /^(?:challenge|captcha)$/i],
]);
/** True when a response's headers declare a bot challenge. `get(name)` reads
 *  one header (a Fetch Headers' get, or a lower-cased record's lookup). */
export function challengeByHeaders(get) {
  if (typeof get !== "function") return false;
  return CHALLENGE_HEADERS.some(([name, re]) => {
    let v = null;
    try { v = get(name); } catch { v = null; }
    return typeof v === "string" && re.test(v.trim());
  });
}

// Why a site refused a page (pageStatus blocked), in one fixed word.
export const BLOCKED_REASONS = Object.freeze(["http_401", "http_403", "bot_check", "robots_txt"]);
/** The blocked reason an error carries: robots.txt, a bot check, else the HTTP status; null when it is not a block. */
export function blockedReasonOf(err) {
  if (err?.robotsDisallowed === true) return "robots_txt";
  if (err?.pageStatus !== "blocked") return null;
  if (err?.hint === "bot-challenge" || err?.challenge === true) return "bot_check";
  if (err?.upstreamStatus === 401) return "http_401";
  if (err?.upstreamStatus === 403) return "http_403";
  return null;
}
/** The blocked reason of a failed page read whose error may not carry
 *  pageStatus (a plain fetch's 401 or 403, a bot check hint, robots.txt):
 *  blockedReasonOf first, else read from the error's own fields; null when
 *  the read was not refused. */
export function readBlockedReason(err) {
  const r = blockedReasonOf(err);
  if (r) return r;
  if (err?.hint === "bot-challenge" || err?.challenge === true) return "bot_check";
  if (err?.upstreamStatus === 401) return "http_401";
  if (err?.upstreamStatus === 403) return "http_403";
  return null;
}
/**
 * The page a tool's input names, for an answer that says the page was
 * blocked but not which address. Every tool reads `url` unless it is named
 * here with the fields its input names the page in (a narrow named list:
 * scripts/test-blocking-domains.js holds a control for each kind). A list
 * field names the page only when it holds exactly one address.
 */
export const PAGE_URL_FIELDS = Object.freeze({
  "image-describe": Object.freeze(["imageUrl", "imageUrls"]),
  "pdf-merge": Object.freeze(["urls"]),
  "images-to-pdf": Object.freeze(["urls"]),
  "room-types-batch": Object.freeze(["urls"]),
  "skill-content-extraction": Object.freeze(["urls"]),
});
/** The page address `input` names for tool `slug` (PAGE_URL_FIELDS, else `url`), or null. */
export function pageUrlOf(slug, input) {
  if (!input || typeof input !== "object") return null;
  const fields = Object.hasOwn(PAGE_URL_FIELDS, String(slug)) ? PAGE_URL_FIELDS[slug] : ["url"];
  for (const f of fields) {
    const v = input[f];
    if (typeof v === "string" && v.trim()) return v;
    if (Array.isArray(v) && v.length === 1 && typeof v[0] === "string") return v[0];
  }
  return null;
}

export const RETRY_AFTER_MAX_SECONDS = 3600;

/** Seconds from a Retry-After value (delta seconds or an HTTP date), or null. */
export function retryAfterSeconds(value, now = Date.now()) {
  const v = String(value ?? "").trim();
  if (!v) return null;
  let s = null;
  if (/^\d{1,9}$/.test(v)) s = Number(v);
  else if (v.length <= 64) { const t = Date.parse(v); if (Number.isFinite(t)) s = Math.ceil((t - now) / 1000); }
  if (s == null) return null;
  return Math.min(RETRY_AFTER_MAX_SECONDS, Math.max(0, s));
}

/** The word for a page's own HTTP answer (the last main-frame navigation).
 *  `challenge`: the page is a bot check. `retryAfter`: the answer's header. */
export function statusOfAnswer(httpStatus, { challenge = false, retryAfter = null } = {}) {
  const s = Number(httpStatus);
  if (challenge) return "blocked";
  if (!Number.isInteger(s) || s < 400) return "ok";
  if (s === 401 || s === 403) return "blocked";
  if (s === 429) return "rate_limited";
  if (s >= 500) return retryAfter != null ? "rate_limited" : "server_error";
  if (s === 404 || s === 410) return "not_found";
  return "http_error";
}

/** The word for a load that failed before any answer (a thrown error), or null. */
export function statusOfLoadError(err) {
  const m = String(err?.message ?? err ?? "");
  if (err?.robotsDisallowed === true) return "blocked";
  if (/ERR_NAME_NOT_RESOLVED|could not be resolved|ENOTFOUND|EAI_NONAME|does not resolve/i.test(m)) return "dns";
  if (/ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|\bTimeout\b|timed out|ETIMEDOUT/i.test(m)) return "timeout";
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_ADDRESS_UNREACHABLE|ERR_EMPTY_RESPONSE|ECONNREFUSED|ECONNRESET/i.test(m)) return "unreachable";
  return null;
}

// A bot check page: its title says so, or it holds a challenge widget and
// little else. Runs inside the page (an isolated world), so it is a string.
export const CHALLENGE_TITLE = "^\\s*(?:just a moment|attention required|access denied|please wait|one more step|security check|checking your browser|verify(?:ing)? (?:that )?you are (?:a )?human|are you a (?:robot|human)|pardon our interruption|request unsuccessful|bot (?:check|verification)|captcha)";
export const CHALLENGE_SELECTOR = "#challenge-form,#challenge-running,#cf-challenge-running,.cf-browser-verification,#challenge-stage,#px-captcha,.g-recaptcha,.h-captcha,iframe[src*=captcha i],iframe[src*=challenge i],[id*=captcha i]";
export const challengeCheck = () => `(() => {
  const title = (document.title || "").slice(0, 200);
  if (new RegExp(${JSON.stringify(CHALLENGE_TITLE)}, "i").test(title)) return true;
  const text = (document.body ? document.body.innerText || "" : "").length;
  return text < 1500 && !!document.querySelector(${JSON.stringify(CHALLENGE_SELECTOR)});
})()`;

// ---- photos ----------------------------------------------------------------

const SECOND_LEVEL = new Set(["co", "com", "net", "org", "gov", "ac", "edu", "ne", "or", "go", "gob", "nic", "ltd", "plc"]);
/** The site a host belongs to: its last two labels, three under a country's
 *  second-level names (example.co.uk); an IP address is its own site. */
export function siteOf(host) {
  const h = String(host ?? "").toLowerCase().replace(/\.$/, "").replace(/^\[|\]$/g, "");
  if (!h) return "";
  if (/^[\d.]+$/.test(h) || h.includes(":")) return h;
  const p = h.split(".");
  if (p.length <= 2) return h;
  const n = p.length >= 3 && p.at(-1).length === 2 && SECOND_LEVEL.has(p.at(-2)) ? 3 : 2;
  return p.slice(-n).join(".");
}
const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ""; } };

/** allowHosts as given: a list (or a comma string) of host names; "*" keeps every host. Throws a 400 on a bad value. */
export function allowHostsInput(v) {
  if (v === undefined || v === null || v === "") return [];
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : null;
  const bad = () => Object.assign(new Error('"allowHosts" must be a list of up to 20 host names (or "*" for every host)'), { statusCode: 400 });
  if (!list || list.length > 20) throw bad();
  const out = [];
  for (const raw of list) {
    if (typeof raw !== "string") throw bad();
    const h = raw.trim().toLowerCase().replace(/^\*\./, "").replace(/\.$/, "");
    if (!h) continue;
    if (h !== "*" && !/^[a-z0-9.-]{1,253}$/.test(h)) throw bad();
    if (!out.includes(h)) out.push(h);
  }
  return out;
}
const allowed = (host, allow) => allow.some((a) => a === "*" || host === a || host.endsWith(`.${a}`));

const PIXEL_GIF_NAME = /(?:^|[/_.-])(?:pixel|beacon|track(?:ing)?|tr|star|spacer|blank|clear|transparent|1x1|empty|p|b|t|e|i|collect|count(?:er)?|log|ping|hit|imp(?:ression)?|event|view)\.gif$/i;
const PIXEL_PATH = /\/(?:pixel|beacon|tr|track(?:ing)?|collect|impression|hit|ping|1x1)(?:\.(?:gif|png|jpe?g|webp))?(?:\/|$)/i;
const LOGO = /logo|(?:^|[^a-z])(?:icons?|sprites?|favicon)(?![a-z])/i; // "crrlogo" and "site-icon", never "iconic"
const fileOf = (u) => { try { return decodeURIComponent(new URL(u).pathname.split("/").pop() || ""); } catch { return ""; } };

export const BANNER_RATIO = 2.2;
/** An image's width and height from one source: decoded, else declared, else its row (never as drawn: a broken image draws its alt text). */
function sizeOf(row) {
  const f = row.facts || {};
  const pos = (n) => Number.isFinite(n) && n > 0;
  for (const [w, h] of [[f.naturalWidth, f.naturalHeight], [f.declaredWidth, f.declaredHeight], [row.width, row.height]]) if (pos(w) && pos(h)) return { w, h };
  return { w: 0, h: 0 };
}
/** The page's main picture (its og:image): the same address, query aside. */
export const isMainPhoto = (url, mainPhoto) => {
  if (!mainPhoto || typeof url !== "string") return false;
  const strip = (u) => String(u).split(/[?#]/, 1)[0].toLowerCase();
  return strip(url) === strip(mainPhoto);
};

/** One image's own reason to be left out (everything but the host), or null.
 *  `mainPhoto`: the page's og:image, never a logo or a banner. */
export function ownSkipReason(row, { minWidth = 0, mainPhoto = null } = {}) {
  const f = row.facts || {};
  const sizes = [f.naturalWidth, f.naturalHeight, f.declaredWidth, f.declaredHeight].filter((n) => Number.isFinite(n) && n > 0);
  if (sizes.some((n) => n <= 2)) return "tracking_pixel";
  let path = "", query = "";
  try { const u = new URL(row.url); path = u.pathname; query = u.search; } catch { /* checked by the caller */ }
  if ((/\.gif$/i.test(path) && (query.length > 1 || PIXEL_GIF_NAME.test(path))) || PIXEL_PATH.test(path)) return "beacon";
  const width = row.width || f.naturalWidth || f.declaredWidth || null;
  if (minWidth > 0 && width && width < minWidth) return "below_min_width";
  if (isMainPhoto(row.url, mainPhoto)) return null;
  if (LOGO.test(fileOf(row.url)) || LOGO.test(row.alt || "") || LOGO.test(f.cls || "")) return "logo";
  if (f.inChrome === true) {
    // In the header or navigation: a wide tile is a banner, anything else a logo.
    const { w, h } = sizeOf(row);
    if (w && h && w / h >= BANNER_RATIO) return "banner";
    return "logo";
  }
  return null;
}

/** The hosts outside the page's own site that serve its pictures: each one
 *  that serves at least two of the images still in the running and at least
 *  a quarter of them, or the most of any host. */
export function cdnHostsOf(rows, pageSites) {
  const count = new Map();
  for (const r of rows) {
    const h = hostOf(r.url);
    if (h && !pageSites.has(siteOf(h))) count.set(h, (count.get(h) || 0) + 1);
  }
  const total = rows.length;
  const top = Math.max(0, maxOf(count.values()));
  const ownMost = rows.filter((r) => pageSites.has(siteOf(hostOf(r.url)))).length;
  return [...count].filter(([, n]) => n >= 2 && (n * 4 >= total || (n === top && n > ownMost))).map(([h]) => h).sort();
}

/**
 * The page's photos, and each image left out with its reason. `rows`: the
 * answer's rows, each with an optional `facts` object (decoded and declared
 * sizes, class, whether it sits in the header or navigation). Pure.
 * @returns {{ kept: object[], skipped: {url:string, reason:string}[], cdnHosts: string[] }}
 */
export function judgePhotos(rows, { pageUrls = [], minWidth = 0, allowHosts = [], mainPhoto = null } = {}) {
  const pageSites = new Set(pageUrls.map((u) => siteOf(hostOf(u))).filter(Boolean));
  const skipped = [], first = [];
  for (const r of rows) {
    const reason = ownSkipReason(r, { minWidth, mainPhoto });
    if (reason) skipped.push({ url: r.url, reason }); else first.push(r);
  }
  const cdnHosts = cdnHostsOf(first, pageSites);
  const cdn = new Set(cdnHosts);
  const kept = [];
  for (const r of first) {
    const h = hostOf(r.url);
    if (pageSites.has(siteOf(h)) || cdn.has(h) || allowed(h, allowHosts)) kept.push(r);
    else skipped.push({ url: r.url, reason: "off_host" });
  }
  return { kept, skipped, cdnHosts };
}
