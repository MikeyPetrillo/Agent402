// onchain-sql day windows against a stub CDP query service (fetch stubbed in
// process, keys generated locally). The stub runs a whole-range query into
// the service's slow 502 and answers a query carrying one day's block_time
// bounds with that day's rows, so the handler's real path is read:
//   - a long-range plain select that times out whole is answered by day
//     windows, rows merged in order (oldest first, newest first under DESC);
//   - the buyer's LIMIT and the row cap stop the walk; the answer's fields
//     say when it is partial (src/partial-answer.js);
//   - an aggregate, an ORDER BY on another column, a range of a day or less
//     or past the window maximum, and a base table answer as before (one
//     query, the uncharged 422);
//   - no day answering ends in the same uncharged 422 as before, a partial
//     answer is one 200, and a buyer who left stops the walk.
//
//   node scripts/test-onchain-sql-windows.js     (offline)
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { minOf } from "./lib/spread-safe.js";
import { generateKeyPairSync } from "node:crypto";
import { oursMs } from "./lib/ours-clock.js";

const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
process.env.CDP_API_KEY_SECRET = privateKey.export({ type: "pkcs8", format: "pem" });
delete process.env.CDP_SQL_API_KEY_ID;
delete process.env.CDP_SQL_API_KEY_SECRET;
const cdp = await import("../src/tools/cdp-kit.js");
const { CDP_TOOLS, dayWindowPlan, _setSlowQueryGatewayMsForTest, _setQueryHealthForTest, _resetSqlPacerForTest, SQL_MAX_ROWS, SQL_WINDOW_MAX_DAYS, SQL_WINDOW_MAX_QUERIES, QUERY_HEALTH_SQL } = cdp;

let passed = 0, failed = 0;
const ok = (c, m) => { if (c) { passed++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const sql = (q, req) => CDP_TOOLS.find((t) => t.slug === "onchain-sql").handler({ sql: q }, req);
const RETIRED = ["onchain-sql-week", "onchain-sql-range"];
const DAY = 86_400_000;

_resetSqlPacerForTest(0);
_setSlowQueryGatewayMsForTest(40);
_setQueryHealthForTest(true);

// ---- the stub query service ----
// rowsPerDay rows a day, block_time spread over the day; a day query is read
// by its toDateTime bounds, a whole query (no such bound) runs past the window.
let sent = [];
let rowsPerDay = 3;
let dayDelayMs = 5;
let failDay = null;
let onDaySent = null; // called after each day query is received // ISO date (YYYY-MM-DD) whose query answers the slow 502
let wholeAnswers = false;
let whole503 = 0; // whole-range sends that answer 503 before the slow 502
const J = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, init = {}) => {
  const body = init.body ? JSON.parse(init.body) : {};
  const q = String(body.sql || "");
  if (Object.values(QUERY_HEALTH_SQL).includes(q)) return J(200, { result: [{ block_slot: 1 }] });
  sent.push(q);
  const ge = /block_time >= toDateTime\('([^']+)', 'UTC'\)/.exec(q);
  const lt = /block_time < toDateTime\('([^']+)', 'UTC'\)/.exec(q);
  if (!ge && !lt) {
    if (whole503 > 0) { whole503--; return J(503, { errorMessage: "unavailable" }); }
    if (wholeAnswers) return J(200, { result: [{ n: 1 }] });
    return new Promise((r) => setTimeout(() => r(J(502, { errorMessage: "Bad Gateway" })), 60));
  }
  const from = ge ? Date.parse(ge[1].replace(" ", "T") + "Z") : (lt ? Date.parse(lt[1].replace(" ", "T") + "Z") - DAY : 0);
  const day = new Date(from).toISOString().slice(0, 10);
  if (onDaySent) onDaySent(day);
  if (failDay === day) return new Promise((r) => setTimeout(() => r(J(502, { errorMessage: "Bad Gateway" })), 60));
  const desc = /ORDER BY "?block_time"? DESC/i.test(q);
  const limits = [...q.matchAll(/\bLIMIT (\d+)/g)].map((m) => Number(m[1]));
  const cap = limits.length ? minOf(limits) : Infinity;
  const rows = [];
  for (let i = 0; i < rowsPerDay; i++) rows.push({ block_time: new Date(from + Math.floor((i + 0.5) * DAY / rowsPerDay)).toISOString(), day });
  if (desc) rows.reverse();
  return new Promise((r) => setTimeout(() => r(J(200, { result: rows.slice(0, cap) })), dayDelayMs));
};
const reset = () => { sent = []; rowsPerDay = 3; dayDelayMs = 5; failDay = null; wholeAnswers = false; whole503 = 0; onDaySent = null; };
const days = (n) => `SELECT tx_id, block_time FROM solana.instructions WHERE block_time > now() - INTERVAL ${n} DAY AND executing_account = 'x'`;
// Day queries one windowed call can send after its whole-range send.
const D = SQL_WINDOW_MAX_QUERIES - 1;
// A range just over a day that crosses one UTC midnight: two days, so it fits
// the limit (waits out the first two minutes after midnight, where no such
// range in whole minutes exists).
async function twoDayRange() {
  for (;;) {
    const now = Date.now(), m = Math.floor((now % DAY) / 60_000);
    if (m >= 2) return `SELECT tx_id, block_time FROM solana.instructions WHERE block_time > now() - INTERVAL ${1440 + Math.floor(m / 2)} MINUTE AND executing_account = 'x'`;
    await new Promise((r) => setTimeout(r, 5_000));
  }
}
const sortedAsc = (rows) => rows.every((r, i) => i === 0 || rows[i - 1].block_time <= r.block_time);
const sortedDesc = (rows) => rows.every((r, i) => i === 0 || rows[i - 1].block_time >= r.block_time);

