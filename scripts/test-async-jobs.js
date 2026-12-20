// "Prefer: respond-async" on a slow paid route (src/async-jobs.js), driven end
// to end through the REAL paid server: a stub facilitator counts every verify
// and settle, and a stub image upstream (preloaded over api.openai.com, so a
// test boot can never spend) answers the premium image route with a chosen
// delay or failure. The settle count is the proof:
//   - the 202 settles nothing; the job settles exactly once, and only when the
//     result is ready;
//   - an upstream failure ends the job failed with no settlement;
//   - a refused payment ends the job failed (HTTP 402) with no settlement;
//   - an unpaid request, a fast route, or a call without the header is served
//     exactly as before (no job);
//   - a forged loopback marker is stripped and served synchronously;
//   - the per-client cap refuses a fifth concurrent job before anything runs;
//   - job links are bearer ids: unknown or malformed ids are 404;
//   - the slow route's 402 recommends async (X-Async-Recommended, an `async`
//     block in the JSON body, never in the PAYMENT-REQUIRED header) and its
//     /api/pricing row says so;
//   - a job reports queued, then running with a stage, an estimated progress
//     and an ETA, with Retry-After on every state that is not final;
//   - jobs made together are held to the large-result budget when their
//     routes start: a run past it is refused 503 before its handler, so it
//     never reaches the upstream and settles nothing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { connect } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { generateKeyPairSync } from "node:crypto";
import { verifyReceipt as verifySignedReceipt } from "../client/receipt.js";
import { costsOrStandIn } from "./lib/stand-in-costs.js";
const COSTS = costsOrStandIn("test-async-jobs");

let pass = 0, fail = 0, proc = null, facilitator = null, upstream = null;
const TMP = mkdtempSync(join(tmpdir(), "async-jobs-"));
const serverLog = [];
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return true; await sleep(50); } return cond(); };
setTimeout(() => { console.error("FAIL - timed out"); for (const l of serverLog.slice(-25)) console.error("  server:", l); proc?.kill("SIGKILL"); process.exit(1); }, 120_000).unref();

const BAD_PAYER = "0x" + "ba".repeat(20);

const fac = { verify: 0, settle: 0, verifiedPayers: [], verifyDelayMs: 0 };
facilitator = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
    if (req.url === "/rpc") {
      let rpc = {}; try { rpc = JSON.parse(b || "{}"); } catch { /* ignore */ }
      const balanceOf = rpc.method === "eth_call" && String(rpc.params?.[0]?.data || "").startsWith("0x70a08231");
      return reply({ jsonrpc: "2.0", id: 1, result: balanceOf ? "0x" + (1_000_000_000).toString(16).padStart(64, "0") : "0x0" });
    }
    let p = {}; try { p = JSON.parse(b || "{}"); } catch { /* ignore */ }
    const payer = p.paymentPayload?.payload?.authorization?.from;
    if (req.url === "/verify") { fac.verify++; fac.verifiedPayers.push(String(payer || "").toLowerCase()); return setTimeout(() => reply(payer === BAD_PAYER ? { isValid: false, invalidReason: "insufficient_funds", payer } : { isValid: true, payer }), fac.verifyDelayMs); }
    if (req.url === "/settle") { fac.settle++; return reply({ success: true, transaction: `0x${fac.settle.toString(16).padStart(64, "0")}`, network: "eip155:8453", payer }); }
    reply({});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

const up = { calls: 0, delayMs: 2500, failNext: false };
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
upstream = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    up.calls++;
    const failing = up.failNext; up.failNext = false;
    setTimeout(() => {
      if (res.destroyed) return;
      if (failing) { res.writeHead(500, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ error: { message: "boom" } })); }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: PNG_B64 }], usage: { input_tokens: 1, output_tokens: 1 } }));
    }, up.delayMs);
  });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const UP_PORT = upstream.address().port;

