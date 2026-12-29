// The site's page views, for the empty ad place and the ads order page
// (src/ad-audience.js). The CDN answers many page loads from its own copy, so
// this server does not see them all; the browser's page view event always
// passes through the analytics relay (/e/*, src/server.js), and is counted
// there, after the relay has answered.
//
// What is kept is a number per UTC day (recordPageViews, src/stats.js). The
// address of the page is read here to leave out owner and private pages (and, for a
// seller's page, by src/listing-activity.js to add one to that seller's day), and
// the caller's address only to hold one address to its share; neither is kept.
import { gunzip } from "node:zlib";
import { aiAgentFor } from "./ai-agents.js";
import { OWN_UA, indexerFor, isBrowserUa, isCheckerUa } from "./traffic-classifier.js";
import { beaconRefusedPath } from "./bearer-paths.js";
import { AUDIENCE_DAYS, SEARCH_DAYS_MIN } from "./ad-audience-copy.js";

/** The largest relayed body that is read for page views, as sent and once unpacked. A larger one is relayed as ever and not counted. */
export const VIEW_BODY_MAX = 64 * 1024;
export const VIEW_UNPACKED_MAX = 256 * 1024;
/** The most page views one body adds: the library sends one a page. */
export const VIEWS_PER_BODY = 20;

const EVENT_PATH = /^(?:e|i\/v0\/e|batch|capture|track)\/?$/;
/** Does this relayed request carry events, in a body small enough to read. */
export const carriesEvents = (method, sub, body) => method === "POST" && EVENT_PATH.test(String(sub ?? "")) && Buffer.isBuffer(body) && body.length > 0 && body.length <= VIEW_BODY_MAX;

const AUTOMATED_UA = /headless|phantomjs|puppeteer|playwright|selenium|webdriver|cypress|lighthouse|pagespeed|gtmetrix|pingdom|scan(?:ner)?\b/i;
/** May a page opened by this User-Agent be counted: a browser that does not say it is a robot, a checker, an automated browser or one of our own tools. */
export function countedViewer(ua) {
  const s = typeof ua === "string" ? ua.slice(0, 512) : "";
  return isBrowserUa(s) && !OWN_UA.test(s) && !AUTOMATED_UA.test(s) && !aiAgentFor(s) && !indexerFor(s) && !isCheckerUa(s);
}

/** Pages left out: the owner's, and those whose own address is private. */
const leftOut = (path) => /^\/revenue(?:\/|$)/i.test(path) || beaconRefusedPath(path);

const unzip = (buf) => new Promise((resolve) => gunzip(buf, { maxOutputLength: VIEW_UNPACKED_MAX }, (e, out) => resolve(e ? null : out)));
/** The JSON a body holds: gzip or plain, and the older form field (`data=`, plain or base64). null when it holds none. */
async function readBody(body) {
  const raw = body[0] === 0x1f && body[1] === 0x8b ? await unzip(body) : body;
  if (!raw) return null;
  let text = raw.toString("utf8");
  try {
    if (text.startsWith("data=")) {
      text = new URLSearchParams(text).get("data") || "";
      if (!/^\s*[[{]/.test(text)) text = Buffer.from(text, "base64").toString("utf8");
    }
    return JSON.parse(text);
  } catch { return null; }
}

/**
 * The paths of the countable page views a relayed body holds: events named
 * $pageview, sent with this site's own project key, for a page of this site
 * that is not left out. [] for a body that cannot be read. Never throws.
 */
export async function viewedPathsIn(body, { key, baseUrl }) {
  try {
    if (!key) return [];
    const host = new URL(baseUrl).host, doc = await readBody(body);
    const events = Array.isArray(doc) ? doc : Array.isArray(doc?.batch) ? doc.batch : Array.isArray(doc?.data) ? doc.data : [doc];
    const paths = [];
    for (const e of events) {
      if (paths.length >= VIEWS_PER_BODY) break;
      if (e?.event !== "$pageview") continue;
      const p = e.properties;
      if ((p?.token ?? e.api_key ?? doc.api_key ?? doc.token) !== key) continue;
      let at; try { at = new URL(p.$current_url); } catch { continue; }
      if (at.host === host && !leftOut(at.pathname) && !leftOut(String(p.$pathname ?? "/"))) paths.push(at.pathname);
    }
    return paths;
  } catch { return []; }
}
/** How many of them there are. */
export const pageViewsIn = async (body, opts) => (await viewedPathsIn(body, opts)).length;

const DAY_MS = 86_400_000;
/** Days past its last one that a starting figure is still shown: our own count holds AUDIENCE_DAYS whole days 31 days after the day it began, so one that began up to four days after the figure ends takes over in time. */
export const STARTING_VIEWS_KEEP_DAYS = 35;
const dayMs = (s) => { const t = typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) ? Date.parse(`${s}T00:00:00Z`) : NaN; return Number.isFinite(t) && new Date(t).toISOString().slice(0, 10) === s ? t : NaN; };
/**
 * The starting figure, AD_PAGE_VIEWS: {"count":N,"from":"YYYY-MM-DD","to":"YYYY-MM-DD"},
 * the page views our website analytics showed for those whole UTC days, both
 * included. null when it is not exactly that, covers fewer than SEARCH_DAYS_MIN
 * or more than AUDIENCE_DAYS days, has not ended yet, or ended more than
 * STARTING_VIEWS_KEEP_DAYS days ago.
 */
export function startingPageViews(env = process.env, now = Date.now()) {
  let v; try { v = JSON.parse(String(env?.AD_PAGE_VIEWS ?? "")); } catch { return null; }
  if (!v || typeof v !== "object" || Object.keys(v).sort().join() !== "count,from,to") return null;
  const from = dayMs(v.from), to = dayMs(v.to), today = Math.floor(now / DAY_MS) * DAY_MS, days = (to - from) / DAY_MS + 1;
  if (!Number.isSafeInteger(v.count) || v.count < 1 || !(days >= SEARCH_DAYS_MIN && days <= AUDIENCE_DAYS)) return null;
  if (!(to < today) || today - to > STARTING_VIEWS_KEEP_DAYS * DAY_MS) return null;
  return { count: v.count, days, from: v.from, to: v.to };
}
