#!/usr/bin/env node
// The golden run of /api/decide (scripts/decide-golden-eval.mjs): its spending
// cap, its pass floor and its weekly schedule. Offline: the target and the
// decision service's cost meter are stubs on loopback, and nothing is spent.
//
//   - a decision counts at its metered cost only when every call in it is
//     accounted for, else at the ceiling, never at nothing;
//   - the run stops before a decision the cap could not hold, and then fails;
//   - a cap with no meter to read stops the run before the first call;
//   - spend.yml starts it on its schedule only while DECIDE_GOLDEN_WEEKLY is on.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { load } from "js-yaml";
import { countedCostUsd, DECISION_CEILING_USD as CEILING, fitsCap, goldenProblems, readGoldenCap, readPassFloor } from "./lib/decide-golden-cap.js";
import { GOLDEN } from "./decide-golden-eval.mjs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// --- the two settings
ok(readGoldenCap("") === null && readGoldenCap("3.00") === 3 && ["0", "-1", "11", "1e1", "$3", "x"].every((v) => readGoldenCap(v) instanceof Error), "the cap is a USD amount above 0 and at most 10, or none; anything else stops the run");
ok(readPassFloor("") === null && readPassFloor("85") === 85 && ["0", "101", "85%", "x"].every((v) => readPassFloor(v) instanceof Error), "the floor is 1 to 100 percent, or none; anything else stops the run");

// --- what a decision counts for
{
  const call = (outcome, costUsd) => ({ stage: "judge", outcome, costUsd });
  const cost = (modelUsd, calls, unknown = false) => ({ modelUsd, modelUsdUnknown: unknown, calls });
  ok(countedCostUsd(cost(0.004, [call("ok", 0.004), { stage: "embed_query", tokens: 9 }, call("http_429", null), call("skipped_no_budget")])) === 0.004, "every call accounted for: the metered cost");
  ok(countedCostUsd(cost(0.004, [call("ok", 0.004), call("timeout", 0)])) === CEILING && countedCostUsd(cost(0.004, [call("network", null)])) === CEILING, "a call that timed out or dropped may have been billed: the ceiling");
  ok(countedCostUsd(cost(0.004, [call("ok", null)], true)) === CEILING && countedCostUsd(cost(0, [call("unparseable", 0)])) === CEILING, "a served call with no reported cost: the ceiling");
  ok([null, undefined, {}, { modelUsd: 0 }, cost(NaN, [])].every((c) => countedCostUsd(c) === CEILING), "no record from the meter: the ceiling, never nothing");
  ok(countedCostUsd(cost(CEILING * 2, [call("timeout", 0)])) === CEILING * 2, "a metered part above the ceiling counts in full");
  ok(fitsCap(0, null) && fitsCap(1 - CEILING, 1) && !fitsCap(1 - CEILING + 0.001, 1), "one more decision is asked only while a whole ceiling still fits");
}
ok(goldenProblems({ tasks: 40, asked: 40, passed: 34, floorPct: 85 }).length === 0 && goldenProblems({ tasks: 40, asked: 40, passed: 33, floorPct: 85 }).length === 1, "at the floor passes, one task under it fails");
ok(goldenProblems({ tasks: 40, asked: 39, passed: 39, floorPct: 85 }).length === 1 && goldenProblems({ tasks: 0, asked: 0, passed: 0, floorPct: null }).length === 1, "a run the cap cut short, or that asked nothing, fails");

