// Live web search — the one thing in the catalog an agent genuinely cannot
// self-host: fresh results from an independent search index (Brave Search API).
// search-suggest is the exception: it reads Wikipedia's opensearch API
// (src/tools/wikipedia-suggest.js) and carries that source's credit.
// Wallet-only (each call consumes paid upstream quota, so it is never
// proof-of-work eligible). Requires BRAVE_API_KEY; without it the endpoints
// report themselves unconfigured instead of failing opaquely.
//
// The GET endpoints share one upstream (api.search.brave.com), one auth header
// (X-Subscription-Token), and one error vocabulary. `braveGet` factors that
// out — the handlers below only differ in path + result shape.

import { markUntrusted } from "./provenance.js";
import { withoutElements, withoutNestedTags } from "../linear-text.js";
import { vendorRate } from "../upstream-costs.js";
import { wantsShare, reserveShare, prepareShare, answerShareEnabled, SHARE_TTL_DAYS } from "../answer-share.js";
// The share option is offered only while its switch is on (read at boot, as the catalog is built).
const SHARE_OFFERED = answerShareEnabled();
import { SETTLE_FIRST_SENTENCE } from "../settle-first-copy.js";
import { recordUpstreamCall, getDailyUpstreamSpend } from "../stats.js";
import { meterUpstreamSpend } from "../posthog.js";
import { upstreamFetch, bodyUnderDeadline, underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { settleBeforeUpstreamHolding } from "../settle-first.js";
import { hardCapHold } from "../upstream-hard-caps.js";
import { wikipediaSuggestions } from "./wikipedia-suggest.js";
import { attribute, creditAnswers, licensedAnswers, WIKIPEDIA_CREDIT, WIKIPEDIA_LICENSE_FIELDS } from "../data-attribution.js";
import { markResaleBarred, WIKIMEDIA_API_RESALE_REASON } from "../resale-terms.js";
import { noteAnswerUsage, answerUsageSummary } from "../answer-usage.js";
import { countTokens } from "gpt-tokenizer/model/gpt-4o";
import { sourceField, sourceFieldMissing } from "./source-field.js";

// THE SETTLE POINT (src/settle-first.js): a run the server armed has its
// payment settled here, after the handler's input checks and our key check,
// before the paid upstream request; a unit of the daily usage ceiling is
// taken first (held for the call, given back when unused), so a ceiling
// refusal is never a settled charge. Any other run: nothing.
const settleBeforeBrave = () => settleBeforeUpstreamHolding(hardCapHold("brave"));

const BRAVE_HOST = "https://api.search.brave.com/res/v1";

// ---------------------------------------------------------------------------
// Outbound Brave call meter. Added 2026-07-28 after a reconciliation that could
// not be closed from inbound telemetry: the Search plan's billed request count
// exceeded what every inbound accounting surface (tool_call,
// pack_internal_call, payment_settled, Railway HTTP logs) could account for.
// Rather than keep theorising, count the calls where they actually leave the
// process, tagged by path and caller, and expose it to the operator.
const braveMeter = { since: new Date().toISOString(), total: 0, byPath: Object.create(null), byCaller: Object.create(null) };
let lastMeterLog = 0;
function meterBrave(path, caller) {
  braveMeter.total++;
  braveMeter.byPath[path] = (braveMeter.byPath[path] || 0) + 1;
  braveMeter.byCaller[caller] = (braveMeter.byCaller[caller] || 0) + 1;
  // Day-bucketed persistent copy: the in-memory meter above resets on every
  // redeploy, so only the stats-DB series can reconcile a billing MONTH.
  recordUpstreamCall("brave", caller);
  // One line per 10 minutes max: enough to correlate with Brave's daily CSV
  // without flooding the deploy log.
  const now = Date.now();
  if (now - lastMeterLog > 600_000) {
    lastMeterLog = now;
    console.log(`[brave-meter] ${braveMeter.total} outbound calls since ${braveMeter.since} - byPath ${JSON.stringify(braveMeter.byPath)} byCaller ${JSON.stringify(braveMeter.byCaller)}`);
  }
}
/** Record one outbound Brave request made from ANOTHER kit against the same
 *  subscription (llm-context-kit.js). Every kit that spends this subscription
 *  must count through here, or /__operator/stats reports a total smaller than
 *  the invoice - which is exactly how the July 2026 gap stayed invisible.
 *  `path` is the upstream path, `caller` the tool slug that spent it. */
export function meterBraveCall(path, caller) {
  meterBrave(path, caller || "unattributed");
}

/** Operator-visible outbound Brave usage (see /__operator/stats). The number
 *  to compare against the Brave dashboard's daily CSV. */
export function braveCallMeter() {
  return { since: braveMeter.since, total: braveMeter.total, byPath: { ...braveMeter.byPath }, byCaller: { ...braveMeter.byCaller } };
}
// What each answer call used, as the upstream itself reports it: a <usage>
// element near the end of the stream, whose last copy holds the call's total.
// Kept in the server-side spend meter under ANSWER_SPEND_SOURCE, beside every
// other kit's upstream spend; read by the operator only.
export const ANSWER_SPEND_SOURCE = "web-answer";
function meterAnswerUsage(raw) {
  const at = raw.lastIndexOf("<usage>");
  const end = at < 0 ? -1 : raw.indexOf("</usage>", at);
  if (end < 0) return;
  let tag;
  try { tag = JSON.parse(raw.slice(at + 7, end)); }
  catch { return; /* a tag that does not parse records nothing */ }
  try { meterUpstreamSpend(ANSWER_SPEND_SOURCE, Number(tag?.["X-Request-Total-Cost"])); } catch { /* metering never breaks serving */ }
  // The per-call usage record (src/answer-usage.js): figures only.
  noteAnswerUsage(tag);
}
/** The metered answer calls per UTC day and over all days kept: how many
 *  reported their usage, and the average per call. Operator view only. */
export function answerUsageReport() {
  const rows = getDailyUpstreamSpend().filter((r) => r.source === ANSWER_SPEND_SOURCE);
  const row = (n, micro) => ({ calls: n, averageUsd: n ? +(micro / n / 1e6).toFixed(6) : null });
  const sum = (k) => rows.reduce((a, r) => a + r[k], 0);
  return { ...row(sum("n"), sum("usd_micro")), cutsSinceBoot: { ...answerCuts }, daily: rows.map((r) => ({ day: r.day, ...row(r.n, r.usd_micro) })) };
}

// THE PRICE FLOOR. The route sells at its list price unless the operator sets
// ANSWER_PRICE_FLOOR_USD, read once at boot: a floor above the list price
// raises the price to it, a floor at or under it changes nothing, and a value
// that is not a dollar amount in (0, ANSWER_PRICE_FLOOR_MAX_USD] with at most
// six decimals is ignored (the list price stands, and the operator view says
// why). Unset: the list price, exactly as before the setting existed. The
// floor is set from the usage record above (answerFloorReport).
export const ANSWER_LIST_PRICE_USD = 0.08;
export const ANSWER_PRICE_FLOOR_MAX_USD = 1;
/** { usd, ignored }: the configured floor in dollars (null when unset or
 *  ignored) and why a set value was ignored. */
export function answerPriceFloor(raw = process.env.ANSWER_PRICE_FLOOR_USD) {
  const t = typeof raw === "string" ? raw.trim() : "";
  if (!t) return { usd: null, ignored: null };
  if (!/^\d{1,4}(?:\.\d{1,6})?$/.test(t)) return { usd: null, ignored: "not a dollar amount with at most six decimals" };
  const v = Number(t);
  if (!(v > 0) || v > ANSWER_PRICE_FLOOR_MAX_USD) return { usd: null, ignored: `outside (0, ${ANSWER_PRICE_FLOOR_MAX_USD}]` };
  return { usd: v, ignored: null };
}
/** The price the route sells at: the list price raised to the floor. */
export function answerPriceUsd(raw) {
  const f = answerPriceFloor(raw);
  return f.usd != null && f.usd > ANSWER_LIST_PRICE_USD ? f.usd : ANSWER_LIST_PRICE_USD;
}
const ANSWER_PRICE = `$${answerPriceUsd()}`;

/**
 * Operator view: the per-call usage record over `days`, the floor as set,
 * and the least price that keeps a measured call (its p95 bucket edge and its
 * largest) plus one settlement within the margin share every metered route is
 * held to. The suggestion is null until a call has reported its total.
 */
export async function answerFloorReport({ days = 30, now = Date.now() } = {}) {
  const usage = await answerUsageSummary({ days, now });
  const { MARGIN } = await import("./llm-gateway-kit.js");
  const { upstreamCosts } = await import("../upstream-costs.js");
  const fee = Number(upstreamCosts()?.fees?.settlementPerCall);
  const feeUsd = Number.isFinite(fee) && fee >= 0 ? fee : null;
  const up = (x) => (x == null ? null : Math.ceil(((x + (feeUsd ?? 0)) / MARGIN) * 1000 - 1e-9) / 1000);
  const c = usage.totals.costUsd;
  const floor = answerPriceFloor();
  return {
    listPriceUsd: ANSWER_LIST_PRICE_USD,
    priceUsd: answerPriceUsd(),
    floor: { setting: "ANSWER_PRICE_FLOOR_USD", usd: floor.usd, ignored: floor.ignored },
    suggestedFloorUsd: c.calls ? { atP95: up(c.p95AtMost), atMax: up(c.max), margin: MARGIN, settlementIncluded: feeUsd != null, calls: c.calls } : null,
    usage,
  };
}

// DEADLINES (src/upstream-deadline.js): each read has its own cap, composed
// with the handler budget; a read that outlives its cap is a 503 naming the
// upstream and the step, never a 504. A search answers well under a second
// upstream; the answer stream runs about 5 s (the published p50) and keeps
// its 20 s cap. The handlers run under the route's payment-window budget
// (PAYMENT_WINDOW_BUDGET_MS), since the keyed reads are not the sub-second
// keyless class the 20 s data-kit budget is sized for.
const TIMEOUT_MS = 10000;
const ANSWER_TIMEOUT_MS = 20000;

function bad(message, statusCode = 400) {
  return Object.assign(new Error(message), { statusCode });
}

// Trim+cap user-supplied query strings the same way for every Brave route.
// Brave's documented limits: 400 chars and 50 words. Characters are trimmed;
// a query over the word limit is a 400 here, before any upstream call.
const MAX_QUERY_WORDS = 50;
function assertWordLimit(q, field = "q") {
  const words = q.split(/\s+/).filter(Boolean).length;
  if (words > MAX_QUERY_WORDS) throw bad(`"${field}" has ${words} words; web search accepts at most ${MAX_QUERY_WORDS}`);
  return q;
}
// The word limit is the web search endpoint's; answers and suggestions have none.
export const QUERY_MAX_CHARS = 400;
function takeQuery(raw, { wordLimit = true } = {}) {
  const q = typeof raw === "string" ? raw.trim().slice(0, QUERY_MAX_CHARS) : "";
  if (!q) throw bad('"q" is required');
  return wordLimit ? assertWordLimit(q) : q;
}

// The answer route's output range: max_tokens is clamped into it, and the
// worst case below prices the top of it. The cap is held here, not upstream
// (THE OUTPUT CEILING below).
export const ANSWER_MIN_TOKENS = 64;
export const ANSWER_MAX_TOKENS = 4096;
// Input tokens priced per answer call: the query at its character cap, at two
// tokens per character (the densest text a BPE tokenizer meets).
export const ANSWER_INPUT_TOKENS_BOUND = QUERY_MAX_CHARS * 2;

// THE OUTPUT CEILING, held here. The upstream documents no field that caps
// the answer's length: its reference lists max_completion_tokens as "accepted
// for OpenAI SDK compatibility and currently ignored", and max_tokens not at
// all (read 2026-12-14). Both are still sent, in case either is honored. The
// stream itself is what we bound: each delta's text is counted in tokens
// (gpt-tokenizer, o200k, summed per delta, which never counts fewer than the
// joined text) and scaled by ANSWER_TOKENIZER_FACTOR for a tokenizer that
// spends more tokens on the same text than o200k does, and on generation that
// runs on between our cut and the upstream seeing the connection close. At
// ANSWER_CUT_TOKENS so counted, at most ANSWER_MAX_TOKENS once scaled (the
// output the worst case below prices), the stream is cancelled and the answer
// so far is served, cut at a word and without a half-written tag. A caller's
// max_tokens below it cuts there instead (its documented meaning). A cut
// answer keeps its fields and says so in two more (truncated, maxTokens: the
// cap it was cut at); the operator report counts the cuts (answerUsageReport).
export const ANSWER_TOKENIZER_FACTOR = 1.5;
export const ANSWER_CUT_TOKENS = Math.floor(ANSWER_MAX_TOKENS / ANSWER_TOKENIZER_FACTOR);
const answerCuts = { ceiling: 0, caller: 0 };
/** Text cut at the stream's end: no half-written tag, and at a word. */
export function closeCutAnswer(text) {
  let t = String(text || "");
  for (const tagName of ["citation", "usage", "enum_item"]) {
    const open = t.lastIndexOf(`<${tagName}>`);
    if (open >= 0 && t.indexOf(`</${tagName}>`, open) < 0) t = t.slice(0, open);
  }
  // A partial opening tag at the very end ("<cita").
  t = t.replace(/<[a-z_]{0,12}$/i, "");
  const ws = t.search(/\s\S*$/);
  if (ws > 0 && t.length - ws < 60 && !/[>.!?]$/.test(t)) t = t.slice(0, ws);
  return t.trimEnd();
}

/** Worst-case upstream spend of one call, from the private table's search
 *  plan rates (src/upstream-costs.js vendor.search): a web request for search,
 *  search-lite and search-news (billed per request whatever `count` is), an
 *  answer request plus the input bound and the output cap in tokens for
 *  answer. For answer this is a LOWER bound, not a ceiling: the upstream's
 *  own search context is billed on top and has no documented maximum, and
 *  the output cap is the one this server holds by cancelling the stream (the
 *  upstream documents no request option that caps what it generates; see
 *  THE OUTPUT CEILING). What bounds the call's spend is the stream deadline,
 *  the daily call ceiling (hardCapHold), and the measured usage record that
 *  sets the price floor (answerFloorReport). null without the rows.
 *  scripts/test-pricing-margin.js holds each route's list price against it. */
export function searchWorstCaseUsd(slug) {
  const rate = (k) => vendorRate("search", k);
  // official-site makes at most one web request (none when the caller sends candidates).
  if (slug === "search" || slug === "search-lite" || slug === "search-news" || slug === "official-site") return rate("webRequest");
  if (slug === "answer") {
    const req = rate("answersRequest"), perM = rate("answersPerMTokens");
    return req == null || perM == null ? null : req + ((ANSWER_INPUT_TOKENS_BOUND + ANSWER_MAX_TOKENS) * perM) / 1e6;
  }
  return null;
}

// Domain allow/deny lists, accepted in the field names common search APIs use
// (src/input-aliases.js maps the spellings onto includeDomains/excludeDomains).
// Not in any schema: the advertised contract stays `q`/`count`/`freshness`.
// Applied as site: operators on the query, which the index honours, so the
// filter changes WHICH pages come back exactly as the caller asked; nothing is
// approximated. Values are hostnames (a scheme or a trailing slash is
// stripped); a path, a malformed host, more than 10 per list, or a query that
// no longer fits 400 characters is a 400 naming the reason, before any spend.
// A list may arrive as an array, a JSON array string (a GET query string) or a
// comma-separated string.
const MAX_DOMAINS = 10;
const HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;
function domainList(raw, field) {
  if (raw === undefined || raw === null || raw === "") return [];
  let list = raw;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("[")) {
      try { list = JSON.parse(t); } catch { throw bad(`"${field}" must be a list of hostnames`); }
    } else list = t.split(",");
  }
  if (!Array.isArray(list)) throw bad(`"${field}" must be a list of hostnames`);
  const seen = new Set();
  for (const v of list) {
    if (typeof v !== "string") throw bad(`"${field}" must be a list of hostnames`);
    const h = v.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^\*\./, "").replace(/(?<!\/)\/+$/, "");
    if (!h) continue;
    if (!HOST_RE.test(h)) throw bad(`"${field}" entry ${JSON.stringify(v.slice(0, 80))} is not a hostname (send e.g. "example.com"; paths are not supported)`);
    seen.add(h);
  }
  const out = [...seen];
  if (out.length > MAX_DOMAINS) throw bad(`"${field}" takes at most ${MAX_DOMAINS} hostnames`);
  return out;
}
/** q plus site: operators for the domain lists. Returns { q, domainFilter }
 *  where domainFilter is null when neither list was sent. Exported for the
 *  offline test. */
