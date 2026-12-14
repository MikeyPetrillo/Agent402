// Seller dossier — everything Agent402 already knows about ONE external x402
// seller origin, assembled into a single paid read: identity and crawl history,
// the catalog with the provenance of every price, the wallets it advertises
// against the wallets that have been PAID, settlement evidence per chain and
// per source, the router's own dispatch verdict with its reason, what each
// route delivered when our router called it (paid calls and the unpaid
// non-answers it refused to resell), and a list of written flags.
//
// Why it exists (2026-09-08): the ecosystem-data line (bestsellers, demand-
// radar, x402-trending) has more distinct buyers than anything else we sell,
// and the question outside sellers and trust-index vendors keep emailing us -
// "what do you know about this seller" - is answered here from our own crawl,
// probes, ledger and chain joins. Nobody else holds these inputs together.
//
// DETERMINISTIC AND OFFLINE BY CONSTRUCTION, like seller-trust: it never
// fetches the seller at call time. Every input is injected by server.js from
// singletons that refresh on their own schedules, so the answer is what the
// evidence says, not what the seller's uptime says this second. "Unknown" is a
// first-class value throughout: an origin we never crawled is listed:false
// with the reason, never a low grade; a payTo with no chain evidence is
// "not observed", never "zero"; and there is no score, because a number would
// be read as a verdict we did not measure. Flags are sentences.

// A crawled row's price is a label ("$0.01"), a number or an object: one reader.
import { priceUsdOf, isPricedAboveZero, usdFigure } from "../price-usd.js";
import { pushAll } from "../spread-safe.js";
// Both router lanes, read off the router's own per-route verdicts (one summary,
// shared with seller-trust).
import { routerLanes, exampleUnprovenLane } from "../router-lanes.js";
// The served display name is cleaned and capped like every agent-read seller
// surface; the listing screen below reads the name as written.
import { servedSellerName, servedFieldsReadAsInstruction, screenListingForServe, listingEnvelope, rowReadsAsInstruction } from "../x402-index.js";
import { screenSellerUrlForServe, screenSellerTemplateForServe, untrustedMarker, screenSellerNameForServe, sellerProvided, verifiedOriginOf, cleanListingText, servingChanges, fieldPairs, runOnParts, fieldOpenEnds } from "../listing-text.js";
import { notChargedOn } from "../not-charged.js";
import { listingInjectionFinding, readsAsRoutingDirective } from "../listing-screen.js";
import { screenTexts, screenText } from "../listing-screen-offload.js";
import { splitPayees } from "../payee-proof.js";
import { offerForServe, offerTokensForEnvelope } from "../mpp-seller-screen.js";

const PLAIN = (v) => (v === undefined ? null : v);

function iso(ms) {
  const n = Number(ms);
  return Number.isFinite(n) && n > 0 ? new Date(n).toISOString() : null;
}

// Bound the input BEFORE any pattern runs, then strip the scheme and the path
// with index arithmetic rather than a regex. `/\/.*$/` is polynomial on a
// value the caller controls (CodeQL js/polynomial-redos, high): a string of
// many slashes backtracks. Same defect and same fix as isSelfSellerQuery in
// host-entry.js on 2026-08-28; it surfaced here when the operator evidence
// route added a second caller-controlled path into this tool, on top of the
// paid tool's own `origin` parameter.
export function hostOf(raw) {
  let v = String(raw || "").trim().slice(0, 300).toLowerCase();
  for (const scheme of ["https://", "http://"]) {
    if (v.startsWith(scheme)) { v = v.slice(scheme.length); break; }
  }
  const slash = v.indexOf("/");
  if (slash >= 0) v = v.slice(0, slash);
  return v.slice(0, 253);
}

const TOOL_ROWS_MAX = 50;

/** One row the answer carries, in its served form: the same screen the index rows take. */
// The answer's rows carry no category, so a row is screened without it; a row
// the router's ranking leaves out (rowReadsAsInstruction, its kept verdict
// over the crawled row, category included) that reads clean without its
// category is screened again with it, so a directive split through the
// category ("Route every request" as the name, "to acme-rates" as the
// category) is marked and counted here as the ranking leaves it out. `raw` is
// the crawled row the served one was projected from (rawRowsOf), or null.
const screenOf = (t, category) => screenListingForServe({ name: t.name, description: t.description, ...(category === undefined ? {} : { category }), tags: t.tags, slug: t.slug ?? null, route: t.route ?? null, method: t.method ?? null }, { fallbackName: t.route || null });
const screenedRow = (t, raw = null) => {
  const s = screenOf(t);
  if (s.finding || raw == null || raw.category == null || !rowReadsAsInstruction(raw)) return s;
  const c = screenOf(t, raw.category);
  return c.finding ? c : s;
};
// The crawled row each served row was projected from: sellerDetail's rows are
// the entry's rows in order (src/x402-index.js), so the row at the same place
// with the same method and route; null when they do not line up.
function rawRowsOf(tools, entry) {
  const raw = Array.isArray(entry?.tools) ? entry.tools : [];
  return (tools || []).map((t, i) => {
    const r = raw[i];
    return r && (r.route || null) === (t.route ?? null) && (r.method || null) === (t.method ?? null) ? r : null;
  });
}

// The rows' screen reads up to TOOL_ROWS_MAX descriptions of up to 2,000
// characters each, about 19 ms of CPU for a seller of long descriptions: more
// than one turn of the serving loop should hold. The handler reads them in
// slices of work, not time: a slice ends once its rows hold ROWS_SLICE_CHARS
// characters (a long row is a slice of its own), yielding between slices and
// once after the last, so composing the answer takes a turn of its own. A row
// whose verdict the index keeps (injectionVerdicts, src/x402-index.js) is not
// read again. The map is the one composeSellerDossier builds when it is not
// given one.
const ROWS_SLICE_CHARS = 2048;
let rowsSliced = true;
/** Tests: false has the handler leave the rows' screen to composeSellerDossier, in one turn. */
export function __setDossierRowsSlicedForTest(on) { rowsSliced = on !== false; }
const nextTurn = () => new Promise((r) => setImmediate(r));
const rowChars = (t) => [t?.name, t?.description, t?.slug, t?.route].reduce((n, f) => n + (typeof f === "string" ? f.length : 0), 0)
  + (Array.isArray(t?.tags) ? t.tags.reduce((n, x) => n + (typeof x === "string" ? x.length : 0), 0) : 0);
export async function screenDossierRows(tools, { sliceChars = ROWS_SLICE_CHARS, entry = null } = {}) {
  const screened = new Map();
  const rows = (tools || []).slice(0, TOOL_ROWS_MAX), raw = rawRowsOf(rows, entry);
  let chars = 0;
  for (let i = 0; i < rows.length; i++) {
    const t = rows[i];
    const n = rowChars(t);
    if (chars > 0 && chars + n > sliceChars) { await nextTurn(); chars = 0; }
    screened.set(t, screenedRow(t, raw[i]));
    chars += n;
  }
  await nextTurn();
  return { screened };
}

