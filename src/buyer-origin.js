// Where a paying buyer came from: one short label a sale keeps (the sales
// ledger's buyer_origin column), read only by the operator's count of sales
// per origin (/__operator/sales-by-origin.json). No public surface reads it.
//
// The sources live only in the setting BUYER_ORIGIN_SOURCES (a JSON array),
// never in the repo:
//   [{ "label": "<a-z 0-9 ->", "hosts": ["host", ...], "userAgents": ["substring", ...] }]
// A sale whose request names a listed host in its Referer or Origin (the host
// itself or a subdomain of it), or whose User-Agent holds a listed substring
// (case ignored), takes that source's label; the first source in the list that
// matches wins; a sale no source matches whose User-Agent says its sender
// checks services (isCheckerUa, src/traffic-classifier.js) is "checker"; any
// other sale is "direct". Plain host and substring matches
// only, never a pattern. Unset or refused, nothing is read and the column stays
// NULL (the view counts those as "unrecorded"), so "direct" always means the
// sources were loaded and none matched.
//
// Only the label is stored: never the User-Agent, the Referer, the Origin or
// an address. Each header is cut to a fixed length before it is read.

import { isCheckerUa } from "./traffic-classifier.js";

export const BUYER_ORIGIN_DIRECT = "direct";
// A client whose User-Agent says it checks services.
// Not a reserved word: a configured source of the same name means the same.
export const CHECKER_ORIGIN = "checker";
export const BUYER_ORIGIN_UNRECORDED = "unrecorded";
export const MAX_SOURCES = 20;
export const MAX_PATTERNS = 20;
export const MAX_PATTERN_CHARS = 64;
const MIN_UA_CHARS = 3;
const MAX_SETTING_CHARS = 32_768;
const HEADER_CAP = 2048;
const LABEL_RE = /^[a-z0-9-]{1,24}$/;
const HOST_PART_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
const PRINTABLE_RE = /^[\x20-\x7e]+$/;
// "marketplace", "aws" and "connector" are the channels the operator view
// derives from a row's rail or path (src/sales-ledger.js originOfSaleRow),
// never from a header.
const RESERVED = new Set([BUYER_ORIGIN_DIRECT, BUYER_ORIGIN_UNRECORDED, "marketplace", "aws", "connector"]);
const KEYS = new Set(["label", "hosts", "userAgents"]);

const isHost = (h) => typeof h === "string" && h.length <= MAX_PATTERN_CHARS && h.split(".").length >= 2 && h.split(".").every((p) => HOST_PART_RE.test(p));

/** A label safe to store (the source labels and "direct"), else null. */
export const cleanBuyerOrigin = (v) => (typeof v === "string" && LABEL_RE.test(v) && (v === BUYER_ORIGIN_DIRECT || !RESERVED.has(v)) ? v : null);

/**
 * The sources a setting names, checked strictly. Throws an Error whose message
 * says why, naming a source by its position only (never a label or a host).
 * @returns {Array<{label:string, hosts:string[], userAgents:string[]}>}
 */
