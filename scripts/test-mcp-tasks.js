// test-mcp-tasks - the MCP Tasks extension (io.modelcontextprotocol/tasks) on
// the hosted connector. Offline: a bare express app + mountMcp with an INJECTED
// loopback, so every assertion drives the real connector code (capability gate,
// gate window, task store, cancellation, boot sweep) without any network, any
// wallet, or any upstream spend.
//
// What this pins:
//  - a long composite returns a task HANDLE, not a blocking wait;
//  - polling reports working, then completed, and the completed result is
//    byte-identical to what the blocking call would have returned;
//  - a run that fails is expressed as a real outcome, never a silent empty
//    success - and the money story ("not charged") is on the wire;
//  - cancellation aborts the paid run (a non-200 CANCELS settlement);
//  - a task record survives a restart, and an orphaned RUN resolves to failed
//    rather than polling forever;
//  - the 600+ fast tools and paid non-composites are untouched;
//  - a task is never minted for a call that has not cleared the paywall.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
const TASK_GATE_MS_TEST = 150;
process.env.AGENT402_MCP_TASK_GATE_MS = String(TASK_GATE_MS_TEST); // keep the gate window short
process.env.AGENT402_MCP_TASK_POLL_MS = "50";
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_SYNC_ON_START = "false";
// Small enough that one test's result cannot be retained (every other result
// here is a few hundred bytes).
process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES = "4096";
// A read budget sized near one large result (src/job-read-budget.js): section 5c reads a
// 50 MB result; every other result here is far under the 1 MiB the budget counts.
process.env.JOB_READ_MEMORY_MAX_MB = "80";

import express from "express";
import { mkdtempSync, mkdirSync, rmSync, readdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Challenge, Receipt } from "mppx";

const TMP = mkdtempSync(join(tmpdir(), "a402-mcp-tasks-"));
process.env.REFUND_DB_DIR = TMP;

