#!/usr/bin/env node
// One deadline per report run (src/report-deadline.js).
//
// A report product makes several paid model calls in a row, each with its own
// timeout; summed they ran past the route's published run time and past the
// buyer's authorization, so a slow run paid its upstream and then could not
// settle. Each report run now has one deadline: the route's run seconds less
// the settle margin, or the payment's settleable window less that margin when
// it ends sooner. This drives the real research handler and the shared
// synthesis helpers with every upstream call stubbed at fetch, with a test
// least step so a whole run fits a second or two, and proves:
//   (a) a run whose authorization has little validity left makes no upstream
//       call it cannot finish, and ends before the authorization;
//   (b) the synthesis' length re-run is skipped when the time left cannot
//       hold it, and the answer is trimmed and marked instead;
//   (c) a run never outlasts its route's published run seconds: a call in
//       flight is cut at the deadline and nothing starts after it;
//   (d) controls: outside a report run, and inside one with full validity,
//       every call is made exactly as before.
// No network and no paid upstream.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { maxOf } from "./lib/spread-safe.js";

process.env.OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "test-key-not-real";
const { RESEARCH_DEEP_TOOLS } = await import("../src/tools/research-deep-kit.js");
const { reportChat, completeSynthesis, proseOf, SHORTENED_NOTE } = await import("../src/report-synthesis.js");
const { fetchOpenRouter } = await import("../src/tools/llm-gateway-kit.js");
const { withReportDeadline, reportDeadlineMs, reportTimeLeftMs, setReportMinStepForTest, REPORT_MIN_STEP_MS, minStepFor } = await import("../src/report-deadline.js");
const { evmRunSecondsFor, SETTLE_MARGIN_SECONDS, SETTLE_RULE_SECONDS } = await import("../src/evm-validity.js");
const { REPORT_DEADLINE_SLUGS } = await import("../src/settle-first-tools.js");
const { readFileSync } = await import("node:fs");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");
const eip = (validBefore) => b64({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", maxTimeoutSeconds: 300 }, payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x" + "ab".repeat(20), to: "0x" + "cd".repeat(20), value: "600000", validAfter: "0", validBefore: String(validBefore), nonce: "0x" + "01".repeat(32) } } });
const reqWith = (header) => ({ headers: header ? { "payment-signature": header } : {}, header: (n) => (header && String(n).toLowerCase() === "payment-signature" ? header : undefined) });
const nowS = () => Math.floor(Date.now() / 1000);

const SUBS = ["alpha topic", "beta topic", "gamma topic"];
const reply = (content, annotations, finish = "stop") => new Response(JSON.stringify({ choices: [{ message: { content, annotations }, finish_reason: finish }], usage: { cost: 0.001 } }), { status: 200, headers: { "content-type": "application/json" } });
// A stub upstream: every call is recorded with the moment it started and how
// it ended. `hang` names the kinds of call that never answer (they end only
// when their signal aborts), `delayMs` delays every answer.
function stub({ hang = new Set(), delayMs = 0, synthFinish = "stop" } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    const kind = String(url).includes("/rerank") ? "rerank" : body.response_format ? "plan" : body.plugins ? "search" : "synth";
    const rec = { kind, startedAt: Date.now(), endedAt: null, aborted: false };
    calls.push(rec);
    const wait = (ms) => new Promise((resolve, reject) => {
      const t = setTimeout(resolve, ms);
      init.signal?.addEventListener("abort", () => { clearTimeout(t); rec.aborted = true; rec.endedAt = Date.now(); reject(Object.assign(new Error("aborted"), { name: "TimeoutError" })); }, { once: true });
    });
    if (hang.has(kind)) await wait(10 * 60_000);
    if (delayMs) await wait(delayMs);
    rec.endedAt = Date.now();
    if (kind === "rerank") return new Response(JSON.stringify({ results: body.documents.map((_, index) => ({ index, relevance_score: 1 - index / 100 })).slice(0, body.top_n), usage: { cost: 0.0004 } }), { status: 200, headers: { "content-type": "application/json" } });
    if (kind === "plan") return reply(JSON.stringify({ sub_questions: SUBS, outline: [] }));
    if (kind === "search") {
      const q = body.messages[0].content;
      const sub = SUBS.findIndex((s) => q.endsWith(`Question: ${s}`));
      return reply(`Facts about ${SUBS[sub]}.`, Array.from({ length: 4 }, (_, i) => ({ type: "url_citation", url_citation: { url: `https://sub${sub}.example/p${i}`, title: `Source ${sub}.${i}`, content: `Source on ${SUBS[sub]} number ${i}.` } })));
    }
    return reply("# Report\n\nA grounded report [1].\n\nA second paragraph [2].", undefined, synthFinish);
  };
  return { fn, calls };
}
async function withFetch(s, fn) {
  const real = globalThis.fetch;
  globalThis.fetch = s.fn;
  try { return await fn(); } finally { globalThis.fetch = real; }
}
const research = RESEARCH_DEEP_TOOLS.find((t) => t.slug === "research");
const runResearch = () => research.handler({ query: "What is the whole story?", format: "json" }, null, { fetchBody: async () => ({ text: "" }) });

