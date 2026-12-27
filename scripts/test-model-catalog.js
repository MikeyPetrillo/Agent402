#!/usr/bin/env node
// The metered chat route refuses a model id the upstream's live list does not
// carry BEFORE any payment gate (src/model-catalog.js; server.js mounts the
// check ahead of the gates), and fails open with no fresh list.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
// Its quotes and caps read the private upstream-cost table: without it they
// fall to the floor and the checks fail for that reason, so a missing table is
// named (a failure under CI, a skip locally) instead.
const { costsOrStandIn } = await import("./lib/stand-in-costs.js");
const COSTS = costsOrStandIn("test-model-catalog");
import { createServer } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { refreshModelCatalog, unknownModelRefusal, isListedModel, contextTokensOf, _setModelCatalogForTest, modelCatalogWanted } from "../src/model-catalog.js";
import { createPrePaymentRefusalRecorder, createPrePaymentLogSampler, createCoverRefusalLogSampler, stripControlChars, withPushExceptionText } from "../src/prepayment-refusal.js";
import { PUSH_EXCEPTION } from "../src/tempo-push-debts.js";
import { upstreamCostsLoaded } from "../src/upstream-costs.js";
import { METERED_UNPAID_QUOTES_PER_MIN } from "../src/unpaid-quote-budget.js";
import { Challenge, Credential } from "mppx";
import { waitUntil } from "./lib/wait-until.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

// The OpenAI ids below have no shutdown date (RETIRING_MODELS,
// src/tools/llm-gateway-kit.js), so each is served as itself on any day the
// suite runs; a retiring id would be served by its successor from its date.
const LISTED = ["deepseek/deepseek-v4-flash", "deepseek/deepseek-v4", "deepseek/deepseek-chat-v3.1", "openai/gpt-6-luna", "anthropic/claude-opus-5", "openai/gpt-3.5-turbo-0613", "openai/gpt-4", "openai/gpt-6.1-terra"];
for (let i = 0; i < 120; i++) LISTED.push(`filler/model-${i}`);
const BAD = "deepseek/deepseek-v4-1-flash-1017-uncensored";
const DOTTED = "deepseek/deepseek-v4.1-flash-1017";
// Context windows (tokens) the stub list states for a few ids.
const CTX = { [DOTTED]: 1_048_576, "deepseek/deepseek-v4-flash": 1_048_576, "openai/gpt-6-luna": 128_000, "openai/gpt-6.1-terra": 128_000, "deepseek/deepseek-chat-v3.1": 163_840 };

