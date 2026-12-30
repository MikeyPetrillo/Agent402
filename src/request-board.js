// The request board: buyers say what tool they want, listed sellers answer
// with one of their own listed tools. Off unless REQUEST_BOARD=on
// (src/request-board-switch.js). The words are src/request-board-copy.js, the
// checks on what a caller sends src/request-board-rules.js, the routes
// src/request-board-routes.js.
//
// DISPLAY ONLY. Nothing here is read by the search ranking, the router, a
// seller's reputation or any level, and no module that decides those imports
// this one (scripts/test-request-board-no-ranking.js holds them to it). A
// request's text is never handed to an agent as instructions, to the ranking
// or to the router: it is stored, screened and returned under a label.
//
// NO MONEY. Posting, answering and reading are free. The board takes no
// payment, holds no deposit and places no hold; a buyer who wants an answer's
// tool buys it on the router's own routes or pays the seller directly.
//
// WHAT IS KEPT for a request: its fixed fields and screened description, when
// it was posted and when it ends, and three keyed digests (HMAC-SHA-256 under
// the server's secret, src/request-board.js boardSecret): of the poster (a
// credits key id or a wallet), so one poster's open requests can be counted
// and read back; of the read token the post returned; and of the poster's
// network (wideNetworkKey), for the per-network cap. Never the key, the
// wallet, an address or a User-Agent. All of it is deleted when the request
// ends (REQUEST_DAYS), by the sweep and inside every write.
//
// STORED as one document (`request-board`, src/json-document.js: a row of the
// state database, else REQUEST_BOARD_FILE, else memory). Every change is the
// document's versioned read-modify-write, so two servers never drop each
// other's change. Reads are answered from a copy in memory that is replaced
// by every write here and re-read at most every MIRROR_MS; a copy older than
// STALE_MS is not served (the board answers unavailable), so a deleted or
// expired request never outlives its end by more than that plus the page's
// own cache time. A store that does not answer refuses the write and charges
// nobody: nothing on the board costs anything.
import { randomBytes } from "node:crypto";
import { BOARD_DOC, boardSecret, boardDigest, posterDigest, eraseBoardPosters, boardKeyId, boardToolId } from "./request-board-digest.js";

export { BOARD_DOC, boardSecret, boardDigest, posterDigest, eraseBoardPosters };
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { leased } from "./state-db.js";
import { minOf } from "./spread-safe.js";
import {
  requestBoardOn, requestBoardBuyOn, requestBoardOffersOn,
  REQUEST_DAYS, OFFER_DAYS, COUNT_DAYS, BOARD_SWEEP_MINUTES,
  MAX_OPEN_PER_POSTER, MAX_OPEN_PER_POSTER_TOPIC, BUYER_HISTORY_DAYS, PROTECT_MIN_SELLERS, PROTECT_PER_SELLER_TOPIC, MAX_OPEN_PER_NETWORK, MAX_OPEN_REQUESTS, MAX_OPEN_PER_TOPIC, MAX_OPEN_PER_NETWORK_TOPIC, EVICT_MIN_HOURS, MAX_ANSWERS_PER_REQUEST, MAX_ANSWERS_PER_SELLER_DAY, MAX_OFFERS_PER_SELLER, MAX_OFFERS,
  BOARD_PAGE_PATH, BOARD_FEED_PATH, boughtRange,
} from "./request-board-switch.js";
import { bad, onlyFields, topicOfInput, formatOfInput, priceOfInput, descriptionOfInput, toolOfInput, toolTopicOf, sellerOperator, topicTakesTool, hostCarriesNoText, shownHost, pathCarriesNoText, topicLabel, boardTopics, isBoardId, isBoardToken } from "./request-board-rules.js";
import {
  ERRORS, strangerText, POSTED_NOTE, ANSWERED_NOTE, DELETED_NOTE, OFFER_POSTED_NOTE, feedNotice,
  BUY_ROUTER_NOTE, BUY_ROUTER_UNPROVEN_NOTE, PAY_SELLER_DIRECTLY, NO_HELD_MONEY, RECORD_NOTE,
  ADDRESS_NOTE, BUY_ROUTER_TARGET, BUY_ROUTER_ADD, BUY_SELLER_AT, BUY_OURS_NOTE, REMOVED_WHY_FULL,
} from "./request-board-copy.js";

