// Job-done notices (src/job-notify.js): one signed POST when an async job or
// an MCP task reaches a final state.
//   - off unless JOB_NOTIFY=on; refused without a signing key;
//   - a URL that is not https, carries credentials, or names a private address
//     (127.0.0.1, 10.x, 169.254.x, or a name resolving to one) is refused
//     before the job is made;
//   - a final transition in the task store sends exactly one POST, signed with
//     the secret handed back at registration; a cancel sends none;
//   - a redirect is never followed (3xx is a failed attempt, retried, then
//     dropped), and the delivery path refuses a loopback target on its own;
//   - the URL is gone once the delivery ends, and once the job's record
//     expires; the job record never holds it;
//   - an async job (Prefer: respond-async + X-Agent402-Notify-Url) answers the
//     secret in its 202 and the notice names the job's final status;
//   - an email notice: one syntax-checked address, never in an answer, a log,
//     the job record or the tool's input; one message on the final state, with
//     the result's link only when completed and why it was sent; the address
//     is gone after the send and on expiry; per-address and per-client send
//     bounds that never refuse the call; a mail that fails never fails the job.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { stubGuardResolver } from "./lib/guard-resolver-stub.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const refusedWith = async (p, status, m) => {
  try { await p; ok(false, `${m} (accepted)`); } catch (e) { ok(e?.statusCode === status, `${m} (got ${e?.statusCode}: ${String(e?.message).slice(0, 120)})`); }
};

const { createJobNotices, notifySecretFor, __setJobNoticesForTest, EVENT_JOB_FINISHED } = await import("../src/job-notify.js");
const { verifySignature, SIGNATURE_HEADER } = await import("../src/price-webhooks.js");
const { createTaskStore } = await import("../src/mcp-tasks.js");
const { createAsyncJobs } = await import("../src/async-jobs.js");

const KEY = "test-signing-key";
const restoreResolver = stubGuardResolver((host, family) => {
  if (family === 6) return [];
  if (host === "hooks.receiver.test") return ["93.184.216.34"];
  if (host === "inside.receiver.test") return ["10.1.2.3"];
  if (host === "meta.receiver.test") return ["169.254.169.254"];
  if (host === "loop.receiver.test") return ["127.0.0.1"];
  return Promise.reject(Object.assign(new Error("not found"), { code: "ENOTFOUND" }));
});

function recorder(status = 200) {
  const calls = [];
  const send = async (url, init) => { calls.push({ url, ...init }); return { status: typeof status === "function" ? status(calls.length) : status, body: null }; };
  return { calls, send };
}

// 1. Switch and key.
{
  const off = createJobNotices({ env: {}, signingKey: KEY });
  await refusedWith(off.validate("https://hooks.receiver.test/done"), 400, "JOB_NOTIFY unset: a notify URL is refused (400), not silently dropped");
  const nokey = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: "" });
  await refusedWith(nokey.validate("https://hooks.receiver.test/done"), 503, "no signing key: a notify URL is refused (503)");
}

// 2. URL rules, with the real address guard.
{
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY });
  ok((await n.validate("https://hooks.receiver.test/done")).url === "https://hooks.receiver.test/done", "a public https URL is accepted");
  for (const [url, why] of [
    ["http://hooks.receiver.test/done", "plain http"],
    ["https://user:pw@hooks.receiver.test/done", "credentials"],
    ["https://127.0.0.1/done", "127.0.0.1"],
    ["https://10.0.0.7/done", "10.x"],
    ["https://169.254.169.254/latest/meta-data", "169.254.x"],
    ["https://[::1]/done", "::1"],
    ["https://inside.receiver.test/done", "a name resolving to 10.x"],
    ["https://meta.receiver.test/done", "a name resolving to 169.254.x"],
    ["https://loop.receiver.test/done", "a name resolving to 127.0.0.1"],
    ["https://nowhere.receiver.test/done", "a name that does not resolve"],
  ]) await refusedWith(n.validate(url), 400, `refused: ${why}`);
  // The refusal is a whole sentence whatever wrote it (price-webhooks'
  // parseTarget words its own without a capital or a period).
  for (const [url, want] of [
    ["http://hooks.receiver.test/done", "The notify URL must be an https URL."],
    ["https://user:pw@hooks.receiver.test/done", "The notify URL must not carry credentials (user:pass@host); authenticate the delivery by its signature."],
    ["", "The notify URL is required: the https URL that receives the signed POST."],
  ]) {
    let msg = null;
    try { await n.validate(url); } catch (e) { msg = e.message; }
    ok(msg === want, `refusal sentence for ${JSON.stringify(url)}: ${JSON.stringify(msg)}`);
  }
}

// 3. One signed POST on a final state; the URL is then gone.
{
  const rec = recorder(200);
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: rec.send });
  const id = "a".repeat(48);
  const target = await n.validate("https://hooks.receiver.test/done");
  const told = n.register(id, target, { kind: "job", statusUrl: `/api/jobs/${id}`, ttlMs: 60_000 });
  n.admit(id);
  ok(told.secret === notifySecretFor(KEY, id) && told.signature.header === SIGNATURE_HEADER, "registration hands back the signing secret and header");
  const outcome = await n.finished(id, "completed");
  const again = await n.finished(id, "completed");
  ok(outcome === "sent" && again === "none" && rec.calls.length === 1, `exactly one POST for the final state (${rec.calls.length})`);
  const c = rec.calls[0];
  const body = JSON.parse(c.body);
  ok(c.method === "POST" && c.url === "https://hooks.receiver.test/done" && body.event === EVENT_JOB_FINISHED && body.id === id && body.status === "completed" && !("result" in body), "the notice names the job and its status, never its result");
  ok(verifySignature(told.secret, c.headers[SIGNATURE_HEADER], c.body), "the signature verifies with the handed-back secret");
  ok(!verifySignature(notifySecretFor(KEY, "b".repeat(48)), c.headers[SIGNATURE_HEADER], c.body), "another job's secret does not verify it");
  ok(!n.has(id), "the URL is gone once the notice is sent");
}

