#!/usr/bin/env node
// The four meta-tool adapters (agent402-structured-tools, agent402-stream-tools,
// agent402-runner-tools, agent402-dev-kit-tools) pay through the caller's
// payment fetch without agent402-client, so each holds its own caps:
//   - a per-call ceiling on by default at agent402-client's default, held on
//     the amount signed through the x402Client the payment fetch wraps (not
//     the catalog's list price); 0 or "off" turns it off; dailyLimitUsd is an
//     opt-in rolling 24-hour total;
//   - with a real @x402/core client, the request the adapter pays carries the
//     payment @x402/fetch would send for the same 402, and the payment fetch
//     is not used;
//   - with a cap set and no x402Client, a paid call is refused before any
//     payment is sent (the payment fetch pays a 402 the adapter does not read),
//     whatever its 402 quotes; with the caps off the payment fetch pays;
//   - a proof-of-work challenge above MAX_POW_DIFFICULTY bits is refused
//     before any search, and the search yields to the event loop.
// Offline: one loopback stub serves the catalog, the routes and a challenge.
//   node scripts/test-meta-adapter-caps.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const clientSrc = readFileSync(new URL("../client/index.js", import.meta.url), "utf8");
const CLIENT_DEFAULT = Number(/^export const DEFAULT_MAX_PER_CALL_USD = (\d+(?:\.\d+)?);$/m.exec(clientSrc)?.[1]);
const CLIENT_POW = Number(/^export const MAX_POW_DIFFICULTY = (\d+);$/m.exec(readFileSync(new URL("../client/pow-solver.js", import.meta.url), "utf8"))?.[1]);
ok(CLIENT_DEFAULT > 0 && CLIENT_POW > 0, `agent402-client's defaults are read ($${CLIENT_DEFAULT} per call, ${CLIENT_POW}-bit proof of work)`);

