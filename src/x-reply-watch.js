// The reply watch: once a day, the replies to our own X posts, read so a
// person sees a reported problem or a question without searching for it.
//
// WHY NOT MENTIONS. A reply that does not write our handle in its text never
// shows on the mentions timeline. So the watch reads replies by conversation:
// our own posts from the last X_REPLY_WATCH_LOOKBACK_DAYS (the conversations
// we started), then a search for posts in those conversations by anyone else,
// plus one search for direct replies to us (to:<handle>), which also catches a
// reply to a post older than the lookback. The search is the full-archive one
// (/tweets/search/all), or the recent one when X_REPLY_WATCH_SEARCH=recent;
// both are read from the last run's end, so the window is one day either way.
//
// WHAT IT KEEPS. Each new reply is sorted by its own words, with no model:
// problem (a failure word: error, broken, refund, charged...), question (a
// question mark or a leading question word), else other. Problem and question
// rows are kept for X_REPLY_WATCH_KEEP_DAYS as the post id and its link, the
// conversation, the time and the kind: never the reply's text or its author,
// so a reply deleted or made private on X leaves nothing of its content here
// (the link then shows X's own answer), and the person reads the reply on X.
// Other replies are counted only. Never posted to, never answered, never put
// in a public issue: the rows are read only on the token-authed
// /__operator/x-replies.json (and the operator's private brief).
//
// RETENTION. A kept row is a post id of someone else's post, so it is kept
// for at most two days and never looked up again: X_REPLY_WATCH_KEEP_DAYS is
// read up to KEEP_DAYS_MAX (2), and a row leaves the window one check interval
// (CHECK_EVERY_MS) before its days end, so the hourly prune removes it from
// the stored document within 48 hours of the read that kept it. Rows past the
// window are pruned by every run, by every read of the view, and by that
// hourly prune, which runs whether or not the watch is on (so turning it off
// never strands rows); a row an earlier build kept with text or an author id
// loses both at the first prune. The watch keeps none of our own post ids:
// the conversations it reads are held in the run only.
//
// SPEND. Every read goes through the X data kit's own read (xApiRead): the
// same daily ceilings (X_DATA_DAILY_MAX_USD, the hard ceiling) and the same
// booking as the paid tools. A run also holds its own bound on what it spends:
// a read is made only when the run's spend so far (what X billed for what came
// back, actualXReadUsd) plus that read's worst case (estimateXReadUsd) stays
// inside X_REPLY_WATCH_MAX_USD (default 2), so a run never spends past it;
// one that stops there is partial and says so. Pages are bounded too
// (WATCH_MAX_PAGES).
//
// WHEN. Off unless X_REPLY_WATCH=on, never in FREE_MODE, and only with
// X_BEARER_TOKEN set. A check every hour runs the watch when the last run is
// older than RUN_EVERY_MS; the state document holds the last run, so a deploy
// (which restarts the hourly check) never runs it twice in a day, and a run
// claims the document first, so two overlapping processes never both read.
//
// WHERE IT LIVES. One state document (src/json-document.js), x-reply-watch:
// the state database when configured, else X_REPLY_WATCH_FILE, else memory.
import { legalSwitchDate } from "./legal-switch-days.js";
import { createJsonDocument, SKIP_UPDATE } from "./json-document.js";
import { xApiRead, estimateXReadUsd, actualXReadUsd, xDataEnabled } from "./tools/x-data-kit.js";

export const X_REPLY_WATCH_DOC = "x-reply-watch";
export const RUN_EVERY_MS = 22 * 60 * 60 * 1000;
export const CHECK_EVERY_MS = 60 * 60 * 1000;
export const CLAIM_MS = 15 * 60 * 1000;
export const WATCH_MAX_PAGES = 3;
export const ROWS_MAX = 300;
// The most days a kept row (another person's post id) is held, and the most
// it is ever held in the stored document.
export const KEEP_DAYS_MAX = 2;
export const KEEP_MS_MAX = 48 * 60 * 60 * 1000;
// The search operators X documents read a query of up to 512 characters on
// the recent search; the conversation lists are cut to stay under it.
export const QUERY_MAX_CHARS = 500;
const PAGE_SIZE = 100;
const REPLY_FIELDS = "created_at,conversation_id,author_id,in_reply_to_user_id";
const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const ID_RE = /^\d{1,25}$/;