const { mountMcp, TASK_PROGRESS_META } = await import("../src/mcp-http.js");
const { PROGRESS_HEADER, progressMiddleware, reportProgress, reportHandlerStarted, admitJobRunStart } = await import("../src/job-progress.js");
const {
  createTaskStore, clientDeclaresTasks, mcpTasksEnabled, detailedTask, createTaskResult,
  TASKS_EXTENSION, TASK_INVALID_PARAMS, TASK_MISSING_CAPABILITY, isTaskMethod, newTaskId, newRunKey,
} = await import("../src/mcp-tasks.js");
const { EXPENSIVE_COMPOSITE_SLUGS } = await import("../src/composite-spend-guard.js");

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; } else { fail++; console.error(`  FAIL ${msg}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- fixtures

const CLIENT_CAPS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } };

const def = (slug, route, price, extra = {}) => ({
  route, slug, name: slug, category: "test", price, description: `${slug} test tool`,
  tags: [slug], discovery: { inputSchema: { properties: { q: { type: "string" } } }, example: { q: "x" } },
  handler: async () => ({ ok: true, slug }), ...extra,
});

// research + market-brief are real EXPENSIVE_COMPOSITE_SLUGS; whois is a paid
// NON-composite; uuid is free (compute-payable).
const CATALOG = {
  "POST /v1/research": def("research", "POST /v1/research", "$1.00"),
  "POST /v1/research/market-brief": def("market-brief", "POST /v1/research/market-brief", "$15.00"),
  "POST /api/whois": def("whois", "POST /api/whois", "$0.001"),
  // A slow paid route that is NOT a composite (src/slow-routes.js): it runs
  // as a task too, and reports its own stage.
  "POST /api/image-gen-premium": def("image-gen-premium", "POST /api/image-gen-premium", "$0.12", { asyncProfile: { slow: true, expectedSeconds: 40, maxSeconds: 75, basisSeconds: 40 } }),
  // A long-running slug (src/composite-spend-guard.js LONG_RUNNING_SLUGS, as
  // image-gen-premium is): its 402 never offers Tempo, so no Tempo transfer
  // can reach it.
  "POST /api/decide/execute": def("decide-execute", "POST /api/decide/execute", "$0.05", { asyncProfile: { slow: true, expectedSeconds: 60, maxSeconds: 240, basisSeconds: 60 } }),
  // A slow paid route that is NOT long-running: its 402 offers Tempo.
  "POST /api/slow-paid": def("slow-paid", "POST /api/slow-paid", "$0.10", { asyncProfile: { slow: true, expectedSeconds: 40, maxSeconds: 75, basisSeconds: 40 } }),
  // An identity-bound route (src/payments.js isIdentityBoundRoute): its 402
  // never offers Tempo, so no Tempo transfer can reach it.
  "GET /api/my-usage": def("my-usage", "GET /api/my-usage", "$0.001"),
  // A media route whose answer is tens of megabytes (src/job-result-ceiling.js).
  "POST /v1/videos": def("v1-videos", "POST /v1/videos", "$0.75", { asyncProfile: { slow: true, expectedSeconds: 60, maxSeconds: 240, basisSeconds: 60 } }),
  // uuid is free AND deliberately slow: the free path must stay blocking
  // regardless of how long it runs.
  "GET /api/uuid": def("uuid", "GET /api/uuid", "$0.001", { handler: async () => { await new Promise((r) => setTimeout(r, 600)); return { ok: true, slug: "uuid", slow: true }; } }),
};

// A real mppx challenge, so the 402 path exercises the actual codec rather than
// a string the parser would silently drop.
const CHALLENGE_HEADER = Challenge.serialize(Challenge.from({
  realm: "agent402.tools", method: "evm", intent: "charge",
  expires: new Date(Date.now() + 300_000),
  request: {
    amount: "1000000", currency: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    recipient: "0x0000000000000000000000000000000000000001",
    methodDetails: { chainId: 8453, credentialTypes: ["authorization"], decimals: 6 },
  },
  secretKey: "test-secret-key-for-offline-tasks",
}));

const jsonRes = (status, body, headers = {}) => ({
  status, headers: new Headers({ "content-type": "application/json", ...headers }),
  contentType: "application/json", json: body,
});

// Injected loopback. `plan[slug]` decides what the "paid route" does, and every
// call records the abort signal so cancellation can be observed.
const calls = [];
let plan = {};
async function stubLoopback({ def: d, params, signal, timeoutMs, progressKey, credentialHeader, runKey }) {
  const rec = { slug: d.slug, params, signal, timeoutMs, aborted: false, progressKey, credentialHeader, runKey };
  calls.push(rec);
  const p = plan[d.slug] || { delayMs: 0, res: jsonRes(200, { ok: true, slug: d.slug }) };
  // A plan with `route` answers as src/server.js's paid route does: the gate
  // verifies the payment (`verifyMs`), then the job's admission
  // (admitJobRunStart) is asked before the handler; refused, the route
  // answers 503 with Retry-After and nothing runs or settles.
  if (p.route) {
    await new Promise((r) => setTimeout(r, p.route.verifyMs || 0));
    const fakeReq = { headers: { [PROGRESS_HEADER]: progressKey } };
    progressMiddleware()(fakeReq, {}, () => {});
    if (!admitJobRunStart(fakeReq)) { p.route.refused++; return jsonRes(503, { error: "Too many large results are being prepared right now; nothing ran. Retry after 30 seconds.", tool: d.slug }, { "retry-after": "30" }); }
    reportHandlerStarted(fakeReq);
    p.route.upstream++;
    await new Promise((r) => setTimeout(r, p.delayMs || 0));
    p.route.settled++;
    return p.res;
  }
  // What the real paid route does with the progress key: the middleware finds
  // the task's sink and the handler reports its stages through it.
  if (p.progress) {
    setTimeout(() => {
      const fakeReq = { headers: { [PROGRESS_HEADER]: progressKey } };
      progressMiddleware()(fakeReq, {}, () => {});
      for (const patch of p.progress) reportProgress(patch, fakeReq);
    }, p.progressAtMs ?? 0);
  }
  if (p.delayMs) {
    await new Promise((resolve, reject) => {
      const t = setTimeout(resolve, p.delayMs);
      signal?.addEventListener("abort", () => { clearTimeout(t); rec.aborted = true; reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
    });
  }
  if (p.throw) throw p.throw;
  return p.res;
}

const app = express();
app.use(express.json({ limit: "1mb" }));
const STORE_DIR = join(TMP, "store");
// What the connector books on its own: a paid loopback that returned no
// answer (server.js feeds this to the failure monitor).
const cutoffs = [];
mountMcp(app, CATALOG, {
  baseUrl: "http://localhost", isComputePayable: (d) => d.slug === "uuid",
  mppLoopback: stubLoopback, taskStoreDir: STORE_DIR,
  onPaidCutoff: (slug, info) => cutoffs.push({ slug, ...info }),
});
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let rpcId = 0;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
  });
  const text = await res.text();
  if ((res.headers.get("content-type") || "").includes("event-stream")) {
    const line = text.split("\n").find((l) => l.startsWith("data:"));
    return JSON.parse(line.slice(5).trim());
  }
  return JSON.parse(text);
}
const callComposite = (slug, { withCaps = true, args = { q: "hello" } } = {}) =>
  rpc("tools/call", { name: "catalog.call", arguments: { slug, params: args }, ...(withCaps ? { _meta: CLIENT_CAPS } : {}) });

// ---------------------------------------------------------------- 1. wiring

ok(mcpTasksEnabled(), "tasks are armed by default (AGENT402_MCP_TASKS unset)");
ok(isTaskMethod("tasks/get") && isTaskMethod("tasks/update") && isTaskMethod("tasks/cancel"), "the three ext-tasks methods are recognised");
ok(!isTaskMethod("tasks/result") && !isTaskMethod("tasks/list"), "the older 2025-11-25 core methods are NOT claimed (different wire, not this extension)");
ok(clientDeclaresTasks({ _meta: CLIENT_CAPS }), "a client declaring the extension in per-request _meta is detected");
ok(!clientDeclaresTasks({ _meta: {} }) && !clientDeclaresTasks({}) && !clientDeclaresTasks(null), "a client that did not declare it is never treated as declaring");
ok(/^[0-9a-f]{48}$/.test(newTaskId()), "task ids are 24 random bytes of hex (the id is the bearer on an authless connector)");

const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
ok(init.result?.capabilities?.extensions?.[TASKS_EXTENSION] !== undefined, "the server advertises io.modelcontextprotocol/tasks in its capabilities");
{
  // This mount takes payment (MPP): catalog.call can run any paid slug, so it
  // must not tell hosts it is read-only (hosts skip confirmation on that hint).
  const ann = ((await rpc("tools/list", {})).result?.tools || []).find((t) => t.name === "catalog.call")?.annotations || {};
  ok(ann.readOnlyHint === false && ann.destructiveHint === true && ann.idempotentHint === false && ann.openWorldHint === true,
    `catalog.call on a payable connector is annotated as a paid, writing, open-world call (got ${JSON.stringify(ann)})`);
}

// ---------------------------------------------------------- 2. handle + poll

plan = { research: { delayMs: 700, res: jsonRes(200, { report: "the goods" }, { "payment-receipt": "" }) } };
const created = await callComposite("research");
const handle = created.result;
ok(handle?.resultType === "task", "a long composite answers with resultType:\"task\" (CreateTaskResult), not a blocking result");
ok(typeof handle?.taskId === "string" && handle.taskId.length === 48, "the handle carries a durable taskId");
ok(handle?.status === "working", "a new task starts in the working status");
ok(typeof handle?.createdAt === "string" && typeof handle?.lastUpdatedAt === "string", "createdAt and lastUpdatedAt are present (ISO 8601)");
ok(Object.hasOwn(handle || {}, "ttlMs") && handle.ttlMs !== undefined, "ttlMs is present (ms-suffixed, the 2026-07-28 field name)");
ok(handle?.pollIntervalMs === 50, "pollIntervalMs is advertised so clients do not hammer us");
ok(handle?.task === undefined, "CreateTaskResult is FLAT - no nested `task` object (that is the older 2025-11-25 shape)");
ok(readdirSync(STORE_DIR).some((f) => f === `${handle.taskId}.json`), "the task is durably on disk BEFORE the handle is returned");

const working = await rpc("tasks/get", { taskId: handle.taskId, _meta: CLIENT_CAPS });
ok(working.result?.status === "working", "polling an in-flight task reports working");
ok(working.result?.resultType === "complete", "tasks/get carries resultType:\"complete\"");
ok(working.result?.result === undefined && working.result?.error === undefined, "a working task carries neither result nor error");

await sleep(900);
const done = await rpc("tasks/get", { taskId: handle.taskId, _meta: CLIENT_CAPS });
ok(done.result?.status === "completed", "polling after the run finishes reports completed");
ok(done.result?.result?.structuredContent?.result?.report === "the goods", "the completed task carries the real tool result");
ok(Array.isArray(done.result?.result?.content), "the stored result is a CallToolResult - exactly what the blocking call would have returned");
ok(calls.filter((c) => c.slug === "research").length === 1, "the work ran exactly once (the in-flight request BECOMES the task, never a second run)");
ok(calls.find((c) => c.slug === "research").timeoutMs > 60_000, "a task run gets a timeout longer than the default 60s loopback bound");

// ------------------------------------------------- 2b. slow route + progress

plan = { "image-gen-premium": { delayMs: 900, progressAtMs: 300, progress: [{ phase: "running" }, { stage: "rendering", done: 1, total: 2 }], res: jsonRes(200, { data: [{ b64_json: "AA" }] }) } };
const imgHandle = (await callComposite("image-gen-premium")).result;
ok(imgHandle?.resultType === "task", "a slow non-composite route (asyncProfile) answers with a task handle");
ok(typeof calls.at(-1).progressKey === "string" && calls.at(-1).progressKey.length >= 32, "the task's loopback carries an in-process progress key");
const early = await rpc("tasks/get", { taskId: imgHandle.taskId, _meta: CLIENT_CAPS });
ok(early.result?._meta?.[TASK_PROGRESS_META]?.state === "queued", `before the handler starts the task's progress says queued (${early.result?._meta?.[TASK_PROGRESS_META]?.state})`);
await sleep(450);
const mid = await rpc("tasks/get", { taskId: imgHandle.taskId, _meta: CLIENT_CAPS });
const midP = mid.result?._meta?.[TASK_PROGRESS_META];
ok(mid.result?.status === "working" && midP?.state === "running" && midP?.stage === "rendering" && midP?.progress === 0.5 && midP?.steps?.total === 2, `a running task carries the route's stage and steps (${JSON.stringify(midP)})`);
ok(/Running image-gen-premium: rendering \(1 of 2 steps done\)/.test(mid.result?.statusMessage || ""), `statusMessage names the stage (${mid.result?.statusMessage})`);
ok(mid.result?.pollIntervalMs >= 1000 && Number.isInteger(midP?.etaSeconds), "a running task's poll interval and ETA follow its progress");
await sleep(700);
const fin = await rpc("tasks/get", { taskId: imgHandle.taskId, _meta: CLIENT_CAPS });
ok(fin.result?.status === "completed" && fin.result?._meta?.[TASK_PROGRESS_META]?.state === "succeeded" && fin.result?._meta?.[TASK_PROGRESS_META]?.progress === 1, "the finished task says succeeded with progress 1");
ok(fin.result?.statusMessage !== mid.result?.statusMessage, "a late progress write never reopens or relabels the finished task");

// ------------------------------------------------------------- 3. failures

// (a) a tool-level failure: HTTP >=400 from the paid route.
plan = { research: { delayMs: 400, res: jsonRes(502, { error: "upstream exploded" }) } };
const failing = await callComposite("research");
await sleep(700);
const failed = await rpc("tasks/get", { taskId: failing.result.taskId, _meta: CLIENT_CAPS });
const failedBody = JSON.stringify(failed.result);
ok(failed.result?.status === "completed", "a >=400 from the tool is a COMPLETED task whose result reports the error (ext-tasks: `failed` is for JSON-RPC errors only)");
ok(failed.result?.result?.isError === true, "that result is flagged isError - never a silent empty success");
ok(/not charged/i.test(failedBody), "the failure says plainly that the buyer was not charged");
ok(/upstream exploded/.test(failedBody), "our OWN route's error detail is relayed unchanged (the blocking path already does this; it is our route, never a third party's body)");

// (b) a JSON-RPC-level failure: the run itself blows up.
plan = { research: { delayMs: 400, throw: new Error("socket hang up") } };
const broke = await callComposite("research");
await sleep(700);
const brokeGot = await rpc("tasks/get", { taskId: broke.result.taskId, _meta: CLIENT_CAPS });
ok(brokeGot.result?.status === "failed", "a run that throws is expressed as a FAILED task");
ok(brokeGot.result?.error && typeof brokeGot.result.error.code === "number", "a failed task carries a JSON-RPC error object");
ok(!/socket hang up/.test(JSON.stringify(brokeGot.result)), "the internal error body is NEVER relayed to the buyer");
ok(/may still have completed and been charged/.test(String(brokeGot.result?.statusMessage || "")) && /recorded as owed in our refund ledger and repaid after review/.test(String(brokeGot.result?.statusMessage || "")) && !/automatic/i.test(String(brokeGot.result?.statusMessage || "")) && !/not charged/i.test(String(brokeGot.result?.statusMessage || "")), "a run whose result never reached the connector says it may have been charged and that a charge is owed back after review (the paid request settles server-side)");

// (c) a 402 that arrives AFTER the gate window still fails loudly, with the ask.
plan = { research: { delayMs: 400, res: jsonRes(402, { type: "https://paymentauth.org/problems/verification-failed", detail: "nope" }, { "www-authenticate": CHALLENGE_HEADER }) } };
const late402 = await callComposite("research");
await sleep(700);
const late402Got = await rpc("tasks/get", { taskId: late402.result.taskId, _meta: CLIENT_CAPS });
ok(late402Got.result?.status === "failed", "a 402 decided after the gate window fails the task rather than completing it emptily");
ok(late402Got.result?.error?.code === -32042, "that failure carries the -32042 payment-required code");
ok(Array.isArray(late402Got.result?.error?.data?.challenges) && late402Got.result.error.data.challenges.length > 0, "the payment challenges ride along so the client can pay and call again");

// --------------------------------------------- 4. no task without payment

plan = { research: { delayMs: 0, res: jsonRes(402, { type: "https://paymentauth.org/problems/x", detail: "pay up" }, { "www-authenticate": CHALLENGE_HEADER }) } };
const before = readdirSync(STORE_DIR).length;
const unpaid = await callComposite("research");
ok(unpaid.error?.code === -32042, "an unpaid composite gets the normal -32042 payment ask, synchronously");
ok(Array.isArray(unpaid.error?.data?.challenges) && unpaid.error.data.challenges.length > 0, "that ask carries live challenges");
ok(readdirSync(STORE_DIR).length === before, "NO task is minted for a call that has not cleared the paywall");

// A PAID blocking call to a slow route from a client that did not declare the
// tasks extension is refused BEFORE the loopback: served blocking, the run
// would be cut after the gate passed and its charge owed. The refusal carries
// the HTTP route's own code and names both ways forward. Unpaid, the same call
// still reaches the loopback for its 402; a route without a run budget past
// the connector's wait is served blocking as before.
{
  plan = { "image-gen-premium": { delayMs: 0, res: jsonRes(200, { never: true }) } };
  const nCalls = calls.length;
  const paidMeta = { "org.paymentauth/credential": "Payment not-a-real-credential" };
  const refused = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "image-gen-premium", params: { prompt: "x" } }, _meta: paidMeta });
  const text = String(refused.result?.content?.[0]?.text || "");
  ok(refused.result?.isError === true && /^respond_async_required:/.test(text) && /refused before any payment was taken/.test(text), `a paid blocking call to a slow route without the tasks extension is refused as respond_async_required (${text.slice(0, 80)})`);
  ok(calls.length === nCalls, "...before any loopback ran (nothing was verified, run or charged)");
  ok(text.includes(TASKS_EXTENSION) && /Prefer: respond-async/.test(text) && /POST \/api\/image-gen-premium/.test(text), "the refusal names the tasks extension, the HTTP header and the route");
  const unpaid = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "image-gen-premium", params: { prompt: "x" } } });
  ok(calls.length === nCalls + 1 && !/respond_async_required/.test(JSON.stringify(unpaid)), "an unpaid blocking call to the same route still reaches the loopback (for its 402)");
  const quick = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  ok(calls.length === nCalls + 2 && !/respond_async_required/.test(JSON.stringify(quick)), "a paid blocking call to a route without a long run budget is served through the loopback as before");

  // The "no payment was taken" line names the Tempo push exception only
  // where the route's 402 offers Tempo at all (src/mpp-tempo.js
  // tempoOfferedFor): a long-running slug never does, so its refusal
  // mentions no Tempo transfer.
  const { PUSH_EXCEPTION } = await import("../src/mcp-http.js");
  const { isLongRunningSlug } = await import("../src/composite-spend-guard.js");
  ok(isLongRunningSlug("image-gen-premium") && isLongRunningSlug("decide-execute") && !isLongRunningSlug("slow-paid"), "image-gen-premium and decide-execute are long-running (no Tempo offer); slow-paid is not");
  ok(/refused before any payment was taken\.$/.test(text) && !/Tempo/.test(text), `the refusal for a long-running slug names no Tempo transfer (${text.slice(-80)})`);
  const lr = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "decide-execute", params: { q: "x" } }, _meta: paidMeta });
  const lrText = String(lr.result?.content?.[0]?.text || "");
  ok(/^respond_async_required:/.test(lrText) && /refused before any payment was taken\.$/.test(lrText) && !/Tempo/.test(lrText), `decide-execute's refusal names no Tempo transfer either (${lrText.slice(-80)})`);
  const offered = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "slow-paid", params: { q: "x" } }, _meta: paidMeta });
  const offeredText = String(offered.result?.content?.[0]?.text || "");
  ok(/^respond_async_required:/.test(offeredText) && offeredText.endsWith(`refused before any payment was taken${PUSH_EXCEPTION}.`), `the refusal for a slow route whose 402 offers Tempo carries the push exception (${offeredText.slice(-120)})`);
  ok(calls.length === nCalls + 2, "...and both were refused before any loopback ran");

  // A Tempo PUSH credential names a transfer that is already final on chain.
  // Refused here it would stay unclaimed and unbooked, so it is let through
  // to the loopback, where the gate claims it (and an answer the connector
  // stops waiting for is booked as owed by the route).
  plan = { "slow-paid": { delayMs: 0, res: jsonRes(200, { data: [{ b64_json: "AA" }] }) } };
  const pushChallenge = JSON.parse(JSON.stringify(Challenge.from({
    realm: "agent402.tools", method: "tempo", intent: "charge", expires: new Date(Date.now() + 300_000),
    request: { amount: "120000", currency: "0x20C000000000000000000000b9537d11c60E8b50", decimals: 6, recipient: "0x0000000000000000000000000000000000000001", methodDetails: { chainId: 4217, credentialTypes: ["hash"] } },
    secretKey: "test-secret-key-for-offline-tasks",
  })));
  const pushMeta = { "org.paymentauth/credential": { challenge: pushChallenge, payload: { type: "hash", hash: `0x${"ab".repeat(32)}` } } };
  const pushed = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "slow-paid", params: { prompt: "x" } }, _meta: pushMeta });
  ok(calls.length === nCalls + 3 && calls[calls.length - 1].slug === "slow-paid" && !/respond_async_required/.test(JSON.stringify(pushed)), "a blocking call carrying a Tempo push credential to a slow route is NOT refused: the loopback runs so the gate claims the transfer");
  ok(pushed.result?.isError !== true && pushed.result?.structuredContent?.result?.data?.[0]?.b64_json === "AA", "...and its answer comes back as the ordinary tool result");
  const { pushHashOf } = await import("../src/mpp-tempo.js");
  ok(pushHashOf(calls[calls.length - 1].credentialHeader) === `0x${"ab".repeat(32)}`, "the loopback received the push credential itself: a paid call let through, not an unpaid one reaching its 402");

  // The "not charged" line of an HTTP >= 400 answer names the Tempo push
  // exception only where the route's 402 offers Tempo: a slow route that does
  // carries it (a push transfer can reach it), as does any Tempo-offered
  // route's 5xx; an identity-bound route never does.
  plan = { "slow-paid": { delayMs: 0, res: jsonRes(400, { error: "bad input" }) }, "my-usage": { delayMs: 0, res: jsonRes(400, { error: "bad input" }) }, whois: { delayMs: 0, res: jsonRes(503, { error: "upstream" }) } };
  const pushedBad = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "slow-paid", params: { prompt: "x" } }, _meta: pushMeta });
  const pushedBadText = String(pushedBad.result?.content?.[0]?.text || "");
  ok(pushedBad.result?.isError === true && /HTTP 400 - not charged/.test(pushedBadText) && pushedBadText.includes(PUSH_EXCEPTION), `a 4xx from a slow route whose 402 offers Tempo carries the push exception (${pushedBadText.slice(0, 160)})`);
  const whoisBad = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  const whoisBadText = String(whoisBad.result?.content?.[0]?.text || "");
  ok(whoisBad.result?.isError === true && /HTTP 503 - not charged \(settlement runs only after a successful handler\)/.test(whoisBadText) && whoisBadText.includes(PUSH_EXCEPTION), `a 5xx from a route whose 402 offers Tempo carries it too (${whoisBadText.slice(0, 160)})`);
  // A 502 after a presented credential can be the route failing to read a
  // settler's answer, so its line makes no "not charged" claim.
  plan.whois = { delayMs: 0, res: jsonRes(502, { error: "upstream" }) };
  const whois502 = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  const whois502Text = String(whois502.result?.content?.[0]?.text || "");
  ok(whois502.result?.isError === true && /HTTP 502 - settlement normally runs only after a successful handler; check the paying wallet before paying again/.test(whois502Text) && !/not charged \(/.test(whois502Text), `a 502 after a presented credential says to check the wallet, not "not charged" (${whois502Text.slice(0, 160)})`);
  const usageBad = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "my-usage", params: {} }, _meta: paidMeta });
  const usageBadText = String(usageBad.result?.content?.[0]?.text || "");
  ok(usageBad.result?.isError === true && /HTTP 400 - not charged: /.test(usageBadText) && !usageBadText.includes(PUSH_EXCEPTION) && !/Tempo/.test(usageBadText), `a 4xx from an identity-bound route names no Tempo transfer (${usageBadText.slice(0, 160)})`);
}

