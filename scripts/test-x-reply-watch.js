// The reply watch (src/x-reply-watch.js), offline: the X read, its prices and
// the state document are stand-ins. A run reads our handle's id, our own posts
// in the lookback, then the replies by conversation (and to:<handle>) on the
// full-archive search from the last run's end; it keeps only problem and
// question rows (our own posts and repeats never), stops at its spend bound
// and keeps its window for the next run, runs at most once a day, never twice
// at once, prunes rows past the keep window, and only starts while switched on
// outside FREE_MODE. It never posts: the module has no write to X.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const W = await import("../src/x-reply-watch.js");
const { createJsonDocument, SKIP_UPDATE } = await import("../src/json-document.js");

// ---- sorting ------------------------------------------------------------------
ok(W.replyKind("the pdf tool is broken for me") === "problem" && W.replyKind("I got charged twice, refund?") === "problem" && W.replyKind("402 on every call") === "problem", "a failure word sorts a reply as a problem");
ok(W.replyKind("how do I pay with Solana") === "question" && W.replyKind("@Agent402Tools does it take USDC") === "question" && W.replyKind("works with MCP?") === "question", "a question mark or a leading question word sorts a reply as a question");
ok(W.replyKind("nice launch") === "other" && W.replyKind("") === "other", "CONTROL: anything else is other");

// ---- conversation queries -------------------------------------------------------
{
  const ids = Array.from({ length: 40 }, (_, i) => String(1800000000000000000n + BigInt(i)));
  const qs = W.conversationQueries([...ids, "not-an-id"], "Agent402Tools");
  const named = qs.flatMap((q) => [...q.matchAll(/conversation_id:(\d+)/g)].map((m) => m[1]));
  ok(qs.length > 1 && qs.every((q) => q.length <= W.QUERY_MAX_CHARS && q.endsWith("-from:Agent402Tools -is:retweet")), `the conversations are split into queries under ${W.QUERY_MAX_CHARS} characters (${qs.length})`);
  ok(named.length === ids.length && ids.every((id) => named.includes(id)) && !qs.some((q) => q.includes("not-an-id")), "every conversation is searched once, and a value that is not an id never reaches a query");
}

// ---- a run --------------------------------------------------------------------------
const ME = "100";
const replies = {
  to: [
    { id: "300", text: "the pdf tool is broken for me " + "x".repeat(900), author_id: "7", conversation_id: "200", created_at: "2026-12-14T08:00:00.000Z" },
    { id: "301", text: "thanks all, a fix ships today", author_id: ME, conversation_id: "200" },
  ],
  conv: [
    { id: "302", text: "how do I pay with Solana?", author_id: "8", conversation_id: "201", created_at: "2026-12-14T09:00:00.000Z" },
    { id: "303", text: "nice launch", author_id: "9", conversation_id: "201" },
    { id: "300", text: "the pdf tool is broken for me", author_id: "7", conversation_id: "200" },
  ],
};
let calls = [];
const read = async (path, params) => {
  calls.push({ path, params });
  if (path.startsWith("/users/by/username/")) return { data: { id: ME } };
  if (path === `/users/${ME}/tweets`) return { data: [{ id: "200", conversation_id: "200" }, { id: "201", conversation_id: "201" }], meta: {} };
  if (path.startsWith("/tweets/search/")) return { data: params.query.startsWith("to:") ? replies.to : replies.conv, meta: {} };
  throw new Error("unexpected read " + path);
};
const mkDoc = () => createJsonDocument({ name: "x-reply-watch-test", file: null, log: () => {} });
const env = { X_REPLY_WATCH: "on", X_REPLY_WATCH_HANDLE: "Agent402Tools", X_REPLY_WATCH_MAX_USD: "2" };
const make = (o = {}) => W.createXReplyWatch({ env, read, estimate: () => 0.01, actual: (_p, d) => (Array.isArray(d?.data) ? d.data.length : 1) * 0.001, enabled: () => true, log: () => {}, ...o });

