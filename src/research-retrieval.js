// Retrieval steps the research reports share (src/tools/research-deep-kit.js,
// and the source list of src/tools/fund-report-kit.js). Pure code: no network,
// no model, bounded CPU on any input, so scripts/eval-research-retrieval.mjs
// runs every step offline.
//
//   canonicalUrl      one form per page (scheme, www, tracking parameters,
//                     fragment and trailing slash aside), for deduplication
//   capPerDomain      at most N sources per site ahead of the top-K cut; the
//                     rest are moved behind, never dropped
//   selectPassages    the parts of a long page that answer the question:
//                     overlapping windows scored with BM25 against the
//                     question, packed to the same character budget in
//                     document order, the page's opening always kept
//   recencyCutoff /   the buyer's recency window as a start date, and a
//   byRecency         source dated before it moved behind the rest

/** Query parameters that only track a click, never change a page. */
const TRACKING_PARAM_RE = /^(?:utm_[a-z0-9_]*|gclid|dclid|fbclid|msclkid|mc_cid|mc_eid|yclid|igshid|_hsenc|_hsmi|mkt_tok|ref_src|ref_url|cmpid|spm|si|s_kwcid|trk|ncid|sr_share)$/i;

/** The page a URL names, written one way: lowercased scheme and host, no
 *  "www.", no default port, no fragment, no tracking parameters, no trailing
 *  slash on the path. Answers the input as written when it does not parse. */
