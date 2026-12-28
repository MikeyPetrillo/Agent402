#!/usr/bin/env node
// An answer cut off after it was paid for, at every point it can be cut, in
// every JavaScript package that pays: agent402-client, agent402-mcp, the four
// framework adapters that pay by themselves and agent402-model-provider.
//   - no package says nothing was paid once a payment has left;
//   - the same call made again gets the answer it paid for: one payment;
//   - agent402-mcp keeps that across a restart, in a private file that is
//     emptied once the answer has been read.
// The packages that pay through agent402-client (Eliza, agentkit, strands and
// the rest) are held by its rows. Fake wallets, a local seller
// (./lib/cutting-seller.js), nothing leaves this computer.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { register } from "node:module";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { cuttingSeller, FAULTS } from "./lib/cutting-seller.js";
import { mcpChild } from "./lib/mcp-child.js";
import { waitUntil } from "./lib/wait-until.js";

const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
const { wrapFetchWithPayment } = await import("@x402/fetch");
const { x402Client } = await import("@x402/core/client");
const { registerExactEvmScheme } = await import("@x402/evm/exact/client");
const { Agent402 } = await import("../client/index.js");

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const s = await cuttingSeller();
const signer = () => { const c = new x402Client(); c.setSpendControls?.(false); registerExactEvmScheme(c, { signer: privateKeyToAccount(generatePrivateKey()) }); return c; };
const outcome = (p) => p.then((v) => ({ v }), (e) => ({ e }));
const KEY = `a402_${"K".repeat(32)}`;

// ---- agent402-client
const clients = {
  "cache on": [{}, {}], "cache: false on the call": [{}, { cache: false }], "cache: false on the client": [{ cache: false }, {}],
};
const wallet = (opts = {}) => { const xc = signer(); return new Agent402({ baseUrl: s.url, x402Client: xc, fetch: wrapFetchWithPayment(fetch, xc), ...opts }); };
for (const [name, [make, per]] of Object.entries(clients)) for (const pays of ["wallet", "credits"]) for (const f of FAULTS) for (const times of [1, 3]) {
  s.reset();
  const c = pays === "wallet" ? wallet(make) : new Agent402({ baseUrl: s.url, creditsKey: KEY, ...make });
  await c._loadCatalog();
  for (let i = 0; i < times; i++) s.faults.push(f);
  const one = await outcome(c.call("paid-tool", { q: 1 }, { ...per, timeoutMs: 700 }));
  s.faults.length = 0;
  const two = one.e ? await outcome(c.call("paid-tool", { q: 1 }, per)) : one;
  const spend = c.runSpend();
  ok((!one.e || (one.e.paid === "unknown" && !/nothing was paid|No payment was sent/i.test(one.e.message))) && two.v?.run === 1 && s.charges.length === 1 && spend.totalUsd === 0.01 && spend.heldUsd === 0,
    `client, ${pays}, ${name}, ${f} x${times}: ${one.e ? `${one.e.code} paid=${one.e.paid}, then ` : ""}answer ${two.v?.run ?? two.e?.message}, ${s.charges.length} charged, spent ${spend.totalUsd}, held ${spend.heldUsd}`);
}
{
  s.reset();
  const c = wallet();
  const r = [];
  for (const k of ["key-one", "key-two", "key-two"]) r.push((await c.callWithReceipt("paid-tool", { q: 2 }, { idempotencyKey: k })));
  ok(r[0].result.run === 1 && r[1].result.run === 2 && !r[1].cached && r[2].cached && s.charges.length === 2, `client: a new idempotencyKey buys a fresh answer with the cache on, the same one reads it (${r.map((x) => x.result.run)}, ${s.charges.length} charged)`);
  s.reset();
  const both = await Promise.all([1, 2, 3].map(() => outcome(c.call("paid-tool", { q: 3 }))));
  ok(both.every((x) => x.v?.run === 1) && s.charges.length === 1 && s.seen.length === 1, `client: identical calls at once share one answer (${both.map((x) => x.v?.run ?? x.e?.message)}, ${s.seen.length} paid request)`);
  s.reset();
  s.faults.push("500");
  const mixed = await Promise.all([1, 2].map(() => outcome(c.call("paid-tool", { q: 4 }))));
  ok(mixed.filter((x) => x.v?.run === 1).length === 1 && mixed.filter((x) => x.e?.paid === false).length === 1, "client: one that waited for a call that failed makes its own");
}

