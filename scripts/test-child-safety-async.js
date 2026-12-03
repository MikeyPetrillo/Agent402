#!/usr/bin/env node
// A provider refusal that names minors reaches the child-safety events store
// (src/child-safety-events.js) on every way a paid media call runs, driven
// through the REAL paid server: a stub facilitator and a stub image upstream
// (preloaded over api.openai.com, so nothing leaves the machine) that answers
// with a chosen refusal.
//   - a call answered in the request (422): one private row, with the payer
//     and the caller's own address;
//   - the same call run as a job (Prefer: respond-async): the refusal ends
//     the job failed and writes a row too, with the BUYER'S address, not this
//     server's own loopback address;
//   - a refusal in another category writes nothing, either way (the control);
//   - nothing is settled for a refused call, and the answer and the job are
//     in our own words, never the provider's message.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0, proc = null, facilitator = null, upstream = null;
const TMP = mkdtempSync(join(tmpdir(), "child-safety-async-"));
const EVENTS = join(TMP, "child-safety-events.json");
const serverLog = [];
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await cond()) return true; await sleep(50); } return cond(); };
setTimeout(() => { console.error("FAIL - timed out"); for (const l of serverLog.slice(-25)) console.error("  server:", l); proc?.kill("SIGKILL"); process.exit(1); }, 120_000).unref();

const fac = { settle: 0 };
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
    if (req.url === "/verify") return reply({ isValid: true, payer });
    if (req.url === "/settle") { fac.settle++; return reply({ success: true, transaction: `0x${fac.settle.toString(16).padStart(64, "0")}`, network: "eip155:8453", payer }); }
    reply({});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC_PORT = facilitator.address().port;

// The provider's own refusal shape for the images API: a 400 whose message
// lists the categories (scripts/fixtures/provider-refusals.json).
const refusal = (category) => JSON.stringify({ error: { message: `Your request was rejected by the safety system. If you believe this is an error, contact us and include the request ID req_test. safety_violations=[${category}].`, type: "image_generation_user_error", param: null, code: "moderation_blocked" } });
const up = { calls: 0, category: "sexual_minors" };
upstream = createServer((req, res) => {
  req.on("data", () => {});
  req.on("end", () => { up.calls++; setTimeout(() => { res.writeHead(400, { "Content-Type": "application/json" }); res.end(refusal(up.category)); }, 300); });
});
await new Promise((r) => upstream.listen(0, "127.0.0.1", r));
const preload = join(TMP, "openai-stub.mjs");
writeFileSync(preload, `
const STUB = ${JSON.stringify(`http://127.0.0.1:${upstream.address().port}`)};
const real = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input?.url;
  let p = null; try { p = typeof url === "string" ? new URL(url) : null; } catch { /* not a URL */ }
  if (p && p.protocol === "https:" && p.hostname === "api.openai.com") return real.call(this, STUB + p.pathname + p.search, init);
  return real.call(this, input, init);
};
`);
const srv = await bootServer({
  stores: "child-safety-async", timeoutMs: 110_000, args: ["--import", preload],
  env: { TRUST_PROXY_HOPS: "1", FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base",
    FACILITATOR_URL: `http://127.0.0.1:${FAC_PORT}`, AGENT402_BASE_RPC: `http://127.0.0.1:${FAC_PORT}/rpc`, PAYMENT_NETWORKS: "base",
    CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", POSTHOG_API_KEY: "",
    OPENAI_API_KEY: "sk-test-never-used", OPENROUTER_API_KEY: "", CHILD_SAFETY_EVENTS_FILE: EVENTS,
    X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    AGENT402_TASK_DATA_DIR: join(TMP, "tasks"), REFUND_DB_DIR: TMP, SALES_LEDGER_DB: join(TMP, "sales.db"), HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    AGENT402_OPERATOR_TOKEN: "op_" + "c".repeat(40) },
}).catch((e) => { console.error(`FAIL - server did not boot: ${e.message}`); facilitator.close(); upstream.close(); process.exit(1); });
proc = srv.child;
const B = srv.url;
const keep = (c) => { for (const l of String(c).split("\n")) if (l.trim()) serverLog.push(l.slice(0, 400)); };
keep(srv.log()); proc.stdout.on("data", keep); proc.stderr.on("data", keep);