const DAY_MS = 86_400_000;
/** The copy in memory is re-read this often, and never served older than STALE_MS. */
export const MIRROR_MS = 30_000;
export const STALE_MS = 120_000;
/** Posts one poster, and one network, makes in a UTC day (a deleted request still counts). */
export const MAX_POSTS_PER_POSTER_DAY = 5;
export const MAX_POSTS_PER_NETWORK_DAY = 10;
/** Rows one list of the feed holds. */
export const FEED_ROWS = 200;
/** Sellers whose board record is kept. */
const MAX_WINS = 5000;

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const usd = (micro) => Math.round(Number(micro) || 0) / 1_000_000;
/** Buyers counted for one seller. The shown range tops out at 25, so past this no new buyer is counted. */
const MAX_BUYERS_PER_SELLER = 400;
/** Places a seller's owner proof was shown from that are remembered (see noteRouterBuy). */
const MAX_PROOF_PLACES = 20;
/** Notes of requests removed from a full topic that are kept (each until its request would have ended). */
const MAX_REMOVED_NOTES = 4000;
const empty = () => ({ v: 1, requests: {}, removed: {}, offers: {}, wins: {}, bought: {}, proofs: {}, days: {}, rate: {} });
function clean(b) {
  const out = empty();
  if (!isObj(b)) return out;
  for (const k of ["requests", "removed", "offers", "wins", "bought", "proofs", "days", "rate"]) if (isObj(b[k])) out[k] = b[k];
  for (const [id, r] of Object.entries(out.requests)) if (!isObj(r) || !Array.isArray(r.answers)) delete out.requests[id];
  return out;
}
/** Remove what has ended. Returns how many rows left. */
function dropEnded(x, t) {
  let n = 0;
  for (const [id, r] of Object.entries(x.requests)) if (!(Number(r.exp) > t)) { delete x.requests[id]; n++; }
  for (const [id, o] of Object.entries(x.offers)) if (!(Number(o?.exp) > t)) { delete x.offers[id]; n++; }
  // The note that a request was removed from a full topic ends when the request would have.
  for (const [id, r] of Object.entries(x.removed)) if (!(Number(r?.exp) > t)) { delete x.removed[id]; n++; }
  const keepFrom = dayOf(t - COUNT_DAYS * DAY_MS), rateFrom = dayOf(t - DAY_MS);
  for (const d of Object.keys(x.days)) if (d < keepFrom) { delete x.days[d]; n++; }
  for (const d of Object.keys(x.rate)) if (d < rateFrom) { delete x.rate[d]; n++; }
  // Where a seller's owner proof was shown from is kept as long as the topic counts; a counted buyer's mark as long as the count it stands behind.
  for (const [s, m] of Object.entries(x.proofs)) {
    if (isObj(m)) for (const [k, d] of Object.entries(m)) if (!(String(d) >= keepFrom)) { delete m[k]; n++; }
    if (!isObj(m) || !Object.keys(m).length) delete x.proofs[s];
  }
  for (const s of Object.keys(x.bought)) if (!isObj(x.wins[s]) || !isObj(x.bought[s])) { delete x.bought[s]; n++; }
  return n;
}
/**
 * The ids, among `rows`, of requests a full topic may not remove: one with a
 * counted purchase, or one answered by PROTECT_MIN_SELLERS different sellers.
 * A seller here is an OPERATOR, the registrable domain of its origin
 * (sellerOperator): one operator's many host names are one seller. An answer
 * of our own counts for nothing, and each operator's answers count only for
 * its first PROTECT_PER_SELLER_TOPIC requests of a topic.
 */
function protectedIds(rows) {
  const lists = new Map(), votes = new Map();
  for (const r of rows) for (const a of r.answers) if (!a.ours && typeof a.seller === "string") { const k = `${r.topic}|${sellerOperator(a.seller)}`; if (!lists.has(k)) lists.set(k, []); lists.get(k).push({ id: r.id, at: Number(a.at) || 0 }); }
  for (const list of lists.values()) {
    // An operator's first PROTECT_PER_SELLER_TOPIC requests, each counted once however many of its host names answered it.
    const firsts = [];
    for (const { id } of list.sort((a, b) => a.at - b.at)) if (!firsts.includes(id) && firsts.length < PROTECT_PER_SELLER_TOPIC) firsts.push(id);
    for (const id of firsts) votes.set(id, (votes.get(id) || 0) + 1);
  }
  return new Set(rows.filter((r) => r.bought === true || (votes.get(r.id) || 0) >= PROTECT_MIN_SELLERS).map((r) => r.id));
}
const bump = (x, day, key) => { const m = (x.rate[day] ||= {}); m[key] = (Number(m[key]) || 0) + 1; return m[key]; };
const countOf = (x, day, key) => Number(x.rate[day]?.[key]) || 0;

/**
 * @param {object} deps
 * @param {(key:string)=>null|{key:string,host:string,verified:boolean,statusPath?:string,tools:Array<{method:string,route:string,url:string,priceUsd:number,text:string,router?:{route:string,callableNow:boolean,lane?:string|null}}>}} deps.sellerRecord
 *   a listed seller as the index serves it now (memory only); null for one it does not hold
 * @param {(key:string, named:{method:string,route:string})=>null|object} [deps.sellerToolRecord]
 *   the same record holding only the tool of that method and route (none when it lists no such tool), built without the
 *   seller's other tools (src/request-board-seller.js). Every read here names one tool, so when given it is the only one read.
 * @param {{until:()=>number, next:()=>Promise<void>}} [deps.slice]
 *   the turn feedSliced builds in: `until()` is when (performance.now()) the slice that starts now ends, `next()` the next turn
 * @param {(q:{topic:string,text:string,maxUsd:number})=>null|{slug:string,method:string,route:string,url:string,priceUsd:number}} deps.ownMatch
 *   one of this server's own tools that fits, or null
 * @param {(word:string)=>boolean} [deps.known]  a word our catalog uses
 * @param {(q:{kind:"credits"|"wallet",payer:string})=>number|null|Promise<number|null>} [deps.payerSince]
 *   when this key or wallet first paid here (ms), from the server's own records; null when unknown (then it is never counted as a buyer)
 */
