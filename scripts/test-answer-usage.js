// The web answer's per-call usage record (src/answer-usage.js) and its price
// floor (ANSWER_PRICE_FLOOR_USD, src/tools/search.js). Offline; every usage
// figure below is made up.
//
//   node scripts/test-answer-usage.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { childJson } from "./lib/child-json.js";

const dir = mkdtempSync(join(tmpdir(), "answer-usage-"));
const FILE = join(dir, "answer-usage.json");
process.env.ANSWER_USAGE_FILE = FILE;
delete process.env.ANSWER_PRICE_FLOOR_USD;
delete process.env.UPSTREAM_COSTS_JSON;
delete process.env.UPSTREAM_COSTS_FILE;

const U = await import("../src/answer-usage.js");
const S = await import("../src/tools/search.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const tag = (o) => ({ "X-Request-Requests": 1, "X-Request-Queries": 2, "X-Request-Tokens-In": 5000, "X-Request-Tokens-Out": 300, "X-Request-Total-Cost": 0.25, ...o });
const NOW = Date.parse("2026-12-05T12:00:00Z");

try {
  // ---- the record ----
  ok(U.noteAnswerUsage(null, NOW) === false && U.noteAnswerUsage({}, NOW) === false && U.noteAnswerUsage({ "X-Request-Total-Cost": "x", other: 1 }, NOW) === false, "a tag with no figure records nothing");
  ok(U.noteAnswerUsage(tag(), NOW) && U.noteAnswerUsage(tag({ "X-Request-Tokens-In": 70000, "X-Request-Total-Cost": 0.5, "X-Request-Queries": 4 }), NOW), "a tag with figures is recorded");
  ok(U.noteAnswerUsage({ "X-Request-Tokens-In": 100 }, NOW), "a tag with one figure is recorded for that figure only");
  let s = await U.answerUsageSummary({ now: NOW });
  ok(s.totals.calls === 3 && s.totals.tokensIn.calls === 3 && s.totals.costUsd.calls === 2, `each figure counts only the calls that reported it (${JSON.stringify({ calls: s.totals.calls, tin: s.totals.tokensIn.calls, cost: s.totals.costUsd.calls })})`);
  ok(s.totals.costUsd.average === 0.375 && s.totals.costUsd.max === 0.5 && s.totals.queries.max === 4 && s.totals.tokensIn.max === 70000, "sums, averages and maxima are exact");
  ok(s.totals.costUsd.p50AtMost === 0.3 && s.totals.costUsd.p95AtMost === 0.5, `percentiles read as the bucket's upper edge, never above the largest value (${s.totals.costUsd.p50AtMost}, ${s.totals.costUsd.p95AtMost})`);
  ok(s.totals.tokensIn.p95AtMost === 70000 && s.totals.tokensIn.p50AtMost === 6000, `token percentiles (${s.totals.tokensIn.p50AtMost}, ${s.totals.tokensIn.p95AtMost})`);
  ok(s.daily.length === 1 && s.daily[0].day === "2026-12-05" && s.daily[0].calls === 3, "one row per UTC day");

  // ---- kept across a restart ----
  const f = await U.flushAnswerUsage({ now: NOW });
  ok(f.ok && f.flushed && existsSync(FILE), "a flush writes the document");
  U.__resetAnswerUsageForTest();
  U.noteAnswerUsage(tag({ "X-Request-Total-Cost": 0.1 }), NOW + 86_400_000);
  s = await U.answerUsageSummary({ now: NOW + 86_400_000 });
  ok(s.stored && s.totals.calls === 4 && s.totals.costUsd.calls === 3 && s.daily.length === 2, `a new process reads the stored days and adds its own (${s.totals.calls} calls over ${s.daily.length} days)`);
  await U.flushAnswerUsage({ now: NOW + 86_400_000 });
  const old = await U.answerUsageSummary({ now: NOW + U.ANSWER_USAGE_KEEP_DAYS * 86_400_000, days: 999 });
  ok(old.windowDays === U.ANSWER_USAGE_KEEP_DAYS && old.totals.calls === 1, "days past the window are not read");

  // ---- the drain's flush holds what was counted while another flush was running ----
  U.__resetAnswerUsageForTest();
  rmSync(FILE, { force: true });
  U.noteAnswerUsage(tag({ "X-Request-Tokens-In": 1111 }), NOW);
  const timerFlush = U.flushAnswerUsage({ now: NOW }); // in flight: it has taken its batch
  U.noteAnswerUsage(tag({ "X-Request-Tokens-In": 2222 }), NOW); // counted after that flush began
  const drain = await U.flushAnswerUsage({ now: NOW }); // the shutdown flush
  await timerFlush;
  const storedNow = JSON.parse(readFileSync(FILE, "utf8"));
  const row = storedNow.days?.["2026-12-05"];
  ok(drain.ok && row?.calls === 2 && row.f.tokensIn.sum === 3333, `the shutdown flush stores both the in-flight batch and the call counted during it (${row?.calls} calls, ${row?.f?.tokensIn?.sum} tokens in)`);
  ok((await U.flushAnswerUsage({ now: NOW })).flushed === false, "control: with nothing pending a flush writes nothing");

  // ---- the answer handler feeds it, and nothing the buyer sent is kept ----
  U.__resetAnswerUsageForTest();
  rmSync(FILE, { force: true });
  const realFetch = globalThis.fetch, realKey = process.env.BRAVE_API_KEY;
  process.env.BRAVE_API_KEY = "test-key";
  const MARK = "zebra-quartz-question";
  try {
    const usage = `<usage>${JSON.stringify(tag({ "X-Request-Tokens-In": 9000 }))}</usage>`;
    const body = `data: ${JSON.stringify({ choices: [{ delta: { content: `An answer naming ${MARK}.${usage}` } }] })}\ndata: [DONE]\n`;
    globalThis.fetch = async () => new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    const out = await S.SEARCH_TOOLS.find((t) => t.slug === "answer").handler({ q: `what is ${MARK}?` });
    ok(out.answer.includes(MARK) && !/usage|Tokens/i.test(JSON.stringify(out)), "the caller's answer carries no usage figures");
  } finally {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.BRAVE_API_KEY; else process.env.BRAVE_API_KEY = realKey;
  }
  s = await U.answerUsageSummary();
  ok(s.totals.calls === 1 && s.totals.tokensIn.max === 9000, "an answer call's usage tag lands in the record");
  await U.flushAnswerUsage();
  const kept = readFileSync(FILE, "utf8");
  ok(!kept.includes(MARK) && !/answer naming|what is/.test(kept), "the stored record holds no question or answer text");
  const strings = []; JSON.parse(kept, (k, v) => { if (typeof v === "string") strings.push(v); return v; });
  ok(strings.every((v) => /^\d{4}-\d{2}-\d{2}T/.test(v) || v === U.ANSWER_USAGE_DOC), `the document holds numbers only (strings: ${JSON.stringify(strings.slice(0, 3))})`);

  // ---- the floor ----
  const F = S.answerPriceFloor;
  ok(F(undefined).usd === null && F("").usd === null && F(undefined).ignored === null, "unset: no floor");
  ok(F("0.1").usd === 0.1 && F(" 0.095 ").usd === 0.095, "a dollar amount is a floor");
  for (const bad of ["abc", "0", "-0.1", "1.5", "$0.1", "0.1234567", "1e-1"]) ok(F(bad).usd === null && typeof F(bad).ignored === "string", `"${bad}" is ignored with a reason`);
  ok(S.answerPriceUsd(undefined) === S.ANSWER_LIST_PRICE_USD && S.answerPriceUsd("0.05") === S.ANSWER_LIST_PRICE_USD && S.answerPriceUsd("0.1") === 0.1, "the floor only ever raises the list price");
  const tool = S.SEARCH_TOOLS.find((t) => t.slug === "answer");
  ok(tool.price === "$0.08" && S.ANSWER_LIST_PRICE_USD === 0.08, "unset: the route sells at its list price, exactly as before");
  // A boot with the setting: the catalog entry itself carries the raised price.
  const priceIn = (v) => childJson(execFileSync(process.execPath, ["--input-type=module", "-e", `import "./scripts/lib/offline-stores.js"; const S = await import("./src/tools/search.js"); console.log(JSON.stringify({ price: S.SEARCH_TOOLS.find((t) => t.slug === "answer").price }));`], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, ANSWER_PRICE_FLOOR_USD: v }, encoding: "utf8" })).price;
  ok(priceIn("0.1") === "$0.1" && priceIn("0.05") === "$0.08" && priceIn("abc") === "$0.08", "a boot with a floor above the list price sells at the floor; below it or malformed, at the list price");

  // ---- the operator report ----
  const r = await S.answerFloorReport();
  ok(r.listPriceUsd === 0.08 && r.priceUsd === 0.08 && r.floor.usd === null && r.floor.setting === "ANSWER_PRICE_FLOOR_USD", "the report names the list price, the price and the setting");
  const { MARGIN } = await import("../src/tools/llm-gateway-kit.js");
  const want = Math.ceil((0.25 / MARGIN) * 1000 - 1e-9) / 1000;
  ok(r.suggestedFloorUsd && r.suggestedFloorUsd.atMax === want && r.suggestedFloorUsd.settlementIncluded === false, `the suggestion keeps the measured call within the margin share (${JSON.stringify(r.suggestedFloorUsd)})`);
  U.__resetAnswerUsageForTest(); rmSync(FILE, { force: true });
  ok((await S.answerFloorReport()).suggestedFloorUsd === null, "no measured call: no suggestion");
} finally {
  U.__resetAnswerUsageForTest();
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
