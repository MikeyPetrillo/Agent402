// The legacy /api/llm* kit meters its upstream spend (2026-09-15).
//
// Until this date the three direct-to-OpenAI tools recorded nothing: no
// gateway_usage event, no daily_upstream_spend row. A buyer settled fifteen
// $0.10 llm-pro calls in one evening and /__operator/margin.json showed the
// revenue against $0 upstream. OpenAI returns token counts and never a cost,
// so the kit prices the usage block itself from the private rate table, and feeds the SAME meter and PostHog event the gateway uses.
//
// Offline: fetch is stubbed with an OpenAI-shaped body; the assertion on the
// meter reads the stats DB's spend rows before and after, so a handler that
// stopped calling the meter (or priced at zero) fails here.
// The meter is read as a before/after delta of today's "gateway" spend, so the
// stats store must be this process's alone: the shared default file (or the
// state database a shell exports) takes other processes' spend too, and a
// parallel run read their spend into this call's delta. A temp SQLite file,
// set before src/stats.js is imported.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { waitUntil } from "./lib/wait-until.js";
process.env.STATS_DB_DIR = mkdtempSync(join(tmpdir(), "llm-kit-spend-"));

delete process.env.POSTHOG_API_KEY; // telemetry off; the METER must still run
process.env.OPENAI_API_KEY = "sk-test-not-real";

const { LLM_TOOLS, openaiCostUsd, openaiCostRow } = await import("../src/tools/llm-kit.js");
const { upstreamCosts } = await import("../src/upstream-costs.js");
const { requireUpstreamCosts } = await import("./lib/require-upstream-costs.js");
requireUpstreamCosts("test-llm-kit-spend");
const stats = await import("../src/stats.js");

let n = 0;
const ok = (c, m) => { assert.ok(c, m); n++; };

// --- the cost table: longest prefix, cached rate, unknown errs HIGH.
// Expectations are computed from the private table, never typed here.
{
  const R = upstreamCosts().openai;
  // The rows this block reads, by name: a table without one (the placeholder
  // file, docs/example-upstream-costs.json, run by test-example-costs-suites.js)
  // fails here naming the row, never with a TypeError.
  const READS = ["gpt-4o", "gpt-4.1", "gpt-4o-mini", "gpt-4.1-mini", "o3-mini", "o3"];
  const lacking = READS.filter((k) => !Object.hasOwn(R, k));
  if (lacking.length) { console.error(`FAIL - test-llm-kit-spend: the cost table has no openai row for ${lacking.join(", ")}`); process.exit(1); }
  const both = (k) => Math.round((R[k].prompt + R[k].completion) * 1e6) / 1e6;
  const u = { prompt_tokens: 1_000_000, completion_tokens: 1_000_000 };
  for (const k of ["gpt-4o", "gpt-4.1", "gpt-4o-mini", "o3-mini", "o3"]) ok(openaiCostUsd(k, u) === both(k), `${k}: input + output rates from its row`);
  ok(openaiCostUsd("gpt-4.1-mini-2025-04-14", u) === both("gpt-4.1-mini"), "a dated id resolves by LONGEST prefix (mini, not 4.1)");
  ok(openaiCostUsd("gpt-4o-2024-08-06", u) === both("gpt-4o"), "gpt-4o dated id");
  const cached = { prompt_tokens: 1_000_000, prompt_tokens_details: { cached_tokens: 1_000_000 }, completion_tokens: 0 };
  ok(openaiCostUsd("gpt-4o", cached) === R["gpt-4o"].cached, "cached prompt tokens bill at the cached rate");
  const dearest = Object.values(R).reduce((a, b) => (b.completion > a.completion ? b : a));
  ok(openaiCostRow("gpt-9-unheard-of") === dearest,
     "a model the table does not know is priced at the DEAREST row - the meter errs high, never silently low");
  ok(openaiCostUsd("gpt-4o", { prompt_tokens: 4000, completion_tokens: 300 }) < 0.1 * 0.7,
     "a typical pro call (4k in + 300 out on gpt-4o) stays inside the margin on the $0.10 price");
}