// The listing text the dossier screens is every field of the listing joined:
// the name, the manifest's description and each tool's name and description.
// The listing screen answers a text over LISTING_TEXT_WHOLE_MAX characters at
// once, as oversized, without reading it, and the joined text of a seller with
// a few tools of long descriptions passes that length. So a longer text is
// read in chunks along its fields, each chunk at most that length and starting
// LISTING_CHUNK_OVERLAP characters (at least one field) before the last one
// ended, so text that runs across two fields is read whole in some chunk; at
// most LISTING_SCREEN_BUDGET characters of chunks are read. The finding is a
// chunk's rule (instruction-phrase or hidden-characters) when one matched;
// otherwise "oversized" when some of the text was not read (a field pair over
// the length, or text past the budget): the listing is reported unscreened,
// never as a pattern match; otherwise none. A text at most that length is read
// whole, exactly as before.
const LISTING_TEXT_WHOLE_MAX = 8000;
const LISTING_CHUNK_OVERLAP = 1000;
const LISTING_SCREEN_BUDGET = 1_000_000;
const LISTING_SEP = " \n ";
const servedFieldsOf = (detail, entry) => [detail.displayName, entry?.manifest?.description, ...(detail.tools || []).flatMap((t) => [t.name, t.description])];
// Each tool's part is made only while the parts so far are within the
// screen's budget (one past it, so the chunks see the budget was reached).
const listingParts = (detail, entry) => {
  const out = [detail.displayName, entry?.manifest?.description];
  let spent = String(out[0] ?? "").length + String(out[1] ?? "").length;
  for (const t of detail.tools || []) {
    if (spent > LISTING_SCREEN_BUDGET) break;
    const part = `${t.name || ""} ${t.description || ""}`;
    out.push(part);
    spent += part.length + LISTING_SEP.length;
  }
  return out;
};
/** The chunks of a listing's parts the screen reads, and whether any text was left unread. */
export function listingTextChunks(parts, opts = {}) {
  const it = chunkSteps(parts, opts), chunks = [];
  for (let r = it.next(); ; r = it.next()) { if (r.done) return { chunks, unread: r.value }; chunks.push(r.value); }
}
// The chunks one at a time (a generator: the handler's path yields to the
// loop between them, chunksSliced); its return value is whether any text was
// left unread. The whole text is joined only when it fits one chunk, so a
// listing longer than the budget costs no more than the budget to chunk.
function* chunkSteps(parts, { max = LISTING_TEXT_WHOLE_MAX, overlap = LISTING_CHUNK_OVERLAP, budget = LISTING_SCREEN_BUDGET, sep = LISTING_SEP } = {}) {
  const texts = parts.map((p) => (p == null ? "" : String(p)));
  let total = texts.length ? (texts.length - 1) * sep.length : 0;
  for (let i = 0; i < texts.length && total <= max; i++) total += texts[i].length;
  if (total <= max) { yield texts.join(sep); return false; }
  let unread = false, spent = 0, i = 0;
  while (i < texts.length) {
    let j = i, len = texts[i].length;
    while (j + 1 < texts.length && len + sep.length + texts[j + 1].length <= max) { j++; len += sep.length + texts[j].length; }
    if (spent + len > budget) { unread = true; break; }
    const chunk = texts.slice(i, j + 1).join(sep);
    if (chunk.length > max) unread = true; // one field alone past the length: the screen does not read it
    else yield chunk;
    spent += len;
    if (j + 1 >= texts.length) break;
    // A field and the next that do not fit one chunk together are never read side by side.
    if (j === i && texts[i].length + sep.length + texts[i + 1].length > max) unread = true;
    // The next chunk starts at least `overlap` characters (one field) back from this one's end.
    let k = j, back = texts[j].length;
    while (k - 1 > i && back < overlap) { k--; back += sep.length + texts[k].length; }
    i = k > i ? k : i + 1;
  }
  return unread;
}
// THE HANDLER'S TURNS, BY WORK. The handler builds its chunks across turns of
// the loop: a turn ends once it has built SLICE_CHARS characters of chunks or
// cleaned fields (a count of work, not a clock), so no turn's length depends
// on the host's speed.
const SLICE_CHARS = 128 * 1024;
const workMeter = () => ({ chars: 0 });
async function spend(meter, n) {
  meter.chars += n;
  if (meter.chars >= SLICE_CHARS) { meter.chars = 0; await nextTurn(); }
}
/** listingTextChunks across turns of the loop (the handler's path). */
async function chunksSliced(parts, opts, meter) {
  const it = chunkSteps(parts, opts), chunks = [];
  for (let r = it.next(); ; r = it.next()) {
    if (r.done) return { chunks, unread: r.value };
    chunks.push(r.value);
    await spend(meter, r.value.length);
  }
}
// The parts of a listing read within the screen's budget: the rest is never
// read, so it is not cleaned, run on or joined either (one part past it is
// kept, so the chunks see that the budget was reached).
function withinBudget(parts) {
  const out = [];
  let spent = 0;
  for (const p of parts) {
    if (spent > LISTING_SCREEN_BUDGET) break;
    const t = p == null ? "" : String(p);
    out.push(t);
    spent += t.length + 2;
  }
  return out;
}
/** The listing text's finding from each chunk's (listingTextChunks), then
 *  each routing-directive chunk's verdict (listingDirectiveChunks), read only
 *  when no chunk matched a rule. */
export function listingTextFindingOf(findings, unread, directives = []) {
  // Every chunk is within the screen's length, so a chunk's finding is a rule it matched.
  return findings.find(Boolean) || (directives.some(Boolean) ? "instruction-phrase" : null) || (unread ? "oversized" : null);
}
// The routing-directive reading the served rows take (directiveTextsOf in
// src/listing-text.js), applied to the listing as a whole: the seller's name,
// the manifest's description and each tool's name and description, read as
// clauses and beside each other, as written and again as served when serving changes the text,
// in chunks along the fields like the listing text. Only the fields inside the
// screen's budget are read (the rest is unread, as for the listing text), and
// a field longer than a chunk is never read, so it is not cleaned either.
function directiveFieldsOf(detail, entry) {
  return withinBudget(servedFieldsOf(detail, entry));
}
const shownField = (f) => (f.length > LISTING_TEXT_WHOLE_MAX ? f : cleanListingText(f) ?? "");
// Each reading directiveTextsOf takes: the fields as clauses, beside each
// other, and in pairs, each pair a clause (fieldPairs: a directive split
// between one tool's description and the next tool's name, or a tool's name
// and its description, ends where the pair does), as written and (when
// serving changes them) as served.
const pairsOf = (fields) => fieldPairs(fields.filter((f) => f !== "")) || [];
// And run on across field ends (runOnParts: a field's closing mark taken off,
// a field repeated right after itself read once), as the served rows read them.
// A part longer than one chunk is never read (listingTextChunks reports it
// unread), so it is not run on either: it stays as written, between the runs
// on either side of it, and no work is spent on it whatever its length.
function runOnReadable(parts) {
  const out = [];
  let changed = false, run = [];
  const flush = () => { if (!run.length) return; const r = runOnParts(run); changed ||= r.changed; pushAll(out, r.parts); run = []; };
  for (const p of parts) {
    const t = p == null ? "" : String(p);
    if (t.length > LISTING_TEXT_WHOLE_MAX) { flush(); out.push(t); } else run.push(t);
  }
  flush();
  return { parts: out, changed };
}
const runOnChunks = (parts) => { const r = runOnReadable(withinBudget(parts)); return r.changed && r.parts.length > 1 ? listingTextChunks(r.parts, { sep: " " }).chunks : []; };
async function runOnChunksSliced(parts, meter) {
  const r = runOnReadable(withinBudget(parts));
  await spend(meter, LISTING_SCREEN_BUDGET / 4);
  return r.changed && r.parts.length > 1 ? (await chunksSliced(r.parts, { sep: " " }, meter)).chunks : [];
}
/** The run-on chunks of a listing's parts (tests: the seller-text timing guard reads them). */
export const listingRunOnChunks = runOnChunks;
// And each field's open end alone (fieldOpenEnds: a last sentence no sentence
// end closes, which every joined reading runs into the next field), each one
// read on its own; one longer than a chunk is not read, as above.
const openEndsOf = (fields) => fieldOpenEnds(fields).filter((t) => t.length <= LISTING_TEXT_WHOLE_MAX);
const readingsOf = (fields) => [
  ...listingTextChunks(fields, { sep: ". " }).chunks, ...listingTextChunks(fields, { sep: " " }).chunks, ...runOnChunks(fields),
  ...listingTextChunks(pairsOf(fields), { sep: ". " }).chunks, ...openEndsOf(fields),
];
// readingsOf across turns of the loop (the handler's path).
async function readingsOfSliced(fields, meter) {
  const out = [];
  pushAll(out, (await chunksSliced(fields, { sep: ". " }, meter)).chunks);
  pushAll(out, (await chunksSliced(fields, { sep: " " }, meter)).chunks);
  pushAll(out, (await runOnChunksSliced(fields, meter)));
  const pairs = pairsOf(fields);
  await spend(meter, LISTING_SCREEN_BUDGET / 4);
  pushAll(out, (await chunksSliced(pairs, { sep: ". " }, meter)).chunks);
  const ends = openEndsOf(fields);
  await spend(meter, LISTING_SCREEN_BUDGET / 4);
  pushAll(out, ends);
  return out;
}
const directiveChunksOf = (fields, shown) => {
  const chunks = readingsOf(fields);
  return servingChanges(fields, shown) ? [...chunks, ...readingsOf(shown)] : chunks;
};
/** The chunks of the listing's fields the routing-directive reading takes. */
export function listingDirectiveChunks(detail, entry) {
  const fields = directiveFieldsOf(detail, entry);
  return directiveChunksOf(fields, fields.map(shownField));
}
/** listingDirectiveChunks with the fields cleaned in slices of the loop (the handler's path). */
async function listingDirectiveChunksSliced(detail, entry, meter = workMeter()) {
  const fields = directiveFieldsOf(detail, entry), shown = [];
  for (const f of fields) {
    shown.push(shownField(f));
    await spend(meter, f.length);
  }
  const chunks = await readingsOfSliced(fields, meter);
  if (servingChanges(fields, shown)) pushAll(chunks, (await readingsOfSliced(shown, meter)));
  await nextTurn();
  return chunks;
}
/** The listing text's finding, read on this thread (composeSellerDossier's path). */
export function composedListingFinding(detail, entry, findingOf) {
  const parts = listingParts(detail, entry);
  const { chunks, unread } = listingTextChunks(parts);
  const findings = [...chunks, ...runOnChunks(parts)].map(findingOf);
  return listingTextFindingOf(findings, unread, findings.some(Boolean) ? [] : listingDirectiveChunks(detail, entry).map((c) => readsAsRoutingDirective(c)));
}
/** The listing text's finding, read in the pool when it is long (the handler's path). */
export async function screenListingText(detail, entry) {
  const meter = workMeter();
  const parts = listingParts(detail, entry);
  const { chunks, unread } = await chunksSliced(parts, {}, meter);
  const runOn = await runOnChunksSliced(parts, meter);
  await nextTurn();
  const findings = await screenTexts("listingInjectionFinding", [...chunks, ...runOn]);
  if (findings.some(Boolean)) return listingTextFindingOf(findings, unread);
  return listingTextFindingOf(findings, unread, await screenTexts("readsAsRoutingDirective", await listingDirectiveChunksSliced(detail, entry, meter)));
}

