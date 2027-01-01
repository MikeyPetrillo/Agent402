// How many searches each topic gets, and how many of them a tool matched.
//
// The demand board (src/wish.js) keeps a search only when it finds no tool, so
// it can't say what is asked for most. This adds one per search answered on
// /api/find, /.well-known/search or the connector's catalog.find, an answer
// served from the cache included: a day (UTC), a topic of our own naming
// (src/demand-topics.js), whether a tool matched, and a number. Nothing else is
// held, here or in the store: no words, no caller, no route. The topic is
// worked out from the text in memory, and no error message is ever logged from
// here, since it could quote what was being read. /privacy says all of this.
//
// NOT COUNTED: a search sent with record=false (this site's own pages send it),
// the operator's searches, and our own checks that carry our token or come from
// this machine. A check of ours that carries neither can't be told apart.
//
// STORED as one state document (src/json-document.js): the answer path adds to
// memory, and a timer and shutdown fold the numbers in with update(), which
// never drops another server's. A process that is killed loses the few minutes
// not yet folded in.
//
// WHAT THE PAID REPORT SEES (searchTotals): totals over whole weeks, counted
// from the day counting began, so buying the report every day never shows one
// day by subtraction. A number under five is said as "fewer than 5".
import { createJsonDocument } from "./json-document.js";
import { wishRetentionDays } from "./demand-notices.js";
import { OTHER_TOPIC, TOPICS, topicOf } from "./demand-topics.js";

export const SEARCH_COUNTS_DOC = "search-counts";
export const FLUSH_MS = 300_000;
/** A total under this is never given as a number. */
export const LEAST_SHOWN = 5;
/** Whole weeks of counts, and searches in a topic, before the report leans on them. */
export const ENOUGH_WEEKS = 4, ENOUGH_SEARCHES = 20;
/** The least score that reads as a match, on every search surface. */
export const FIND_WEAK_SCORE = 3;
const DAY = 86_400_000;
const LABELS = new Map([...TOPICS, OTHER_TOPIC].map((t) => [t.id, t.label]));
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const msOf = (day) => Date.parse(`${day}T00:00:00Z`);
const isDay = (d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d)) && Number.isFinite(msOf(d));
const whole = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);

/** Did a tool match this search? The one rule for every surface, read from the
 *  search's own answer: the first tool scores as a match and covers the word the
 *  task turns on; for a task of several steps, every step has a strong match. */
export function searchMatched(answer) {
  if (!answer || answer.usageQuestion) return false;
  if (answer.plan?.steps?.length) return answer.plan.steps.every((s) => s.match === "strong");
  const top = answer.results?.[0];
  return !!top && (top.score ?? 0) >= FIND_WEAK_SCORE && answer.rarestTermCovered !== false;
}

/** How many of a search's first tools count as near its task. */
export const SEARCH_NEAR_MAX = 5;
/** What /api/route reads from the same search (routeQuery's `searchLead`): the
 *  tool that answers the task and the tools ranked near it. Null on a miss, on a
 *  task of several steps, and when the near tools all tie ("option volatility"
 *  reads as every price history alike): no single tool is the answer there. */
export function searchLeadOf(answer) {
  if (!searchMatched(answer) || answer.plan?.steps?.length) return null;
  const first = answer.results.slice(0, SEARCH_NEAR_MAX);
  if (first.length === SEARCH_NEAR_MAX && first[first.length - 1].score === first[0].score) return null;
  const near = first.map((r) => r.slug);
  return { slug: near[0], near };
}

let doc = null, pending = {}, timer = null, flushing = null, swept = "";
const docOf = () => (doc ||= createJsonDocument({ name: SEARCH_COUNTS_DOC, file: process.env.SEARCH_COUNTS_FILE || "/data/search-counts.json", log: () => {} }));

/** Count one answered search. Synchronous, never throws, keeps no text. */
export function noteSearch(text, matched, now = Date.now()) {
  try {
    const q = String(text ?? "").trim();
    if (!q) return false;
    const day = (pending[dayOf(now)] ||= {});
    const n = (day[topicOf([q])] ||= [0, 0]);
    n[matched ? 0 : 1]++;
    return true;
  } catch { return false; } // said nowhere: a message could quote the search
}