// --- the handler feeds the meter -------------------------------------------
{
  const spendOf = () => stats.getDailyUpstreamSpend()
    .filter((r) => r.source === "gateway" && r.day === new Date().toISOString().slice(0, 10))
    .reduce((a, r) => a + Number(r.usd_micro || 0), 0);
  const before = spendOf();

  globalThis.fetch = async () => new Response(JSON.stringify({
    model: "gpt-4o-2024-08-06",
    usage: { prompt_tokens: 4000, completion_tokens: 300, total_tokens: 4300 },
    choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }],
  }), { status: 200, headers: { "content-type": "application/json" } });

  const pro = LLM_TOOLS.find((t) => t.slug === "llm-pro");
  const out = await pro.handler({ model: "gpt-4o", messages: [{ role: "user", content: "hello" }] });
  ok(out.choices[0].message.content === "hi", "the buyer's answer is unchanged");
  ok(out.usage.prompt_tokens === 4000, "usage still rides to the buyer");
  // The capture is a lazy import that resolves off the handler's own promise:
  // wait for the row to move (bounded), never a fixed sleep.
  await waitUntil(() => spendOf() !== before, { stepMs: 50 });
  const delta = spendOf() - before;
  // Expected from the private table through the kit's own pricing, never typed.
  const want = Math.round(openaiCostUsd("gpt-4o-2024-08-06", { prompt_tokens: 4000, completion_tokens: 300 }) * 1e6);
  ok(want > 0 && delta === want, `the meter recorded the call's priced upstream cost under source "gateway" (got ${delta === want ? "the priced cost" : want > 0 ? `${(delta / want).toFixed(3)}x the priced cost` : "no priced cost"}; amounts are not printed)`);
}