// ---- the adapters that pay by themselves
for (const a of ["langchain", "ai-sdk", "openai-agents", "google-adk"]) {
  const { agent402ToolSpec } = await import(`../adapters/${a}/index.js`);
  for (const [pays, opts] of [["x402Client", () => ({ x402Client: signer() })], ["payment fetch", () => ({ fetch: wrapFetchWithPayment(fetch, signer()), maxPerCallUsd: "off" })], ["credits", () => ({ creditsKey: KEY })]]) for (const f of FAULTS.filter((x) => x !== "stall")) for (const times of [1, 3]) {
    s.reset();
    const tool = agent402ToolSpec("agent402_call", { baseUrl: s.url, ...opts() });
    for (let i = 0; i < times; i++) s.faults.push(f);
    const one = await outcome(tool.execute({ slug: "paid-tool", params: { q: 1 } }));
    s.faults.length = 0;
    const two = one.e ? await outcome(tool.execute({ slug: "paid-tool", params: { q: 1 } })) : one;
    const three = await outcome(tool.execute({ slug: "paid-tool", params: { q: 1 } }));
    ok((!one.e || (one.e.paid === "unknown" && !/nothing was paid|No payment was sent/i.test(one.e.message))) && two.v?.run === 1 && three.v?.run === 2 && s.charges.length === 2,
      `${a}, ${pays}, ${f} x${times}: ${one.e ? `${one.e.code} paid=${one.e.paid}, then ` : ""}answer ${two.v?.run ?? two.e?.message}; the next call buys its own (${three.v?.run ?? three.e?.message}, ${s.charges.length} charged)`);
  }
}