export function canonicalUrl(raw) {
  const s = String(raw ?? "").trim();
  let u;
  try { u = new URL(s); } catch { return s; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return s;
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  const port = u.port && !((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) ? `:${u.port}` : "";
  const kept = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAM_RE.test(k));
  kept.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const query = kept.length ? `?${new URLSearchParams(kept).toString()}` : "";
  const path = u.pathname.replace(/(?<!\/)\/+$/, "") || "";
  // http and https name one page for this purpose: a source listed twice
  // under both schemes is one source.
  return `${host}${port}${path}${query}`;
}

/** The site a source belongs to, for the per-site cap: its host without "www.". */
export function siteOf(raw) {
  try { return new URL(String(raw ?? "")).hostname.toLowerCase().replace(/^www\./, ""); } catch { return ""; }
}

/** `sources` with at most `cap` per site in front, in order, and every
 *  source past its site's cap after them, in order. Nothing is dropped: a
 *  pool with few sites still fills the top K. */
export function capPerDomain(sources, cap) {
  const n = Math.max(1, Math.floor(Number(cap) || 1));
  const count = new Map();
  const front = [], back = [];
  for (const s of sources || []) {
    const site = siteOf(s?.url);
    const c = count.get(site) || 0;
    count.set(site, c + 1);
    (c < n ? front : back).push(s);
  }
  return [...front, ...back];
}

/** The per-site cap for a report that keeps `topK` sources. */
export const domainCapFor = (topK) => Math.max(2, Math.ceil((Number(topK) || 0) / 5));

// ---- passage selection --------------------------------------------------------

export const PASSAGE_WINDOW = 800;
export const PASSAGE_OVERLAP = 150;
/** The most of one page that is read for passages; a page past it is scored
 *  on its first PASSAGE_SCAN_MAX characters. Bounds the work per page. */
export const PASSAGE_SCAN_MAX = 300_000;
const BM25_K1 = 1.2, BM25_B = 0.75;

const STOP = new Set(("a an and are as at be been being but by can could did do does for from had has have how i if in into is it its may might more most no not of on or our out over so such than that the their them then there these they this those to too was we were what when where which while who whom why will with would you your about after also any between both each few he her his just many much only other own same she some still up very").split(" "));

/** A word without a common English ending ("weighs", "weighed" and
 *  "weighing" all read "weigh"), so a question and a page that inflect a
 *  word differently still match. Words of four letters or fewer are kept. */
export function stem(w) {
  if (w.length <= 4 || /\d/.test(w)) return w;
  for (const end of ["ing", "ed", "es", "s"]) {
    if (w.endsWith(end) && w.length - end.length >= 4 && !(end === "s" && w.endsWith("ss"))) return w.slice(0, -end.length);
  }
  return w;
}

/** The words of a text, lowercased, letters and digits only, stopwords out, each stemmed. */
export function termsOf(text, max = 2000) {
  const out = [];
  const re = /[\p{L}\p{N}]+/gu;
  const s = String(text ?? "").toLowerCase();
  let m;
  while ((m = re.exec(s)) && out.length < max) {
    const w = m[0];
    if (w.length < 2 && !/\d/.test(w)) continue;
    if (STOP.has(w)) continue;
    out.push(stem(w));
  }
  return out;
}

/** Window starts over a text of `len` characters. */
function windowStarts(len, size = PASSAGE_WINDOW, overlap = PASSAGE_OVERLAP) {
  const step = Math.max(1, size - overlap);
  const starts = [];
  for (let at = 0; at < len; at += step) {
    starts.push(at);
    if (at + size >= len) break;
  }
  return starts;
}

/**
 * The windows of `text` scored with BM25 against `query` (a string or a list
 * of strings, each counted). Answers [{ start, end, score }] in document
 * order. Linear in the text read (at most PASSAGE_SCAN_MAX characters).
 */
export function scoreWindows(text, query, { size = PASSAGE_WINDOW, overlap = PASSAGE_OVERLAP } = {}) {
  const src = String(text ?? "").slice(0, PASSAGE_SCAN_MAX);
  const qTerms = [...new Set((Array.isArray(query) ? query : [query]).flatMap((q) => termsOf(q, 200)))];
  const starts = windowStarts(src.length, size, overlap);
  const wins = starts.map((start) => {
    const end = Math.min(src.length, start + size);
    const tf = new Map();
    let len = 0;
    for (const w of termsOf(src.slice(start, end), 4000)) { len++; if (qTerms.includes(w)) tf.set(w, (tf.get(w) || 0) + 1); }
    return { start, end, tf, len };
  });
  const N = wins.length || 1;
  const avg = wins.reduce((a, w) => a + w.len, 0) / N || 1;
  const df = new Map();
  for (const w of wins) for (const t of w.tf.keys()) df.set(t, (df.get(t) || 0) + 1);
  return wins.map((w) => {
    let score = 0;
    for (const [t, f] of w.tf) {
      const idf = Math.log(1 + (N - df.get(t) + 0.5) / (df.get(t) + 0.5));
      score += idf * ((f * (BM25_K1 + 1)) / (f + BM25_K1 * (1 - BM25_B + (BM25_B * w.len) / avg)));
    }
    return { start: w.start, end: w.end, score };
  });
}

/** The separator written between two passages that are not adjacent. */
export const PASSAGE_GAP = " [...] ";

/**
 * The parts of `text` that answer `query`, packed into `budget` characters:
 * { text, selected, totalChars, best }.
 *   - A text within the budget is answered whole (selected false).
 *   - Otherwise the opening window is always kept (a page's lead names what
 *     it is about and when), then the best-scoring windows in score order
 *     while they fit, joined in document order; overlapping or touching
 *     windows merge into one span, and spans are joined with PASSAGE_GAP.
 *     With no query term in the page this is the page's opening, as before.
 *   - `best` is the single best-scoring window (the opening when none
 *     scores), the text a reranker reads for the page.
 */
export function selectPassages(text, query, budget = 6000) {
  const src = String(text ?? "");
  const totalChars = src.length;
  if (totalChars <= budget) {
    const wins = scoreWindows(src, query);
    const top = wins.reduce((b, w) => (w.score > (b?.score ?? 0) ? w : b), null);
    return { text: src, selected: false, totalChars, best: (top ? src.slice(top.start, top.end) : src.slice(0, PASSAGE_WINDOW)) };
  }
  const wins = scoreWindows(src, query);
  const ranked = wins.map((w, i) => ({ ...w, i })).filter((w) => w.score > 0).sort((a, b) => b.score - a.score || a.start - b.start);
  const best = ranked.length ? src.slice(ranked[0].start, ranked[0].end) : src.slice(0, PASSAGE_WINDOW);
  const chosen = [wins[0]];
  const spanChars = (list) => {
    const spans = mergeSpans(list);
    return spans.reduce((a, s) => a + (s.end - s.start), 0) + PASSAGE_GAP.length * Math.max(0, spans.length - 1);
  };
  for (const w of ranked) {
    if (w.i === 0) continue;
    const next = [...chosen, w];
    if (spanChars(next) <= budget) chosen.push(w);
  }
  let spans = mergeSpans(chosen);
  // Room left (few scoring windows): fill with the text that follows the
  // opening, so the page is never answered with less than before.
  let used = spanChars(chosen);
  if (used < budget) {
    const first = spans[0];
    const room = budget - used;
    const nextStart = spans[1]?.start ?? totalChars;
    const grow = Math.min(room, nextStart - first.end);
    if (grow > 0) { first.end += grow; spans = mergeSpans(spans); used += grow; }
  }
  const out = spans.map((s) => src.slice(s.start, s.end).trim()).join(PASSAGE_GAP);
  return { text: out.slice(0, budget), selected: true, totalChars, best };
}

function mergeSpans(list) {
  const sorted = list.map((w) => ({ start: w.start, end: w.end })).sort((a, b) => a.start - b.start);
  const out = [];
  for (const s of sorted) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ ...s });
  }
  return out;
}

// ---- recency -------------------------------------------------------------------

const RECENCY_DAYS = { week: 7, month: 31, year: 366 };

/** The first calendar day (YYYY-MM-DD) of a recency window ending `now`, or
 *  null for "any" or an unknown window. */
export function recencyCutoff(recency, now = Date.now()) {
  const days = RECENCY_DAYS[recency];
  if (!days) return null;
  return new Date(now - days * 86_400_000).toISOString().slice(0, 10);
}

/** `sources` with every source whose published day is known and before
 *  `cutoff` moved behind the rest, in order: { sources, outside }. A source
 *  with no known date stays where it is (the date is unknown, not old). */
export function byRecency(sources, cutoff) {
  if (!cutoff) return { sources: [...(sources || [])], outside: 0 };
  const inside = [], outside = [];
  for (const s of sources || []) (s?.published && s.published < cutoff ? outside : inside).push(s);
  return { sources: [...inside, ...outside], outside: outside.length };
}

/** Today as YYYY-MM-DD (UTC), for a writing prompt. */
export const todayIso = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