let difficulty = 60;
let onPaid = () => {}; // hears each request that carries a payment
const stub = createServer((req, res) => {
  const send = (status, body) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  const u = new URL(req.url, "http://x");
  if (u.pathname === "/api/pricing") {
    return send(200, { endpoints: [
      // Each listed at $0.001 (a floor): the caps read the 402 each route asks.
      { slug: "cheap", method: "POST", path: "/api/paid/cheap", computePayable: false, price: "$0.001" },
      { slug: "dear", method: "POST", path: "/api/paid/dear", computePayable: false, price: "$0.001" },
      { slug: "unpriced", method: "POST", path: "/api/paid/unpriced", computePayable: false, price: "$0.001" },
      { slug: "pow", method: "POST", path: "/api/pow-only", computePayable: true, price: "$0.001" },
    ] });
  }
  if (u.pathname === "/api/pow/challenge") return send(200, { challenge: "abc", difficulty, token: "tok" });
  if (u.pathname.startsWith("/api/paid/")) {
    if (req.headers["x-payment"] || req.headers["payment-signature"]) { onPaid(req); return send(200, { paid: true }); }
    // Base USDC, 6 decimals; "unpriced" asks in an asset no table knows.
    const usd = { cheap: 1, dear: CLIENT_DEFAULT + 1, unpriced: 0.01 }[u.pathname.slice("/api/paid/".length)];
    const asset = u.pathname.endsWith("/unpriced") ? `0x${"2".repeat(40)}` : "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const required = { x402Version: 2, resource: { url: `${BASE}${u.pathname}` }, accepts: [{ scheme: "exact", network: "eip155:8453", asset, amount: String(Math.round(usd * 1e6)), payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300, extra: { name: "USD Coin", version: "2" } }] };
    res.setHeader("PAYMENT-REQUIRED", Buffer.from(JSON.stringify(required)).toString("base64"));
    return send(402, required);
  }
  if (u.pathname === "/api/pow-only") {
    const sol = String(req.headers["x-pow-solution"] || "");
    if (!sol) return send(402, { error: "Payment Required" });
    const nonce = sol.split(":")[1];
    const digest = createHash("sha256").update(`abc:${nonce}`).digest();
    let bits = 0; for (const b of digest) { if (b === 0) { bits += 8; continue; } bits += Math.clz32(b) - 24; break; }
    return bits >= difficulty && sol.startsWith("tok:") ? send(200, { solved: true }) : send(400, { error: "bad solution" });
  }
  send(404, {});
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${stub.address().port}`;

const ADAPTERS = ["langchain", "ai-sdk", "openai-agents", "google-adk"];
try {
  for (const dir of ADAPTERS) {
    const mod = await import(new URL(`../adapters/${dir}/index.js`, import.meta.url));
    const name = JSON.parse(readFileSync(new URL(`../adapters/${dir}/package.json`, import.meta.url), "utf8")).name;
    ok(mod.DEFAULT_MAX_PER_CALL_USD === CLIENT_DEFAULT, `${name}: the default per-call ceiling is agent402-client's ($${mod.DEFAULT_MAX_PER_CALL_USD})`);
    ok(mod.MAX_POW_DIFFICULTY === CLIENT_POW, `${name}: the proof-of-work bound is agent402-client's (${mod.MAX_POW_DIFFICULTY})`);
    const sent = [];
    onPaid = (req) => sent.push(req);
    // Stands in for @x402/core's x402Client: policies, then before-creation
    // hooks (an abort stops it), then after-creation hooks.
    const makeClient = () => {
      const c = { policies: [], before: [], after: [] };
      c.registerPolicy = (fn) => { c.policies.push(fn); return c; };
      c.onBeforePaymentCreation = (fn) => { c.before.push(fn); return c; };
      c.onAfterPaymentCreation = (fn) => { c.after.push(fn); return c; };
      c.createPaymentPayload = async (paymentRequired) => {
        let accepts = paymentRequired.accepts;
        for (const pol of c.policies) accepts = pol(paymentRequired.x402Version, accepts);
        const selectedRequirements = accepts[0];
        for (const h of c.before) { const r = await h({ paymentRequired, selectedRequirements }); if (r?.abort) throw new Error(`Payment creation aborted: ${r.reason}`); }
        const paymentPayload = { x402Version: 2, accepted: selectedRequirements, payload: { authorization: { value: selectedRequirements.amount, validBefore: String(Math.floor(Date.now() / 1000) + 300) } } };
        for (const h of c.after) await h({ paymentRequired, selectedRequirements, paymentPayload });
        return paymentPayload;
      };
      return c;
    };
    // Stands in for an x402-wrapped fetch: it reads the 402, signs through
    // its client (when it has one) and sends the request as paid.
    const payFetchOf = (client) => async (url, init) => {
      if (client) {
        const first = await fetch(url, init);
        if (first.status === 402) await client.createPaymentPayload(await first.json());
      }
      return fetch(url, { ...init, headers: { ...init.headers, "x-payment": "1" } });
    };
    const callOf = (opts) => {
      const client = Object.prototype.hasOwnProperty.call(opts, "x402Client") ? opts.x402Client : makeClient();
      return mod.agent402ToolSpecs({ baseUrl: BASE, fetch: payFetchOf(client), ...opts, x402Client: client }).find((s) => s.name === "agent402_call").execute;
    };
    const refusal = async (p) => { try { await p; return null; } catch (e) { return e; } };

    // No x402Client: with the default ceiling on, every paid call is refused
    // before any payment is sent, a $1 quote as much as a $6 one.
    const quoted = callOf({ x402Client: undefined });
    let e = await refusal(quoted({ slug: "cheap", params: {} }));
    ok(e?.code === "SPENDING_LIMIT" && e.reason === "x402-client-required" && e.limit === "maxPerCallUsd" && sent.length === 0 && /x402Client/.test(e.message),
      `${name}: with the default ceiling and no x402Client, a $1 quote is refused unpaid (${e?.message})`);
    e = await refusal(quoted({ slug: "dear", params: {} }));
    ok(e?.code === "SPENDING_LIMIT" && e.reason === "x402-client-required" && sent.length === 0,
      `${name}: with the default ceiling and no x402Client, a $${CLIENT_DEFAULT + 1} quote is refused unpaid (${e?.message})`);

    // Default ceiling: a tool whose 402 asks above it is refused before the payment fetch runs.
    const call = callOf({});
    e = await refusal(call({ slug: "dear", params: {} }));
    ok(e && e.code === "SPENDING_LIMIT" && e.limit === "maxPerCallUsd" && e.priceUsd === CLIENT_DEFAULT + 1 && sent.length === 0 && /maxPerCallUsd/.test(e.message),
      `${name}: a tool whose 402 asks $${CLIENT_DEFAULT + 1} is refused by the default ceiling, unpaid (${e?.message})`);
    ok((await call({ slug: "cheap", params: {} }))?.paid === true && sent.length === 1, `${name}: control: a $1 tool is paid`);
    for (const off of [0, "0", "off", null]) {
      const before = sent.length;
      ok((await callOf({ maxPerCallUsd: off, x402Client: undefined })({ slug: "dear", params: {} }))?.paid === true && sent.length === before + 1, `${name}: maxPerCallUsd ${JSON.stringify(off)} turns the ceiling off (no x402Client needed)`);
    }
    e = await refusal(callOf({ maxPerCallUsd: 0.5 })({ slug: "cheap", params: {} }));
    ok(e?.limit === "maxPerCallUsd", `${name}: a ceiling the caller sets refuses a $1 tool`);
    const warned = [];
    const origWarn = console.warn; console.warn = (m) => warned.push(String(m));
    try {
      e = await refusal(callOf({ maxPerCallUsd: "five" })({ slug: "dear", params: {} }));
    } finally { console.warn = origWarn; }
    ok(e?.limit === "maxPerCallUsd" && warned.some((w) => w.includes(name) && /keeping the default/.test(w)), `${name}: a malformed maxPerCallUsd keeps the default and warns`);

    // The real SDK: the same 402 paid by @x402/fetch and by the adapter.
    {
      const real = new x402Client();
      real.setSpendControls?.(false);
      registerExactEvmScheme(real, { signer: privateKeyToAccount(generatePrivateKey()) });
      const n = sent.length;
      await wrapFetchWithPayment(fetch, real)(`${BASE}/api/paid/cheap`, { method: "POST", body: "{}" });
      let fetchCalls = 0;
      const r = await callOf({ x402Client: real, fetch: async () => { fetchCalls++; return new Response("{}"); } })({ slug: "cheap", params: {} });
      const [sdk, ours] = sent.slice(n).map((q) => JSON.parse(Buffer.from(q.headers["payment-signature"] || "", "base64").toString("utf8")));
      const { authorization: a, signature } = ours.payload;
      const same = (p) => JSON.stringify({ ...p, payload: { ...Object.fromEntries(Object.keys(p.payload).sort().map((k) => [k, typeof p.payload[k]])), to: p.payload.authorization.to, value: p.payload.authorization.value } });
      ok(r?.paid === true && fetchCalls === 0 && sent.length === n + 2 && same(sdk) === same(ours) && a.value === "1000000" && /^0x[0-9a-f]{130}$/.test(signature), `${name}: with a real x402Client the adapter sends the payment @x402/fetch sends, and the payment fetch is not used`);
      e = await refusal(callOf({ x402Client: real })({ slug: "dear", params: {} }));
      ok(e?.code === "SPENDING_LIMIT" && sent.length === n + 2, `${name}: a real x402Client is held to the ceiling (${e?.message})`);
    }

    // Daily limit (opt-in): the call that would pass it is refused.
    const day = callOf({ dailyLimitUsd: 1.5 });
    const before = sent.length;
    await day({ slug: "cheap", params: {} });
    e = await refusal(day({ slug: "cheap", params: {} }));
    ok(e?.limit === "dailyLimitUsd" && e.spent === 1 && sent.length === before + 1, `${name}: dailyLimitUsd refuses the call that would pass it (${e?.message})`);
    e = await refusal(callOf({ dailyLimitUsd: "abc" })({ slug: "cheap", params: {} }));
    ok(e?.limit === "dailyLimitUsd" && sent.length === before + 1, `${name}: a malformed dailyLimitUsd pays nothing`);

    // A 402 that cannot be priced is refused while a cap is on.
    e = await refusal(call({ slug: "unpriced", params: {} }));
    ok(e?.code === "SPENDING_LIMIT" && sent.length === before + 1, `${name}: a 402 that cannot be priced is refused while a cap is set`);

    // Proof of work: an unbounded difficulty is refused at once; one in range is solved.
    difficulty = 60;
    const t0 = Date.now();
    // A solver that took the challenge would search without end (it yields,
    // so this timer still fires): the run fails here instead of hanging.
    let timer;
    e = await Promise.race([refusal(call({ slug: "pow", params: {} })), new Promise((resolve) => { timer = setTimeout(() => resolve(new Error("no refusal within 10 s: the 60-bit challenge was taken")), 10_000); })]);
    clearTimeout(timer);
    if (e && /no refusal within/.test(e.message)) { ok(false, `${name}: ${e.message}`); process.exit(1); }
    ok(e && /difficulty 60 is refused/.test(e.message) && Date.now() - t0 < 5000, `${name}: a 60-bit challenge is refused without a search (${e?.message})`);
    difficulty = 8;
    ok((await call({ slug: "pow", params: {} }))?.solved === true, `${name}: control: an 8-bit challenge is solved`);
    // The search yields: a timer set before a 16-bit solve fires during it.
    difficulty = 16;
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 1);
    const solved = await call({ slug: "pow", params: {} });
    clearInterval(iv);
    ok(solved?.solved === true && ticks > 0, `${name}: the search yields to the event loop (${ticks} timer ticks during a 16-bit solve)`);
  }
} finally {
  stub.close();
}

console.log(`\ntest-meta-adapter-caps: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
