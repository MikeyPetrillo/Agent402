// What a paid A2A call leaves behind for the 30 minutes it is promised, on the
// REAL server: the same message is charged once whatever its Idempotency-Key
// header, a paid task outlives any number of others from its address, a server
// with no room refuses before a payment, and each answer says what a resend gets.
// Run by scripts/test-a2a-retention.js (memory and files) and
// scripts/test-a2a-retention-pg.js (Postgres). The facilitator is a stub; the
// server's clock is moved by scripts/lib/a2a-fault-preload.js.
import { disableVendorSpendControls } from "../../src/x402-spend-controls.js";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { bootServer } from "./boot-server.js";

const NET = "eip155:8453";
const EXT = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
const DONE = "TASK_STATE_COMPLETED", FAILED = "TASK_STATE_FAILED";
const MIN = 60_000;
const cut = (v) => JSON.stringify(v ?? null).slice(0, 260);

/** `keys`: two credits keys; `env`: where the server finds them (its credits
 *  directory, or its state database). */
export async function runRetention({ ok, keys: [K1, K2], env }) {
  const TMP = mkdtempSync(join(tmpdir(), "a2a-keep-"));
  let settles = 0;
  const facilitator = createServer((req, res) => {
    let b = ""; req.on("data", (c) => { b += c; });
    req.on("end", () => {
      const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
      if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} });
      if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
      const payer = JSON.parse(b || "{}").paymentPayload?.payload?.authorization?.from;
      if (req.url === "/verify") return reply({ isValid: true, payer });
      if (req.url === "/settle") return reply({ success: true, transaction: `0x${(++settles).toString(16).padStart(64, "0")}`, network: NET, payer });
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
    MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: ["sk_test", "placeholder"].join("_"), CREDITS_SALES: "on", ROBINHOOD_RELAYER_KEY: "", POSTHOG_API_KEY: "",
    REDIS_URL: "", STATE_DATABASE_URL: "", TARGET_URL: "", STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
    MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off",
    SALES_LEDGER_DB: join(TMP, "sales.db"), REFUND_DB_DIR: TMP, HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    AGENT402_MCP_REQ_PER_MIN: "99999", AGENT402_MCP_PAID_REQ_PER_MIN: "99999", ...env,
  };
  const boot = (extra = {}) => bootServer({ stores: "a2a-keep", ipc: true, timeoutMs: 90_000, args: ["--import", "./scripts/lib/loopback-only-preload.js", "--import", "./scripts/lib/a2a-fault-preload.js"], env: { ...ENV, ...extra } });
  let srv = null;
  const inject = (faults) => new Promise((r) => { srv.child.once("message", r); srv.child.send({ faults }); });
  const rpcAt = async (at, method, params, { key = null, ip = "203.0.113.7", idem = null } = {}) => {
    const r = await fetch(`${at.url}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", "a2a-extensions": EXT, "x-forwarded-for": ip, ...(key ? { authorization: `Bearer ${key}` } : {}), ...(idem ? { "idempotency-key": idem } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return { http: r.status, retry: Number(r.headers.get("retry-after")), ...(await r.json()) };
  };
  const rpc = (...a) => rpcAt(srv, ...a);
  const call = (n, id = randomUUID(), extra = {}) => ({ message: { messageId: id, role: "ROLE_USER", parts: [{ data: { tool: "http-check", input: { url: `https://example.com/${n}` } } }], ...extra } });
  const on = (taskId, part, extra = {}) => ({ message: { messageId: randomUUID(), role: "ROLE_USER", parts: [part], taskId, ...extra } });
  const send = (params, o) => rpc("SendMessage", params, o);
  const taskOf = (r) => r.result?.task, answerOf = (t) => t?.artifacts?.[0]?.parts?.[0]?.data?.url;
  const wordsOf = (t) => (t?.status?.message?.parts || []).map((p) => p.text || "").join(" ");
  let price = 0;
  const balanceMicro = async (key) => Math.round(Number((await (await fetch(`${srv.url}/api/credits/balance`, { headers: { authorization: `Bearer ${key}` } })).json()).balanceUsd) * 1e6);
  /** How many calls `key` paid for while `fn` ran. */
  async function charged(key, fn) {
    const b = await balanceMicro(key), out = await fn();
    await new Promise((r) => setTimeout(r, 100));
    return { out, n: Math.round((b - await balanceMicro(key)) / price) };
  }
  try {
    srv = await boot();
    const quoted = taskOf(await send(call("quote")));
    price = Math.round(Number(quoted.status.message.parts.find((p) => p.data).data.price.slice(1)) * 1e6);
    ok(price > 0, `a price is asked first (${price})`);

    // ---- one message, one charge, whatever the header ------------------------------
    // Past ten minutes the paid route itself remembers nothing: the task must.
    for (const [what, first, second] of [["added", null, "own-key-1"], ["dropped", "own-key-2", null], ["changed", "own-key-3", "own-key-4"]]) {
      for (const late of [0, 13 * MIN]) {
        const p = call(`${what}-${late}`), r = await charged(K1, async () => {
          const a = taskOf(await send(p, { key: K1, idem: first }));
          await inject({ clockMs: late });
          const b = taskOf(await send(p, { key: K1, idem: second })); await inject({});
          return [a, b];
        });
        ok(r.n === 1 && r.out[0].id === r.out[1]?.id && answerOf(r.out[1]) === `https://example.com/${what}-${late}`, `the same message with its Idempotency-Key ${what} ${late / MIN} minutes later reads its first task and is charged once (${r.n} charges)`);
      }
    }
    {
      const p = call("own", randomUUID()), again = call("own", randomUUID());
      const r = await charged(K1, async () => { const a = taskOf(await send(p, { key: K1, idem: "own-key-5" })); await inject({ clockMs: 13 * MIN }); const b = taskOf(await send(again, { key: K1, idem: "own-key-5" })); await inject({}); return [a, b]; });
      ok(r.n === 1 && r.out[0].id === r.out[1]?.id, `another messageId with the same Idempotency-Key is still the same call (${r.n} charges)`);
      const listed = (await rpc("ListTasks", { contextId: r.out[0].contextId }, { key: K1 })).result.tasks;
      ok(listed.length === 1 && listed[0].id === r.out[0].id, `...and its context lists one task (${listed.length})`);
      const input = await charged(K1, () => send({ message: { ...p.message, parts: call("other").message.parts } }, { key: K1, idem: "own-key-5" }));
      ok(input.n === 1 && answerOf(taskOf(input.out)) === "https://example.com/other", "control: another input is another call");
      const owner = await charged(K2, () => send(p, { key: K2, idem: "own-key-5" }));
      ok(owner.n === 1 && taskOf(owner.out).id !== r.out[0].id, "control: another buyer's key is another call, never the first buyer's answer");
      const wrong = await send(p, { key: `a402_${"z".repeat(40)}`, idem: "own-key-5" });
      ok(!answerOf(taskOf(wrong)), "...and a key that is not one gets no answer");
      for (const idem of ["own-key-6", null]) {
        const q = call(`twin-${idem}`);
        const two = await charged(K1, async () => { await inject({ handlerMs: 700 }); const t = await Promise.all([send(q, { key: K1, idem }), send(q, { key: K1, idem: idem ? null : "own-key-7" })]); await inject({}); return t.map(taskOf); });
        ok(two.n === 1 && two.out.filter(answerOf).length === 1, `two copies at once, one with the header and one without, are charged once (${two.n}; ${cut(two.out.map(wordsOf))})`);
      }
    }

    // ---- sixty paid tasks from one address -------------------------------------------
    {
      const firstCall = call("sixty-0"), ip = "203.0.113.60";
      const t0 = taskOf(await send(call("sixty-task"), { ip }));
      const run = await charged(K1, async () => {
        const a = taskOf(await send(firstCall, { key: K1, ip })), b = taskOf(await send(on(t0.id, { data: { pay: true } }), { key: K1, ip }));
        await rpc("GetTask", { id: a.id }, { key: K1, ip }); await rpc("GetTask", { id: b.id }, { key: K1, ip });
        const rest = [];
        for (let i = 1; i <= 60; i += 6) for (const r of await Promise.all(Array.from({ length: 6 }, (_, k) => send(call(`sixty-${i + k}`), { key: K1, ip })))) rest.push(r);
        return { a, b, rest: rest.map(taskOf) };
      });
      ok(run.n === 62 && run.out.rest.every((t) => t?.status.state === DONE), `one address pays for 62 calls and is never turned away (${run.n})`);
      for (let i = 0; i < 70; i += 7) await Promise.all(Array.from({ length: 7 }, (_, k) => send(call(`price-${i + k}`), { ip }))); // prices asked, never paid
      await inject({ clockMs: 13 * MIN });
      const again = await charged(K1, async () => [await send(firstCall, { key: K1, ip }), await send(on(t0.id, { data: { pay: true } }), { key: K1, ip })]);
      ok(again.n === 0 && taskOf(again.out[0])?.id === run.out.a.id && answerOf(taskOf(again.out[0])) === "https://example.com/sixty-0", `13 minutes on, the first message sent again answers and is not charged (${again.n} charges)`);
      ok(answerOf(taskOf(again.out[1])) === "https://example.com/sixty-task", `...and so does the {"pay":true} that paid a waiting task (${cut(again.out[1].error)})`);
      ok(!/balance/i.test(wordsOf(taskOf(again.out[0]))) && /balance now \$/.test(wordsOf(run.out.a)), `...the first answer names the balance, and the one read again names none (${wordsOf(taskOf(again.out[0]))})`);
      await inject({ clockMs: 29 * MIN });
      const all = [];
      for (let i = 0; i < 60; i += 6) for (const r of await Promise.all(run.out.rest.slice(i, i + 6).map((t, k) => rpc("GetTask", { id: t.id }, { key: K1, ip: `203.0.114.${i + k}` })))) all.push(r);
      ok(all.every((r, i) => answerOf(r.result) === `https://example.com/sixty-${i + 1}`), `every one is still there at 29 minutes (${all.filter((r) => answerOf(r.result)).length} of 60)`);
      await inject({ clockMs: 31 * MIN });
      ok((await rpc("GetTask", { id: run.out.a.id }, { key: K1, ip })).error, "control: at 31 minutes it is gone");
      await inject({});
    }

    // ---- wallet payments: what a resend gets, and what a failure costs -----------------
    const pay = async (params, ip) => {
      const t = taskOf(await send(params, { ip })), c = disableVendorSpendControls(new x402Client());
      registerExactEvmScheme(c, { signer: privateKeyToAccount(generatePrivateKey()) });
      return { t, meta: { metadata: { "x402.payment.status": "payment-submitted", "x402.payment.payload": await c.createPaymentPayload(t.status.message.metadata["x402.payment.required"]) } } };
    };
    {
      const memory = (extra) => ({ message: { messageId: randomUUID(), role: "ROLE_USER", parts: [{ data: { tool: "memory-write", input: { key: "k", value: "v" } } }], ...extra } });
      const { t, meta } = await pay(memory(), "203.0.113.20"), s0 = settles;
      const paid = taskOf(await send(on(t.id, { text: "payment" }, meta)));
      ok(paid.status.state === DONE && /keeps no answer/.test(wordsOf(paid)) && /GetTask/.test(wordsOf(paid)), `a paid memory call says that its answer is read back from the task alone (${wordsOf(paid)})`);
      const onTask = taskOf(await send(on(t.id, { text: "payment" }, meta)));
      ok(answerOf(paid) === answerOf(onTask) && onTask.artifacts && settles === s0 + 1, "the same payment on its task answers");
      const fresh = taskOf(await send(memory(meta)));
      ok(!fresh.artifacts && fresh.status.state === FAILED && settles === s0 + 1 && /keeps no answer/.test(wordsOf(fresh)) && !/send that request again/.test(wordsOf(fresh)) && /GetTask/.test(wordsOf(fresh)), `...and in a new message is told where the answer is (${wordsOf(fresh)})`);
      const named = await pay(memory(), "203.0.113.23"), idem = { idem: "own-key-8" }, s1 = settles;
      const two = [taskOf(await send(memory(named.meta), idem)), taskOf(await send(memory(named.meta), idem))];
      ok(two.every((x) => x.artifacts) && settles === s1 + 1, `...unless both carry one Idempotency-Key: then it is answered, unsettled (${settles - s1} settled; ${wordsOf(two[1])})`);
      const plain = await pay(call("plain"), "203.0.113.21"), ran = taskOf(await send(on(plain.t.id, { text: "payment" }, plain.meta)));
      ok(ran.status.state === DONE && !/keeps no answer/.test(wordsOf(ran)), "control: a call whose answer is kept says nothing of it");
    }
    {
      const { t, meta } = await pay(call("down"), "203.0.113.22"), s0 = settles;
      await inject({ status: 503 });
      const down = taskOf(await send(on(t.id, { text: "payment" }, meta)));
      await inject({});
      ok(down.status.state === FAILED && settles === s0 && /not charged/.test(wordsOf(down)) && !/check the paying wallet/i.test(wordsOf(down)) && down.status.message.metadata["x402.payment.status"] === "payment-failed", `a tool that answers 503 took nothing, and the task says so (${wordsOf(down)})`);
      const retry = taskOf(await send(call("down", randomUUID(), meta)));
      ok(answerOf(retry) === "https://example.com/down" && settles === s0 + 1, "...and the same payment is still good for the call");
    }

    // ---- truly full: refused before any payment, with the time to wait --------------------
    await srv.stop();
    srv = await boot({ A2A_MAX_TASKS: "1" }); // 40 paid tasks in all, 10 for one address
    const ip = "203.0.113.90", kept = await charged(K1, async () => { const ts = []; for (let i = 0; i < 10; i++) ts.push(taskOf(await send(call(`full-${i}`), { key: K1, ip }))); return ts; });
    ok(kept.n === 10 && kept.out.every((t) => t?.status.state === DONE), "a small server keeps ten paid tasks for one address");
    const no = await charged(K1, () => send(call("full-more"), { key: K1, ip }));
    ok(no.n === 0 && no.out.http === 429 && no.out.retry > 25 * 60 && no.out.retry <= 30 * 60 && /Nothing was run or charged/.test(no.out.error.message) && /minutes/.test(no.out.error.message), `the next is refused before any payment, with the time to wait (${no.out.http}, ${no.out.retry} s: ${no.out.error?.message})`);
    ok((await Promise.all(kept.out.map((t, i) => rpc("GetTask", { id: t.id }, { key: K1, ip: `203.0.115.${i}` })))).every((r) => answerOf(r.result)), "...and all ten are still kept");
    ok(taskOf(await send(call("full-0"), { ip }))?.status.state === "TASK_STATE_INPUT_REQUIRED", "a price can still be asked");
    const other = await charged(K2, () => send(call("full-other"), { key: K2, ip: "203.0.113.91" }));
    ok(other.n === 1 && answerOf(taskOf(other.out)), "another address is served");
    await inject({ clockMs: (no.out.retry + 1) * 1000 });
    const then = await charged(K1, () => send(call("full-more"), { key: K1, ip }));
    ok(then.n === 1 && answerOf(taskOf(then.out)), `after that time the call runs (${cut(then.out.error)})`);
  } catch (e) { ok(false, `${e?.stack || e}\n${srv?.log?.().slice(-1500) || ""}`); } finally {
    await srv?.stop();
    facilitator.closeAllConnections?.(); await new Promise((r) => facilitator.close(r));
    rmSync(TMP, { recursive: true, force: true });
  }
}