// The outcomes no route books, because the loopback returned no answer, are
// booked by the connector once each: a blocking loopback that timed out, and
// a task run the connector stopped waiting on. Every answered call, and a
// cancel the buyer asked for, books nothing here.
{
  const paidMeta = { "org.paymentauth/credential": "Payment not-a-real-credential" };
  cutoffs.length = 0;
  plan = { whois: { delayMs: 0, throw: Object.assign(new Error("the loopback timed out"), { name: "TimeoutError" }) } };
  const timedOut = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  ok(timedOut.result?.isError === true && /did not finish within \d+s/.test(String(timedOut.result?.content?.[0]?.text || "")), "a blocking paid loopback that timed out is told so");
  ok(cutoffs.length === 1 && cutoffs[0].slug === "whois" && cutoffs[0].statusCode === 504 && cutoffs[0].errorMessage === "paid loopback timed out", `...and is booked once as a connector timeout (${JSON.stringify(cutoffs)})`);
  cutoffs.length = 0;
  plan = { whois: { delayMs: 0, res: jsonRes(200, { who: true }) } };
  await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  plan = { whois: { delayMs: 0, res: jsonRes(400, { error: "bad input" }) } };
  await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: { domain: "example.com" } }, _meta: paidMeta });
  ok(cutoffs.length === 0, "an answered paid call (200 or 4xx) is booked by the route it reached, never here");
  // A task run the connector stopped waiting on (not a cancel): aborted
  // after the gate window, with no answer.
  plan = { research: { delayMs: TASK_GATE_MS_TEST * 2, throw: Object.assign(new Error("run cut"), { name: "AbortError" }) } };
  const cut = await callComposite("research");
  ok(cut.result?.resultType === "task", "a run that the connector will stop waiting on is handed back as a task first");
  await sleep(TASK_GATE_MS_TEST * 2 + 200);
  const cutRec = await rpc("tasks/get", { taskId: cut.result.taskId, _meta: CLIENT_CAPS });
  ok(cutRec.result?.status === "failed", "the aborted run ends the task failed");
  ok(cutoffs.length === 1 && cutoffs[0].slug === "research" && cutoffs[0].statusCode === 504 && cutoffs[0].errorMessage === "task run aborted", `...and is booked once as an aborted task run (${JSON.stringify(cutoffs)})`);
  cutoffs.length = 0;
}

