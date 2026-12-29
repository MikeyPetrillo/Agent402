// Every way a paid A2A call can end between its charge and its task, on the REAL
// server, six at once: was money moved, does the task say so, is a debt on the
// refund ledger, and does the same payment sent again bring the answer.
// Run by scripts/test-a2a-money-paths.js (file stores, a wallet) and
// scripts/test-a2a-money-paths-pg.js (Postgres, a wallet and a credits key). The
// facilitator is a stub that counts /settle; faults come from
// scripts/lib/a2a-fault-preload.js.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { x402Client } from "@x402/core/client";
import { disableVendorSpendControls } from "../../src/x402-spend-controls.js";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { bootServer } from "./boot-server.js";
import { waitUntil } from "./wait-until.js";

const NET = "eip155:8453", N = 6;
const EXT = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
const DONE = "TASK_STATE_COMPLETED", FAILED = "TASK_STATE_FAILED";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** `refunds(dir)`: every row of the refund ledger ({ evidence, status, network, note }).
 *  `credits`: { key, balanceMicro() } to run the table from a credits key too.
 *  `pg`: the server's own environment for the state database, or null. */
export async function runMoneyPaths({ ok, refunds, credits = null, pg = null }) {
  const TMP = mkdtempSync(join(tmpdir(), "a2a-money-"));
  const fac = { settles: 0, delay: 0, drop: false, used: new Set() };
  const facilitator = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", async () => {
      const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} });
      if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
      let p = {}; try { p = JSON.parse(b || "{}"); } catch { /* ignore */ }
      const payer = p.paymentPayload?.payload?.authorization?.from;
      if (req.url === "/verify") return reply({ isValid: true, payer });
      if (req.url === "/settle") {
        const nonce = p.paymentPayload?.payload?.authorization?.nonce;
        if (fac.used.has(nonce)) return reply({ success: false, errorReason: "authorization is used", transaction: "", network: NET, payer }); // single use, as on the chain
        fac.used.add(nonce);
        const n = ++fac.settles;
        if (fac.delay) await sleep(fac.delay);
        if (fac.drop) return res.destroy(); // the transfer was sent; its reply is lost
        return reply({ success: true, transaction: `0x${n.toString(16).padStart(8, "0")}${"ab".repeat(28)}`, network: NET, payer });
      }
      return reply({});
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const FAC = `http://127.0.0.1:${facilitator.address().port}`;
  const ENV = {
    FREE_MODE: "", NODE_ENV: "test", BASE_URL: "https://agent402.tools", TRUST_PROXY_HOPS: "1", A2A_ENDPOINT: "on",
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
    FACILITATOR_URL: FAC, PAYAI_FACILITATOR_URL: FAC, PAYMENT_SETTLE_FALLBACK: "", AGENT402_BASE_RPC: `${FAC}/rpc`, EVM_RPC_8453: `${FAC}/rpc`, FACILITATOR_GAS_CHECK: "off",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
    MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: credits ? ["sk_test", "placeholder"].join("_") : "", CREDITS_SALES: credits ? "on" : "", ROBINHOOD_RELAYER_KEY: "", POSTHOG_API_KEY: "",
    REDIS_URL: "", STATE_DATABASE_URL: "", TARGET_URL: "", STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
    MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off",
    SALES_LEDGER_DB: join(TMP, "sales.db"), REFUND_DB_DIR: TMP, HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    AGENT402_MCP_REQ_DEADLINE_MS: "14000", // a paid call is waited for 11.5 s, and the run itself must end some seconds sooner
    AGENT402_MCP_REQ_PER_MIN: "99999", AGENT402_MCP_PAID_REQ_PER_MIN: "99999", ...(pg || {}),
  };
  const replies = []; // every paid route's own answer ({ status, charged }), as the server read it (the preload tells it)
  const boot = async (extra = {}) => {
    const up = await bootServer({ stores: "a2a-money", ipc: true, timeoutMs: 180_000, args: ["--import", "./scripts/lib/loopback-only-preload.js", "--import", "./scripts/lib/a2a-fault-preload.js"], env: { ...ENV, ...extra } });
    up.child.on("message", (m) => { if (m?.reply) replies.push(m.reply); });
    return up;
  };
  let srv = null;
  const inject = (faults) => new Promise((r) => {
    const { child } = srv, seen = (m) => { if (m?.faults) { child.off("message", seen); r(); } };
    child.on("message", seen); child.send({ faults });
  });

  let asks = 0;
  const rpc = async (method, params, { headers = {}, signal } = {}) => (await fetch(`${srv.url}/a2a`, { method: "POST", signal, headers: { "content-type": "application/json", "a2a-version": "1.0", "a2a-extensions": EXT, "x-forwarded-for": `198.51.100.${++asks % 250}`, ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
  const send = (parts, { metadata, taskId, background, ...o } = {}) => rpc("SendMessage", { message: { messageId: randomUUID(), role: "ROLE_USER", parts, ...(metadata ? { metadata } : {}), ...(taskId ? { taskId } : {}) }, ...(background ? { configuration: { returnImmediately: true } } : {}) }, o);
  const stateOf = (t) => t?.status?.state, wordsOf = (t) => (t?.status?.message?.parts || []).map((p) => p.text || "").join(" ");
  const answerOf = (t) => t?.artifacts?.[0]?.parts?.[0]?.data?.url;
  let seq = 0;

  let priceMicro = 0;
  const RAILS = {
    wallet: {
      async pay(offer) { const c = disableVendorSpendControls(new x402Client()); registerExactEvmScheme(c, { signer: privateKeyToAccount(generatePrivateKey()) }); const p = await c.createPaymentPayload(offer); return { metadata: { "x402.payment.status": "payment-submitted", "x402.payment.payload": p } }; },
      part: { text: "payment" }, count: async () => fac.settles,
    },
    ...(credits ? { credits: { pay: async () => ({ headers: { authorization: `Bearer ${credits.key}` } }), part: { data: { pay: true } }, count: async () => Math.round((0 - await credits.balanceMicro()) / priceMicro) } } : {}),
  };
  /** Six quotes, their payments made, `faults` set, all six paid at once. */
  async function six(rail, faults, { background = false, leaveAfter = 0, unknown = false } = {}) {
    const R = RAILS[rail], calls = [];
    for (let i = 0; i < N; i++) {
      const url = `https://example.com/${rail}-${++seq}`, call = { data: { tool: "http-check", input: { url } } };
      const t = (await send([call])).result.task;
      priceMicro ||= Math.round(Number(t.status.message.parts.find((p) => p.data).data.price.slice(1)) * 1e6);
      calls.push({ url, call, id: t.id, pay: await R.pay(t.status.message.metadata?.["x402.payment.required"]) });
    }
    const m0 = await R.count(), before = new Set((await refunds(TMP)).map((r) => r.evidence));
    await inject(faults);
    const r0 = replies.length;
    const out = await Promise.all(calls.map(async (c) => {
      const ac = new AbortController();
      const p = send(unknown ? [c.call] : [R.part], { ...c.pay, ...(unknown ? {} : { taskId: c.id }), background, signal: ac.signal }).catch(() => null);
      if (leaveAfter) { await sleep(leaveAfter); ac.abort(); }
      return p;
    }));
    const rows = async () => (await refunds(TMP)).filter((r) => !before.has(r.evidence));
    return { rail, calls, out, replies: () => replies.slice(r0), tasks: out.map((r) => r?.result?.task), moved: async () => await R.count() - m0, rows, owed: async () => (await rows()).filter((r) => r.status === "owed").length };
  }
  const read = async (s) => Promise.all(s.calls.map(async (c) => (await rpc("GetTask", { id: c.id }, { headers: c.pay.headers })).result));
  /** The same payment (the wallet's), on the same call in a new message. */
  const again = async (s) => { const m = await s.moved(); const ts = []; for (const c of s.calls) ts.push((await send([c.call], c.pay)).result?.task); return { ts, answered: ts.filter((t, i) => answerOf(t) === s.calls[i].url).length, more: await s.moved() - m }; };
  const becomes = async (s, moved, owed) => waitUntil(async () => await s.moved() === moved && await s.owed() === owed, { deadlineMs: 25_000, stepMs: 200 });
  const say = async (s) => `${await s.moved()} charged, ${await s.owed()} owed; ${stateOf(s.tasks[0]) || JSON.stringify(s.out[0])?.slice(0, 120)}: ${wordsOf(s.tasks[0]).slice(0, 230)}`;
  const UNTAKEN = /(?:was|is) not (?:charged|settled)|[Nn]othing was charged|not settled|[Ss]ettlement normally runs only after a successful answer/;
  const MAYBE = /may still have completed and been charged/;

  // The database goes down for all six at the first to get there, so a slower one may be refused before its charge.
  const isGiven = (s, i) => answerOf(s.tasks[i]) === s.calls[i].url;
  const given = (s) => s.calls.filter((_, i) => isGiven(s, i)).length;
  const refused = (s) => { const i = s.calls.findIndex((_, k) => !isGiven(s, k)); return i < 0 ? "none refused" : `refused: ${s.out[i]?.error?.message || wordsOf(s.tasks[i]).slice(0, 200)}`; };
  const fair = async (s) => given(s) > 0 && await becomes(s, given(s), 0) && s.calls.every((_, i) => isGiven(s, i) || (stateOf(s.tasks[i]) !== DONE && /not (?:been )?charged|[Nn]othing (?:was|has been) (?:run or )?charged|before sending a paid call again/.test(s.out[i]?.error?.message || wordsOf(s.tasks[i]))));
  // A credits key's hold is a write to that database: a call that comes once it is down is refused
  // before its run and never charged. How many of the six were charged:
  const takenOf = async (s, wallet) => { const n = await s.moved(); return wallet ? N : n > 0 && n <= N ? n : -1; };
  /** Every call of the six that was not charged was refused: its route answered 503 with
   *  charged:false, or this endpoint answered an error before it asked the route at all
   *  (the task itself could not be read). A call that ran, or failed some other way, and
   *  took nothing is neither. */
  const refusedCalls = async (s, taken) => {
    const at = () => ({ no: s.replies().filter((r) => r.status === 503 && r.charged === false).length, early: s.out.filter((o) => o?.error && /[Nn]othing[^.]*charged|not (?:been )?charged|before sending a paid call again/.test(o.error.message || "")).length });
    await waitUntil(async () => at().no + at().early >= N - taken, { deadlineMs: 5000, stepMs: 100 });
    const { no, early } = at(), seen = JSON.stringify(s.replies().map((r) => `${r.status}${r.charged === null ? "" : ` charged:${r.charged}`}`));
    return { ok: no + early === N - taken && s.replies().length === N - early && s.replies().filter((r) => r.status < 400).length === taken, said: `${taken} charged, ${no} refused 503 uncharged, ${early} refused before the route; the route answered ${seen}` };
  };
  /** The table for one rail. */
  async function table(rail) {
    const wallet = rail === "wallet", L = `[${rail}]`;
    /** After a debt: the wallet's same payment brings the answer, moves nothing more and voids the debt. */
    const resend = async (s, what) => {
      await inject({});
      if (!wallet) return;
      const r = await again(s);
      ok(r.answered === N && r.more === 0 && await waitUntil(async () => await s.owed() === 0, { deadlineMs: 10_000 }), `${L} ...${what}: the same payment sent again brings all six answers, takes nothing more and ends the debt (${r.answered} answered, ${r.more} more, ${await s.owed()} owed; ${wordsOf(r.ts[0]).slice(0, 160)})`);
    };
    let s = await six(rail, {});
    const control = await becomes(s, N, 0) && s.tasks.every((t, i) => stateOf(t) === DONE && answerOf(t) === s.calls[i].url);
    ok(control, `${L} control: six paid, six answered (${await say(s)})`);
    if (!control) return; // nothing below would mean anything

    s = await six(rail, { handlerMs: 12_500 });
    await sleep(2000);
    const m = await s.moved(), o = await s.owed();
    ok(m === o && s.tasks.every((t) => stateOf(t) === FAILED && (MAYBE.test(wordsOf(t)) || UNTAKEN.test(wordsOf(t)))), `${L} the wait ends while the tool runs: each charge taken is owed (${await say(s)})`);
    await inject({});
    if (wallet) {
      const r = await again(s);
      // A run given up inside the hang-up budget took nothing, and its payment stays used up (src/replay-guard.js).
      ok(r.answered === await s.moved() && r.ts.every((t, i) => answerOf(t) === s.calls[i].url || /already used/.test(wordsOf(t))), `${L} ...and the same payment sent again never takes money without the answer (${r.answered} answered, ${await s.moved()} charged; ${wordsOf(r.ts[0]).slice(0, 160)})`);
      fac.delay = 12_500;
      s = await six(rail, {});
      ok(await becomes(s, N, N) && s.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t))), `${L} the wait ends while the payment settles: all six are owed (${await say(s)})`);
      fac.delay = 0;
      await resend(s, "and");
      fac.drop = true;
      s = await six(rail, {});
      await sleep(500);
      const sent = await s.moved();
      ok(sent === N && s.tasks.every((t) => stateOf(t) === FAILED && !answerOf(t) && /Do not sign|do not sign|not sign a new/.test(wordsOf(t)) && !("x402.payment.required" in (t.status.message.metadata || {}))), `${L} the settlement's reply is lost: no answer, no fresh offer, and a second payment is warned against (${await say(s)})`);
      fac.drop = false;
      const r2 = await again(s);
      ok(await s.moved() === sent, `${L} ...and the same payment sent again settles nothing more while it is undecided (${await s.moved() - sent}; ${stateOf(r2.ts[0])}: ${wordsOf(r2.ts[0]).slice(0, 200)})`);
    }
    s = await six(rail, { lost: true });
    ok(await becomes(s, N, N) && s.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t))), `${L} the paid answer's reply is lost: all six are owed (${await say(s)})`);
    await resend(s, "and");
    for (const status of [422, 500, 502]) {
      s = await six(rail, { status });
      await sleep(300);
      ok(await s.moved() === 0 && await s.owed() === 0 && s.tasks.every((t) => stateOf(t) === FAILED && UNTAKEN.test(wordsOf(t))), `${L} the tool answers ${status}: nothing is taken, and the task says so (${await say(s)})`);
      await inject({});
      if (wallet) { const r = await again(s); ok(r.answered === N && r.more === N, `${L} ...and the same payment sent again is still good for one answer (${r.answered} answered, ${r.more} charged)`); }
    }
    s = await six(rail, { unreadable: true });
    ok(await becomes(s, N, N) && s.tasks.every((t) => stateOf(t) === FAILED && MAYBE.test(wordsOf(t))), `${L} the paid answer cannot be read: all six are owed (${await say(s)})`);
    await resend(s, "and");
    s = await six(rail, { putThrows: true });
    ok(await becomes(s, N, 0) && s.tasks.every((t, i) => answerOf(t) === s.calls[i].url && /not kept/.test(wordsOf(t))), `${L} the task cannot be written: the answer is given, and said not to be kept (${await say(s)})`);
    s = await six(rail, { putThrows: true }, { background: true });
    ok(await becomes(s, N, N), `${L} the task cannot be written and nobody waits: all six are owed (${await say(s)})`);
    await resend(s, "and");
    s = await six(rail, { slowReply: 500 }, { leaveAfter: 250 });
    await becomes(s, N, 0); await sleep(700);
    const kept = await read(s);
    ok(await s.moved() === N && await s.owed() === 0 && kept.every((t, i) => answerOf(t) === s.calls[i].url), `${L} the caller leaves a task it can name: GetTask has every answer (${await say(s)}; ${stateOf(kept[0])})`);
    s = await six(rail, { slowReply: 500 }, { leaveAfter: 250, unknown: true });
    ok(await becomes(s, N, N), `${L} the caller leaves one it cannot name: all six are owed (${await say(s)})`);
    await resend(s, "and");

    if (!pg) return;
    // ---- the database stops answering between the charge and the task's write ----
    s = await six(rail, { dbDown: "reply" });
    await inject({});
    ok(await fair(s), `${L} the database is down at the write: ${given(s)} waiting callers have their answers, each charged once, none is owed, and one refused is told so (${await say(s)}; ${refused(s)})`);
    let no = await refusedCalls(s, await s.moved());
    ok(no.ok, `${L} ...and each one not charged was a refusal (${no.said})`);
    s = await six(rail, { dbDown: "reply" }, { background: true });
    await waitUntil(async () => (await read(s).catch(() => [])).every((t) => stateOf(t) === DONE), { deadlineMs: 10_000 });
    await inject({});
    // Each debt was booked while the database was down, and ended when the task was written.
    const kept6 = await takenOf(s, wallet);
    const ended = await waitUntil(async () => (await s.rows()).filter((r) => r.status === "void" && /written after all/.test(r.note)).length === kept6, { deadlineMs: 25_000, stepMs: 200 });
    const after = await read(s), back = after.filter((t, i) => answerOf(t) === s.calls[i].url).length === kept6 && after.filter((t) => stateOf(t) === DONE).length === kept6;
    ok(back && ended && await becomes(s, kept6, 0), `${L} the database is down when a background run ends: once it is back the answers are there, and the debt booked meanwhile has ended (${await say(s)}; ${JSON.stringify((await s.rows()).map((r) => [r.status, r.note]).slice(0, 2))})`);
    no = await refusedCalls(s, kept6);
    ok(no.ok, `${L} ...and each one not charged was a refusal (${no.said})`);
    s = await six(rail, { dbDown: "reply" }, { background: true });
    await sleep(1500);
    srv.child.kill("SIGKILL"); await waitUntil(() => srv.exited());
    srv = await boot();
    const taken = await takenOf(s, wallet);
    no = await refusedCalls(s, taken);
    ok(no.ok, `${L} the database is down as a background run ends: each one not charged was a refusal (${no.said})`);
    ok(await becomes(s, taken, taken), `${L} the database is down and the process is killed before the task is written: after the restart every one charged is owed (${await s.moved()} charged, ${await s.owed()} owed)`);
    if (wallet) {
      // The kept answers went with the process (no shared store here): the chain takes one payment once.
      const r = await again(s);
      ok(r.more === 0 && await s.owed() === N - r.answered, `${L} ...and the same payment sent again takes nothing more, with the debt standing for each one not answered (${r.answered} answered, ${r.more} more, ${await s.owed()} owed)`);
    }
    s = await six(rail, { dbDown: "now" });
    ok(await s.moved() === 0 && await s.owed() === 0 && s.tasks.every((t) => stateOf(t) !== DONE), `${L} the database is down before the payment is taken: nothing runs and nothing is taken (${JSON.stringify(s.out[0]?.error?.message || stateOf(s.tasks[0]))})`);
    no = await refusedCalls(s, 0);
    ok(no.ok, `${L} ...and each one was a refusal (${no.said})`);
    await inject({});
    s = await six(rail, { dbDown: "handler" });
    await inject({});
    ok(await fair(s), `${L} the database is down as the tool answers: ${given(s)} answered, each charged once, none is owed, and one refused is told so (${await say(s)}; ${refused(s)})`);
    no = await refusedCalls(s, await s.moved());
    ok(no.ok, `${L} ...and each one not charged was a refusal (${no.said})`);
  }
  try {
    srv = await boot();
    for (const rail of Object.keys(RAILS)) await table(rail);
    if (credits) {
      // While receipts are signed a debit lands before its answer ends: the other order of the two.
      await srv.stop(); srv = await boot({ RECEIPT_SIGNING_KEY: generatePrivateKey() });
      for (const [what, faults, o] of [["the paid answer's reply is lost", { lost: true }], ["the task cannot be written and nobody waits", { putThrows: true }, { background: true }], ["the database is down as the tool answers and nobody waits", { dbDown: "handler", putThrows: true }, { background: true }]]) {
        const s = await six("credits", faults, o);
        await sleep(1500); await inject({});
        if (!faults.dbDown) { ok(await becomes(s, N, N), `[credits, receipts signed] ${what}: all six are owed (${await say(s)})`); continue; }
        // The database goes down at the first tool to answer: a call whose hold had not been
        // placed by then is refused 503 and never charged (as in the table above), so how many
        // of the six were charged is read from what the route answered each of them.
        await waitUntil(() => s.replies().length + s.out.filter((r) => r?.error).length >= N, { deadlineMs: 20_000, stepMs: 100 });
        const taken = s.replies().filter((r) => r.status < 400).length;
        const no = await refusedCalls(s, taken);
        ok(taken > 0 && await becomes(s, taken, taken) && no.ok, `[credits, receipts signed] ${what}: every one charged is owed, and each one not charged was a refusal (${await say(s)}; ${no.said})`);
      }
    }
  } catch (e) { ok(false, `${e?.stack || e}\n${srv?.log?.().slice(-1500) || ""}`); } finally {
    await srv?.stop();
    facilitator.closeAllConnections?.(); await new Promise((r) => facilitator.close(r));
    rmSync(TMP, { recursive: true, force: true });
  }
}
