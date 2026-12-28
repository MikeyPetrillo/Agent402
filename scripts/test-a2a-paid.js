#!/usr/bin/env node
// The A2A endpoint on the REAL server in paid mode, from discovery to a paid
// result, against a stub facilitator that counts /verify and /settle.
//
//   node scripts/test-a2a-paid.js
//
//  - the card is served, names /a2a and is a valid A2A 1.0 card; every surface
//    that names the endpoint does so;
//  - a real wallet signs the offer a task carries: one verify, one settle, the
//    receipt on the task, one sale booked on the a2a path;
//  - a payment the facilitator refuses, one whose settlement fails and a call
//    whose handler fails settle nothing and return no result;
//  - the same signed payment sent again settles nothing more;
//  - a second server with the switch off serves no card, no endpoint and no
//    surface that claims one.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { bootServer } from "./lib/boot-server.js";
import { a2aFindings } from "./lib/a2a-schema.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const cut = (v) => JSON.stringify(v ?? null).slice(0, 300);
const NET = "eip155:8453";
const EXT = "https://github.com/google-agentic-commerce/a2a-x402/blob/main/spec/v0.2";
const TMP = mkdtempSync(join(tmpdir(), "a2a-paid-"));
const SALES_DB = join(TMP, "sales.db");
const counts = { verify: 0, settle: 0 }, stub = { invalid: null, refuse: null };
const facilitator = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    const reply = (o) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: NET }], extensions: [], signers: {} });
    if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
    let p = {}; try { p = JSON.parse(b || "{}"); } catch { /* ignore */ }
    const payer = p.paymentPayload?.payload?.authorization?.from;
    if (req.url === "/verify") { counts.verify++; return reply(stub.invalid ? { isValid: false, invalidReason: stub.invalid, payer } : { isValid: true, payer }); }
    if (req.url === "/settle") { counts.settle++; return reply(stub.refuse ? { success: false, errorReason: stub.refuse, transaction: "", network: NET, payer } : { success: true, transaction: `0x${counts.settle.toString(16).padStart(64, "0")}`, network: NET, payer }); }
    return reply({});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const ENV = {
  FREE_MODE: "", NODE_ENV: "test", BASE_URL: "https://agent402.tools", TRUST_PROXY_HOPS: "1",
  WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
  FACILITATOR_URL: FAC, PAYAI_FACILITATOR_URL: FAC, PAYMENT_SETTLE_FALLBACK: "", AGENT402_BASE_RPC: `${FAC}/rpc`, EVM_RPC_8453: `${FAC}/rpc`, FACILITATOR_GAS_CHECK: "off",
  CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
  MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", ROBINHOOD_RELAYER_KEY: "", POSTHOG_API_KEY: "",
  REDIS_URL: "", STATE_DATABASE_URL: "", TARGET_URL: "", STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
  MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off", SALES_LEDGER_DB: SALES_DB, REFUND_DB_DIR: TMP,
};
let srv = null, off = null;
try {
  srv = await bootServer({ stores: "a2a-paid", args: ["--import", "./scripts/lib/loopback-only-preload.js"], env: { ...ENV, A2A_ENDPOINT: "on" } });
  const card = await (await fetch(`${srv.url}/.well-known/agent-card.json`)).json();
  const f = a2aFindings("AgentCard", card);
  ok(f.length === 0 && card.supportedInterfaces[0].url === "https://agent402.tools/a2a" && card.capabilities.extensions[0].uri === EXT, `the served card is a valid 1.0 card naming /a2a and the payment extension (${f.join("; ")})`);
  ok(cut(await (await fetch(`${srv.url}/.well-known/agent.json`)).json()) === cut(card), "agent.json is the same card");
  const text = async (s, p) => (await fetch(s.url + p)).text();
  const NAMES = { "/llms.txt": "/.well-known/agent-card.json", "/llms-full.txt": "/a2a", "/agents.md": "/a2a", "/robots.txt": "/.well-known/agent-card.json", "/.well-known/api-catalog": "/a2a", "/.well-known/agent-registration.json": "agent-card.json", "/company": "/.well-known/agent-card.json", "/docs/A2A": "/a2a", "/sitemap.xml": "/docs/A2A" };
  for (const [p, want] of Object.entries(NAMES)) ok((await text(srv, p)).includes(want), `${p} names it while it is served`);

  let n = 0;
  const send = async (parts, { metadata, taskId, headers = {} } = {}) => {
    const r = await fetch(`${srv.url}${new URL(card.supportedInterfaces[0].url).pathname}`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0", "a2a-extensions": EXT, "x-forwarded-for": "203.0.113.7", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method: "SendMessage", params: { message: { messageId: randomUUID(), role: "ROLE_USER", parts, ...(metadata ? { metadata } : {}), ...(taskId ? { taskId } : {}) } } }) });
    const j = await r.json();
    const bad = j.result ? a2aFindings("SendMessageResponse", j.result) : [];
    if (bad.length) ok(false, `an answer is not a valid SendMessageResponse: ${bad.join("; ")}`);
    return j;
  };
  const found = await send([{ text: "store a value under a key for later" }]);
  const row = found.result.message.parts[1].data.tools.find((t) => t.tool === "memory-write");
  ok(row && /^\$/.test(row.price) && row.payWith.join() === "x402", `a search finds a priced tool, its price and how it is paid (${cut(found.result.message.parts[1].data.tools.map((t) => t.tool))})`);

  const buyer = privateKeyToAccount(generatePrivateKey());
  const signer = new x402Client(); registerExactEvmScheme(signer, { signer: buyer });
  const callFor = (input) => [{ data: { tool: "memory-write", input } }];
  const quote = async (input) => { const t = (await send(callFor(input))).result.task; return { t, offer: t.status.message.metadata["x402.payment.required"] }; };
  const payWith = async (payload, taskId) => send([{ text: "payment" }], { taskId, metadata: { "x402.payment.status": "payment-submitted", "x402.payment.payload": payload } });

  const q1 = await quote({ key: "a2a", value: "first" });
  ok(q1.t.status.state === "TASK_STATE_INPUT_REQUIRED" && q1.offer.accepts.some((a) => a.network === NET) && counts.verify === 0, `the first ask is a waiting task with the route's own offer (${cut(q1.offer?.accepts?.[0])})`);
  const signed = await signer.createPaymentPayload(q1.offer);
  const paid = await payWith(signed, q1.t.id);
  const done = paid.result?.task;
  ok(done?.status.state === "TASK_STATE_COMPLETED" && done.artifacts.length === 1 && counts.verify === 1 && counts.settle === 1, `a signed payment runs the task: ${counts.verify} verify, ${counts.settle} settle (${cut(paid)})`);
  ok(done?.status.message.metadata["x402.payment.status"] === "payment-completed" && done.status.message.metadata["x402.payment.receipts"][0].transaction === `0x${"1".padStart(64, "0")}`, "the settlement receipt is on the task");
  const sales = () => { const db = new Database(SALES_DB, { readonly: true }); try { return db.prepare("SELECT slug, via FROM sales").all(); } finally { db.close(); } };
  ok(await waitUntil(() => { try { return sales().length === 1; } catch { return false; } }, { timeoutMs: 10_000 }) && sales()[0].via === "a2a" && sales()[0].slug === "memory-write", `one sale is booked, on the a2a path (${cut(sales())})`);

  const again = await payWith(signed, q1.t.id);
  ok(cut(again.result?.task) === cut(done) && counts.settle === 1 && counts.verify === 1, `the same payment on the finished task answers that task, unsettled (${cut(again.error)})`);
  const empty = (await send([{ data: { tool: "memory-write", input: {} } }])).result.task;
  ok(empty.status.state === "TASK_STATE_FAILED" && empty.status.message.parts[1].data.missing.includes("key"), `a call with no input gets no price (${cut(empty.status.message.parts[0].text)})`);
  const replay = await send(callFor({ key: "a2a", value: "first" }), { metadata: { "x402.payment.payload": signed } });
  ok(counts.settle === 1 && replay.result?.task.status.state === "TASK_STATE_FAILED" && !replay.result.task.artifacts && sales().length === 1, `the same payment on a new call settles nothing (${cut(replay.result?.task.status.message.parts[0])})`);

  const settle0 = counts.settle;
  stub.invalid = "invalid_exact_evm_payload_signature";
  const q2 = await quote({ key: "a2a", value: "second" });
  const bad = (await payWith(await signer.createPaymentPayload(q2.offer), q2.t.id)).result.task;
  stub.invalid = null;
  ok(bad.status.state === "TASK_STATE_FAILED" && bad.status.message.metadata["x402.payment.error"] === "INVALID_SIGNATURE" && !bad.artifacts && counts.settle === settle0, `a payment that does not verify settles nothing (${cut(bad.status.message.parts[0])})`);
  stub.refuse = "insufficient_funds";
  const q3 = await quote({ key: "a2a", value: "third" });
  const unsettled = (await payWith(await signer.createPaymentPayload(q3.offer), q3.t.id)).result.task;
  stub.refuse = null;
  ok(unsettled.status.state === "TASK_STATE_FAILED" && !unsettled.artifacts && unsettled.status.message.metadata["x402.payment.status"] !== "payment-completed" && !("x402.payment.required" in unsettled.status.message.metadata) && sales().length === 1, `a settlement that fails returns no result, no new offer and no sale (${cut(unsettled.status.message)})`);
  const settle1 = counts.settle;
  const q4 = await quote({ key: "", value: "x" });
  const broken = q4.t.status.state === "TASK_STATE_INPUT_REQUIRED" ? (await payWith(await signer.createPaymentPayload(q4.offer), q4.t.id)).result.task : q4.t;
  ok(broken.status.state === "TASK_STATE_FAILED" && counts.settle === settle1 && sales().length === 1, `wrong input on a paid call settles nothing (${cut(broken.status.message.parts[0])})`);

  const over = await fetch(`${srv.url}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0" }, body: JSON.stringify({ x: "y".repeat(120_000) }) });
  const parse = await fetch(`${srv.url}/a2a`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" });
  ok(over.status === 413 && (await over.json()).error.code === -32600 && parse.status === 400 && (await parse.json()).error.code === -32700 && parse.headers.get("access-control-allow-origin") === "*", "the server's own body refusals are JSON-RPC errors a browser client can read");

  off = await bootServer({ stores: "a2a-off", args: ["--import", "./scripts/lib/loopback-only-preload.js"], env: { ...ENV, SALES_LEDGER_DB: join(TMP, "off.db"), A2A_ENDPOINT: "" } });
  for (const p of ["/.well-known/agent-card.json", "/.well-known/agent.json", "/docs/A2A"]) ok((await fetch(off.url + p)).status === 404, `switch off: ${p} is 404`);
  ok((await fetch(`${off.url}/a2a`, { method: "POST", headers: { "content-type": "application/json", "a2a-version": "1.0" }, body: "{}" })).status === 404, "switch off: /a2a is 404");
  for (const p of ["/llms.txt", "/llms-full.txt", "/agents.md", "/robots.txt", "/.well-known/api-catalog", "/.well-known/agent-registration.json", "/company", "/docs", "/docs/MCP-Connector", "/sitemap.xml", "/guides/agent-to-agent-payments", "/changelog"]) {
    const t = (await text(off, p)).split("\n").filter((l) => /agent-card\.json|\/a2a\b|docs\/A2A|"A2A"|agent\.json/.test(l) && !/A2A_ENDPOINT/.test(l) && !/a2a-card-(?:fetch|validate)/.test(l) && !/Discover and fetch a site's A2A/.test(l));
    ok(t.length === 0, `switch off: ${p} claims no A2A endpoint${t.length ? ` (${cut(t[0].slice(0, 200))})` : ""}`);
  }
} catch (e) { ok(false, `${e?.stack || e}\n${srv?.log?.().slice(-1500) || ""}`); } finally {
  await srv?.stop(); await off?.stop();
  facilitator.closeAllConnections?.(); await new Promise((r) => facilitator.close(r));
  rmSync(TMP, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