// A throw inside the completion path itself (after the run answered: reading
// its headers, booking it, writing the record) ends the task FAILED with a
// short reason, never a handle that polls "working" until its TTL, and the
// fault stays out of the buyer-visible text.
{
  let reads = 0;
  const brokenHeaders = { get: () => { if (++reads > 1) throw new Error("header store broke: internal detail"); return null; } };
  plan = { research: { delayMs: TASK_GATE_MS_TEST * 2, res: { status: 200, headers: brokenHeaders, contentType: "application/json", json: { report: "fine" } } } };
  cutoffs.length = 0;
  const broke = await callComposite("research");
  ok(broke.result?.resultType === "task", "the run that will break the completion path is handed back as a task first");
  await sleep(TASK_GATE_MS_TEST * 2 + 300);
  const brokeRec = await rpc("tasks/get", { taskId: broke.result.taskId, _meta: CLIENT_CAPS });
  ok(reads > 1, "the completion path threw after the answer was translated (test harness sanity)");
  ok(brokeRec.result?.status === "failed", `a throw inside the completion path ends the task failed, not working (${brokeRec.result?.status})`);
  const brokeMsg = String(brokeRec.result?.statusMessage || "");
  ok(/could not be recorded/.test(brokeMsg) && /may still have completed and been charged/.test(brokeMsg) && !/header store broke|internal detail/.test(brokeMsg), `the reason is short and carries the money story, never the fault's own text (${brokeMsg.slice(0, 100)})`);
  ok(cutoffs.length === 0, "the run answered, so it is not booked as a connector cut-off");
  await sleep(200);
  ok((await rpc("tasks/get", { taskId: broke.result.taskId, _meta: CLIENT_CAPS })).result?.status === "failed", "...and the record stays failed");
}

// A fast success inside the gate window is answered synchronously, unchanged.
plan = { research: { delayMs: 0, res: jsonRes(200, { quick: true }) } };
const beforeFast = readdirSync(STORE_DIR).length;
const fast = await callComposite("research");
ok(fast.result?.resultType === undefined, "a composite that finishes inside the gate window answers synchronously (no handle to poll)");
ok(fast.result?.structuredContent?.result?.quick === true, "that synchronous answer is the ordinary tool result");
ok(readdirSync(STORE_DIR).length === beforeFast, "no task record is created for a call that already finished");

// ---------------------------------------------------------- 5. cancellation

plan = { research: { delayMs: 5_000, res: jsonRes(200, { never: true }) } };
const toCancel = await callComposite("research");
const cancelCall = calls[calls.length - 1];
const cancelAck = await rpc("tasks/cancel", { taskId: toCancel.result.taskId, _meta: CLIENT_CAPS });
ok(cancelAck.result?.resultType === "complete", "tasks/cancel acknowledges with resultType:\"complete\"");
ok(Object.keys(cancelAck.result).length === 1, "the cancel ack is empty apart from the discriminator");
await sleep(120);
ok(cancelCall.aborted === true, "cancelling stops the connector waiting on the paid run");
const cancelled = await rpc("tasks/get", { taskId: toCancel.result.taskId, _meta: CLIENT_CAPS });
ok(cancelled.result?.status === "cancelled", "the cancelled task reports the cancelled status");
ok(/may still have completed and been charged/.test(String(cancelled.result?.statusMessage || "")) && !/not charged/i.test(String(cancelled.result?.statusMessage || "")), "the cancelled task says the run may still have been charged (the paid request settles server-side), never \"not charged\"");
ok(/recorded as owed in our refund ledger and repaid after review/.test(String(cancelled.result?.statusMessage || "")) && !/automatic/i.test(String(cancelled.result?.statusMessage || "")), "...and that such a charge is repaid after review, never promised as automatic");
await sleep(300);
const stillCancelled = await rpc("tasks/get", { taskId: toCancel.result.taskId, _meta: CLIENT_CAPS });
ok(stillCancelled.result?.status === "cancelled", "a terminal task never transitions again, even if the run reports back late");
ok(cutoffs.length === 0, "a cancel the buyer asked for is not a connector cut-off: nothing is booked for it");

// ------------------------------------------- 5b. a lost result's debt
// A task whose settled 200 cannot be retained books the debt with the x402
// settle receipt the loopback's 200 carries (proof of charge, chain, payer),
// at what the credential signed on that chain (the quote its 402 minted,
// premium and floor included), never the list price.
{
  const { listRefunds, refundLedgerFlush } = await import("../src/refund-ledger.js");
  const payer = `0x${"ab".repeat(20)}`;
  const tx = `0x${"cd".repeat(32)}`;
  const challenge = JSON.parse(JSON.stringify(Challenge.from({
    realm: "agent402.tools", method: "evm", intent: "charge", expires: new Date(Date.now() + 300_000),
    request: { amount: "1001000", currency: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85", recipient: "0x0000000000000000000000000000000000000001", methodDetails: { chainId: 10, credentialTypes: ["authorization"], decimals: 6 } },
    secretKey: "test-secret-key-for-offline-tasks",
  })));
  const credential = { challenge, payload: { from: payer, to: "0x0000000000000000000000000000000000000001", value: "1001000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 300), nonce: `0x${"77".repeat(32)}`, signature: `0x${"11".repeat(65)}`, type: "authorization" } };
  const settle = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "eip155:10", payer })).toString("base64");
  const mppReceipt = Receipt.serialize({ method: "evm", status: "success", reference: tx, timestamp: new Date().toISOString() });
  plan = { research: { delayMs: 700, res: jsonRes(200, { report: "x".repeat(5_000) }, { "payment-response": settle, "payment-receipt": mppReceipt }) } };
  const lost = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "research", params: { q: "hello" } }, _meta: { ...CLIENT_CAPS, "org.paymentauth/credential": credential } });
  ok(lost.result?.resultType === "task", "the paid run is handed back as a task");
  {
    // The connector's wiring: the run's key goes on the loopback (the route
    // books it on the sale it makes) and on the stored record, and the record
    // keeps no payer read from the credential (the gate has not verified it
    // when the record is written).
    const stored = JSON.parse(readFileSync(join(STORE_DIR, `${lost.result.taskId}.json`), "utf8"));
    const sent = calls.filter((c) => c.slug === "research").at(-1);
    ok(/^[0-9a-f]{32}$/.test(String(sent?.runKey)) && stored.runKey === sent.runKey, `the task's loopback names the run's key and the record keeps the same key (sent ${sent?.runKey}, stored ${stored.runKey})`);
    ok(!("payer" in stored) && !JSON.stringify(stored).includes(payer.slice(2)), "the task record keeps no payer from the unverified credential");
    ok(!JSON.stringify(lost.result).includes(stored.runKey), "the run's key is not on the wire");
  }
  await sleep(900);
  const got = await rpc("tasks/get", { taskId: lost.result.taskId, _meta: CLIENT_CAPS });
  ok(got.result?.status === "failed", "its result could not be retained, so the task is failed");
  await refundLedgerFlush();
  const row = listRefunds({ status: "owed", limit: 50 }).find((r) => r.slug === "research");
  ok(row && row.priceUsd === 1.001 && row.network === "eip155:10" && row.payer === payer,
    `the debt is booked at the chain-priced amount the credential signed, on its chain and to its payer (${JSON.stringify(row && { priceUsd: row.priceUsd, network: row.network, payer: row.payer })})`);

  // A Tempo-paid run carries no x402 settle receipt: the proof is built from
  // the Tempo receipt (src/mcp-mpp.js tempoSettleProof), at the challenge
  // amount the credential paid. A push credential proves no sender, so the
  // row names the transfer and nobody (a refund reads the payer off it).
  const tempoTx = `0x${"ef".repeat(32)}`;
  const tempoChallenge = JSON.parse(JSON.stringify(Challenge.from({
    realm: "agent402.tools", method: "tempo", intent: "charge", expires: new Date(Date.now() + 300_000),
    request: { amount: "15000000", currency: "0x20C000000000000000000000b9537d11c60E8b50", decimals: 6, recipient: "0x0000000000000000000000000000000000000001", methodDetails: { chainId: 4217, credentialTypes: ["hash"] } },
    secretKey: "test-secret-key-for-offline-tasks",
  })));
  const tempoCredential = { challenge: tempoChallenge, payload: { type: "hash", hash: tempoTx } };
  const tempoReceipt = Receipt.serialize({ method: "tempo", status: "success", reference: tempoTx, timestamp: new Date().toISOString() });
  plan = { "market-brief": { delayMs: 700, res: jsonRes(200, { report: "x".repeat(5_000) }, { "payment-receipt": tempoReceipt }) } };
  const lostTempo = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "market-brief", params: { q: "hello" } }, _meta: { ...CLIENT_CAPS, "org.paymentauth/credential": tempoCredential } });
  ok(lostTempo.result?.resultType === "task", "the Tempo-paid run is handed back as a task");
  await sleep(900);
  const gotTempo = await rpc("tasks/get", { taskId: lostTempo.result.taskId, _meta: CLIENT_CAPS });
  ok(gotTempo.result?.status === "failed", "its result could not be retained, so the task is failed");
  await refundLedgerFlush();
  const tempoRow = listRefunds({ status: "owed", limit: 50 }).find((r) => r.slug === "market-brief");
  ok(tempoRow && tempoRow.priceUsd === 15 && tempoRow.network === "tempo" && tempoRow.evidence === tempoTx && tempoRow.payer === null,
    `a Tempo-paid lost result books its debt on tempo, keyed on the transfer, at the challenge amount (${JSON.stringify(tempoRow && { priceUsd: tempoRow.priceUsd, network: tempoRow.network, evidence: tempoRow.evidence, payer: tempoRow.payer })})`);
  const { tempoSettleProof } = await import("../src/mcp-mpp.js");
  ok(tempoSettleProof({ method: "evm", status: "success", reference: tempoTx }) === null && tempoSettleProof({ method: "tempo", status: "failed", reference: tempoTx }) === null && tempoSettleProof({ method: "tempo", status: "success", reference: "abc" }) === null && tempoSettleProof(null) === null,
    "an evm receipt, a failed Tempo receipt or one without a transfer hash proves nothing");
}