const t0 = Date.parse("2026-12-14T12:00:00Z");
{
  const doc = mkDoc();
  const w = make({ doc });
  calls = [];
  const run = await w.runOnce({ now: t0 });
  const v = await w.view({ now: t0 });
  ok(run.ok && !run.partial && run.posts === 2 && run.conversations === 2, `the run reads our handle, then our own posts in the lookback (${JSON.stringify({ posts: run.posts, conversations: run.conversations })})`);
  const tl = calls.find((c) => c.path === `/users/${ME}/tweets`);
  ok(tl && tl.params.exclude === "replies,retweets" && Date.parse(tl.params.start_time) === t0 - 7 * 86_400_000, "our posts are read from the lookback's start, without replies or reposts");
  const searches = calls.filter((c) => c.path.startsWith("/tweets/search/"));
  ok(searches.length === 2 && searches.every((c) => c.path === "/tweets/search/all") && searches[0].params.query === "to:Agent402Tools -from:Agent402Tools -is:retweet" && /conversation_id:200 OR conversation_id:201/.test(searches[1].params.query), "replies are searched on the full archive: to our handle, then by our conversations");
  ok(searches.every((c) => Date.parse(c.params.start_time) === t0 - 26 * 3_600_000 && Date.parse(c.params.end_time) < t0), "the first run reads from a day and two hours back, up to just before now");
  ok(v.rows.length === 2 && v.rows.map((r) => r.id).sort().join() === "300,302", `only the problem and the question are kept (${v.rows.map((r) => r.id).join()})`);
  const p = v.rows.find((r) => r.id === "300");
  ok(p.kind === "problem" && p.url === "https://x.com/i/web/status/300" && p.conversationId === "200" && p.at === "2026-12-14T08:00:00.000Z", "a kept row has its link, its conversation, its time and its kind");
  const stored = JSON.stringify((await doc.read()).body);
  ok(!("text" in p) && !("authorId" in p) && !/broken|Solana|"7"|"8"|author/.test(stored), "neither the view nor the stored document holds the reply's text or its author (what X deletes is never kept here)");
  ok(run.replies === 3 && run.other === 1 && run.kept.problem === 1 && run.kept.question === 1, `our own reply and a repeat are not counted (${run.replies} replies, ${run.other} other)`);
  ok(run.spentUsd > 0 && run.spentUsd <= 2 && v.lastRun?.reads === run.reads && v.enabled === true, "the run books what it spent and the view names the last run");

  // Not due an hour later: no read. Forced, it reads from the last run's end.
  calls = [];
  const again = await w.runOnce({ now: t0 + 3_600_000 });
  ok(again.skipped === "not due" && calls.length === 0, "a run within the day is skipped and reads nothing");
  const forced = await w.runOnce({ now: t0 + 3_600_000, force: true });
  const s2 = calls.filter((c) => c.path.startsWith("/tweets/search/"));
  ok(forced.ok && !calls.some((c) => c.path.startsWith("/users/by/")) && s2.every((c) => c.params.start_time === searches[0].params.end_time), "the next run keeps our id and reads from where the last one ended");
  ok((await w.view({ now: t0 + 3_600_000 })).rows.length === 2, "a reply already kept is not kept twice");

  // Past the keep window the rows go.
  await w.runOnce({ now: t0 + 3 * 86_400_000, force: true });
  ok((await w.view({ now: t0 + 3 * 86_400_000 })).rows.every((r) => Date.parse(r.seenAt) > t0 + 86_400_000), "rows past the keep window are pruned");
}