const num = (v, dflt, { min = 0, max = Infinity } = {}) => {
  const n = Number(v);
  return Number.isFinite(n) && n > min && n <= max ? n : dflt;
};
/** The watch's settings, read from the environment each time. */
export function watchSettings(env = process.env) {
  const handle = String(env.X_REPLY_WATCH_HANDLE || "Agent402Tools").trim().replace(/^@/, "");
  return {
    on: env.X_REPLY_WATCH === "on" && env.FREE_MODE !== "true",
    handle: HANDLE_RE.test(handle) ? handle : null,
    search: env.X_REPLY_WATCH_SEARCH === "recent" ? "recent" : "all",
    lookbackDays: num(env.X_REPLY_WATCH_LOOKBACK_DAYS, 7, { max: 30 }),
    keepDays: num(env.X_REPLY_WATCH_KEEP_DAYS, KEEP_DAYS_MAX, { max: KEEP_DAYS_MAX }),
    maxUsd: num(env.X_REPLY_WATCH_MAX_USD, 2, { max: 10 }),
  };
}

/** True while the watch is switched on (the /privacy sentence reads it). */
export const xReplyWatchOn = (env = process.env) => watchSettings(env).on;

// ---- the /privacy item ---------------------------------------------------------
// Printed only while the switch is on. Its text carries its own date, and the
// day the switch was turned on is recorded (src/legal-switch-days.js): while it
// prints, /privacy's "last updated" is the latest of the page's own date and
// those two (never a date after today), so turning the watch on is one step.
// A change to the item's words moves this date (scripts/test-legal-dates.js
// pins the switched-on render to the date it prints).
export const X_REPLY_WATCH_PRIVACY_DATE = "2026-12-15";
const dayWords = (d) => (d === 1 ? "1 day" : `${d} days`);
/** The /privacy list item while the watch is on, else "". */
export function xReplyWatchPrivacyItem(env = process.env) {
  if (!xReplyWatchOn(env)) return "";
  return `
  <li>Once a day we read the public replies to our own posts on X, so a question or a reported problem gets an answer. A reply that asks a question or reports a problem is kept privately for at most ${dayWords(watchSettings(env).keepDays)} as its post id, its link and its time, never its text or its author (a nightly backup made inside that time copies it, see Backups below); other replies are only counted. We never post or answer from that read.</li>`;
}
const LEGAL_DATE_LINE = /last updated (\d{4}-\d{2}-\d{2})\./;
/** A rendered /privacy page: its date is the latest of its own, X_REPLY_WATCH_PRIVACY_DATE while the item prints, and the day the switch last moved. */
export function withXReplyWatchDate(html, { env = process.env, today = new Date().toISOString().slice(0, 10) } = {}) {
  return String(html).replace(LEGAL_DATE_LINE, (m, own) => `last updated ${legalSwitchDate(own, "X_REPLY_WATCH", { on: xReplyWatchOn(env), textDate: X_REPLY_WATCH_PRIVACY_DATE, today })}.`);
}

