#!/usr/bin/env node
// Every way an A2A call paid from credits can end between its debit and the
// write of its task (src/a2a-http.js), forced by injection, six at once.
//
//   node scripts/test-a2a-debit-paths.js
//
// The endpoint, the credits gate, the loopback marker and the hang-up hook are
// the real ones; only the tool, the paywall and the refund ledger are stand-ins.
// The rule held on every path: a debit is answered by a result its caller has or
// can read, or it is booked as owed; a hold that paid for nothing goes back; and
// the task's words say which.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests paid calls, not them
process.env.AGENT402_MCP_REQ_DEADLINE_MS = "4000"; // a paid call is waited for 1.5 s
process.env.AGENT402_MCP_REQ_PER_MIN = "9999";
process.env.AGENT402_MCP_PAID_REQ_PER_MIN = "9999";
process.env.A2A_ENDPOINT = "on";
delete process.env.FREE_MODE;
import express from "express";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { waitUntil } from "./lib/wait-until.js";

const TMP = mkdtempSync(join(tmpdir(), "a2a-debit-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
process.env.REFUND_DB_DIR = TMP;
const { mountA2a } = await import("../src/a2a-http.js");
const { createA2aStore } = await import("../src/a2a-store.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const loop = await import("../src/mcp-loopback.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");
const { createHangupSettlementHook } = await import("../src/hangup-settlement.js");
const { reserveHangupForgiveness } = await import("../src/hangup-forgiveness.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const DONE = "TASK_STATE_COMPLETED", FAILED = "TASK_STATE_FAILED";
const N = 6, PRICE = 0.03;

const pack = "credits-5";
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credDir = join(TMP, "credits"), debits = [], owed = [];
const credits = createCredits({ onDebit: (d) => debits.push(d), stripe, baseUrl: "https://agent402.tools", storeDir: credDir, log: () => {} });
const KEY = (await credits.claim("cs_one")).key;
const balance = async () => Math.round(Number((await credits.balance(KEY)).balanceUsd) * 100);

// ---- one server, whose tool, loopback and store fail as `inject` says -----------------
let inject = {};
const def = { route: "POST /api/paid-echo", slug: "paid-echo", name: "paid echo", category: "test", price: `$${PRICE}`, description: "Echo.", tags: [], discovery: { inputSchema: { properties: { q: { type: "string" } }, required: ["q"] }, input: { q: "x" } }, handler: async (i) => ({ echo: i.q }) };
const CATALOG = { [def.route]: def };
const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const B = `http://127.0.0.1:${server.address().port}`;
app.set("trust proxy", 1);
app.use(express.json());
app.use(loop.stripMcpMarker);
// What src/server.js books when a charged answer reached nobody.
app.use(createHangupSettlementHook({ onUndelivered: (req) => { if (req.creditsChargedOnClose) owed.push("hang-up"); } }));
app.use((req, res, next) => { loop.watchLoopbackOutcome(req, res, { settled: (r) => r.statusCode === 200, onSettledCut: () => { if (!req.creditsChargedOnClose && Number(req.creditsCharged) > 0) { owed.push("cut"); return { voidDebt: () => { owed.pop(); return true; } }; } return null; } }); next(); });
app.use(credits.gate((_m, path) => (path === "/api/paid-echo" ? { priceUsd: PRICE, slug: def.slug } : null), { settleBeforeEnd: () => true }));
app.post("/api/paid-echo", async (req, res) => {
  if (!req.creditsSettling) return res.status(402).json({ error: "Payment required" });
  loop.noteLoopbackAccepted(req);
  if (inject.forgiven) reserveHangupForgiveness(req, { keys: [`credits:${randomUUID()}`], priceUsd: PRICE, slug: def.slug });
  await inject.handler?.(req);
  if (inject.status) return res.status(inject.status).json({ error: "the source is down" });
  return res.json({ echo: req.body.q });
});
const real = createMcpMppLoopback({ port: server.address().port });
const loopback = async (o) => { if (inject.before) await inject.before(o); const r = await real(o); return inject.after ? inject.after(r, o) : r; };
const rows = new Map(); // the shared database's rows
const shared = {
  get: async (id) => rows.get(id) ?? null,
  put: async (rec) => { if (rec.state !== "TASK_STATE_INPUT_REQUIRED" && inject.dbDown) throw Object.assign(new Error("down"), { code: "ECONNRESET" }); rows.set(rec.id, structuredClone(rec)); },
  del: async (id) => { rows.delete(id); }, sweep: async () => {}, list: async (contextId) => [...rows.values()].filter((r) => r.contextId === contextId),
  sentAs: async (_contexts, names) => [...rows.values()].filter((r) => r.sentAs?.some((k) => names.includes(k))).map(({ artifacts: _a, ...r }) => structuredClone(r)),
  move: async (id, from, patch, drop) => { const was = rows.get(id); if (was?.state !== from) return null; const next = { ...was, ...patch }; delete next[drop]; rows.set(id, next); return was; },
};
const store = createA2aStore({ shared, log: () => {} });
const wrapped = { ...store, put: async (rec, o) => { if (inject.putThrows && rec.state !== "TASK_STATE_INPUT_REQUIRED" && rec.state !== "TASK_STATE_WORKING") throw new Error("write failed"); return store.put(inject.tooLarge && rec.artifacts ? { ...rec, artifacts: undefined, notKept: true } : rec, o); } };
mountA2a(app, CATALOG, { baseUrl: "https://agent402.tools", isFree: () => false, loopback, store: wrapped });
// Another replica on the same database.
const other = express(); other.set("trust proxy", 1); other.use(express.json());
mountA2a(other, CATALOG, { baseUrl: "https://agent402.tools", isFree: () => false, loopback, store: createA2aStore({ shared, log: () => {} }) });
const server2 = await new Promise((r) => { const s = other.listen(0, "127.0.0.1", () => r(s)); });
const B2 = `http://127.0.0.1:${server2.address().port}`;

let asks = 0; // each request from another address: the per-address limits have their own suite
const AUTH = { authorization: `Bearer ${KEY}` };
const rpc = async (method, params, { headers = {}, signal, at = B } = {}) => {
  const r = await fetch(`${at}/a2a`, { method: "POST", signal, headers: { "content-type": "application/json", "a2a-version": "1.0", "x-forwarded-for": `198.51.100.${++asks % 250}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  return r.json();
};
const msg = (part, extra = {}, configuration) => ({ message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ data: part }], ...extra }, ...(configuration ? { configuration } : {}) });
const quote = async (i) => { const r = await rpc("SendMessage", msg({ tool: "paid-echo", input: { q: `q${i}` } })); if (!r.result) throw new Error(JSON.stringify(r.error)); return r.result.task.id; };
const confirm = (taskId, o = {}, conf) => rpc("SendMessage", msg({ pay: true }, { taskId }, conf), { headers: AUTH, ...o });
const read = async (id, at = B) => (await rpc("GetTask", { id }, { headers: AUTH, at })).result;
const stateOf = (t) => t?.status?.state, wordsOf = (t) => (t?.status?.message?.parts || []).map((p) => p.text || "").join(" ");
const answerOf = (t) => t?.artifacts?.[0]?.parts?.[0]?.data?.echo;
const calls = () => loop._loopbackCallsForTest().size;

/** Six tasks quoted, then `inj` set and all six paid at once. */
async function six(inj, pay = confirm) {
  const ids = []; for (let i = 0; i < N; i++) ids.push(await quote(i));
  const d = debits.length, o = owed.length, b = await balance();
  inject = inj;
  const out = await Promise.all(ids.map((id) => pay(id)));
  return { ids, out, tasks: out.map((r) => r?.result?.task), debited: () => debits.length - d, owed: () => owed.length - o, spentCents: async () => b - await balance() };
}
const settled = async (r, { debited, owedN }) => { await waitUntil(() => r.debited() === debited && r.owed() === owedN, { deadlineMs: 20_000 }); await sleep(150); return r.debited() === debited && r.owed() === owedN && (await r.spentCents()) === debited * 3; };
const told = (r) => `${r.debited()} debits, ${r.owed()} owed; ${stateOf(r.tasks[0]) || JSON.stringify(r.out[0])?.slice(0, 160)}: ${wordsOf(r.tasks[0]).slice(0, 200)}`;
const MAYBE = /may still have completed and been charged/;
const reset = async () => { inject = {}; await sleep(50); };

try {
  { // nothing fails
    const r = await six({});
    ok(await settled(r, { debited: N, owedN: 0 }) && r.tasks.every((t, i) => stateOf(t) === DONE && answerOf(t) === `q${i}`), `control: six debits, six answers, none owed (${told(r)})`);
    await reset();
  }
  { // the wait ends while the tool runs; the run then ends and is charged
    const r = await six({ handler: () => sleep(1900) });
    const failed = r.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t)));
    ok(await settled(r, { debited: N, owedN: N }) && failed, `the wait ends before the tool does: every debit is owed, and the task says it may have been charged (${told(r)})`);
    await reset();
  }
  { // the same, inside the hang-up budget
    const r = await six({ forgiven: true, handler: () => sleep(1900) });
    await sleep(900);
    ok(await settled(r, { debited: 0, owedN: 0 }) && r.tasks.every((t) => stateOf(t) === FAILED), `...and inside the hang-up budget every hold goes back (${told(r)})`);
    await reset();
  }
  { // the answer was written and debited, and its reply is lost
    const r = await six({ after: () => { throw new TypeError("fetch failed"); } });
    ok(await settled(r, { debited: N, owedN: N }) && r.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t))), `the debit's reply is lost: every debit is owed (${told(r)})`);
    await reset();
  }
  { // the call never reached the route
    const r = await six({ before: () => { throw new TypeError("fetch failed"); } });
    ok(await settled(r, { debited: 0, owedN: 0 }) && r.tasks.every((t) => stateOf(t) === FAILED), `the call never reaches the route: nothing is debited (${told(r)})`);
    await reset();
  }
  for (const status of [400, 404, 422, 500, 503]) { // the tool fails
    const r = await six({ status });
    ok(await settled(r, { debited: 0, owedN: 0 }) && r.tasks.every((t) => stateOf(t) === FAILED && /not charged/.test(wordsOf(t))), `the tool answers ${status}: every hold goes back, and the task says so (${told(r)})`);
    await reset();
  }
  { // the key's record cannot be written: no hold
    const f = readdirSync(credDir).find((x) => /^k_.*\.json$/.test(x)), lock = join(credDir, `${f}.lock`);
    // On a slow machine the connector may stop waiting before the refusal
    // arrives, and then says it may have been charged: tried again for the
    // refusal's own words. The money is held to at every try.
    let clean = true, said = false, first = "";
    const d = debits.length, o = owed.length, b = await balance();
    for (let tries = 0; tries < 4 && clean && !said; tries++) {
      const ids = []; for (let i = 0; i < N; i++) ids.push(await quote(i));
      writeFileSync(lock, JSON.stringify({ token: "x", pid: process.pid, at: Date.now() }));
      const out = await Promise.all(ids.map((id) => confirm(id))); rmSync(lock, { force: true });
      const tasks = out.map((x) => x.result?.task);
      first = wordsOf(tasks[0]);
      clean = debits.length === d && owed.length === o && await balance() === b && tasks.every((t) => stateOf(t) === FAILED && (/nothing was charged/i.test(wordsOf(t)) || MAYBE.test(wordsOf(t))));
      said = tasks.some((t) => /nothing was charged/i.test(wordsOf(t)));
    }
    ok(clean && said, `no hold can be placed: nothing is debited, and the task says so (${debits.length - d}; ${first})`);
    // ...or, once all six have run, no debit can land until after its answer: the
    // file lock is waited for in turn, so some answers also pass the wait.
    let at = 0, open; const all = new Promise((r2) => { open = r2; });
    const r = await six({ handler: async () => { if (++at === N) { writeFileSync(lock, JSON.stringify({ token: "x", pid: process.pid, at: Date.now() })); setTimeout(() => rmSync(lock, { force: true }), 300); open(); } await all; } });
    const done = r.tasks.filter((t) => stateOf(t) === DONE).length;
    ok(await settled(r, { debited: N, owedN: N - done }) && r.tasks.every((t, i) => (stateOf(t) === DONE ? answerOf(t) === `q${i}` : MAYBE.test(wordsOf(t)))), `every debit lands after its answer: ${done} answered, the rest owed (${r.debited()} debits, ${r.owed()} owed)`);
    rmSync(lock, { force: true });
    await reset();
  }
  { // reading the route's charged answer throws
    const r = await six({ after: (a) => ({ ...a, headers: { get: () => { throw new Error("unreadable"); } } }) });
    ok(await settled(r, { debited: N, owedN: N }) && r.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t))), `the charged answer cannot be read here: every debit is owed, and the task says so (${told(r)})`);
    await reset();
  }
  for (const background of [false, true]) { // the task's final write throws
    const c0 = calls(), r = await six({ putThrows: true }, (id) => confirm(id, {}, background ? { returnImmediately: true } : undefined));
    if (background) ok(await settled(r, { debited: N, owedN: N }), `the final write fails in the background: every debit is owed (${told(r)})`);
    else ok(await settled(r, { debited: N, owedN: 0 }) && r.tasks.every((t, i) => answerOf(t) === `q${i}` && /not kept/.test(wordsOf(t))), `the final write fails: the answer is still given, and says it is not kept (${told(r)})`);
    ok(await waitUntil(() => calls() === c0, { deadlineMs: 3000 }), `...and no call is left undecided (${calls() - c0})`);
    await reset();
  }
  { // the database refuses the final write for a while; another replica then reads the task
    const r = await six({ dbDown: true }, (id) => confirm(id, {}, { returnImmediately: true }));
    await waitUntil(() => r.debited() === N); await sleep(200);
    const here = await Promise.all(r.ids.map((id) => read(id)));
    ok(here.every((t, i) => stateOf(t) === DONE && answerOf(t) === `q${i}`), "the database is down at the final write: this process answers for the task");
    await reset();
    const there = await waitUntil(async () => { const ts = await Promise.all(r.ids.map((id) => read(id, B2))); return ts.every((t, i) => answerOf(t) === `q${i}`); }, { deadlineMs: 15_000 });
    ok(there && r.owed() === 0, `...and once it is back another replica reads every answer (${r.owed()} owed; there: ${JSON.stringify(await rpc("GetTask", { id: r.ids[0] }, { headers: AUTH, at: B2 })).slice(0, 300)})`);
  }
  { // the caller leaves: with the task's id it reads the answer, and with none the debit is owed
    const gone = (send) => async (x) => { const c = new AbortController(); const p = send(x, c.signal).catch(() => null); await sleep(150); c.abort(); return p; };
    const slow = { after: async (a) => { await sleep(400); return a; } };
    const r = await six(slow, gone((id, signal) => confirm(id, { signal })));
    await settled(r, { debited: N, owedN: 0 }); await sleep(500);
    const kept = await Promise.all(r.ids.map((id) => read(id)));
    ok(r.debited() === N && r.owed() === 0 && kept.every((t, i) => answerOf(t) === `q${i}`), `the caller leaves a task it can name: every answer is kept (${r.debited()} debits, ${r.owed()} owed)`);
    const s = await six(slow, gone((_id, signal) => rpc("SendMessage", msg({ tool: "paid-echo", input: { q: "new" } }), { headers: AUTH, signal })));
    ok(await settled(s, { debited: N, owedN: N }), `...and leaves one it cannot name: every debit is owed (${s.debited()} debits, ${s.owed()} owed)`);
    // The same message sent again reads the finished task: its debt ends, once.
    const sent = [];
    const again = await six(slow, gone((_id, signal) => { const m = msg({ tool: "paid-echo", input: { q: "resent" } }); sent.push(m); return rpc("SendMessage", m, { headers: AUTH, signal }); }));
    const booked = await settled(again, { debited: N, owedN: N });
    await sleep(300); inject = {};
    const got = await Promise.all(sent.map((m) => rpc("SendMessage", m, { headers: AUTH })));
    ok(booked && got.every((x) => answerOf(x.result?.task) === "resent") && await waitUntil(() => again.owed() === 0) && again.debited() === N, `...and the same message sent again brings the answer and ends the debt (${again.debited()} debits, ${again.owed()} owed; ${JSON.stringify(got[0]).slice(0, 160)})`);
    for (const m of sent) await rpc("SendMessage", m, { headers: AUTH });
    ok(again.owed() === 0 && again.debited() === N, `...once only (${again.owed()} owed)`);
    // A task kept without its answer (too large for the store): reading it brings nothing, so the debt stands.
    sent.length = 0;
    const bare = await six({ ...slow, tooLarge: true }, gone((_id, signal) => { const m = msg({ tool: "paid-echo", input: { q: "large" } }); sent.push(m); return rpc("SendMessage", m, { headers: AUTH, signal }); }));
    const owing = await settled(bare, { debited: N, owedN: N });
    await sleep(300); inject = {};
    const reads = await Promise.all(sent.map((m) => rpc("SendMessage", m, { headers: AUTH }))); await sleep(400);
    ok(owing && reads.every((x) => stateOf(x.result?.task) === DONE && !x.result.task.artifacts && x.result.task.metadata?.resultNotKept === true) && bare.owed() === N && bare.debited() === N, `...and a task whose answer was not kept leaves the debt owed (${bare.debited()} debits, ${bare.owed()} owed; ${JSON.stringify(reads[0]).slice(0, 200)})`);
    await reset();
  }
  { // an input nested past what a mark of it can be made from
    const deep = `${"[".repeat(20_000)}1${"]".repeat(20_000)}`, d = debits.length, o = owed.length;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "SendMessage", params: msg({ tool: "paid-echo", input: { q: "deep", deep: "@" } }) }).replace('"@"', deep);
    const r = await (await fetch(`${B}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", ...AUTH }, body })).json();
    await sleep(200);
    ok((r.error || r.result) && debits.length - d === (stateOf(r.result?.task) === DONE ? 1 : owed.length - o), `a deeply nested input is answered, and never charged for nothing (${debits.length - d} debits; ${stateOf(r.result?.task) || r.error?.message})`);
  }
  { // one Idempotency-Key on two message ids, at two replicas, while the first runs and after it
    const d = debits.length, H = { headers: { ...AUTH, "idempotency-key": "the-buyers-key" } };
    inject = { handler: () => sleep(700) };
    const send = (at) => rpc("SendMessage", msg({ tool: "paid-echo", input: { q: "two ids" } }), { ...H, at });
    const one = send(B); await sleep(250);
    const during = (await send(B2)).result.task, first = (await one).result.task, after = (await send(B2)).result.task;
    ok(debits.length === d + 1 && stateOf(first) === DONE && /still running/.test(wordsOf(during)) && after.id === first.id && answerOf(after) === "two ids", `one Idempotency-Key under two message ids at two replicas is one debit (${debits.length - d}; ${wordsOf(during).slice(0, 80)})`);
    ok((await rpc("ListTasks", { contextId: first.contextId }, { headers: AUTH })).result, "...and its context can be listed");
    const mark = [...rows.values()].find((r) => r.of === first.id);
    ok(mark && (await rpc("GetTask", { id: mark.id }, { headers: AUTH })).error, "...and the record that finds it by that key is no task to read");
    // A run that failed uncharged leaves nothing in the way of the next.
    inject = { status: 503 };
    const F = (id) => rpc("SendMessage", { message: { ...msg({ tool: "paid-echo", input: { q: "fails" } }).message, messageId: id } }, { headers: { ...AUTH, "idempotency-key": "the-buyers-key-2" } });
    await F(randomUUID()); inject = {};
    ok(answerOf((await F(randomUUID())).result.task) === "fails" && debits.length === d + 2, "a call that failed uncharged runs when it is sent again");
    await reset();
  }
  { // two orders to pay one task
    const id = await quote(0), d = debits.length;
    const two = await Promise.all(Array.from({ length: N }, () => confirm(id)));
    ok(debits.length === d + 1 && two.filter((r) => answerOf(r.result?.task) === "q0").length >= 1 && two.filter((r) => r.error).every((r) => /do not pay again/.test(r.error.message)), `six orders to pay one task make one debit (${debits.length - d})`);
  }
  // A call whose request never reached the route has no route side to end it.
  ok(await waitUntil(() => calls() === N, { deadlineMs: 3000 }), `no other call is left undecided at the end (${calls() - N})`);
} catch (e) { fail++; console.error(`FAIL - ${e?.stack || e}`); }
server.closeAllConnections?.(); server.close(); server2.closeAllConnections?.(); server2.close(); store.stop();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
