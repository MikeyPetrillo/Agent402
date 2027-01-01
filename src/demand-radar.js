// The paid demand radar (GET /api/demand-radar): what agents asked this server
// for and did not find, read from the demand board (src/wish.js).
//
// WHOSE WORDS MAY APPEAR. src/demand-text.js decides, wording by wording: sent
// on or after the recorded go-live time, nothing personal found in it, and read
// and approved by an operator. It is shown for
// as long as its text is kept (wishRetentionDays), counted from its later
// requests alone. With no date recorded, no request text is shown at all.
// Everything else in the window is counts, dates and callers under a topic of
// our own naming (src/demand-topics.js). The kept board (`kept`) holds the
// shown wordings and nothing of the others, so nothing downstream can pass an
// old word on: not a reason, a label, an error or a log line.
//
// It answers in requests, not wordings: "btc price" and "live bitcoin price"
// are one. Grouping is by words alone (requestTerms/sameRequest), with no
// model call, so the same board always gives the same answer. What is not a
// request (sample text, one-word lookups, sellers advertising, keepalive
// probes, attack strings, our own documented examples) is counted by reason.
//
// Every field is a count, a date or a word comparison: no score of our own.
//
// COST. Naming the closest tool is one catalog search per request (tens of ms
// on production), so the board is read, grouped and matched in slices, once
// per RADAR_TTL_MS, and a call only filters and sorts what was kept.
import { FIND_STOPWORDS } from "./find.js";
import { FILLER_TERMS, splitTokens } from "./query-terms.js";
import { notChargedHere } from "./not-charged.js";
import { maxOf, minOf, pushAll } from "./spread-safe.js";
import { textDateInWords, textShownSince } from "./demand-notices.js";
import { SUPPLY_KEEP_MS, keepSupply, readKeptSupply } from "./demand-supply-kept.js";
import { LEAST_SHOWN, readSearchCounts, searchSection, searchTotals } from "./search-counts.js";
import { RADAR_DEFAULT_LIMIT, RADAR_LISTS, RADAR_MAX_LIMIT, RADAR_SORTS, ignoredSays, radarIgnored, validateRadarInput } from "./demand-radar-input.js";
import { MISSING_WRITTEN_ON, WHAT_IS_MISSING, missingLine } from "./demand-missing.js";
import { SUPPLY_TTL_MS, TOPIC_SEARCHES, readSupply } from "./demand-supply.js";
import { personalDetailsIn, wordingState } from "./demand-text.js";
import { OTHER_TOPIC, TOPICS, isWorkedOut, restsOnLooseWords, sharesTopicWords, toolFits, topicOf, topicOfTool } from "./demand-topics.js";
import { QUALIFY_MIN_CALLERS, QUALIFY_MIN_SPAN_MS, asksOf, clusterHash, clusterQualifies, getWishesAggregate, markWording, notDemandReason, refreshMarks, removeWording, separateCallers, wishRetentionDays, wordingEpoch, wordingMark, wordingOnBoard } from "./wish.js";

export const RADAR_TTL_MS = 10 * 60_000;
const WAIT_MS = 20_000;
const SLICE_MS = 8;
/** The most requests matched against the catalog, and the most open ones looked up in the seller directory, per build. */
const MATCH_MAX = 400, DIRECTORY_MAX = 80;
const WORDINGS_MAX = 5;
export { RADAR_DEFAULT_LIMIT, RADAR_LISTS, RADAR_MAX_LIMIT, RADAR_SORTS };