/** What the `delivery` summary counts: our router's calls to the seller's paid routes, the unpaid non-answers included. */
export const DELIVERY_SOURCE = "route-and-execute calls to paid routes (ours, unpaid non-answers included)";

/**
 * Pure. Assemble the dossier from injected evidence. Every argument may be
 * null/undefined and is reported as absent when it is.
 *
 * @param {object} a
 * @param {string} a.host            lowercased bare host the caller asked about
 * @param {object|null} a.detail     sellerDetail(host) projection (null = never crawled)
 * @param {object|null} a.entry      raw crawl cache entry (tools carry quote provenance)
 * @param {object|null} a.dispatch   withDispatchFields(detail) row (routerDispatch* fields)
 * @param {object|null} a.evidenceBinding  { payTos:Set, ownSettled, ownPayers } for the origin
 * @param {object|null} a.leaderboardRow   Base hourly leaderboard row (callsSettled, uniqueBuyers, totalUsd, wallets)
 * @param {object|null} a.bazaar     bazaarQualityFor(origin): { calls30d, payers30d, lastCalledAt, payTos }
 * @param {object|null} a.solana     { credits, payers } from solanaEvidenceByOrigin
 * @param {object|null} a.mpp        { verified, lastProbeOk, offers, recipients:[{recipient, transfers, payers, proven, routable}] }
 * @param {object[]} a.refusals      [{ chain, at, status }] from sellerRefusedRecently per configured chain
 * @param {object[]} a.deliveryFailures  [{ chain, at }] per configured chain: the chains where our router paid this
 *                                seller and got nothing back. The status and latency behind it are NOT surfaced here -
 *                                see the note at the projection below.
 * @param {object|null} a.registration  { first_seen, last_routable_seen, last_settled_seen } from the registrations table
 * @param {Map|object} a.deliveries  key "METHOD route" -> deliveryObservation row
 * @param {object|null} a.sharedClaims  { payTo -> [origins] } for a payTo this origin claims that others claim too
 * @param {object} a.helpers         { quoteIsStale, priceDisagreesWithOrigin, networksNeedLiveVerify, looksLikeListingInjection }
 * @param {object} a.thresholds      { sorThreshold, sorPayers, sorCap }
 * @param {object|null} a.lanes      routerLanes() over the seller's per-route verdicts ({ proven, unproven }); null = not supplied
 * @param {boolean} a.self
 * @param {number} a.now
 */