/** A stored body with only what this file writes: { since, days: { day: { topic: [matched, not] } } }. */
function readBody(b) {
  const out = { since: isDay(b?.since) ? b.since : null, days: {} };
  for (const [d, topics] of Object.entries(b?.days || {})) {
    if (!isDay(d) || !topics || typeof topics !== "object") continue;
    for (const [id, n] of Object.entries(topics)) if (LABELS.has(id) && Array.isArray(n)) (out.days[d] ||= {})[id] = [whole(n[0]), whole(n[1])];
  }
  return out;
}
function add(days, more) {
  for (const [d, topics] of Object.entries(more)) for (const [id, n] of Object.entries(topics)) {
    const have = ((days[d] ||= {})[id] ||= [0, 0]);
    have[0] += n[0]; have[1] += n[1];
  }
  return days;
}
/** The report's window, and no longer. */
function prune(days, now) {
  const oldest = dayOf(now - (wishRetentionDays() - 1) * DAY);
  for (const d of Object.keys(days)) if (d < oldest) delete days[d];
  return days;
}
/** Fold what is counted into the store. Never throws; a failed write is kept for the next one. */
export function flushSearchCounts({ now = Date.now() } = {}) {
  if (flushing) return flushing;
  const today = dayOf(now);
  // With nothing to add, once a day is enough to delete the day that left the window.
  if (!Object.keys(pending).length && swept === today) return Promise.resolve({ ok: true });
  const batch = pending;
  pending = {};
  const failed = () => {
    pending = prune(add(batch, pending), now);
    console.warn("[search-counts] not stored; the numbers are kept for the next try");
    return { ok: false };
  };
  flushing = docOf().update((b) => {
    const x = readBody(b);
    x.since ||= [today, ...Object.keys(batch)].sort()[0];
    add(x.days, batch);
    prune(x.days, now);
    return x;
  }, { fallback: null }).then((r) => { if (!r?.ok) return failed(); swept = today; return { ok: true }; }, failed).finally(() => { flushing = null; });
  return flushing;
}
/** Record the day counting began, and keep folding in. */
export function startSearchCounts() {
  if (timer) return;
  timer = setInterval(() => { void flushSearchCounts(); }, FLUSH_MS);
  timer.unref?.();
  void flushSearchCounts();
}
/** What is stored, or null when it could not be read. */
export async function readSearchCounts() {
  try { const r = await docOf().read({ quiet: true }); return r?.ok ? readBody(r.body) : null; } catch { return null; }
}

const few = `fewer than ${LEAST_SHOWN}`;
const shown = (n) => (n < LEAST_SHOWN ? few : n);
/** The searches no tool matched, never letting the few that were matched be worked out by subtraction. */
const missedOf = ([hit, miss]) => (miss >= LEAST_SHOWN && hit < LEAST_SHOWN ? `${Math.max(LEAST_SHOWN, hit + miss - LEAST_SHOWN + 1)} or more` : shown(miss));
const wayOf = (a, b) => (a > b * 1.2 ? "rising" : a < b * 0.8 ? "falling" : "steady");
/**
 * Stored counts -> { view, enough }. `view` is what a buyer is shown; `enough`
 * maps a topic to its numbers once there are ENOUGH_WEEKS weeks and
 * ENOUGH_SEARCHES searches of it, for the report's own comparisons.
 */