// 4. Redirects are not followed; retries are bounded; the URL is then gone.
{
  const rec = recorder(() => 302);
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: rec.send, retryDelaysMs: [5, 5, 5], setTimer: (f, ms) => setTimeout(f, ms), log: () => {} });
  const id = "c".repeat(48);
  n.register(id, await n.validate("https://hooks.receiver.test/done"), { ttlMs: 60_000 });
  n.admit(id);
  const outcome = await n.finished(id, "failed");
  ok(outcome === "dropped" && rec.calls.length === 4 && rec.calls.every((x) => x.url === "https://hooks.receiver.test/done"), `a 302 is a failed attempt: four tries to the registered URL only, then dropped (${rec.calls.length})`);
  ok(!n.has(id), "the URL is gone once the notice is dropped");
  const gone = recorder(410);
  const n2 = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: gone.send, retryDelaysMs: [5, 5, 5], setTimer: (f, ms) => setTimeout(f, ms) });
  n2.register(id, await n2.validate("https://hooks.receiver.test/done"), { ttlMs: 60_000 });
  n2.admit(id);
  ok((await n2.finished(id, "failed")) === "gone" && gone.calls.length === 1, "a 410 ends the delivery after one attempt");
}

// 5. The real delivery path refuses a loopback target and follows no redirect.
{
  let hits = 0;
  const local = createServer((req, res) => { hits++; res.writeHead(302, { Location: "http://127.0.0.1:1/" }); res.end(); });
  await new Promise((r) => local.listen(0, "127.0.0.1", r));
  const port = local.address().port;
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, retryDelaysMs: [5], setTimer: (f, ms) => setTimeout(f, ms), log: () => {} });
  const id = "d".repeat(48);
  // Registered without validate (as if the name later moved to 127.0.0.1): the send path checks again.
  n.register(id, { url: `https://loop.receiver.test:${port}/done`, host: "loop.receiver.test" }, { ttlMs: 60_000 });
  n.admit(id);
  const outcome = await n.finished(id, "completed");
  n.register(id, { url: `http://127.0.0.1:${port}/done`, host: "127.0.0.1" }, { ttlMs: 60_000 });
  n.admit(id);
  const outcome2 = await n.finished(id, "completed");
  await new Promise((r) => local.close(r));
  ok(outcome === "dropped" && outcome2 === "dropped" && hits === 0, `the delivery path sends nothing to a loopback address, by name or literal (hits ${hits})`);
  const guard = readFileSync(new URL("../src/tools/fetch-guard.js", import.meta.url), "utf8");
  const probe = guard.slice(guard.indexOf("export async function probePublicUrl"), guard.indexOf("export async function probePublicUrl") + 1200);
  ok(/redirect: "manual"/.test(probe) && /dispatcher: ssrfDispatcher/.test(probe), "the delivery fetch follows no redirect and re-checks the address at connect");
}

// 6. Expiry: the URL goes with the job's record.
{
  let t = 1_000_000;
  const rec = recorder(200);
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: rec.send, now: () => t });
  const id = "e".repeat(48);
  n.register(id, await n.validate("https://hooks.receiver.test/done"), { ttlMs: 60_000 });
  ok(n.has(id), "held while the job lives");
  t += 60_001;
  ok(!n.has(id) && n.size() === 0, "gone once the job's record has expired");
  ok((await n.finished(id, "completed")) === "none" && rec.calls.length === 0, "nothing is sent for an expired job");
}

// 7. The task store sends on a final transition, never on a cancel, and never keeps the URL.
{
  const dir = mkdtempSync(join(tmpdir(), "job-notify-store-"));
  const rec = recorder(200);
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: rec.send });
  __setJobNoticesForTest(n);
  try {
    const store = createTaskStore({ dir, log: () => {}, label: "job-notify-test" });
    const a = await store.create({ slug: "report" });
    n.register(a.taskId, await n.validate("https://hooks.receiver.test/a"), { ttlMs: store.TTL_MS });
    n.admit(a.taskId);
    await store.complete(a.taskId, { content: [] });
    await new Promise((r) => setTimeout(r, 20));
    ok(rec.calls.length === 1 && JSON.parse(rec.calls[0].body).status === "completed", "a completed task sends one notice");
    const b = await store.create({ slug: "report" });
    n.register(b.taskId, await n.validate("https://hooks.receiver.test/b"), { ttlMs: store.TTL_MS });
    await store.cancel(b.taskId);
    await store.fail(b.taskId, { code: -1, message: "x" }, "x");
    await new Promise((r) => setTimeout(r, 20));
    ok(rec.calls.length === 1 && !n.has(b.taskId), "a canceled task sends nothing and its URL is gone");
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(dir, f), "utf8"));
    ok(files.length === 2 && files.every((s) => !s.includes("receiver.test")), "no task record holds the notify URL");
  } finally { __setJobNoticesForTest(null); rmSync(dir, { recursive: true, force: true }); }
}