// ---- three identical calls at once, every answer lost: three are owed, and each repeat brings one
{
  const runs = (r) => r.map((x) => x.v?.run ?? x.e?.message?.slice(0, 80) ?? x);
  const threeOwed = async (name, call) => {
    for (const how of ["one after another", "at once"]) {
      s.reset();
      for (let i = 0; i < 12; i++) s.faults.push("no-headers");
      const lostAll = await Promise.all([1, 2, 3].map(() => outcome(call())));
      s.faults.length = 0;
      const charged = s.charges.length;
      let back = [];
      if (how === "at once") back = await Promise.all([1, 2, 3].map(() => outcome(call())));
      else for (let i = 0; i < 3; i++) back.push(await outcome(call()));
      const next = await outcome(call());
      ok(lostAll.every((x) => x.e) && charged === 3 && runs(back).sort().join() === "1,2,3" && next.v?.run === 4 && s.charges.length === 4, `${name}: three lost at once, asked again ${how}: ${runs(back)}, then a new one (${next.v?.run ?? next.e?.message}, ${s.charges.length} charged)`);
    }
  };
  const Q = { q: 1 };
  for (const [pays, opts] of [["x402Client", () => ({ x402Client: signer() })], ["credits", () => ({ creditsKey: KEY })]]) {
    const c = new Agent402({ baseUrl: s.url, cache: false, ...opts() });
    await threeOwed(`client, cache off, ${pays}`, () => c.call("paid-tool", Q));
    for (const cache of [true, false]) {
      const k = new Agent402({ baseUrl: s.url, cache, ...opts() });
      s.reset(); s.faults.push("mid", "mid");
      const one = await outcome(k.call("paid-tool", Q));
      k.clearCache();
      const two = await outcome(k.call("paid-tool", Q));
      k.clearCache();
      const three = await outcome(k.call("paid-tool", Q));
      ok(one.e?.paid === "unknown" && two.v?.run === 1 && three.v?.run === 2 && s.charges.length === 2, `client, ${pays}, cache ${cache ? "on" : "off"}: clearCache() keeps an answer still owed, and the next call after it is a new purchase (${runs([two, three])}, ${s.charges.length} charged)`);
    }
    for (const a of ["langchain", "ai-sdk", "openai-agents", "google-adk"]) {
      const { agent402ToolSpec } = await import(`../adapters/${a}/index.js`);
      const tool = agent402ToolSpec("agent402_call", { baseUrl: s.url, ...opts() });
      await threeOwed(`${a}, ${pays}`, () => tool.execute({ slug: "paid-tool", params: Q }));
    }
    const { startProxy } = await import("../openclaw/proxy.js");
    const xc = pays === "credits" ? null : signer();
    const px = await startProxy({ upstream: s.url, port: 0, log: () => {}, ...(xc ? { payFetch: Object.assign(wrapFetchWithPayment(fetch, xc), { x402Client: xc }) } : { creditsKey: KEY }) });
    await threeOwed(`model-provider, ${pays}`, async () => { const r = await fetch(`${px.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }) }); const j = await r.json(); if (!r.ok) throw new Error(j.error?.message); return j; });
    await px.close();
  }
}

// ---- a settlement not proven yet, and a run that failed after its payment was taken: the
// service gives either to the same payment only with the key it was first sent with
{
  const { startProxy } = await import("../openclaw/proxy.js");
  const xc = signer(), px = await startProxy({ upstream: s.url, port: 0, log: () => {}, payFetch: Object.assign(wrapFetchWithPayment(fetch, xc), { x402Client: xc }) });
  const asks = { "model-provider": async () => { const r = await fetch(`${px.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }) }); const j = await r.json(); if (!r.ok) throw new Error(JSON.stringify(j)); return j; } };
  for (const cache of [true, false]) { const c = new Agent402({ baseUrl: s.url, x402Client: signer(), cache }); asks[`client, cache ${cache ? "on" : "off"}`] = (q) => c.call("paid-tool", { q }); }
  for (const a of ["langchain", "ai-sdk", "openai-agents", "google-adk"]) { const { agent402ToolSpec } = await import(`../adapters/${a}/index.js`); const t = agent402ToolSpec("agent402_call", { baseUrl: s.url, x402Client: signer() }); asks[a] = () => t.execute({ slug: "paid-tool", params: { q: 1 } }); }
  for (const [name, ask] of Object.entries(asks)) for (const f of ["unconfirmed", "settled-first"]) {
    s.reset(); s.faults.push(f, f);
    const tries = [];
    for (let i = 0; i < 3; i++) { tries.push(await outcome(ask(f.length))); if (tries.at(-1).v) break; }
    const sends = s.seen.map((x) => `${x.id} ${x.idem}`);
    ok(tries.at(-1).v?.run === 1 && s.charges.length === 1 && s.seen.length === 3 && s.seen[0].id && s.seen[0].idem && new Set(sends).size === 1, `${name}, ${f}: the same payment under the same key until it is answered (${tries.length} calls, ${s.seen.length} sends, ${new Set(sends).size} payment and key, ${s.charges.length} charged${tries.at(-1).e ? `, ${tries.at(-1).e.message.slice(0, 160)}` : ""})`);
  }
  await px.close();
}