export function withDomainFilter(q, i) {
  const include = domainList(i?.includeDomains, "includeDomains");
  const exclude = domainList(i?.excludeDomains, "excludeDomains");
  if (!include.length && !exclude.length) return { q, domainFilter: null };
  const both = include.filter((h) => exclude.includes(h));
  if (both.length) throw bad(`"${both[0]}" is in both includeDomains and excludeDomains`);
  const inc = include.length === 1 ? `site:${include[0]}` : include.length ? `(${include.map((h) => `site:${h}`).join(" OR ")})` : "";
  const exc = exclude.map((h) => `-site:${h}`).join(" ");
  const full = [q, inc, exc].filter(Boolean).join(" ");
  if (full.length > 400) throw bad("The query plus its domain filters exceeds 400 characters; shorten the query or send fewer domains");
  return { q: full, domainFilter: { includeDomains: include, excludeDomains: exclude } };
}

// Answers is a different shape: POST to an OpenAI-compatible /chat/completions
// endpoint, streamed SSE, with citations embedded as <citation>...</citation>
// tags inside the assistant content. We accumulate the stream, then parse out
// the structured citation tags into a clean { answer, citations[] } payload.
//
// Brave issues a DISTINCT subscription token for Answers vs Web Search, even
// though both products live under api.search.brave.com. Same dual-key pattern
// as FRED v1 / FRED v2 in macro-kit: separate keys gate separate product SKUs.
// We read BRAVE_ANSWERS_API_KEY here, with a fallback to BRAVE_API_KEY so a
// deployer who only has one combined subscription token still works.
//
// Billing note: Brave bills a per-query base plus input and output tokens, and
// the input is the FULL context it processes (the search-grounding context it
// injects, thousands of tokens), not just our 400-char query.
async function braveAnswerPost(query, opts = {}) {
  const token = process.env.BRAVE_ANSWERS_API_KEY || process.env.BRAVE_API_KEY;
  if (!token) {
    throw bad("Web answer is not configured on this deployment", 503);
  }
  await settleBeforeBrave();
  meterBrave("/chat/completions", "answer");
  // The stream runs under its own cap and the handler budget; an abort while
  // it streams is the deadline it is (bodyUnderDeadline below).
  const ctx = { label: "Web answer", step: "answer stream", timeoutMs: ANSWER_TIMEOUT_MS, tag: "[search]" };
  const res = await upstreamFetch(`${BRAVE_HOST}/chat/completions`, {
      method: "POST",
      headers: {
        "X-Subscription-Token": token,
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: query }],
        model: "brave",
        // Citations require streaming per Brave's docs. We stream from the
        // upstream and then return a single JSON envelope to the caller —
        // the streaming is an implementation detail of the upstream API.
        stream: true,
        enable_citations: true,
        enable_entities: false,
        // research mode can take minutes — incompatible with a tool budget.
        enable_research: false,
        // The caller's length (default 1024). The upstream documents no field
        // that caps the answer (see THE OUTPUT CEILING): the stream loop below
        // holds the cost ceiling and the caller's cap whatever is honored here.
        max_tokens: opts.maxTokens || 1024,
        // The documented spelling of the same request; documented as ignored
        // today. The cut in the stream loop below is the bound that holds.
        max_completion_tokens: opts.maxTokens || 1024,
        country: opts.country || "us",
        language: opts.language || "en",
        // ANSWER_FRESHNESS_NOT_SENT: the Answers request schema (its API
        // reference and get-started page, read 2026-12-14) has no freshness,
        // date-range or recency field, unlike the web search endpoint's
        // `freshness`; none is sent, and the handler says so in fields.
      }),
  }, ctx);
  if (res.status === 429) throw bad("Web answer rate limit reached upstream - retry shortly", 503);
  if (!res.ok) throw bad(`Web answer upstream error (HTTP ${res.status})`, 502);

  // SSE accumulation. Each event line is `data: <json>` or `data: [DONE]`.
  // We only care about choices[0].delta.content — Brave concatenates plain
  // text and tag-wrapped JSON into a single string we'll post-process.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let upstreamError = false;
  // The output ceiling (ANSWER_CUT_TOKENS above), or the caller's own cap below it.
  const cutAt = Math.min(ANSWER_CUT_TOKENS, Number.isFinite(opts.maxTokens) ? opts.maxTokens : Infinity);
  let counted = 0, cut = false;
  for (;;) {
    if (cut) break;
    const { done, value } = await bodyUnderDeadline(reader.read(), ctx);
    if (done) break;
    buf += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") continue;
      try {
        const chunk = JSON.parse(data);
        if (chunk?.error) upstreamError = true;
        const delta = chunk?.choices?.[0]?.delta?.content;
        if (typeof delta === "string") {
          // A delta that would take the count past the cut is not kept.
          const t = countTokens(delta, { disallowedSpecial: new Set() });
          if (counted + t > cutAt) { cut = true; break; }
          content += delta;
          counted += t;
        }
      } catch { /* ignore malformed chunks — Brave occasionally emits keep-alives */ }
    }
  }
  if (cut) {
    // Stop the upstream: the connection closes, so the answer is not generated
    // past the ceiling on our account. A cut call carries no usage tag, so the
    // usage record (answerUsageReport's averages) never sees it; the cuts it
    // leaves out are counted in cutsSinceBoot beside them.
    try { await reader.cancel(); } catch { /* already closed */ }
    if (cutAt < ANSWER_CUT_TOKENS) answerCuts.caller++; else answerCuts.ceiling++;
    content = closeCutAnswer(content);
  }
  meterAnswerUsage(content);
  // An error event in the stream, or no answer text at all, is not an answer.
  if (upstreamError || !content.trim()) throw bad("Web answer upstream returned no answer - retry", 502);
  return { content, truncated: cut, cutAt };
}