// ------------------------------------------------------- 6. protocol errors

const noCaps = await rpc("tasks/get", { taskId: handle.taskId });
ok(noCaps.error?.code === TASK_MISSING_CAPABILITY, "tasks/get from a client that did not declare the extension is -32021");
ok(noCaps.error?.data?.requiredCapabilities?.extensions?.[TASKS_EXTENSION] !== undefined, "that error names the required extension");
const unknown = await rpc("tasks/get", { taskId: newTaskId(), _meta: CLIENT_CAPS });
ok(unknown.error?.code === TASK_INVALID_PARAMS, "an unknown taskId is -32602 (Invalid params)");
ok(/not found/i.test(unknown.error?.message || ""), "the unknown-task error says so informatively");
const badId = await rpc("tasks/get", { taskId: "../../etc/passwd", _meta: CLIENT_CAPS });
ok(badId.error?.code === TASK_INVALID_PARAMS, "a traversal-shaped taskId is refused, never resolved to a path");
const upd = await rpc("tasks/update", { taskId: handle.taskId, inputResponses: {}, _meta: CLIENT_CAPS });
ok(upd.result?.resultType === "complete", "tasks/update acknowledges (this connector never elicits, so responses are for unknown keys and are ignored)");

// ------------------------------------------- 7. the fast tools are untouched

// These MUST outrun the gate window, or the assertion proves only that the call
// was fast - not that the eligibility gate held. (A first draft used delayMs:0
// here and two deliberate mutations - dropping the capability check, and
// dropping the composite check - both passed a green run.)
const SLOW = TASK_GATE_MS_TEST * 4;

plan = {};
const free = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "uuid", params: {} }, _meta: CLIENT_CAPS });
ok(free.result?.resultType === undefined, "a FREE tool never becomes a task, even when the client declares the extension");
ok(free.result?.structuredContent?.result?.slow === true, "the free tool executed normally - and it ran LONGER than the gate window, so this is the gate holding, not a fast call");

plan = { whois: { delayMs: SLOW, res: jsonRes(200, { who: true }) } };
const paidCheap = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "whois", params: {} }, _meta: CLIENT_CAPS });
ok(paidCheap.result?.resultType === undefined, "a paid NON-composite never becomes a task even when it runs past the gate window (only EXPENSIVE_COMPOSITE_SLUGS do)");
ok(paidCheap.result?.structuredContent?.result?.who === true, "and it still returns its ordinary blocking result");
ok(!EXPENSIVE_COMPOSITE_SLUGS.has("whois") && !EXPENSIVE_COMPOSITE_SLUGS.has("uuid"), "the guard set really does exclude those two");
ok(EXPENSIVE_COMPOSITE_SLUGS.has("research") && EXPENSIVE_COMPOSITE_SLUGS.has("market-brief"), "the composites under test are in the guard set");

// A composite from a client that did NOT declare the extension must block, even
// when it runs long enough that we would otherwise hand back a handle.
plan = { "market-brief": { delayMs: SLOW, res: jsonRes(200, { brief: true }) } };
const noExt = await callComposite("market-brief", { withCaps: false });
ok(noExt.result?.resultType === undefined, "a composite running past the gate window is STILL never returned as a task to a client that did not declare the extension (spec MUST)");
ok(noExt.result?.structuredContent?.result?.brief === true, "that client waits and gets the ordinary blocking result");

// -------------------------------------------------- 8. durability / restart

// A task whose run died with its process must resolve to a truthful terminal
// state on the next boot, not poll forever.
plan = { research: { delayMs: 30_000, res: jsonRes(200, {}) } };
const orphan = await callComposite("research");
const orphanId = orphan.result.taskId;
ok(JSON.parse(readFileSync(join(STORE_DIR, `${orphanId}.json`), "utf8")).status === "working", "the orphan-to-be is on disk as working");

// Simulated restart: a NEW store over the SAME directory is a new boot.
// The sales ledger holds no sale for this run (the loopback never settled).
const rebooted = createTaskStore({ dir: STORE_DIR, bootId: "a-different-process", log: () => {}, chargeOf: () => null });
const sweptNow = rebooted.get(orphanId);
ok(sweptNow && sweptNow.status === "failed", "after a restart, a run orphaned by the old process is resolved as FAILED (never a handle that polls forever)");
await rebooted.orphansChecked();
const swept = rebooted.get(orphanId);
ok(/restart/i.test(swept.statusMessage || ""), "the record says plainly that a restart interrupted it");
// The run's key is on the record, so the sales ledger was read for the run's
// own sale: none, not charged (test-mcp-task-orphan-charge.js covers the rest).
ok(/^[0-9a-f]{32}$/.test(String(swept.runKey)) && /no charge for it is on our books/i.test(swept.statusMessage || "") && !/not charged/i.test(swept.statusMessage || ""), `and says it was not charged once the sales ledger was read for the run's own sale (run key recorded: ${Boolean(swept.runKey)})`);
const doneRec = rebooted.get(handle.taskId);
ok(doneRec && doneRec.status === "completed" && doneRec.result, "a COMPLETED task and its result survive the restart intact");

// The store fails closed when it cannot persist.
const unwritable = createTaskStore({ dir: join(TMP, "nope", "deeper"), log: () => {} });
unwritable.dir && rmSync(join(TMP, "nope"), { recursive: true, force: true });
ok(unwritable.create({ slug: "research" }) === null, "create() returns null rather than handing out a handle it cannot durably record");

// A long call whose task cannot be recorded (a full or unwritable store) has
// already cleared the paywall: it is never aborted for that. The call stays
// on the blocking path and the run's own answer comes back in it.
{
  const before = calls.length;
  plan = { research: { delayMs: TASK_GATE_MS_TEST * 3, res: jsonRes(200, { report: "kept" }) } };
  chmodSync(STORE_DIR, 0o500);
  let unrecorded;
  try { unrecorded = await callComposite("research", { args: { q: "no room" } }); } finally { chmodSync(STORE_DIR, 0o700); }
  const call = calls[before];
  ok(unrecorded.result?.resultType === undefined && unrecorded.result?.taskId === undefined && unrecorded.result?.isError !== true && unrecorded.result?.structuredContent?.result?.report === "kept",
    `a run past the gate window whose task cannot be recorded is answered blocking, with its own result (${JSON.stringify(unrecorded.result ?? unrecorded.error).slice(0, 160)})`);
  ok(calls.length === before + 1 && call.aborted === false && call.signal?.aborted !== true, "and the paid run was never aborted");
  plan = {};
}

// ------------------------------------------------ 9. payment / refund wiring

// The ONLY charged-but-undelivered case this path can produce: a settled 200
// whose result we cannot retain. It must record a debt, and only on proof.
const charged = [];
const capped = createTaskStore({ dir: join(TMP, "capped"), log: () => {}, onChargedFailure: (i) => charged.push(i) });
process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES = "200";
const tiny = createTaskStore({ dir: join(TMP, "tiny"), log: () => {}, onChargedFailure: (i) => charged.push(i) });
delete process.env.AGENT402_MCP_TASK_MAX_RESULT_BYTES;
const big = tiny.create({ slug: "research" });
tiny.complete(big.taskId, { content: [{ type: "text", text: "x".repeat(5_000) }] }, { receipt: { success: true }, priceUsd: 1 });
ok(tiny.get(big.taskId).status === "failed", "a result too large to retain fails the task rather than pretending to have delivered it");
ok(charged.length === 1 && charged[0].slug === "research", "that case reports a charged failure for refund review");
ok(charged[0].receipt?.success === true, "the settle receipt is handed to the refund wiring as the proof of charge");

const okRec = capped.create({ slug: "research" });
capped.complete(okRec.taskId, { content: [{ type: "text", text: "small" }] }, { receipt: { success: true } });
ok(charged.length === 1, "an ordinary delivered result records NO debt");

const { receiptProvesCharge } = await import("../src/refund-ledger.js");
ok(receiptProvesCharge({ success: true }) === true, "the ledger's proof bar accepts an explicit success:true");
ok(receiptProvesCharge({}) === false && receiptProvesCharge(null) === false && receiptProvesCharge({ success: "true" }) === false,
  "and refuses an absent/ambiguous receipt - a debt is money, so ambiguity must never mint one");

// A cancelled or failed task must never be reported as a charge.
const c2 = capped.create({ slug: "research" });
capped.cancel(c2.taskId);
capped.complete(c2.taskId, { content: [] }, { receipt: { success: true } });
ok(capped.get(c2.taskId).status === "cancelled", "a late result cannot resurrect a cancelled task");
ok(charged.length === 1, "and cannot record a charge against it");

// --------------------------------------------------------- 10. shape helpers

const rec = { taskId: "a".repeat(48), status: "completed", createdAt: "t", lastUpdatedAt: "t", ttlMs: 1, result: { a: 1 }, slug: "s", owner: "o" };
const dt = detailedTask(rec);
ok(dt.resultType === "complete" && dt.result?.a === 1, "detailedTask inlines the result on a completed task, flat");
ok(dt.slug === undefined && dt.owner === undefined, "internal bookkeeping (slug, owner) never crosses the wire");
const ct = createTaskResult(rec);
ok(ct.resultType === "task" && ct.result === undefined, "CreateTaskResult carries the handle only, never the result");