const preload = join(TMP, "openai-stub.mjs");
writeFileSync(preload, `
const STUB = ${JSON.stringify(`http://127.0.0.1:${UP_PORT}`)};
const real = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  let p = null; try { p = typeof url === "string" ? new URL(url) : null; } catch { /* not a URL */ }
  if (p && p.protocol === "https:" && p.hostname === "api.openai.com") return real.call(this, STUB + p.pathname + p.search, init);
  return real.call(this, input, init);
};
`);
// The boot gives up inside the suite's own 120 s timer, killing its child.
const srv = await bootServer({
  stores: "async-jobs", timeoutMs: 110_000, args: ["--import", preload],
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`, PAYMENT_NETWORKS: "base",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
    OPENAI_API_KEY: "sk-test-never-used", OPENROUTER_API_KEY: "",
    // Signed receipts on: a finished job keeps the run's receipt with its result.
    RECEIPT_SIGNING_KEY: Buffer.from(generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" })).toString("base64"), RECEIPT_SIGNING_KEY_ID: "r1-async-jobs", RECEIPT_RETIRED_KEYS: "",
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    AGENT402_TASK_DATA_DIR: join(TMP, "tasks"), REFUND_DB_DIR: TMP, SALES_LEDGER_DB: join(TMP, "sales.db"), HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    AGENT402_MCP_TASK_TTL_MS: "",
    // Room for four premium image runs at once (about 69 MB each), so section 9
    // can make more than that together (src/job-result-ceiling.js).
    JOB_LARGE_RESULT_BUDGET_MB: "300" },
}).catch((e) => { console.error(`FAIL - server did not boot: ${e.message}`); facilitator.close(); upstream.close(); process.exit(1); });
proc = srv.child;
const PORT = srv.port;
const B = srv.url;
const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) serverLog.push(l.slice(0, 400)); };
keep(srv.log());
proc.stdout.on("data", keep); proc.stderr.on("data", keep);