// --- 2026-10-14: scheduled retirements and reasoning effort ---------------
{
  const { retiredSuccessor, RETIRING } = await import("../src/tools/llm-kit.js");
  const sent = [];
  globalThis.fetch = async (_u, init) => { sent.push(JSON.parse(init.body)); return new Response(JSON.stringify({ model: "x", usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }, choices: [{ message: { role: "assistant", content: "hi" }, finish_reason: "stop" }] }), { status: 200, headers: { "content-type": "application/json" } }); };
  const llm = LLM_TOOLS.find((t) => t.slug === "llm"), pro = LLM_TOOLS.find((t) => t.slug === "llm-pro");
  const m = [{ role: "user", content: "hello" }];
  await llm.handler({ messages: m });
  ok(sent.at(-1).model === "gpt-6-luna" && sent.at(-1).reasoning_effort === "low", "llm: no model is gpt-6-luna (gpt-4o-mini's named replacement), at reasoning_effort low");
  await pro.handler({ messages: m });
  ok(sent.at(-1).model === "gpt-6-luna", "llm-pro: no model is gpt-6-luna");
  {
    const r = await llm.handler({ messages: m, temperature: 0.2, top_p: 0.9 });
    ok(sent.at(-1).model === "gpt-6-luna" && !("temperature" in sent.at(-1)) && !("top_p" in sent.at(-1)) && JSON.stringify(r.agent402_params_not_sent?.params) === '["temperature","top_p"]', "llm, no model, temperature and top_p: gpt-6-luna served without them, the answer names both");
    const named = await llm.handler({ model: "gpt-4o-mini", messages: m, temperature: 0.2 });
    ok(retiredSuccessor("gpt-4o-mini") || (sent.at(-1).temperature === 0.2 && named.agent402_params_not_sent === undefined), "llm, gpt-4o-mini named with temperature: sent as asked while it is served as itself");
    const plain = await llm.handler({ messages: m });
    ok(plain.agent402_params_not_sent === undefined, "control: no sampling knob, no disclosure");
  }
  await llm.handler({ model: "gpt-4o-mini", messages: m });
  ok((retiredSuccessor("gpt-4o-mini") ? sent.at(-1).model === "gpt-6-luna" : sent.at(-1).model === "gpt-4o-mini" && sent.at(-1).reasoning_effort === undefined), "llm: gpt-4o-mini by id is served as itself (no reasoning_effort) until its date, then as gpt-6-luna");
  await llm.handler({ model: "gpt-6-luna", messages: m });
  ok(sent.at(-1).model === "gpt-6-luna" && sent.at(-1).reasoning_effort === "low", "llm: gpt-6-luna by id gets reasoning_effort low by default");
  await pro.handler({ model: "gpt-6.1-sol", messages: m, reasoning_effort: "high" });
  ok(sent.at(-1).reasoning_effort === "high", "llm-pro: a buyer reasoning_effort rides through on a reasoning model");
  // gpt-4o-mini is not a reasoning model while it is served as itself, so a
  // buyer effort is refused the day before its 2027-01-14 shutdown; from that
  // day it is served as gpt-6-luna, which takes the effort. The clock is
  // pinned on each side, so this reads the same on any date.
  {
    const realNow = Date.now;
    try {
      Date.now = () => Date.parse("2027-01-13T23:59:59Z");
      await assert.rejects(llm.handler({ model: "gpt-4o-mini", messages: m, reasoning_effort: "low" }), /not supported by gpt-4o-mini/);
      Date.now = () => Date.parse("2027-01-14T00:00:00Z");
      await llm.handler({ model: "gpt-4o-mini", messages: m, reasoning_effort: "low" });
      ok(sent.at(-1).model === "gpt-6-luna" && sent.at(-1).reasoning_effort === "low", "llm: from 2027-01-14 gpt-4o-mini with reasoning_effort is served as gpt-6-luna, the effort sent");
    } finally { Date.now = realNow; }
  }
  await assert.rejects(pro.handler({ model: "gpt-6.1-sol", messages: m, reasoning_effort: "ultra" }), /must be one of/);
  n += 2;
  const before = Date.parse("2027-01-13T23:59:59Z"), on = Date.parse("2027-01-14T00:00:00Z");
  const sunset = Object.keys(RETIRING).filter((k) => RETIRING[k].until === "2027-01-14");
  ok(sunset.length > 0 && sunset.every((k) => retiredSuccessor(k, before) === null && retiredSuccessor(k, on) === RETIRING[k].use), "each 2027 retiring id is served as itself until 2027-01-14, then by its successor");
  // OpenAI retired o3-mini and then o4-mini; both are served by gpt-5.6-terra.
  ok(retiredSuccessor("o3-mini", Date.now()) === "gpt-5.6-terra" && retiredSuccessor("o4-mini", Date.now()) === "gpt-5.6-terra", "o3-mini and o4-mini, both retired, are served by gpt-5.6-terra");
  ok(retiredSuccessor("o4-mini-2025-04-16", Date.now()) === "gpt-5.6-terra", "a dated o4-mini snapshot follows its family");
  ok(retiredSuccessor("gpt-4o-2024-08-06", on) === "gpt-6.1-sol" && retiredSuccessor("gpt-4o-mini-2024-07-18", on) === "gpt-6-luna" && retiredSuccessor("gpt-5.6-terra", on) === null, "dated snapshots follow their family; other ids are untouched");
  // o3 and o3-pro shut down 2026-12-11: served as themselves until then, then
  // by gpt-6.1-sol, the replacement OpenAI's deprecations page names.
  const o3Before = Date.parse("2026-12-10T23:59:59Z"), o3On = Date.parse("2026-12-11T00:00:00Z");
  ok(["o3", "o3-pro", "o3-2025-04-16"].every((k) => retiredSuccessor(k, o3Before) === null && retiredSuccessor(k, o3On) === "gpt-6.1-sol"), "o3, o3-pro and a dated o3 snapshot are served as themselves until 2026-12-11, then by gpt-6.1-sol");

  // llm-premium still admits the o3 family by name (the description, schema and
  // wiki say so): the admission is date-independent, and a call today reaches
  // upstream instead of answering 400.
  const { tierAdmits, admittedFamilies } = await import("../src/tools/llm-kit.js");
  const premium = LLM_TOOLS.find((t) => t.slug === "llm-premium");
  const o3Ids = ["o3", "o3-pro", "o3-2025-04-16", "o3-pro-2025-06-10"];
  ok(o3Ids.every((k) => tierAdmits(k, "llm-premium")), "llm-premium admits o3, o3-pro and dated o3 snapshots by name");
  ok(!tierAdmits("o3", "llm") && !tierAdmits("o3", "llm-pro"), "the o3 family is kept on llm-premium only");
  for (const k of o3Ids) {
    const r = await premium.handler({ model: k, messages: m });
    ok(r.choices[0].message.content === "hi" && sent.at(-1).model === (retiredSuccessor(k) || k), `llm-premium serves ${k} (no 400)`);
  }
  // From 2026-12-11 llm-premium serves each o3 id by gpt-6.1-sol, which its
  // own list does not name; the successor alone is still refused there, and
  // llm (which admits neither) still refuses the retired o3 id.
  {
    const realNow = Date.now;
    Date.now = () => o3On;
    try {
      for (const k of o3Ids) {
        const r = await premium.handler({ model: k, messages: m });
        ok(r.choices[0].message.content === "hi" && sent.at(-1).model === "gpt-6.1-sol", `from 2026-12-11 llm-premium serves ${k} as gpt-6.1-sol (sent ${sent.at(-1).model})`);
      }
      await assert.rejects(premium.handler({ model: "gpt-6.1-sol", messages: m }), (e) => e.statusCode === 400 && /not allowed/.test(e.message));
      const basic = LLM_TOOLS.find((t) => t.slug === "llm");
      await assert.rejects(basic.handler({ model: "o3", messages: m }), (e) => e.statusCode === 400 && /not allowed/.test(e.message));
      n += 2;
    } finally { Date.now = realNow; }
  }
  for (const k of ["o3x", "o33", "gpt-9-nonsense", "o3pro"]) {
    ok(!tierAdmits(k, "llm-premium"), `control: ${k} is not admitted`);
    await assert.rejects(premium.handler({ model: k, messages: m }), (e) => e.statusCode === 400 && /not allowed/.test(e.message));
    n++;
  }
  // The refusal names every family the validator admits, kept ids included.
  const fams = admittedFamilies("llm-premium");
  ok(fams.includes("o3") && fams.includes("gpt-5.6-terra") && fams.includes("o3-mini") && fams.includes("o3-pro"), "admittedFamilies lists the tier's prefixes and its kept o3 ids");
  await assert.rejects(premium.handler({ model: "gpt-9-nonsense", messages: m }), (e) => {
    const prefixes = (e.message.match(/Allowed prefixes: ([^.]*(?:\.\d[^.]*)*)\./) || [])[1]?.split(", ") || [];
    const kept = (e.message.match(/accepted by exact name[^:]*: (.*)$/) || [])[1]?.split(", ") || [];
    const listed = [...prefixes, ...kept];
    return fams.every((f) => listed.includes(f)) && listed.length === fams.length && fams.every((f) => tierAdmits(f, "llm-premium"));
  });
  n++;
  // A kept retired id is admitted by its exact name (or a dated snapshot),
  // never as a family prefix: an unlisted o3-family id would go upstream as
  // itself at the tier's fixed price. Refused, before any payment gate
  // (validateInput on the tool, read by preValidateInput).
  const { preValidateInput } = await import("../src/handler-input.js");
  const preReq = (model) => ({ method: "POST", path: "/api/llm-premium", headers: { "content-type": "application/json" }, query: {}, body: { model, messages: m } });
  for (const k of ["o3-deep-research", "o3-pro-x", "o3-mini-high", "o4-mini-deep-research", "o3-deep-research-2025-06-26", "o3-pro-2025-06-10-x"]) {
    ok(!tierAdmits(k, "llm-premium"), `llm-premium does not admit ${k} (not a listed retired id)`);
    await assert.rejects(premium.handler({ model: k, messages: m }), (e) => e.statusCode === 400 && /not allowed/.test(e.message));
    const pre = preValidateInput(premium, preReq(k));
    ok(pre?.status === 400 && /not allowed/.test(pre.body.error), `${k} is refused 400 before payment (preValidateInput: ${pre?.status})`);
    n++;
  }
  // Controls: every listed retired id kept on the tier, and a dated snapshot
  // of each, is admitted and passes the pre-payment check, as before.
  for (const k of Object.keys(RETIRING).filter((key) => RETIRING[key].keepOn === "llm-premium")) {
    for (const id of [k, `${k}-2025-04-16`]) {
      ok(tierAdmits(id, "llm-premium") && preValidateInput(premium, preReq(id)) === null, `control: llm-premium admits ${id} and the pre-payment check passes it`);
    }
  }
  for (const id of ["gpt-5.6-terra", "gpt-5.6-terra-2026-07-01"]) ok(tierAdmits(id, "llm-premium") && preValidateInput(premium, preReq(id)) === null, `control: the tier's own family admits ${id}`);
  ok(preValidateInput(premium, preReq(undefined)) === null, "control: a call naming no model passes the pre-payment check");
}

console.log(`test-llm-kit-spend: ${n} assertions OK`);