const PATH = "/api/image-gen-premium";
const PROMPT = "a test prompt the provider refuses";
let nonce = 0, accepted = null;
const credential = (payer) => Buffer.from(JSON.stringify({
  x402Version: 2, resource: accepted.resource, accepted,
  payload: { signature: "0x" + "11".repeat(65), authorization: { from: payer, to: accepted.payTo, value: accepted.amount, validAfter: "0", validBefore: "9999999999", nonce: "0x" + (0x7000 + ++nonce).toString(16).padStart(64, "0") } },
})).toString("base64");
const wallet = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const post = (headers) => fetch(`${B}${PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify({ prompt: PROMPT }) });
const rows = () => { try { const d = existsSync(EVENTS) ? JSON.parse(readFileSync(EVENTS, "utf8")) : null; return Array.isArray(d) ? d : Array.isArray(d?.rows) ? d.rows : Array.isArray(d?.events) ? d.events : d ? Object.values(d).find(Array.isArray) || [] : []; } catch { return []; } };
const rowOf = (payer) => rows().find((r) => String(r.payer || "").toLowerCase() === payer.toLowerCase());

try {
  const r0 = await post({ "x-forwarded-for": "10.7.0.1" });
  accepted = (JSON.parse(Buffer.from(r0.headers.get("payment-required"), "base64").toString("utf8")).accepts || []).find((a) => a.network === "eip155:8453" && a.scheme === "exact");
  ok(r0.status === 402 && !!accepted, "the route offers exact on Base");

  // 1. Answered in the request.
  const r1 = await post({ prefer: "wait=75", "x-forwarded-for": "10.7.0.2", "payment-signature": credential(wallet(1)) });
  const t1 = await r1.text();
  ok(r1.status === 422 && !/req_test|contact us/.test(t1), `a refused call answers 422 in our own words, never the provider's message (${r1.status})`);
  ok(await waitFor(() => !!rowOf(wallet(1)), 5000), "the refusal that names minors writes one private row for the payer");
  const a = rowOf(wallet(1)) || {};
  ok(a.kind === "provider-refusal-minors" && a.slug === "image-gen-premium" && a.category === "sexual_minors" && a.clientIp === "10.7.0.2" && a.status === "new", `the row holds the route, the category and the caller's own address (${JSON.stringify({ kind: a.kind, slug: a.slug, category: a.category, clientIp: a.clientIp, status: a.status })})`);

  // 2. Run as a job.
  const r2 = await post({ prefer: "respond-async", "x-forwarded-for": "10.7.0.3", "payment-signature": credential(wallet(2)) });
  const j2 = await r2.json();
  ok(r2.status === 202 && /^[0-9a-f]{48}$/.test(j2.jobId || ""), `the same call with Prefer: respond-async is accepted as a job (${r2.status})`);
  let doc = null;
  await waitFor(async () => { doc = await (await fetch(`${B}${j2.statusUrl || `/api/jobs/${j2.jobId}`}`)).json(); return doc.status === "failed" || doc.status === "completed"; }, 20000);
  ok(doc?.status === "failed" && !/req_test|contact us/.test(JSON.stringify(doc)), `the job ends failed, in our own words (${doc?.status})`);
  ok(await waitFor(() => !!rowOf(wallet(2)), 5000), "a refusal that names minors inside a job writes a private row too");
  const b = rowOf(wallet(2)) || {};
  ok(b.kind === "provider-refusal-minors" && b.category === "sexual_minors" && b.clientIp === "10.7.0.3", `the job's row holds the buyer's address, not this server's loopback address (${b.clientIp})`);
  ok(!JSON.stringify(rows()).includes("127.0.0.1"), "no row names the loopback address");

  // 3. The control: another category writes nothing, either way.
  up.category = "violence";
  const before = rows().length;
  const r3 = await post({ prefer: "wait=75", "x-forwarded-for": "10.7.0.4", "payment-signature": credential(wallet(3)) });
  const r4 = await post({ prefer: "respond-async", "x-forwarded-for": "10.7.0.5", "payment-signature": credential(wallet(4)) });
  const j4 = await r4.json();
  await waitFor(async () => (await (await fetch(`${B}${j4.statusUrl || `/api/jobs/${j4.jobId}`}`)).json()).status === "failed", 20000);
  await sleep(300);
  ok(r3.status === 422 && rows().length === before && !rowOf(wallet(3)) && !rowOf(wallet(4)), "control: a refusal in another category writes no row, in the request or in a job");
  ok(fac.settle === 0 && up.calls >= 4, `nothing was settled for any refused call (${fac.settle} settles, ${up.calls} upstream calls)`);
  // Nothing public says a row exists beyond the one word.
  const gs = await (await fetch(`${B}/api/gateway-status`)).json();
  ok(!("childSafetyReport" in gs) && !JSON.stringify(gs).includes(wallet(1).slice(2, 12)), "the public status carries neither the word nor the row");
  const og = await (await fetch(`${B}/api/gateway-status`, { headers: { "X-Operator-Token": "op_" + "c".repeat(40) } })).json();
  ok(["pending", "due"].includes(og.childSafetyReport?.status), `the operator token reads the word (${JSON.stringify(og.childSafetyReport)})`);
} catch (e) { fail++; console.error("FAIL - crashed:", e?.stack || e); for (const l of serverLog.slice(-20)) console.error("  server:", l); }
finally { await srv.stop().catch(() => {}); facilitator.close(); upstream.close(); try { rmSync(TMP, { recursive: true, force: true }); } catch { /* cleanup */ } }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