// 8. An async job: the header, the 202, the notice.
{
  const dir = mkdtempSync(join(tmpdir(), "job-notify-jobs-"));
  const rec = recorder(200);
  const n = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: rec.send });
  __setJobNoticesForTest(n);
  const store = createTaskStore({ dir, log: () => {}, label: "job-notify-jobs" });
  const app = express();
  app.use(express.json());
  let port = 0;
  const jobs = createAsyncJobs({ port: () => port, asyncRouteOf: (req) => (req.path === "/slow" ? { slug: "slow-tool", price: "$0.01" } : null), store, notices: n, log: () => {} });
  app.use(jobs.middleware);
  app.post("/slow", (req, res) => setTimeout(() => res.json({ done: true }), 30));
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  port = server.address().port;
  try {
    const post = (headers) => fetch(`http://127.0.0.1:${port}/slow`, { method: "POST", headers: { "Content-Type": "application/json", Prefer: "respond-async", "X-Pow-Solution": "x", ...headers }, body: "{}" });
    const bad = await post({ "X-Agent402-Notify-Url": "https://10.0.0.1/hook" });
    const badBody = await bad.json();
    ok(bad.status === 400 && badBody.error === "notify_url_refused" && readdirSync(dir).filter((f) => f.endsWith(".json")).length === 0, `a private notify URL is a 400 and no job is made (HTTP ${bad.status})`);
    // Every refusal is one sentence joined to the next: capitalized, ending
    // in a period before "Nothing was charged." (the parseTarget wording too).
    for (const [url, sentence] of [
      ["http://hooks.receiver.test/jobs", "The X-Agent402-Notify-Url header must be an https URL."],
      ["not a url", "The X-Agent402-Notify-Url header is not a valid URL."],
    ]) {
      const rr = await post({ "X-Agent402-Notify-Url": url });
      const rb = await rr.json();
      ok(rr.status === 400 && String(rb.hint || "").startsWith(`${sentence} Nothing was charged.`), `a refused notify URL reads as sentences: ${JSON.stringify(String(rb.hint || "").slice(0, 120))}`);
    }
    const r = await post({ "X-Agent402-Notify-Url": "https://hooks.receiver.test/jobs" });
    const j = await r.json();
    ok(r.status === 202 && j.notify?.secret === notifySecretFor(KEY, j.jobId), `the 202 hands back the notice's secret (HTTP ${r.status})`);
    await waitUntil(() => rec.calls.length > 0, { stepMs: 20 });
    const body = rec.calls[0] ? JSON.parse(rec.calls[0].body) : {};
    ok(rec.calls.length === 1 && body.id === j.jobId && body.status === "completed" && body.statusUrl === `/api/jobs/${j.jobId}` && verifySignature(j.notify.secret, rec.calls[0].headers[SIGNATURE_HEADER], rec.calls[0].body), "the job's notice is sent once, signed, naming its status link");
    const plain = await post({});
    const pj = await plain.json();
    ok(plain.status === 202 && !("notify" in pj), "a job without the header has no notice");
  } finally { await new Promise((r) => server.close(r)); __setJobNoticesForTest(null); rmSync(dir, { recursive: true, force: true }); }
}

