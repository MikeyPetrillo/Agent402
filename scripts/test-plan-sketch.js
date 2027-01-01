// Free multi-step plan sketch (src/plan-sketch.js). Offline.
//
// What is pinned:
//  - only explicit sequence words split a task, and an "and" only between two
//    verb-led steps that each carry an object, so a single-tool query never
//    turns into a plan;
//  - each step is ranked by the ranker handed in, with a strong/weak verdict,
//    fallbacks and a price total that counts free steps as zero;
//  - the sketch never reaches the network: the module imports nothing, and a
//    build with fetch and http patched to throw completes without touching them;
//  - find, route and the connector all attach it, and the /api/find miss path
//    reads the caller IP it is handed (it used to reference an out-of-scope
//    `req`, which threw and was swallowed, so no HTTP miss was ever recorded).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { splitSteps, buildPlanSketch, PLAN_MAX_STEPS } from "../src/plan-sketch.js";
import { findTools } from "../src/find.js";
import { KIT } from "../src/tools/kit.js";
import { KIT2 } from "../src/tools/kit2.js";
import { STATS_TOOLS } from "../src/tools/stats-kit.js";
import { serverSource } from "./lib/server-source.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- splitting
const split = [
  ["get the bitcoin price then compute rsi", 2],
  ["geocode paris and then get the weather forecast", 2],
  ["extract the article; summarize it; translate to spanish", 3],
  ["1. hash the text 2. base64 encode it 3. make a qr code", 3],
  ["step 1: get stock quote step 2: compute moving average", 2],
  ["convert 5 miles to km, then format as json, finally hash it", 3],
];
for (const [q, n] of split) ok(splitSteps(q).length === n, `"${q}" splits into ${n} steps (got ${JSON.stringify(splitSteps(q))})`);
// Two task verbs, each with its object, joined by "and" are two steps
// (2026-11-22, demand board shape); any other "and" is one step.
for (const [q, n] of [["validate the json and generate an md5 hash", 2], ["parse the csv, and count the rows", 2], ["decode the token and verify the signature and compare the claims", 3]]) ok(splitSteps(q).length === n, `"${q}" splits into ${n} steps (got ${JSON.stringify(splitSteps(q))})`);
for (const q of ["search the web for x402 adoption", "bitcoin and ethereum price", "what happened then", "a then b", "", "hash and encode", "count rows and columns", "hash and encode the text", "the price of gold and silver"]) {
  ok(splitSteps(q).length === 0, `"${q}" stays a single step`);
}
// Each side of an "and" is a task phrase: a task verb, an object, and no
// sequence word or "step 1:" label inside it, so marker fragments a split on
// the markers left behind never pair up into steps.
// An "and" inside a side is part of it, a sequence word only opens one, and
// a closing "please" is not part of the step.
for (const [q, want] of [
  ["count its rows and columns and sort them", ["count its rows and columns", "sort them"]],
  ["parse the csv and count rows and columns", ["parse the csv", "count rows and columns"]],
  ["get the first page and summarize it", ["get the first page", "summarize it"]],
  ["translate the text and summarize it please", ["translate the text", "summarize it"]],
  ["get price step 1: and   first and get price authen", []],
]) ok(JSON.stringify(splitSteps(q)) === JSON.stringify(want), `"${q}" splits into ${JSON.stringify(want)} (got ${JSON.stringify(splitSteps(q))})`);
for (const q of ["get price step 1: and   first and get price authen", "get price and get price   get price also    get price get price next, \n 1.", "get the price and first", "get price: and get price", "get first and get price"]) {
  ok(splitSteps(q).length === 0, `"${q.replace(/\n/g, "\\n")}" stays a single step (got ${JSON.stringify(splitSteps(q))})`);
}
// The "and" split reads each character a bounded number of times: a run of
// whitespace (the pattern it replaced backtracked on one, 20 ms and more per
// task on every uncached find) splits in well under a millisecond.
{
  const slow = [];
  for (const [name, q] of [["spaces", "a" + " ".repeat(498) + "b"], ["tabs", "a" + "\t".repeat(498) + "b"], ["spaces before and", "get x" + " ".repeat(480) + " and"], ["comma runs", "get x" + " ,".repeat(240) + " and get y"], ["ands", "get x" + " and ".repeat(98)]]) {
    let best = Infinity;
    for (let i = 0; i < 5; i++) { const t = oursMs(); splitSteps(q); best = Math.min(best, oursMs() - t); }
    if (best > 3) slow.push(`${name}: ${best.toFixed(1)}ms`);
  }
  ok(slow.length === 0, `a 500-character whitespace run splits inside 3ms (${slow.join(", ") || "all"})`);
}