export function parseBuyerOriginSources(raw) {
  if (typeof raw !== "string" || raw.length > MAX_SETTING_CHARS) throw new Error(`not a JSON array of at most ${MAX_SETTING_CHARS} characters`);
  let list;
  try { list = JSON.parse(raw); } catch { throw new Error("not valid JSON"); }
  if (!Array.isArray(list) || list.length < 1 || list.length > MAX_SOURCES) throw new Error(`not an array of 1 to ${MAX_SOURCES} sources`);
  const labels = new Set();
  return list.map((s, i) => {
    const at = `source ${i + 1}`;
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error(`${at} is not an object`);
    for (const k of Object.keys(s)) if (!KEYS.has(k)) throw new Error(`${at} has a field that is not label, hosts or userAgents`);
    if (typeof s.label !== "string" || !LABEL_RE.test(s.label)) throw new Error(`${at}: label must be 1 to 24 of a-z, 0-9 and -`);
    if (RESERVED.has(s.label)) throw new Error(`${at}: label is a reserved word`);
    if (labels.has(s.label)) throw new Error(`${at}: label repeats an earlier source's`);
    labels.add(s.label);
    const hosts = s.hosts === undefined ? [] : s.hosts;
    const userAgents = s.userAgents === undefined ? [] : s.userAgents;
    if (!Array.isArray(hosts) || hosts.length > MAX_PATTERNS) throw new Error(`${at}: hosts must be an array of at most ${MAX_PATTERNS}`);
    if (!Array.isArray(userAgents) || userAgents.length > MAX_PATTERNS) throw new Error(`${at}: userAgents must be an array of at most ${MAX_PATTERNS}`);
    if (!hosts.length && !userAgents.length) throw new Error(`${at} names no host and no user agent`);
    for (const h of hosts) if (!isHost(h)) throw new Error(`${at}: a host is not a lower-case host name of at most ${MAX_PATTERN_CHARS} characters`);
    for (const u of userAgents) {
      if (typeof u !== "string" || u.length < MIN_UA_CHARS || u.length > MAX_PATTERN_CHARS || !PRINTABLE_RE.test(u)) throw new Error(`${at}: a user agent is not ${MIN_UA_CHARS} to ${MAX_PATTERN_CHARS} printable characters`);
    }
    return Object.freeze({ label: s.label, hosts: Object.freeze([...hosts]), userAgents: Object.freeze(userAgents.map((u) => u.toLowerCase())) });
  });
}

let loaded = null;
/**
 * Read BUYER_ORIGIN_SOURCES once (server boot) and log one line: the count of
 * sources loaded, or why the setting was refused. Unset: nothing is logged and
 * nothing is read. Returns the count loaded (0 when unset or refused).
 */
export function loadBuyerOriginSources(env = process.env, log = console) {
  loaded = null;
  const raw = env?.BUYER_ORIGIN_SOURCES;
  if (raw === undefined || raw === null || String(raw).trim() === "") return 0;
  try {
    loaded = parseBuyerOriginSources(String(raw));
    log.log(`[buyer-origin] BUYER_ORIGIN_SOURCES loaded: ${loaded.length} source(s)`);
    return loaded.length;
  } catch (e) {
    log.warn(`[buyer-origin] BUYER_ORIGIN_SOURCES refused (${String(e?.message || e).slice(0, 160)}); no buyer origin is recorded`);
    return 0;
  }
}
/** True while sources are loaded. */
export const buyerOriginOn = () => loaded !== null;

function oneHeader(req, name) {
  const v = req?.headers?.[name];
  const s = Array.isArray(v) ? v[0] : v;
  return typeof s === "string" && s ? s.slice(0, HEADER_CAP) : "";
}
/** The lower-case host a Referer or Origin value names, else "". */
export function headerHostOf(value) {
  const s = typeof value === "string" ? value.slice(0, HEADER_CAP).trim() : "";
  if (!s || s === "null") return "";
  try { return new URL(s).hostname.toLowerCase().replace(/\.$/, ""); } catch { return ""; }
}
const hostMatches = (host, h) => host !== "" && (host === h || (host.length > h.length && host.endsWith(h) && host[host.length - h.length - 1] === "."));

/** The label for a request against `sources`: the first source that matches,
 *  else "checker" for a User-Agent that says so, else "direct". */
export function buyerOriginFor(req, sources) {
  if (!Array.isArray(sources) || !sources.length) return null;
  const hosts = [headerHostOf(oneHeader(req, "referer")), headerHostOf(oneHeader(req, "origin"))];
  const ua = oneHeader(req, "user-agent").slice(0, 512).toLowerCase();
  for (const s of sources) {
    if (s.hosts.some((h) => hosts.some((host) => hostMatches(host, h)))) return s.label;
    if (ua && s.userAgents.some((u) => ua.includes(u))) return s.label;
  }
  return isCheckerUa(ua) ? CHECKER_ORIGIN : BUYER_ORIGIN_DIRECT;
}

/** The label the sales ledger stores for a sale made on `req`: null while no sources are loaded. Never throws. */
export function buyerOriginOf(req) {
  if (!loaded) return null;
  try { return buyerOriginFor(req, loaded); } catch { return null; }
}