// ---- the deadline itself -------------------------------------------------------
{
  const run = evmRunSecondsFor("research");
  ok(run === 180, "research publishes a 180 s run");
  ok(reportDeadlineMs(reqWith(null), "research") === (run - SETTLE_MARGIN_SECONDS) * 1000, "with no payment window the deadline is the route's run seconds less the settle margin");
  const stock = reqWith(eip(nowS() + 300));
  ok(reportDeadlineMs(stock, "research") === (run - SETTLE_MARGIN_SECONDS) * 1000, "a stock 300 s authorization leaves the route's own figure as the deadline");
  const short = reqWith(eip(nowS() + 60));
  const d = reportDeadlineMs(short, "research");
  ok(d <= (60 - SETTLE_RULE_SECONDS - SETTLE_MARGIN_SECONDS) * 1000 && d > 45_000, `a 60 s authorization holds the deadline to its settleable life less the settle margin (${d} ms)`);
  ok(reportDeadlineMs(reqWith(null), "not-a-report-slug") === null, "a slug with no run seconds and no window has no deadline");
  ok(evmRunSecondsFor("ticker-pack") <= 240 && evmRunSecondsFor("linkedin-article") <= 240, "the chained reports publish at most the 240 s the client slack allows");
  const tickerSrc = readFileSync(new URL("../src/tools/ticker-pack-kit.js", import.meta.url), "utf8");
  const tickerOwn = Number((/const RUN_DEADLINE_MS = ([\d_]+);/.exec(tickerSrc) || [])[1]?.replace(/_/g, ""));
  ok(tickerOwn > 0 && tickerOwn <= (evmRunSecondsFor("ticker-pack") - SETTLE_MARGIN_SECONDS) * 1000, `ticker-pack's own deadline (${tickerOwn} ms) fits inside its published run less the settle margin`);
  for (const slug of ["research", "research-max", "dossier", "fund-report", "domain-audit", "token-risk", "recall-report", "insider-report", "filing-report", "token-brief", "ticker-pack", "linkedin-article", "market-brief"]) {
    ok(REPORT_DEADLINE_SLUGS.has(slug) && evmRunSecondsFor(slug) > 0, `${slug} runs under a report deadline with a published run time`);
  }
  ok(!REPORT_DEADLINE_SLUGS.has("decide-execute") && !REPORT_DEADLINE_SLUGS.has("v1-videos"), "decide-execute and the media tiers keep their own bounds");
  const server = serverSource();
  ok(/REPORT_DEADLINE_SLUGS\.has\(tool\.slug\) \? \(\) => withReportDeadline\(req, tool\.slug, runHandler\)/.test(server), "the route dispatcher runs a report product's handler under withReportDeadline");
  ok(minStepFor(120_000) === 30_000 && minStepFor(45_000) === REPORT_MIN_STEP_MS && minStepFor(5_000) === 5_000, "a step starts with a quarter of its own timeout left, never under the least step, never over the timeout");
}