// ---- building against the real catalog kits
const C = Object.fromEntries([...KIT, ...KIT2, ...STATS_TOOLS].map((t) => [t.route, t]));
const free = new Set(["hash", "base64", "qr", "rsi", "moving-average", "json-format", "unit-convert"]);
const rank = (task) => findTools(C, task, { k: 3, baseUrl: "https://agent402.tools", powSlugs: free });
const upgrade = { tool: "decide", route: "POST /api/decide", price: "$0.005" };

ok(buildPlanSketch("hash a string with sha256", { rank, upgrade }) === null, "a single-step task gets no sketch");
const p = buildPlanSketch("hash the text with sha256, then base64 encode it, then make a qr code", { rank, upgrade });
ok(p && p.kind === "sketch" && p.stepCount === 3, "a three-step task gets a three-step sketch");
ok(p.steps.map((s) => s.tool?.slug).join(",") === "hash,base64,qr", `each step ranks its own tool (${p.steps.map((s) => s.tool?.slug)})`);
ok(p.steps.every((s) => s.match === "strong"), "clear steps match strongly");
ok(JSON.stringify(p.steps.map((s) => s.dependsOn)) === "[[],[1],[2]]", `a later single-input step depends on the step before, the one execute feeds it from (${JSON.stringify(p.steps.map((s) => s.dependsOn))})`);
const indep = buildPlanSketch("compute rsi; then compute a moving average; then compute the correlation of two series", { rank });
ok(indep.steps.map((s) => s.tool?.slug).join(",") === "rsi,moving-average,correlation" && indep.steps.every((s) => Array.isArray(s.dependsOn) && s.dependsOn.length === 0), `steps that take no single input from the step before depend on nothing (${JSON.stringify(indep.steps.map((s) => [s.tool?.slug, s.dependsOn]))})`);
const mid = buildPlanSketch("convert 5 miles to km, then format as json, finally hash it", { rank });
ok(JSON.stringify(mid.steps.map((s) => s.dependsOn)) === "[[],[1],[2]]" && mid.steps[0].tool.required.length > 1, "a multi-input first step still feeds a single-input second step");
const gap = buildPlanSketch("hash the text then order me a pizza", { rank });
ok(!gap.steps[1].tool && gap.steps[1].match !== "strong" && gap.steps[1].dependsOn.length === 0, `a step no tool does names none and carries no edge (${JSON.stringify(gap.steps[1]).slice(0, 160)})`);
ok(p.estimatedCostUsd === 0 && p.estimatedCostIsFloor === false, "free (proof-of-work) steps add nothing to the total");
ok(p.upgrade === upgrade, "the paid decide upgrade is passed through unchanged");
ok(/no model/.test(p.builtBy), "the sketch says how it was built");
ok(p.steps.every((s) => Array.isArray(s.fallbacks) && s.fallbacks.length <= 2), "at most two fallbacks per step");
ok(p.execute === undefined && !/execute/.test(p.howToRun), "without execute on this host the sketch carries no execute body");

// ---- the execute body, when POST /api/decide/execute is served here
const px = buildPlanSketch("hash the text with sha256, then base64 encode it, then make a qr code", { rank, upgrade, executable: true });
ok(px.execute && px.execute.route === "POST /api/decide/execute" && px.execute.body.steps.join(",") === "hash,base64,qr", `a runnable sketch carries its slugs in order for execute (${JSON.stringify(px.execute?.body?.steps)})`);
ok(px.execute.body.params && typeof px.execute.body.params[1] === "object" && Object.values(px.execute.body.params[1]).every((v) => /^<.+>$/.test(v)), "step 1's required fields are named as placeholders to fill in");
ok(Number.isFinite(px.execute.priceUsd) && px.execute.priceUsd > 0 && /list price/.test(px.execute.note) && /execute\.body/.test(px.howToRun), "the execute price is the steps' list prices (free tier applies to direct calls only) and howToRun points at it");
const pw = buildPlanSketch("hash the text then order me a pizza", { rank, executable: true });
ok(pw.steps[1].match !== "strong" && pw.execute === undefined, "a sketch with a step no tool does carries no execute body");