try {
  // ---- the plan ----
  {
    const at = Date.parse("2026-11-22T15:00:00Z");
    const p = dayWindowPlan(days(7), at);
    ok(p && p.spans.length === 8 && p.direction === "asc" && p.limit === null, `a 7-day plain select splits into 8 UTC days (got ${p?.spans.length})`);
    const w = p.windowSql(p.spans[1]);
    ok(/WHERE \(\nblock_time > now\(\) - INTERVAL 7 DAY AND executing_account = 'x'\n\) AND block_time >= toDateTime\('2026-11-16 00:00:00', 'UTC'\) AND block_time < toDateTime\('2026-11-17 00:00:00', 'UTC'\)/.test(w), `the buyer's WHERE is kept whole and the day's bounds are ANDed to it (${JSON.stringify(w)})`);
    ok(!/>=/.test(p.windowSql(p.spans[0]).split("\n) AND ")[1]) && !/ < /.test(p.windowSql(p.spans[7]).split("\n) AND ")[1]), "the first day is open below and the last open above: the buyer's bounds decide the edges");
    const c = dayWindowPlan("SELECT a FROM solana.instructions WHERE block_time > now() - INTERVAL 3 DAY -- note\nORDER BY block_time DESC LIMIT 20", at);
    ok(c && c.direction === "desc" && c.limit === 20 && /-- note\n\) AND block_time/.test(c.windowSql(c.spans[0])), "a trailing line comment in WHERE cannot swallow the day's bound; DESC and LIMIT are read");
    for (const [why, q] of [
      ["an aggregate", "SELECT count() FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY"],
      ["GROUP BY", "SELECT executing_account, sum(stack_height) FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY GROUP BY executing_account"],
      ["an -If aggregate", "SELECT countIf(stack_height > 1) FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY"],
      ["DISTINCT", "SELECT DISTINCT tx_signer FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY"],
      ["a window function", "SELECT tx_id, row_number() OVER (ORDER BY block_time) FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY"],
      ["ORDER BY another column", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY ORDER BY tx_id"],
      ["LIMIT m, n", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY LIMIT 10, 5"],
      ["OFFSET", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY LIMIT 5 OFFSET 10"],
      ["a subquery", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY AND tx_signer IN (SELECT a FROM base.events)"],
      ["a JOIN", "SELECT i.tx_id FROM solana.instructions i JOIN solana.instructions j ON i.tx_id = j.tx_id WHERE i.block_time > now() - INTERVAL 7 DAY"],
      ["a second table by comma", "SELECT tx_id FROM solana.instructions, base.blocks WHERE block_time > now() - INTERVAL 7 DAY"],
      ["a base table", "SELECT * FROM base.events WHERE block_time > now() - INTERVAL 7 DAY"],
      ["a day or less", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 1 DAY"],
      [`more than ${SQL_WINDOW_MAX_DAYS} days`, `SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS + 1} DAY`],
      ["an OR", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY OR a = 1"],
      ["SETTINGS", "SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY SETTINGS max_threads = 1"],
    ]) ok(dayWindowPlan(q, at) === null, `not split: ${why}`);
    ok(dayWindowPlan("SELECT count_of_x FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY", at) !== null && dayWindowPlan("SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY AND tx_signer = 'group by sum('", at) !== null, "a column named like an aggregate, or the words inside a string, do not block the split");
  }

  // ---- the windowed call's query limit ----
  ok(D >= 1, `a windowed call has room for at least one day query (limit ${SQL_WINDOW_MAX_QUERIES})`);
  // ---- a range that fits the limit is answered whole from its days ----
  {
    reset();
    const q = await twoDayRange();
    ok(D >= 2 && dayWindowPlan(q).spans.length === 2, "the two-day range splits into two UTC days");
    const r = await sql(q);
    ok(Array.isArray(r.rows) && r.rows.length === 2 * 3 && sortedAsc(r.rows), `the two-day select is answered from its days, oldest first, in order (${r.rows?.length} rows)`);
    ok(r.complete === true && r.truncated === false && r.matched === r.returned && r.windowed?.by === "day" && r.windowed.days === 2 && r.windowed.daysRead === 2, `complete, with the days read in fields (${JSON.stringify(r.windowed)})`);
    ok(sent.length === 1 + 2 && !/toDateTime/.test(sent[0]), `one whole-range query, then one per day (${sent.length} queries)`);
    ok(/one day at a time/.test(r.note), "the note says it was read one day at a time");
  }
  {
    reset();
    const q = await twoDayRange();
    const r = await sql(`${q} ORDER BY block_time DESC`);
    ok(r.rows.length === 2 * 3 && sortedDesc(r.rows) && r.windowed.order === "desc" && r.complete === true, `ORDER BY block_time DESC reads newest first and merges in order (${r.rows.length})`);
  }
  // ---- a range past the limit reads the first days and marks the rest ----
  for (const n of [7, SQL_WINDOW_MAX_DAYS]) {
    reset();
    const p = dayWindowPlan(days(n), Date.now());
    const r = await sql(days(n));
    ok(sent.length <= SQL_WINDOW_MAX_QUERIES && sent.length === 1 + D, `${n} days: the call sends ${sent.length} queries, at most ${SQL_WINDOW_MAX_QUERIES}`);
    ok(r.rows.length === D * 3 && sortedAsc(r.rows) && r.complete === false && r.truncated === true && r.matchedIsLowerBound === true, `${n} days: the rows of the first ${D} days, partial in fields (${r.rows.length})`);
    ok(r.windowed.daysRead === D && r.windowed.days === p.spans.length && r.windowed.stoppedBy === "query-limit" && r.windowed.coveredTo === new Date(p.spans[D].from).toISOString(), `${n} days: the fields name the query limit and what was covered (${JSON.stringify(r.windowed)})`);
    ok(new RegExp(`limit of ${SQL_WINDOW_MAX_QUERIES} queries`).test(r.note) && /for the rest/.test(r.note), `${n} days: the note names the limit and how to read the rest`);
  }
  {
    reset();
    const r = await sql(`${days(7)} ORDER BY block_time DESC`);
    ok(r.rows.length === D * 3 && sortedDesc(r.rows) && r.windowed.order === "desc" && r.windowed.stoppedBy === "query-limit" && sent.length === 1 + D, `DESC past the limit reads the newest ${D} days (${r.rows.length})`);
  }
  // ---- the buyer's LIMIT and the row cap stop the walk ----
  {
    reset();
    const r = await sql(`${days(7)} LIMIT 5`);
    ok(r.rows.length === 5 && r.complete === true && sent.length === 1 + 2, `LIMIT 5 stops after the days that hold 5 rows (${r.rows.length} rows, ${sent.length} queries)`);
  }
  {
    reset();
    rowsPerDay = SQL_MAX_ROWS;
    const r = await sql(days(7));
    ok(r.rows.length === SQL_MAX_ROWS && r.truncated === true && r.complete === false && r.matchedIsLowerBound === true && sent.length === 1 + 2, `past the row cap the first ${SQL_MAX_ROWS} are served, marked truncated (${r.rows.length}, ${sent.length} queries)`);
    ok(/more than 1000 rows matched/.test(r.note), "the note names the cap");
  }
  // ---- partial answers say so in fields ----
  {
    reset();
    const at = Date.now();
    const p = dayWindowPlan(days(7), at);
    failDay = new Date(p.spans[1].from).toISOString().slice(0, 10);
    const r = await sql(days(7));
    ok(r.rows.length === 3 && r.complete === false && r.truncated === true && r.matchedIsLowerBound === true, `a day past the window ends the walk with the rows read so far, partial in fields (${r.rows.length})`);
    ok(r.windowed.daysRead === 1 && r.windowed.stoppedBy === "day-past-window" && r.windowed.coveredTo === new Date(p.spans[1].from).toISOString(), `the fields name what was covered (${JSON.stringify(r.windowed)})`);
    ok(/for the rest/.test(r.note), "the note says how to read the rest");
  }
  {
    reset();
    dayDelayMs = 1200;
    process.env.UPSTREAM_HANDLER_BUDGET_MS = "5000";
    const r = await sql(days(7));
    delete process.env.UPSTREAM_HANDLER_BUDGET_MS;
    ok(r.complete === false && r.windowed.stoppedBy === "time" && r.windowed.daysRead >= 1 && r.windowed.daysRead < D, `the walk stops inside the call's time budget, partial in fields (${r.windowed?.daysRead} days)`);
  }
  // ---- uncharged as before when nothing is delivered ----
  {
    reset();
    const at = Date.now();
    failDay = new Date(at - 7 * DAY).toISOString().slice(0, 10); // the first (open-below) day
    const e = await sql(days(7)).catch((x) => x);
    ok(e?.statusCode === 422 && e?.hint === "narrow-query" && e?.charged === false, `no day answering: the same uncharged narrow-query 422 (${e?.statusCode})`);
  }
  {
    reset();
    rowsPerDay = 0;
    const r = await sql(await twoDayRange());
    ok(Array.isArray(r.rows) && r.rows.length === 0 && r.complete === true && r.windowed.daysRead === 2, "every day read and none matched: a complete answer with no rows");
    reset();
    rowsPerDay = 0;
    const r0 = await sql(days(7)).catch((x) => x);
    ok(!(r0 instanceof Error) && Array.isArray(r0.rows) && r0.rows.length === 0 && r0.complete === false && r0.truncated === true && r0.matched === 0 && r0.matchedIsLowerBound === true && sent.length === 1 + D, `no rows in the days the limit allows: an answer with no rows, marked partial, never complete (${r0?.statusCode ?? "200"}, ${sent.length} queries)`);
    ok(r0.windowed?.daysRead === D && r0.windowed.coveredFrom && r0.windowed.coveredTo && /for the rest/.test(r0.note || ""), `...with the days read, what they cover and the range left (${JSON.stringify(r0.windowed)})`);
  }
  // ---- ORDER BY is read on the same positions as the clauses ----
  {
    const at = Date.now();
    const byOther = 'SELECT "program_id", "block_time" FROM solana.instructions WHERE block_time >= now() - INTERVAL 5 DAY ORDER BY 1, block_time LIMIT 100';
    ok(dayWindowPlan(byOther, at) === null, "ORDER BY 1, block_time after quoted columns is not split (its first key is not block_time)");
    const quoted = 'SELECT "program_id", "block_time" FROM solana.instructions WHERE block_time >= now() - INTERVAL 5 DAY ORDER BY "block_time" DESC LIMIT 100';
    const p = dayWindowPlan(quoted, at);
    ok(p && p.direction === "desc" && p.limit === 100, `ORDER BY "block_time" DESC is split newest first (${JSON.stringify(p && { direction: p.direction, limit: p.limit })})`);
    ok(dayWindowPlan('SELECT "a b c d e f", tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY ORDER BY tx_id', at) === null, "a long quoted column before FROM does not shift where ORDER BY is read");
    reset();
    const e = await sql(byOther).catch((x) => x);
    ok(e?.statusCode === 422 && sent.length === 1, `ORDER BY 1, block_time: one whole-range query and the uncharged 422, never a day's rows (${e?.statusCode}, ${sent.length})`);
  }
  // ---- a long identifier costs linear time in the plan ----
  {
    const id = "test".repeat(14_500);
    const hostile = [
      `SELECT ${id} FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY`,
      `SELECT x AS ${id}test FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY`,
      `SELECT ${id}( FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY`,
    ];
    let worst = 0;
    for (const q of hostile) { let best = Infinity; for (let i = 0; i < 3; i++) { const t = oursMs(); dayWindowPlan(q); best = Math.min(best, oursMs() - t); } worst = Math.max(worst, best); }
    ok(worst < 50, `a ${id.length.toLocaleString("en-US")}-character identifier is planned in under 50 ms (worst ${worst.toFixed(1)} ms)`);
    ok(dayWindowPlan(`SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY AND welchttest(a, b) > 0`) === null && dayWindowPlan(`SELECT ${"f".repeat(70)}(x) FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY`) === null, "an aggregate named on the list, and a function name too long to read, are not split");
    ok(dayWindowPlan("SELECT tx_id, lower(tx_signer) FROM solana.instructions WHERE block_time > now() - INTERVAL 5 DAY") !== null, "an ordinary function call is still split");
  }
  // ---- a buyer who hung up gets no more day queries ----
  {
    reset();
    const req = {};
    onDaySent = () => { req.__a402ClientGoneAt = Date.now(); };
    const r = await sql(days(7), req).catch((x) => x);
    ok(!(r instanceof Error) && r.windowed?.stoppedBy === "caller-gone" && r.windowed.daysRead === 1 && r.complete === false && sent.length === 2, `a caller gone after the first day stops the walk: no further day query, and the days read are answered for the settlement and hang-up rules to decide (${r?.statusCode ?? r?.windowed?.stoppedBy}, ${sent.length} queries)`);
    reset();
    const req2 = {};
    onDaySent = () => { req2.__a402ClientGoneAt = Date.now(); };
    failDay = new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10);
    const e = await sql(days(7), req2).catch((x) => x);
    ok(e?.statusCode === 422 && e?.charged === false, `a caller gone before any day was read: the uncharged 422 (${e?.statusCode})`);
  }
  // ---- the description states the per-call limit ----
  {
    const tool = CDP_TOOLS.find((t) => t.slug === "onchain-sql");
    const days = SQL_WINDOW_MAX_QUERIES - 1;
    for (const [where, text] of [["tool description", tool.description], ["sql field description", tool.discovery.inputSchema.properties.sql.description]]) {
      ok(text.includes(`at most ${SQL_WINDOW_MAX_QUERIES} queries per call`) && text.includes(`${days} ${days === 1 ? "day" : "days"}`) && /windowed\.stoppedBy/.test(text), `the ${where} states the per-call query limit, the days it reads and where the next range is named`);
    }
  }
  // ---- aggregates and other queries are passed through unchanged ----
  {
    reset();
    const agg = "SELECT executing_account, count() AS n FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY GROUP BY executing_account";
    const e = await sql(agg).catch((x) => x);
    ok(e?.statusCode === 422 && e?.hint === "narrow-query" && sent.length === 1 && !/toDateTime/.test(sent[0]), `an aggregate is not split: one query, the uncharged 422 as before (${sent.length})`);
    reset();
    wholeAnswers = true;
    const ok200 = await sql(agg);
    ok(ok200.rows?.length === 1 && !ok200.windowed && sent.length === 1, "an aggregate the service answers is served as before");
    reset();
    wholeAnswers = true;
    const plain = await sql(days(7));
    ok(!plain.windowed && sent.length === 1, "a long-range select the service answers whole is sent once and not split");
    reset();
    const other = await sql("SELECT tx_id FROM solana.instructions WHERE block_time > now() - INTERVAL 7 DAY ORDER BY tx_id").catch((x) => x);
    ok(other?.statusCode === 422 && sent.length === 1, "an ORDER BY on another column is answered as before");
  }

  // ---- a partial walk names no other route: the day-walk routes are retired ----
  {
    ok(RETIRED.every((slug) => !CDP_TOOLS.some((t) => t.slug === slug)), "onchain-sql-week and onchain-sql-range are retired (src/retired-tools.js), not served");
    reset();
    const r = await sql(days(7));
    ok(r.complete === false && r.windowed.stoppedBy === "query-limit" && !("longerRange" in r) && /for the rest/.test(r.note) && !/\/api\/onchain-sql-/.test(r.note), `a 7-day walk the query limit ended names the range left to read and no other route (${r.note})`);
    reset();
    const c = await sql(await twoDayRange());
    ok(c.complete === true && !("longerRange" in c), "a complete windowed answer names no other route");
  }

  // ---- hostile and quoted queries over the longest range a plan reads ----
  {
    reset();
    const longName = `SELECT ${"a".repeat(59_000)}test(tx_id) FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY`;
    const t0 = oursMs();
    const p = dayWindowPlan(longName, Date.now());
    const planMs = oursMs() - t0;
    ok(planMs < 250, `a 59,000-character identifier is read in bounded time (${planMs.toFixed(1)} ms)`);
    const t1 = performance.now();
    const r = await sql(longName).catch((x) => x);
    ok(performance.now() - t1 < 5_000 && (p === null ? sent.length === 1 && r?.statusCode === 422 : true), `onchain-sql answers it promptly (${(performance.now() - t1).toFixed(0)} ms, ${sent.length} queries, plan ${p ? "split" : "not split"})`);
    // The plan's hostile identifiers, over the longest range a plan reads.
    const id = "test".repeat(14_500);
    for (const q of [
      `SELECT ${id} FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY`,
      `SELECT x AS ${id}test FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY`,
      `SELECT ${id}( FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY`,
    ]) {
      reset();
      const t = oursMs();
      const plan = dayWindowPlan(q);
      const planMs = oursMs() - t;
      const out = await sql(q).catch((x) => x);
      const walked = !!out?.windowed;
      ok(planMs < 50 && (walked ? out.windowed.daysRead >= 1 && sent.length <= SQL_WINDOW_MAX_QUERIES && sortedAsc(out.rows) : out?.statusCode === 422 && sent.length === 1), `a ${id.length.toLocaleString("en-US")}-character identifier: planned in ${planMs.toFixed(1)} ms, ${walked ? `walked ${out.windowed.daysRead} days in order` : "answered as onchain-sql"} (${sent.length} queries)`);
    }
    reset();
    const qDesc = `SELECT "program_id", "block_time" FROM solana.instructions WHERE block_time >= now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY ORDER BY "block_time" DESC LIMIT 1000`;
    const rd = await sql(qDesc);
    ok(rd.windowed?.order === "desc" && rd.windowed.daysRead >= 1 && sortedDesc(rd.rows) && rd.windowed.days >= SQL_WINDOW_MAX_DAYS, `ORDER BY "block_time" DESC after quoted columns walks the ${SQL_WINDOW_MAX_DAYS}-day range newest first (${rd.windowed?.daysRead} days read)`);
    reset();
    const quoted = `SELECT "tx_id", 'x' AS "block_time_label", block_time FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY ORDER BY 1, block_time`;
    ok(dayWindowPlan(quoted, Date.now()) === null, "quoted columns with ORDER BY 1, block_time are not windowed");
    const e = await sql(quoted).catch((x) => x);
    ok(e?.statusCode === 422 && e?.charged === false && sent.length === 1, `onchain-sql answers it with one query, the uncharged 422 (${e?.statusCode}, ${sent.length})`);
    reset();
    const quotedOk = `SELECT "tx_id", block_time FROM solana.instructions WHERE block_time > now() - INTERVAL ${SQL_WINDOW_MAX_DAYS} DAY AND tx_signer = 'it''s ORDER BY 1' ORDER BY block_time`;
    const r2 = await sql(quotedOk);
    ok(r2.windowed?.days >= SQL_WINDOW_MAX_DAYS && r2.windowed.daysRead >= 1 && sortedAsc(r2.rows), `quoted columns and a quoted ORDER BY inside a string still walk the range in order (${r2.windowed?.daysRead} days read)`);
  }
  // ---- what a buyer reads before buying: the charge rule and the routes' terms ----
  {
    const { lightningAnyEnabled } = await import("../src/lightning-config.js");
    // Lightning is named only while a Lightning wire is on (src/unread-share.js).
    const CHARGE = `A walk that read at least one day is a served answer, also when it holds no rows. A partial answer owes back the days it did not read (unreadShare, owedUsd, refundStatusUrl): booked as a refund owed to the paying wallet on an x402 exact payment or a Tempo charge, and on credits only the days read are debited; a card, ${lightningAnyEnabled() ? "Lightning, " : ""}a Tempo session or an x402 channel call keeps the full charge (refund: "not-repayable-on-this-rail"). A walk that read no day answers 422 and is not charged (a Tempo push ${lightningAnyEnabled() ? "or Lightning " : ""}payment is final before the call and is booked as owed).`;
    const t = CDP_TOOLS.find((x) => x.slug === "onchain-sql");
    for (const [where, text] of [["description", t.description], ["sql field", t.discovery.inputSchema.properties.sql.description]]) ok(text.includes(CHARGE), `onchain-sql: the ${where} states the charge rule`);
    // The partial note: the charge, and no rows named when there are none.
    reset();
    rowsPerDay = 0;
    const z = await sql(days(7));
    ok(/unreadShare and owedUsd say what is owed back for the days not read; sending the rest of the range is a new call\./.test(z.note) && !/these rows cover/.test(z.note) && /the days read cover/.test(z.note), `the partial note states the charge and names the days read, not rows (${z.note})`);
    reset();
    const r1 = await sql(days(7));
    ok(/unreadShare and owedUsd say what is owed back for the days not read; sending the rest of the range is a new call\./.test(r1.note) && /these rows cover/.test(r1.note), "a partial answer with rows says so too");
    // The unread share in fields: a zero-row partial walk on an x402 exact
    // payment owes back the days it did not read; a complete walk owes nothing.
    const { __test: unreadTest } = await import("../src/unread-share.js");
    const prevCharge = unreadTest.setChargeOf(async (list) => list);
    const paid = () => { const h = { "payment-signature": "e30" }; return { headers: h, header: (n) => h[String(n).toLowerCase()] }; };
    reset();
    rowsPerDay = 0;
    const zr = paid();
    const zp = await sql(days(7), zr);
    // The share is measured against the days one call can read
    // (SQL_WINDOW_MAX_QUERIES - 1), never the range the buyer named: a walk
    // that read every day one call reads owes nothing back, however long the
    // range (a 7-day range or a 31-day one).
    const perCall = SQL_WINDOW_MAX_QUERIES - 1;
    ok(zp.rowCount === 0 && zp.complete === false && zp.windowed.stoppedBy === "query-limit" && zp.windowed.daysRead === perCall && zp.unreadShare?.read === perCall && zp.unreadShare.of === perCall && zp.unreadShare.unit === "days" && zp.payment === "exact"
      && zp.owedUsd === 0 && !("refund" in zp) && !zr.__onSettled,
      `a walk stopped at the per-call limit owes nothing back (${zp.windowed.daysRead} of ${zp.windowed.days} days read, share of ${zp.unreadShare?.of}, owed ${zp.owedUsd})`);
    reset();
    rowsPerDay = 0;
    const lr = paid();
    const lp = await sql(days(31), lr);
    ok(lp.windowed?.stoppedBy === "query-limit" && lp.windowed.days > 30 && lp.owedUsd === 0 && !lr.__onSettled, `a 31-day range read to the per-call limit owes nothing back either (${lp.windowed?.daysRead} of ${lp.windowed?.days}, owed ${lp.owedUsd})`);
    // A walk stopped early owes the per-call days it did not reach.
    reset();
    rowsPerDay = 0;
    failDay = new Date(dayWindowPlan(days(7)).spans[1].from).toISOString().slice(0, 10);
    const er = paid();
    const ep = await sql(days(7), er);
    const unread = perCall - ep.windowed.daysRead;
    ok(ep.windowed.daysRead === 1 && unread > 0 && ep.unreadShare?.of === perCall && Math.abs(ep.owedUsd - Math.round(0.03 * unread / perCall * 1e6) / 1e6) < 1e-9 && ep.refund === "owed" && typeof ep.refundStatusUrl === "string" && er.__onSettled?.length === 1,
      `a walk the service stopped after ${ep.windowed.daysRead} day owes back the per-call days it did not read (owed ${ep.owedUsd}, share of ${ep.unreadShare?.of})`);
    reset();
    const fr = paid();
    const full = await sql(await twoDayRange(), fr);
    ok(full.complete === true && !("owedUsd" in full) && !fr.__onSettled, `control: a complete walk owes nothing and arms nothing (${full.windowed?.daysRead} of ${full.windowed?.days})`);
    unreadTest.setChargeOf(prevCharge);
  }

} finally {
  globalThis.fetch = realFetch;
}
console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