export function createRequestBoard({ env = process.env, file = null, now = () => Date.now(), secret = boardSecret(env), known = null, sellerRecord = () => null, sellerToolRecord = null, slice = { until: () => performance.now() + 6, next: () => new Promise((r) => setImmediate(r)) }, ownMatch = () => null, payerSince = () => null, log = () => {}, retryMs = 5_000 } = {}) {
  const doc = createJsonDocument({ name: BOARD_DOC, file, log: () => {} });
  let mirror = null, mirrorAt = 0, feedMemo = null, feedBuild = null, reading = null;
  const setMirror = (b) => { mirror = clean(b); mirrorAt = now(); feedMemo = null; };
  const storeDown = () => bad(ERRORS.storeDown, 503, { retryAfter: 30 });
  const digest = (kind, value) => boardDigest(secret, kind, value);

  /** One versioned change. `fn(x)` edits the body it is given and returns { refuse } to leave it alone with an error, { skip } to leave it alone, else its answer. */
  async function change(fn) {
    let out;
    const r = await doc.update((b) => { const x = clean(b); out = fn(x) || {}; return out.refuse || out.skip ? SKIP_UPDATE : x; }, { fallback: empty() });
    if (!r?.ok) throw storeDown();
    if (out.refuse) throw out.refuse;
    setMirror(r.body);
    return out;
  }
  /** Read the stored body again when the copy is older than MIRROR_MS. Never throws. */
  async function fresh({ force = false } = {}) {
    if (!force && mirror && now() - mirrorAt < MIRROR_MS) return true;
    reading ||= (async () => {
      try { const r = await doc.read({ quiet: true }); if (r?.ok) { setMirror(r.exists ? r.body : empty()); return true; } } catch { /* read as unavailable */ }
      return false;
    })().finally(() => { reading = null; });
    return reading;
  }
  const usable = () => Boolean(mirror) && now() - mirrorAt < STALE_MS;

  // ---- what a row says ------------------------------------------------------
  // The seller with the one tool `a` names (sellerToolRecord), or its whole record where only that is given.
  const safeSeller = (key, a) => { try { return (sellerToolRecord ? sellerToolRecord(key, { method: a?.method, route: a?.route }) : sellerRecord(key)) || null; } catch { return null; } };
  const listedTool = (rec, a) => (rec?.tools || []).find((t) => t.method === a.method && t.route === a.route) || null;
  /**
   * How a seller's tool is bought. Credits pay only for this server's own
   * tools (src/credits.js refuses a route that buys from an outside seller),
   * so the router is named as paid with a wallet, and on a request that was
   * posted with a credits key (`noCall`) no router call is given at all: the
   * note says a wallet pays, and nothing shown would be refused.
   */
  function buyOf(tool, { noCall = false } = {}) {
    if (!requestBoardBuyOn(env)) return {};
    const r = tool?.router;
    if (r && r.callableNow === true && typeof r.route === "string") {
      return { buy: {
        through: "router", payWith: "wallet", ...(noCall ? {} : { call: `POST ${r.route}`, body: { include: "external" }, target: BUY_ROUTER_TARGET, add: BUY_ROUTER_ADD }),
        note: r.lane === "unproven" ? BUY_ROUTER_UNPROVEN_NOTE : BUY_ROUTER_NOTE,
        ifDeclined: PAY_SELLER_DIRECTLY, noHeldMoney: NO_HELD_MONEY,
      } };
    }
    return { buy: { through: "seller", at: BUY_SELLER_AT, note: PAY_SELLER_DIRECTLY, noHeldMoney: NO_HELD_MONEY } };
  }
  /**
   * A seller's tool as the board shows it. NO WORD A SELLER WROTE: not the
   * tool's name, its description, its tags or its path as text. A screen of
   * those words was tried and let orders through, so there is none. The board
   * shows the topic OUR index files the tool under, in our own words
   * (toolTopicOf; "Topic not set" for none), our own id for the tool
   * (boardToolId), and its address in ONE field, `untrustedAddress`, that says
   * what it is. The seller's own name and text stay on its listing page
   * (`untrustedAddress.listing`), under that page's own label. Every surface reads these rows.
   */
  const toolFields = (rec, tool) => ({
    ...toolTopicOf(tool.name, tool.text), toolId: boardToolId(rec.key, tool.method, tool.route), priceUsd: tool.priceUsd, untrustedContent: true,
    // EVERY string a seller chose is in this one field: its host (shortened, shownHost), its listing page's path (it holds the host), and the tool's address.
    untrustedAddress: { untrusted: true, note: ADDRESS_NOTE, host: shownHost(rec.host), ...(typeof rec.statusPath === "string" ? { listing: rec.statusPath } : {}), method: tool.method, url: tool.url },
  });
  /** A seller and one of its tools as they may be shown now, or null: listed, verified, priced, and a host and a path that carry no text. */
  function shownTool(sellerKey, a) {
    const rec = safeSeller(sellerKey, a);
    if (!rec || rec.verified !== true || !hostCarriesNoText(rec.host)) return null;
    const tool = listedTool(rec, a);
    if (!tool || !(Number(tool.priceUsd) > 0) || !pathCarriesNoText(tool.route)) return null;
    return { rec: { ...rec, key: sellerKey }, tool };
  }
  const recordFields = (key) => (requestBoardOffersOn(env) ? { boardAnswersBought: boughtRange(mirror?.wins?.[key]?.n) } : {});
  /** An answer as it is served, or null when its seller or tool is not listed and verified now, or costs more than the request allows now. */
  function answerRow(a, maxMicro, topic, postedWith = null) {
    if (a.ours) return { ours: true, seller: "this server", tool: a.slug, url: a.url, priceUsd: usd(a.priceMicro), ...(requestBoardBuyOn(env) ? { buy: { through: "this server", call: `${a.method} ${a.url}`, payWith: "credits or a wallet", note: BUY_OURS_NOTE, noHeldMoney: NO_HELD_MONEY } } : {}) };
    const shown = shownTool(a.seller, a);
    // Our topic for the tool is read again now: a tool we no longer file under the request's topic is no longer an answer to it.
    if (!shown || Math.round(shown.tool.priceUsd * 1_000_000) > maxMicro || !topicTakesTool(topic, toolTopicOf(shown.tool.name, shown.tool.text).toolTopic, { request: true })) return null;
    return { ...toolFields(shown.rec, shown.tool), ...recordFields(a.seller), ...buyOf(shown.tool, { noCall: postedWith === "credits" }) };
  }
  /**
   * A request as it is served. `own`: the row is for its poster's own read.
   * The public feed and page are the same for every reader and every request:
   * how a request was posted (`pk`) shapes nothing there, so it cannot be read
   * or worked out from them. Only the poster's own read leaves the router call
   * out of a seller's answer on a request posted with credits.
   */
  function requestRow(r, { own = false } = {}) {
    const answers = r.answers.map((a) => answerRow(a, r.maxMicro, r.topic, own ? r.pk : null)).filter(Boolean);
    return { id: r.id, topic: r.topic, topicLabel: topicLabel(r.topic), has: r.has, wants: r.wants, maxUsd: usd(r.maxMicro), description: strangerText(r.text), posted: dayOf(r.at), expires: dayOf(r.exp), answers };
  }
  function offerRow(o) {
    const shown = shownTool(o.seller, o);
    if (!shown || !topicTakesTool(o.topic, toolTopicOf(shown.tool.name, shown.tool.text).toolTopic)) return null;
    const { rec, tool } = shown;
    return { id: o.id, topic: o.topic, topicLabel: topicLabel(o.topic), takes: o.has, returns: o.wants, ...toolFields(rec, tool), posted: dayOf(o.at), expires: dayOf(o.exp), ...recordFields(o.seller), ...buyOf(tool) };
  }
  const liveRequests = (t) => Object.values(mirror.requests).filter((r) => Number(r.exp) > t).sort((a, b) => b.at - a.at);
  function wanted(t, days = 7, top = 10) {
    const from = dayOf(t - (days - 1) * DAY_MS), sum = new Map();
    for (const [d, m] of Object.entries(mirror.days)) if (d >= from && isObj(m)) for (const [topic, n] of Object.entries(m)) sum.set(topic, (sum.get(topic) || 0) + (Number(n) || 0));
    return [...sum].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, top).map(([topic, requests]) => ({ topic, topicLabel: topicLabel(topic), requests }));
  }

  /**
   * The public feed's build, a step per row: each row reads one seller's tool
   * per answer, so a caller that runs it in slices (feedSliced) gives the loop
   * back between sellers. `t`: the time every row is read at.
   */
  function* feedSteps(t) {
    const rows = [];
    for (const r of liveRequests(t)) { rows.push(requestRow(r)); yield; }
    const open = rows.filter((r) => !r.answers.length), answered = rows.filter((r) => r.answers.length);
    let offers = null;
    if (requestBoardOffersOn(env)) {
      offers = [];
      for (const o of Object.values(mirror.offers).filter((o) => Number(o.exp) > t).sort((a, b) => b.at - a.at)) { const row = offerRow(o); if (row) offers.push(row); yield; }
    }
    return {
      board: "request-board", page: BOARD_PAGE_PATH, feed: BOARD_FEED_PATH, notice: feedNotice(),
      topics: boardTopics(),
      open: open.slice(0, FEED_ROWS), openTotal: open.length,
      answered: answered.slice(0, FEED_ROWS), answeredTotal: answered.length,
      ...(open.length > FEED_ROWS || answered.length > FEED_ROWS ? { partial: true } : {}),
      mostWanted: { days: 7, topics: wanted(t) },
      ...(offers ? { offers: offers.slice(0, FEED_ROWS), recordNote: RECORD_NOTE } : {}),
      ...(requestBoardBuyOn(env) ? { noHeldMoney: NO_HELD_MONEY } : {}),
      asOf: new Date(mirrorAt).toISOString(),
    };
  }
  /** The public feed from the copy in memory, or null when it cannot be served. Kept MIRROR_MS at most. Built in one turn: the routes read feedSliced. */
  function feed() {
    if (!usable()) return null;
    const t = now();
    if (feedMemo && t - feedMemo.at < MIRROR_MS) return feedMemo.value;
    const gen = feedSteps(t);
    let r = gen.next();
    while (!r.done) r = gen.next();
    feedMemo = { at: t, value: r.value };
    return r.value;
  }
  /**
   * The same feed, built a slice per event-loop turn (`slice`), so a board of
   * many answered requests never reads every seller in one turn. One build at
   * a time: readers that arrive meanwhile wait for it. A copy that was read
   * again between two slices starts the build over (twice at most), so no
   * feed mixes rows of two copies.
   */
  async function feedSliced() {
    if (!usable()) return null;
    if (feedMemo && now() - feedMemo.at < MIRROR_MS) return feedMemo.value;
    feedBuild ||= (async () => {
      for (let attempt = 0; ; attempt++) {
        if (!usable()) return null;
        const t = now(), from = mirror, gen = feedSteps(t);
        let until = slice.until(), r = gen.next(), moved = false;
        while (!r.done) {
          // Every slice takes one step before it reads the clock.
          if (performance.now() >= until) {
            await slice.next();
            if (mirror !== from) { moved = true; break; }
            until = slice.until();
          }
          r = gen.next();
        }
        if (moved && attempt < 2) continue;
        if (moved) return feed();
        feedMemo = { at: t, value: r.value };
        return r.value;
      }
    })().finally(() => { feedBuild = null; });
    return feedBuild;
  }

  /** The poster's own open requests, by poster digest or read token (either may be null), from the copy in memory; null when it cannot be served. */
  function mineSync({ poster = null, token = null } = {}) {
    if (!usable()) return null;
    const tok = secret && isBoardToken(token) ? digest("token", token) : null;
    if (!poster && !tok) return [];
    return liveRequests(now()).filter((r) => (poster && r.poster === poster) || (tok && r.token === tok)).map((r) => requestRow(r, { own: true }));
  }
  async function mine(who) { await fresh(); const rows = mineSync(who); if (rows === null) throw storeDown(); return rows; }
  /** The poster's requests that were removed from a full topic before their end: when and why, never the description. From the copy in memory; null when it cannot be served. */
  function removedSync({ poster = null, token = null } = {}) {
    if (!usable()) return null;
    const tok = secret && isBoardToken(token) ? digest("token", token) : null;
    if (!poster && !tok) return [];
    const t = now();
    return Object.values(mirror.removed).filter((r) => Number(r.exp) > t && ((poster && r.poster === poster) || (tok && r.token === tok))).sort((a, b) => b.at - a.at)
      .map((r) => ({ id: r.id, topic: r.topic, topicLabel: topicLabel(r.topic), removedAt: new Date(r.at).toISOString(), why: REMOVED_WHY_FULL }));
  }
  async function removed(who) { await fresh(); const rows = removedSync(who); if (rows === null) throw storeDown(); return rows; }

  // ---- writes -----------------------------------------------------------------
  function ownAnswer(topic, text, maxMicro, t) {
    let m = null;
    try { m = ownMatch({ topic, text, maxUsd: usd(maxMicro) }); } catch { m = null; }
    if (!m || !(Number(m.priceUsd) > 0) || Math.round(m.priceUsd * 1_000_000) > maxMicro || typeof m.route !== "string" || typeof m.url !== "string") return null;
    return { id: `a${randomBytes(8).toString("hex")}`, at: t, ours: true, slug: String(m.slug || "").slice(0, 80), method: String(m.method || "POST").toUpperCase(), route: m.route, url: m.url, priceMicro: Math.round(m.priceUsd * 1_000_000) };
  }

  /** Post a request. `poster`: the poster's digest (posterDigest); `network`: the caller's network digest. */
  async function post({ poster, network = null, input, paysWith = null }) {
    if (!secret || typeof poster !== "string" || !poster) throw bad(ERRORS.noSecret, 503);
    const body = onlyFields(input, ["topic", "has", "wants", "maxUsd", "description"]);
    const topic = topicOfInput(body.topic), has = formatOfInput(body.has, "has"), wants = formatOfInput(body.wants, "wants");
    const maxMicro = priceOfInput(body.maxUsd), text = descriptionOfInput(body.description, { known });
    const t = now(), id = `r${randomBytes(8).toString("hex")}`, token = `bt_${randomBytes(24).toString("base64url")}`;
    const own = ownAnswer(topic, text, maxMicro, t);
    const rec = { id, at: t, exp: t + REQUEST_DAYS * DAY_MS, topic, has, wants, maxMicro, text, poster, net: network || null, token: digest("token", token), kid: boardKeyId(secret), ...(paysWith === "credits" || paysWith === "wallet" ? { pk: paysWith } : {}), answers: own ? [own] : [] };
    await change((x) => {
      dropEnded(x, t);
      const open = Object.values(x.requests), day = dayOf(t);
      if (open.filter((r) => r.poster === poster).length >= MAX_OPEN_PER_POSTER) return { refuse: bad(ERRORS.tooManyOpen, 429, { retryAfter: 3600 }) };
      if (open.filter((r) => r.poster === poster && r.topic === topic).length >= MAX_OPEN_PER_POSTER_TOPIC) return { refuse: bad(ERRORS.tooManyTopic, 429, { retryAfter: 3600 }) };
      if (countOf(x, day, `p:${poster}`) >= MAX_POSTS_PER_POSTER_DAY) return { refuse: bad(ERRORS.rate, 429, { retryAfter: 3600 }) };
      if (network && (open.filter((r) => r.net === network).length >= MAX_OPEN_PER_NETWORK || countOf(x, day, `n:${network}`) >= MAX_POSTS_PER_NETWORK_DAY)) return { refuse: bad(ERRORS.networkFull, 429, { retryAfter: 3600 }) };
      const inTopic = open.filter((r) => r.topic === topic);
      if (network && inTopic.filter((r) => r.net === network).length >= MAX_OPEN_PER_NETWORK_TOPIC) return { refuse: bad(ERRORS.networkFull, 429, { retryAfter: 3600 }) };
      if (inTopic.length >= MAX_OPEN_PER_TOPIC || open.length >= MAX_OPEN_REQUESTS) {
        // A full topic takes a new post by removing one request that has had its time: the oldest whose only answers are ours, else the oldest that is not protected.
        // Protected: answered by two different sellers, or bought (protectedIds). Our own answer protects nothing (we give one to any post our catalog fits), nor does one seller's alone (a seller could answer every post).
        const scope = inTopic.length >= MAX_OPEN_PER_TOPIC ? inTopic : open, wait = EVICT_MIN_HOURS * 3_600_000;
        const kept = protectedIds(scope);
        const pool = scope.filter((r) => !kept.has(r.id));
        const ready = pool.filter((r) => t - r.at >= wait).sort((a, b) => a.at - b.at);
        const gone = ready.find((r) => r.answers.length && r.answers.every((a) => a.ours)) || ready[0];
        if (!gone) {
          // When the next place opens: the first of these to be old enough, or the first request of all to end.
          const next = Math.min(minOf(pool.map((r) => r.at + wait)), minOf(scope.map((r) => Number(r.exp))));
          const when = new Date(next).toISOString();
          return { refuse: bad(ERRORS.boardFull(when), 503, { retryAfter: Math.max(60, Math.ceil((next - t) / 1000)), nextSlotAt: when }) };
        }
        delete x.requests[gone.id];
        // What the poster is told on its own read: that it went, when and why. No description is kept, and the note ends when the request would have.
        x.removed[gone.id] = { id: gone.id, at: t, exp: gone.exp, topic: gone.topic, poster: gone.poster, token: gone.token, kid: gone.kid };
        const notes = Object.keys(x.removed);
        if (notes.length > MAX_REMOVED_NOTES) for (const k of notes.sort((a, b) => x.removed[a].at - x.removed[b].at).slice(0, notes.length - MAX_REMOVED_NOTES)) delete x.removed[k];
      }
      x.requests[id] = rec;
      bump(x, day, `p:${poster}`);
      if (network) bump(x, day, `n:${network}`);
      const m = (x.days[day] ||= {});
      m[topic] = (Number(m[topic]) || 0) + 1;
      return {};
    });
    return { ok: true, id, readToken: token, expiresAt: new Date(rec.exp).toISOString(), request: requestRow(rec, { own: true }), note: POSTED_NOTE };
  }

  /** The seller and its named tool as the index lists them now, or a refusal. */
  function sellerTool(sellerKey, toolInput) {
    const tool = toolOfInput(toolInput);
    const rec = safeSeller(sellerKey, tool);
    if (!rec) throw bad(ERRORS.sellerUnknown, 404);
    if (rec.verified !== true) throw bad(ERRORS.sellerUnverified, 403);
    if (!hostCarriesNoText(rec.host)) throw bad(ERRORS.hostShape, 422);
    const listed = listedTool(rec, tool);
    if (!listed || typeof listed.url !== "string") throw bad(ERRORS.toolNotListed, 422);
    if (!(Number(listed.priceUsd) > 0)) throw bad(ERRORS.toolNoPrice, 422);
    return { rec, listed, priceMicro: Math.round(listed.priceUsd * 1_000_000) };
  }

  /**
   * Remember where a seller's owner proof was shown from: the network's digest
   * and, when the same call carried a credits key or a wallet proof, that
   * poster's digest. noteRouterBuy reads it so a seller's own purchases do not
   * count for it. Kept COUNT_DAYS; the newest MAX_PROOF_PLACES a seller.
   */
  function noteProofPlace(x, sellerKey, shownFrom, t) {
    if (!isObj(shownFrom)) return;
    const m = isObj(x.proofs[sellerKey]) ? x.proofs[sellerKey] : (x.proofs[sellerKey] = {});
    if (typeof shownFrom.network === "string" && shownFrom.network) m[`n:${shownFrom.network}`] = dayOf(t);
    if (typeof shownFrom.poster === "string" && shownFrom.poster) m[`p:${shownFrom.poster}`] = dayOf(t);
    const keys = Object.keys(m);
    if (keys.length > MAX_PROOF_PLACES) for (const k of keys.sort((a, b) => String(m[a]).localeCompare(String(m[b]))).slice(0, keys.length - MAX_PROOF_PLACES)) delete m[k];
  }

  /** A listed, verified seller answers one open request with one of its own listed tools. The caller has proven it runs `sellerKey` (the owner proof). */
  async function answer({ sellerKey, requestId, input, shownFrom = null }) {
    if (!secret) throw bad(ERRORS.noSecret, 503);
    const body = onlyFields(input, ["seller", "tool"]);
    if (!isBoardId(requestId)) throw bad(ERRORS.notFound, 404);
    const { listed, priceMicro } = sellerTool(sellerKey, body.tool);
    const t = now(), sellerTag = `s:${digest("seller", sellerKey)}`;
    await change((x) => {
      dropEnded(x, t);
      const r = x.requests[requestId];
      if (!r) return { refuse: bad(ERRORS.notFound, 404) };
      if (priceMicro > r.maxMicro) return { refuse: bad(ERRORS.toolOverPrice, 422) };
      // The topic is OURS for the tool (toolTopicOf), never one the seller names on its answer: a tool answers only under the topic we file it under.
      if (!topicTakesTool(r.topic, toolTopicOf(listed.name, listed.text).toolTopic, { request: true })) return { refuse: bad(ERRORS.toolOffTopic, 422) };
      if (r.answers.some((a) => a.seller === sellerKey)) return { refuse: bad(ERRORS.alreadyAnswered, 409) };
      if (r.answers.filter((a) => !a.ours).length >= MAX_ANSWERS_PER_REQUEST) return { refuse: bad(ERRORS.answersFull, 409) };
      if (countOf(x, dayOf(t), sellerTag) >= MAX_ANSWERS_PER_SELLER_DAY) return { refuse: bad(ERRORS.sellerDayFull, 429, { retryAfter: 3600 }) };
      r.answers.push({ id: `a${randomBytes(8).toString("hex")}`, at: t, seller: sellerKey, method: listed.method, route: listed.route, priceMicro });
      bump(x, dayOf(t), sellerTag);
      noteProofPlace(x, sellerKey, shownFrom, t);
      return {};
    });
    return { ok: true, request: requestId, toolId: boardToolId(sellerKey, listed.method, listed.route), priceUsd: listed.priceUsd, note: ANSWERED_NOTE };
  }

  /** The poster deletes one of its own requests. The same answer for one that is not there and one that is not the caller's. */
  async function remove({ id, poster = null, token = null }) {
    const tok = secret && isBoardToken(token) ? digest("token", token) : null;
    if (!isBoardId(id) || (!poster && !tok)) return { ok: true, deleted: false };
    const out = await change((x) => {
      const n = dropEnded(x, now());
      const r = x.requests[id];
      if (!r || !((poster && r.poster === poster) || (tok && r.token === tok))) return n ? { deleted: false } : { skip: true, deleted: false };
      delete x.requests[id];
      return { deleted: true };
    });
    return out.deleted ? { ok: true, deleted: true, note: DELETED_NOTE } : { ok: true, deleted: false };
  }

  /** A listed, verified seller posts an offer for one of its own listed tools (REQUEST_BOARD_OFFERS). */
  async function offer({ sellerKey, input, shownFrom = null }) {
    if (!requestBoardOffersOn(env)) throw bad(ERRORS.offersOff, 404);
    if (!secret) throw bad(ERRORS.noSecret, 503);
    const body = onlyFields(input, ["seller", "topic", "takes", "returns", "tool"]);
    const topic = topicOfInput(body.topic), has = formatOfInput(body.takes, "takes"), wants = formatOfInput(body.returns, "returns");
    const { listed } = sellerTool(sellerKey, body.tool);
    if (!topicTakesTool(topic, toolTopicOf(listed.name, listed.text).toolTopic)) throw bad(ERRORS.toolOffTopic, 422);
    const t = now(), id = `o${randomBytes(8).toString("hex")}`;
    const rec = { id, at: t, exp: t + OFFER_DAYS * DAY_MS, seller: sellerKey, topic, has, wants, method: listed.method, route: listed.route };
    await change((x) => {
      dropEnded(x, t);
      const all = Object.values(x.offers);
      if (all.filter((o) => o.seller === sellerKey).length >= MAX_OFFERS_PER_SELLER) return { refuse: bad(ERRORS.offersSellerFull, 409) };
      if (all.length >= MAX_OFFERS) return { refuse: bad(ERRORS.offersFull, 503, { retryAfter: 3600 }) };
      x.offers[id] = rec;
      noteProofPlace(x, sellerKey, shownFrom, t);
      return {};
    });
    return { ok: true, id, expiresAt: new Date(rec.exp).toISOString(), offer: offerRow(rec), note: OFFER_POSTED_NOTE };
  }
  async function removeOffer({ sellerKey, id }) {
    if (!requestBoardOffersOn(env)) throw bad(ERRORS.offersOff, 404);
    if (!isBoardId(id)) return { ok: true, deleted: false };
    const out = await change((x) => {
      const o = x.offers[id];
      if (!o || o.seller !== sellerKey) return { skip: true, deleted: false };
      delete x.offers[id];
      return { deleted: true };
    });
    return { ok: true, deleted: out.deleted === true };
  }

  /**
   * The router bought `target` (the tool's address, as the buyer's own call
   * pinned it) from `seller` for a buyer, and the run delivered and settled
   * (server.js, where the router's own record is booked). It counts for the
   * seller's board record only when ALL of this holds:
   *   - the buyer holds an open request this seller answered, the answer names
   *     that very tool, and the answer was there before the purchase;
   *   - this buyer was never counted for this seller before (a keyed mark per
   *     buyer and seller, kept as long as the count; deleting a request does
   *     not remove it, erasing the buyer does);
   *   - the request was not posted from, and the purchase not made from, a
   *     network the seller's owner proof was shown from in the last
   *     COUNT_DAYS, nor by a key or wallet sent with that proof.
   *   - the buyer's first payment here (payerSince: the key's own record, or the
   *     wallet's first paid sale) is at least BUYER_HISTORY_DAYS older than the
   *     answer. A key or wallet made for the job is newer than that.
   * WHAT THIS LINKS: a network, a credits key and a wallet seen with the
   * seller's owner proof, and how old the buyer's paying history is. WHAT IT
   * CANNOT LINK: a seller that keeps other keys or wallets, each with a paid
   * call more than BUYER_HISTORY_DAYS old, on networks its proof never came
   * from. Those count, one each. The count is shown only as a range, and no
   * ranking, route or level reads it. `kind`: credits (payer is a key id) or wallet. Counted only
   * with REQUEST_BOARD_OFFERS on. Never throws, and never touches the purchase.
   */
  async function noteRouterBuy({ kind, payer, seller, target = null, network = null } = {}) {
    try {
      if (!requestBoardOffersOn(env) || !secret || typeof payer !== "string" || !payer || typeof seller !== "string" || !seller) return false;
      if (typeof target !== "string" || !target || target.length > 2000) return false;
      if (kind === "wallet" && !/^0x[0-9a-fA-F]{40}$/.test(payer)) return false;
      const poster = posterDigest(secret, kind === "credits" ? "credits" : "wallet", payer);
      // The answered tool whose address is the one bought, as the index lists it now.
      const names = (a) => { const tool = !a.ours && a.seller === seller ? listedTool(safeSeller(seller, a), a) : null; return Boolean(tool) && tool.url === target; };
      await fresh();
      if (mirror && !Object.values(mirror.requests).some((r) => r.poster === poster && r.answers.some(names))) return false;
      // When this key or wallet first paid here, from the server's own records. Unknown counts nothing.
      let since = null;
      try { since = await payerSince({ kind: kind === "credits" ? "credits" : "wallet", payer }); } catch { since = null; }
      if (typeof since !== "number" || !Number.isFinite(since) || since <= 0) return false;
      const aged = (a) => Number(a.at) - since >= BUYER_HISTORY_DAYS * DAY_MS;
      const t = now();
      const out = await change((x) => {
        dropEnded(x, t);
        if (isObj(x.bought[seller]) && Object.hasOwn(x.bought[seller], poster)) return { skip: true };
        const places = isObj(x.proofs[seller]) ? x.proofs[seller] : {};
        if (Object.hasOwn(places, `p:${poster}`) || (network && Object.hasOwn(places, `n:${network}`))) return { skip: true };
        const hit = Object.values(x.requests).find((r) => r.poster === poster && !(r.net && Object.hasOwn(places, `n:${r.net}`)) && r.answers.some((a) => names(a) && Number(a.at) <= t && aged(a)));
        if (!hit) return { skip: true };
        const marks = isObj(x.bought[seller]) ? x.bought[seller] : (x.bought[seller] = {});
        if (Object.keys(marks).length >= MAX_BUYERS_PER_SELLER) return { skip: true };
        marks[poster] = { d: dayOf(t), k: boardKeyId(secret) };
        hit.bought = true; // a bought request is not removed from a full topic (protectedIds)
        const w = isObj(x.wins[seller]) ? x.wins[seller] : { n: 0 };
        x.wins[seller] = { n: (Number(w.n) || 0) + 1, last: dayOf(t) };
        const keys = Object.keys(x.wins);
        if (keys.length > MAX_WINS) for (const k of keys.sort((a, b) => String(x.wins[a].last).localeCompare(String(x.wins[b].last))).slice(0, keys.length - MAX_WINS)) { delete x.wins[k]; delete x.bought[k]; }
        return { counted: true };
      });
      return out.counted === true;
    } catch (e) { log(`[request-board] a router purchase was not counted (${String(e?.message || e).slice(0, 80)})`); return false; }
  }
  /** A seller's board record from the copy in memory: { answersBought } or null while REQUEST_BOARD_OFFERS is off or the copy cannot be served. */
  function recordOf(sellerKey) {
    if (!requestBoardOffersOn(env) || !usable()) return null;
    return { answersBought: boughtRange(mirror.wins?.[sellerKey]?.n) };
  }

  /** The operator's weekly summary: topics and counts only, never wording. It posts nothing. */
  async function weekly() {
    if (!(await fresh()) || !usable()) throw storeDown();
    const t = now();
    // The last whole week, Monday to Sunday, UTC.
    const today = new Date(dayOf(t)), dow = (today.getUTCDay() + 6) % 7;
    const end = today.getTime() - dow * DAY_MS - DAY_MS, start = end - 6 * DAY_MS;
    const sum = new Map();
    for (const [d, m] of Object.entries(mirror.days)) if (d >= dayOf(start) && d <= dayOf(end) && isObj(m)) for (const [topic, n] of Object.entries(m)) sum.set(topic, (sum.get(topic) || 0) + (Number(n) || 0));
    const topics = [...sum].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([topic, requests]) => ({ topic, topicLabel: topicLabel(topic), requests }));
    return {
      what: "Requests posted on the request board, counted by topic. Topics and counts only: no description and nothing about a poster.",
      lastWeek: { from: dayOf(start), to: dayOf(end), requests: topics.reduce((a, r) => a + r.requests, 0), topics },
      last7Days: { topics: wanted(t, 7, 100) },
      openNow: liveRequests(t).length,
      postsNothing: true,
    };
  }

  /** Delete what has ended. Runs under a lease, so one server sweeps at a time. */
  const sweep = leased("request-board-sweep", { failOpen: true }, async () => {
    const t = now();
    let removed = 0;
    await change((x) => { removed = dropEnded(x, t); return removed ? {} : { skip: true }; });
    return { removed };
  });
  /** Whether the store, as last read, holds anything at all (a request, an offer, a note, a count or a code). /privacy describes the board while it does. */
  // Never read, and a read has failed: the store may hold data, so nothing is assumed empty (a server with the switch off says so on /privacy until a read succeeds).
  let readFailed = false;
  const holdsData = () => (!mirror ? readFailed : ["requests", "removed", "offers", "wins", "bought", "proofs", "days", "rate"].some((k) => Object.keys(mirror[k] || {}).length > 0));
  let timers = [], retry = null, stopped = false;
  const RETRY_MAX_MS = 5 * 60_000;
  /**
   * Start the mirror's refresh and the sweep. With the switch off the store is
   * read once: an empty one starts nothing, and one that still holds data
   * keeps the refresh and the sweep, so what was posted while the board was on
   * is still deleted on time (and /privacy can say what is held until then).
   * A read that fails is tried again, each wait twice the last up to five
   * minutes, until one succeeds; until then the store counts as holding data.
   */
  async function start(wait = retryMs) {
    if (timers.length) return;
    stopped = false;
    if (!requestBoardOn(env)) {
      if (!(await fresh({ force: true }))) {
        readFailed = true;
        if (!stopped && !retry) { retry = setTimeout(() => { retry = null; void start(Math.min(wait * 2, RETRY_MAX_MS)); }, wait); retry.unref?.(); }
        return;
      }
      if (!holdsData() || timers.length) return;
    }
    const tick = () => { sweep().catch((e) => log(`[request-board] sweep failed (${String(e?.message || e).slice(0, 80)})`)); };
    const read = () => { void fresh({ force: true }); };
    timers = [setTimeout(read, 1_000), setInterval(read, MIRROR_MS), setTimeout(tick, 60_000), setInterval(tick, BOARD_SWEEP_MINUTES * 60_000)];
    for (const x of timers) x.unref?.();
  }
  function stop() { stopped = true; clearTimeout(retry); retry = null; for (const x of timers) { clearTimeout(x); clearInterval(x); } timers = []; }

  return {
    post, answer, remove, mine, mineSync, removed, removedSync, feed, feedSliced, fresh, offer, removeOffer, noteRouterBuy, recordOf, weekly, sweep, start, stop,
    holdsData, sweeping: () => timers.length > 0, retrying: () => retry !== null,
    poster: (kind, id) => (secret ? posterDigest(secret, kind, id) : null),
    network: (key) => (secret && key ? digest("net", key) : null),
    ready: () => Boolean(secret),
    _doc: doc, _mirror: () => mirror,
  };
}