const PATH = "/api/image-gen-premium";
const BODY = JSON.stringify({ prompt: "a red fox in the snow" });
let nonce = 0;
let accepted = null;
const credential = (payer) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: accepted.resource, accepted,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: payer, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x9000 + ++nonce).toString(16).padStart(64, "0") } },
})).toString("base64");
const wallet = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const post = (headers, path = PATH, body = BODY) => fetch(`${B}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
const job = async (url) => (await fetch(`${B}${url}`)).json();

try {

  // Unpaid, with the header: the ordinary 402, no job.
  const r0 = await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.1" });
  ok(r0.status === 402, `an unpaid call with Prefer: respond-async gets the ordinary 402 (got ${r0.status})`);
  const req402 = JSON.parse(Buffer.from(r0.headers.get("payment-required"), "base64").toString("utf8"));
  accepted = (req402.accepts || []).find((a) => a.network === "eip155:8453" && a.scheme === "exact");
  ok(!!accepted, "the route offers exact on Base");
  const adv = r0.headers.get("x-async-recommended") || "";
  ok(/^respond-async; expected-seconds=\d+; max-seconds=\d+$/.test(adv), `the slow route's 402 recommends async in X-Async-Recommended (got "${adv}")`);
  const b0 = await r0.json();
  ok(b0.async?.recommended === true && b0.async?.prefer === "respond-async" && b0.async?.maxSeconds > 0 && Array.isArray(b0.accepts), "the 402 JSON body carries the async block beside the mirrored offer");
  ok(!("async" in req402), "the PAYMENT-REQUIRED header carries no async block (its size is unchanged)");
  const pricing = await (await fetch(`${B}/api/pricing`)).json();
  const row = pricing.endpoints.find((e) => e.slug === "image-gen-premium");
  ok(row?.async?.recommended === true && row.async.expectedSeconds > 0 && row.async.maxSeconds >= row.async.expectedSeconds, `the /api/pricing row says the route is slow (${JSON.stringify(row?.async && { e: row.async.expectedSeconds, m: row.async.maxSeconds })})`);
  const uuidRow = pricing.endpoints.find((e) => e.slug === "uuid");
  ok(uuidRow && !("async" in uuidRow), "a fast route's pricing row has no async block");
  const r0b = await post({ "x-forwarded-for": "10.9.0.1" }, "/api/uuid", "{}");
  ok(!r0b.headers.get("x-async-recommended"), "a fast route's answer carries no X-Async-Recommended");

  // 1. Paid + async: 202 now, settle only when the result is ready.
  const s0 = fac.settle;
  const t0 = Date.now();
  const r1 = await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.2", "payment-signature": credential(wallet(1)) });
  const j1 = await r1.json();
  ok(r1.status === 202 && Date.now() - t0 < up.delayMs && /^[0-9a-f]{48}$/.test(j1.jobId || ""), `a paid call answers 202 with a job id before the run finishes (${r1.status} in ${Date.now() - t0} ms)`);
  ok(r1.headers.get("location") === `/api/jobs/${j1.jobId}` && r1.headers.get("preference-applied") === "respond-async" && j1.status === "working" && ["queued", "running"].includes(j1.state), `the 202 carries Location, Preference-Applied, status working (as before) and state queued (got ${j1.status}/${j1.state})`);
  ok(Number(r1.headers.get("retry-after")) >= 1 && j1.pollIntervalSeconds >= 1, "the 202 carries Retry-After");
  ok(fac.settle === s0, `nothing has settled when the 202 is answered (settles ${fac.settle - s0})`);
  // While the handler runs: running, a stage, an estimated progress, an ETA, Retry-After.
  let live = null, liveRetry = null;
  await waitFor(async () => { const g = await fetch(`${B}${j1.statusUrl}`); const d = await g.json(); if (d.state === "running") { live = d; liveRetry = g.headers.get("retry-after"); return true; } return d.state === "succeeded" || d.state === "failed"; });
  ok(live && live.status === "working" && live.stage && typeof live.progress === "number" && live.progress >= 0 && live.progress < 1 && live.progressEstimated === true, `a running job reports a stage and an estimated progress (${JSON.stringify(live && { stage: live.stage, progress: live.progress, est: live.progressEstimated })})`);
  ok(live && Number.isInteger(live.etaSeconds) && live.expectedSeconds > 0 && live.maxSeconds >= live.expectedSeconds, `a running job reports etaSeconds and the route's expected and max seconds (eta ${live?.etaSeconds})`);
  ok(Number(liveRetry) >= 1 && Number(liveRetry) <= 5, `a running job's GET sets Retry-After (got ${liveRetry})`);
  ok(fac.settle === s0, "nothing settles while the job is running");
  const done1 = await waitFor(async () => ["succeeded", "failed"].includes((await job(j1.statusUrl)).state));
  const g1r = await fetch(`${B}${j1.statusUrl}`);
  const g1 = await g1r.json();
  ok(done1 && g1.state === "succeeded" && g1.status === "completed" && g1.result?.httpStatus === 200 && g1.result?.body && g1.progress === 1, `the job succeeds with the route's 200 answer (state ${g1.state}, status ${g1.status})`);
  ok(!g1r.headers.get("retry-after") && !("pollIntervalSeconds" in g1), "a final job sets no Retry-After");
  ok(fac.settle === s0 + 1, `exactly one settlement, after the result was ready (settles ${fac.settle - s0})`);
  ok(!!g1.result?.headers?.["payment-response"], "the settle receipt is kept with the result");
  {
    const keys = (await (await fetch(`${B}/.well-known/agent402-receipt-key.json`)).json()).keys;
    const v = await verifySignedReceipt(g1.result?.headers?.["agent402-receipt"] || "", { keys, body: typeof g1.result?.body === "object" ? JSON.stringify(g1.result.body) : undefined });
    ok(v.valid && v.record.settlement && v.record.replay === false, `the run's signed receipt is kept with the result and verifies against it (${v.reason})`);
  }
  ok(!("owner" in g1) && !("pid" in g1) && !("payer" in g1), "the job document exposes no owner, process id or payer");
  // The record keeps the run's key (never on the wire) and the replay sends
  // it, and the route books it on the job's sale, so a run a restart cut off
  // is read against its own sale (src/mcp-tasks.js). No payer is recorded.
  {
    const { readFileSync, readdirSync } = await import("node:fs");
    const dir = join(TMP, "tasks", "async-jobs");
    let stored = null;
    try { stored = JSON.parse(readFileSync(join(dir, `${j1.jobId}.json`), "utf8")); } catch { stored = { files: (() => { try { return readdirSync(dir); } catch { return []; } })() }; }
    ok(/^[0-9a-f]{32}$/.test(String(stored?.runKey)) && !("payer" in (stored || {})), `the job record keeps the run's key and no payer (${JSON.stringify(stored?.runKey ?? stored)})`);
    ok(!JSON.stringify(g1).includes(String(stored?.runKey)), "the run's key is not in the job document");
    const { default: Database } = await import("better-sqlite3");
    let row;
    await waitFor(async () => {
      const db = new Database(join(TMP, "sales.db"), { readonly: true });
      try { row = db.prepare("SELECT run_key, payer FROM sales WHERE lower(payer) = lower(?) ORDER BY id DESC LIMIT 1").get(wallet(1)); } catch { row = undefined; } finally { db.close(); }
      return row !== undefined;
    });
    ok(row && row.run_key === stored?.runKey, `the job's sale is booked under the run's key (sale ${JSON.stringify(row?.run_key)}, record ${JSON.stringify(stored?.runKey)})`);
  }
  // A direct call that names a run key without the job's token books none.
  {
    const payer = wallet(14);
    const r = await post({ prefer: "wait=75", "x-forwarded-for": "10.9.0.14", "payment-signature": credential(payer), "x-agent402-async-run": "ab".repeat(16) });
    await r.arrayBuffer();
    const { default: Database } = await import("better-sqlite3");
    let row;
    await waitFor(async () => {
      const db = new Database(join(TMP, "sales.db"), { readonly: true });
      try { row = db.prepare("SELECT run_key FROM sales WHERE lower(payer) = lower(?) ORDER BY id DESC LIMIT 1").get(payer); } catch { row = undefined; } finally { db.close(); }
      return row !== undefined;
    });
    ok(r.status === 200 && row && row.run_key === null, `a direct call's own run-key header is not booked (status ${r.status}, run_key ${JSON.stringify(row?.run_key)})`);
  }

  // 1b. A poller written before the progress fields (waits for status
  // "completed" or "failed", reads only status/result) still finishes.
  {
    const s1b = fac.settle;
    const jo = await (await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.12", "payment-signature": credential(wallet(12)) })).json();
    let last = null;
    const t0b = Date.now();
    while (Date.now() - t0b < 20_000) {
      last = await job(jo.statusUrl);
      if (last.status === "completed" || last.status === "failed") break;
      if (last.status !== "working") break; // the old vocabulary must hold while running
      await sleep(200);
    }
    ok(last?.status === "completed" && last.result?.httpStatus === 200 && last.result?.body, `an old-style poller waiting for status "completed" finishes with the answer (last status ${last?.status})`);
    ok(fac.settle === s1b + 1, "and the job settled exactly once");
  }

  // 1c. The replay carries the caller's User-Agent, so the job's sale books
  // the caller's arrival path (src/sale-path.js), not the replay's own.
  {
    const payer = wallet(13);
    const jc = await (await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.13", "user-agent": "agent402-client/0.8.21", "payment-signature": credential(payer) })).json();
    await waitFor(async () => ["succeeded", "failed"].includes((await job(jc.statusUrl)).state));
    const { default: Database } = await import("better-sqlite3");
    let via;
    await waitFor(async () => {
      const db = new Database(join(TMP, "sales.db"), { readonly: true });
      try { via = db.prepare("SELECT via FROM sales WHERE lower(payer) = lower(?) ORDER BY id DESC LIMIT 1").get(payer)?.via; } finally { db.close(); }
      return via !== undefined;
    });
    ok(via === "agent402-client/0.8.21", `an async job's sale books the caller's path (got ${via})`);
  }

  // 2. Upstream failure: the job fails and nothing settles.
  const s2 = fac.settle; up.failNext = true;
  const j2 = await (await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.3", "payment-signature": credential(wallet(2)) })).json();
  await waitFor(async () => ["succeeded", "failed"].includes((await job(j2.statusUrl)).state));
  const g2 = await job(j2.statusUrl);
  ok(g2.status === "failed" && g2.error?.httpStatus >= 500 && /Nothing was charged\./.test(g2.message || ""), `a failed run ends the job failed and says not charged (error HTTP ${g2.error?.httpStatus})`);
  {
    // A failed run's summary is read from the loopback answer: a body the
    // Tempo push gate rewrote says the transfer is owed, and so does the job.
    const { failedRunSummary } = await import("../src/async-jobs.js");
    const { PUSH_FAILURE_NOTE } = await import("../src/push-refusal-body.js");
    const pushed = failedRunSummary(502, { error: "x", transferClaimed: true, refundOwed: true });
    ok(pushed.includes(PUSH_FAILURE_NOTE) && !/nothing was charged|not charged/i.test(pushed), "a failed run paid with a claimed Tempo transfer says the transfer is owed, never that nothing was charged");
    {
      const { settledFirstFailureBody } = await import("../src/settle-first-body.js");
      const said = ["batch-input-refused", "other"].map((hint) => failedRunSummary(422, JSON.parse(settledFirstFailureBody(JSON.stringify({ error: "x", hint })))));
      ok(said.every((t) => /settled before the call/.test(t) && !/Tempo/.test(t)) && /changed request needs a new payment/.test(said[0]), "a payment settled before the run is described as that, whichever advice follows, never as a Tempo transfer");
    }
    ok(failedRunSummary(502, { error: "x" }) === "The call ended with HTTP 502. Nothing was charged." && /did not run\. Nothing was charged\. The 402 is in error\.body\.$/.test(failedRunSummary(402, {})), "any other failed run, and a refused payment, says nothing was charged in the shared sentence");
    // The Tempo gate's own refusals nest their payment fields under
    // `details` (src/mpp-tempo.js): each shape as the gate writes it.
    const { PUSH_UNCLAIMED_OWED_NOTE, PUSH_UNCLAIMED_NOTE } = await import("../src/push-refusal-body.js");
    const never = (t) => !/nothing was charged|not charged/i.test(t);
    const routeRefused = failedRunSummary(402, { type: "x", status: 402, detail: "d", details: { reason: "method-unsupported", charged: false, transferClaimed: false, refundOwed: true } });
    const finalizeRefused = failedRunSummary(402, { type: "x", status: 402, detail: "d", details: { reason: "finalize", refundOwed: true } });
    const unanswered = failedRunSummary(503, { type: "x", status: 503, detail: "d", details: { reason: "relay", transferClaimed: null, refundOwed: true } });
    ok([routeRefused, finalizeRefused, unanswered].every((t) => t.includes(PUSH_UNCLAIMED_OWED_NOTE) && /repaid after on-chain proof/.test(t) && never(t)), `a refusal that booked an unclaimed transfer (details.refundOwed) says it is owed and how it is repaid (${routeRefused})`);
    const notChecked = failedRunSummary(503, { error: "store did not answer", reason: "replay-store-unavailable", transferClaimed: false });
    const relayDown = failedRunSummary(503, { type: "x", status: 503, detail: "d", details: { reason: "relay-unavailable", transferClaimed: false } });
    ok([notChecked, relayDown].every((t) => t.includes(PUSH_UNCLAIMED_NOTE) && never(t)), `a transfer sent and neither claimed nor booked points at the answer (${relayDown})`);
    const inputRefused = failedRunSummary(400, { error: "Missing required parameter: text", charged: false, transferClaimed: false, payment: "The transfer you sent has not been claimed. Send this request again with a corrected body and the same credential and it pays for that request. Until then it is recorded as owed to the sender." });
    ok(/The transfer you sent has not been claimed/.test(inputRefused) && never(inputRefused), "an input refusal of a push credential carries the gate's own sentence");
    ok(failedRunSummary(503, { error: "x", reason: "replay-store-unavailable", charged: false, transferClaimed: false }) === "The call ended with HTTP 503. Nothing was charged." && /Nothing was charged\./.test(failedRunSummary(402, { type: "x", details: { reason: "replay", charged: false } })), "a refusal that says charged: false with no transfer behind it still says nothing was charged");
    ok(failedRunSummary(500, null) === "The call ended with HTTP 500. Nothing was charged." && failedRunSummary(500, "text") === "The call ended with HTTP 500. Nothing was charged." && /Nothing was charged/.test(failedRunSummary(500, { details: "x" })), "a body that is no object, or whose details is none, reads as before");
  }
  ok(fac.settle === s2, `a failed run settles nothing (settles ${fac.settle - s2})`);
  {
    // 2a. The same failure on a job created through the CDN (its CF-Ray
    // marker): the record reads as the synchronous call through the CDN does,
    // 503 with originalStatus (src/cdn-status-remap.js); nothing settles.
    const s2c = fac.settle; up.failNext = true;
    const jc = await (await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.23", "cf-ray": "8f00000000000003-IAD", "payment-signature": credential(wallet(23)) })).json();
    await waitFor(async () => ["succeeded", "failed"].includes((await job(jc.statusUrl)).state));
    const gc = await job(jc.statusUrl);
    const orig = g2.error?.httpStatus;
    ok([502, 504].includes(orig), `the direct job records the run's own ${orig}`);
    ok(gc.status === "failed" && gc.error?.httpStatus === 503 && gc.error?.originalStatus === orig && gc.error?.body?.originalStatus === orig && gc.error?.headers?.["x-agent402-original-status"] === String(orig),
      `a job made through the CDN records the failed run as 503 with originalStatus ${orig}, as a synchronous call through the CDN reads it (${JSON.stringify(gc.error).slice(0, 220)})`);
    ok(/^The call ended with HTTP 503\. Nothing was charged\./.test(gc.message || "") && fac.settle === s2c, `and says not charged, with nothing settled (${gc.message})`);
    const { responseFromJob } = await import("../client/async-job.js");
    const rebuilt = responseFromJob(gc);
    const rebuiltBody = await rebuilt.json();
    ok(rebuilt.status === 503 && rebuilt.headers.get("x-agent402-original-status") === String(orig) && rebuiltBody.originalStatus === orig, `the client rebuilds that job as the same 503 (${rebuilt.status})`);
  }

  // 2b. An absolute-form request target ("POST http://host/route") matches the
  // route by its path but cannot be replayed to this host: it is refused 400
  // before a job is created, so it never holds a job slot, and nothing runs.
  {
    const raw = (target) => new Promise((resolve, reject) => {
      const sock = connect(PORT, "127.0.0.1");
      let out = "";
      sock.setTimeout(10_000, () => { sock.destroy(); reject(new Error("raw request timed out")); });
      sock.on("data", (c) => { out += c; if (/\r\n\r\n/.test(out) && /content-length: (\d+)/i.test(out)) { const len = Number(out.match(/content-length: (\d+)/i)[1]); if (Buffer.byteLength(out.split("\r\n\r\n").slice(1).join("\r\n\r\n")) >= len) sock.end(); } });
      sock.on("end", () => resolve(out)); sock.on("error", reject);
      sock.write(`POST ${target} HTTP/1.1\r\nHost: 127.0.0.1:${PORT}\r\nContent-Type: application/json\r\nPrefer: respond-async\r\nX-Forwarded-For: 10.9.0.40\r\nPayment-Signature: ${credential(wallet(40))}\r\nContent-Length: ${Buffer.byteLength(BODY)}\r\nConnection: close\r\n\r\n${BODY}`);
    });
    const calls0 = up.calls, verify0 = fac.verify, settle0 = fac.settle;
    const ans = await raw(`http://evil.example${PATH}`);
    const status = Number((ans.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);
    ok(status === 400 && /request_target_not_origin_form/.test(ans), `an absolute-form target is refused 400 before any job is made (got ${status})`);
    await sleep(300);
    ok(up.calls === calls0 && fac.verify === verify0 && fac.settle === settle0, "nothing ran, verified or settled for it");
    // Control: the same raw request with an origin-form target becomes a job.
    const origin = await raw(PATH);
    const okStatus = Number((origin.match(/^HTTP\/1\.1 (\d{3})/) || [])[1]);
    const jobId = (origin.match(/"jobId":"([0-9a-f]{48})"/) || [])[1];
    ok(okStatus === 202 && !!jobId, `control: the same raw request with an origin-form target answers 202 with a job (got ${okStatus})`);
    if (jobId) await waitFor(async () => ["succeeded", "failed"].includes((await job(`/api/jobs/${jobId}`)).state));
  }

  // 3. Refused payment: the job carries the 402, nothing settles.
  const s3 = fac.settle, calls3 = up.calls;
  const j3 = await (await post({ prefer: "respond-async", "x-forwarded-for": "10.9.0.4", "payment-signature": credential(BAD_PAYER) })).json();
  await waitFor(async () => ["succeeded", "failed"].includes((await job(j3.statusUrl)).state));
  const g3 = await job(j3.statusUrl);
  ok(g3.status === "failed" && g3.error?.httpStatus === 402 && /payment was not accepted/i.test(g3.message || ""), `a refused payment ends the job failed with the 402 (error HTTP ${g3.error?.httpStatus})`);
  ok(fac.settle === s3 && up.calls === calls3, "a refused payment settles nothing and never reaches the upstream");

  // 4. Without respond-async, Prefer: wait covering the run budget is served
  // synchronously as before (with neither header the slow route is refused
  // before payment: scripts/test-slow-sync-window.js).
  const s4 = fac.settle;
  const r4 = await post({ prefer: "wait=75", "x-forwarded-for": "10.9.0.5", "payment-signature": credential(wallet(4)) });
  ok(r4.status === 200 && fac.settle === s4 + 1, `with Prefer: wait the call is synchronous and settles once (got ${r4.status})`);

  // 5. A forged loopback marker from outside is stripped: synchronous, no job.
  const s5 = fac.settle;
  const r5 = await post({ prefer: "respond-async", "x-agent402-async-loopback": "f".repeat(48), "x-forwarded-for": "10.9.0.6", "payment-signature": credential(wallet(5)) });
  ok(r5.status === 200 && fac.settle === s5 + 1, `a forged loopback marker gets an ordinary synchronous answer, not a job (got ${r5.status})`);

  // 6. A fast route ignores the header.
  const r6 = await fetch(`${B}/api/uuid`, { method: "POST", headers: { prefer: "respond-async", "content-type": "application/json", "x-forwarded-for": "10.9.0.7" }, body: "{}" });
  ok(r6.status !== 202, `a fast route never answers 202 (got ${r6.status})`);

  // 7. Per-client cap: a fifth concurrent job is refused before anything runs.
  up.delayMs = 4000;
  const ip = "10.9.0.8";
  const firstFour = [];
  for (let i = 0; i < 4; i++) firstFour.push(await post({ prefer: "respond-async", "x-forwarded-for": ip, "payment-signature": credential(wallet(100 + i)) }));
  ok(firstFour.every((r) => r.status === 202), `four concurrent jobs from one client are accepted (${firstFour.map((r) => r.status).join(",")})`);
  const r7 = await post({ prefer: "respond-async", "x-forwarded-for": ip, "payment-signature": credential(wallet(200)) });
  await sleep(300);
  ok(r7.status === 429 && !fac.verifiedPayers.includes(wallet(200).toLowerCase()), `a fifth concurrent job is refused with 429 and its payment is never verified (got ${r7.status})`);
  up.delayMs = 50;

  // 8. Bearer ids.
  ok((await fetch(`${B}/api/jobs/${"0".repeat(48)}`)).status === 404 && (await fetch(`${B}/api/jobs/..%2Fetc`)).status === 404, "unknown and malformed job ids are 404");

  // 9. Jobs made together, each checked while nothing was reserved: when
  // their routes start, the runs past the large-result budget (four here) are
  // refused 503 before their handlers. They never reach the upstream and
  // nothing settles for them; the four the budget holds run and settle.
  const fourJobs = await Promise.all(firstFour.map((r) => r.json()));
  await waitFor(async () => (await Promise.all(fourJobs.map((j) => job(j.statusUrl)))).every((g) => ["succeeded", "failed"].includes(g.state)), 20_000);
  up.delayMs = 1500; fac.verifyDelayMs = 800; // every job is made before any payment is verified
  const s9 = fac.settle, calls9 = up.calls;
  const made9 = await Promise.all(Array.from({ length: 6 }, (_, i) => post({ prefer: "respond-async", "x-forwarded-for": `10.9.1.${i + 1}`, "payment-signature": credential(wallet(300 + i)) })));
  const jobs9 = await Promise.all(made9.map((r) => r.json()));
  ok(made9.every((r) => r.status === 202), `six jobs made together are all made (${made9.map((r) => r.status).join(",")})`);
  await waitFor(async () => (await Promise.all(jobs9.map((j) => job(j.statusUrl)))).every((g) => ["succeeded", "failed"].includes(g.state)), 30_000);
  fac.verifyDelayMs = 0; up.delayMs = 50;
  const finals9 = await Promise.all(jobs9.map((j) => job(j.statusUrl)));
  const ran9 = finals9.filter((g) => g.state === "succeeded");
  const refused9 = finals9.filter((g) => g.status === "failed" && g.error?.httpStatus === 503);
  ok(ran9.length === 4 && refused9.length === 2, `the budget's four run; the other two are refused 503 at their start (${finals9.map((g) => g.error?.httpStatus || g.state).join(",")})`);
  ok(refused9.every((g) => /nothing ran/.test(JSON.stringify(g.error?.body || {})) && /Nothing was charged\./.test(g.message || "")), "a refused run says nothing ran and nothing was charged");
  ok(up.calls - calls9 === 4 && fac.settle - s9 === 4, `only the runs that started reach the upstream and settle (upstream ${up.calls - calls9}, settles ${fac.settle - s9})`);
} finally {
  proc?.kill("SIGKILL"); facilitator?.close(); upstream?.close();
  rmSync(TMP, { recursive: true, force: true });
}
if (fail) for (const l of serverLog.slice(-25)) console.error("  server:", l);
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