// --- is it a request at all ---------------------------------------------------
// Tasks our own docs and tool descriptions give as examples: agents paste them.
const OUR_EXAMPLES = new Set(["search the web for x402 adoption", "convert miles to km", "example task"]);
const ATTACK_RE = /\/etc\/(passwd|shadow)|\b(drop|truncate)\s+table\b|\bunion\s+(all\s+)?select\b|<\s*script\b|\.\.\/\.\.\/|ignore (all |any )?(previous|prior) instructions/i;
const PROBE_RE = /\b(probe-test|launch check|keepalive|smoke[- ]?(test|ping)|test probe)\b|^\S*probe\S*$/i;
const CODE_RE = /^(const|let|var|function|import|return)\s+\S+\s*[=({;]|=>|;\s*$/i;
const MONEY_RE = /\$\s?\d|\b\d*\.?\d+\s?usdc\b/i;
const RAIL_RE = /\b(usdc|x402|base mainnet|on base|on solana|eip155:\d+|pay[- ]per[- ]call|payment-signature)\b/i;
const LINK_RE = /\bhttps?:\/\/\S+|\b(?:[a-z0-9-]+\.)+(?:com|sh|dev|app|xyz|tools|io|net|org|ai)\b(?:\/\S*)?/i;
const PITCH_RE = /\b(paid (x402 )?(routes|endpoints?)|payment gateway with|\d+ m2m services|buyer for|looking for .*who will buy|prefer live seller|live seller|pay usdc\b|pay (once|twice) (for|to) .*https?:)/i;
const OFFER_RE = /\b(brief|pack|playbook|pulse|one-page\w*|monetization)\b/i;
// A seller's own endpoint (a tunnel, or a path of its API), and a price given as
// a payment client's limit: beside an offer word, each is a pitch.
const ENDPOINT_RE = /\bhttps?:\/\/(\S+\.(trycloudflare\.com|ngrok(-free)?\.(app|dev|io)|loca\.lt)\b|[^\s/]+\/(api|v\d+)\/\S)/i;
const LIMIT_RE = /\bmax(imum)? ?(value|amount|price)\b\D{0,3}\d/i;
/** Why a cluster is not read as a request, or null when it may be. The board's own reasons come first. */
export function leftOutReason(text, notDemand = null) {
  if (notDemand) return notDemand;
  const t = String(text || "").trim().toLowerCase();
  if (!t || t === "test") return "placeholder";
  if (OUR_EXAMPLES.has(t)) return "our_example";
  if (ATTACK_RE.test(t)) return "attack";
  if (PROBE_RE.test(t)) return "probe";
  if (CODE_RE.test(t)) return "code";
  // A price beside a payment rail, or a link or pitch beside one, is a seller
  // describing its own offer. A budget alone ("headphones under $200") is not.
  const rail = RAIL_RE.test(t);
  if (PITCH_RE.test(t) || (rail && (MONEY_RE.test(t) || LINK_RE.test(t))) || (LINK_RE.test(t) && MONEY_RE.test(t)) || (OFFER_RE.test(t) && (rail || MONEY_RE.test(t) || ENDPOINT_RE.test(t) || LIMIT_RE.test(t)))) return "seller_ad";
  return null;
}

// --- the words that carry the request ------------------------------------------
const PHRASES = [
  [/\btime[\s-]zones?\b/g, "timezone"], [/\bunix (timestamp|epoch|time)s?\b/g, "unixtime"], [/\bepoch timestamps?\b/g, "unixtime"],
  [/\bleast common multiple( lcm)?\b/g, "lcm"], [/\bsha[\s-](1|256|384|512)\b/g, "sha$1"], [/\bjson web tokens?\b/g, "jwt"],
  [/\btime[\s-]ordered\b/g, "timeordered"], [/\bpre-connection\b|\bbefore (use|connect(ing|ion)?)\b/g, "precheck"], [/\bthird[\s-]party\b/g, " "], [/\bright now\b|\breal[\s-]?time\b/g, " "],
];
const SAME_WORD = {
  btc: "bitcoin", eth: "ethereum", cryptocurrency: "crypto", litre: "liter", kilometre: "kilometer", metre: "meter", millilitre: "milliliter",
  uuids: "uuid", guid: "uuid", picture: "image", photo: "image", trustworthiness: "trust", verification: "verify", jobs: "job",
};
// Words that say how an answer should come, not what is wanted.
const WEAK = new Set(("get give show need want please find look lookup fetch return returns read using use used via like such one two all any some different multiple various other others another "
  + "live current currently latest recent today now free cheap paid json api x402 usdc usd base solana compute calculate calculation convert conversion converter string text data file files value values and/or per call pay only "
  + "its their them which what how when then than also not no us eastern pacific format formats formatted generate create make url http https agent agents tool tools").split(" "));
const UNITS = new Set("gallon liter milliliter mile kilometer meter foot feet yard inch pound stone kilogram gram ounce psi kilopascal bar watt kilowatt horsepower btu joule celsius fahrenheit pood verst sazhen elevation altitude statute pressure weight kg unit".split(" "));
let zoneWords = null;
function zones() {
  if (!zoneWords) {
    zoneWords = new Set(["utc", "gmt", "est", "edt", "pst", "pdt", "jst", "new", "york", "zealand"]);
    try { for (const z of Intl.supportedValuesOf("timeZone")) for (const w of z.toLowerCase().split(/[/_-]+/)) if (w.length > 2) zoneWords.add(w); } catch { /* no zone list on this runtime */ }
  }
  return zoneWords;
}
const singular = (w) => (w.length > 4 && /(ch|sh|x|ss|z)es$/.test(w) ? w.slice(0, -2) : w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y` : w.length > 3 && w.endsWith("s") && !/(ss|us|is|as)$/.test(w) ? w.slice(0, -1) : w);
const wordOf = (raw) => { const w = SAME_WORD[raw] || singular(raw); return SAME_WORD[w] || w; };
/** The distinct words a request turns on, spelled one way, in order. */
export function requestTerms(text) {
  let t = String(text || "").toLowerCase().slice(0, 500);
  for (const [re, to] of PHRASES) t = t.replace(re, to);
  const words = splitTokens(t);
  const timed = words.some((w) => w === "timezone" || w === "unixtime" || w === "time" || w === "timestamp");
  const out = new Set();
  for (const raw of words) {
    if (FIND_STOPWORDS.has(raw) || FILLER_TERMS.has(raw) || WEAK.has(raw) || /^\d/.test(raw) || raw.length < 2) continue;
    if (raw.length >= 10 && /\d/.test(raw)) continue; // a pasted id or code
    if (timed && zones().has(raw)) continue;
    const w = wordOf(raw);
    if (WEAK.has(w)) continue;
    out.add(UNITS.has(w) ? "unit" : w);
  }
  return [...out];
}
/** Do two word lists ask for the same thing? Half of all their words shared, or
 *  nearly all of the shorter one's (never on a single shared word). */
export function sameRequest(a, b) {
  const B = b instanceof Set ? b : new Set(b);
  if (!a.length || !B.size) return false;
  let shared = 0;
  for (const w of a) if (B.has(w)) shared++;
  const least = Math.min(a.length, B.size);
  if (least === 1) return shared === 1 && a.length === B.size;
  return shared / (a.length + B.size - shared) >= 0.5 || (shared >= 2 && shared / least >= 0.8);
}

const makeSlicer = () => {
  let from = performance.now();
  return async () => { if (performance.now() - from >= SLICE_MS) { await new Promise((r) => setImmediate(r)); from = performance.now(); } };
};

const DAY = 86_400_000;
const isoMs = (s) => { const n = Date.parse(s || ""); return Number.isFinite(n) ? n : null; };
function trendOf({ last30, prev30 }, firstSeenMs, now) {
  if (firstSeenMs !== null && now - firstSeenMs < 30 * DAY) return "new";
  if (!last30 && !prev30) return "quiet";
  return last30 > prev30 ? "growing" : last30 < prev30 ? "fading" : "steady";
}

/**
 * Clusters -> groups of the same request, most-asked first. Greedy against each
 * group's first (most-asked) wording, so a group never drifts from its name.
 * `callersOf(texts)` answers { callers, last30, prev30 } counted once across the
 * wordings; without it the wordings' own counts are summed. Rows carry the
 * callers' wordings: only placeTopics or the shown rows may read them.
 */
export async function groupRequests(clusters, { callersOf = null, qualifiesOf = null, now = Date.now() } = {}) {
  const slice = makeSlicer();
  const groups = [], leftOut = {};
  const rows = [];
  for (const c of Array.isArray(clusters) ? clusters : []) {
    if (!c) continue;
    rows.push({
      text: String(c.text || ""), count: Number(c.count) || 0, callers: Number(c.callers) || 0,
      sources: { api: Number(c.sources?.api) || 0, mcp: Number(c.sources?.mcp) || 0, "find-miss": Number(c.sources?.["find-miss"]) || 0 },
      first: isoMs(c.firstSeen), last: isoMs(c.lastSeen), qualified: c.qualified === true, notDemand: typeof c.notDemand === "string" ? c.notDemand : null,
    });
  }
  // Signals recorded before callers were counted carry none, and most are one
  // machine looping: they are not evidence of anyone asking, once the board
  // holds any that are.
  const counted = rows.some((r) => r.callers > 0);
  for (const r of rows) r.reason = leftOutReason(r.text, r.notDemand) || (counted && !r.callers ? "no_caller_on_record" : null);
  rows.sort((a, b) => b.callers - a.callers || b.count - a.count || a.text.length - b.text.length || (a.text < b.text ? -1 : 1));
  for (const r of rows) {
    if (r.reason) { leftOut[r.reason] = (leftOut[r.reason] || 0) + 1; groups.push({ terms: [], members: [r], reason: r.reason }); continue; }
    const terms = requestTerms(r.text);
    const home = groups.find((g) => !g.reason && (g.members[0].text === r.text || sameRequest(terms, g.set)));
    if (home) home.members.push(r); else groups.push({ terms, set: new Set(terms), members: [r], reason: null });
    await slice();
  }
  const out = [];
  for (const g of groups) {
    const m = g.members;
    const sum = (f) => m.reduce((n, r) => n + f(r), 0);
    const firsts = m.map((r) => r.first).filter((n) => n !== null), lasts = m.map((r) => r.last).filter((n) => n !== null);
    const first = firsts.length ? minOf(firsts) : null, last = lasts.length ? maxOf(lasts) : null;
    const seen = callersOf ? callersOf(m.map((r) => r.text)) : { callers: sum((r) => r.callers), last30: 0, prev30: 0 };
    const row = {
      text: m[0].text, wordings: m.map((r) => r.text), terms: g.terms, reason: g.reason,
      count: sum((r) => r.count), callers: seen.callers,
      sources: { api: sum((r) => r.sources.api), mcp: sum((r) => r.sources.mcp), "find-miss": sum((r) => r.sources["find-miss"]) },
      first, last, last30: seen.last30, prev30: seen.prev30, trend: callersOf ? trendOf(seen, first, now) : null,
    };
    row.qualified = m.some((r) => r.qualified) || (!g.reason && !!qualifiesOf?.({ count: row.count, sources: row.sources, callerCount: row.callers, firstSeen: first || 0, lastSeen: last || 0 }));
    out.push(row);
    await slice();
  }
  return { rows: out, leftOut, clustersRead: rows.length };
}

/** The words most wordings of a group share: one wording's aside ("for the
 *  closing binder") is not part of the request. */
function sharedTerms(wordings, own) {
  if (wordings.length < 3) return own;
  const seen = new Map();
  for (const w of wordings) for (const t of requestTerms(w)) seen.set(t, (seen.get(t) || 0) + 1);
  const kept = [...seen].filter(([, n]) => n * 2 >= wordings.length).map(([t]) => t);
  return kept.length ? kept : own;
}

/** Which of the request's words a listing uses, and which it never does. */
export function wordsMatched(terms, listingText) {
  const have = new Set(requestTerms(listingText.slice(0, 500)));
  for (let i = 500; i < listingText.length && i < 6000; i += 480) for (const w of requestTerms(listingText.slice(i, i + 500))) have.add(w);
  const missing = terms.filter((w) => !have.has(w));
  return { matched: terms.length - missing.length, of: terms.length, missing: missing.slice(0, 8) };
}
/** A tool counts as serving a request when its listing uses most of the
 *  request's words, or our search puts it first by a wide margin and the
 *  listing uses at least two of every five. */
const covers = (w, strong) => w.of > 0 && ((w.matched >= Math.min(2, w.of) && w.matched / w.of >= 0.6) || (strong && w.matched / w.of >= 0.4));

/** Do a tool's own slug, name, tags and other names carry every word the
 *  request turns on (two at least)? "live bitcoin price in usd" turns on
 *  "bitcoin" and "price", and the price tool is named by both. */
export function namedFor(terms, names) {
  return terms.length >= 2 && wordsMatched(terms, String(names || "")).missing.length === 0;
}
/** The words a catalog entry goes by, for namedFor. */
export const toolNames = (t) => [t.slug.replace(/-/g, " "), t.name, (t.tags || []).join(" "), (t.aliases || []).join(" ")].join(" ");

function whyMissed(row, words) {
  if (!row.sources["find-miss"]) return "Asked for directly, not through a search.";
  if (words.missing.length) return `The tool's listing never uses ${words.missing.slice(0, 3).map((w) => `"${w}"`).join(", ")}, which the request does.`;
  const how = words.of > 1 ? `The listing uses all ${words.of} words compared` : "Only one word of the request says what is wanted, and the listing uses it";
  return `${how}, and our search finds the tool today, so it was added, reworded or ranked too low when this was asked.`;
}

// The catalog's answer to a text does not change while the process runs. Kept
// under the text's keyed hash and holding only our own tools, so the text goes
// when its entry leaves the board (or its record is deleted), not later.
const matchKept = new Map();
/** Test-only: what the match cache holds. */
export const __matchKeptForTest = () => JSON.stringify([...matchKept]);
const outside = (row, top, answered, part) => { row.list = "outside"; row.whyMissed = `An outside listing uses this request's words, so its seller may have it. ${part(top) || answered ? "Our own tools do part of it." : "Our own catalog has no such tool."}`; };
/** Adds tools (our closest, best first), list, closestTool, marketplace, whyMissed and alreadyPaidFor to each request, in place. */
export async function placeRequests(rows, { match = null, directory = null, paid = null, keptRows = null } = {}) {
  const slice = makeSlicer();
  let looked = 0;
  for (const [i, row] of rows.filter((r) => !r.reason).entries()) {
    row.list = null; row.closestTool = null; row.whyMissed = null; row.marketplace = null; row.alreadyPaidFor = []; row.tools = []; row.topicId = null;
    if (!match || i >= MATCH_MAX) continue;
    const key = clusterHash(row.text);
    let hits = matchKept.get(key);
    if (!hits) {
      try { hits = match(row.text) || []; } catch { hits = []; }
      if (matchKept.size > 4000) matchKept.clear();
      matchKept.set(key, hits);
    }
    const terms = sharedTerms(row.wordings, row.terms);
    // `ranked: false` marks a row under the score floor (WISH_SERVED_MIN_SCORE)
    // and `answers` the first row of a search that reads the request as
    // answered. A score grows with the rare words a request holds, so a short
    // everyday one can sit under the floor with the right tool first: such a
    // row serves it when its own names carry every word of the request.
    // One word is too little to compare ("read the text in a screenshot" turns
    // on "screenshot"), so there the search's own answer decides, and no other row.
    const topic = topicOf(row.wordings);
    // A tool that uses none of the words that put the request in its topic is
    // about something else, however many other words it shares: it does no part
    // of it, even when our search picks it. A general search or answer tool is
    // about anything, and one whose listing uses every word is not off the topic.
    // Nor does a general tool do any of a topic whose answer is worked out from
    // what the caller sends: it looks things up, it counts no days.
    const looksUp = (h) => h.anyWords === true && isWorkedOut(topic) && !restsOnLooseWords(topic, row.wordings);
    const about = (h) => !looksUp(h) && sharesTopicWords(topic, row.wordings, h.listing);
    const fits = (h) => topic === OTHER_TOPIC.id || (h.anyWords === true && !looksUp(h)) || about(h) || toolFits(topic, `${String(h.slug).replace(/-/g, " ")} ${h.name || ""}`, h.listing);
    const one = terms.length === 1 && hits.some((h) => h.answers !== undefined);
    const all = hits.map((h) => {
      const words = wordsMatched(terms, h.listing), named = h.answers === true && namedFor(terms, h.names);
      return { ...h, words, named, serves: named || (h.ranked !== false && (one ? h.answers === true : covers(words, h.strong === true) && (about(h) || (h.answers === true && (fits(h) || !words.missing.length))))) };
    });
    let judged = all.filter((h) => (h.ranked !== false || h.named) && (h.serves || fits(h))).sort((a, b) => Number(b.serves) - Number(a.serves) || (a.serves ? 0 : b.words.matched - a.words.matched));
    const part = (h) => !!h && h.words.matched * 3 > h.words.of && (h.answers === true || about(h));
    // Our search answers it, though the listing shares few of its words: never
    // a gap. An answer or web search tool takes any words, so it may share none.
    const answer = all.find((h) => h.answers === true && fits(h) && (h.anyWords === true || h.words.matched * 8 >= h.words.of && h.words.matched > 0 || (h.words.matched > 0 && about(h))));
    const answered = !!answer && !judged[0]?.serves && !part(judged[0]);
    if (answered) judged = [answer, ...judged.filter((h) => h.slug !== answer.slug)];
    const top = judged[0];
    const shares = (h) => h.words.matched > 0 || h.serves || (answered && h === answer);
    row.tools = judged.filter(shares).map((h) => ({ slug: h.slug, name: h.name, url: h.url, price: h.price, serves: h.serves, does: h.does || null }));
    // A request that stands in its topic on loose words alone ("decode" a
    // vehicle number) is about what the tool that does it is about; one a
    // general tool takes is a thing to look up, not to work out.
    if (top && restsOnLooseWords(topic, row.wordings) && (top.anyWords === true ? isWorkedOut(topic) && (top.serves || answered) : top.serves)) row.topicId = topicOfTool(`${String(top.slug).replace(/-/g, " ")} ${top.name || ""}`, top.listing);
    if (top) row.closestTool = { slug: top.slug, name: top.name, url: top.url, price: top.price, serves: top.serves, requestWords: top.words };
    if (row.closestTool?.serves) { row.list = "served"; row.whyMissed = whyMissed(row, top.words); }
    else {
      // A tool that does part of it is "close"; a gap has none, or one that
      // shares no more than a third of the words and is not our search's answer.
      row.list = part(top) || answered ? "close" : "gaps";
      const before = directory ? undefined : keptRows?.get(key);
      if (before !== undefined) {
        // The index is loading: the count of the last complete reading, without its examples.
        row.marketplace = { matches: before, examples: [] };
        if (before > 0) outside(row, top, answered, part);
      } else if (directory && terms.length > 1 && looked < DIRECTORY_MAX) {
        looked++;
        try {
          const d = await directory(terms.slice(0, 5));
          if (d) row.marketplace = { matches: d.matched, examples: d.results.slice(0, 3) };
          if (d?.matched > 0) outside(row, top, answered, part);
        } catch { /* the directory is not read: marketplace stays null, said in the row */ }
      }
    }
    if (paid) row.alreadyPaidFor = judged.filter(shares).map((h) => { const p = paid(h.slug); return p && { ...p, serves: h.serves }; }).filter(Boolean).slice(0, 3);
    await slice();
  }
  return rows;
}

/** Requests -> one row per topic, holding no caller's words. A topic only one
 *  caller asked about is counted under the last one, "other". */
export function placeTopics(rows, { asks, separate = asks, paid = null, tools = [], now = Date.now() }) {
  const real = rows.filter((r) => !r.reason);
  const make = (id, label, list) => {
    const a = asks(list.flatMap((r) => r.wordings));
    const closest = new Map();
    for (const r of list) {
      // Every tool the counts above rest on; one about something else is in neither.
      const t = r.list === "served" || r.list === "close" ? r.tools?.[0] : null;
      if (!t) continue;
      const sold = paid?.(t.slug);
      const e = closest.get(t.slug) || { slug: t.slug, name: t.name, url: t.url, price: t.price, requests: 0, serves: 0, doesPart: 0, does: t.does || null, ...(sold ? { sales: sold.sales, buyers: sold.buyers, priorSales: sold.priorSales } : {}) };
      e.requests++; e[r.list === "served" ? "serves" : "doesPart"]++; closest.set(t.slug, e);
    }
    const n = (l) => list.filter((r) => r.list === l).length;
    const unserved = list.filter((r) => r.list === "gaps").flatMap((r) => r.wordings);
    // The line is about what our tools leave undone, so a request one of them
    // serves in part counts towards it as much as one none of them serves.
    const m = Object.hasOwn(WHAT_IS_MISSING, id) ? WHAT_IS_MISSING[id] : null;
    const same = m ? list.filter((r) => r.list === "gaps" || r.list === "close").flatMap((r) => r.wordings).filter((w) => m.asks.test(w)) : [];
    const need = same.length ? separate(same) : null;
    const says = need && need.callers > 1 ? missingLine(id, tools) : null;
    return {
      id, topic: label, count: a.count, differentRequests: list.length, callers: a.callers, first: a.first, last: a.last,
      last30: a.last30, prev30: a.prev30, trend: trendOf(a, a.first, now),
      servedHere: n("served"), closeHere: n("close"), notServedHere: n("gaps"),
      callersNotServed: unserved.length ? asks(unserved).callers : 0,
      // Each unserved request two or more callers made, by its numbers alone.
      gaps: list.filter((r) => r.list === "gaps" && r.callers > 1).map((r) => ({ callers: r.callers, count: r.count })).sort((a, b) => b.callers - a.callers || b.count - a.count),
      // Our own sentence, never for a need only one caller had, and never while a
      // tool listed here may end it.
      missing: says ? { need: m.need, text: says, callers: need.callers, last30: need.last30, last: need.last } : null,
      closestTools: [...closest.values()].sort((x, y) => y.requests - x.requests || (y.buyers || 0) - (x.buyers || 0) || (x.slug < y.slug ? -1 : 1)).slice(0, 3),
    };
  };
  const by = new Map();
  for (const r of real) { const id = r.topicId || topicOf(r.wordings); if (!by.has(id)) by.set(id, []); by.get(id).push(r); }
  const out = [], rest = by.get(OTHER_TOPIC.id) || [];
  for (const t of TOPICS) {
    const list = by.get(t.id);
    if (!list) continue;
    const row = make(t.id, t.label, list);
    if (row.callers > 1) out.push(row); else pushAll(rest, list);
  }
  if (rest.length) out.push(make(OTHER_TOPIC.id, OTHER_TOPIC.label, rest));
  return out;
}

const DOMINANCE = 2 / 3;
/** A topic is heating up only on at least this many callers in the last 30 days. */
const HEATING_MIN = 3;
// Requests within this many signals of the build threshold: one or two more asks.
const NEAR_BAND = 2;
const s = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());
/** The day a request was sent (UTC). The time of day is not passed on. */
const day = (ms) => iso(ms)?.slice(0, 10) ?? null;

/** Rising, falling or steady, against the 30 days before: a fifth either way, on five callers or more. */
export function directionOf({ last30, prev30 }) {
  if (Math.max(last30, prev30) < 5) return "too few to say";
  return last30 > prev30 * 1.2 ? "rising" : last30 < prev30 * 0.8 ? "falling" : "steady";
}
/** Is demand rising or falling, and how much of that is ours? The board keeps a
 *  search only when it found no tool, so a better search lowers every count. */
function trendLine({ callers, served, open }) {
  const way = directionOf(callers);
  const now30 = `${s(callers.last30, "caller")}, counted per day, in the last 30 days, against ${callers.prev30} in the 30 before`;
  const head = way === "too few to say" ? `Too few requests lately to call a direction: ${now30}.` : way === "steady" ? `Requests on record are steady: ${now30}.` : `Requests on record are ${way}: ${now30}.`;
  if (!served || !open || way === "too few to say") return head;
  return `${head} We record a search only when it finds no tool, so our own search moves this number: ${served.prev30} of the earlier ${callers.prev30} asked for something a tool here does today, going by the words, and ${served.last30} of the later ${callers.last30}. Leaving those out, it is ${open.last30} against ${open.prev30}.`;
}

const usd = (n) => `$${n >= 1 ? n.toFixed(2) : String(Number(n.toPrecision(3)))}`;
const NOT_CHECKED = Object.freeze({ state: "not checked" });
/** Outside supply in one plain phrase. */
function supplySays(o) {
  if (o.state === "none found") return "Our searches of outside listings found none for it.";
  if (o.state === "not checked") return "Outside sellers are not checked for it.";
  if (o.state !== "offered") return "Some outside listings mention the words, but none is named for it, so we can't say if anyone sells it.";
  const range = o.lowestUsd === undefined ? "with no price we can read" : o.lowestUsd === o.highestUsd ? `at ${usd(o.lowestUsd)}` : `from ${usd(o.lowestUsd)} to ${usd(o.highestUsd)}`;
  return `${o.atLeast ? "At least " : ""}${s(o.sellers, "outside seller")} ${o.sellers === 1 ? "lists" : "list"} something named for it, ${range}.`;
}
/** Topics worth building in, best first. Callers with the same unmet need
 *  decide, then the topic's searches no tool matched (once there are enough of
 *  them, src/search-counts.js), then the latest request, then whether anybody
 *  sells it, then sales of our own tools in the topic. Every part is a fact
 *  shown in the row. */
function whatToBuild(topics, supply, sold, { windowDays, searches = null }) {
  const rows = topics.filter((t) => t.missing).map((t) => {
    const outside = supply?.get(`line:${t.id}`) || NOT_CHECKED;
    const near = sold.filter((x) => x.topicId === t.id), sales = near.reduce((n, x) => n + x.sales, 0);
    const looked = searches?.enough.get(t.id) || null;
    return { t, outside, near, sales, looked, missed: looked && looked.missedCount >= LEAST_SHOWN ? looked.missedCount : 0 };
  });
  const free = (x) => ({ "none found": 2, offered: 0 }[x.outside.state] ?? 1);
  rows.sort((a, b) => b.t.missing.callers - a.t.missing.callers || b.missed - a.missed || (b.t.missing.last || 0) - (a.t.missing.last || 0) || free(b) - free(a) || b.sales - a.sales || (a.t.id < b.t.id ? -1 : 1));
  return rows.slice(0, 10).map(({ t, outside, near, sales, looked }, i) => {
    const m = t.missing;
    const why = [`${s(m.callers, "caller")}, counted per day, needed it in ${windowDays} days, last on ${day(m.last)}${m.last30 ? `, ${m.last30} of them in the last 30 days` : ""}.`, supplySays(outside)];
    const weeks = searches?.view.weeks;
    if (looked) why.push(`Counted apart from those callers, the whole topic had ${looked.searches} searches over ${weeks} weeks, ${looked.missed} of them with no tool matched${looked.trend ? `, and searches are ${looked.trend}` : ""}.`);
    // Buyers beside every sales figure: 84 sales can be one buyer.
    if (sales) why.push(`Our own tools here, last 30 days: ${near.slice(0, 3).map((x) => `${x.slug}, ${s(x.sales, "sale")}${x.buyers ? ` to ${s(x.buyers, "known buyer")}` : ", buyers not known"}`).join("; ")}.`);
    return { rank: i + 1, need: m.need ?? t.topic, topic: t.topic, build: m.text, callers: m.callers, callersLast30Days: m.last30, lastAsked: day(m.last), outsideSellers: outside, ...(looked ? { searchesInTopic: { searches: looked.searches, noToolMatched: looked.missed, weeks, ...(looked.trend ? { trend: looked.trend } : {}) } } : {}), ...(sales ? { ourSalesInTopicLast30Days: sales, ourSellingTools: near.slice(0, 3).map((x) => ({ slug: x.slug, sales: x.sales, buyers: x.buyers || null })) } : {}), why: why.join(" ") };
  });
}
/** One honest line on whether anything here is strong. */
function standsOut(build) {
  const strong = build.filter((b) => b.callers >= 5 && b.callersLast30Days > 0 && b.outsideSellers.state === "none found");
  if (strong.length) return `Stands out: ${strong.map((b) => b.need).join("; ")}. Five callers or more, counted per day, needed the same thing, at least one of them in the last 30 days, and our searches of outside listings found none for it.`;
  if (!build.length) return "Nothing stands out yet: no unmet need that we could describe came from two callers.";
  const top = build[0];
  return `Nothing stands out yet. The best supported need (${top.need}) had ${s(top.callers, "caller")}, counted per day, last on ${top.lastAsked}: a place to look, not proof that a tool would sell.`;
}

/** What one caller is, said once for every count of them (asksOf and separateCallers, src/wish.js). */
const CALLERS_ARE = "Callers are counted per day, by internet address: one that asks on two days, or from two addresses, counts twice, and people behind one address count once. For what to build, a request less than an hour after the one before it for the same need adds no caller, whoever sent it.";
/** When outside sellers were read, said once for every count of them. */
function outsideNote({ supply, supplyAt: at, supplyLoading, supplyMissing = [] }) {
  if (!supply) return "Outside sellers are not checked: this server holds no index of them.";
  if (!at) return "Outside sellers are checked.";
  return `Outside sellers were last read on ${textDateInWords(at)}.${supplyLoading ? " The index is loading again after a restart, so this is the last " + (supplyMissing.length ? "" : "complete ") + "reading." : ""}${supplyMissing.length ? ` We changed what we search for since then, so these topics are not read yet: ${supplyMissing.join("; ")}.` : ""}`;
}
/** Which needs have no line on what they were, and why, said once. */
function byHandNote(topics) {
  const bare = topics.filter((t) => t.gaps?.length && !t.missing).map((t) => t.topic);
  const head = `We write each line on what to build by hand, after reading the requests. The last reading was on ${MISSING_WRITTEN_ON}.`;
  return bare.length ? `${head} ${bare.join("; ")}: ${bare.length === 1 ? "this topic shows a need" : "these topics show needs"} from two callers or more that no tool here serves, with no line. The reason is one of these: the request came after that reading, its callers came within an hour of each other, a tool here may do it though the words differ, or we could not say it without giving away the request.` : head;
}
/** What a topic's requests needed that our tools do not do, when we can say. */
function missingFields(t) {
  return t.missing ? { whatIsMissing: t.missing.text, whatIsMissingCallers: t.missing.callers, whatIsMissingWrittenOn: MISSING_WRITTEN_ON } : {};
}

/** Why the answer shows the wording it shows, in one plain line. */
function wordingNote(kept, shown) {
  const rest = "Every other real request is counted under a topic named in our own words.";
  if (kept.textSince === null) return "No request wording is shown: the people who asked were not told it could be. Every real request is counted under a topic named in our own words.";
  return `Request wording is shown only if it was sent after ${textDateInWords(kept.textSince)}, when our privacy page began to say it can appear in this report, and for ${kept.windowDays} days at most. People who asked earlier were not told, so their wording is not shown. It must also pass a check for personal details, and have been read by us first. ${rest}${shown ? "" : " No wording qualifies yet, so none is listed."}`;
}

/** How many of the requests one caller made, in one line; nothing when there are none. */
function oneCallerNote(one, real) {
  if (!one) return "";
  const who = one < real ? `${one} of the requests came from one caller each` : real === 1 ? "The one request came from one caller" : "Every request came from one caller each";
  return ` ${who}: early signals, not proof of demand.`;
}

/** What the labels on a radar row mean, with this server's own bar. */
function legendOf(agg, threshold) {
  const hours = Number(agg?.qualifyMinSpanHours) || QUALIFY_MIN_SPAN_MS / 3_600_000;
  return {
    list: "gaps: no tool here does it. close: a tool here does part. served: a tool here does it today; it was missing or missed when this was asked. All three go by the words used. outside: an outside listing uses the request's words, and no tool here does all of it. null: not compared.",
    topics: "In order of use to a seller: first the topics where we can say what is missing, then those with a request no tool here serves, then the rest. sort orders each group. With list=outside: the topics an outside listing is named for.",
    whatIsMissing: `Our own summary of what to build, written on ${MISSING_WRITTEN_ON} after reading the requests no tool here fully serves. It is not a caller's wording, and whatIsMissingCallers counts callers as summary.callersAre says for what to build. A topic without one: each need came from one caller, or summary.writtenByHand gives the reasons.`,
    closestTools: "Our tools for the topic. serves: requests it does in full. doesPart: requests it does in part; does says what it does, so the rest is what the asker still lacked. A tool about something else is not counted or named. Empty: no tool here comes close. The row for other requests names none.",
    outsideSellers: "From the public index at /marketplace/tools, which holds sellers whose last read succeeded. offered: listings whose own name or path carries the words we search for. none found: no listing matches our searches. unclear: some mention them, none is named for them. not checked: this server holds no index, or summary.outsideChecked names the topic as not read yet. summary.outsideChecked says when it was read.",
    marketplace: "For a request shown with its wording: outside listings whose text uses its words. null: not looked up yet.",
    signalType: "How it reached us. discoverability: two thirds or more were searches that found nothing. explicit-request: two thirds or more were sent as requests. mixed: neither.",
    qualified: `Asked often and widely enough that we consider building it: ${threshold || "enough"} signals or more from ${Number(agg?.qualifyMinCallers) || QUALIFY_MIN_CALLERS} callers or more, in two ways or over ${hours} hours or more.`,
    gapToThreshold: "How many more signals it needs to reach that number of signals. 0: reached.",
    nearThreshold: `true when it needs ${NEAR_BAND} more signals or fewer, or has reached the number.`,
  };
}

/** The kept board and one caller's options -> the answer. No I/O, so it is tested alone. */
export function radarAnswer(kept, input = {}) {
  const word = (v) => String(v ?? "").trim().toLowerCase();
  const sort = RADAR_SORTS.includes(word(input?.sort)) ? word(input.sort) : "callers";
  const list = RADAR_LISTS.includes(word(input?.list)) ? word(input.list) : "all";
  const limit = Math.min(Math.max(parseInt(input?.limit, 10) || RADAR_DEFAULT_LIMIT, 1), RADAR_MAX_LIMIT);
  const minCount = Math.max(parseInt(input?.minCount, 10) || 1, 1);
  const on = (v) => v === true || word(v) === "true";
  const qualifiedOnly = on(input?.qualifiedOnly), includeLeftOut = on(input?.includeLeftOut);
  const { agg, rows, topics, leftOut, clustersRead } = kept;
  const { supply = null, sold = [] } = kept;
  const threshold = Number(agg?.threshold) || 0;

  // A board that counts clusters and hands over none, with none held back as
  // old, is one this function cannot see: from 2026-07-21 to 2026-09-06 that
  // was sold as an empty answer.
  const board = Number(agg?.distinctClusters) || 0;
  if (!clustersRead && board > (Number(agg?.staleHidden) || 0)) {
    throw Object.assign(new Error(`the demand board reports ${Number(agg.distinctClusters)} clusters but returned no rows to rank, so this answer would be empty for a reason that is ours, not a reading about demand.${notChargedHere()} Please retry.`), { statusCode: 502 });
  }

  const by = { callers: (r) => r.callers, count: (r) => r.count, recent: (r) => r.last || 0 }[sort];
  const order = (a, b) => by(b) - by(a) || b.callers - a.callers || b.count - a.count || (b.last || 0) - (a.last || 0);
  const shown = rows.filter((r) => (includeLeftOut || !r.reason) && r.count >= minCount && (!qualifiedOnly || r.qualified) && (list === "all" || r.list === list));
  shown.sort((a, b) => Number(!!a.reason) - Number(!!b.reason) || order(a, b) || (a.text < b.text ? -1 : 1));
  const page = shown.slice(0, limit).map((r, i) => {
    const total = r.sources.api + r.sources.mcp + r.sources["find-miss"];
    const miss = total ? r.sources["find-miss"] / total : 0;
    const wordings = r.wordings;
    return {
      rank: i + 1,
      text: r.text,
      list: r.list ?? null,
      wordings: wordings.slice(0, WORDINGS_MAX), wordingCount: r.wordings.length,
      count: r.count, sources: r.sources, callers: r.callers,
      firstSeen: day(r.first), lastSeen: day(r.last),
      spanHours: r.first !== null && r.last !== null && r.last >= r.first ? Math.round(((r.last - r.first) / 3_600_000) * 10) / 10 : null,
      trend: r.trend, callersLast30Days: r.last30, callersPrior30Days: r.prev30,
      closestTool: r.closestTool ?? null, whyMissed: r.whyMissed ?? null, marketplace: r.marketplace ?? null, alreadyPaidFor: r.alreadyPaidFor ?? [],
      qualified: r.qualified,
      notDemand: r.reason,
      signalType: total === 0 ? "mixed" : miss >= DOMINANCE ? "discoverability" : 1 - miss >= DOMINANCE ? "explicit-request" : "mixed",
      nearThreshold: threshold > 0 && r.count >= threshold - NEAR_BAND,
      gapToThreshold: threshold > 0 ? Math.max(threshold - r.count, 0) : null,
      noise: r.reason === "placeholder" || r.reason === "probe",
    };
  });

  const has = { all: () => true, gaps: (t) => t.notServedHere > 0, close: (t) => t.closeHere > 0, served: (t) => t.servedHere > 0, outside: (t) => supply?.get(`topic:${t.id}`)?.state === "offered" }[list];
  const isOther = (t) => t.id === OTHER_TOPIC.id;
  const useful = (t) => (isOther(t) ? 3 : t.missing ? 0 : t.notServedHere > 0 ? 1 : 2);
  const topicRows = topics.filter((t) => has(t) && t.count >= minCount).sort((a, b) => useful(a) - useful(b) || order(a, b) || (a.id < b.id ? -1 : 1))
    .map(({ id, topic, count, differentRequests, callers, first, last, last30, prev30, trend, servedHere, closeHere, notServedHere, callersNotServed, gaps, missing, closestTools }) => ({
      id, topic, count, differentRequests, callers, firstSeen: day(first), lastSeen: day(last), trend, callersLast30Days: last30, callersPrior30Days: prev30,
      servedHere, closeHere, notServedHere, ...(callersNotServed ? { callersNotServed } : {}), ...(gaps.length ? { gaps } : {}), ...missingFields({ missing }),
      ...(isOther({ id }) ? {} : { closestTools: closestTools.map(({ serves, doesPart, does, requests, ...c }) => ({ ...c, ...(serves ? { serves } : {}), ...(doesPart ? { doesPart, ...(does ? { does } : {}) } : {}) })), outsideSellers: supply?.get(`topic:${id}`) || NOT_CHECKED }),
    }));

  const named = topics.filter((t) => !isOther(t));
  const sum = (f) => topics.reduce((n, t) => n + f(t), 0);
  const build = whatToBuild(named, supply, sold, kept);
  const left = Object.values(leftOut).reduce((a, b) => a + b, 0);
  const real = sum((t) => t.differentRequests), listed = rows.filter((r) => !r.reason).length;
  const quiet = kept.callers.last30 < 5;
  const growing = named.filter((t) => t.last30 > t.prev30 && t.last30 >= HEATING_MIN);
  const skipped = radarIgnored(input);
  const summary = {
    ...(skipped.length ? { skippedOptions: ignoredSays(input) } : {}),
    headline: real
      ? `${s(real, "different request")} from ${s(kept.callers.callers, "caller")}, counted per day, in the last ${kept.windowDays} days, in ${s(topics.length, "topic")}${topics.length > named.length ? `, counting "${OTHER_TOPIC.label}"` : ""}. Going by the words used, no tool here serves ${sum((t) => t.notServedHere)} of them, and for ${sum((t) => t.closeHere)} a tool does part.${quiet ? " It is quiet now." : ""}${oneCallerNote(kept.oneCaller, real)}`
      : `No real request is on record for the last ${kept.windowDays} days, so there is nothing here to build against yet.`,
    trend: trendLine(kept),
    whatStandsOut: standsOut(build),
    callersAre: CALLERS_ARE,
    writtenByHand: byHandNote(named),
    coverage: "This is not all demand. Our board keeps a search only when it finds no tool here, and any request sent to us. A search our tools answer is not on it, so a topic we serve well looks small. searchesByTopic counts searches apart from it, matched or not, and says which it leaves out.",
    wording: wordingNote(kept, listed),
    windowDays: kept.windowDays, realRequests: real, callers: kept.callers.callers, callersLast30Days: kept.callers.last30, callersPrior30Days: kept.callers.prev30, quiet,
    servedHere: sum((t) => t.servedHere), closeHere: sum((t) => t.closeHere), notServedHere: sum((t) => t.notServedHere),
    notCompared: real - sum((t) => t.servedHere + t.closeHere + t.notServedHere),
    wordingShownSince: iso(kept.textSince), requestsWithWording: listed, wordingsNotShown: kept.notShown,
    heatingUp: growing.sort((a, b) => (b.last30 - b.prev30) - (a.last30 - a.prev30)).slice(0, 5)
      .map((t) => ({ topic: t.topic, callersLast30Days: t.last30, callersPrior30Days: t.prev30, lastSeen: day(t.last) })),
    alreadyPaidFor: sold.slice(0, 10).map(({ topicId, ...x }) => ({ ...x, buyers: x.buyers || null })),
    leftOut: { total: left, ...leftOut },
    marketplaceChecked: !!supply, outsideChecked: outsideNote(kept),
    notes: [
      "topics cover every real request in the window, including any listed with its wording in radar. A topic only one caller asked about is counted under other.",
      "summary.callersAre says how callers are counted. A wording asked five times or more at one fixed interval counts as one caller; a timer that skips a run is not noticed.",
      "servedHere, closeHere and notServedHere compare a request's words with our own tools: most of them, some of them, a third or less. A request also counts as servedHere when the first tool our search finds is named by every word it turns on, or it turns on one word and our search answers it, and as closeHere, never notServedHere, when our search answers it with a tool that shares few of its words. A tool about something else, sharing words but none of the topic's, is never counted as doing part.",
      "whatToBuild is ordered by callers, then the topic's searches no tool matched once four weeks and 20 searches of it are counted, then the latest request, then whether our searches found no outside listing for it, then our own sales in the topic. gaps under a topic lists an unserved request only when two callers or more made it.",
      "The dates of requests are days, in UTC.",
      "sales and buyers count outside sales of our own tools over the last 30 days (priorSales: the 30 before), not what other sellers sold. buyers counts the wallets we can tell apart. A sale by card, and on some networks, names no buyer, so there can be more; null means none is known. alreadyPaidFor lists the most bought, by known buyers. A tool with no sales shows none.",
    ],
  };
  return {
    whatToBuild: build,
    summary,
    searchesByTopic: searchSection(kept.searches?.view),
    legend: legendOf(agg, threshold),
    topics: topicRows,
    sort, list, minCount, limit, qualifiedOnly, includeLeftOut, ...(skipped.length ? { ignoredParams: skipped } : {}),
    matchedClusters: shown.length,
    radar: page,
    untrustedContent: true, // text and wordings are callers' own words
    boardReadAt: new Date(kept.at).toISOString(),
    generatedAt: new Date().toISOString(),
  };
}

// --- the kept board -------------------------------------------------------------
let bound = {};
let kept = null, building = null;
/** The server's catalog search and seller directory (src/server.js), which this module cannot import. */
export function bindDemandRadar(deps) { bound = deps || {}; kept = null; known = null; matchKept.clear(); supplyKept = null; supplyAt = 0; rowsKept = null; loadingKept = null; noIndex = false; clearInterval(supplyTimer); supplyTimer = bound.sellers ? setInterval(() => { keepSupplyFresh(); }, SUPPLY_CHECK_MS * (1 + Math.random() / 2)) : null; supplyTimer?.unref?.(); }

let known = null;
/** Is this word one our own catalog uses? (Read once; without a catalog, none is.) */
const knownWord = (w) => { known ||= bound.words ? new Set(bound.words()) : new Set(); return known.has(w); };
/** Every wording sent since the go-live time that is still kept, with whether it may be shown. */
function* freshWordings(clusters, since, { now, windowDays }) {
  if (since === null) return;
  const from = Math.max(since, now - windowDays * DAY);
  for (const c of clusters) {
    const a = asksOf([c.text], { now, since: from });
    if (a.count) yield { text: c.text, a, ...wordingState(c.text, { since: from, known: knownWord }) };
  }
}
const allClusters = (windowDays) => getWishesAggregate({ detailed: true, all: true, staleDays: windowDays });
/** The operator's list (/__operator/wishes/wording): each wording that could be
 *  shown, those waiting to be read first, newest first. Operator only: it holds the text. */
export function wordingList({ limit = 500 } = {}) {
  const now = Date.now(), since = textShownSince(process.env, now), windowDays = wishRetentionDays();
  const rank = { waiting: 0, shown: 1, private: 2, held: 3 };
  const rows = [...freshWordings(allClusters(windowDays).clusters, since, { now, windowDays })]
    .map(({ text, a, state, why }) => ({ text, state, found: why, marked: wordingMark(text), leftOut: leftOutReason(text, notDemandReason(text, { sources: a.sources })), count: a.count, callers: a.callers, sources: a.sources, lastSeen: iso(a.last) }))
    .sort((x, y) => rank[x.state] - rank[y.state] || (x.lastSeen < y.lastSeen ? 1 : x.lastSeen > y.lastSeen ? -1 : 0));
  const counts = {};
  for (const x of rows) counts[x.state] = (counts[x.state] || 0) + 1;
  return { shownSince: iso(since), total: rows.length, counts, wordings: rows.slice(0, limit) };
}
/** Kept wordings close to one an email asks us to remove, for the operator to compare. */
export function wordingsLike(text, { limit = 20 } = {}) {
  const terms = requestTerms(text), own = String(text || "").toLowerCase().trim().replace(/\s+/g, " ");
  return allClusters(wishRetentionDays()).clusters.map((c) => c.text).filter((t) => t !== own && (t.includes(own) || own.includes(t) || sameRequest(requestTerms(t), terms))).slice(0, limit);
}

/** One operator decision: { action: approve | hold | undo | remove, text, confirm }. -> { status, body } */
export async function decideWording({ action, text, confirm } = {}) {
  const t = typeof text === "string" ? text.trim() : "";
  const no = (status, error) => ({ status, body: { error } });
  if (!t || !["approve", "hold", "undo", "remove"].includes(action)) return no(400, "send text and an action: approve, hold, undo or remove");
  try {
    if (action === "remove") {
      if (confirm !== true && confirm !== "true") return no(400, "removing a wording deletes its text for good and stops it being kept again; send confirm: true");
      const { removed } = await removeWording(t);
      return { status: 200, body: { action, removed, keptAgain: false, similar: wordingsLike(t) } };
    }
    if (action === "approve") {
      if (!wordingOnBoard(t)) return no(404, "no kept request has that wording");
      const found = personalDetailsIn(t, { known: knownWord });
      if (found) return no(409, `the check found ${found}, so this wording is never shown`);
    }
    await markWording(t, { approve: "ok", hold: "hold", undo: "none" }[action]);
    return { status: 200, body: { action, done: true } };
  } catch (e) {
    if (e?.statusCode) return no(e.statusCode, e.message);
    console.warn(`[demand-radar] a wording decision was not stored (${kindOf(e)})`);
    return no(503, "the decision was not stored; try again");
  }
}

/** Every tool of ours that sold, most buyers first, under the topic of its own listing. */
export function soldByTopic(rows, tools) {
  const own = new Map(tools.map((t) => [t.slug, t]));
  return rows.filter((r) => r && own.has(r.slug)).sort((a, b) => (b.buyers || 0) - (a.buyers || 0) || b.sales - a.sales || (a.slug < b.slug ? -1 : 1)).map(({ slug, sales, buyers, priorSales }) => {
    const tool = own.get(slug), topicId = topicOfTool(`${slug.replace(/-/g, " ")} ${tool.name || ""}`, `${toolNames(tool)} ${tool.description || ""}`);
    // A sale by card, and on some networks, names no buyer: none known is null, never 0.
    return { topicId, topic: TOPICS.find((t) => t.id === topicId)?.label ?? "Other tools", slug, price: tool.price ?? null, sales, buyers: buyers || null, priorSales };
  });
}

async function build() {
  // A decision made while the board is being read starts the read again.
  for (;;) {
    try { await refreshMarks(); } catch (e) { console.warn(`[demand-radar] another server's wording decisions were not read (${kindOf(e)})`); }
    const epoch = wordingEpoch();
    const board = await readBoard();
    if (epoch === wordingEpoch()) return (kept = { ...board, epoch });
  }
}
async function readBoard() {
  const now = Date.now(), since = textShownSince(process.env, now);
  const { externalSlugWindow } = await import("./sales-ledger.js");
  const windowDays = wishRetentionDays();
  const agg = allClusters(windowDays);
  const { clusters, ...totals } = agg;
  const sold = new Map(), before = new Map();
  try {
    for (const r of externalSlugWindow(now - 30 * DAY, now + 1)) sold.set(r.slug, r);
    for (const r of externalSlugWindow(now - 60 * DAY, now - 30 * DAY)) before.set(r.slug, Number(r.sales) || 0);
  } catch { /* no sales ledger here: sales stay 0 */ }
  const paid = (slug) => {
    const r = sold.get(slug);
    if (!r || !(Number(r.sales) > 0)) return null;
    return { slug, sales: Number(r.sales), buyers: Number(r.buyers) || null, priorSales: before.get(slug) || 0 };
  };

  // Every real request, compared and then reduced to topics. `all` holds
  // callers' words and is not kept.
  const all = await groupRequests(clusters, { callersOf: (texts) => asksOf(texts, { now }), now });
  await placeRequests(all.rows, { match: bound.match });
  const topics = placeTopics(all.rows, { asks: (texts) => asksOf(texts, { now }), separate: (texts) => separateCallers(texts, { now }), paid, tools: bound.tools?.() || [], now });
  const askedOf = (keep) => { const a = asksOf(all.rows.filter((r) => !r.reason && keep(r)).flatMap((r) => r.wordings), { now }); return { callers: a.callers, last30: a.last30, prev30: a.prev30 }; };
  // The wordings that may be shown, read again from their later requests alone.
  const from = since === null ? null : Math.max(since, now - windowDays * DAY);
  const open = [], notShown = { personalDetails: 0, notYetRead: 0, heldByUs: 0 };
  for (const { text, a, state } of freshWordings(clusters, since, { now, windowDays })) {
    if (state !== "shown") { notShown[{ private: "personalDetails", waiting: "notYetRead", held: "heldByUs" }[state]]++; continue; }
    open.push({ text, count: a.count, sources: a.sources, callers: a.callers, firstSeen: iso(a.first), lastSeen: iso(a.last), notDemand: notDemandReason(text, { sources: a.sources }) });
  }
  const g = await groupRequests(open, { callersOf: (texts) => asksOf(texts, { now, since: from }), qualifiesOf: clusterQualifies, now });
  const ready = !noIndex && !!bound.directoryReady?.(), directory = open.length && ready ? bound.directory : null;
  await placeRequests(g.rows, { match: bound.match, directory, paid, keptRows: rowsKept });
  return {
    at: now, notShown, windowDays, agg: totals, topics, leftOut: all.leftOut, clustersRead: all.clustersRead,
    // Requests with one caller each: said in the headline.
    oneCaller: all.rows.filter((r) => !r.reason && r.callers === 1).length,
    callers: askedOf(() => true), served: askedOf((r) => r.list === "served"), open: askedOf((r) => r.list === "close" || r.list === "gaps"),
    sold: soldByTopic([...sold.keys()].map(paid), bound.tools?.() || []), supply: supplyKept, supplyAt,
    rowCounts: ready ? new Map(g.rows.filter((r) => r.marketplace).map((r) => [clusterHash(r.text), r.marketplace.matches])) : null,
    // Every search by topic, counted apart from the board: totals, never its words.
    searches: searchTotals(await readSearchCounts(), { now, windowDays }),
    textSince: since, rows: g.rows,
    // The first moment a shown wording is past the time its text is kept.
    textEndsAt: open.length ? minOf(open.map((c) => Date.parse(c.lastSeen))) + windowDays * DAY : Infinity,
  };
}
// Outside supply per topic and per line, read apart from the board: dozens of
// searches of a large index. The last complete reading is kept over a restart
// (src/demand-supply-kept.js) and sold with its date; with none, the report is
// refused, uncharged, until there is one (outsideReady).
// A release that changes some of its searches keeps the others' reading and
// names the topics that wait for theirs.
let supplyKept = null, supplyAt = 0, supplying = null, rowsKept = null, loadingKept = null, noIndex = false, supplyTimer = null;
/** How often the reading's age is looked at (each server adds up to half again of
 *  its own, so servers started together take turns: the later finds the first's), and the age at which it is read again with nobody asking. */
const SUPPLY_CHECK_MS = 3_600_000, SUPPLY_REFRESH_MS = 86_400_000;
const supplySearches = () => new Map([...Object.entries(TOPIC_SEARCHES).map(([id, q]) => [`topic:${id}`, q]), ...Object.entries(WHAT_IS_MISSING).map(([id, m]) => [`line:${id}`, m.sold])]);
/** The topics whose searches changed since the kept reading. */
const unreadTopics = () => (supplyKept ? [...new Set([...supplySearches().keys()].filter((k) => !supplyKept.has(k)).map((k) => TOPICS.find((t) => t.id === k.slice(k.indexOf(":") + 1))?.label ?? OTHER_TOPIC.label))] : []);
/** Take the stored reading when it is newer than the one held. Nothing about a
 *  read is remembered but the reading itself: one that failed, or found none,
 *  is made again by the next caller. Resolves false when the read failed. */
const loadSupply = ({ again = false } = {}) => {
  if (supplyKept && !again) return Promise.resolve(true);
  const mine = bound;
  return (loadingKept ||= readKeptSupply(supplySearches()).then((k) => {
    if (k && mine === bound && k.at > supplyAt) { supplyKept = k.supply; supplyAt = k.at; rowsKept = k.rows; }
    return true;
  }, (e) => { console.warn(`[demand-radar] the kept reading of outside sellers was not read (${kindOf(e)})`); return false; }).finally(() => { loadingKept = null; }));
};
/** The timer's turn: a reading a day old, or missing a topic, is taken from
 *  another server's newer one or made again, so it never ages out unasked. */
export async function keepSupplyFresh() {
  const due = () => !supplyKept || Date.now() - supplyAt >= SUPPLY_REFRESH_MS || unreadTopics().length > 0;
  if (!due() || !bound.directoryReady?.()) return;
  await loadSupply({ again: true });
  if (due()) await refreshSupply();
}
export function refreshSupply() {
  if (!bound.sellers || !bound.directoryReady?.() || (supplyKept && Date.now() - supplyAt < SUPPLY_TTL_MS && !unreadTopics().length)) return supplying || Promise.resolve();
  const read = async () => {
    const out = new Map(), searches = supplySearches(), mine = bound;
    for (const [key, q] of searches) {
      const o = await readSupply(q, mine.sellers);
      // No outside row at all: this server holds no index, or lost it part way.
      if (o.state === "not checked") { if (mine === bound && mine.directoryReady?.() && !noIndex) { noIndex = true; kept = null; } return; }
      out.set(key, o);
      await new Promise((r) => setImmediate(r));
    }
    // An index that began to reload part way gives counts that are too low.
    if (mine !== bound || !mine.directoryReady?.()) return;
    noIndex = false; supplyKept = out; supplyAt = Date.now();
    // Requests placed while the index was loading are looked up now.
    if (!kept || !kept.rowCounts) await rebuild();
    if (kept) { kept.supply = out; kept.supplyAt = supplyAt; rowsKept = kept.rowCounts || rowsKept; }
    await keepSupply({ at: supplyAt, supply: out, searches, rows: rowsKept || new Map() });
  };
  return (supplying ||= read().catch((e) => { console.warn(`[demand-radar] outside sellers not read (${kindOf(e)})`); }).finally(() => { supplying = null; }));
}
/** Resolves when the answer can say what outside sellers list, or that this
 *  server holds no index of them; refuses, uncharged, while neither is known. */
async function outsideReady() {
  if (!bound.sellers) return;
  const read = await loadSupply();
  const usable = () => supplyKept && Date.now() - supplyAt < SUPPLY_KEEP_MS;
  if (usable() && !(unreadTopics().length && bound.directoryReady?.())) return;
  const no = (why, minutes) => Object.assign(new Error(`${why}${notChargedHere()} Try again in ${minutes} minutes.`), { statusCode: 503, retryAfter: minutes * 60 });
  if (!bound.directoryReady?.() && !read) throw no("This report also says what outside sellers offer, and our last reading of that could not be fetched.", 2);
  if (!bound.directoryReady?.()) throw no("This report also says what outside sellers offer, and their index is still loading after a restart, which can take up to 45 minutes.", 10);
  let timer;
  await Promise.race([refreshSupply(), new Promise((r) => { timer = setTimeout(r, WAIT_MS); })]).finally(() => clearTimeout(timer));
  if (!noIndex && !usable()) throw no("This report also says what outside sellers offer, and that part is still being read.", 2);
}
function rebuild() {
  building ||= build().finally(() => { building = null; });
  return building;
}
// An error's own message can quote what it was reading, so only its kind is logged.
const kindOf = (e) => String(e?.code || e?.name || "error").slice(0, 40);
/** Builds the board ahead of the first buyer; a failure is the next caller's to retry. */
export function warmDemandRadar() { return loadSupply().then(rebuild).then(() => { refreshSupply(); }).catch((e) => { console.warn(`[demand-radar] warm failed (${kindOf(e)})`); }); }

export async function readDemandRadar(input = {}) {
  validateRadarInput(input);
  await outsideReady();
  // A kept board that shows a wording past its time, or read under another
  // setting, is never served, not even while the next one is built.
  if (kept && (Date.now() >= kept.textEndsAt || kept.textSince !== textShownSince() || kept.epoch !== wordingEpoch())) kept = null;
  if (!kept || Date.now() - kept.at > RADAR_TTL_MS) {
    const run = rebuild();
    if (kept) run.catch((e) => console.warn(`[demand-radar] refresh failed, the last read is served (${kindOf(e)})`));
    else {
      let timer;
      const retry = (why) => Object.assign(new Error(`${why}${notChargedHere()} Retry in about 30 seconds.`), { statusCode: 503, retryAfter: 30 });
      const late = new Promise((_, no) => { timer = setTimeout(() => no(retry("The demand board is still being read after a restart.")), WAIT_MS); });
      run.catch((e) => console.warn(`[demand-radar] read failed (${kindOf(e)})`));
      try { await Promise.race([run, late]); } catch (e) { throw e?.statusCode ? e : retry("The demand board could not be read."); } finally { clearTimeout(timer); }
    }
  }
  refreshSupply();
  if (kept.supply !== supplyKept) { kept.supply = supplyKept; kept.supplyAt = supplyAt; }
  return radarAnswer({ ...kept, supplyLoading: !!bound.sellers && !bound.directoryReady?.(), supplyMissing: unreadTopics() }, input);
}