// --- the script against a stub target and a stub meter
const TOKEN = "golden-cap-test-token-0123456789";
let decided = 0, good = true, perCall = 0.004;
const server = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c)).on("end", () => {
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
    const send = (code, o) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/api/pricing") return send(200, { tools: [{ slug: "t" }] });
    if (req.url === "/internal/decision-cost") {
      if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(404, {});
      return send(200, { cost: body.decisionId ? { modelUsd: perCall, modelUsdUnknown: false, calls: [{ stage: "params", outcome: "ok", costUsd: perCall }] } : null });
    }
    decided++;
    const g = GOLDEN.find((x) => x.task === body.task);
    const params = !good ? { v: "<v>" } : g.data === false ? { v: "<v>" } : g.chain ? { v: "{{step 1}}" } : { v: "x" };
    const step = (n, p, dependsOn = []) => ({ step: n, dependsOn, tool: { slug: "t", firstParty: true, priceUsd: 0.001, inputSchema: { type: "object", properties: { v: { type: "string" } } }, exampleParams: p } });
    send(200, { decisionId: `dec_${decided}`, estimatedCostUsd: 0.002, plan: g.chain && good ? [step(1, { v: "x" }), step(2, params, [1])] : [step(1, params)] });
  });
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const url = `http://127.0.0.1:${server.address().port}`;
const run = (env = {}, args = []) => new Promise((resolve) => {
  decided = 0;
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, TARGET_URL: url, PUBLIC_LOG: "1" };
  const p = spawn(process.execPath, [fileURLToPath(new URL("./decide-golden-eval.mjs", import.meta.url)), ...args], { env: { ...base, ...env } });
  let out = ""; p.stdout.on("data", (d) => { out += d; }); p.stderr.on("data", (d) => { out += d; });
  p.on("close", (code) => resolve({ code, out, decided }));
});
const METER = { DECIDE_SERVICE_URL: url, DECIDE_INTERNAL_TOKEN: TOKEN };
try {
  let r = await run({ ...METER, DECIDE_GOLDEN_MAX_USD: "3.00", DECIDE_GOLDEN_MIN_PASS: "85" });
  ok(r.code === 0 && r.decided === GOLDEN.length, `a clean set under the cap passes (exit ${r.code}, ${r.decided} of ${GOLDEN.length} asked)`);
  ok(/counted against the cap: \[withheld\] USD/.test(r.out) && !/countedUsd|\$\d/.test(r.out.replace(/"countedUsd": [\d.]+/, "countedUsd")), "a public log never carries what the run cost");
  perCall = 0.5;
  r = await run({ ...METER, DECIDE_GOLDEN_MAX_USD: "2" });
  ok(r.code === 1 && r.decided === 4 && /the spending cap stopped the run: \d+ of \d+ tasks were not asked/.test(r.out), `the cap stops the run before a decision it could not hold, and the run fails (exit ${r.code}, ${r.decided} asked)`);
  perCall = 0.004; good = false;
  r = await run({ ...METER, DECIDE_GOLDEN_MAX_USD: "3", DECIDE_GOLDEN_MIN_PASS: "85" });
  ok(r.code === 1 && /under the floor of 85%/.test(r.out), `plans with open values fail the floor (exit ${r.code})`);
  r = await run();
  ok(r.code === 0 && r.decided === GOLDEN.length, "with neither a cap nor a floor the script only reports, as before");
  r = await run({ DECIDE_GOLDEN_MAX_USD: "3" });
  ok(r.code === 2 && r.decided === 0, "a cap with no meter named: nothing is asked");
  r = await run({ ...METER, DECIDE_INTERNAL_TOKEN: "wrong", DECIDE_GOLDEN_MAX_USD: "3" });
  ok(r.code === 2 && r.decided === 0, "a meter that refuses the token: nothing is asked");
  r = await run({ ...METER, DECIDE_GOLDEN_MAX_USD: "lots" });
  ok(r.code === 2 && r.decided === 0, "a cap that is not an amount: nothing is asked");
} finally { server.close(); }

// --- the workflow
{
  const wf = load(readFileSync(new URL("../.github/workflows/spend.yml", import.meta.url), "utf8"));
  const job = wf.jobs["decide-golden"], page = wf.jobs["decide-golden-page"];
  const SCHED = "(github.event_name == 'schedule' && github.event.schedule == '41 5 * * 4' && vars.DECIDE_GOLDEN_WEEKLY == 'on')";
  ok((wf.on || wf.true).schedule.some((x) => x.cron === "41 5 * * 4") && job.if === `inputs.job == 'decide-golden' || ${SCHED}` && page.if.includes(SCHED) && page.if.includes("needs.decide-golden.outputs.started == 'true'"), "it starts on its dispatch, or on its own schedule only while DECIDE_GOLDEN_WEEKLY is on; its issue job follows the same gate");
  ok(job.environment === "spending" && Number(job["timeout-minutes"]) > 0, "it waits for the spending approval and has a time limit");
  const grade = job.steps.find((s) => s.id === "grade");
  const dflt = (v) => (String(v).match(/\|\| '([\d.]+)'/) || [])[1];
  const cap = readGoldenCap(dflt(grade.env.DECIDE_GOLDEN_MAX_USD)), floor = readPassFloor(dflt(grade.env.DECIDE_GOLDEN_MIN_PASS));
  ok(cap > 0 && cap <= 5 && floor >= 50, `the run always has a cap and a floor (${cap}, ${floor}%)`);
  const secretsIn = (s) => Object.values(s.env || {}).filter((v) => /secrets\./.test(String(v))).map((v) => String(v).match(/secrets\.([A-Z_]+)/)[1]);
  ok(secretsIn(grade).length === 0 && [...new Set(job.steps.flatMap(secretsIn))].sort().join() === "OPENAI_AUDIT_KEY,OPENROUTER_AUDIT_KEY,UPSTREAM_COSTS_JSON", "only the decision service holds keys, and they are the audit keys, never production's");
  ok(/Scheduled check needs review: decide-golden/.test(JSON.stringify(page.steps)) && /check-issue\.js --title/.test(JSON.stringify(page.steps)) && /'success' && 'success' \|\| 'failure'/.test(job.outputs.grade), "a run that failed at any step opens the check's one issue, by the usual route");
}
console.log(`\ntest-decide-golden-cap: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