// Pull the embedded <citation>...</citation> JSON blobs out of the raw answer
// text, return clean prose + a structured citations array. Also strips
// <usage> and <enum_item> tags so they don't bleed into the caller-visible
// answer string. De-dupes citations by URL.
function parseAnswer(raw) {
  const citations = [];
  let answer = "";
  let last = 0;
  // No citation starts after the last closing tag.
  const cited = raw.slice(0, raw.lastIndexOf("</citation>") + 11);
  for (const m of cited.matchAll(/<citation>([\s\S]*?)<\/citation>/g)) {
    answer += raw.slice(last, m.index);
    try {
      const c = JSON.parse(m[1]);
      citations.push({
        url: typeof c.url === "string" ? c.url : null,
        snippet: typeof c.snippet === "string" ? c.snippet : null,
        favicon: typeof c.favicon === "string" ? c.favicon : null,
        number: typeof c.number === "number" ? c.number : null,
      });
    } catch { /* skip malformed citation tag */ }
    last = m.index + m[0].length;
  }
  answer += raw.slice(last);
  // Strip remaining structural tags Brave emits inside the content stream.
  answer = withoutElements(answer, ["usage", "enum_item"], "").trim();
  // De-dupe citations by URL (Brave can repeat the same source across paras).
  const seen = new Set();
  const unique = citations.filter((c) => {
    if (!c.url || seen.has(c.url)) return false;
    seen.add(c.url);
    return true;
  });
  return { answer, citations: unique };
}