const paidRank = (task) => { const r = rank(task); r.results = r.results.map((t) => ({ ...t, computePayable: false, priceUsd: 0.002 })); return r; };
const priced = buildPlanSketch("hash the text, then base64 encode it", { rank: paidRank });
ok(priced.estimatedCostUsd === 0.004, `paid steps sum their list prices (${priced.estimatedCostUsd})`);
ok(priced.upgrade === undefined, "no upgrade is named when decide is not served");

const weak = buildPlanSketch("hash the text then order me a pizza", { rank });
ok(weak.steps[1].match !== "strong" && weak.weakSteps?.includes(2) && weak.estimatedCostIsFloor === true, "a step nothing serves is flagged and the total becomes a floor");

const long = buildPlanSketch(Array.from({ length: 8 }, (_, i) => `hash text number ${i}`).join(" then "), { rank });
ok(long.stepCount === PLAN_MAX_STEPS && long.truncated === true && long.maxSteps === PLAN_MAX_STEPS, `steps are capped at ${PLAN_MAX_STEPS}`);

// ---- no network, ever
const src = readFileSync(new URL("../src/plan-sketch.js", import.meta.url), "utf8");
ok(!/^\s*import\s/m.test(src) && !/\brequire\(/.test(src), "plan-sketch.js imports nothing (the ranker is handed in)");
ok(!/\bfetch\(|https?:\/\//.test(src.replace(/\/\/.*$/gm, "")), "plan-sketch.js names no fetch and no URL outside comments");
{
  let touched = 0;
  const realFetch = globalThis.fetch, realReq = http.request, realsReq = https.request;
  globalThis.fetch = () => { touched++; throw new Error("network"); };
  http.request = () => { touched++; throw new Error("network"); };
  https.request = () => { touched++; throw new Error("network"); };
  try { buildPlanSketch("get the stock price then compute a moving average then compute rsi", { rank, upgrade }); }
  finally { globalThis.fetch = realFetch; http.request = realReq; https.request = realsReq; }
  ok(touched === 0, "building a sketch made no network call");
}

// ---- wiring
const server = serverSource();
const mcp = readFileSync(new URL("../src/mcp-http.js", import.meta.url), "utf8");
const findFn = server.slice(server.indexOf("const computeFind = async"), server.indexOf("const findCachePath"));
ok(/const plan = planSketchFor\(q\);[\s\S]{0,80}result\.plan = plan/.test(findFn), "/api/find attaches the sketch");
ok(!/\breq\?\.ip\b/.test(findFn) && /computeFind = async \(q, k, meter = null, ip = null, \{ quiet = false, onRecorded = null \} = \{\}\)/.test(findFn), "the /api/find miss path reads the IP it is handed, not an out-of-scope req");
// One serving path now answers /api/find (either verb) and /.well-known/search:
// it hands computeFind the caller IP once, and every find route goes through it.
// scripts/test-well-known-search.js reads the same by behavior (a miss on each
// surface credits its caller on the demand board).
{
  const serve = server.slice(server.indexOf("const serveFindQuery ="), server.indexOf("app.get(\"/api/find\""));
  ok((server.match(/computeFind\(q, k, meter, req\.ip, \{ quiet, onRecorded: /g) || []).length === 1 && /computeFind\(q, k, meter, req\.ip, \{ quiet, onRecorded: /.test(serve), "the shared find serving path hands computeFind the caller IP");
  ok(/app\.get\("\/api\/find", \(req, res\) => \{[\s\S]{0,700}?return serveFindQuery\(req, res,/.test(server) && /app\.post\("\/api\/find", \(req, res\) => serveFindQuery\(req, res,/.test(server) && /wellKnownSearchHandler\(\{ serveFind: serveFindQuery,/.test(server) && (server.match(/\bcomputeFind\(/g) || []).length === 1, "both /api/find routes and /.well-known/search go through it, and nothing else calls computeFind");
}
ok(/const plan = q \? planSketchFor\(q\) : null;[\s\S]{0,900}?\n  const out = await computeRoute\([^\n]*\n  if \(plan\) out\.plan = plan;/.test(server), "/api/route attaches the sketch");
ok(/buildPlanSketch\(taskStr,/.test(mcp) && /\.\.\.\(plan \? \{ plan \} : \{\}\)/.test(mcp), "the connector's catalog.find attaches the sketch");
ok(!/multiStep/.test(server), "the fixed multiStep pointer is gone (decide is named inside a sketch instead)");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