// ---- the adapters that pay through agent402-client: the same answers, and its words passed on
{
  const hook = 'let url; export const initialize = (d) => { url = d.url; }; export const resolve = (s, c, next) => s === "agent402-client" ? { url, shortCircuit: true } : next(s, c);';
  register(`data:text/javascript,${encodeURIComponent(hook)}`, { data: { url: new URL("../client/index.js", import.meta.url).href } });
  const at = (a) => import(`../adapters/${a}/index.js`);
  const base = { baseUrl: s.url, creditsKey: KEY }, Q = { q: 1 };
  const via = {};
  for (const a of ["anthropic-tools", "openai-tools", "llamaindex", "strands"]) { const run = (await at(a)).agent402Execute(base); via[a] = () => run("paid-tool", Q); }
  { const z = await import("zod"); const acts = await (await at("agentkit")).agent402Actions({ ...base, zod: z }); const call = acts.find((x) => x.name === "agent402_call"); via.agentkit = async () => JSON.parse(await call.invoke(null, { slug: "paid-tool", params: Q })); }
  { const call = (await (await at("virtuals-game")).agent402FunctionSpecs({ ...base, slugs: [] })).specs.find((x) => x.name === "agent402_call"); via["virtuals-game"] = async () => { const r = await call.executable({ slug: "paid-tool", params: JSON.stringify(Q) }); const t = r.feedback; if (r.status !== "done") throw new Error(t); return JSON.parse(t); }; }
  { const { callAction } = await at("eliza"); const set = { AGENT402_URL: s.url, AGENT402_BASE_URL: s.url, AGENT402_CREDITS_KEY: KEY }; const runtime = { getSetting: (k) => set[k] ?? null }; via.eliza = async () => { const r = await callAction.handler(runtime, { content: { text: "x" } }, null, { parameters: { slug: "paid-tool", params: Q } }); if (!r.success) throw new Error(r.text); return r.data.result; }; }
  for (const [a, call] of Object.entries(via)) {
    s.reset();
    s.faults.push("mid", "mid", "mid");
    const one = await outcome(call());
    s.faults.length = 0;
    const two = await outcome(call()), said = String(one.e?.message || "");
    ok(/Repeating the same call is safe until \d{4}-/.test(said) && !/nothing was (?:paid|charged)/i.test(said) && two.v?.run === 1 && s.charges.length === 1, `${a}, through agent402-client: "${said.slice(-130)}", then answer ${two.v?.run ?? two.e?.message}, ${s.charges.length} charged`);
  }
}