// ---- sorting a reply by its own words --------------------------------------
const PROBLEM_RE = /\b(?:bugs?|broken|errors?|fail(?:s|ed|ing|ure)?|not work(?:ing)?|(?:does|did|is|was)n'?t work(?:ing)?|won'?t|can'?t|cannot|issues?|problems?|wrong|refunds?|charged|stuck|time[ds]? ?out|outage|down|crash(?:ed|es)?|402|500|502|503|scam)\b/i;
const QUESTION_LEAD_RE = /^(?:@\w+\s+)*(?:how|what|why|when|where|which|who|can|could|does|do|did|is|are|will|would|should|any)\b/i;
/** problem, question or other, from the reply's own text. */
export function replyKind(text) {
  const t = String(text || "").slice(0, 2000);
  if (PROBLEM_RE.test(t)) return "problem";
  if (t.includes("?") || QUESTION_LEAD_RE.test(t.trim())) return "question";
  return "other";
}

/** Conversation search queries, each under QUERY_MAX_CHARS. */
export function conversationQueries(ids, handle) {
  const tail = ` -from:${handle} -is:retweet`;
  const out = [];
  let cur = [];
  const build = (list) => `(${list.map((id) => `conversation_id:${id}`).join(" OR ")})${tail}`;
  for (const id of ids) {
    if (!ID_RE.test(id)) continue;
    if (cur.length && build([...cur, id]).length > QUERY_MAX_CHARS) { out.push(build(cur)); cur = []; }
    cur.push(id);
  }
  if (cur.length) out.push(build(cur));
  return out;
}

const emptyBody = () => ({ userId: null, lastRunAt: null, claimUntil: null, since: null, lastRun: null, rows: [] });
const bodyOf = (b) => (b && typeof b === "object" && Array.isArray(b.rows) ? b : emptyBody());
/** The fields a kept row holds: nothing of the reply's content or its author. */
const KEPT_FIELDS = ["id", "url", "conversationId", "at", "kind", "seenAt"];
const keptRow = (r) => Object.fromEntries(KEPT_FIELDS.map((k) => [k, r?.[k] ?? null]));
const isKeptShape = (r) => r && typeof r === "object" && Object.keys(r).every((k) => KEPT_FIELDS.includes(k));
/** The rows inside the keep window, each in the kept shape; `changed` when that differs from `rows`.
 *  The window ends one check interval early, so the hourly prune removes a
 *  row before its days are up (at most KEEP_MS_MAX after it was read). */
export function pruneRows(rows, { now = Date.now(), keepDays }) {
  const keepAfter = now - Math.min(keepDays * 86_400_000, KEEP_MS_MAX) + CHECK_EVERY_MS;
  const list = Array.isArray(rows) ? rows : [];
  const kept = list.filter((r) => Date.parse(r?.seenAt) > keepAfter).slice(0, ROWS_MAX).map(keptRow);
  return { rows: kept, changed: kept.length !== list.length || !list.every(isKeptShape) };
}

/**
 * The watch. `read(path, params)` is the X read (xApiRead), `estimate` its
 * worst-case price and `actual` what X billed for an answer; a test passes its
 * own of each and of the document.
 */
export function createXReplyWatch({ env = process.env, read = xApiRead, estimate = estimateXReadUsd, actual = actualXReadUsd, enabled = xDataEnabled, isDraining = () => false, doc = null, log = console.warn } = {}) {
  let document = doc;
  const docOf = () => (document ||= createJsonDocument({ name: X_REPLY_WATCH_DOC, file: env.X_REPLY_WATCH_FILE || null, log: () => {} }));
  let timer = null;
  let running = null;

  /** One run now (unless another holds the claim). Answers the run record. */
  async function runOnce({ now = Date.now(), force = false } = {}) {
    const s = watchSettings(env);
    if (!s.handle) return { ok: false, skipped: "X_REPLY_WATCH_HANDLE is not a handle" };
    // Claim the document: due (or forced) and no live claim.
    let claimed = false;
    const c = await docOf().update((cur) => {
      const b = bodyOf(cur);
      if (b.claimUntil && Date.parse(b.claimUntil) > now) return SKIP_UPDATE;
      if (!force && b.lastRunAt && now - Date.parse(b.lastRunAt) < RUN_EVERY_MS) return SKIP_UPDATE;
      claimed = true;
      return { ...b, claimUntil: new Date(now + CLAIM_MS).toISOString() };
    }, { fallback: emptyBody() });
    if (!c.ok) return { ok: false, skipped: "the state document could not be read" };
    if (!claimed) return { ok: true, skipped: "not due" };
    const start = bodyOf(c.body);
    const run = { at: new Date(now).toISOString(), ok: true, partial: null, error: null, reads: 0, budgetUsd: s.maxUsd, spentUsd: 0, posts: 0, conversations: 0, replies: 0, kept: { problem: 0, question: 0 }, other: 0, search: s.search };
    const fresh = [];
    let userId = start.userId;
    const since = start.since && now - Date.parse(start.since) < 7 * 86_400_000 ? start.since : new Date(now - 26 * 3_600_000).toISOString();
    const until = new Date(now - 30_000).toISOString(); // X refuses an end_time under 10 s old
    const bounded = async (path, params) => {
      if (run.spentUsd + estimate(path, params) > s.maxUsd + 1e-12) { run.partial = "the run's spend bound"; return null; }
      run.reads++;
      const data = await read(path, params);
      run.spentUsd += actual(path, data);
      return data;
    };
    try {
      if (!userId) {
        const u = await bounded(`/users/by/username/${s.handle}`, {});
        userId = ID_RE.test(String(u?.data?.id || "")) ? String(u.data.id) : null;
        if (!userId) throw new Error("the handle did not resolve to a user id");
      }
      // Our own posts in the lookback (no replies, no reposts): each one's id is its conversation.
      const conversations = new Set();
      let token = null;
      for (let page = 0; page < WATCH_MAX_PAGES && !run.partial; page++) {
        const data = await bounded(`/users/${userId}/tweets`, { max_results: PAGE_SIZE, exclude: "replies,retweets", start_time: new Date(now - s.lookbackDays * 86_400_000).toISOString(), "tweet.fields": "conversation_id,created_at", ...(token ? { pagination_token: token } : {}) });
        if (!data) break;
        for (const t of Array.isArray(data.data) ? data.data : []) { run.posts++; const id = String(t.conversation_id || t.id || ""); if (ID_RE.test(id)) conversations.add(id); }
        token = data.meta?.next_token || null;
        if (!token) break;
      }
      run.conversations = conversations.size;
      const queries = [`to:${s.handle} -from:${s.handle} -is:retweet`, ...conversationQueries([...conversations], s.handle)];
      const seen = new Set();
      const path = `/tweets/search/${s.search}`;
      for (const query of queries) {
        let next = null;
        for (let page = 0; page < WATCH_MAX_PAGES && !run.partial; page++) {
          const data = await bounded(path, { query, max_results: PAGE_SIZE, start_time: since, end_time: until, "tweet.fields": REPLY_FIELDS, ...(next ? { next_token: next } : {}) });
          if (!data) break;
          for (const t of Array.isArray(data.data) ? data.data : []) {
            const id = String(t.id || "");
            if (!ID_RE.test(id) || seen.has(id) || String(t.author_id || "") === userId) continue;
            seen.add(id); run.replies++;
            const kind = replyKind(t.text);
            if (kind === "other") { run.other++; continue; }
            run.kept[kind]++;
            fresh.push({ id, url: `https://x.com/i/web/status/${id}`, conversationId: ID_RE.test(String(t.conversation_id || "")) ? String(t.conversation_id) : null, at: typeof t.created_at === "string" ? t.created_at.slice(0, 30) : null, kind, seenAt: run.at });
          }
          next = data.meta?.next_token || null;
          if (!next) break;
        }
        if (run.partial) break;
      }
    } catch (e) {
      run.ok = false;
      run.error = String(e?.message || e).slice(0, 200);
    }
    // A run that ended early keeps its window start, so the next run reads it again.
    const nextSince = run.ok && !run.partial ? until : since;
    const saved = await docOf().update((cur) => {
      const b = bodyOf(cur);
      const have = new Set(b.rows.map((r) => r.id));
      const { rows } = pruneRows([...fresh.filter((r) => !have.has(r.id)), ...b.rows], { now, keepDays: s.keepDays });
      return { ...b, userId: userId || b.userId, lastRunAt: run.at, claimUntil: null, since: nextSince, lastRun: run, rows };
    }, { fallback: emptyBody() });
    if (!saved.ok) log(`[x-reply-watch] the run's result could not be saved: ${String(saved.error || "").slice(0, 120)}`);
    log(`[x-reply-watch] run ${run.ok ? "ok" : "failed"}${run.partial ? " (partial)" : ""}: ${run.replies} replies, ${run.kept.problem} problem, ${run.kept.question} question`);
    return run;
  }

  /** Drops rows past the keep window (and any text or author an earlier
   *  build kept). Writes only when something changes. */
  async function prune({ now = Date.now() } = {}) {
    const s = watchSettings(env);
    let removed = 0;
    const r = await docOf().update((cur) => {
      if (!cur || typeof cur !== "object" || !Array.isArray(cur.rows)) return SKIP_UPDATE;
      const p = pruneRows(cur.rows, { now, keepDays: s.keepDays });
      if (!p.changed) return SKIP_UPDATE;
      removed = cur.rows.length - p.rows.length;
      return { ...cur, rows: p.rows };
    }, { fallback: emptyBody() });
    return { ok: r.ok, removed };
  }

  /** The operator view: the switch, the last run and the kept rows (newest first). */
  async function view({ now = Date.now() } = {}) {
    const s = watchSettings(env);
    await prune({ now }).catch(() => {});
    const r = await docOf().read();
    const b = bodyOf(r.ok ? r.body : null);
    return { enabled: s.on && enabled(), switch: s.on ? "on" : "off", handle: s.handle, search: s.search, lookbackDays: s.lookbackDays, keepDays: s.keepDays, runBoundUsd: s.maxUsd, readable: r.ok, lastRunAt: b.lastRunAt, lastRun: b.lastRun, rows: pruneRows(b.rows, { now, keepDays: s.keepDays }).rows };
  }

  /** Hourly check (first one a few minutes after boot). While off it only
   *  prunes, and only where rows can outlive the process (a state database
   *  or X_REPLY_WATCH_FILE), so turning the watch off never strands rows.
   *  Answers true when the watch itself runs. */
  function start({ firstAfterMs = 5 * 60_000 } = {}) {
    const s = watchSettings(env);
    const watching = s.on && enabled();
    const durable = Boolean(doc || env.STATE_DATABASE_URL || env.X_REPLY_WATCH_FILE);
    if (!watching && !durable) return false;
    const pruneOnly = () => prune().catch((e) => log(`[x-reply-watch] prune failed: ${String(e?.message || e).slice(0, 160)}`));
    const tick = () => {
      if (isDraining() || running) return;
      running = (watching ? runOnce().then(pruneOnly) : pruneOnly()).catch((e) => log(`[x-reply-watch] run threw: ${String(e?.message || e).slice(0, 160)}`)).finally(() => { running = null; });
    };
    const first = setTimeout(tick, firstAfterMs); first.unref?.();
    timer = setInterval(tick, CHECK_EVERY_MS); timer.unref?.();
    timers.push(first);
    return watching;
  }
  const timers = [];
  function stop() { if (timer) clearInterval(timer); timer = null; for (const t of timers.splice(0)) clearTimeout(t); }
  return { runOnce, view, prune, start, stop };
}