// The keep window is enforced with no run: the view prunes, and so does the hourly prune.
{
  const doc = mkDoc();
  const w = make({ doc });
  await w.runOnce({ now: t0 });
  // Another person's post id is held at most two days, and the hourly prune
  // removes it within 48 hours of the read that kept it (the window ends one
  // check interval early), never re-checked against X.
  const H = 3_600_000;
  ok((await w.view({ now: t0 + 46 * H })).rows.length === 2 && (await w.prune({ now: t0 + 46 * H })).removed === 0 && (await doc.read()).body.rows.length === 2, "CONTROL: inside the keep window (46 hours after the read) the rows stay, in the view and the stored document");
  const pr = await w.prune({ now: t0 + 47 * H });
  ok(pr.ok && pr.removed === 2 && (await doc.read()).body.rows.length === 0, `47 hours after the read the hourly prune removes the rows from the stored document with no run, so none is held 48 hours (${JSON.stringify(pr)})`);
  ok(W.KEEP_MS_MAX === 48 * H && W.CHECK_EVERY_MS === H, "the keep bound is 48 hours and the prune runs every hour");
  ok(W.watchSettings({}).keepDays === 2 && W.watchSettings({ X_REPLY_WATCH_KEEP_DAYS: "30" }).keepDays === 2 && W.watchSettings({ X_REPLY_WATCH_KEEP_DAYS: "90" }).keepDays === 2 && W.watchSettings({ X_REPLY_WATCH_KEEP_DAYS: "1" }).keepDays === 1, "X_REPLY_WATCH_KEEP_DAYS is read up to 2 days (an earlier 30 or 90 reads as 2; 1 stands)");
  {
    const short = mkDoc();
    const sw = make({ doc: short, env: { X_REPLY_WATCH: "on", X_REPLY_WATCH_KEEP_DAYS: "1" } });
    await sw.runOnce({ now: t0 });
    ok((await sw.prune({ now: t0 + 22 * H })).removed === 0 && (await sw.prune({ now: t0 + 23 * H })).removed === 2, "a one-day window: kept at 22 hours (control), removed at 23");
  }
  // A row an earlier build kept with its text and author loses both at the first prune.
  const legacy = mkDoc();
  await legacy.update(() => ({ userId: ME, lastRunAt: null, claimUntil: null, since: null, lastRun: null, rows: [{ id: "9", url: "https://x.com/i/web/status/9", conversationId: "1", authorId: "77", at: null, kind: "question", text: "how do I pay?", seenAt: new Date(t0).toISOString() }] }), { fallback: {} });
  await make({ doc: legacy }).prune({ now: t0 + 86_400_000 });
  const lr = (await legacy.read()).body.rows;
  ok(lr.length === 1 && lr[0].id === "9" && !("text" in lr[0]) && !("authorId" in lr[0]), "a legacy row inside the window keeps its id and link and loses its text and author");
  let writes = 0;
  const quiet = mkDoc();
  await quiet.update(() => ({ rows: [{ id: "5", url: "https://x.com/i/web/status/5", conversationId: null, at: null, kind: "problem", seenAt: new Date(t0).toISOString() }] }), { fallback: {} });
  const counting = { read: () => quiet.read(), update: (fn, o) => quiet.update((cur) => { const r = fn(cur); if (r !== SKIP_UPDATE) writes++; return r; }, o) };
  const qp = await make({ doc: counting }).prune({ now: t0 + 86_400_000 });
  ok(writes === 0 && qp.removed === 0 && (await quiet.read()).body.rows.length === 1, "CONTROL: a prune with nothing to remove writes nothing");
  // Off, a durable document still gets the hourly prune; with no durable store nothing starts.
  const offW = W.createXReplyWatch({ env: {}, read, enabled: () => true, log: () => {}, doc: mkDoc() });
  ok(offW.start({ firstAfterMs: 1e9 }) === false, "off: the watch itself does not run");
  offW.stop();
  ok(W.createXReplyWatch({ env: {}, read, enabled: () => true, log: () => {} }).start({ firstAfterMs: 1e9 }) === false, "off with no state database or file: nothing to prune, nothing scheduled");
}

// The spend bound: a read whose worst case would take the run past it is not made.
{
  const w = make({ doc: mkDoc(), estimate: () => 0.9, actual: () => 0.9 });
  calls = [];
  const run = await w.runOnce({ now: t0 });
  ok(run.partial === "the run's spend bound" && calls.length === 2 && run.spentUsd <= 2, `the run stops at its spend bound (${calls.length} reads)`);
  const v = await w.view({ now: t0 });
  calls = [];
  await w.runOnce({ now: t0 + 23 * 3_600_000 });
  ok(Date.parse(v.lastRun.at) === t0 && calls.filter((c) => c.path.startsWith("/tweets/search/")).every((c) => Date.parse(c.params.start_time) === t0 - 26 * 3_600_000), "a partial run keeps its window start, so the next run reads it again");
}