// ---- agent402-model-provider: the local proxy in front of a model call
{
  const { startProxy } = await import("../openclaw/proxy.js");
  for (const [pays, opts] of [["wallet", () => { const xc = signer(); return { payFetch: Object.assign(wrapFetchWithPayment(fetch, xc), { x402Client: xc }) }; }], ["credits", () => ({ creditsKey: KEY })]]) for (const f of FAULTS.filter((x) => x !== "stall")) for (const times of [1, 3]) {
    s.reset();
    const p = await startProxy({ upstream: s.url, port: 0, log: () => {}, ...opts() });
    const ask = async (stream = false) => { const r = await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }], ...(stream ? { stream: true } : {}) }) }); const t = await r.text(); return { status: r.status, t, j: (() => { try { return JSON.parse(t); } catch { return null; } })() }; };
    for (let i = 0; i < times; i++) s.faults.push(f);
    const one = await ask().catch((e) => ({ cut: e }));
    s.faults.length = 0;
    const said = one.j?.error?.message || "";
    const two = one.status === 200 ? one : await ask();
    ok((one.status === 200 ? one.j?.run === 1 : one.status === 502 && /payment|credits key/i.test(said) && /again/i.test(said) && !/nothing was paid/i.test(said)) && two.j?.run === 1 && s.charges.length === 1,
      `model-provider, ${pays}, ${f} x${times}: ${one.status ?? one.cut?.message} ${said.slice(0, 160)}; then ${two.j?.run ?? two.status}, ${s.charges.length} charged`);
    if (times === 1 && f === "mid") {
      s.reset(); s.faults.push("mid");
      const cut = await ask(true).then((r) => r, (e) => ({ cut: e }));
      ok(Boolean(cut.cut), `model-provider, ${pays}: a stream cut on the way ends as a broken connection, never as a whole answer (${cut.cut ? "broken" : `${cut.status}, ${cut.t?.length} bytes`})`);
    }
    if (times === 1 && f === "mid") {
      s.reset(); s.faults.push("slow");
      await fetch(`${p.baseUrl}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: "auto", messages: [{ role: "user", content: "hi" }] }), signal: AbortSignal.timeout(150) }).catch(() => {});
      await wait(700);
      const after = await ask(), next = await ask();
      ok(after.j?.run === 1 && next.j?.run === 2 && s.charges.length === 2, `model-provider, ${pays}: a client that hung up collects its answer once, then buys anew (${after.j?.run}, ${next.j?.run}, ${s.charges.length} charged)`);
    }
    await p.close();
  }
}

// ---- agent402-mcp
{
  const dir = mkdtempSync(join(tmpdir(), "lost-body-mcp-"));
  const start = (env) => mcpChild({ url: s.url, dir, env });
  const openFile = join(dir, "cfg", "unread.json");
  const spentMicro = () => { try { return Object.values(JSON.parse(readFileSync(join(dir, "cfg", "spend.json"), "utf8")).days || {}).reduce((a, b) => a + (typeof b === "number" ? b : 0), 0); } catch { return -1; } };
  // The package clears a kept answer and counts a spend just after its reply is
  // written: each is waited for, then read once more for one too many.
  const soon = async (done) => { await waitUntil(done, { deadlineMs: 10_000, stepMs: 20 }).catch(() => {}); await wait(100); };
  const spentOver = async (over) => { await soon(() => spentMicro() > over); return spentMicro(); };
  const rows = () => (existsSync(openFile) ? JSON.parse(readFileSync(openFile, "utf8")).unread.length : 0);
  const cleared = async () => { await soon(() => rows() === 0); return rows() === 0; };
  let q = 0;
  try {
    for (const [pays, env] of [["wallet", { AGENT_KEY: generatePrivateKey() }], ["credits", { AGENT402_CREDITS_KEY: KEY }]]) {
      let m = await start(env);
      for (const f of FAULTS.filter((x) => x !== "stall")) for (const [times, restart] of [[1, false], [3, false], [3, "restarted"], [3, "restarted, the new one started first"], [3, "asked beside it, both running"]]) {
        s.reset(); q++;
        for (let i = 0; i < times; i++) s.faults.push(f);
        const one = await m.call(q);
        s.faults.length = 0;
        const held = rows(), mode = held && process.platform !== "win32" ? (statSync(openFile).mode & 0o777).toString(8) : "600";
        let old = null; const s0 = spentMicro();
        if (restart === "restarted") { await m.stop(); m = await start(env); }
        else if (restart) { old = m; m = await start(env); if (!/both/.test(restart)) { await old.stop(); old = null; } }
        const two = one.err ? await m.call(q) : one;
        const says = !one.err || (/(payment|credits key)/i.test(one.text) && /same call/i.test(one.text) && /\d{4}-\d\d-\d\dT/.test(one.text) && !/nothing was (?:paid|charged)/i.test(one.text));
        ok(says && two.run === 1 && s.charges.length === 1 && (!one.err || held === 1) && mode === "600" && await cleared(),
          `mcp, ${pays}, ${f} x${times}${restart ? `, ${restart}` : ""}: ${one.err ? `"${one.text.slice(0, 230)}", then ` : ""}answer ${two.run ?? two.text.slice(0, 120)}, ${s.charges.length} charged, ${rows()} kept (mode ${mode})`);
        if (old) {
          // The answer has been read, by the second server, so the first one's next
          // same call is a new purchase too, never the old answer.
          const s1 = one.err ? await spentOver(s0) : (await wait(150), spentMicro()), each = s1 - s0, again = await old.call(q), next = await m.call(q), s2 = await spentOver(one.err ? s1 + 2 * each - 1 : s1);
          ok(again.run === 2 && next.run === 3 && s.charges.length === 3 && (!one.err || each > 0) && (one.err ? s2 - s1 === 2 * each : s2 > s1), `...its answer read by one server, the same call is a new purchase on both, never the old answer; each counts once toward the daily cap (${again.run}, ${next.run}, ${s.charges.length} charged, ${each} and ${s2 - s1} micro-dollars)`);
          await old.stop();
        }
      }
      for (const mode of ["kept", "dropped"]) for (const times of [1, 3]) {
        s.reset(); s.files = mode; q++;
        for (let i = 0; i < times; i++) s.faults.push(times === 3 ? "no-headers" : "mid");
        const one = await m.call(q);
        s.faults.length = 0;
        const two = one.err && /same call/i.test(one.text) ? await m.call(q) : one;
        ok((mode === "kept" ? !two.err : two.err && /not held here/.test(two.text) && /new charge/.test(two.text) && !/outcome is unknown|stays held/.test(two.text)) && s.charges.length === 1 && await cleared(),
          `mcp, ${pays}, file ${mode}, cut x${times}: ${two.err ? `"${two.text.slice(-200)}"` : "the file"}, ${s.charges.length} charged, ${rows()} kept`);
      }
      s.files = null;
      if (pays !== "credits") for (const f of ["unconfirmed", "settled-first"]) {
        s.reset(); q++; s.faults.push(f); if (f === "unconfirmed") s.faults.push(f); // a run that failed is sent again at once
        const sends = s.faults.length + 1; let got = null; for (let i = 0; i < 3 && !got?.run; i++) got = await m.call(q);
        ok(got.run === 1 && s.charges.length === 1 && s.seen.length === sends && new Set(s.seen.map((x) => `${x.id} ${x.idem}`)).size === 1, `mcp, ${pays}, ${f}: the same payment under the same key until it is answered (${s.seen.length} sends, ${s.charges.length} charged, ${got.err ? JSON.stringify(got.err).slice(0, 200) : got.run})`);
      }
      s.reset(); q++; for (let i = 0; i < 6; i++) s.faults.push("no-headers");
      const threeLost = await Promise.all([1, 2, 3].map(() => m.call(q)));
      s.faults.length = 0;
      const backs = []; for (let i = 0; i < 4; i++) backs.push((await m.call(q)).run);
      ok(threeLost.every((x) => x.err) && backs.slice(0, 3).sort().join() === "1,2,3" && backs[3] === 4 && s.charges.length === 4 && await cleared(), `mcp, ${pays}: three identical calls lost at once are each answered by a repeat, then a new one (${backs}, ${s.charges.length} charged)`);
      // A repeat sent while the first copy still runs in the same server.
      s.reset(); q++; s.faults.push("running");
      await wait(300);
      const s0 = spentMicro(), first = m.call(q);
      await wait(700);
      const beside = await m.call(q), one = await first, after = await m.call(q);
      ok(beside.err && !/safe until/i.test(beside.text) && one.run === 1 && after.run === 2 && s.charges.length === 2 && await cleared() && await spentOver(s0 + 19_999) - s0 === 20_000,
        `mcp, ${pays}, repeated while it runs: "${beside.text.slice(0, 260)}", then the first brings its answer (${one.run}) and the next same call is a new purchase, not the old answer (${after.run ?? after.text.slice(0, 120)}, ${s.charges.length} charged, ${spentMicro() - s0} micro-dollars)`);
      await m.stop();
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
// ---- unread.json: a row leaves when its ten minutes are over, whoever wrote it
{
  const { createUnread, UNREAD_MS } = await import("../mcp/unread.js");
  const dir = mkdtempSync(join(tmpdir(), "unread-")), file = join(dir, "unread.json"), at = (o) => createUnread({ file, secret: "s", base: "b", ...o });
  try {
    let t = 1e12; const now = () => t, count = () => JSON.parse(readFileSync(file, "utf8")).unread.length;
    const a = at({ pid: 111, now, alive: () => true }), b = at({ pid: 222, now, alive: () => true }), other = at({ pid: 333, now, alive: () => false, secret: "another wallet" });
    const row = a.sent("call", { idem: "k", usd: 1 });
    ok(b.find("call") === null, "unread: a call another server is still waiting for is not its lost one");
    t += 60_000; a.lost(row);
    ok(b.find("call")?.idem === "k" && b.find("call").until === 1e12 + UNREAD_MS && other.find("call") === null && at({ pid: 444, now, alive: () => true }).find("call")?.idem === "k", "unread: once lost, any server with the same key repeats it, until ten minutes after the send; one with another wallet never finds it");
    const c = at({ pid: 888, now, alive: () => true }), theirs = b.find("call"), again = c.find("call");
    ok(b.done(theirs) === true && c.done(again) === false && a.done(row) === false && count() === 0, "unread: servers that end the same row at once count its payment once");
    ok(a.find("call") === null && b.find("call") === null && c.find("call") === null, "unread: ...and none of them sends it again");
    // Lost again by a repeat while the first copy still runs: that caller was told to repeat it.
    const run = a.sent("call", { idem: "k3", usd: 1 }), copy = a.find("call");
    a.lost(copy);
    ok(a.done(run) === true && a.find("call")?.idem === "k3" && a.done(a.find("call")) === false && a.find("call") === null && count() === 0, "unread: a repeat that was cut while the first copy ran is still answered from the same payment, counted once");
    const run2 = a.sent("call", { idem: "k4", usd: 1 }), copy2 = a.find("call");
    ok(a.done(run2) === true && a.lost(copy2) && a.find("call")?.idem === "k4" && a.done(copy2) === false && count() === 0, "unread: ...and so is one cut just after the first copy ended");
    a.lost(a.sent("call", { idem: "k5", usd: 1 }));
    rmSync(file);
    ok(a.find("call")?.idem === "k5", "unread: a file that was removed does not make a repeat pay again");
    a.lost(a.find("call"));
    a.lost(a.sent("call", { idem: "k2", usd: 1 }));
    t += UNREAD_MS + 1; at({ pid: 555, now }).sweep();
    ok(count() === 0 && b.find("call") === null, "unread: a row past its time leaves the file when a server starts");
    const near = at({ pid: 666 }), due = near.sent("due", { idem: "d" });
    writeFileSync(file, readFileSync(file, "utf8").replace(String(due.until), String(Date.now() + 200)), { mode: 0o600 });
    at({ pid: 777 }).sweep(); await wait(1500);
    ok(count() === 0, "unread: ...and while one runs, when it is due");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- an answer that is a file: kept, it arrives; not kept, the one charge is
// counted, the package says what the service says, and nothing is bought again
{
  const runOf = (v) => Number(/run (\d+);/.exec(Buffer.from(v?.bytes?.buffer ? v.bytes : v?.bytes ?? v?.base64 ?? "", typeof v?.base64 === "string" && !v?.bytes ? "base64" : undefined).toString("latin1"))?.[1] ?? NaN);
  const told = (e) => /not held here/.test(e?.message || "") && /new charge/.test(e?.message || "") && !/nothing was paid|No payment was sent/i.test(e?.message || "") && e.paid === true;
  const makers = {
    client: (pays) => { const c = pays === "wallet" ? wallet() : new Agent402({ baseUrl: s.url, creditsKey: KEY }); return { ask: () => outcome(c.call("paid-tool", { q: 1 })), count: () => { const x = c.runSpend(); return [x.totalUsd, x.heldUsd]; } }; },
  };
  for (const a of ["langchain", "ai-sdk", "openai-agents", "google-adk"]) {
    const { agent402ToolSpec } = await import(`../adapters/${a}/index.js`);
    makers[a] = (pays) => { const o = pays === "wallet" ? { x402Client: signer() } : { creditsKey: KEY }; const t = agent402ToolSpec("agent402_call", { baseUrl: s.url, dailyLimitUsd: 0.015, ...o }); return { ask: (q = 1) => outcome(t.execute({ slug: "paid-tool", params: { q } })), capped: true }; };
  }
  for (const [name, make] of Object.entries(makers)) for (const pays of ["wallet", "credits"]) for (const mode of ["kept", "dropped"]) for (const times of [1, 3]) {
    s.reset(); s.files = mode;
    const p = make(pays);
    for (let i = 0; i < times; i++) s.faults.push(times === 3 ? "no-headers" : "mid");
    const one = await p.ask();
    s.faults.length = 0;
    const two = one.e && one.e.paid !== true ? await p.ask() : one, last = two.e || null, L = `file ${mode}, ${name}, ${pays}, cut x${times}`;
    ok((mode === "kept" ? two.v && (Number.isNaN(runOf(two.v)) ? JSON.stringify(two.v).length > 20 : runOf(two.v) === 1) : told(last)) && s.charges.length === 1 && (times === 1 || name === "client" || one.e?.paid === "unknown"),
      `${L}: ${one.e ? `paid=${one.e.paid}, ` : ""}${two.v ? "the file" : `"${String(last?.message).slice(0, 110)}" paid=${last?.paid}`}, ${s.charges.length} charged`);
    if (p.count) { const [spent, held] = p.count(); ok(spent === 0.01 && held === 0, `${L}: counts ${spent} spent, ${held} held`); }
    if (p.capped) { const more = await p.ask(2); ok(more.e?.code === "SPENDING_LIMIT" && s.charges.length === 1, `${L}: the charge counts against the daily limit (${more.e?.code ?? "bought"})`); }
  }
  s.files = null;
}

await wait(10);
await s.stop();
console.log(`\n${fail ? "FAILED" : "PASSED"} - ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