// --- unit -------------------------------------------------------------------
// Offline: a miss-triggered read goes to a closed local port unless stubbed.
process.env.MODEL_CATALOG_URL = "http://127.0.0.1:9/api/v1/models";
{
  _setModelCatalogForTest(null);
  ok(unknownModelRefusal(BAD) === null, "no list read yet: nothing is refused (fail open)");
  _setModelCatalogForTest(LISTED, Date.now() - 31 * 60_000);
  ok(unknownModelRefusal(BAD) === null, "a list older than 30 minutes judges nothing (fail open)");
  _setModelCatalogForTest(LISTED, Date.now() - 29 * 60_000);
  ok(unknownModelRefusal(BAD, { refreshOnMiss: false }) !== null, "a list 29 minutes old still judges");
  _setModelCatalogForTest(LISTED);
  const r = unknownModelRefusal(BAD);
  ok(typeof r === "string" && r.includes(BAD) && /Nothing was charged/.test(r), "an unlisted id is refused, naming it and that nothing was charged");
  ok(/deepseek\/deepseek-v4-flash/.test(r) && !/filler/.test(r), `the refusal names listed ids from the same vendor only (${r})`);
  ok(unknownModelRefusal("deepseek/deepseek-v4-flash") === null, "a listed id passes");
  ok(unknownModelRefusal("openai/gpt-6-luna:nitro") === null, "a routing variant is judged by its base id");
  ok(unknownModelRefusal("OpenAI/GPT-6-Luna") === null, "ids compare without case");
  ok(!/deepseek-chat-v3\.1/.test(unknownModelRefusal(BAD, { suggest: (x) => x !== "deepseek/deepseek-chat-v3.1" })), "suggestions keep only ids the route serves");
  ok(/include: deepseek\/deepseek-v4-flash/.test(unknownModelRefusal(BAD)), `the closest id is named first (${unknownModelRefusal(BAD)})`);
  // A miss starts a fresh read (at most once a minute), so a just-listed model is served soon.
  {
    let reads = 0;
    await sleep(100); // any earlier miss-triggered read (to the closed port) has ended
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { reads++; return new Response(JSON.stringify({ data: [...LISTED, "deepseek/deepseek-v5"].map((id) => ({ id })) }), { status: 200 }); };
    try {
      _setModelCatalogForTest(LISTED);
      ok(unknownModelRefusal("deepseek/deepseek-v5") !== null, "a model newer than the last read is refused once");
      await new Promise((r) => setTimeout(r, 50));
      ok(reads === 1 && unknownModelRefusal("deepseek/deepseek-v5") === null, `the miss started a read and the new model passes after it (reads ${reads})`);
      unknownModelRefusal("deepseek/never-listed"); unknownModelRefusal("deepseek/never-listed-2");
      await new Promise((r) => setTimeout(r, 50));
      ok(reads === 1, `two more misses inside the minute start no read (reads ${reads})`);
    } finally { globalThis.fetch = realFetch; _setModelCatalogForTest(LISTED); }
  }
  process.env.OPENROUTER_API_KEY ||= "test-key-never-used";
  const { validateRequest, meteredModelRefusal, RETIRING_MODELS } = await import("../src/tools/llm-gateway-kit.js");
  ok(meteredModelRefusal("auto") === null && meteredModelRefusal("default") === null, "ids with no vendor keep their own answers");
  // Ids a tier stopped serving because their listed price is above its bound
  // (rate-free: the tier lists alone decide, so this runs without the table).
  {
    const { tierAllows, tierFor, reasoningProfile } = await import("../src/tools/llm-gateway-kit.js");
    const said = (model, slug) => { try { validateRequest({ model, messages: [{ role: "user", content: "hi" }] }, slug, { clamp: false }); return ""; } catch (x) { return `${x.statusCode} ${x.message}`; } };
    const FLASH = "google/gemini-3.5-flash-lite", PRIME = "qwen/qwen3.8-max-prime", CODER = "qwen/qwen-2.5-coder-32b-instruct";
    ok(!tierAllows("v1-chat-nano", FLASH) && tierFor(FLASH) === "v1-chat" && /^400 .*is served by the v1-chat tier - call \/v1\/chat\/completions /.test(said(FLASH, "v1-chat-nano")), "gemini-3.5-flash-lite left nano: named there, the 400 names the base route");
    ok(!tierAllows("v1-chat", PRIME) && !tierAllows("v1-chat", PRIME + ":nitro") && tierAllows("v1-chat-metered", PRIME) && tierAllows("v1-chat", "qwen/qwen4-max"), "qwen3.8-max-prime is refused by name on base and kept on metered; the qwen/ family stays on base");
    ok(said(PRIME, "v1-chat") === '400 Model "qwen/qwen3.8-max-prime" is served by the v1-chat-metered tier - call /v1/metered/chat/completions (quoted per request from $0.001) instead.', "named on base, the 400 names the metered route once: " + said(PRIME, "v1-chat"));
    ok(["v1-chat-auto", "v1-chat-grounded"].every((t) => !tierAllows(t, CODER) && /^400 .*is served by the v1-chat tier /.test(said(CODER, t)) && tierAllows(t, "deepseek/deepseek-chat")) && tierAllows("v1-chat", CODER), "qwen-2.5-coder-32b-instruct left auto and grounded (the 400 names base); deepseek-chat stays");
    ok(["anthropic/claude-opus-5.6", "anthropic/claude-sonnet-5.6"].every((id) => reasoningProfile(id)?.id === id && reasoningProfile(id).mandatory === true && !reasoningProfile(id).efforts.includes("none")), "Opus 5.6 and Sonnet 5.6 have their own mandatory reasoning rows");
  }
  const retiring = Object.keys(RETIRING_MODELS || {})[0];
  ok(!retiring || meteredModelRefusal(retiring) === null, `a retiring id is left to its own fallback even when unlisted (${retiring})`);
  const sug = meteredModelRefusal("openai/gpt-not-a-model-xyz") || "";
  ok(!/gpt-3\.5|gpt-4,|gpt-4\./.test(sug), `suggestions are ids the metered route serves (${sug.slice(0, 200)})`);
  const body = (model) => ({ model, messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
  let e = null; try { validateRequest(body(BAD), "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && e?.code === "unknown_model", "the metered handler's own validation refuses the unlisted id too (a request past the gate, e.g. a Tempo push)");
  e = null; try { validateRequest(body("deepseek/deepseek-v4-flash"), "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(e?.code !== "unknown_model", `a listed id passes the handler's validation (${e?.message || "ok"})`);
  const small = await refreshModelCatalog({ fetchImpl: async () => new Response(JSON.stringify({ data: [{ id: "a/b" }] }), { status: 200 }) });
  ok(small === false && unknownModelRefusal(BAD) !== null, "an implausibly small list is a failed read and keeps the last good one");
  const down = await refreshModelCatalog({ fetchImpl: async () => { throw new Error("egress down"); } });
  ok(down === false && unknownModelRefusal(BAD) !== null, "an unreadable list keeps the last good one while it is fresh");

  // An id with a same-family successor is left to its fallback even when unlisted.
  const { AVAILABILITY_SUCCESSORS } = await import("../src/tools/llm-gateway-kit.js");
  const withSuccessor = Object.keys(AVAILABILITY_SUCCESSORS || {})[0];
  ok(!!withSuccessor && unknownModelRefusal(withSuccessor, { refreshOnMiss: false }) !== null && meteredModelRefusal(withSuccessor) === null, `an id with a successor is not refused before payment though unlisted (${withSuccessor})`);
  // Closest suggestion first; wording; the echoed id is bounded.
  _setModelCatalogForTest([...LISTED, "anthropic/claude-sonnet-5", "anthropic/claude-sonnet-5.5", "anthropic/claude-opus-5.5"]);
  ok(/include: anthropic\/claude-sonnet-5,/.test(unknownModelRefusal("anthropic/claude-sonet-5", { refreshOnMiss: false })), `the nearest id is named first (${unknownModelRefusal("anthropic/claude-sonet-5", { refreshOnMiss: false })})`);
  ok(/not a chat model id/.test(unknownModelRefusal(BAD, { refreshOnMiss: false })), "the refusal says chat model (an embedding or speech id is served elsewhere)");
  ok(unknownModelRefusal("x/" + "a".repeat(100_000), { refreshOnMiss: false }).length < 600, "a huge model id is not echoed back whole");
  // After a failed read, a miss starts no read until the refresh interval passes.
  {
    let reads = 0;
    await sleep(100);
    _setModelCatalogForTest(LISTED);
    await refreshModelCatalog({ fetchImpl: async () => { throw new Error("down"); } });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => { reads++; return new Response("{}", { status: 503 }); };
    try {
      unknownModelRefusal("deepseek/miss-after-failure");
      await sleep(50);
      ok(reads === 0, `a miss right after a failed read starts no read (reads ${reads})`);
    } finally { globalThis.fetch = realFetch; _setModelCatalogForTest(LISTED); }
  }
  // Read in production only (or against a stub).
  ok(modelCatalogWanted({}) === false && modelCatalogWanted({ OPENROUTER_API_KEY: "k" }) === false && modelCatalogWanted({ OPENROUTER_API_KEY: "k", NODE_ENV: "production" }) === true
    && modelCatalogWanted({ OPENROUTER_API_KEY: "k", RAILWAY_ENVIRONMENT_NAME: "production", X402_SYNC_ON_START: "false" }) === false && modelCatalogWanted({ MODEL_CATALOG_URL: "http://x" }) === true,
    "the list is read only in production with a key, or from a stub");
  // The read is not counted in the upstream health lane.
  {
    const { createToolFailureMonitor } = await import("../src/tool-failure-monitor.js");
    const m = createToolFailureMonitor({ env: {} });
    const seen = [];
    m.observeFetch("openrouter.ai", { then: (f) => { seen.push("then"); } }, { [Symbol.for("agent402.noOutcome")]: true }, "background");
    m.observeFetch("openrouter.ai", { then: (f) => { seen.push("then"); } }, {}, "background");
    await sleep(10);
    ok(seen.length === 1, `a model-list read is skipped by the upstream monitor; a chat call is counted (${seen.length})`);
  }
}

// --- model id help: hyphenated versions, suggestions, input size -------------
{
  const k = await import("../src/tools/llm-gateway-kit.js");
  const { canonicalModel, meteredModelVerdict, validateRequest, maxInputCharsFor, meteredInputSizeRefusal, TIERS, METERED_MAX_INPUT_CHARS_CEILING } = k;
  _setModelCatalogForTest([...LISTED, DOTTED, "deepseek/deepseek-v4.1-flash"], Date.now(), CTX);
  ok(canonicalModel("deepseek/deepseek-v4-1-flash-1017") === DOTTED, `a hyphenated version serves its dotted id when that id is listed (${canonicalModel("deepseek/deepseek-v4-1-flash-1017")})`);
  ok(canonicalModel("deepseek-v4-1-flash-1017") === DOTTED && canonicalModel("deepseek/deepseek-v4-1-flash-1017:nitro") === `${DOTTED}:nitro`, "a bare vendor id and a routing variant map the same way");
  ok(canonicalModel(BAD) === BAD, `an id with an unlisted suffix is left as sent, never mapped to a different model (${canonicalModel(BAD)})`);
  ok(canonicalModel("openai/gpt-4-turbo-2024-04-09") === "openai/gpt-4-turbo-2024-04-09", "a dated id whose dotted form is not listed is unchanged");
  ok(canonicalModel("deepseek/deepseek-v4-flash") === "deepseek/deepseek-v4-flash", "a listed id is never rewritten");
  let e = null; try { validateRequest({ model: "deepseek/deepseek-v4-1-flash-1017", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(e?.code !== "unknown_model", `the hyphenated id passes the metered validation (${e?.message || "ok"})`);
  const v = meteredModelVerdict(canonicalModel(BAD));
  ok(v && v.suggestions[0] === DOTTED && v.suggestions.length <= 3, `the unlisted suffix is refused with ${DOTTED} first (${JSON.stringify(v?.suggestions)})`);
  e = null; try { validateRequest({ model: BAD, messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(e?.code === "unknown_model" && e?.suggestions?.[0] === DOTTED, "the handler's own refusal carries the same suggestions");
  const u = meteredModelVerdict("openai/gpt-6-lnua");
  ok(u && u.suggestions[0] === "openai/gpt-6-luna" && u.suggestions.every((x) => x.startsWith("openai/")), `an unrelated typo gets same-vendor suggestions, closest first (${JSON.stringify(u?.suggestions)})`);
  _setModelCatalogForTest(null);
  ok(canonicalModel("deepseek/deepseek-v4-1-flash-1017") === "deepseek/deepseek-v4-1-flash-1017", "with no fresh list nothing is mapped");
  ok(maxInputCharsFor("v1-chat-metered", DOTTED) === TIERS["v1-chat-metered"].maxInputChars, "with no fresh list every model keeps the floor cap");
  _setModelCatalogForTest([...LISTED, DOTTED], Date.now(), CTX);
  const floor = TIERS["v1-chat-metered"].maxInputChars;
  ok(maxInputCharsFor("v1-chat-metered", DOTTED) === METERED_MAX_INPUT_CHARS_CEILING && maxInputCharsFor("v1-chat-metered", "openai/gpt-6-luna") === 384_000 && maxInputCharsFor("v1-chat-metered", "qwen/unknown") === floor,
    "a larger window raises the model's cap (3 chars per token, to the 1 MB body bound); an unknown window keeps the floor");
  ok(maxInputCharsFor("v1-chat", DOTTED) === TIERS["v1-chat"].maxInputChars, "a flat tier's cap does not move");
  const body = (model, n) => ({ model, messages: [{ role: "user", content: "x".repeat(n) }], max_tokens: 5 });
  ok(meteredInputSizeRefusal(body(DOTTED, 350_000)) === null, "a 350k-char input to a 1M-token model is accepted");
  e = null; try { validateRequest(body(DOTTED, 350_000), "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(!e || !/too large/i.test(e.message), `the handler accepts it too (${e?.message || "ok"})`);
  const big = meteredInputSizeRefusal(body("openai/gpt-6-luna", 400_000));
  ok(big && big.maxInputChars === 384_000 && big.inputChars === 400_000 && big.hint === "trim-input" && /Trim older turns/.test(big.message) && /Nothing was charged/.test(big.message),
    `an input over the model's cap names the cap, the size read and a hint (${big?.message})`);
  ok(big?.suggestions?.length >= 1 && big.suggestions.every((x) => (contextTokensOf(x) || 0) * 3 >= 400_000), `its suggestions are models whose window takes the input (${JSON.stringify(big?.suggestions)})`);
  e = null; try { validateRequest(body("openai/gpt-6-luna", 400_000), "v1-chat-metered", { clamp: false }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && e?.maxInputChars === 384_000 && e?.inputChars === 400_000, "the handler's own size refusal carries the same fields");
  ok(meteredInputSizeRefusal(body("openai/gpt-6-luna", 300_000)) === null, "under the model's own cap is accepted");
  const huge = meteredInputSizeRefusal(body(DOTTED, METERED_MAX_INPUT_CHARS_CEILING + 1));
  ok(huge && !huge.suggestions && huge.maxInputChars === METERED_MAX_INPUT_CHARS_CEILING, "past the ceiling no model is suggested");
  ok(isListedModel(DOTTED) && !isListedModel(BAD), "isListedModel reads the fresh list");
  // The recorder: one log line, one tool_calls row, one PostHog call, all marked pre-payment.
  const calls = { log: [], row: [], ph: [] };
  const rec = createPrePaymentRefusalRecorder({
    logToolError: (...a) => calls.log.push(a), recordToolCall: async (r) => { calls.row.push(r); }, captureToolCall: (r) => calls.ph.push(r),
    isSynthetic: () => false, requestShape: () => ["b:model", "b:messages"], refusalReason: () => "unknown_model",
  });
  rec({}, "v1-chat-metered", 400, "Model x refused");
  ok(calls.log.length === 1 && calls.log[0][6]?.prePayment === true && calls.log[0][0] === "v1-chat-metered" && calls.log[0][1] === 400, "the recorder writes the [tool-error] line marked pre-payment");
  ok(calls.row.length === 1 && calls.row[0].prePayment === true && calls.row[0].errored === true && calls.row[0].status === 400, "the recorder writes the tool_calls row marked pre-payment");
  ok(calls.ph.length === 1 && calls.ph[0].prePayment === true && calls.ph[0].refusalReason === "unknown_model", "the recorder sends the PostHog tool_call marked pre-payment with its class");
  // Past the caller's write budget: the log line (sampled) still runs, the row and both events do not.
  {
    const c = { log: [], row: [], ph: [] };
    let left = 2;
    const r2 = createPrePaymentRefusalRecorder({
      logToolError: (...a) => c.log.push(a), recordToolCall: async (r) => { c.row.push(r); }, captureToolCall: (r) => c.ph.push(r),
      isSynthetic: (req) => !!req.synthetic, requestShape: () => [], allowWrites: () => left-- > 0,
    });
    for (let i = 0; i < 5; i++) r2({}, "v1-chat-metered", 400, "m");
    r2({ synthetic: true }, "v1-chat-metered", 400, "m");
    ok(c.log.length === 6 && c.row.length === 3 && c.ph.length === 3, `past the write budget only the log line runs; synthetic traffic is never budgeted (log ${c.log.length}, row ${c.row.length}, ph ${c.ph.length})`);
    ok(c.log.filter((a) => a[6]?.capture === false).length === 3, "the log call is told to leave out its PostHog event past the budget");
  }
  const boom = createPrePaymentRefusalRecorder({ logToolError: () => { throw new Error("x"); }, recordToolCall: async () => {}, captureToolCall: () => {}, isSynthetic: () => false, requestShape: () => [] });
  let threw = false; try { boom({}, "s", 400, "m"); } catch { threw = true; }
  ok(!threw, "a failing log never breaks the response");

  // Log lines: control characters in caller-chosen text become spaces.
  ok(stripControlChars("a\nb\rc\u0000d\u0085e\u2028f\u2029g\u007f") === "a b c d e f g ", "stripControlChars replaces C0, C1, DEL and the line and paragraph separators");
  const nlModel = "openai/gpt-4o-mni\n[tool-error] 5xx slug=forged";
  const nv = meteredModelVerdict(nlModel);
  ok(nv && !/[\r\n\u2028\u2029]/.test(nv.message) && nv.message.includes("gpt-4o-mni [tool-error]"), `the unknown-model message echoes an id with a newline on one line (${JSON.stringify(nv?.message?.slice(0, 80))})`);
  const tl = k.inputTooLargeError("v1-chat-metered", "openai/gpt-6-luna\r\nx", 999_999);
  ok(!/[\r\n]/.test(tl.message), "the input-too-large message echoes the model id on one line");
  // Pre-payment log lines are sampled per minute with one summary line.
  {
    let t = 10 * 60_000;
    const lines = [];
    const s = createPrePaymentLogSampler({ perMinute: 3, now: () => t, log: (l) => lines.push(l) });
    const allowed = Array.from({ length: 10 }, (_, i) => s.allow(i < 8 ? "v1-chat-metered" : "x\nforged")).filter(Boolean).length;
    ok(allowed === 3 && lines.length === 0, `the first perMinute refusals print, the rest are counted (${allowed})`);
    s.tick();
    ok(lines.length === 0, "no summary inside the minute");
    t += 60_000;
    s.tick();
    ok(lines.length === 1 && /prepay=true summary suppressed=7 slugs=\[v1-chat-metered=5,x forged=2\]/.test(lines[0]), `a finished minute prints one summary line (${lines[0]})`);
    ok(s.allow("v1-chat-metered") === true, "the next minute prints again");
  }
  // Coverage refusals (an error with coverRefusal): per wallet, the first in a
  // minute prints and the rest are one summary line, the wallet shortened.
  {
    let t = 10 * 60_000;
    const lines = [];
    const A = "0x" + "a1".repeat(20), B = "0x" + "B2".repeat(20), C = "0x" + "c3".repeat(20);
    const s = createCoverRefusalLogSampler({ perMinute: 2, maxWallets: 3, now: () => t, log: (l) => lines.push(l) });
    const printedA = Array.from({ length: 300 }, (_, i) => s.allow(A, i < 290 ? "short" : "settling")).filter(Boolean).length;
    ok(printedA === 1 && lines.length === 0, `one wallet's burst prints its first refusal only (${printedA})`);
    ok(s.allow(B, "unread") === true && s.allow(B, "x\nforged") === false, "a second wallet's first refusal prints too");
    ok(s.allow(C, "kept") === false, "past perMinute lines a new wallet's first refusal is counted, not printed");
    ok(s.allow("", "short") === false && s.allow("D".repeat(44), "short") === false && s.allow("E".repeat(44), "beside") === false, "a wallet past maxWallets is counted with the rest");
    s.tick();
    ok(lines.length === 0, "no summary inside the minute");
    t += 60_000;
    s.tick();
    ok(lines.length === 4, `a finished minute prints one summary line per wallet, and one for the rest (${lines.length})`);
    ok(lines[0] === `[tool-error] 4xx cover=true summary wallet=${A.slice(0, 6)} refused=300 classes=[short=290,settling=10]`, `the summary names the count and the classes (${lines[0]})`);
    ok(/wallet=0xB2B2 refused=2 classes=\[other=1,unread=1\]/.test(lines[1]) && !/forged/.test(lines.join("")), `a class outside the fixed words reads other (${lines[1]})`);
    ok(/wallet=0xc3c3 refused=1 classes=\[kept=1\]/.test(lines[2]), `a refusal whose own line was left out is in a summary (${lines[2]})`);
    ok(lines[3] === "[tool-error] 4xx cover=true summary wallet=others refused=3 classes=[short=2,beside=1]", `the wallets past the bound, and a call with no wallet read, share one line (${lines[3]})`);
    ok(!lines.some((l) => l.includes(A) || l.includes(B) || l.includes(C)), "no line carries a whole address");
    ok(s.allow(A, "short") === true, "the next minute prints again");
    s.flush();
    ok(lines.length === 4, "a wallet whose one refusal printed in full gets no summary line");
  }
  // The sampler's wiring in server.js: both mounts of a paid handler (the kit
  // dispatcher, and withToolCallLog for the page-content and memory routes)
  // log a coverage refusal through logToolError with the sampler's answer, the
  // console line obeys it, and the "[paid-timing]" line follows the same answer.
  {
    const server = serverSource();
    const fnBody = (name) => { const i = server.indexOf(`\nfunction ${name}(`); return i < 0 ? "" : server.slice(i, server.indexOf("\n}\n", i)); };
    const note = fnBody("noteCoverRefusalLog");
    ok(/print = coverRefusalLogSampler\.allow\(paidCallPayer\(req\) \|\| "", err\?\.coverRefusal\) === true;/.test(note) && /markCoverRefusalLine\(req, print\)/.test(note) && /return print;/.test(note), "noteCoverRefusalLog asks the per-wallet sampler, marks the timing line with its answer and returns it");
    ok(/setInterval\(contained\("cover-refusal-log-sampler", \(\) => coverRefusalLogSampler\.tick\(\)\), 15_000\)\.unref\(\);/.test(server), "the sampler's summary lines are printed on a timer");
    const QUIET = '{ quiet: !noteCoverRefusalLog(req, err) }';
    const kit = server.split("\n").filter((l) => l.includes("logToolError(tool.slug, status, errorMessage, shape, synthetic, probe"));
    ok(kit.length === 1 && kit[0].includes(`err?.coverRefusal && status === 429 ? ${QUIET} : undefined);`), `the kit dispatcher's error line is quiet past a wallet's first coverage refusal in the minute (${kit.length})`);
    const mount = fnBody("withToolCallLog");
    ok(mount.includes(`if (err?.coverRefusal && status === 429) logToolError(def?.slug || "unknown", status, redactSecrets(err?.message), undefined, isSyntheticRequest(req), false, ${QUIET});`), "the page-content and memory routes log a coverage refusal the same way: the first per wallet per minute prints");
    ok(server.split("noteCoverRefusalLog(req, err)").length - 1 === 3, "each mount counts a refusal once (the definition and two calls)");
    const log = fnBody("logToolError");
    ok(/\{ prePayment = false, capture = true, quiet = false \} = \{\}/.test(log) && /const skipConsole = quiet \|\| /.test(log) && /if \(!skipConsole\) console\.error\(`\[tool-error\] /.test(log), "logToolError prints no console line for a quiet call");
  }
  // A Tempo push credential's refusal names its exception to "Nothing was charged.".
  ok(withPushExceptionText("Too big. Nothing was charged.", true) === `Too big. Nothing was charged${PUSH_EXCEPTION}.` && withPushExceptionText("Too big. Nothing was charged.", false) === "Too big. Nothing was charged.",
    "a push credential's refusal carries the push exception; any other keeps the sentence");
  ok(withPushExceptionText(tl.message, true).endsWith(`Nothing was charged${PUSH_EXCEPTION}.`), "the input-too-large refusal to a push credential carries the push exception");
  // /v1/models publishes each model's own metered cap.
  {
    const list = k.modelsList().data;
    // gpt-6.1-terra: an id a tier lists, given a 128k window by the stub.
    const mini = list.find((m) => m.id === "openai/gpt-6.1-terra" && m.x402?.meteredMaxInputChars !== undefined);
    const wild = list.find((m) => m.id.endsWith("/*") && m.x402?.meteredMaxInputChars !== undefined);
    ok(mini?.x402.meteredMaxInputChars === maxInputCharsFor("v1-chat-metered", "openai/gpt-6.1-terra") && mini.x402.meteredMaxInputChars === 384_000, `a model with a larger window publishes its own cap (${mini?.x402?.meteredMaxInputChars})`);
    ok(!wild || wild.x402.meteredMaxInputChars === floor, "a vendor wildcard publishes the floor");
  }
  // A large quote is counted in pieces that yield the loop, and the quote reads the kept count.
  if (upstreamCostsLoaded()) {
    let seed = 11; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    let text = ""; for (let i = 0; i < 120_000; i++) text += String.fromCharCode(0x4e00 + Math.floor(rnd() * 0x5000));
    const qbody = { model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: text }], max_tokens: 64 };
    k._clearQuoteWarm();
    const cold = k.meteredQuoteUsd(qbody);
    ok(!cold.invalid && cold.usd > 0, `the large body quotes (${cold.invalid ? cold.reason : "ok"})`);
    k._clearQuoteWarm();
    let ticks = 0, spinning = true;
    const spin = () => { if (spinning) { ticks++; setImmediate(spin); } };
    setImmediate(spin);
    const counted = await k.warmQuoteTokenCounts(() => k.meteredQuoteUsd(qbody));
    spinning = false;
    ok(counted >= 1 && k._quoteWarmStats().entries >= 1, `the warm run counted the body's text (${counted})`);
    ok(ticks >= 3, `the count yielded the loop between pieces (${ticks} turns ran during it)`);
    const before = k._quoteWarmStats().hits;
    const warm = k.meteredQuoteUsd(qbody);
    ok(k._quoteWarmStats().hits > before, "the quote read the kept count");
    ok(warm.usd === cold.usd, `the warmed quote equals the cold quote (${warm.usd} vs ${cold.usd})`);
    k._clearQuoteWarm();
  } else if (process.env.CI && process.env.UPSTREAM_COSTS_OPTIONAL !== "1") {
    ok(false, "the warm-quote checks need the upstream-cost table under CI");
  } else console.log("SKIP - warm-quote checks: the upstream-cost table is not loaded");
  _setModelCatalogForTest(LISTED);
}

delete process.env.MODEL_CATALOG_URL;
// --- the route: refused before the payment gate -----------------------------
const fac = createServer((req, res) => {
  req.resume();
  // /verify refuses every payment (the limiter group sends ones that only decode).
  const body = req.url === "/supported" ? { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} }
    : req.url === "/verify" ? { isValid: false, invalidReason: "invalid_exact_evm_payload_signature" } : {};
  res.writeHead(req.url === "/supported" || req.url === "/verify" ? 200 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
});
// A Tempo relay that confirms nothing: the gate is mounted, and a credential
// with a forged challenge is refused before it is ever called.
const relay = createServer((req, res) => { req.resume(); req.on("end", () => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ success: false, error: { code: "invalid_payment", message: "stub" } })); }); });
await new Promise((r) => relay.listen(0, "127.0.0.1", r));
let catalogReads = 0;
const cat = createServer((req, res) => { catalogReads++; res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ data: [...LISTED, DOTTED].map((id) => ({ id, ...(CTX[id] ? { context_length: CTX[id] } : {}) })) })); });
await new Promise((r) => fac.listen(0, "127.0.0.1", r));
await new Promise((r) => cat.listen(0, "127.0.0.1", r));
const FAC_PORT = fac.address().port, CAT_PORT = cat.address().port;
const TMP = mkdtempSync(join(tmpdir(), "model-catalog-"));
// Booted (port 0, read back) at the top of the try below; stores: false keeps
// the caller's stores beside the paths set here, as before.
const bootOptions = {
  stores: false,
  env: {
    FREE_MODE: "", TARGET_URL: "", BASE_URL: "http://agent402.test",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "model-catalog-test-secret",
    TEMPO_API_KEY: "test-tempo-key", TEMPO_RECIPIENT_ADDRESS: "0x000000000000000000000000000000000000dEaD", TEMPO_CURRENCY: "0x2000000000000000000000000000000000000000", TEMPO_API_BASE_URL: `http://127.0.0.1:${relay.address().port}`,
    TRUST_PROXY_HOPS: "1", SLOW_SYNC_WINDOW_SECONDS: "off",
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY || "test-key-never-used",
    MODEL_CATALOG_URL: `http://127.0.0.1:${CAT_PORT}/api/v1/models`,
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    STATS_ALLOW_EPHEMERAL: "true", DECIDE_LEDGER_DB: join(TMP, "decide.db"),
    AGENT402_TASK_DATA_DIR: join(TMP, "tasks"), REFUND_DB_DIR: TMP, SALES_LEDGER_DB: join(TMP, "sales.db"), HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    POSTHOG_TEST_CAPTURE: "1",
  },
};
let srv = null;
const logAll = () => (srv ? srv.log() : "");
const PROMPT_MARK = "PROMPT-TEXT-MUST-NOT-BE-LOGGED";
let B = "";
try {
  srv = await bootServer(bootOptions).catch((e) => { throw new Error(`server did not boot: ${String(e.message).slice(-800)}`); });
  B = srv.url;
  // The x402 gate answers 402s once it has read the facilitator's /supported.
  let ready = false;
  ready = await waitUntil(async () => (await fetch(`${B}/api/search?q=x`)).status === 402, { stepMs: 250 });
  if (!ready) throw new Error("the x402 gate did not answer a 402 inside the 60 s deadline");
  await waitUntil(() => catalogReads > 0, { stepMs: 100 });
  await sleep(200);
  ok(catalogReads >= 1, "the server read the live list at boot, inside the 60 s deadline");
  const post = (model, content = `hi ${PROMPT_MARK}`) => fetch(`${B}/v1/metered/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content }], max_tokens: 5 }) });
  const logBefore = logAll().length;
  const r1 = await post(BAD);
  const j1 = await r1.json().catch(() => ({}));
  ok(r1.status === 400 && !r1.headers.get("payment-required") && j1?.error?.code === "unknown_model" && /deepseek-v4-flash/.test(j1?.error?.message || ""),
    `an unlisted id is a 400 before the gate: no PAYMENT-REQUIRED offer, the error names listed ids (${r1.status} ${JSON.stringify(j1).slice(0, 200)})`);
  ok(j1?.suggestions?.[0] === DOTTED && j1?.error?.suggestions?.[0] === DOTTED && j1.suggestions.length <= 3, `the refusal carries machine-readable suggestions, closest first (${JSON.stringify(j1?.suggestions)})`);
  ok(j1?.howToCall?.method === "POST" && /\/v1\/metered\/chat\/completions$/.test(j1?.howToCall?.url || "") && j1?.howToCall?.body?.model === DOTTED, `its howToCall retries with the first suggestion (${JSON.stringify(j1?.howToCall)})`);
  await sleep(150);
  const seen1 = logAll().slice(logBefore);
  ok(/\[tool-error\] 4xx slug=v1-chat-metered status=400 shape=\[b:model,b:messages,b:max_tokens\] prepay=true msg=Model "deepseek\/deepseek-v4-1-flash-1017-uncensored" is not a chat model id/.test(seen1), "the pre-payment refusal writes the [tool-error] line marked prepay=true");
  ok(/\[posthog-test\] .*"event":"tool_error".*"slug":"v1-chat-metered".*"prePayment":true/.test(seen1) && /\[posthog-test\] .*"event":"tool_call".*"status":400.*"refusalReason":"unknown_model".*"prePayment":true/.test(seen1),
    "the pre-payment refusal sends the PostHog tool_error and tool_call events marked pre-payment");
  ok(!seen1.includes(PROMPT_MARK), "no prompt text reaches the log or the events");
  const r5 = await post("deepseek/deepseek-v4-1-flash-1017");
  ok(r5.status === 402 && !!r5.headers.get("payment-required"), `the hyphenated version gets its 402 offer for the dotted id (${r5.status})`);
  const logBefore2 = logAll().length;
  const r6 = await post("openai/gpt-6-luna", `${PROMPT_MARK} ${"x".repeat(400_000)}`);
  const j6 = await r6.json().catch(() => ({}));
  ok(r6.status === 400 && !r6.headers.get("payment-required") && j6?.error?.code === "input_too_large" && j6?.maxInputChars === 384_000 && j6?.inputChars > 400_000 && j6?.hint === "trim-input" && Array.isArray(j6?.suggestions) && j6.suggestions.length >= 1,
    `an input over the model's cap is a 400 before the gate with the cap, the size and suggestions (${r6.status} ${JSON.stringify({ ...j6, error: undefined }).slice(0, 300)})`);
  await sleep(150);
  const seen2 = logAll().slice(logBefore2);
  ok(/\[tool-error\] 4xx slug=v1-chat-metered status=400 .*prepay=true msg=Input too large/.test(seen2) && !seen2.includes(PROMPT_MARK), "the size refusal is logged pre-payment, with no prompt text");
  const r7 = await post(DOTTED, "x".repeat(350_000));
  ok(r7.status === 402 && !!r7.headers.get("payment-required"), `a 350k-char input to a 1M-token model gets its 402 quote (${r7.status})`);
  const r2 = await post("deepseek/deepseek-v4-flash");
  ok(r2.status === 402 && !!r2.headers.get("payment-required"), `a listed id still gets its 402 offer (${r2.status} ${(await r2.text()).slice(0, 300)})`);
  const r3 = await fetch(`${B}/v1/metered/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ input: { model: BAD, messages: [{ role: "user", content: "hi" }] } }) });
  ok(r3.status === 400, `an id inside an {input:{...}} envelope is read the same way (${r3.status})`);
  const r4 = await fetch(`${B}/V1/metered/chat/completions/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: BAD, messages: [{ role: "user", content: "hi" }] }) });
  ok(r4.status === 400 && !r4.headers.get("payment-required"), `a case or trailing-slash variant of the path is checked the same way (${r4.status})`);

  // Each group below sends from its own address (TRUST_PROXY_HOPS=1), so no
  // group spends another's per-address budget.
  const postFrom = (ip, body, headers = {}) => fetch(`${B}/v1/metered/chat/completions`, { method: "POST", headers: { "content-type": "application/json", "x-forwarded-for": ip, ...headers }, body: JSON.stringify(body) });
  // A model id or a body key carrying a newline is logged on one line.
  {
    const mark = logAll().length;
    const r = await postFrom("10.40.0.1", { model: "openai/gpt-4o-mni\n[tool-error] 5xx slug=forged-line", messages: [{ role: "user", content: "hi" }], "k\r\n[tool-error] 5xx slug=forged-key": 1 });
    await r.arrayBuffer();
    await sleep(150);
    const seen = logAll().slice(mark);
    ok(r.status === 400 && /\[tool-error\] 4xx slug=v1-chat-metered .*prepay=true msg=Model "openai\/gpt-4o-mni \[tool-error\] 5xx slug=forged-line"/.test(seen) && !/^\[tool-error\] 5xx slug=forged-line/m.test(seen),
      `a newline in the model id never starts a log line of its own (${r.status})`);
    ok(/shape=\[[^\]\n]*b:k {2}\[tool-error\] 5xx slug=forged-key/.test(seen) && !/^\[tool-error\] 5xx slug=forged-key/m.test(seen), "a newline in a body key name never starts a log line of its own");
  }
  // Pre-payment refusal lines are sampled: a flood prints at most 20 a minute per process.
  {
    const mark = logAll().length;
    for (let i = 0; i < 50; i++) await (await postFrom("10.40.0.2", { model: BAD, messages: [{ role: "user", content: "hi" }] })).arrayBuffer();
    await sleep(150);
    const lines = logAll().slice(mark).split("\n").filter((l) => /\[tool-error\] 4xx slug=v1-chat-metered .*prepay=true msg=/.test(l)).length;
    ok(lines <= 40 && lines < 50, `50 pre-payment refusals print at most 20 lines a minute (${lines} printed)`);
  }
  // A Tempo push credential is never answered by the pre-payment check: its
  // transfer is final before the call, so the Tempo gate answers it (and books
  // what it holds as owed). The forged challenge here is refused by that gate.
  {
    const push = Credential.serialize({
      challenge: Challenge.from({ realm: "forged.test", method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000), request: { amount: "50000", currency: "0x2000000000000000000000000000000000000000", decimals: 6, recipient: "0x000000000000000000000000000000000000dEaD", methodDetails: { chainId: 4217 } }, secretKey: "not-the-server-secret" }),
      payload: { hash: `0x${"ab".repeat(32)}`, type: "hash" }, source: "did:pkh:eip155:4217:0x1111111111111111111111111111111111111111",
    });
    const rBad = await postFrom("10.40.0.3", { model: BAD, messages: [{ role: "user", content: "hi" }] }, { authorization: push });
    const jBad = await rBad.json().catch(() => ({}));
    ok(rBad.status === 402 && jBad?.error?.code !== "unknown_model", `a push credential with an unlisted model reaches the Tempo gate, not the pre-payment 400 (${rBad.status})`);
    const rBig = await postFrom("10.40.0.3", { model: "openai/gpt-6-luna", messages: [{ role: "user", content: "x".repeat(400_000) }] }, { authorization: push });
    const jBig = await rBig.json().catch(() => ({}));
    ok(rBig.status === 402 && jBig?.error?.code !== "input_too_large", `a push credential with an input over the cap reaches the Tempo gate too (${rBig.status})`);
  }
  // A payment header that only decodes is counted once its credential is refused.
  {
    const xpay = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: {} })).toString("base64");
    const statuses = [];
    let limited = null;
    for (let i = 0; i < 200 && !limited; i++) {
      const r = await postFrom("10.40.0.4", { model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, { "x-payment": xpay });
      await r.arrayBuffer();
      statuses.push(r.status);
      if (r.status === 429) limited = r;
    }
    const before = statuses.slice(0, -1);
    ok(!!limited && before.length >= 1 && before.every((s) => s === 402) && limited.headers.get("retry-after") === "60",
      `refused payment headers are limited per address after ${before.length} refusals, with Retry-After (${JSON.stringify([...new Set(statuses)])})`);
    const unpaid = await postFrom("10.40.0.4", { model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
    ok(unpaid.status === 402, `the unpaid quote budget is separate: an unpaid quote from the same address still gets its 402 (${unpaid.status})`);
    const other = await postFrom("10.40.0.5", { model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 5 }, { "x-payment": xpay });
    ok(other.status === 402, `another address is not limited (${other.status})`);
  }
  // Unpaid quotes past the per-address limit: a 429 that names its wait and
  // links the buying-at-volume guide.
  {
    let limited = null, sent = 0;
    for (let i = 0; i < 200 && !limited; i++) {
      const r = await postFrom("10.40.0.6", { model: "deepseek/deepseek-v4-flash", messages: [{ role: "user", content: "hi" }], max_tokens: 5 });
      sent++;
      if (r.status === 429) limited = { r, j: await r.json().catch(() => ({})) };
      else await r.arrayBuffer();
    }
    ok(!!limited && sent === METERED_UNPAID_QUOTES_PER_MIN + 1, `unpaid quotes are limited after ${METERED_UNPAID_QUOTES_PER_MIN} a minute per address (429 on request ${sent})`);
    ok(limited?.r.headers.get("retry-after") === "60" && limited?.j.retryAfterSeconds === 60, "the unpaid-quote 429 carries Retry-After: 60 and retryAfterSeconds");
    ok(limited?.j.guide === "http://agent402.test/guides/buying-at-volume", `the unpaid-quote 429 links the buying-at-volume guide (${limited?.j.guide})`);
  }
} catch (e) {
  fail++; console.log(`FAIL - ${e.message}`);
} finally {
  if (fail) console.log(logAll().slice(-3000));
  srv?.child.kill("SIGKILL"); fac.close(); cat.close(); relay.close();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