export function searchTotals(stored, { now = Date.now(), windowDays = wishRetentionDays() } = {}) {
  const enough = new Map();
  if (!stored) return { view: { state: "not read" }, enough };
  if (!stored.since) return { view: { state: "just begun" }, enough };
  const start = msOf(stored.since), today = msOf(dayOf(now));
  // The first day is a part day, so weeks run from the day after it.
  const weeks = Math.max(0, Math.floor((today - start - DAY) / (7 * DAY)));
  if (!weeks) return { view: { state: "just begun", countingSince: stored.since, firstTotalsOn: dayOf(start + 8 * DAY) }, enough };
  const used = Math.min(weeks, Math.max(1, Math.floor(windowDays / 7) - 1));
  const end = start + weeks * 7 * DAY, from = end - (used * 7 - 1) * DAY;
  const sum = (a, b) => {
    const out = new Map();
    for (const [d, topics] of Object.entries(stored.days)) if (msOf(d) >= a && msOf(d) <= b) for (const [id, n] of Object.entries(topics)) { const h = out.get(id) || [0, 0]; out.set(id, [h[0] + n[0], h[1] + n[1]]); }
    return out;
  };
  const of = (n) => (n ? n[0] + n[1] : 0);
  const all = sum(from, end), month = 28 * DAY;
  const last = used >= 8 ? sum(end - month + DAY, end) : null, before = last ? sum(end - 2 * month + DAY, end - month) : null;
  const rows = [...all].filter(([, n]) => of(n) > 0).sort((a, b) => of(b[1]) - of(a[1]) || (a[0] < b[0] ? -1 : 1));
  // Under five, the order would rank them, so those go by name.
  const small = rows.filter(([, n]) => of(n) < LEAST_SHOWN).map(([id]) => LABELS.get(id)).sort();
  const topics = rows.filter(([, n]) => of(n) >= LEAST_SHOWN).map(([id, n]) => {
    const a = of(last?.get(id)), b = of(before?.get(id));
    const trend = last && Math.max(a, b) >= ENOUGH_SEARCHES ? wayOf(a, b) : null;
    if (used >= ENOUGH_WEEKS && of(n) >= ENOUGH_SEARCHES) enough.set(id, { searches: of(n), missed: missedOf(n), missedCount: n[1], trend });
    return { topic: LABELS.get(id), searches: of(n), noToolMatched: missedOf(n), ...(trend ? { trend } : {}) };
  });
  const sumAll = (m) => [...m.values()].reduce((t, n) => t + of(n), 0);
  const allTrend = last && Math.max(sumAll(last), sumAll(before)) >= ENOUGH_SEARCHES ? wayOf(sumAll(last), sumAll(before)) : null;
  return {
    view: {
      state: "ready", countingSince: stored.since, from: dayOf(from), to: dayOf(end), weeks: used,
      // Without the small topics, or a single one could be worked out.
      searches: topics.reduce((n, t) => n + t.searches, 0), ...(allTrend ? { trend: allTrend } : {}), topics, ...(small.length ? { fewerThan5: small } : {}),
    },
    enough,
  };
}

const LEFT_OUT = "Not counted: a search sent with record=false, which is every search from this site's own pages, and our own searches and checks where we can recognise them. A check of ours that we can't recognise is counted.";
/** searchTotals' view as the report prints it, with what it can and can't say. */
export function searchSection(view) {
  const { state, ...x } = view || { state: "not read" };
  const what = "Each search we count on /api/find, /.well-known/search and the connector's catalog.find adds one to its topic, whether or not a tool matched. This is counted apart from the requests above, so the two are never added together.";
  let says;
  if (state === "not read") says = "The search counts could not be read just now, so none are shown.";
  else if (state !== "ready") says = `We have only just begun counting searches by topic${x.countingSince ? `, on ${x.countingSince}. The first totals come on ${x.firstTotalsOn}, after one whole week` : ". The first totals come after one whole week"}. The rest of this report does not depend on them.`;
  else {
    const over = `${x.weeks} whole ${x.weeks === 1 ? "week" : "weeks"}, ${x.from} to ${x.to}`;
    says = x.topics.length ? `${x.searches} searches in topics with ${LEAST_SHOWN} or more, over ${over}. Counting began on ${x.countingSince}.${x.trend ? ` Against the four weeks before, the last four are ${x.trend}.` : ""}` : `No topic had ${LEAST_SHOWN} searches over ${over}. Counting began on ${x.countingSince}.`;
  }
  return {
    says, ...x, whatIsCounted: what, leftOut: LEFT_OUT,
    ...(state === "ready" ? { reading: `noToolMatched: searches where our search found no tool that fits; a task of several steps is matched only when every step has a tool. A match is our search's own reading, not proof that the tool did the job. One caller can search many times, so these are searches, not callers. A number under ${LEAST_SHOWN} is given as "${few}", and the topics in fewerThan5 had that few in all.` } : {}),
  };
}

/** Test seams. */
export function __resetSearchCounts() { pending = {}; doc = null; swept = ""; if (timer) { clearInterval(timer); timer = null; } }
export const __pendingForTest = () => JSON.parse(JSON.stringify(pending));