// ---- (a) little validity left: nothing is started that cannot finish -------------
{
  const s = stub();
  const req = reqWith(eip(nowS() + SETTLE_RULE_SECONDS + SETTLE_MARGIN_SECONDS + 5));
  const t0 = Date.now();
  let err = null;
  await withFetch(s, () => withReportDeadline(req, "research", runResearch)).catch((e) => { err = e; });
  ok(err && err.statusCode >= 400, `the run answers ${err?.statusCode} (>= 400: never settled)`);
  ok(s.calls.length === 0, `no upstream call was started (${s.calls.length}): each needed more time than the authorization had left`);
  ok(Date.now() - t0 < 2_000, "the run ended at once, well before the authorization");

  // The same with a test least step: the calls that fit start, each is held
  // to the time left, and the run ends before the authorization stops settling.
  setReportMinStepForTest(300);
  const s2 = stub({ hang: new Set(["synth"]) });
  const validBefore = nowS() + SETTLE_RULE_SECONDS + SETTLE_MARGIN_SECONDS + 2;
  const req2 = reqWith(eip(validBefore));
  let err2 = null;
  await withFetch(s2, () => withReportDeadline(req2, "research", runResearch)).catch((e) => { err2 = e; });
  const settleableBy = (validBefore - SETTLE_RULE_SECONDS) * 1000;
  const last = maxOf(s2.calls.map((c) => c.endedAt || 0));
  ok(err2 && err2.statusCode >= 400, `a run whose synthesis cannot finish answers ${err2?.statusCode}, not a report`);
  ok(s2.calls.some((c) => c.kind === "synth" && c.aborted), "the synthesis in flight was cut at the deadline");
  ok(last <= settleableBy, `every upstream call ended before the authorization stopped being settleable (${settleableBy - last} ms to spare)`);
  setReportMinStepForTest(null);
}

// ---- (b) the length re-run is skipped when time is short ------------------------
{
  setReportMinStepForTest(300);
  const s = stub({ synthFinish: "length", delayMs: 400 });
  let out = null;
  // 1.0 s left: the first synthesis takes 0.4 s, and a re-run as long cannot
  // be guaranteed in what remains once the first is read.
  await withFetch(s, () => withReportDeadline(reqWith(null), "research", () => completeSynthesis((note) => reportChat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "x" + note }], max_tokens: 100 }, 120_000), "~100"), { nowMs: Date.now() - ((evmRunSecondsFor("research") - SETTLE_MARGIN_SECONDS) * 1000 - 700) })).then((r) => { out = r; });
  ok(out && out.rerunSkipped === true && out.cutShort === true, "the re-run is skipped when the time left cannot hold another call as long as the first");
  ok(s.calls.filter((c) => c.kind === "synth").length === 1, "only the first synthesis was paid for");
  ok(proseOf(out.sd, out.cutShort).endsWith(SHORTENED_NOTE), "the first answer is trimmed and marked as shortened");

  // Control: the same with plenty of time re-runs as before.
  const s2 = stub({ synthFinish: "length" });
  let out2 = null;
  await withFetch(s2, () => withReportDeadline(reqWith(null), "research", () => completeSynthesis((note) => reportChat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "x" + note }], max_tokens: 100 }, 120_000), "~100"))).then((r) => { out2 = r; });
  ok(out2 && !out2.rerunSkipped && s2.calls.filter((c) => c.kind === "synth").length === 2, "with time left the re-run is made, as before");
  // Control: outside a report run (second opinion, any other caller) the re-run is made.
  const s3 = stub({ synthFinish: "length" });
  let out3 = null;
  await withFetch(s3, () => completeSynthesis((note) => reportChat({ model: "anthropic/claude-opus-5.5", messages: [{ role: "user", content: "x" + note }], max_tokens: 100 }, 120_000), "~100")).then((r) => { out3 = r; });
  ok(out3 && !out3.rerunSkipped && s3.calls.length === 2, "outside a report run the re-run is made, as before");
  setReportMinStepForTest(null);
}