// 9. Email notices.
{
  const ADDR = "someone@inbox.receiver.test";
  const logs = [];
  const realLog = console.log, realErr = console.error, realWarn = console.warn;
  const capture = (...a) => logs.push(a.map(String).join(" "));
  const mails = [];
  const mk = (o = {}) => createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, mailEnabled: async () => true, sendMail: async (m) => { mails.push(m); return true; }, log: capture, ...o });
  const n = mk();
  const acct = { accountEmail: ADDR };
  for (const [raw, why] of [["a@x.test,b@y.test", "two addresses"], ["not an address", "no @"], ["a@b", "no domain dot"], [{ toString() { return ADDR; } }, "not a string"], ["x".repeat(250) + "@inbox.test", "too long"]]) {
    let status = 0; try { n.validateEmail(raw, "notifyEmail", acct); } catch (e) { status = e.statusCode; }
    ok(status === 400, `an address refused: ${why}`);
  }
  let offStatus = 0; try { createJobNotices({ env: {}, signingKey: KEY }).validateEmail(ADDR, "notifyEmail", acct); } catch (e) { offStatus = e.statusCode; }
  ok(offStatus === 400, "JOB_NOTIFY unset: an address is refused (400)");
  // Only the proven address: the email on the credits balance paying the call.
  const refusedText = (raw, o) => { try { n.validateEmail(raw, "notifyEmail", o); return null; } catch (e) { return { status: e.statusCode, text: e.message }; } };
  const noAcct = refusedText(ADDR, {});
  ok(noAcct?.status === 400 && /card-credits balance that pays this call/.test(noAcct.text) && !noAcct.text.includes("receiver.test"), "no proven address (a wallet, proof of work, a task): a typed address is refused, unechoed");
  const other = refusedText("stranger@elsewhere.test", acct);
  ok(other?.status === 400 && !other.text.includes("elsewhere.test") && !other.text.includes("receiver.test"), "a typed address that is not the balance's own is refused, naming neither address");
  ok(refusedText(true, {})?.status === 400, "true with no proven address is refused");
  ok(n.validateEmail(true, "notifyEmail", acct) === ADDR && n.validateEmail("account", "X-Agent402-Notify-Email header", acct) === ADDR && n.validateEmail(" TRUE ", "h", acct) === ADDR, "true (or \"account\") asks for the balance's own address");
  ok(n.validateEmail("Someone@Inbox.Receiver.test", "notifyEmail", acct) === ADDR, "the balance's own address, typed in any case, is accepted");
  const id = "f".repeat(48);
  const told = await n.registerEmail(id, n.validateEmail(` ${ADDR.toUpperCase()} `, "notifyEmail", acct), { kind: "job", statusUrl: `/api/jobs/${id}`, ttlMs: 60_000, client: "198.51.100.7" });
  ok(told.email === "will-send" && !JSON.stringify(told).toLowerCase().includes(ADDR), "registration says a mail will be sent and never echoes the address");
  n.admit(id);
  ok((await n.finishedMail(id, "completed")) === "sent" && (await n.finishedMail(id, "completed")) === "none" && mails.length === 1, `one message on the final state (${mails.length})`);
  const m = mails[0];
  ok(m.to === ADDR && m.text.includes(id) && m.text.includes("completed") && m.text.includes(`https://agent402.tools/api/jobs/${id}`) && /asked to be told at this address/.test(m.text), "the message names the job, its status, its result link and why it was sent");
  ok(!n.hasEmail(id), "the address is gone once the message is sent");
  const id2 = "1".repeat(48);
  await n.registerEmail(id2, ADDR, { kind: "mcp-task", ttlMs: 60_000, client: "198.51.100.8" });
  n.admit(id2);
  await n.finishedMail(id2, "failed");
  ok(!/Its result/.test(mails[1].text) && !mails[1].text.includes("/api/jobs/") && /tasks\/get/.test(mails[1].text), "a failed task's message carries no result link");

  // Expiry.
  let t = 5_000_000;
  const ne = mk({ now: () => t });
  const id3 = "2".repeat(48);
  await ne.registerEmail(id3, ADDR, { ttlMs: 60_000, client: "198.51.100.9" });
  t += 60_001;
  const before = mails.length;
  ok(!ne.hasEmail(id3) && (await ne.finishedMail(id3, "completed")) === "none" && mails.length === before, "the address is gone once the job's record expires, and nothing is sent");

  // Send bounds: never a refusal, only no mail.
  const nl = mk();
  const outs = [];
  // A run the gate refuses (a forged payment header) is never admitted: it
  // spends none of the address's or the client's bound.
  const ng = mk();
  for (let i = 0; i < 4; i++) {
    const fid = `${i}`.padStart(48, "e");
    await ng.registerEmail(fid, ADDR, { ttlMs: 60_000, client: "203.0.113.90" });
    ok((await ng.finishedMail(fid, "failed")) === "unadmitted", `forged run ${i + 1} is unadmitted and sends nothing`);
  }
  const realId = "f".repeat(48);
  const realTold = (await ng.registerEmail(realId, ADDR, { ttlMs: 60_000, client: "203.0.113.90" })).email;
  ng.admit(realId);
  const mailsBefore = mails.length;
  ok(realTold === "will-send" && ng.hasEmail(realId) && (await ng.finishedMail(realId, "completed")) === "sent" && mails.length === mailsBefore + 1, `after four refused runs naming the address, its owner's admitted run is still mailed (${realTold})`);
  // Three runs naming one address register before any is admitted: the bound
  // is held at admission, so only two are kept.
  const nr = mk();
  const rids = [0, 1, 2].map((i) => `${i}`.padStart(48, "d"));
  for (const rid of rids) await nr.registerEmail(rid, ADDR, { ttlMs: 60_000, client: "203.0.113.91" });
  for (const rid of rids) nr.admit(rid);
  ok(rids.filter((rid) => nr.hasEmail(rid)).length === 2, `registered together, admitted together: two emails are kept (${rids.filter((rid) => nr.hasEmail(rid)).length})`);
  const regAdmit = async (n, rid, to, client) => { const out = (await n.registerEmail(rid, to, { ttlMs: 60_000, client })).email; n.admit(rid); return out === "will-send" && n.hasEmail(rid) ? "will-send" : "not-sent"; };
  for (let i = 0; i < 3; i++) outs.push(await regAdmit(nl, `${i}`.padStart(48, "3"), ADDR, `203.0.113.${i}`));
  ok(outs.join(",") === "will-send,will-send,not-sent", `per address: two admitted an hour, the third is not sent (${outs})`);
  const outsC = [];
  for (let i = 0; i < 11; i++) outsC.push(await regAdmit(nl, `${i}`.padStart(48, "4"), `p${i}@inbox.receiver.test`, "203.0.113.200"));
  ok(outsC.slice(0, 10).every((x) => x === "will-send") && outsC[10] === "not-sent", "per client: ten an hour, the eleventh is not sent");
  const noMail = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, mailEnabled: async () => false });
  ok((await noMail.registerEmail("5".repeat(48), ADDR, { ttlMs: 60_000 })).email === "not-sent", "with no mail path the call goes on and says no mail is sent");

  // A mail that fails never fails the job; the address is in no log or record.
  const dir = mkdtempSync(join(tmpdir(), "job-notify-mail-"));
  let tries = 0;
  const nf = mk({ sendMail: async () => { tries++; throw new Error(`provider refused ${ADDR}`); }, mailRetryDelaysMs: [5], setTimer: (f, ms) => setTimeout(f, ms) });
  __setJobNoticesForTest(nf);
  console.log = capture; console.error = capture; console.warn = capture;
  try {
    const store = createTaskStore({ dir, log: capture, label: "job-notify-mail" });
    const a = await store.create({ slug: "report" });
    await nf.registerEmail(a.taskId, ADDR, { ttlMs: store.TTL_MS, client: "192.0.2.1" });
    nf.admit(a.taskId);
    const done = await store.complete(a.taskId, { content: [{ type: "text", text: "the result" }] });
    await waitUntil(() => !nf.hasEmail(a.taskId), { stepMs: 10 });
    const recd = await store.get(a.taskId);
    ok(done === true && recd?.status === "completed" && tries === 2 && !nf.hasEmail(a.taskId), `a failing mail (two tries) leaves the job completed and the address gone (tries ${tries})`);
    const files = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => readFileSync(join(dir, f), "utf8"));
    ok(files.every((x) => !x.toLowerCase().includes("inbox.receiver.test")), "no task record holds the address");

    // The async job: the body field is taken out of the tool's input.
    const jdir = mkdtempSync(join(tmpdir(), "job-notify-mail-jobs-"));
    const sent = [];
    const nj = mk({ sendMail: async (msg) => { sent.push(msg); return true; } });
    __setJobNoticesForTest(nj);
    const jstore = createTaskStore({ dir: jdir, log: capture, label: "job-notify-mail-jobs" });
    const app = express();
    app.use(express.json());
    let port = 0;
    const seen = [];
    // A credits key stands for its balance; its checkout email is the proven address.
    const KEYS = { [`a402_ck_${"a".repeat(40)}`]: ADDR, [`a402_ck_${"b".repeat(40)}`]: ADDR.replace("someone", "other") };
    const keyOf = (req) => (/^Bearer (a402_\S+)$/.exec(String(req.headers.authorization || "")) || [])[1];
    const jobs = createAsyncJobs({ port: () => port, asyncRouteOf: (req) => (req.path === "/slow" ? { slug: "slow-tool", price: "$0.01" } : null), store: jstore, notices: nj, log: capture, accountEmailOf: async (req) => KEYS[keyOf(req)] || null });
    app.use(jobs.middleware);
    app.post("/slow", (req, res) => { seen.push(JSON.stringify(req.body)); setTimeout(() => res.json({ done: true }), 20); });
    const server = await new Promise((r) => { const sv = app.listen(0, "127.0.0.1", () => r(sv)); });
    port = server.address().port;
    try {
      const [K1, K2] = Object.keys(KEYS);
      const post = (body, headers = {}) => fetch(`http://127.0.0.1:${port}/slow`, { method: "POST", headers: { "Content-Type": "application/json", Prefer: "respond-async", Authorization: `Bearer ${K1}`, ...headers }, body: JSON.stringify(body) });
      const badMail = await post({ q: 1, notifyEmail: "a@x.test, b@y.test" });
      ok(badMail.status === 400 && !(await badMail.text()).includes("y.test"), `two addresses are a 400 that does not echo them (HTTP ${badMail.status})`);
      const seenBefore = seen.length;
      const powMail = await fetch(`http://127.0.0.1:${port}/slow`, { method: "POST", headers: { "Content-Type": "application/json", Prefer: "respond-async", "X-Pow-Solution": "x" }, body: JSON.stringify({ q: 1, notifyEmail: "stranger@elsewhere.test" }) });
      const powText = await powMail.text();
      ok(powMail.status === 400 && /notify_email_refused/.test(powText) && !powText.includes("elsewhere.test"), `a call not paid by a credits key cannot name an address: a 400 before any job (HTTP ${powMail.status})`);
      const strangerMail = await post({ q: 1, notifyEmail: "stranger@elsewhere.test" });
      const strangerText = await strangerMail.text();
      ok(strangerMail.status === 400 && !strangerText.includes("elsewhere.test") && !strangerText.includes("receiver.test"), "a credits key naming another address is refused, naming neither");
      await new Promise((res) => setTimeout(res, 60));
      ok(seen.length === seenBefore && sent.length === 0, "a refused email request runs nothing and mails nobody");
      const r = await post({ q: 1, notifyEmail: true });
      const text = await r.text();
      const j = JSON.parse(text);
      ok(r.status === 202 && j.notify?.email === "will-send" && !text.toLowerCase().includes("inbox.receiver.test"), "the 202 says a mail will be sent and never shows the address");
      await waitUntil(() => sent.length > 0, { stepMs: 20 });
      ok(sent.length === 1 && sent[0].to === ADDR && sent[0].text.includes(j.jobId), "the job's message is sent once to the address");
      ok(seen.length === 1 && seen[0] === JSON.stringify({ q: 1 }), `the tool's input never carries the address (${seen[0]})`);
      const status = await (await fetch(`http://127.0.0.1:${port}/api/jobs/${j.jobId}`)).text().catch(() => "");
      ok(!status.toLowerCase().includes("inbox.receiver.test"), "the job's status answer never shows the address");
      const r2 = await post({ q: 2 }, { Authorization: `Bearer ${K2}`, "X-Agent402-Notify-Email": "account" });
      ok(r2.status === 202 && (await r2.json()).notify?.email === "will-send", "the header form is accepted too");
      await waitUntil(() => sent.length > 1, { stepMs: 20 });
      ok(sent.length === 2 && sent[1].to === KEYS[K2], "the header form mails that key's own balance address");
    } finally { await new Promise((r) => server.close(r)); rmSync(jdir, { recursive: true, force: true }); }
  } finally {
    console.log = realLog; console.error = realErr; console.warn = realWarn;
    __setJobNoticesForTest(null); rmSync(dir, { recursive: true, force: true });
  }
  ok(logs.length > 0 && logs.every((l) => !l.toLowerCase().includes("receiver.test")), `no log line names the address (${logs.length} lines read)`);
}

