// Job-done notices on the hosted connector's MCP tasks, end to end over HTTP
// /mcp: the real connector (mountMcp) on a server listening on port 0, with
// an injected paid loopback (as scripts/test-mcp-tasks.js does), so the task
// path runs as it does in production without a wallet or an upstream.
//   - _meta["org.agent402/notify-url"] and a notifyEmail tool argument on a
//     task-eligible call: the CreateTaskResult's _meta hands back the secret
//     and says a mail will be sent, never the address;
//   - the tool's input never carries the address;
//   - on completion: one signed POST and one email, naming the task and its status;
//   - a private notify URL or a malformed address is refused before the run;
//   - a canceled task sends nothing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.AGENT402_MCP_TASK_GATE_MS = "100";
process.env.AGENT402_MCP_TASK_POLL_MS = "50";
for (const k of ["AGENT402_MCP_MAX_PER_MIN", "AGENT402_MCP_MAX_PER_HOUR", "AGENT402_MCP_REQ_PER_MIN", "AGENT402_MCP_REQ_PER_HOUR"]) process.env[k] = "1000000";
process.env.X402_INDEX_CRAWL = "off";
process.env.X402_SYNC_ON_START = "false";
import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
import { waitUntil } from "./lib/wait-until.js";

const TMP = mkdtempSync(join(tmpdir(), "a402-mcp-task-notify-"));
process.env.REFUND_DB_DIR = TMP;

const { mountMcp } = await import("../src/mcp-http.js");
const { TASKS_EXTENSION } = await import("../src/mcp-tasks.js");
const { createJobNotices, __setJobNoticesForTest, NOTIFY_META, NOTIFY_RESULT_META } = await import("../src/job-notify.js");
const { verifySignature, SIGNATURE_HEADER } = await import("../src/price-webhooks.js");
const { progressMiddleware, reportHandlerStarted, PROGRESS_HEADER } = await import("../src/job-progress.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const restoreResolver = stubGuardResolver((host, family) => {
  if (family === 6) return [];
  if (host === "hooks.receiver.test") return ["93.184.216.34"];
  if (host === "inside.receiver.test") return ["10.9.8.7"];
  return Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
});
const posts = [], mails = [], logs = [];
let mailCheckMs = 0;
const notices = createJobNotices({
  env: { JOB_NOTIFY: "on" }, signingKey: "connector-test-key",
  send: async (url, init) => { posts.push({ url, ...init }); return { status: 204, body: null }; },
  mailEnabled: async () => { if (mailCheckMs) await sleep(mailCheckMs); return true; },
  sendMail: async (m) => { mails.push(m); return true; },
  log: (...a) => logs.push(a.join(" ")),
});
__setJobNoticesForTest(notices);