// --------------------------------------------- 2026-07-28 (no initialize)
// The same tasks wire on a request that carries the 2026-07-28 envelope (the
// SDK v2 modern path): the handle, the poll and the completed result are the
// 2025-era answers plus the serverInfo the modern path stamps, and a request
// that did not declare the extension is the 400 the modern HTTP binding gives
// a missing client capability.
{
  const ENVELOPE = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {}, "io.modelcontextprotocol/clientInfo": { name: "t", version: "1" } };
  async function mrpc(method, params, name) {
    const res = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2026-07-28", "mcp-method": method, ...(name ? { "mcp-name": name } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: { ...params, _meta: { ...ENVELOPE, ...(params?._meta || {}) } } }),
    });
    return { status: res.status, body: await res.json() };
  }
  const disc = await mrpc("server/discover", {});
  ok(disc.status === 200 && disc.body.result?.capabilities?.extensions?.[TASKS_EXTENSION] !== undefined, "server/discover advertises io.modelcontextprotocol/tasks");
  plan = { research: { delayMs: 300, res: jsonRes(200, { report: "modern goods" }, { "payment-receipt": "" }) } };
  const nRuns = calls.filter((c) => c.slug === "research").length;
  const mh = await mrpc("tools/call", { name: "catalog.call", arguments: { slug: "research", params: { q: "hello" } }, _meta: CLIENT_CAPS }, "catalog.call");
  ok(mh.status === 200 && mh.body.result?.resultType === "task" && mh.body.result?.taskId?.length === 48 && mh.body.result?.task === undefined, `a 2026-07-28 call answers the flat task handle (${JSON.stringify(mh.body.result).slice(0, 120)})`);
  ok(JSON.stringify(Object.keys(mh.body.result || {}).filter((k) => k !== "_meta")) === JSON.stringify(Object.keys(handle)), `the handle carries the 2025-era handle's fields in its order (${Object.keys(mh.body.result || {}).join(",")})`);
  ok(Object.keys(mh.body.result?._meta || {}).join() === "io.modelcontextprotocol/serverInfo", "the only addition is the serverInfo the 2026-07-28 path stamps");
  await sleep(600);
  const mdone = await mrpc("tasks/get", { taskId: mh.body.result.taskId, _meta: CLIENT_CAPS }, mh.body.result.taskId);
  ok(mdone.status === 200 && mdone.body.result?.status === "completed" && mdone.body.result?.result?.structuredContent?.result?.report === "modern goods", "polling on 2026-07-28 returns the completed result");
  const ldone = await rpc("tasks/get", { taskId: mh.body.result.taskId, _meta: CLIENT_CAPS });
  ok(JSON.stringify(ldone.result) === JSON.stringify(mdone.body.result), "the same task polled on either revision reads byte for byte the same");
  ok(calls.filter((c) => c.slug === "research").length === nRuns + 1, "the 2026-07-28 call ran the work exactly once");
  const nocap = await mrpc("tasks/get", { taskId: mh.body.result.taskId }, mh.body.result.taskId);
  ok(nocap.status === 400 && nocap.body.error?.code === TASK_MISSING_CAPABILITY, `an undeclared 2026-07-28 tasks/get is a 400 with -32021 (${nocap.status} ${nocap.body.error?.code})`);
  const nocapLegacy = await rpc("tasks/get", { taskId: mh.body.result.taskId });
  ok(nocapLegacy.error?.code === TASK_MISSING_CAPABILITY, "the 2025-era answer to the same request keeps its code");
  plan = { research: { delayMs: 50, res: jsonRes(200, { report: "blocking" }) } };
  const blocking = await mrpc("tools/call", { name: "catalog.call", arguments: { slug: "research", params: { q: "hello" } } }, "catalog.call");
  ok(blocking.status === 200 && blocking.body.result?.resultType !== "task", "a 2026-07-28 call that did not declare the extension never gets a task handle");

  // The standard headers and the envelope are checked on tasks/* as on every
  // other 2026-07-28 request, ahead of the task store.
  const tid = mh.body.result.taskId;
  const raw = async (headers, body) => {
    const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const getBody = (v = "2026-07-28") => ({ jsonrpc: "2.0", id: ++rpcId, method: "tasks/get", params: { taskId: tid, _meta: { ...ENVELOPE, "io.modelcontextprotocol/protocolVersion": v, ...CLIENT_CAPS } } });
  const wrongName = await raw({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tasks/get", "mcp-name": "not-this-task" }, getBody());
  ok(wrongName.status === 400 && wrongName.body.error?.code === -32020 && wrongName.body.result === undefined, `an Mcp-Name that is not the taskId is the 400 -32020 (${wrongName.status} ${wrongName.body.error?.code})`);
  const noName = await raw({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tasks/get" }, getBody());
  ok(noName.status === 400 && noName.body.error?.code === -32020, `a tasks/get with no Mcp-Name is the 400 -32020 (${noName.status} ${noName.body.error?.code})`);
  const noMethod = await raw({ "mcp-protocol-version": "2026-07-28", "mcp-name": tid }, getBody());
  ok(noMethod.status === 400 && noMethod.body.error?.code === -32020, `a tasks/get with no Mcp-Method is the 400 -32020 (${noMethod.status} ${noMethod.body.error?.code})`);
  const wrongMethod = await raw({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tools/list", "mcp-name": tid }, getBody());
  ok(wrongMethod.status === 400 && wrongMethod.body.error?.code === -32020, `an Mcp-Method that is not the body's method is the 400 -32020 (${wrongMethod.status} ${wrongMethod.body.error?.code})`);
  const unserved = await raw({ "mcp-protocol-version": "2099-01-01", "mcp-method": "tasks/get", "mcp-name": tid }, getBody("2099-01-01"));
  ok(unserved.status === 400 && unserved.body.error?.code === -32022 && unserved.body.error?.data?.supported?.includes("2026-07-28"), `an envelope naming an unserved revision is the 400 -32022 (${unserved.status} ${unserved.body.error?.code})`);
  const good = await raw({ "mcp-protocol-version": "2026-07-28", "mcp-method": "tasks/get", "mcp-name": tid }, getBody());
  ok(good.status === 200 && good.body.result?.status === "completed", `the same tasks/get with matching headers is answered (${good.status})`);

  // A 2025-era batch: each tools/call reads the tasks extension its own
  // message declared, as one message on its own does.
  plan = { research: { delayMs: 300, res: jsonRes(200, { report: "batched" }, { "payment-receipt": "" }) } };
  const batchRes = await fetch(`${BASE}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify([
      { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "research", params: { q: "a" } }, _meta: CLIENT_CAPS } },
      { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "research", params: { q: "b" } } } },
    ]),
  });
  const batchText = await batchRes.text();
  let batch = null;
  try { batch = JSON.parse(batchText); } catch { batch = (batchText.split("\n").filter((l) => l.startsWith("data:")).map((l) => JSON.parse(l.slice(5).trim()))).flat(); }
  const [declared, undeclared] = [rpcId - 1, rpcId].map((id) => (Array.isArray(batch) ? batch : [batch]).find((m) => m?.id === id));
  ok(declared?.result?.task?.taskId?.length === 48 || declared?.result?.taskId?.length === 48, `in a 2025-era batch, the call that declared tasks gets a task handle (${JSON.stringify(declared).slice(0, 160)})`);
  ok(undeclared?.result && !undeclared.result.task && undeclared.result.resultType !== "task", `in the same batch, the call that did not declare tasks is answered blocking (${JSON.stringify(undeclared).slice(0, 160)})`);
}

// ------------------------------------- 5c. a large paid result, kept once
// The connector keeps a task's CallToolResult, whose text block repeats its
// structuredContent: kept as written, a clip over half its route's ceiling was
// twice the ceiling and refunded instead of delivered. The record keeps the
// answer once and tasks/get writes the text from it.
{
  const { listRefunds, refundLedgerFlush } = await import("../src/refund-ledger.js");
  const { jobResultCeilingBytes } = await import("../src/job-result-ceiling.js");
  const ceiling = jobResultCeilingBytes("v1-videos");
  const clipOf = (n) => ({ created: 1, model: "m", data: [{ b64_json: "V".repeat(n), media_type: "video/mp4" }] });
  const settleOf = (tx) => Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "eip155:8453", payer: `0x${"9c".repeat(20)}` })).toString("base64");
  const until = async (taskId) => {
    let g = null;
    const done = await waitUntil(async () => {
      g = await rpc("tasks/get", { taskId, _meta: CLIENT_CAPS });
      return g.result?.status !== "working";
    }, { deadlineMs: 30_000, stepMs: 50 });
    return done ? g : null;
  };
  const clip = clipOf(Math.floor(ceiling * 0.75));
  const one = Buffer.byteLength(JSON.stringify(clip));
  ok(one > ceiling / 2 && one < ceiling, `fixture: the clip's answer is between half the ceiling and the ceiling (${one} of ${ceiling})`);
  const tx = `0x${"5a".repeat(32)}`;
  plan = { "v1-videos": { delayMs: 400, res: jsonRes(200, clip, { "payment-response": settleOf(tx) }) } };
  const h = (await callComposite("v1-videos")).result;
  ok(h?.resultType === "task", "a paid clip run is handed back as a task");
  const got = await until(h.taskId);
  ok(got?.result?.status === "completed", `the clip is delivered, not refunded (${got?.result?.status}: ${got?.result?.statusMessage || ""})`);
  const r0 = got?.result?.result;
  ok(r0?.content?.[0]?.type === "text" && r0.content[0].text === JSON.stringify(clip, null, 2), "the task's result is the blocking call's: the text block is the pretty JSON of the answer");
  ok(r0?.structuredContent?.slug === "v1-videos" && r0.structuredContent.result?.data?.[0]?.b64_json?.length === clip.data[0].b64_json.length, "structuredContent carries the whole clip");
  ok(!JSON.stringify(r0 || {}).includes("org.agent402/textOf"), "the stored marker never reaches the wire");
  const file = readFileSync(join(STORE_DIR, `${h.taskId}.json`), "utf8");
  ok(file.length < one + 64 * 1024, `the record keeps the answer once (${file.length} bytes for a ${one}-byte answer)`);
  await refundLedgerFlush();
  ok(!listRefunds({ status: "all", limit: 500 }).some((r) => r.evidence === tx || r.tx === tx), "the charged clip was delivered, so nothing is owed for it");
  // Polls of a large result read under the read budget: polls of one task
  // sent at once share one hold and are all read; a poll the budget cannot
  // hold (another read holds it) is told to retry (503, Retry-After, a
  // JSON-RPC error).
  {
    const { JOB_READ_BUSY_RETRY_SECONDS, jobReadBudget } = await import("../src/job-read-budget.js");
    const body = (id) => JSON.stringify({ jsonrpc: "2.0", id, method: "tasks/get", params: { taskId: h.taskId, _meta: CLIENT_CAPS } });
    const joined0 = jobReadBudget.view().joined;
    const polls = await Promise.all([1, 2, 3, 4].map((i) => fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: body(i) })));
    const st = polls.map((r) => r.status);
    ok(st.every((x) => x === 200) && jobReadBudget.view().joined - joined0 === 3, `four tasks/get of one task at once share one hold and are all read (${st.join(",")}; joined ${jobReadBudget.view().joined - joined0})`);
    for (const r of polls) {
      const j = await r.json();
      ok(j.result?.status === "completed" && j.result.result?.content?.[0]?.text === JSON.stringify(clip, null, 2) && !r.headers.get("content-length"), "each tasks/get delivers the whole result, written in slices");
    }
    const hog = jobReadBudget.take(100_000 * 1024 * 1024);
    const busy = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: body(5) });
    const bj = await busy.json();
    hog?.();
    ok(busy.status === 503 && busy.headers.get("retry-after") === String(JOB_READ_BUSY_RETRY_SECONDS) && bj?.error?.code === -32000 && /Retry after/.test(bj?.error?.message || ""), "a tasks/get the budget cannot hold is a 503 with Retry-After and a JSON-RPC error saying to retry");
    const after = await rpc("tasks/get", { taskId: h.taskId, _meta: CLIENT_CAPS });
    ok(after.result?.status === "completed", "the result stays for the next poll");
    // A task that finished between its size read (working: nothing to hold)
    // and its load: its result is held once read, against the budget and the
    // caller's share, before the answer is sent.
    const raceStore = createTaskStore({ dir: join(TMP, "race"), log: () => {}, chargeOf: () => null });
    const rt = raceStore.create({ slug: "v1-videos" });
    raceStore.complete(rt.taskId, { content: [{ type: "text", text: "R".repeat(2 * 1024 * 1024) }] });
    let raceLoads = 0, heldAtLoad = -1;
    const racing = { ...raceStore, resultBytesHint: () => 0, resultSizeOf: () => 0, get: (tid) => { raceLoads++; heldAtLoad = jobReadBudget.view().heldBytes; return raceStore.get(tid); } };
    const app2 = express();
    app2.use(express.json({ limit: "1mb" }));
    mountMcp(app2, CATALOG, { baseUrl: "http://localhost", isComputePayable: () => false, mppLoopback: stubLoopback, taskStore: racing });
    const server2 = app2.listen(0, "127.0.0.1");
    await new Promise((r) => server2.once("listening", r));
    const opened = [];
    const open0 = jobReadBudget.open;
    jobReadBudget.open = function (hid, who, n) { const e = open0.call(this, hid, who, n); opened.push({ n, keys: e?.keys || null }); return e; };
    try {
      const get2 = () => fetch(`http://127.0.0.1:${server2.address().port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tasks/get", params: { taskId: rt.taskId, _meta: CLIENT_CAPS } }) });
      const held0 = jobReadBudget.view().heldBytes;
      const c = await get2();
      const cj = await c.json();
      ok(c.status === 200 && cj.result?.status === "completed" && heldAtLoad >= held0 + 2 * 1024 * 1024 && opened.at(-1)?.n >= 2 * 1024 * 1024, `a tasks/get whose size read said working, and whose task has finished since, holds the result's size before it reads the record (${opened.at(-1)?.n} bytes)`);
      const keys = opened.at(-1)?.keys || [];
      const hog2 = jobReadBudget.take(100_000 * 1024 * 1024);
      const loads0 = raceLoads;
      const b1 = await get2();
      const bj1 = await b1.json();
      hog2?.();
      ok(b1.status === 503 && b1.headers.get("retry-after") === String(JOB_READ_BUSY_RETRY_SECONDS) && bj1.error?.code === -32000 && !bj1.result && raceLoads === loads0, "with the budget spent, that tasks/get is refused before the record is read: 503 with Retry-After, no result sent");
      const share = jobReadBudget.view().shareBytes;
      const mine = jobReadBudget.open("task:mine", keys, share - 1024 * 1024);
      const busyShare0 = jobReadBudget.view().busyShare;
      const b2 = await get2();
      const bj2 = await b2.json();
      ok(mine && b2.status === 503 && b2.headers.get("retry-after") === String(JOB_READ_BUSY_RETRY_SECONDS) && !bj2.result && jobReadBudget.view().busyShare > busyShare0, `with its caller's share held (${keys.join(" ")}), that tasks/get is refused for its share: 503 with Retry-After`);
      if (mine) jobReadBudget.leave(mine);
    } finally { jobReadBudget.open = open0; server2.close(); }
  }
  // Control: an answer whose one copy is past the ceiling (its route refuses
  // such a clip before settlement, so no receipt) is refused uncharged.
  plan = { "v1-videos": { delayMs: 400, res: jsonRes(200, clipOf(ceiling + 1024)) } };
  const h2 = (await callComposite("v1-videos")).result;
  const got2 = await until(h2.taskId);
  ok(got2?.result?.status === "failed" && !/refund|settled/i.test(got2.result.statusMessage || "") && got2.result.error?.data?.charged === undefined, `control: an answer past the ceiling is refused, uncharged and nothing owed (${got2?.result?.status})`);
}

// ------------------------------------- 5d. connector tasks made together
// Tasks made together are each checked while nothing is reserved; their
// large-result reservations are taken when their routes start. Before, every
// started run reserved, so a burst passed the budget (1929 MB for ten
// v1-videos runs against 1024 MB). Now a run past the budget is refused 503
// at its start, before its handler: it never reaches the upstream, settles
// nothing and is owed nothing; the runs the budget holds run and are delivered.
{
  const C = await import("../src/job-result-ceiling.js");
  const { listRefunds, refundLedgerFlush } = await import("../src/refund-ledger.js");
  await waitUntil(() => C.jobResultReserved() === 0, { deadlineMs: 15_000, stepMs: 50 });
  const want = C.jobResultHeapBytes("v1-videos", { q: "hello" });
  const budget = C.JOB_LARGE_RESULT_BUDGET_DEFAULT_MB * 1048576;
  const fits = Math.floor(budget / want);
  // Every task is made while the first payments are still being verified,
  // and no started run ends before the last one is admitted.
  const route = { verifyMs: 400, refused: 0, upstream: 0, settled: 0 };
  const tx = `0x${"7d".repeat(32)}`;
  const settleOf = Buffer.from(JSON.stringify({ success: true, transaction: tx, network: "eip155:8453", payer: `0x${"9d".repeat(20)}` })).toString("base64");
  plan = { "v1-videos": { route, delayMs: 2000, res: jsonRes(200, { ok: true, slug: "v1-videos" }, { "payment-response": settleOf }) } };
  const N = fits + 3;
  const handles = (await Promise.all(Array.from({ length: N }, () => callComposite("v1-videos")))).map((r) => r.result);
  ok(handles.every((h) => h?.resultType === "task"), `${N} connector tasks made together are all made (${handles.map((h) => h?.resultType || "refused").join(",")})`);
  const finals = [];
  for (const h of handles) {
    let g = null;
    await waitUntil(async () => ((g = await rpc("tasks/get", { taskId: h.taskId, _meta: CLIENT_CAPS })).result?.status !== "working"), { deadlineMs: 30_000, stepMs: 50 });
    finals.push(g?.result);
  }
  const textOf = (t) => t?.result?.content?.[0]?.text || "";
  const refused = finals.filter((t) => /HTTP 503/.test(textOf(t)));
  const delivered = finals.filter((t) => t?.status === "completed" && t.result?.structuredContent?.result?.ok === true);
  ok(route.upstream === fits && route.refused === N - fits && delivered.length === fits && refused.length === N - fits, `only the runs the budget holds start (${route.upstream} started and delivered, ${route.refused} refused at their start, of ${N}; ${fits} fit)`);
  ok(route.settled === fits, `nothing settles for a refused run (${route.settled} settled)`);
  ok(refused.every((t) => !t.payment && t.result?.isError === true && /not charged/.test(textOf(t)) && /nothing ran/.test(textOf(t))), `a refused task says nothing ran and it was not charged (${textOf(refused[0]).slice(0, 140)})`);
  await refundLedgerFlush();
  ok(!listRefunds({ status: "all", limit: 500 }).some((r) => r.evidence === tx || r.tx === tx), "and the refund ledger books nothing for the burst");
  await waitUntil(() => C.jobResultReserved() === 0, { deadlineMs: 15_000, stepMs: 50 });
  ok(C.jobResultReserved() === 0, "control: the runs that started give their reservations back");
  plan = {};
}

// ---------------------------------------------------------------- teardown

server.close();
rmSync(TMP, { recursive: true, force: true });
// --- a task path is only ever built from a real task id ----------------------
//
// CodeQL flagged the record path as built from a user-provided value. Every
// caller did validate first, so it was not exploitable - but the guard lived at
// the callers, which is an invariant kept by hand, and the next caller is the
// one that forgets. It now lives at path construction.
//
// THIS PLANTS A REAL, READABLE RECORD OUTSIDE THE STORE and asks for it by a
// traversing id. A test that only asserts `null` proves nothing here, because
// readJson swallows a failed read and returns null anyway - so an unguarded
// version passes it while genuinely walking out of the directory. The first
// version of this test did exactly that and survived the mutation.
{
  const outer = mkdtempSync(join(tmpdir(), "a402-taskpath-"));
  const dir = join(outer, "store");
  mkdirSync(dir, { recursive: true });
  const planted = { taskId: "f".repeat(48), status: "completed", result: { secret: "should never be readable" }, createdAtMs: Date.now() };
  writeFileSync(join(outer, "planted.json"), JSON.stringify(planted));
  const store = createTaskStore({ dir, log: () => {} });

  // Sanity: the file really is there and really is readable, so a null below
  // means the guard worked and not that the fixture was wrong.
  ok(JSON.parse(readFileSync(join(outer, "planted.json"), "utf8")).taskId === planted.taskId,
    "the planted record outside the store is readable, so the traversal case is real");

  let threw = null, got;
  try { got = store.get("../planted"); } catch (e) { threw = e; }
  ok(threw === null && got === null,
    "a traversing id reads NOTHING - not the planted record, and not an exception either");

  for (const bad of ["../../etc/passwd", "abc/../../../root", "", "/absolute/path", "not-hex-" + "0".repeat(40)]) {
    let t2 = null, g2;
    try { g2 = store.get(bad); } catch (e) { t2 = e; }
    ok(t2 === null && g2 === null, `get(${JSON.stringify(bad.slice(0, 22))}) is a clean null`);
  }
  rmSync(outer, { recursive: true, force: true });
}

// The restart-orphan message scopes "not charged": a Tempo transfer sent before
// the run is recorded as owed (src/tempo-push-debts.js PUSH_EXCEPTION).
{
  const { readFileSync: rf } = await import("node:fs");
  const src = rf(new URL("../src/mcp-tasks.js", import.meta.url), "utf8");
  ok(/ORPHAN_MESSAGE = `[^`]*No charge for it is on our books[^`]*\$\{PUSH_EXCEPTION\}/.test(src) && /ORPHAN_ERROR[^\n]*no charge on our books\$\{PUSH_EXCEPTION\}/.test(src) && /ORPHAN_UNREAD_MESSAGE = `[^`]*\$\{PUSH_EXCEPTION\}/.test(src), "the restart-orphan messages carry the Tempo push exception");
}

// The file store's live count is kept in memory, records go when their life ends
// with no restart, and a full store gives up its oldest failed record first.
{
  let t = Date.now();
  const dir = join(TMP, "known"), st = createTaskStore({ dir, now: () => t, limits: { maxRecords: 4, maxActive: 2 } });
  const made = st.create({ slug: "a" }), other = st.create({ slug: "b" });
  ok(st.activeCount() === 2 && st.atCapacity(), "two working records fill a store of two");
  const reads = st.metaStats();
  for (let i = 0; i < 50; i++) st.atCapacity();
  ok(JSON.stringify(st.metaStats()) === JSON.stringify(reads), "the count reads no file");
  st.fail(made.taskId, { httpStatus: 402 }); st.complete(other.taskId, { httpStatus: 200 });
  ok(st.activeCount() === 0 && !st.atCapacity(), "finished records leave the count");
  const c = st.create({ slug: "c" }), d = st.create({ slug: "d" });
  const e = st.create({ slug: "e" });
  ok(e && st.records() === 4 && st.get(made.taskId) === null && st.get(other.taskId)?.status === "completed" && st.get(c.taskId) && st.get(d.taskId), "past the record bound the oldest failed record gives way, never a finished answer or a running one");
  st.fail(c.taskId, { httpStatus: 504 }); st.cancel(d.taskId);
  // A store full of finished records that may have been charged does not
  // refuse the next run: a record with no answer goes before any answer, and
  // a run still working never goes.
  const f = st.create({ slug: "f" });
  ok(f && st.records() === 4 && st.get(c.taskId) === null && st.get(d.taskId)?.status === "cancelled" && st.get(other.taskId)?.status === "completed" && st.get(e.taskId)?.status === "working", "a full store of finished records gives up its oldest one with no answer, never an answer before it or a working run");
  ok(st.hasRoom() === true && st.records() === 3 && st.get(d.taskId) === null && st.get(other.taskId)?.status === "completed", "room asked for ahead of a run is made the same way");
  {
    // Every record a live run: the one case with no room.
    const busyDir = join(TMP, "all-working"), busy = createTaskStore({ dir: busyDir, now: () => t, limits: { maxRecords: 2, maxActive: 10 } });
    const w1 = busy.create({ slug: "w" }), w2 = busy.create({ slug: "w" });
    ok(busy.create({ slug: "w" }) === null && busy.hasRoom() === false && busy.get(w1.taskId)?.status === "working" && busy.get(w2.taskId)?.status === "working", "a store whose every record is a working run keeps them all and takes no other");
    busy.close();
    // An answer a reader already took goes before an unread one and before a
    // failure that may have been charged.
    const rd = createTaskStore({ dir: join(TMP, "read-first"), now: () => t, limits: { maxRecords: 3 } });
    const a1 = rd.create({ slug: "r" }); t += 10; const a2 = rd.create({ slug: "r" }); t += 10; const a3 = rd.create({ slug: "r" }); t += 10;
    rd.fail(a1.taskId, { httpStatus: 504 }); rd.complete(a2.taskId, { content: [] }); rd.complete(a3.taskId, { content: [] });
    rd.noteRead(a1.taskId); rd.noteRead(a3.taskId);
    const a4 = rd.create({ slug: "r" });
    ok(a4 && rd.get(a3.taskId) === null && rd.get(a2.taskId)?.status === "completed" && rd.get(a1.taskId)?.status === "failed", "an answer already read goes first; an unread answer and a failed run stay, and reading marks only a finished answer");
    rd.close();
    // One caller holding the most finished records gives up its own first.
    const booked = [], sales = new Map();
    const hv = createTaskStore({ dir: join(TMP, "heaviest"), now: () => t, limits: { maxRecords: 6, maxActive: 10 }, chargeOf: async ({ runKey }) => sales.get(runKey) ?? null, onChargedFailure: (x) => booked.push(x) });
    const mk = (caller, paid = false) => { t += 10; const runKey = newRunKey(); const r = hv.create({ slug: "h", caller, runKey }); if (paid) sales.set(runKey, { tx: `0x${"ab".repeat(32)}`, network: "eip155:8453", payer: "0xpayer", priceUsd: 0.5 }); return r; };
    const xs = [mk("X", true), mk("X"), mk("X"), mk("X")], y = mk("Y", true), live = mk("Y");
    for (const r of [...xs, y]) hv.complete(r.taskId, { content: [{ type: "text", text: "answer" }] });
    const z1 = mk("Z");
    ok(z1 && hv.get(xs[0].taskId) === null && xs.slice(1).every((r) => hv.get(r.taskId)?.status === "completed") && hv.get(y.taskId)?.status === "completed" && hv.get(live.taskId)?.status === "working", "past the bound the caller holding the most finished records gives up its oldest; another caller's answer and a working run stay");
    ok(await waitUntil(() => booked.length === 1, { deadlineMs: 3000 }) && booked[0].requestId === `task-${xs[0].taskId}` && booked[0].receipt?.success === true && booked[0].priceUsd === 0.5, `an unread answer that was paid for and gave way is booked for refund review (${JSON.stringify(booked).slice(0, 160)})`);
    hv.complete(z1.taskId, { content: [] });
    const z2 = mk("Z"), z3 = mk("Z");
    ok(z2 && z3 && hv.get(xs[1].taskId) === null && hv.get(xs[2].taskId) === null && hv.get(xs[3].taskId)?.status === "completed" && hv.get(y.taskId)?.status === "completed" && hv.get(z1.taskId)?.status === "completed", "and its next oldest after that, while it still holds the most");
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); // the stub ledger's answers have landed
    ok(booked.length === 1, "an answer with no sale behind it books nothing when it gives way");
    hv.close();
  }
  // A full store of calls that cost nothing never refuses the next caller:
  // the connector's own refusal shape (its status in the JSON-RPC data), a
  // run that ended saying nothing was charged, and a tool's uncharged error.
  for (const [what, end] of [
    ["a connector task's refused payment", (s, id) => s.fail(id, { code: -32043, message: "x", data: { httpStatus: 402, challenges: [] } }, "Payment was required for this call; no payment was claimed.")],
    ["a failed job that says nothing was charged", (s, id) => s.fail(id, { httpStatus: 422, body: {} }, "The call ended with HTTP 422. Nothing was charged.")],
    ["a task whose tool refused its input uncharged", (s, id) => s.complete(id, { isError: true, content: [{ type: "text", text: "Agent402 (x) HTTP 400 - not charged: bad input" }] })],
  ]) {
    const d1 = join(TMP, `full-${what.length}`), full = createTaskStore({ dir: d1, now: () => t, limits: { maxRecords: 3 } });
    const kept = full.create({ slug: "k" });
    full.complete(kept.taskId, { content: [] });
    const ids = [full.create({ slug: "x" }), full.create({ slug: "x" })].map((r) => r.taskId);
    for (const id of ids) end(full, id);
    const next = full.create({ slug: "y" });
    ok(next && full.records() === 3 && full.get(ids[0]) === null && full.get(ids[1]) && full.get(kept.taskId)?.status === "completed", `a store full of ${what} gives up the oldest of them, never an answer`);
    full.close();
  }
  t += st.TTL_MS + 1000;
  ok(st.pruneExpired() === 3 && st.records() === 0 && readdirSync(dir).length === 0, `expired records are removed with no restart (${readdirSync(dir).length} files left)`);
  ok(st.create({ slug: "g" }) !== null, "and a new one is taken");
  st.close();
}

console.log(`\ntest-mcp-tasks: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