// 10. Only a run that passed its gate is told about; the per-client bound
// reads an IPv6 client by its /64; the stop link; the counters last a day.
{
  const { createJobNotifyStops, __setJobNotifyStopsForTest, stopTokenFor, stopMacFor, stopLinkParts, STOP_PATH } = await import("../src/job-notify-stops.js");
  const { progressMiddleware, reportHandlerStarted } = await import("../src/job-progress.js");
  const ADDR = "victim@inbox.receiver.test";
  const mails = [];
  const hooks = recorder(200);
  const mk = (o = {}) => createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: KEY, send: hooks.send, mailEnabled: async () => true, sendMail: async (m) => { mails.push(m); return true; }, log: () => {}, ...o });

  // A job the gate refuses (a forged or undecodable payment header): its
  // loopback answers 402 and nothing is sent, mail or POST.
  const dir = mkdtempSync(join(tmpdir(), "job-notify-gate-"));
  const n = mk();
  __setJobNoticesForTest(n);
  const store = createTaskStore({ dir, log: () => {}, label: "job-notify-gate" });
  const app = express();
  app.set("trust proxy", true);
  app.use(express.json());
  app.use(progressMiddleware());
  let port = 0;
  // Each credits key stands for a balance whose checkout email is the proven address.
  const acctOf = (req) => { const m = /^Bearer a402_ck_(\S+)$/.exec(String(req.headers.authorization || "")); return m ? `${m[1].replace(/x+$/, "")}@inbox.receiver.test` : null; };
  const keyFor = (local) => `a402_ck_${local}${"x".repeat(40)}`;
  const jobs = createAsyncJobs({ port: () => port, asyncRouteOf: (req) => (/^\/(refused|ran-failed)$/.test(req.path) ? { slug: "slow-tool", price: "$0.01" } : null), store, notices: n, log: () => {}, accountEmailOf: async (req) => acctOf(req) });
  app.use(jobs.middleware);
  app.post("/refused", (req, res) => res.status(402).json({ error: "payment_invalid" }));
  // The gate passed (the handler started), then the run failed.
  app.post("/ran-failed", (req, res) => { reportHandlerStarted(req); setTimeout(() => res.status(502).json({ error: "upstream" }), 10); });
  const server = await new Promise((r) => { const sv = app.listen(0, "127.0.0.1", () => r(sv)); });
  port = server.address().port;
  const post = (path, body, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Prefer: "respond-async", "X-Pow-Solution": "bogus", ...headers }, body: JSON.stringify(body) });
  const waitDone = async (id) => { await waitUntil(async () => { const j = await (await fetch(`http://127.0.0.1:${port}/api/jobs/${id}`).catch(() => null))?.json?.().catch(() => null); return !j || j.status !== "working"; }, { stepMs: 20 }); await new Promise((r) => setTimeout(r, 30)); };
  app.get("/api/jobs/:id", jobs.statusHandler);
  try {
    let accepted = 0;
    for (let i = 0; i < 6; i++) {
      const r = await post("/refused", { notifyEmail: true }, { Authorization: `Bearer ${keyFor(`v${i}`)}`, "X-Agent402-Notify-Url": "https://hooks.receiver.test/forged", "X-Forwarded-For": `2001:db8:1:2::${i + 1}` });
      const j = await r.json();
      if (r.status === 202 && j.notify?.email === "will-send") accepted++;
      await waitDone(j.jobId);
    }
    ok(accepted >= 1 && mails.length === 0 && hooks.calls.length === 0, `a job the gate refused sends no mail and no POST (${mails.length} mails, ${hooks.calls.length} posts, ${accepted} held)`);
    // One /64 is one client: the eleventh address from it within the hour is not held.
    const nc = mk();
    const outs = [];
    for (let i = 0; i < 11; i++) { const rid = `${i}`.padStart(48, "7"); const out = (await nc.registerEmail(rid, `q${i}@inbox.receiver.test`, { ttlMs: 60_000, client: `2001:db8:5:6::${(i + 1).toString(16)}` })).email; nc.admit(rid); outs.push(out === "will-send" && nc.hasEmail(rid) ? "will-send" : "not-sent"); }
    ok(outs.slice(0, 10).every((x) => x === "will-send") && outs[10] === "not-sent", `the per-client bound counts an IPv6 /64 as one client (${outs.filter((x) => x === "not-sent").length} not sent)`);
    // The gate passed and the run failed: the mail is sent.
    const r = await post("/ran-failed", { notifyEmail: ADDR }, { Authorization: `Bearer ${keyFor("victim")}`, "X-Forwarded-For": "198.51.100.40" });
    const j = await r.json();
    await waitDone(j.jobId);
    await waitUntil(() => mails.length > 0, { stepMs: 20 });
    ok(r.status === 202 && mails.length === 1 && mails[0].to === ADDR && /status: failed/.test(mails[0].text), `a run whose handler started and then failed is mailed (${mails.length})`);
  } finally { await new Promise((r) => server.close(r)); __setJobNoticesForTest(null); rmSync(dir, { recursive: true, force: true }); }

  // The stop link: in the text and the List-Unsubscribe header, keyed on the
  // address and signed; once followed no mail goes to that address; a list
  // that cannot be read sends nothing; a made-up or unsigned token writes
  // nothing.
  const rowsLog = { puts: 0, gets: 0 };
  const memRows = new Map();
  const rows = { backend: "memory", async get(t) { rowsLog.gets++; return memRows.has(t); }, async put(t, at) { rowsLog.puts++; memRows.set(t, at); return true; } };
  const stops = createJobNotifyStops({ rows, signingKey: KEY, log: () => {} });
  __setJobNotifyStopsForTest(stops);
  try {
    const m0 = mails[0];
    const { t: token, s: sig } = stopLinkParts(KEY, ADDR);
    const link = `https://agent402.tools${STOP_PATH}?t=${token}&s=${sig}`;
    ok(token === stopTokenFor(KEY, ADDR) && sig === stopMacFor(KEY, token) && m0.text.includes(link) && m0.html.includes(sig) && m0.headers?.["List-Unsubscribe"] === `<${link}>` && m0.headers?.["List-Unsubscribe-Post"] === "List-Unsubscribe=One-Click", "each mail carries the signed stop link, in the text and as a one-click List-Unsubscribe header");
    ok(token !== stopTokenFor("another-key", ADDR) && token !== stopTokenFor(KEY, "other@inbox.receiver.test") && !m0.text.includes(ADDR.split("@")[0] + "%40"), "the token is keyed on the server's key and the address, and never spells the address");
    ok((await stops.stop("f".repeat(63), sig)).reason === "invalid" && (await stops.stop("<script>", sig)).reason === "invalid", "a malformed token is refused");
    const other = stopTokenFor(KEY, "someone-else@inbox.receiver.test");
    ok((await stops.stop(other)).reason === "invalid" && (await stops.stop(other, "0".repeat(64))).reason === "invalid" && (await stops.stop(other, sig)).reason === "invalid" && (await stops.stop(token, stopMacFor("another-key", token))).reason === "invalid" && rowsLog.puts === 0, "a token with no signature, a made-up one or another link's is refused and nothing is written");
    const ns = mk({ isStopped: (t) => stops.isStopped(t) });
    const sid = "8".repeat(48);
    await ns.registerEmail(sid, ADDR, { ttlMs: 60_000, client: "198.51.100.41" });
    ns.admit(sid);
    const before = mails.length;
    ok((await ns.finishedMail(sid, "completed")) === "sent" && mails.length === before + 1, "before a stop, the address is mailed");
    ok((await stops.stop(token, sig)).ok && rowsLog.puts === 1 && memRows.size === 1, "following the signed link writes one row, for that token");
    const sid2 = "9".repeat(48);
    await ns.registerEmail(sid2, ADDR, { ttlMs: 60_000, client: "198.51.100.42" });
    ns.admit(sid2);
    ok((await ns.finishedMail(sid2, "completed")) === "stopped" && mails.length === before + 1 && !ns.hasEmail(sid2), "after the stop, no mail goes to that address and it is dropped");
    const sid3 = "6".repeat(48);
    await ns.registerEmail(sid3, "other@inbox.receiver.test", { ttlMs: 60_000, client: "198.51.100.43" });
    ns.admit(sid3);
    ok((await ns.finishedMail(sid3, "completed")) === "sent", "another address is still mailed");
    // The stop and the per-address bound read the mailbox (src/mailbox-key.js):
    // a "+tag" spelling, and for Gmail a dotted or googlemail one, is the same
    // inbox, so a respelled address is stopped too and shares one allowance;
    // the mail still goes to the address as typed.
    {
      const tagged = "Victim+again@inbox.receiver.test";
      ok(stopTokenFor(KEY, tagged) === token, "a +tag spelling of a stopped address has the same stop token");
      const sidT = "5".repeat(48);
      const fresh = mk({ isStopped: (t) => stops.isStopped(t) });
      const held = (await fresh.registerEmail(sidT, tagged.toLowerCase(), { ttlMs: 60_000, client: "198.51.100.45" })).email;
      fresh.admit(sidT);
      const bT = mails.length;
      ok(held === "will-send" && (await fresh.finishedMail(sidT, "completed")) === "stopped" && mails.length === bT, "after the stop, a +tag spelling of that address is not mailed either");
      const G = "jane.doe@gmail.com";
      ok(stopTokenFor(KEY, "janedoe@gmail.com") === stopTokenFor(KEY, G) && stopTokenFor(KEY, "j.a.n.e.d.o.e+x@googlemail.com") === stopTokenFor(KEY, G) && stopTokenFor(KEY, "jane.doe@example.com") !== stopTokenFor(KEY, "janedoe@example.com"), "Gmail's dotted and googlemail spellings share one token; dots elsewhere stay distinct");
      const { MAIL_LIMITS: LIM } = await import("../src/job-notify.js");
      const nb = mk();
      const spellings = ["jane.doe@gmail.com", "janedoe@gmail.com", "j.anedoe@gmail.com", "jane.doe+1@gmail.com", "janedoe+2@googlemail.com"];
      const got = [];
      for (let i = 0; i < spellings.length; i++) { const rid = `${i}`.padStart(48, "4"); got.push((await nb.registerEmail(rid, spellings[i], { ttlMs: 60_000, client: `203.0.113.${i + 1}` })).email); nb.admit(rid); }
      ok(got.slice(0, LIM.perAddressHour).every((x) => x === "will-send") && got.slice(LIM.perAddressHour).every((x) => x === "not-sent"), `respelled addresses of one inbox share one per-address allowance (${got.join(",")})`);
      const sent0 = mails.length;
      await nb.finishedMail("0".padStart(48, "4"), "completed");
      ok(mails.length === sent0 + 1 && mails.at(-1).to === "jane.doe@gmail.com", "the mail goes to the address as typed");
    }
    const unread = mk({ isStopped: async () => { throw new Error("db down"); } });
    await unread.registerEmail(sid3, "other@inbox.receiver.test", { ttlMs: 60_000, client: "198.51.100.44" });
    unread.admit(sid3);
    const b2 = mails.length;
    ok((await unread.finishedMail(sid3, "completed")) === "stopped" && mails.length === b2, "a stop list that cannot be read sends nothing");
    const broken = createJobNotifyStops({ rows: { get: async () => { throw new Error("down"); }, put: async () => { throw new Error("down"); } }, signingKey: KEY, log: () => {} });
    ok((await broken.isStopped(token)) === true && (await broken.stop(token, sig)).reason === "unavailable", "an unread list reads as stopped, and a stop it cannot write says so");
    const nokey = createJobNotices({ env: { JOB_NOTIFY: "on" }, signingKey: "", mailEnabled: async () => true, sendMail: async () => true });
    ok((await nokey.registerEmail(sid3, ADDR, { ttlMs: 60_000 })).email === "not-sent", "with no signing key (no stop link can be made) no mail is held");
    // One row per stop: a write touches one row whatever the list holds.
    for (let i = 0; i < 2000; i++) { const p2 = stopLinkParts(KEY, `bulk${i}@inbox.receiver.test`); await stops.stop(p2.t, p2.s); }
    const p3 = stopLinkParts(KEY, "late@inbox.receiver.test");
    const g0 = rowsLog.gets, w0 = rowsLog.puts;
    ok((await stops.stop(p3.t, p3.s)).ok && rowsLog.puts - w0 === 1 && rowsLog.gets - g0 === 0 && (await stops.isStopped(p3.t)) && rowsLog.gets - g0 === 1, "with 2,000 stops held, a stop writes one row and a lookup reads one");
  } finally { __setJobNotifyStopsForTest(null); }

  // The keyed file store: one file per token, a lookup reads its own file.
  {
    const { defaultStopRows } = await import("../src/job-notify-stops.js");
    const sdir = mkdtempSync(join(tmpdir(), "job-notify-stops-"));
    try {
      const fr = defaultStopRows({ JOB_NOTIFY_STOPS_DIR: sdir });
      const fs = createJobNotifyStops({ rows: fr, signingKey: KEY, log: () => {} });
      const p = stopLinkParts(KEY, ADDR);
      const okStop = await fs.stop(p.t, p.s);
      const forged = await fs.stop("a".repeat(64), "b".repeat(64));
      ok(fr.backend === "file" && okStop.ok && forged.reason === "invalid" && readdirSync(sdir).join(",") === `${p.t}.json` && (await fs.isStopped(p.t)) && !(await fs.isStopped("a".repeat(64))), "the file store keeps one file per verified token and none for a forged one");
    } finally { rmSync(sdir, { recursive: true, force: true }); }
  }

  // The stop route on the real server: a forged link is a 400 with nothing
  // written, the signed one stops, and a client address is limited.
  {
    const { bootServer } = await import("./lib/boot-server.js");
    const sdir = mkdtempSync(join(tmpdir(), "job-notify-stops-srv-"));
    const SK = "route-test-signing-key";
    const srv = await bootServer({ env: { FREE_MODE: "true", PRICE_WEBHOOK_SIGNING_KEY: SK, JOB_NOTIFY_STOPS_DIR: sdir, TRUST_PROXY_HOPS: "1" } });
    // One trusted hop: each request's X-Forwarded-For is its client address, as behind the edge.
    try {
      const at = (q, method = "GET", ip = "198.51.100.90") => fetch(`${srv.url}${STOP_PATH}?${q}`, { method, headers: { "X-Forwarded-For": ip } });
      const forged = await at(`t=${"c".repeat(64)}&s=${"d".repeat(64)}`);
      const bare = await at(`t=${"c".repeat(64)}`, "POST");
      ok(forged.status === 400 && bare.status === 400 && readdirSync(sdir).length === 0, `a forged or unsigned link is a 400 and writes nothing (${forged.status}, ${bare.status})`);
      const p = stopLinkParts(SK, ADDR);
      // A GET (a mail scanner opening the link) writes nothing: it shows a button that POSTs.
      const look = await at(`t=${p.t}&s=${p.s}`, "GET", "198.51.100.91");
      const lookHtml = await look.text();
      ok(look.status === 200 && new RegExp(`<form method="post" action="/notify/stop\\?t=${p.t}&amp;s=${p.s}&amp;page=1">`).test(lookHtml) && /<button[^>]*type="submit"/.test(lookHtml) && readdirSync(sdir).length === 0, `a GET on the signed link shows a confirm button and writes nothing (${look.status}, ${readdirSync(sdir).length} rows)`);
      const pressed = await at(`t=${p.t}&s=${p.s}&page=1`, "POST", "198.51.100.91");
      ok(pressed.status === 200 && /No more job-done emails/.test(await pressed.text()) && readdirSync(sdir).join(",") === `${p.t}.json`, "the button's POST records the stop (one row) and shows the done page");
      const real = await at(`t=${p.t}&s=${p.s}`, "POST");
      ok(real.status === 200 && (await real.json()).ok === true && readdirSync(sdir).join(",") === `${p.t}.json`, "the one-click POST (RFC 8058) stops the address and answers JSON (one row)");
      // Three requests above came from this client; three more are answered, then 429 on GET and POST.
      const codes = [];
      for (let i = 0; i < 4; i++) codes.push((await at(`t=${"e".repeat(64)}&s=${"f".repeat(64)}`)).status);
      codes.push((await at(`t=${p.t}&s=${p.s}`, "POST")).status);
      ok(codes.join(",") === "400,400,400,429,429", `one client gets six stop requests a minute, then 429 on GET and POST (${codes.join(",")})`);
      // The limiter counts an IPv6 client by its /64 (the key every per-address bound uses).
      const { createLimiter } = await import("../src/rate-limit.js");
      const lim = createLimiter("notify-stop-test", { perMin: 6, perHour: 40 });
      const v6 = Array.from({ length: 7 }, (_, i) => lim.check(`2001:db8:7:7::${i + 1}`).limited);
      ok(v6.slice(0, 6).every((x) => !x) && v6[6] === true, "seven addresses in one IPv6 /64 are one client: the seventh is limited");
      // On the real route: one /64 in many spellings, sent in parallel, gets
      // six answers a minute between GET and POST; another /64 is still served.
      const in64 = Array.from({ length: 14 }, (_, i) => [`2001:db8:4:4::${(i + 1).toString(16)}`, `2001:DB8:4:4:0:0:0:${(i + 1).toString(16)}`, `2001:db8:4:4:${(i * 911 + 1).toString(16)}::9`][i % 3]);
      const burst = await Promise.all(in64.map((ip, i) => at(`t=${"e".repeat(64)}&s=${"f".repeat(64)}`, i % 2 ? "POST" : "GET", ip).then((r) => r.status)));
      const answered = burst.filter((c) => c !== 429).length;
      const other = (await at(`t=${"e".repeat(64)}&s=${"f".repeat(64)}`, "GET", "2001:db8:4:5::1")).status;
      ok(answered === 6 && burst.every((c) => c === 400 || c === 429) && other === 400, `one /64 rotated and sent in parallel gets six stop answers, the rest 429; another /64 is served (${answered} answered, control ${other})`);
    } finally { await srv.stop(); rmSync(sdir, { recursive: true, force: true }); }
  }

  // The stop route on the real server: GET shows a confirm button, its POST records, the one-click POST
  // answers JSON, a bad token is a 400.
  {
    const src = serverSource();
    const getRoute = src.slice(src.indexOf("app.get(JOB_NOTIFY_STOP_PATH,"), src.indexOf("app.post(JOB_NOTIFY_STOP_PATH,"));
    ok(getRoute.length > 0 && !/\.stop\(/.test(getRoute) && /linkOk\(/.test(getRoute) && /app\.post\(JOB_NOTIFY_STOP_PATH,[\s\S]{0,800}jobNotifyStops\(\)\.stop\(/.test(src), "server.js records a stop only on POST (the confirm button and the one-click form); GET checks the link and writes nothing");
  }

  // The keyed counters last one day: a sweep deletes a key with no send in it.
  let t = 9_000_000;
  const nd = mk({ now: () => t });
  await nd.registerEmail("5".repeat(48), ADDR, { ttlMs: 60_000, client: "198.51.100.50" });
  ok(nd.counterKeys() === 0, `an email not yet admitted holds no counter (${nd.counterKeys()})`);
  nd.admit("5".repeat(48));
  ok(nd.counterKeys() === 2, `an admitted send holds one key per address and per client (${nd.counterKeys()})`);
  t += 24 * 3600_000 + 1;
  ok(nd.counterKeys() === 0, `a day later the sweep has deleted both counters (${nd.counterKeys()})`);
}

// The server hands the async jobs the proven address from the presented
// credits key, and from nothing the caller types.
{
  const { serverSource } = await import("./lib/server-source.js");
  const src = serverSource();
  const at = src.indexOf("const asyncJobs = createAsyncJobs({");
  const wiring = at >= 0 ? src.slice(at, src.indexOf("\n});", at)) : "";
  ok(/accountEmailOf: async \(req\) => \{[\s\S]*?Bearer[\s\S]*?req\.headers\?\.authorization[\s\S]*?_credits\.emailOfKey\(m\[1\]\)/.test(wiring) && !/notifyEmail|notify-email/i.test(wiring.slice(wiring.indexOf("accountEmailOf"))), "server.js: a job's proven address is read from the presented credits key only");
}

restoreResolver();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