// Two runs at once: the claim lets one read.
{
  const doc = mkDoc();
  const a = make({ doc }), b = make({ doc });
  calls = [];
  const [ra, rb] = await Promise.all([a.runOnce({ now: t0 }), b.runOnce({ now: t0 })]);
  ok([ra, rb].filter((r) => r.skipped).length === 1 && calls.filter((c) => c.path.startsWith("/users/by/")).length === 1, "two overlapping processes: one runs, the other skips");
}

// A failed read: the run says so and keeps its window.
{
  const w = make({ doc: mkDoc(), read: async () => { throw Object.assign(new Error("X data tools have reached today's usage cap"), { statusCode: 503 }); } });
  const run = await w.runOnce({ now: t0 });
  ok(run.ok === false && /usage cap/.test(run.error) && (await w.view({ now: t0 })).rows.length === 0, "a refused read ends the run as failed, with the reason");
}

// The switch.
{
  const off = (o) => W.createXReplyWatch({ read, enabled: () => true, log: () => {}, doc: mkDoc(), ...o });
  ok(off({ env: {} }).start() === false && off({ env: { X_REPLY_WATCH: "on", FREE_MODE: "true" } }).start() === false && off({ env: { X_REPLY_WATCH: "on" }, enabled: () => false }).start() === false, "off by default, in FREE_MODE and without the X key");
  const on = off({ env: { X_REPLY_WATCH: "on" } });
  ok(on.start({ firstAfterMs: 1e9 }) === true, "CONTROL: switched on with the key, it starts");
  on.stop();
  ok(W.watchSettings({ X_REPLY_WATCH_HANDLE: "bad handle!" }).handle === null && W.watchSettings({}).handle === "Agent402Tools" && W.watchSettings({ X_REPLY_WATCH_SEARCH: "recent" }).search === "recent", "the handle is checked; the search is the full archive unless set to recent");
}

// The /privacy item and its date: only while on; the page's date is the later of its own and the item's, never after today.
{
  const page = "<p>last updated 2026-12-13.</p>";
  ok(W.xReplyWatchPrivacyItem({}) === "" && W.withXReplyWatchDate(page, { env: {} }) === page, "off: no /privacy item and the page keeps its date");
  ok(/replies to our own posts on X/.test(W.xReplyWatchPrivacyItem({ X_REPLY_WATCH: "on" })) && /kept privately for at most 2 days as its post id, its link and its time, never its text or its author/.test(W.xReplyWatchPrivacyItem({ X_REPLY_WATCH: "on" })), "on: the item names what is kept (ids, link and time, never the text) and for how long");
  ok(W.withXReplyWatchDate(page, { env: { X_REPLY_WATCH: "on" }, today: W.X_REPLY_WATCH_PRIVACY_DATE }) === `<p>last updated ${W.X_REPLY_WATCH_PRIVACY_DATE}.</p>`, "on: the page prints the item's date when it is later");
  ok(W.withXReplyWatchDate("<p>last updated 2099-01-01.</p>", { env: { X_REPLY_WATCH: "on" }, today: "2099-01-02" }) === "<p>last updated 2099-01-01.</p>" && W.withXReplyWatchDate(page, { env: { X_REPLY_WATCH: "on" }, today: "2026-12-13" }) === page, "CONTROL: a later page date stands, and the item's date is never printed before its day");
}

// Never a write to X: the module reads only through the kit's read.
{
  const src = readFileSync(new URL("../src/x-reply-watch.js", import.meta.url), "utf8");
  ok(!/method\s*:|x-oauth|tweet-queue|createTweet|\/2\/tweets["'`]/.test(src) && /xApiRead/.test(src), "the module has no write to X and reads through the kit");
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