// `caller` is REQUIRED. It used to default to "unknown", and two call sites
// quietly took that default for weeks - search-news and search-videos - so
// some billed Search requests on the reconciliation day could not be
// attributed to a tool. An upstream meter whose rows say "unknown" is the
// exact shape that hid every cost leak found today: spend nobody can name.
//
// Left as a loud runtime label rather than a thrown error: refusing to serve a
// paid call because our own telemetry is mislabelled would turn a bookkeeping
// defect into an outage. scripts/test-brave-leak.js fails the build instead.
async function braveGet(path, params, apiKey, caller) {
  if (!caller) {
    console.error(`[search] braveGet called with no caller for ${path} - billed request will be unattributable`);
    caller = "unattributed";
  }
  const key = apiKey || process.env.BRAVE_API_KEY;
  if (!key) {
    throw bad("Web search is not configured on this deployment", 503);
  }
  await settleBeforeBrave();
  const url = new URL(`${BRAVE_HOST}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  meterBrave(path, caller);
  const ctx = { label: "Search", step: stepOf(path), timeoutMs: TIMEOUT_MS, tag: "[search]" };
  const res = await upstreamFetch(url, { headers: { "X-Subscription-Token": key, Accept: "application/json" } }, ctx);
  // Controlled messages only — never echo the upstream body to callers, but
  // do surface the upstream status code so plan-tier mismatches (401/403) are
  // distinguishable from real outages (5xx) in logs and error tracking.
  if (res.status === 429) throw bad("Search rate limit reached upstream - retry shortly", 503);
  if (!res.ok) throw bad(`Search upstream error (HTTP ${res.status})`, 502);
  try { return await bodyUnderDeadline(res.json(), ctx); }
  catch (err) { if (err?.statusCode) throw err; throw bad("Search upstream returned non-JSON", 502); }
}
// The step a buyer reads in a deadline 503, from the upstream path.
function stepOf(path) {
  const m = /^\/([a-z]+)\/([a-z]+)/.exec(String(path));
  return m ? `${m[1]} ${m[2]}` : "search";
}

// Whitelist freshness values once — Brave also accepts YYYY-MM-DDtoYYYY-MM-DD
// custom ranges, which we deliberately don't expose (simpler agent-facing API).
const FRESHNESS = new Set(["pd", "pw", "pm", "py"]);

// The index highlights query terms with <strong> and escapes quotes and
// ampersands as entities, and those reached buyers verbatim inside what the
// descriptions call clean JSON (measured 2026-09-24: 3 of 5 web snippets for
// the tool's own example carried <strong>). Only the inline highlight tags are
// decoded first, then anything tag-shaped is removed; nothing
// else about the text changes. Exported for the offline test.
const SNIPPET_ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'" };
export function cleanSnippet(v) {
  if (typeof v !== "string") return v ?? null;
  // Decode first, then strip anything tag-shaped until none is left, so an
  // escaped tag in a snippet can never come back out as markup.
  let t = v.replace(/&(#39|#x27|amp|lt|gt|quot|apos|nbsp);/g, (_m, e) => SNIPPET_ENTITIES[e]);
  t = withoutNestedTags(t);
  return t.replace(/\s+/g, " ").trim();
}

// page_age is the index's own ISO timestamp for the page (published or last
// changed), where `age` is prose ("2 days ago", "October 31, 2025") that ages
// the moment it is read. Normalised to a UTC ISO string; null when absent.
export function publishedAtOf(r) {
  const raw = r?.page_age;
  if (typeof raw !== "string" || !raw) return null;
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(raw) ? raw : raw + "Z");
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** One web request for official-site (src/tools/official-site-kit.js): the
 *  result URLs and titles, in rank order, through braveGet (the same key,
 *  meter, daily ceiling and settle point as search). */
export async function siteSearchResults(q, count) {
  const data = await braveGet("/web/search", { q: String(q).slice(0, QUERY_MAX_CHARS), count }, undefined, "official-site");
  return siteSearchResultsOf(data, count);
}
/** The result URLs and titles of one web search answer. A search answer says
 *  it is one (type "search", or its web block) and leaves `web` out when
 *  nothing matched, so that reads as no result; anything else (an empty
 *  object, an error shape) is no answer at all: an upstream 502, never "no
 *  site found". */
export function siteSearchResultsOf(data, count) {
  if (!data || typeof data !== "object" || Array.isArray(data) || (data.type !== "search" && data.web === undefined)) throw sourceFieldMissing("The web search source", "search results");
  const results = data.web === undefined ? [] : sourceField(sourceField(data, "web", "object", "The web search source"), "results", "list", "The web search source");
  return results.slice(0, count)
    .filter((r) => typeof r?.url === "string")
    .map((r) => ({ url: r.url, title: cleanSnippet(r.title) }));
}
/** The input checks of multi-search, run before payment and before any source is read. */
function readMultiSearchInput(i) {
  const queries = i.queries;
  if (!Array.isArray(queries) || queries.length < 2 || queries.length > 5) {
    throw bad('"queries" must be an array of 2-5 search query strings');
  }
  const count = Math.min(Math.max(parseInt(i.count, 10) || 5, 1), 10);
  const freshness = FRESHNESS.has(i.freshness) ? i.freshness : undefined;
  // Fan out over UNIQUE queries only.
  //
  // The price is flat for 2-5 queries but every query was a separate billed
  // upstream request, so ["x","x","x","x","x"] cost five of them for one
  // sale - a leak on honest duplicates and a free multiplier for anyone
  // who noticed.
  //
  // The response shape is unchanged: the caller still gets one entry per
  // query they sent, in the order they sent it. Only the number of times we
  // PAY for the same answer changes.
  const normalized = queries.map((raw) => (typeof raw === "string" ? raw.trim().slice(0, 400) : ""));
  normalized.forEach((q, n) => { if (q) assertWordLimit(q, `queries[${n}]`); });
  const unique = [...new Set(normalized.filter(Boolean))];
  // Nothing left to search is the request's fault, and never a charged 200.
  if (!unique.length) throw bad('every entry in "queries" is empty; send 2-5 non-empty strings');
  return { count, freshness, normalized, unique };
}
/** The input checks of search-suggest, run before payment and before any source is read. */
function readSearchSuggestInput(i) {
  const q = takeQuery(i.q, { wordLimit: false });
  return { q };
}
/** The input checks of search-videos, run before payment and before any source is read. */
function readSearchVideosInput(i) {
  const q = takeQuery(i.q);
  return { q };
}
/** The input checks of search-images, run before payment and before any source is read. */
function readSearchImagesInput(i) {
  const q = takeQuery(i.q);
  return { q };
}
/** The input checks of search-news, run before payment and before any source is read. */
function readSearchNewsInput(i) {
  const q = takeQuery(i.q);
  const count = Math.min(Math.max(parseInt(i.count, 10) || 10, 1), 50);
  const country = typeof i.country === "string" && /^[A-Za-z]{2}$/.test(i.country) ? i.country.toUpperCase() : undefined;
  const filtered = withDomainFilter(q, i);
  return { q, count, country, filtered };
}
/** The input checks of search-lite, run before payment and before any source is read. */
function readSearchLiteInput(i) {
  const q = takeQuery(i.q);
  // Out of range is refused, not clamped: a caller asking for 10 learns to
  // use search instead of paying for 5 it did not ask for (a >= 400 is
  // never charged). Absent or empty means the default.
  let count = 5;
  if (i.count !== undefined && i.count !== null && i.count !== "") {
    const n = Number(i.count);
    if (!Number.isInteger(n) || n < 1 || n > 5) {
      throw bad('"count" must be a whole number from 1 to 5 (use search for up to 20 results)');
    }
    count = n;
  }
  const filtered = withDomainFilter(q, i);
  return { q, count, filtered };
}
/** The input checks of search, run before payment and before any source is read. */
function readSearchInput(i) {
  const q = takeQuery(i.q);
  const count = Math.min(Math.max(parseInt(i.count, 10) || 10, 1), 20);
  const filtered = withDomainFilter(q, i);
  return { q, count, filtered };
}

export const SEARCH_TOOLS = [
  {
    route: "GET /api/search",
    name: "Web search",
    slug: "search",
    // "serp" is the generic name for this whole shape, and search-lite carries
    // it as a tag too. Without a curated alias the two tie on score for that
    // one word and the price tie-break hands the generic intent to the 5-result
    // sample, so a router resolving "serp" would buy the smaller tool. An alias
    // scores exactly like the slug (max per term, never additive), which is why
    // this is an alias on the full tool rather than a boost.
    aliases: ["serp"],
    category: "web",
    // Cost floor rule (owner decision 2026-12-02): the lowest tenth of a cent
    // at or above (searchWorstCaseUsd plus one settlement) / MARGIN;
    // scripts/test-pricing-margin.js pins it there.
    price: "$0.009",
    description:
      "Live web search: ranked results[] of {title, url, description (the snippet, plain text), age, publishedAt (ISO)} from an independent search index as clean JSON, fresh pages your model's training cutoff has never seen. Optional freshness filter (pd/pw/pm/py = past day/week/month/year). It DISCOVERS pages; extract then reads the winner. For a quick sample of up to 5 results use search-lite. For current events use search-news; for a cited synthesized answer use answer; several queries at once are cheaper via multi-search. Marked untrustedContent: results are external, untrusted data.",
    // The Bazaar listing takes the category and the first four tags (five at
    // most): "web search" as the buyer types it leads, then its slug form.
    tags: ["web search", "web-search", "search", "serp", "fresh-data", "research"],
    discovery: {
      // Two short sample results: the listing keeps a multi-result sample and
      // the input field descriptions inside the 402 listing's byte budget.
      input: { q: "x402", count: 2 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Web search query (max 400 chars)" },
          count: { type: "number", description: "Web search results: 1-20, default 10" },
          freshness: { type: "string", description: "pd, pw, pm or py: past day/week/month/year" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "x402",
          count: 2,
          results: [
            { title: "x402", url: "https://www.x402.org/", description: "HTTP 402 payments…", age: "July 5, 2026", publishedAt: "2026-07-05T00:00:00.000Z" },
            { title: "What is x402", url: "https://agent402.tools/what-is-x402", description: "A paid 402…", age: "June 4, 2026", publishedAt: "2026-06-04T00:00:00.000Z" },
          ],
          untrustedContent: true,
        },
      },
    },
    validateInput: readSearchInput,
    handler: async (i) => {
      const { q, count, filtered } = readSearchInput(i);
      const data = await braveGet("/web/search", {
        q: filtered.q, count,
        freshness: FRESHNESS.has(i.freshness) ? i.freshness : undefined,
      }, undefined, "search");
      const results = (data.web?.results ?? []).slice(0, count).map((r) => ({
        title: cleanSnippet(r.title),
        url: r.url ?? null,
        description: cleanSnippet(r.description),
        age: r.age ?? null,
        publishedAt: publishedAtOf(r),
      }));
      return markUntrusted({ query: q, count: results.length, results, ...(filtered.domainFilter ? { domainFilter: filtered.domainFilter } : {}) });
    },
  },

  {
    // A smaller sample of the same web search: one /web/search request through
    // braveGet (same subscription, same meter, same 429 -> 503 and 5xx -> 502
    // mapping), at most 5 results, and only title/url/description per result.
    route: "GET /api/search-lite",
    name: "Web search (lite)",
    slug: "search-lite",
    category: "web",
    // Its price bound is the one scripts/test-pricing-margin.js holds it to
    // (its frozen FEE_SHARE_OPEN set).
    price: "$0.008",
    description:
      "Quick web sample: up to 5 ranked results (title, URL, snippet) from an independent search index as clean JSON, for a lower-priced first look at what a query returns. No freshness filter and no age field; for up to 20 results, a freshness filter and result ages, use search. Marked untrustedContent: results are external, untrusted data.",
    tags: ["search", "web-search", "serp", "fresh-data", "sample"],
    discovery: {
      input: { q: "x402 payment protocol", count: 3 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Search query (max 400 chars)" },
          count: { type: "integer", description: "Results to return, 1-5 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "x402 payment protocol",
          count: 3,
          results: [
            { title: "x402: An open standard for internet-native payments", url: "https://www.x402.org/", description: "HTTP 402 brought to life…" },
          ],
          untrustedContent: true,
        },
      },
    },
    validateInput: readSearchLiteInput,
    handler: async (i) => {
      const { q, count, filtered } = readSearchLiteInput(i);
      const data = await braveGet("/web/search", { q: filtered.q, count }, undefined, "search-lite");
      const results = (Array.isArray(data?.web?.results) ? data.web.results : []).slice(0, count).map((r) => ({
        title: cleanSnippet(r?.title),
        url: r?.url ?? null,
        description: cleanSnippet(r?.description),
      }));
      return markUntrusted({ query: q, count: results.length, results, ...(filtered.domainFilter ? { domainFilter: filtered.domainFilter } : {}) });
    },
  },

  {
    route: "GET /api/search-news",
    name: "News search",
    slug: "search-news",
    category: "web",
    // Cost floor rule (owner decision 2026-12-02): the lowest tenth of a cent
    // at or above (searchWorstCaseUsd plus one settlement) / MARGIN;
    // scripts/test-pricing-margin.js pins it there.
    price: "$0.009",
    description:
      "Live news search: ranked recent articles as results[] of {title, url, description (the snippet, plain text), age, publishedAt (ISO), source (publisher hostname), breaking} from an independent search index as clean JSON. Same freshness filter as web search (pd/pw/pm/py = past day/week/month/year). Use it for current-events queries where the web index lags; for general pages use search. Marked untrustedContent: results are external, untrusted data.",
    tags: ["search", "news", "fresh-data", "breaking-news", "research"],
    discovery: {
      input: { q: "Federal Reserve interest rate decision", count: 2, freshness: "pw" },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Search query (max 400 chars)" },
          count: { type: "number", description: "Results to return, 1-50 (default 10)" },
          freshness: { type: "string", description: "Optional: pd, pw, pm, or py (past day/week/month/year)" },
          country: { type: "string", description: "Optional 2-letter country code (default US)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "Federal Reserve interest rate decision",
          count: 2,
          results: [
            { title: "Fed holds rates steady", url: "https://example.com/article", description: "Policymakers voted…", age: "2 hours ago", publishedAt: "2026-09-24T12:05:00.000Z", source: "example.com", breaking: false },
            { title: "Loans after the Fed", url: "https://example.org/b", description: "Costs hold…", age: "3 hours ago", publishedAt: "2026-09-24T11:10:00.000Z", source: "example.org", breaking: false },
          ],
          untrustedContent: true,
        },
      },
    },
    validateInput: readSearchNewsInput,
    handler: async (i) => {
      const { q, count, country, filtered } = readSearchNewsInput(i);
      const data = await braveGet("/news/search", {
        q: filtered.q, count, country,
        freshness: FRESHNESS.has(i.freshness) ? i.freshness : undefined,
      }, undefined, "search-news");
      const results = (data.results ?? []).slice(0, count).map((r) => ({
        title: cleanSnippet(r.title),
        url: r.url ?? null,
        description: cleanSnippet(r.description),
        age: r.age ?? null,
        publishedAt: publishedAtOf(r),
        source: r.meta_url?.hostname ?? null,
        breaking: r.breaking === true,
      }));
      return markUntrusted({ query: q, count: results.length, results, ...(filtered.domainFilter ? { domainFilter: filtered.domainFilter } : {}) });
    },
  },

  {
    route: "GET /api/search-images",
    name: "Image search",
    slug: "search-images",
    category: "web",
    price: "$0.02",
    description:
      "Search the web for images by text query: up to 50 ranked results, each with title, source page URL, full-size image URL, a reduced-size copy URL and pixel width and height, from an independent search index as clean JSON. Strict safe-search is on by default.",
    tags: ["search", "images", "visual", "research"],
    discovery: {
      input: { q: "san francisco golden gate bridge sunset", count: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Search query (max 400 chars)" },
          count: { type: "number", description: "Results to return, 1-50 (default 10)" },
          safesearch: { type: "string", description: "Optional: 'strict' (default) or 'off'" },
          country: { type: "string", description: "Optional 2-letter country code (default US)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "san francisco golden gate bridge sunset",
          count: 2,
          results: [
            { title: "Golden Gate at sunset", source: "https://example.com/page", image: "https://example.com/img.jpg", thumbnail: "https://imgs.search.brave.com/...", width: 1920, height: 1080 },
          ],
        },
      },
    },
    validateInput: readSearchImagesInput,
    handler: async (i) => {
      const { q } = readSearchImagesInput(i);
      const count = Math.min(Math.max(parseInt(i.count, 10) || 10, 1), 50);
      const safesearch = i.safesearch === "off" ? "off" : "strict";
      const country = typeof i.country === "string" && /^[A-Za-z]{2}$/.test(i.country) ? i.country.toUpperCase() : undefined;
      const data = await braveGet("/images/search", { q, count, safesearch, country }, undefined, "search-images");
      const results = (data.results ?? []).slice(0, count).map((r) => ({
        title: r.title ?? null,
        source: r.url ?? null,
        image: r.properties?.url ?? null,
        thumbnail: r.thumbnail?.src ?? null,
        width: r.properties?.width ?? null,
        height: r.properties?.height ?? null,
      }));
      return markUntrusted({ query: q, count: results.length, results });
    },
  },

  {
    route: "GET /api/search-videos",
    name: "Video search",
    slug: "search-videos",
    category: "web",
    price: "$0.02",
    description:
      "Live video search: ranked video results (title, video page URL, description, duration, creator, publisher, thumbnail, age) from an independent search index as clean JSON. Completes the web/news/images search family. Same freshness filter (pd/pw/pm/py); strict safe-search is on by default.",
    tags: ["search", "videos", "video-search", "youtube", "research"],
    discovery: {
      input: { q: "agent payments", count: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Search query (max 400 chars)" },
          count: { type: "number", description: "Results to return, 1-50 (default 10)" },
          freshness: { type: "string", description: "Optional: pd, pw, pm, or py (past day/week/month/year)" },
          safesearch: { type: "string", description: "Optional: 'strict' (default) or 'off'" },
          country: { type: "string", description: "Optional 2-letter country code (default US)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "agent payments",
          count: 2,
          results: [
            { title: "The future of agentic payments", url: "https://www.youtube.com/watch?v=example", description: "How payment infrastructure for AI agents is built…", age: "March 23, 2026", duration: "14:58", creator: "Example Channel", publisher: "YouTube", thumbnail: "https://imgs.search.brave.com/..." },
          ],
        },
      },
    },
    validateInput: readSearchVideosInput,
    handler: async (i) => {
      const { q } = readSearchVideosInput(i);
      const count = Math.min(Math.max(parseInt(i.count, 10) || 10, 1), 50);
      const safesearch = i.safesearch === "off" ? "off" : "strict";
      const country = typeof i.country === "string" && /^[A-Za-z]{2}$/.test(i.country) ? i.country.toUpperCase() : undefined;
      const data = await braveGet("/videos/search", {
        q, count, safesearch, country,
        freshness: FRESHNESS.has(i.freshness) ? i.freshness : undefined,
      }, undefined, "search-videos");
      const results = (data.results ?? []).slice(0, count).map((r) => ({
        title: r.title ?? null,
        url: r.url ?? null,
        description: r.description ?? null,
        age: r.age ?? null,
        duration: r.video?.duration ?? null,
        creator: r.video?.creator ?? null,
        publisher: r.video?.publisher ?? null,
        thumbnail: r.thumbnail?.src ?? null,
      }));
      return markUntrusted({ query: q, count: results.length, results });
    },
  },

  {
    route: "GET /api/search-suggest",
    name: "Search autocomplete",
    slug: "search-suggest",
    category: "web",
    // Autocomplete is high-frequency, low-information per call: priced 10x
    // under the other search routes so query-expansion agents can use it
    // generously.
    price: "$0.001",
    description:
      "Search autocomplete: query suggestions for a partial input as a flat JSON array, drawn from Wikipedia article titles. Useful for query expansion, did-you-mean refinement, and topic exploration. Returns up to 20 suggestions.",
    tags: ["search", "autocomplete", "suggest", "query-expansion"],
    // Read through src/tools/wikipedia-suggest.js (its etiquette and limits are there).
    upstreamHosts: ["en.wikipedia.org"],
    discovery: {
      input: { q: "agent4", count: 5 },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Partial query (max 400 chars)" },
          count: { type: "number", description: "Suggestions to return, 1-20 (default 5)" },
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "agent4",
          count: 5,
          suggestions: ["Agent 47", "Agent 488", "Agent 47 (2016 film)", "Agent 44", "Agents of S.H.I.E.L.D."],
        },
      },
    },
    validateInput: readSearchSuggestInput,
    handler: async (i) => {
      const { q } = readSearchSuggestInput(i);
      const count = Math.min(Math.max(parseInt(i.count, 10) || 5, 1), 20);
      const suggestions = await wikipediaSuggestions(q, count);
      return markUntrusted({ query: q, count: suggestions.length, suggestions });
    },
  },

  {
    route: "GET /api/answer",
    name: "Web answer",
    slug: "answer",
    category: "web",
    modelBacked: true, // "AI-generated answer": read by server.js's MODEL_BACKED_SLUGS
    // Held at the operator's price (2026-09-11). The upstream bills the search
    // context it adds to the prompt as input tokens, and its Answers docs give
    // no maximum for that context in single-search mode nor a request option
    // that caps it, so no worst case can be proved and no cost floor derived.
    // searchWorstCaseUsd prices only the terms we bound (the request, our
    // input, the output cap); scripts/test-pricing-margin.js holds those plus
    // a settlement inside the margin share and keeps this price unchanged
    // until the context term is bounded. The measured floor: answerFloorReport
    // reads each call's usage, and ANSWER_PRICE_FLOOR_USD (unset: the list
    // price) raises the price to the floor the operator sets from it.
    price: ANSWER_PRICE,
    description:
      `AI-generated answer to a natural-language question, grounded in live web search results with source citations. Returns clean prose plus a structured citations array (URL, snippet, favicon): backed by an independent search index, not the model's training data. Useful when an agent needs a synthesized answer plus the receipts to verify or follow up.${SHARE_OFFERED ? ` Pass share=true to also get share: { url, cardUrl, expiresAt }, a public page of the question, answer and sources with a link-preview card, kept ${SHARE_TTL_DAYS} days; the page exists only once the call settles, at the same price.` : ""}`,
    tags: ["search", "answer", "ai", "rag", "citations", "research", "fresh-data"],
    discovery: {
      input: { q: "what is the x402 payment protocol?" },
      inputSchema: {
        properties: {
          q: { type: "string", description: "Natural-language question (max 400 chars)" },
          country: { type: "string", description: "Optional 2-letter country code (default us)" },
          language: { type: "string", description: "Optional 2-letter language code (default en)" },
          max_tokens: { type: "integer", description: `Optional cap on the answer length in tokens (default 1024, min 64, max 4096). The route also holds its own output ceiling of ${ANSWER_CUT_TOKENS} tokens: an answer that reaches the lower of the two is cut at a word and carries truncated: true and maxTokens, the cap it was cut at.` },
          ...(SHARE_OFFERED ? { share: { type: "boolean", description: `Optional (default false). true adds share: { url, cardUrl, expiresAt }: a public page on this origin with the question, the answer and its sources, plus a 1200x630 card image, kept ${SHARE_TTL_DAYS} days. Created only after the call settles; the price is the same.` } } : {}),
        },
        required: ["q"],
      },
      output: {
        example: {
          query: "what is the x402 payment protocol?",
          answer:
            "x402 is an open standard for internet-native, pay-per-request HTTP APIs that uses the HTTP 402 \"Payment Required\" status code to negotiate and settle micro-payments inline with the original request.",
          citations: [
            {
              url: "https://www.x402.org/",
              snippet: "x402: An open standard for internet-native payments.",
              favicon: "https://imgs.search.brave.com/...",
              number: 1,
            },
          ],
          citationCount: 1,
        },
      },
    },
    handler: async (i, req) => {
      const q = takeQuery(i.q, { wordLimit: false });
      // The share opt-in (only while ANSWER_SHARE is on; otherwise ignored) is
      // claimed before any paid work: a payer past its share budget is refused
      // 429 (never charged) rather than served an answer whose link could not
      // be kept, and the claim is given back unless the call settles a 200.
      const share = wantsShare(i.share) && answerShareEnabled();
      if (share) reserveShare(req);
      const country = typeof i.country === "string" && /^[A-Za-z]{2}$/.test(i.country) ? i.country.toLowerCase() : undefined;
      const language = typeof i.language === "string" && /^[A-Za-z]{2}$/.test(i.language) ? i.language.toLowerCase() : undefined;
      // Clamp caller-supplied max_tokens into a sane range. 64 floor prevents
      // useless one-sentence answers; 4096 is the most asked of the upstream,
      // and the output ceiling (ANSWER_CUT_TOKENS) cuts lower whatever is asked.
      // Anything non-numeric sends the default request (1024) under that ceiling.
      let maxTokens;
      if (Number.isFinite(i.max_tokens)) {
        maxTokens = Math.max(ANSWER_MIN_TOKENS, Math.min(ANSWER_MAX_TOKENS, Math.floor(i.max_tokens)));
      }
      const { content: raw, truncated, cutAt } = await braveAnswerPost(q, { country, language, maxTokens });
      const { answer, citations } = parseAnswer(raw);
      if (!answer) throw bad("Web answer upstream returned no content", 502);
      const out = { query: q, answer, citations, citationCount: citations.length };
      // The answer upstream takes no freshness filter (ANSWER_FRESHNESS_NOT_SENT),
      // so a caller who sends the web search's filter is told in fields that it
      // was not applied, and where it is, never served as if it were.
      if (typeof i.freshness === "string" && i.freshness.trim()) {
        out.freshness = { requested: i.freshness.trim().slice(0, 32), applied: false, appliedBy: ["search", "search-news"] };
      }
      // Cut at the served cap: said in fields, never only in prose.
      if (truncated) Object.assign(out, { truncated: true, maxTokens: cutAt });
      // The link is reserved here and written only on a settled 200 (src/answer-share.js);
      // null when no link could be kept (no outcome to watch, an allowance grant).
      if (share) out.share = prepareShare(req, { query: q, answer, citations });
      return markUntrusted(out);
    },
  },

  // multi-search — run 2-5 web searches in one call with a bundled discount.
  // Unit economics: 5 × $0.02 = $0.10 at full price; we charge $0.08 for the
  // batch (20% volume discount). Agents that need multiple queries per task
  // (compare sources, multi-faceted research) save on roundtrips + per-call overhead.
  {
    route: "POST /api/multi-search",
    name: "Multi-search (batch)",
    slug: "multi-search",
    category: "web",
    price: "$0.08",
    description:
      `Run 2-5 web searches in one call with a 20% volume discount vs. individual searches. Each query returns ranked results (title, URL, snippet). Ideal for multi-faceted research or comparing sources on different aspects of a topic. If some queries fail upstream, the call returns the ones that succeeded with an error on each failed query and is charged; a call where every query fails is not charged, except a Tempo transfer sent before the call, which is recorded as owed and repaid after on-chain proof. ${SETTLE_FIRST_SENTENCE}`,
    tags: ["search", "batch", "multi-search", "research", "parallel"],
    discovery: {
      bodyType: "json",
      input: { queries: ["x402 payment protocol", "USDC micropayments"] },
      inputSchema: {
        properties: {
          queries: {
            type: "array",
            items: { type: "string" },
            description: "Array of 2-5 search queries (each max 400 chars)",
          },
          count: { type: "number", description: "Results per query, 1-10 (default 5)" },
          freshness: { type: "string", description: "Optional: pd, pw, pm, or py (past day/week/month/year)" },
        },
        required: ["queries"],
      },
      output: {
        example: {
          searches: [
            { query: "x402 payment protocol", count: 2, results: [{ title: "x402.org", url: "https://www.x402.org/", description: "An open standard…", age: null }] },
            { query: "USDC micropayments", count: 2, results: [{ title: "Circle USDC", url: "https://www.circle.com/usdc", description: "Digital dollar…", age: null }] },
          ],
          totalResults: 4,
        },
      },
    },
    validateInput: readMultiSearchInput,
    handler: async (i) => {
      const { count, freshness, normalized, unique } = readMultiSearchInput(i);
      const fetched = new Map();
      const failed = new Map();
      // Each query settles on its own: one upstream failure does not discard
      // the searches that succeeded. Every query failing is a failed call.
      const settled = await Promise.allSettled(unique.map(async (q) => {
        const data = await braveGet("/web/search", { q, count, freshness }, undefined, "multi-search");
        const results = (data.web?.results ?? []).slice(0, count).map((r) => ({
          title: r.title ?? null,
          url: r.url ?? null,
          description: r.description ?? null,
          age: r.age ?? null,
        }));
        fetched.set(q, results);
      }));
      settled.forEach((r, n) => { if (r.status === "rejected") failed.set(unique[n], r.reason); });
      // A query the daily usage ceiling refused answers the ceiling's 503 for
      // the whole call: a partial 200 would be charged for searches we chose
      // not to run.
      const capped = [...failed.values()].find((e) => e?.hardCap);
      if (capped) throw capped;
      if (unique.length && failed.size === unique.length) throw settled[0].reason;
      const searches = normalized.map((q) => {
        if (!q) return { query: "", count: 0, results: [], error: "empty query skipped" };
        if (failed.has(q)) return { query: q, count: 0, results: [], error: String(failed.get(q)?.message || "search failed") };
        const results = fetched.get(q) || [];
        return markUntrusted({ query: q, count: results.length, results });
      });
      const totalResults = searches.reduce((sum, s) => sum + s.count, 0);
      return markUntrusted({ searches, totalResults });
    },
  },
];

// Every handler runs under one budget (src/upstream-deadline.js).
underBudgetAll(SEARCH_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
// search-suggest names its source on the description and on every answer.
{
  const suggest = SEARCH_TOOLS.find((t) => t.slug === "search-suggest");
  attribute(suggest, "wikipedia");
  creditAnswers(suggest, WIKIPEDIA_CREDIT);
  licensedAnswers(suggest, WIKIPEDIA_LICENSE_FIELDS);
}
// A relay of a Wikimedia Foundation API: its usage guidelines bar
// sublicensing or leasing access to it, so it is never sold through a third
// party (src/resale-terms.js; scripts/test-resale-clearance.js).
markResaleBarred(SEARCH_TOOLS, ["search-suggest"], WIKIMEDIA_API_RESALE_REASON);