const def = (slug, route, price) => ({ route, slug, name: slug, category: "test", price, description: `${slug} test tool`, tags: [slug], discovery: { inputSchema: { properties: { q: { type: "string" } } }, example: { q: "x" } }, handler: async () => ({ ok: true }) });
const CATALOG = { "POST /v1/research": def("research", "POST /v1/research", "$1.00") };
const seen = [];
let delayMs = 400;
let answerStatus = 200;
async function stubLoopback({ def: d, params, signal, progressKey }) {
  seen.push(JSON.stringify(params));
  // A run whose paid handler starts at once (inside the gate window), as the
  // route does once the gate verified the payment, then fails.
  if (answerStatus === "started-fail") {
    const req = { headers: { [PROGRESS_HEADER]: progressKey } };
    progressMiddleware()(req, null, () => {});
    reportHandlerStarted(req);
  }
  await new Promise((resolve, reject) => {
    const t = setTimeout(resolve, delayMs);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
  });
  if (answerStatus === "started-fail") return { status: 502, headers: new Headers({ "content-type": "application/json" }), contentType: "application/json", json: { error: "upstream_failed", charged: false } };
  if (answerStatus === 402) return { status: 402, headers: new Headers({ "content-type": "application/json" }), contentType: "application/json", json: { x402Version: 2, error: "payment_invalid", accepts: [] } };
  return { status: 200, headers: new Headers({ "content-type": "application/json" }), contentType: "application/json", json: { report: "done", slug: d.slug } };
}
const app = express();
app.use(express.json({ limit: "1mb" }));
mountMcp(app, CATALOG, { baseUrl: "http://localhost", isComputePayable: () => false, mppLoopback: stubLoopback, taskStoreDir: join(TMP, "store") });
const server = app.listen(0, "127.0.0.1");
await new Promise((r) => server.once("listening", r));
const BASE = `http://127.0.0.1:${server.address().port}`;
let id = 0;
async function rpc(method, params) {
  const res = await fetch(`${BASE}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const text = await res.text();
  const json = (res.headers.get("content-type") || "").includes("event-stream") ? JSON.parse(text.split("\n").find((l) => l.startsWith("data:")).slice(5)) : JSON.parse(text);
  return { json, text };
}
const CAPS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } };
const ADDR = "reader@inbox.receiver.test";
const call = (meta, params) => rpc("tools/call", { name: "catalog.call", arguments: { slug: "research", params }, _meta: { ...CAPS, ...meta } });
async function untilDone(taskId) {
  let r = null;
  return await waitUntil(async () => { r = await rpc("tasks/get", { taskId, _meta: CAPS }); return r.json.result?.status && r.json.result.status !== "working"; }, { stepMs: 50 }) ? r : null;
}

try {
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });

  // 1. A task with both notices.
  const { json, text } = await call({ [NOTIFY_META]: "https://hooks.receiver.test/tasks" }, { q: "hello", notifyEmail: ADDR });
  const handle = json.result;
  const told = handle?._meta?.[NOTIFY_RESULT_META];
  ok(handle?.resultType === "task" && typeof handle.taskId === "string", "the call runs as a task");
  ok(typeof told?.secret === "string" && told.email === "will-send", "the CreateTaskResult hands back the secret and says a mail will be sent");
  ok(!text.toLowerCase().includes("inbox.receiver.test"), "the address is not in the answer");
  ok(seen.length === 1 && seen[0] === JSON.stringify({ q: "hello" }), `the tool's input never carries the address (${seen[0]})`);
  const done = await untilDone(handle.taskId);
  ok(done?.json.result?.status === "completed" && !done.text.toLowerCase().includes("inbox.receiver.test"), "the task completes and tasks/get never shows the address");
  await waitUntil(() => posts.length >= 1 && mails.length >= 1, { stepMs: 20 });
  const body = posts[0] ? JSON.parse(posts[0].body) : {};
  ok(posts.length === 1 && posts[0].url === "https://hooks.receiver.test/tasks" && body.id === handle.taskId && body.kind === "mcp-task" && body.status === "completed", "one POST names the task and its status");
  ok(posts[0] && verifySignature(told.secret, posts[0].headers[SIGNATURE_HEADER], posts[0].body), "the POST's signature verifies with the handed-back secret");
  ok(mails.length === 1 && mails[0].to === ADDR && mails[0].text.includes(handle.taskId) && /tasks\/get/.test(mails[0].text), "one email names the task and how to fetch its result");
  ok(!notices.has(handle.taskId) && !notices.hasEmail(handle.taskId), "the URL and the address are gone once sent");

  // 2. Refusals before the run.
  const before = seen.length;
  const priv = await call({ [NOTIFY_META]: "https://inside.receiver.test/x" }, { q: "x" });
  ok(priv.json.result?.isError === true && /public https host/.test(priv.json.result.content?.[0]?.text || "") && seen.length === before, "a notify URL resolving to 10.x is refused before the run");
  const badMail = await call({}, { q: "x", notifyEmail: "a@x.test;b@y.test" });
  ok(badMail.json.result?.isError === true && /one email address/.test(badMail.json.result.content?.[0]?.text || "") && !badMail.text.includes("y.test") && seen.length === before, "two addresses are refused before the run, unechoed");

  // 3. A canceled task sends nothing.
  delayMs = 2000;
  const c = await call({ [NOTIFY_META]: "https://hooks.receiver.test/cancel" }, { q: "c", notifyEmail: ADDR });
  await rpc("tasks/cancel", { taskId: c.json.result.taskId, _meta: CAPS });
  await sleep(300);
  ok(posts.length === 1 && mails.length === 1 && !notices.has(c.json.result.taskId) && !notices.hasEmail(c.json.result.taskId), "a canceled task sends nothing and holds nothing");

  // 4. A payment the gate refuses after the window (a slow verify of a forged
  // header): the task ends (failed, or completed carrying the 402 as an error) and nothing is sent, POST or mail.
  delayMs = 400; answerStatus = 402;
  const forged = await call({ [NOTIFY_META]: "https://hooks.receiver.test/forged" }, { q: "f", notifyEmail: "victim@inbox.receiver.test" });
  const fdone = forged.json.result?.taskId ? await untilDone(forged.json.result.taskId) : null;
  await sleep(100);
  ok(["failed", "completed"].includes(fdone?.json.result?.status) && posts.length === 1 && mails.length === 1, `a task the gate refused sends no POST and no mail (${posts.length} posts, ${mails.length} mails)`);
  // 5. The handler started inside the gate window (payment verified), then
  // the run failed after the task was made: its notice and mail are sent.
  answerStatus = "started-fail";
  const p0 = posts.length, m0 = mails.length;
  const sf = await call({ [NOTIFY_META]: "https://hooks.receiver.test/started" }, { q: "s", notifyEmail: "starter@inbox.receiver.test" });
  const sdone = sf.json.result?.taskId ? await untilDone(sf.json.result.taskId) : null;
  await waitUntil(() => posts.length !== p0 && mails.length !== m0, { stepMs: 20 });
  ok(sf.json.result?.resultType === "task" && sdone && posts.length === p0 + 1 && mails.length === m0 + 1 && mails[mails.length - 1].to === "starter@inbox.receiver.test", `a task whose handler started inside the window and then failed sends its notice and its mail (${posts.length - p0} posts, ${mails.length - m0} mails)`);
  answerStatus = 200;
  // 6. A run that ends just after the gate window, while the email's
  // registration is still awaiting the mail path: its notice and its mail
  // are still sent (they are held before the completion path is attached).
  delayMs = 150; mailCheckMs = 400;
  const p1 = posts.length, m1 = mails.length;
  const fastRun = await call({ [NOTIFY_META]: "https://hooks.receiver.test/fast" }, { q: "fast", notifyEmail: "quick@inbox.receiver.test" });
  const fdone2 = fastRun.json.result?.taskId ? await untilDone(fastRun.json.result.taskId) : null;
  await waitUntil(() => posts.length !== p1 && mails.length !== m1, { stepMs: 20 });
  ok(fastRun.json.result?.resultType === "task" && fdone2?.json.result?.status === "completed" && posts.length === p1 + 1 && mails.length === m1 + 1 && mails[mails.length - 1].to === "quick@inbox.receiver.test", `a run that ends while its email registers still sends its notice and its mail (${posts.length - p1} posts, ${mails.length - m1} mails)`);
  ok(!notices.has(fastRun.json.result?.taskId) && !notices.hasEmail(fastRun.json.result?.taskId), "...and holds nothing after");
  delayMs = 400; mailCheckMs = 0;
  ok(logs.every((l) => !l.toLowerCase().includes("receiver.test")), "no notice log names the URL or the address");
} finally {
  await new Promise((r) => server.close(r));
  __setJobNoticesForTest(null);
  restoreResolver();
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