// ---- (c) a run never outlasts its published run seconds ------------------------
{
  setReportMinStepForTest(200);
  const s = stub({ hang: new Set(["search"]) });
  // The run started (run seconds - settle margin - 1.5 s) ago: 1.5 s left of
  // its own published figure. The searches never answer.
  const runMs = (evmRunSecondsFor("research") - SETTLE_MARGIN_SECONDS) * 1000;
  const endsAt = Date.now() + 1_500;
  let err = null;
  await withFetch(s, () => withReportDeadline(reqWith(null), "research", runResearch, { nowMs: endsAt - runMs })).catch((e) => { err = e; });
  const ended = Date.now();
  ok(err && err.statusCode >= 400, `the run answers ${err?.statusCode}`);
  ok(ended <= endsAt + 500, `the run ended by its deadline (${ended - endsAt} ms after it)`);
  ok(s.calls.filter((c) => c.kind === "search").every((c) => c.aborted && c.endedAt <= endsAt + 100), "every search in flight was cut at the deadline");
  ok(s.calls.every((c) => c.startedAt <= endsAt), "no call started after the deadline");
  ok(!s.calls.some((c) => c.kind === "synth"), "no synthesis was started for a run out of time");

  // fetchOpenRouter itself ends by the run's deadline whatever timeout the caller asked for.
  const s2 = stub({ hang: new Set(["synth"]) });
  const t0 = Date.now();
  let e2 = null;
  await withFetch(s2, () => withReportDeadline(reqWith(null), "research", () => fetchOpenRouter({ model: "anthropic/claude-opus-5.5", messages: [] }, { timeoutMs: 120_000 }), { nowMs: Date.now() + 800 - runMs })).catch((e) => { e2 = e; });
  ok(e2?.statusCode === 504 && Date.now() - t0 < 2_000, `a model call asked for 120 s ends at the run's deadline (${Date.now() - t0} ms)`);
  // And starts nothing once it has passed, before the settle point.
  const s3 = stub();
  let e3 = null;
  await withFetch(s3, () => withReportDeadline(reqWith(null), "research", () => fetchOpenRouter({ model: "anthropic/claude-opus-5.5", messages: [] }, { timeoutMs: 120_000 }), { nowMs: Date.now() - runMs - 10 })).catch((e) => { e3 = e; });
  ok(e3?.statusCode === 504 && s3.calls.length === 0, "a model call after the deadline is refused before anything is sent");
  setReportMinStepForTest(null);
}

// ---- (d) controls: a normal run is unchanged -----------------------------------
{
  const plain = stub();
  const a = await withFetch(plain, runResearch);
  const wrapped = stub();
  const b = await withFetch(wrapped, () => withReportDeadline(reqWith(eip(nowS() + 300)), "research", runResearch));
  ok(a?.report && b?.report && a.report === b.report, "a run with full validity serves the same report as a run with no deadline");
  ok(JSON.stringify(a.sources) === JSON.stringify(b.sources), "and the same sources");
  ok(plain.calls.map((c) => c.kind).join() === wrapped.calls.map((c) => c.kind).join() && wrapped.calls.every((c) => !c.aborted), "and makes the same upstream calls, none cut");
  ok(reportTimeLeftMs() === Infinity, "outside a report run no time limit is read");
  const s = stub();
  const r = await withFetch(s, () => reportChat({ model: "anthropic/claude-opus-5.5", messages: [] }, 45_000));
  ok(r?.choices && s.calls.length === 1, "outside a report run reportChat calls as before");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