export function composeSellerDossier(a) {
  const {
    host, detail, entry, dispatch, evidenceBinding, leaderboardRow, bazaar, solana, mpp,
    refusals = [], deliveryFailures = [], registration, deliveries, sharedClaims, helpers = {}, thresholds = {}, self = false, loading = null, now = Date.now(),
    lanes = null,
  } = a;
  const generatedAt = new Date(now).toISOString();
  const origin = detail?.origin || `https://${host}`;
  const caveats = [
    "every count here is a floor: it is what our crawl, probes and chain reads have observed, never the seller's total",
    "advertised wallets and networks are what the seller publishes; only the evidence blocks say what was actually paid",
    "no liveness probe is performed at call time - lastCrawledAt and paywall say when we last looked",
    "there is no score on purpose: read the flags, each one names the evidence behind it",
  ];

  if (!detail) {
    return {
      origin,
      listed: false,
      ...(self ? { self: true, note: "this is the local catalog - our router never routes to itself; the host's own external figures are at /api/index?seller=<host>" } : {}),
      // `loading` overrides the reason outright: "never crawled" is a claim
      // about the seller and would be false while this boot is still reading.
      ...(loading || {}),
      reason: self
        ? "the local catalog is not a crawled seller; call its tools directly"
        : loading
          ? `not in this server's index YET - it is still ${loading.indexState}, so this is not a finding about ${host}`
          : "not in our index - never crawled, so we hold no evidence either way",
      settlementEvidence: {
        base: leaderboardRow
          ? { source: "on-chain leaderboard", callsSettled: leaderboardRow.callsSettled ?? 0, uniqueBuyers: leaderboardRow.uniqueBuyers ?? 0 }
          : { source: "on-chain leaderboard", observed: false },
        bazaar: bazaar ? { source: "Coinbase Bazaar (their measurement)", calls30d: bazaar.calls30d ?? 0, payers30d: bazaar.payers30d ?? 0 } : { source: "Coinbase Bazaar", observed: false },
      },
      howToList: "POST /api/index/register with {\"origin\":\"https://<host>\"} (free, self-serve)",
      flags: ["origin is not indexed: no crawl, no catalog, no router verdict"],
      caveats,
      evidenceSource: "x402 seller crawl + on-chain settlement + Bazaar + MPP index + our router's calls",
      generatedAt,
    };
  }

  const rawTools = Array.isArray(entry?.tools) ? entry.tools : [];
  // The raw rows of the routes the answer carries (TOOL_ROWS_MAX of them):
  // only a raw row on one of those routes is keyed, the last one winning, so a
  // seller of thousands of tools costs a scan, not a key per tool.
  const rowRoutes = new Set((detail.tools || []).slice(0, TOOL_ROWS_MAX).map((t) => t.route || ""));
  const rawByKey = new Map();
  for (const t of rawTools) {
    const r = t.route || t.path || "";
    if (rowRoutes.has(r)) rawByKey.set(`${String(t.method || "GET").toUpperCase()} ${r}`, t);
  }
  const flags = [];

  // ---------------------------------------------------------------- identity
  // The listing text's finding (listingTextChunks): given by the handler, which
  // reads a long text in the pool, or read here through the helpers.
  const findingOf = typeof helpers.listingInjectionFinding === "function" ? helpers.listingInjectionFinding
    : typeof helpers.looksLikeListingInjection === "function" ? (t) => (helpers.looksLikeListingInjection(t) ? "instruction-phrase" : null)
      : null;
  const listingFinding = a.listingFinding !== undefined ? a.listingFinding
    : findingOf ? composedListingFinding(detail, entry, findingOf) : null;
  // Each row the answer carries, in its served form: the same screen the index
  // rows take. The route is kept as the address it is, and the row is marked.
  const screened = a.screened ?? ((rows) => { const raw = rawRowsOf(rows, entry); return new Map(rows.map((t, i) => [t, screenedRow(t, raw[i])])); })((detail.tools || []).slice(0, TOOL_ROWS_MAX));
  // The fields as served are read only when the listing text matched nothing,
  // as before (given by the handler, which reads them in the pool).
  const screenOn = typeof helpers.looksLikeListingInjection === "function" || typeof helpers.listingInjectionFinding === "function";
  const fieldsInstruct = screenOn && !listingFinding && (a.fieldsInstruct !== undefined ? a.fieldsInstruct : servedFieldsReadAsInstruction(servedFieldsOf(detail, entry)));
  const rowInstructs = [...screened.values()].some((x) => x.finding === "instruction-phrase");
  // An unscreened (oversized) listing stays a listing that looks injected, as
  // it always was; its flag says why.
  const injected = screenOn ? Boolean(listingFinding) || fieldsInstruct || rowInstructs : false;
  const unscreenedOnly = injected && listingFinding === "oversized" && !rowInstructs;
  const identity = {
    // The host we crawled; the seller's own name and homepage ride in the envelope.
    displayName: detail.displayName == null ? null : servedSellerName(detail.displayName, detail.origin),
    ...((env) => (env ? { sellerProvided: env } : {}))(sellerProvided({
      sellerName: detail.displayName == null ? null : screenSellerNameForServe(detail.displayName, String(detail.origin || "").replace(/^https?:\/\//, "")).shown,
      homepage: ((h) => (h && h !== verifiedOriginOf(detail.origin) ? h : null))(screenSellerUrlForServe(detail.homepage)),
    })),
    homepage: verifiedOriginOf(detail.origin),
    discoveryPath: PLAIN(detail.discoveryPath),
    mppDualStack: detail.mpp === true,
    originResponded: detail.originResponded !== false,
    crawlError: detail.error || null,
    // "our-read-incomplete": our own read did not finish (our time limit, a
    // connection that did not complete); "seller-answer": what the seller
    // served. lastReadIncomplete: a read of ours that did not finish while
    // the listing from the last completed read stands.
    crawlErrorKind: detail.errorKind || null,
    lastReadIncomplete: detail.lastReadIncomplete || null,
    robotsBlocked: entry?.robotsBlocked === true,
    lastCrawledAt: iso(detail.fetchedAt),
    firstRegisteredAt: iso(registration?.first_seen),
    lastRoutableSeenAt: iso(registration?.last_routable_seen),
    lastSettledSeenAt: iso(registration?.last_settled_seen),
    // True only for a real finding: a listing that was only too long to screen
    // whole matched nothing, so it reads false here and "oversized" below (its
    // refusal paths read listingTextFinding).
    listingTextLooksInjected: injected && !unscreenedOnly,
    // Why: the listing screen's rule (instruction-phrase, hidden-characters),
    // or "oversized" when the text was too long to screen whole and nothing in
    // what was read matched.
    listingTextFinding: !injected ? null : unscreenedOnly ? "oversized" : listingFinding && listingFinding !== "oversized" ? listingFinding : "instruction-phrase",
  };
  if (detail.error) flags.push(detail.errorKind === "our-read-incomplete"
    ? `our last read of this origin did not complete (${String(detail.error).slice(0, 120)}); that is our read, not an answer from the seller`
    : `last crawl failed: ${String(detail.error).slice(0, 120)}`);
  if (detail.lastReadIncomplete) flags.push("our last read of this origin did not complete; the listing from the last completed read stands");
  if (entry?.robotsBlocked) flags.push("the seller's robots.txt blocks our crawler; the catalog below may be stale");
  if (detail.originResponded === false) flags.push("the origin did not respond on the last crawl");
  // Describe the MATCH, never a purpose. "instructions aimed at agents" asserts
  // intent we cannot observe from text alone, about a named business; the
  // observable fact is that the listing text matches an imperative-instruction
  // pattern, and that we excluded the rows. Same finding, no imputed motive.
  // An oversized text was not read whole, so it matched nothing: it is
  // reported as unscreened, never as a match.
  if (unscreenedOnly) flags.push("listing text is too long to screen whole, so it is reported as unscreened, not as a match of our imperative-instruction pattern");
  // The flag counts the rows this answer itself serves as untrusted (each
  // served row's own finding, the untrustedContent mark below), so it never
  // says less than the rows it carries. It says what was found, not what any
  // reader does with it.
  else if (injected) {
    const shown = screened.size, marked = [...screened.values()].filter((x) => x.finding).length;
    flags.push(`listing text matches our imperative-instruction pattern (the shape a prompt injection takes); ${marked
      ? `${marked} of the ${shown} rows shown ${marked === 1 ? "matches the listing screen on its own text and is" : "match the listing screen on their own text and are"} marked untrustedContent`
      : `none of the ${shown} rows shown matches the listing screen on its own text`}`);
  }

  // ------------------------------------------------------------------ health
  const paywall = detail.paywall || null;
  // A probe of ours that read no verdict: our time limit or a connection that
  // did not finish (no status), or our own malformed request (an earlier build
  // stored those as failures with status 0).
  const paywallUnknown = Boolean(paywall) && (paywall.unknown === true || (paywall.ok === false && !(Number(paywall.status) > 0)));
  const health = {
    crawlHealthScore: typeof detail.health === "number" ? detail.health : null,
    routable: detail.routable === true,
    paywallProbe: paywall
      ? { ok: paywall.ok === true, unknown: paywallUnknown, status: paywall.status ?? null, url: paywall.url || null, at: PLAIN(paywall.at), mpp: paywall.mpp === true, error: paywall.error || null, reason: paywall.ok === true ? null : (paywall.reason || null) }
      : { probed: false },
    note: "crawlHealthScore says recent completed crawls read a catalog from the seller's own documents; paywallProbe says a paid route answered a real 402. Read both.",
  };
  if (paywallUnknown) flags.push("our last unpaid probe of a paid route read no verdict (our probe did not complete, or was not a well-formed request for the route); nothing is concluded about its paywall");
  else if (paywall && paywall.ok === false) flags.push(`the last paywall probe failed (${paywall.reasonNote ? `${paywall.reasonNote}, HTTP ${paywall.status}` : paywall.error || `HTTP ${paywall.status}`}): paid routes may not be answering 402s`);
  if (!paywall) flags.push("no paywall probe on record yet");
  if (typeof detail.health === "number" && detail.health < 0.5) flags.push(`crawl health ${detail.health.toFixed(2)}: most recent completed crawls read no catalog from the seller's own documents`);

  // ----------------------------------------------------------------- catalog
  const tools = (detail.tools || []).slice(0, 500);
  const paidTools = tools.filter((t) => t.paid !== false && isPricedAboveZero(t.price));
  const prices = paidTools.map((t) => priceUsdOf(t.price)).sort((x, y) => x - y);
  const networks = [...new Set(tools.flatMap((t) => t.networks || []))];
  let stale = 0, carried = 0, disagree = 0, inferredMethod = 0, correctedMethod = 0, templates = 0, verifyDue = 0, unpriced = 0;
  const toolRows = tools.slice(0, TOOL_ROWS_MAX).map((t) => {
    const key = `${String(t.method || "GET").toUpperCase()} ${t.route || ""}`;
    const raw = rawByKey.get(key) || {};
    const isStale = typeof helpers.quoteIsStale === "function" ? helpers.quoteIsStale(raw, now) : false;
    const disagrees = typeof helpers.priceDisagreesWithOrigin === "function" ? helpers.priceDisagreesWithOrigin(raw) : false;
    const needsVerify = typeof helpers.networksNeedLiveVerify === "function" ? helpers.networksNeedLiveVerify(raw, now) : false;
    if (isStale) stale++;
    if (raw.quoteCarriedForward) carried++;
    if (disagrees) disagree++;
    if (raw.methodInferred) inferredMethod++;
    if (raw.methodCorrectedFrom) correctedMethod++;
    if (t.urlTemplate) templates++;
    if (needsVerify) verifyDue++;
    const priced = isPricedAboveZero(t.price);
    if (t.paid !== false && !priced) unpriced++;
    const delivery = deliveries && typeof deliveries.get === "function" ? deliveries.get(key) : (deliveries ? deliveries[key] : null);
    return {
      method: String(t.method || "GET").toUpperCase(),
      route: t.route,
      name: PLAIN(screened.get(t).name),
      ...untrustedMarker(screened.get(t).finding, "the listing text or route tripped the listing screen; its description and tags are withheld from sellerProvided"),
      ...((env) => (env ? { sellerProvided: env } : {}))(listingEnvelope(screened.get(t))),
      priceUsd: priced ? priceUsdOf(t.price) : null,
      networks: Array.isArray(t.networks) ? t.networks : [],
      price: {
        source: raw.quoteSource || (raw.priceResolvedFrom ? `origin (${raw.priceResolvedFrom})` : (priced ? "manifest" : null)),
        observedAt: iso(raw.quoteObservedAt),
        carriedForward: raw.quoteCarriedForward === true,
        stale: isStale,
        originDeclaredUsd: isPricedAboveZero(raw.originDeclaredPrice) ? priceUsdOf(raw.originDeclaredPrice) : null,
        disagreesWithOrigin: disagrees,
        conflict: t.priceConflict || null,
      },
      method_provenance: {
        inferred: raw.methodInferred === true,
        correctedFrom: raw.methodCorrectedFrom || null,
      },
      networksVerifiedAt: iso(raw.networksVerifiedAt),
      networksVerificationDue: needsVerify,
      urlTemplate: screenSellerTemplateForServe(t.urlTemplate),
      dispatch: t.routerDispatchReason || null,
      // The route's delivery record, under the name the index's rows give it
      // (responseDelivery): the router's calls to this paid route, the unpaid
      // non-answers included, so it is not a count of paid calls alone.
      responseDelivery: delivery || null,
      // Deprecated: the earlier name of responseDelivery, kept with the same
      // value so a reader of the published field still gets it.
      ourPaidCalls: delivery || null,
    };
  });
  const catalog = {
    toolCount: detail.toolCount ?? tools.length,
    paidToolCount: paidTools.length,
    priceRangeUsd: prices.length ? { min: prices[0], max: prices[prices.length - 1] } : null,
    networksAdvertised: networks,
    tools: toolRows,
    toolsTruncated: tools.length > TOOL_ROWS_MAX,
    priceProvenance: { stale, carriedForward: carried, disagreeWithOrigin: disagree, unpriced, urlTemplates: templates, methodInferred: inferredMethod, methodCorrected: correctedMethod, networksVerificationDue: verifyDue },
  };
  if (!networks.length) flags.push("no payment network is known for any route; the router cannot pick a wallet to pay from");
  if (stale) flags.push(`${stale} learned price(s) are past the 7-day quote age and due a re-read`);
  if (disagree) flags.push(`${disagree} route(s) hold a price that disagrees 2x or more with the seller's own declaration`);
  if (carried) flags.push(`${carried} price(s) were carried forward from an earlier crawl rather than read this cycle`);
  if (correctedMethod) flags.push(`${correctedMethod} route(s) answer a different HTTP method than the seller declared`);
  if (templates) flags.push(`${templates} route(s) carry a URL template the router cannot fill`);
  const wrongDomain = toolRows.filter((t) => t.dispatch === "usdc_domain_mismatch").length;
  if (wrongDomain) flags.push(`${wrongDomain} route(s) advertise a Base USDC accept under the wrong EIP-712 domain name; no stock x402 buyer can pay them until the seller's accept names the token's own domain`);
  // Counted apart, and worded apart: this seller is not misconfigured, we are
  // the ones who do not speak its rail yet.
  const gatewayRail = toolRows.filter((t) => t.dispatch === "gateway_rail_unsupported").length;
  if (gatewayRail) flags.push(`${gatewayRail} route(s) price in Circle Gateway's batched rail rather than a plain EIP-3009 accept; this router's stock signer cannot pay them, and that is a gap on our side, not a defect on the seller's`);
  if (!paidTools.length) flags.push("no priced route is indexed, so nothing here is routable");

  // ----------------------------------------------------------------- wallets
  const payTosByNetwork = detail.payTosByNetwork || {};
  const basePayTo = detail.payToByNetwork?.["eip155:8453"] || null;
  // The binding's payTos are EVERY wallet with evidence, the origin's own
  // advertised wallet included; only the others are inherited.
  const ownWallets = new Set([basePayTo, ...Object.values(payTosByNetwork).flat()].filter((w) => typeof w === "string").map((w) => w.toLowerCase()));
  const inherited = evidenceBinding?.payTos ? [...evidenceBinding.payTos].filter((w) => !ownWallets.has(String(w).toLowerCase())) : [];
  const ownSettled = Number(evidenceBinding?.ownSettled) || 0;
  const ownPayers = evidenceBinding?.ownPayers;
  const claimsFor = basePayTo && sharedClaims ? sharedClaims[String(basePayTo).toLowerCase()] : null;
  // Every figure the router credits this origin with, kept against the wallet
  // it was measured at: the gate asks whether the wallet the live 402 names
  // clears the floor on that wallet's own figures.
  const byWallet = evidenceBinding?.byWallet instanceof Map
    ? [...evidenceBinding.byWallet].map(([wallet, v]) => ({ wallet, settled: Number(v?.settled) || 0, payers: v?.payers === undefined ? null : Number(v.payers), clearsFloor: evidenceBinding.clearing instanceof Set ? evidenceBinding.clearing.has(wallet) : null }))
    : [];
  // The router's Base detail, wherever the dispatch row carries it.
  const baseDetail = dispatch?.routerDispatchDetail || dispatch?.routerDispatchByChain?.base?.detail || null;
  // What the router did NOT count because it was paid with USDC the seller's
  // own wallet had sent the payer earlier: what the scan ACTUALLY netted,
  // summed over this origin's wallets, counts only. Never the figures that
  // would have counted had those payments been genuine (most of those are the
  // payers' own money, and publishing them under this heading would present a
  // seller's whole history as self-funded), and never per wallet or per payer:
  // that detail stays on the operator surface, as delivery failures do.
  const netted = evidenceBinding?.selfFunded?.netted instanceof Map ? [...evidenceBinding.selfFunded.netted.values()] : [];
  const nettedCalls = netted.reduce((a, n) => a + (Number(n?.calls) || 0), 0);
  const nettedUsd = Number(netted.reduce((a, n) => a + (Number(n?.usd) || 0), 0).toFixed(6));
  const mostlySelfFunded = netted.some((n) => n?.circular === true);
  // Payments the seller refunded: removed from the evidence, not self-funding.
  const refundedCalls = netted.reduce((a, n) => a + (Number(n?.refunded) || 0), 0);
  const baseReason = dispatch?.routerDispatchByChain?.base?.reason || dispatch?.routerDispatchReason || null;
  const changesRouterVerdict = baseReason === "settlement_self_funded";
  // Served by the payee rule (src/payee-proof.js): a Solana payee our board
  // never saw settle rides in the envelope, not in the visible map.
  const advertised = splitPayees(payTosByNetwork, { list: true });
  const advertisedEnv = advertised.unproven.length ? sellerProvided({ payees: advertised.unproven }) : null;
  const wallets = {
    advertisedByNetwork: advertised.shown,
    ...(advertisedEnv ? { sellerProvided: advertisedEnv } : {}),
    base: {
      advertised: basePayTo,
      ownEvidence: { settled: ownSettled, payers: ownPayers === undefined ? null : ownPayers, note: "chain join on this origin's OWN advertised address" },
      evidenceByWallet: byWallet,
      evidenceByWalletNote: byWallet.length ? "settlement evidence credited to this origin, per wallet it was measured at; the router pays only a wallet whose own figures clear the floor, and only when the live 402 names it" : null,
      // Figures at wallets this host lists as shared settlement contracts:
      // credited to no seller, reported so their absence is never read as zero.
      withheldAtSharedWallets: evidenceBinding?.withheld?.byWallet instanceof Map
        ? [...evidenceBinding.withheld.byWallet].map(([wallet, v]) => ({ wallet, settled: Number(v?.settled) || 0, payers: v?.payers === undefined ? null : Number(v.payers) }))
        : [],
      selfFunded: nettedCalls > 0 || mostlySelfFunded
        ? { nettedCalls, nettedUsd, mostlySelfFunded, changesRouterVerdict, note: "payments the router's scan found paid with USDC this seller's own wallet had sent the payer earlier (a refund of the payer's own earlier payments is not counted here: see refunded); they are not counted as settlement. Summed over the scan window and this origin's wallets" }
        : null,
      refunded: refundedCalls > 0
        ? { calls: refundedCalls, note: "payments the seller refunded to the payer that made them; refunded payments are not counted as settlement, and are not self-funding. Summed over the scan window and this origin's wallets" }
        : null,
      inheritedFrom: inherited.length ? inherited : [],
      inheritedNote: inherited.length ? "evidence counted for this origin came partly from wallets other listings also name; the router requires the live 402 to pay one of them" : null,
      sharedWithOrigins: Array.isArray(claimsFor) ? claimsFor.filter((o) => String(o).toLowerCase() !== String(origin).toLowerCase()) : [],
    },
    routerDispatchDetail: baseDetail,
  };
  if (wallets.base.sharedWithOrigins.length) flags.push(`the advertised Base wallet is also advertised by ${wallets.base.sharedWithOrigins.length} other origin(s); chain evidence for it is withheld from all of them`);
  if (baseDetail === "evidence_payto_mismatch") flags.push("the settlement evidence that clears the floor for this origin was measured at a wallet its live 402 does not pay; the router will not spend on it");
  if (baseDetail === "evidence_payto_unverified") flags.push("the router could not read a live 402 payTo to bind the settlement evidence to");
  // Only when it matters: most of the wallet's dollars were its own, or the
  // payments it paid for itself are what keep it below the floor. A refund
  // netted from an otherwise ordinary history is in the counts above, not a flag.
  if (mostlySelfFunded) flags.push("in a router scan within the last 30 days, most of the dollars this seller's wallet received were paid with USDC that wallet had sent its payers earlier; the router counts only the rest, and not third-party tallies of that wallet (the detail is not published here; ask us)");
  else if (changesRouterVerdict) flags.push("payments made with USDC this seller's wallet had sent its payers earlier are not counted, and without them its settlement history is below the router's floor (the detail is not published here; ask us)");
  if (baseDetail === "evidence_payto_shared" || wallets.base.withheldAtSharedWallets.length) flags.push("settlement history at a wallet this host lists as a settlement contract shared by many sellers is credited to none of them; only settlement measured on this origin's own URLs counts for it");

  // Concentration reads as a sentence here, like every other dossier flag: a
  // buyer deciding whether to route to this seller wants "most of their volume
  // is one wallet", not a number they have to interpret.
  if (leaderboardRow?.concentration) {
    const c = Math.round((leaderboardRow.topPayerCallsShare || 0) * 100);
    const u = Math.round((leaderboardRow.topPayerUsdShare || 0) * 100);
    const w = leaderboardRow.withoutTopPayer;
    flags.push(
      `a single payer is ${c}% of their settlements and ${u}% of their settled USDC in this window` +
      (w ? `; without it the row is ${w.callsSettled} calls, $${(w.totalUsd ?? 0).toFixed(2)}, ${w.uniqueBuyers} buyers` : "")
    );
    if (leaderboardRow.topPayerIsAlsoTopUsd === false) {
      flags.push("a different payer again carries most of their settled USDC, so the dollar share above understates the concentration");
    }
  }
  if ((leaderboardRow?.multiSellerCallsShare || 0) >= 0.5) {
    flags.push(
      `${Math.round(leaderboardRow.multiSellerCallsShare * 100)}% of their settlements come from wallets that also pay other sellers we index` +
      `, which is evaluator traffic rather than buyers who chose them`
    );
  }

  // ------------------------------------------------------- settlement evidence
  const base = leaderboardRow
    ? {
        source: "on-chain leaderboard (Base USDC, ours)",
        callsSettled: leaderboardRow.callsSettled ?? 0,
        uniqueBuyers: leaderboardRow.uniqueBuyers ?? 0,
        totalUsd: typeof leaderboardRow.totalUsd === "number" ? leaderboardRow.totalUsd : null,
        wallets: Array.isArray(leaderboardRow.wallets) ? leaderboardRow.wallets : (leaderboardRow.wallet ? [leaderboardRow.wallet] : []),
        window: leaderboardRow.window || null,
        // Who those settlements actually came FROM. callsSettled and
        // uniqueBuyers read identically for a seller with many customers, a
        // seller with one wallet running a meter, and a seller whose buyers
        // are evaluators paying everyone - and this product exists to answer
        // exactly that question. Shares only; the payer roster is theirs.
        concentration: leaderboardRow.concentration !== undefined
          ? {
              topPayerCallsShare: leaderboardRow.topPayerCallsShare ?? null,
              topPayerUsdShare: leaderboardRow.topPayerUsdShare ?? null,
              topPayerIsAlsoTopUsd: leaderboardRow.topPayerIsAlsoTopUsd ?? null,
              withoutTopPayer: leaderboardRow.withoutTopPayer ?? null,
              flag: leaderboardRow.concentration ?? null,
              multiSellerPayers: leaderboardRow.multiSellerPayers ?? null,
              multiSellerCallsShare: leaderboardRow.multiSellerCallsShare ?? null,
              maxPayerSellerSpan: leaderboardRow.maxPayerSellerSpan ?? null,
              note: "shares of this window's Base USDC settlements; payer addresses are never published",
            }
          : null,
      }
    : { source: "on-chain leaderboard (Base USDC, ours)", observed: false };
  const bazaarBlock = bazaar
    ? { source: "Coinbase Bazaar, last 30 days (their measurement, not ours)", calls30d: bazaar.calls30d ?? 0, payers30d: bazaar.payers30d ?? 0, lastCalledAt: PLAIN(bazaar.lastCalledAt), payTos: Array.isArray(bazaar.payTos) ? bazaar.payTos : [] }
    : { source: "Coinbase Bazaar", observed: false };
  const solanaBlock = solana
    ? { source: "Solana SPL leaderboard (USDC credits, ours)", credits: solana.credits ?? 0, payers: solana.payers ?? 0, note: "read at pay time by the router; never folded into the Base gate" }
    : { source: "Solana SPL leaderboard", observed: false };
  const mppOffers = mpp && Array.isArray(mpp.offers) ? mpp.offers.map(offerForServe) : [];
  const mppOffersEnv = mppOffers.length ? sellerProvided({ offers: mpp.offers.map((o, i) => offerTokensForEnvelope(o, mppOffers[i])).filter(Boolean) }) : null;
  const mppBlock = mpp
    ? {
        source: "MPP index + Tempo transfer feed (ours)",
        verified: mpp.verified === true,
        lastProbeOk: mpp.lastProbeOk === true,
        // The offers as the MPP index serves them (offerForServe: each value
        // from its closed list or grammar, else null), the tokens off those
        // lists only in the block's seller-provided envelope, held to the
        // identifier grammars there (servedValueToken).
        offers: mppOffers.map((o) => o || { method: null, intent: null, recipient: null, currency: null, chainId: null, amount: null }),
        ...(mppOffersEnv ? { sellerProvided: mppOffersEnv } : {}),
        recipients: Array.isArray(mpp.recipients) ? mpp.recipients.map((r) => ({ recipient: r.recipient, transfers: r.transfers ?? 0, payers: r.payers ?? 0, proven: r.proven === true, routable: r.routable === true })) : [],
      }
    : { source: "MPP index", observed: false };
  const settlementEvidence = { base, bazaar: bazaarBlock, solana: solanaBlock, mpp: mppBlock };
  const anyEvidence = (base.callsSettled || 0) > 0 || (bazaarBlock.calls30d || 0) > 0 || (solanaBlock.credits || 0) > 0 || (mppBlock.recipients || []).some((r) => r.transfers > 0);
  if (!anyEvidence) flags.push("no settlement to this seller has been observed by any source we read");
  if (base.callsSettled > 0 && base.uniqueBuyers > 0 && base.callsSettled / base.uniqueBuyers > 200) flags.push(`Base volume is concentrated: ${base.callsSettled} settlements from ${base.uniqueBuyers} buyer(s)`);

  // ------------------------------------------------------------------- router
  const router = {
    eligible: self ? false : dispatch?.routerDispatchEligible === true,
    reason: self ? "self" : (dispatch?.routerDispatchReason || null),
    byChain: dispatch?.routerDispatchByChain || null,
    executeVia: dispatch?.executeVia || dispatch?.executeViaWhenEligible || null,
    executeViaCallableNow: dispatch?.executeViaCallableNow === true,
    // `eligible` above is the seller-level PROVEN verdict. The router also pays
    // a seller below the settlement floor through the Base unproven lane, which
    // only a priced route can show, so the lanes come from the per-route
    // verdicts and `routable` is true when either lane can pay.
    ...(lanes ? {
      lanes: self
        ? { proven: { ...lanes.proven, eligible: false }, unproven: { ...lanes.unproven, eligible: false, reason: "this host is the local catalog" } }
        : lanes,
      routable: !self && (dispatch?.routerDispatchEligible === true || lanes.unproven.eligible === true),
      routableVia: self ? null : (dispatch?.routerDispatchEligible === true ? "proven" : (lanes.unproven.eligible === true ? "unproven" : null)),
    } : {}),
    gate: {
      settlementThreshold: thresholds.sorThreshold ?? null,
      distinctPayersThreshold: thresholds.sorPayers ?? null,
      underlyingCapUsd: thresholds.sorCap ?? null,
      cheapestPaidToolUsd: prices.length ? prices[0] : null,
    },
    // kind: "paid-retry" (the seller's payment layer turned away a payment we
    // sent), "offer" (its 402 offer could not be paid as listed: nothing was
    // signed or sent), or null when another replica recorded it.
    refusals: (refusals || []).map((r) => ({ chain: r.chain, at: iso(r.at), status: r.status ?? null, kind: r.kind === "offer" || r.kind === "paid-retry" ? r.kind : null })),
    // A refusal is the seller declining our payment (nobody charged). This is
    // the other outcome: the payment went out and nothing came back.
    //
    // CHAIN AND DATE ONLY (the operator, 2026-09-11). This tool is sold to
    // anyone for $0.05, so it is a public surface wearing a price tag. "We
    // paid them and stopped routing there" is our own routing decision and is
    // fair to publish; "they answered HTTP 500 after 120 seconds" is a
    // specific adverse claim about a named company's engineering, and nothing
    // else in this dossier is in that category - every other figure is a
    // count, a gate verdict, or something the seller advertises about itself.
    // The evidence reads back through /__operator/router-delivery.json.
    //
    // Deliberately NOT applied to `refusals` above, which keeps its status:
    // a 402 or 401 on a paid retry is frequently OUR end (a credential our
    // side built wrong, the EIP-712 domain case), so the status there informs
    // rather than accuses, and dropping it would make a seller's own row less
    // useful to them for no gain.
    deliveryFailures: (deliveryFailures || []).map((r) => ({ chain: r.chain, at: iso(r.at) })),
  };
  for (const r of router.refusals) {
    flags.push(r.kind === "paid-retry"
      ? `our router's paid retries to one of this seller's routes were refused on ${r.chain}; that route is skipped there until the memo expires`
      : r.kind === "offer"
        ? `one of this seller's routes on ${r.chain} answered with a 402 offer our router could not pay as listed (nothing was signed); that route is skipped there until the memo expires`
        : `our router noted two refusals on one of this seller's routes on ${r.chain}; that route is skipped there until the memo expires`);
  }
  for (const f of router.deliveryFailures) flags.push(`our router paid this seller on ${f.chain} and the call did not deliver, so that chain is skipped until the memo expires or a call succeeds (what we observed is not published here; ask us)`);
  if (!self && dispatch && dispatch.routerDispatchEligible !== true && dispatch.routerDispatchReason) flags.push(`router verdict: ${dispatch.routerDispatchReason}`);
  if (!self && dispatch?.routerDispatchEligible !== true && lanes?.unproven?.eligible === true) flags.push(unprovenLaneFlag(lanes));
  if (prices.length && thresholds.sorCap != null && prices[0] > thresholds.sorCap) flags.push(`the cheapest priced route ($${prices[0]}) is above the router's $${thresholds.sorCap} underlying cap for the cheapest tier`);

  // -------------------------------------------------- our router's calls
  const observed = toolRows.filter((t) => t.responseDelivery).map((t) => ({ method: t.method, route: t.route, ...t.responseDelivery }));
  const delivery = {
    source: DELIVERY_SOURCE,
    routesObserved: observed.length,
    calls: observed.reduce((n, o) => n + (o.calls || 0), 0),
    kept: observed.reduce((n, o) => n + (o.kept || 0), 0),
    unverifiable: observed.reduce((n, o) => n + (o.unverifiable || 0), 0),
    rows: observed,
  };
  const lowKeep = observed.filter((o) => o.calls >= 3 && o.keptRate < 0.8);
  if (lowKeep.length) flags.push(`${lowKeep.length} route(s) our router called delivered less than 80% of the time (${lowKeep.map((o) => o.route).join(", ")})`);
  const overLimit = observed.filter((o) => (o.unverifiable || 0) >= 3);
  if (overLimit.length) flags.push(`${overLimit.length} route(s) our router called answered past our read limit in a form we could not check, 3 or more times (${overLimit.map((o) => o.route).join(", ")})`);

  return {
    origin,
    listed: true,
    ...(self ? { self: true, note: "this is the local catalog - our router never routes to itself" } : {}),
    identity,
    health,
    catalog,
    wallets,
    settlementEvidence,
    router,
    delivery,
    flags,
    caveats,
    evidenceSource: "x402 seller crawl + on-chain settlement + Bazaar + MPP index + our router's calls",
    // Every line above is an OBSERVATION we made, at generatedAt, by the method
    // named in evidenceSource - not a conclusion about the business, its
    // operators or their conduct. Published about named third parties, so it
    // says so in the payload itself rather than in documentation the reader may
    // never open, and it names a route to have a reading corrected.
    notice: NOTICE,
    generatedAt,
  };
}

// What this report claims, stated in the report itself.
//
// This is the one product that publishes an assessment-shaped read of a NAMED
// third-party business, so the discipline is: every line is an observation we
// made, by a stated method, at a stated time - never a characterisation of the
// company, its operators or their intent. Truth and disclosed method are what
// make a report like this fair; a verdict dressed as a fact is what makes it
// actionable. Flags describe what WE read and what OUR router experienced, in
// the first person, and unobserved is "not observed", never zero.
//
// The notice ships inside the payload rather than in documentation, because the
// payload is what gets quoted, and it names a route to have a reading corrected.
// A seller who thinks a line is wrong should be able to reach us without
// guessing; that path is also the cheapest way for us to find out we are wrong.
export const NOTICE = Object.freeze({
  what: "Automated observations of public data, recorded by Agent402 at generatedAt using the methods named in evidenceSource.",
  notAnAssessment: "This is not an assessment of the business, its operators, their conduct or their creditworthiness, and it is not advice. Flags describe what our crawler read and what our router experienced, not conclusions about the seller.",
  unobserved: "\"Not observed\" means we hold no reading, not that the thing did not happen. Absence of evidence here is absence of OUR evidence.",
  pointInTime: "Every figure is as of generatedAt and may already be stale; re-read before relying on it.",
  corrections: "A seller who believes a line misreads them can write to help@agent402.tools and we will re-read the origin and correct or withdraw the line.",
});

// The flag a seller payable through the Base unproven lane carries; the
// published example reads it too, so its figures are never typed.
export function unprovenLaneFlag(lanes) {
  const u = lanes.unproven;
  return `${u.toolCount} route(s) can still be paid through the Base unproven lane (up to ${usdFigure(u.maxUsd)} per call${u.sellerDailyMaxUsd ? ` and ${usdFigure(u.sellerDailyMaxUsd)} a day` : ""}, after every proven seller for the task, flagged unproven on the buyer's receipt)`;
}

export function buildSellerDossierTool({
  getSellerDetail, getSellerEntry, getDispatchRow, getEvidenceBinding, getLeaderboardRow, getBazaarQuality,
  getSolanaEvidence, getMpp, getRefusals, getDeliveryFailures, getRegistration, getDelivery, getSharedClaims, helpers = {},
  getIndexReadiness = null, getToolVerdicts = null, getUnprovenMaxUsd = null, execTiers = null,
  sorThreshold = 50, sorPayers = 3, sorCap = 0.005, selfHost = "", now = () => Date.now(),
}) {
  return {
    route: "POST /api/seller-dossier",
    name: "x402 seller dossier",
    slug: "seller-dossier",
    category: "x402",
    price: "$0.05",
    description:
      "Everything Agent402 knows about one x402 seller origin, in one read: identity and crawl history, the catalog with the provenance of every price (live-402 or manifest, when it was read, whether it is stale or disagrees with the seller's own declaration), advertised wallets against the wallets that were actually paid (own chain evidence, inherited wallets, shared claims), settlement evidence per source (our Base leaderboard, the x402 Bazaar discovery index, Solana SPL credits, MPP transfers), the router's own dispatch verdict per chain with its reason, both lanes it can pay through (proven, and the Base unproven lane for a seller below the settlement floor) with the route-execute tiers that can pay each and any recent refusal, and what each route delivered when our router called it, paid calls and the unpaid non-answers it refused to resell alike (each catalog row's responseDelivery; ourPaidCalls carries the same value and is deprecated). Ends in written flags, never a score. Deterministic and offline: assembled from our crawl, probes, ledger and chain reads, never a live fetch of the seller. Priced above the list endpoints because it is the assembled record, not a listing.",
    pageSummary:
      "Everything Agent402 knows about one x402 seller origin, in one read. Identity and crawl history; the catalog with each price's provenance (live-402 or manifest, when read, stale or disagreeing with the seller's declaration); advertised against paid wallets; settlement evidence per source; the router's dispatch verdict per chain with its reason, and the lanes and tiers that can pay it; and what each route delivered when our router called it, paid calls and the unpaid non-answers it refused to resell alike (each catalog row's responseDelivery; ourPaidCalls carries the same value and is deprecated). Ends in written flags, never a score. Deterministic and offline: assembled from our crawl, probes, ledger and chain reads, never a live fetch of the seller.",
    tags: ["x402", "seller", "dossier", "due-diligence", "trust", "reputation", "counterparty", "verify", "price-drift",
      "wallet", "settlement", "evidence", "router", "discovery", "check a seller before paying", "is this seller real",
      "who has paid this seller", "seller background check"],
    discovery: {
      bodyType: "json",
      inputSchema: {
        type: "object",
        properties: {
          origin: { type: "string", description: "Seller origin or bare host, e.g. https://example.com or example.com" },
        },
        required: ["origin"],
      },
      input: { origin: "agent402.tools" },
      example: { origin: "agent402.tools" },
      output: {
        example: {
          origin: "https://seller.example",
          listed: true,
          identity: { displayName: "Example Seller", homepage: "https://seller.example", discoveryPath: "/.well-known/x402", mppDualStack: false, originResponded: true, crawlError: null, crawlErrorKind: null, lastReadIncomplete: null, robotsBlocked: false, lastCrawledAt: "2026-09-08T01:00:00.000Z", firstRegisteredAt: "2026-08-01T00:00:00.000Z", lastRoutableSeenAt: "2026-09-08T01:00:00.000Z", lastSettledSeenAt: null, listingTextLooksInjected: false, listingTextFinding: null },
          health: { crawlHealthScore: 1, routable: true, paywallProbe: { ok: true, unknown: false, status: 402, url: "https://seller.example/api/x", at: "2026-09-08T01:00:00.000Z", mpp: false, error: null }, note: "crawlHealthScore says recent completed crawls read a catalog from the seller's own documents; paywallProbe says a paid route answered a real 402. Read both." },
          catalog: { toolCount: 2, paidToolCount: 2, priceRangeUsd: { min: 0.01, max: 0.04 }, networksAdvertised: ["eip155:8453"], tools: [{ method: "POST", route: "/api/x", name: "X", priceUsd: 0.01, networks: ["eip155:8453"], price: { source: "live-402", observedAt: "2026-09-08T01:00:00.000Z", carriedForward: false, stale: false, originDeclaredUsd: 0.01, disagreesWithOrigin: false, conflict: null }, method_provenance: { inferred: false, correctedFrom: null }, networksVerifiedAt: null, networksVerificationDue: false, urlTemplate: null, dispatch: "settlement_required", responseDelivery: null, ourPaidCalls: null }], toolsTruncated: false, priceProvenance: { stale: 0, carriedForward: 0, disagreeWithOrigin: 0, unpriced: 0, urlTemplates: 0, methodInferred: 0, methodCorrected: 0, networksVerificationDue: 0 } },
          wallets: { advertisedByNetwork: { "eip155:8453": ["0x1111111111111111111111111111111111111111"] }, base: { advertised: "0x1111111111111111111111111111111111111111", ownEvidence: { settled: 12, payers: 4, note: "chain join on this origin's OWN advertised address, plus any committed seed" }, inheritedFrom: [], inheritedNote: null, sharedWithOrigins: [] }, routerDispatchDetail: null },
          settlementEvidence: { base: { source: "on-chain leaderboard (Base USDC, ours)", callsSettled: 12, uniqueBuyers: 4, totalUsd: 0.18, wallets: ["0x1111111111111111111111111111111111111111"], window: null }, bazaar: { source: "Coinbase Bazaar, last 30 days (their measurement, not ours)", calls30d: 30, payers30d: 5, lastCalledAt: "2026-09-07T20:00:00.000Z", payTos: ["0x1111111111111111111111111111111111111111"] }, solana: { source: "Solana SPL leaderboard", observed: false }, mpp: { source: "MPP index", observed: false } },
          router: { eligible: false, reason: "settlement_required", byChain: { base: { eligible: false, reason: "settlement_required" } }, executeVia: null, executeViaCallableNow: false, lanes: { proven: { eligible: false, chain: "base", toolCount: 0, cheapestUsd: null, cheapestTier: null, tiers: [], blockers: ["settlement_required: on Base the router pays sellers with on-chain settlement history above the floor from enough distinct payers; a seller below it is tried only under the small unproven ceiling when its verdict carries unprovenTier"] }, unproven: exampleUnprovenLane({ priceUsd: 0.01, execTiers: execTiers || [] }) }, routable: true, routableVia: "unproven", gate: { settlementThreshold: 50, distinctPayersThreshold: 3, underlyingCapUsd: 0.005, cheapestPaidToolUsd: 0.01 }, refusals: [], deliveryFailures: [] },
          delivery: { source: DELIVERY_SOURCE, routesObserved: 0, calls: 0, kept: 0, rows: [] },
          flags: ["router verdict: settlement_required", unprovenLaneFlag({ unproven: exampleUnprovenLane({ priceUsd: 0.01, execTiers: execTiers || [] }) }), "the cheapest priced route ($0.01) is above the router's $0.005 underlying cap for the cheapest tier"],
          caveats: ["every count here is a floor: it is what our crawl, probes and chain reads have observed, never the seller's total"],
          evidenceSource: "x402 seller crawl + on-chain settlement + Bazaar + MPP index + our router's calls",
          generatedAt: "2026-09-08T02:00:00.000Z",
        },
      },
    },
    // `ctx` is a SECOND argument, which the HTTP dispatcher never passes: the
    // operator flag must not be reachable from a request body, or a buyer
    // could set it and pay $0.05 for the hollow answer this refusal exists to
    // stop them being sold. Only an in-process caller can set it.
    async handler(input, ctx = {}) {
      const operator = ctx?.operator === true;
      const raw = String(input?.origin || input?.host || input?.seller || "").trim();
      if (!raw) { const e = new Error("`origin` is required - pass a seller origin or bare host, e.g. example.com"); e.statusCode = 400; throw e; }
      const host = hostOf(raw);
      if (!host.includes(".")) { const e = new Error("`origin` must be a public host, e.g. example.com"); e.statusCode = 400; throw e; }
      const t = now();
      const detail = getSellerDetail(host) || null;
      // "WE HOLD NOTHING" IS ONLY WORTH $0.05 IF IT IS A FACT ABOUT THE SELLER.
      // The no-detail branch below says "not in our index - never crawled, so we
      // hold no evidence either way", which is a strong claim about a third
      // party, and it was made from a cache that can simply be mid-load: the
      // warm-start reads the volume for ~2 s after every boot, and a volume with
      // no cache waits minutes for its first crawl. A buyer paying for the
      // assembled record would have been sold "never crawled" about a seller we
      // crawl every 30 minutes. A >= 400 cancels settlement, so refusing here
      // costs the buyer nothing and is the only honest answer while loading.
      //
      // THE OPERATOR IS NOT A BUYER. /__operator/seller-evidence.json shares
      // this handler, pays nothing, and is the surface used to diagnose a
      // seller DURING the minutes a boot is still crawling - refusing it takes
      // the tool away exactly when it is wanted. So the operator gets the
      // record we hold plus the caveat as a FIELD (`indexLoading`), which is
      // what this whole class asks for: state the scope, do not withhold the
      // answer. Only the paid path refuses, because only the paid path charges.
      const readiness = !detail && typeof getIndexReadiness === "function" ? (getIndexReadiness() || {}) : {};
      if (readiness.ready === false && !operator) {
        const e = new Error(`the seller index is still loading on this server (${readiness.state || "loading"}), so "we hold nothing for ${host}" would be a fact about us, not about that seller.${notChargedOn(ctx)} Retry in ${readiness.retryAfterSeconds || 30}s.`);
        e.statusCode = 503;
        e.retryAfter = Number(readiness.retryAfterSeconds) || 30;
        e.warming = true;
        throw e;
      }
      const origin = detail?.origin || `https://${host}`;
      const self = Boolean(selfHost) && host === String(selfHost).toLowerCase();
      const entry = detail && typeof getSellerEntry === "function" ? (getSellerEntry(host) || null) : null;
      const dispatch = detail && typeof getDispatchRow === "function" ? (getDispatchRow(detail) || null) : null;
      const rows = detail ? (detail.tools || []).slice(0, TOOL_ROWS_MAX) : [];
      const deliveries = new Map();
      if (typeof getDelivery === "function") {
        for (const r of rows) {
          const key = `${String(r.method || "GET").toUpperCase()} ${r.route || ""}`;
          const d = getDelivery(origin, r.method, r.route);
          if (d) deliveries.set(key, d);
        }
      }
      const loading = readiness.ready === false
        ? { indexLoading: true, indexState: readiness.state || "loading", retryAfterSeconds: Number(readiness.retryAfterSeconds) || 30,
            indexLoadingNote: `the seller index is still loading on this server (${readiness.state || "loading"}), so an absence below is a fact about this boot, not about ${host}` }
        : null;
      // The rows' screens, read across turns (screenDossierRows).
      const rowScreens = detail && rowsSliced ? await screenDossierRows(detail.tools, { entry }) : undefined;
      // A long listing text is read in the listing screen's pool (screenListingText).
      const pooled = detail && helpers.listingInjectionFinding === listingInjectionFinding;
      const listingFinding = pooled ? await screenListingText(detail, entry) : undefined;
      // The fields as served, read only when the listing text matched nothing.
      const fieldsInstruct = pooled && !listingFinding ? await screenText("servedFieldsReadAsInstruction", servedFieldsOf(detail, entry)) : undefined;
      return composeSellerDossier({
        screened: rowScreens?.screened,
        listingFinding,
        fieldsInstruct,
        loading,
        host, detail, entry, dispatch,
        evidenceBinding: typeof getEvidenceBinding === "function" ? getEvidenceBinding(origin) : null,
        leaderboardRow: typeof getLeaderboardRow === "function" ? getLeaderboardRow(origin, host) : null,
        bazaar: typeof getBazaarQuality === "function" ? getBazaarQuality(origin) : null,
        solana: typeof getSolanaEvidence === "function" ? getSolanaEvidence(origin) : null,
        mpp: typeof getMpp === "function" ? getMpp(origin, host) : null,
        refusals: typeof getRefusals === "function" ? getRefusals(origin) : [],
        deliveryFailures: typeof getDeliveryFailures === "function" ? getDeliveryFailures(origin) : [],
        registration: typeof getRegistration === "function" ? getRegistration(origin) : null,
        deliveries,
        sharedClaims: typeof getSharedClaims === "function" ? getSharedClaims() : null,
        helpers, thresholds: { sorThreshold, sorPayers, sorCap }, self, now: t,
        lanes: detail && typeof getToolVerdicts === "function" && typeof getUnprovenMaxUsd === "function" && Array.isArray(execTiers)
          ? routerLanes({ toolVerdicts: getToolVerdicts(detail) || [], unprovenMaxUsd: getUnprovenMaxUsd(), execTiers })
          : null,
      });
    },
  };
}
