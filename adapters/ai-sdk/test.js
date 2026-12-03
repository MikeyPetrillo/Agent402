// Smoke test for agent402-stream-tools. Expects a FREE_MODE server reachable at
// AGENT402_BASE_URL (defaults to http://localhost:3000). Tests the framework-
// agnostic spec path only — the AI SDK-native wrapper is verified by the
// peerDeps install path in consumers' projects.
import { agent402ToolSpecs } from "./index.js";

const BASE = process.env.AGENT402_BASE_URL || "http://localhost:3000";
let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };

// 0. Offline: a failed call carries the server's own answer. The error's
// message names the server's `error` text, and `.status` and `.body` hold the
// status and the parsed body, on a discovery read, a paid call and a
// proof-of-work call.
{
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const pricing = { endpoints: [
    { slug: "whois", path: "/api/whois", method: "POST", price: "$0.001", computePayable: false },
    { slug: "hash", path: "/api/hash", method: "POST", price: "$0.001", computePayable: true },
  ] };
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/pricing") return json(200, pricing);
    if (u.pathname === "/api/find") return json(500, { error: "the catalog index is rebuilding" });
    if (u.pathname === "/api/pow/challenge") return json(200, { challenge: "c", difficulty: 0, token: "t" });
    if (u.pathname === "/api/whois") return json(402, { x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: "1000", payTo: "0x1111111111111111111111111111111111111111", maxTimeoutSeconds: 300 }] });
    if (u.pathname === "/api/hash") return json(400, { error: "Missing required parameter: text" });
    return json(404, {});
  };
  const payFetch = async () => json(503, { error: "Lookups to this registry reached this service's daily limit", retryAfterSeconds: 60 });
  const offline = Object.fromEntries(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl, fetch: payFetch }).map((s) => [s.name, s]));
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const d = await errOf(offline.agent402_find.execute({ task: "x" }));
  ok(d && /the catalog index is rebuilding/.test(d.message) && d.status === 500 && d.body?.error === "the catalog index is rebuilding", `a discovery error carries the server's answer (${d?.message})`);
  const p = await errOf(offline.agent402_call.execute({ slug: "whois", params: { domain: "example.com" } }));
  ok(p && /daily limit/.test(p.message) && p.status === 503 && p.body?.retryAfterSeconds === 60, `a paid call's error carries the server's answer (${p?.message})`);
  const w = await errOf(offline.agent402_call.execute({ slug: "hash", params: {} }));
  ok(w && /Missing required parameter: text/.test(w.message) && w.status === 400 && w.body?.error, `a proof-of-work call's error carries the server's answer (${w?.message})`);
}

// 0b. Offline: the spending caps bound the amount the 402 asks and, with an
// x402Client, the amount that is signed; never the catalog's list price (a
// floor). Each route here is listed at $0.001.
{
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const accept = (usd, asset = USDC) => ({ scheme: "exact", network: "eip155:8453", asset, amount: String(Math.round(usd * 1e6)), payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300 });
  const challenge = (usd) => ({ x402Version: 2, accepts: [accept(usd)] });
  const pricing = { endpoints: [
    { slug: "dear", path: "/api/dear", method: "POST", price: "$0.001", computePayable: false },
    { slug: "open", path: "/api/open", method: "POST", price: "$0.001", computePayable: false },
  ] };
  // quoteUsd: what the unpaid read's 402 asks. signUsd: what the paid
  // request's own 402 asks (a server may quote one and ask the other).
  let quoteUsd = 0, signUsd = 0, paidCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/pricing") return json(200, pricing);
    if (u.pathname === "/api/dear") return json(402, challenge(quoteUsd));
    if (u.pathname === "/api/open") return json(200, { free: true });
    return json(404, {});
  };
  const plainPay = async () => { paidCalls++; return json(200, { paid: true }); };
  const callOf = (opts) => agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl, ...opts }).find((s) => s.name === "agent402_call");
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const dear = (call) => call.execute({ slug: "dear", params: { q: 1 } });

  // (a) A 402 over the cap on a route listed under it: refused before the payment fetch runs.
  quoteUsd = 0.5;
  const ea = await errOf(dear(callOf({ fetch: plainPay, maxPerCallUsd: 0.1 })));
  ok(ea?.code === "SPENDING_LIMIT" && ea.limit === "maxPerCallUsd" && ea.priceUsd === 0.5 && paidCalls === 0, `a 402 asking $0.5 on a route listed at $0.001 is refused under maxPerCallUsd 0.1 before the payment fetch runs (${ea?.message}; payment fetch calls ${paidCalls})`);
  // An unpriceable 402 is refused while a cap is set.
  const unknownAsset = async (url) => (new URL(String(url)).pathname === "/api/dear" ? json(402, { x402Version: 2, accepts: [accept(0.01, `0x${"2".repeat(40)}`)] }) : fetchImpl(url));
  const eu = await errOf(dear(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl: unknownAsset, fetch: plainPay }).find((s) => s.name === "agent402_call")));
  ok(eu?.code === "SPENDING_LIMIT" && /cannot be priced/.test(eu.message) && paidCalls === 0, `a 402 in an unknown asset is refused while a cap is set (${eu?.message})`);
  // (b) Control: a 402 under the cap goes to the payment fetch once, and its
  // quoted amount counts against dailyLimitUsd.
  quoteUsd = 0.05;
  const b = callOf({ fetch: plainPay, maxPerCallUsd: 0.1, dailyLimitUsd: 0.08 });
  const rb = await dear(b);
  ok(rb?.paid === true && paidCalls === 1, `control: a 402 asking $0.05 under the cap goes to the payment fetch once (calls ${paidCalls})`);
  const eb = await errOf(dear(b));
  ok(eb?.limit === "dailyLimitUsd" && eb.spent === 0.05 && paidCalls === 1, `the quoted $0.05 counts against dailyLimitUsd 0.08: a second call is refused (${eb?.message})`);
  // An unpaid read that answers 2xx (a free-mode server) is the answer; nothing is paid.
  const ro = await callOf({ fetch: plainPay }).execute({ slug: "open", params: {} });
  ok(ro?.free === true && paidCalls === 1, `an unpaid 2xx answer is used and the payment fetch is not called (calls ${paidCalls})`);

  // (c) With an x402Client: a stand-in for @x402/core's client that runs its
  // policies, then its before-creation hooks (an abort stops it), then its
  // after-creation hooks, the order @x402/core runs them.
  const makeClient = () => {
    const c = { policies: [], before: [], after: [] };
    c.registerPolicy = (fn) => { c.policies.push(fn); return c; };
    c.onBeforePaymentCreation = (fn) => { c.before.push(fn); return c; };
    c.onAfterPaymentCreation = (fn) => { c.after.push(fn); return c; };
    c.createPaymentPayload = async (paymentRequired) => {
      let accepts = paymentRequired.accepts;
      for (const p of c.policies) accepts = p(paymentRequired.x402Version, accepts);
      const selectedRequirements = accepts[0];
      for (const h of c.before) {
        const res = await h({ paymentRequired, selectedRequirements });
        if (res?.abort) throw new Error(`Payment creation aborted: ${res.reason}`);
      }
      const paymentPayload = { x402Version: 2, accepted: selectedRequirements, payload: { authorization: { value: selectedRequirements.amount, validBefore: String(Math.floor(Date.now() / 1000) + 300) } } };
      for (const h of c.after) await h({ paymentRequired, selectedRequirements, paymentPayload });
      return paymentPayload;
    };
    return c;
  };
  const client = makeClient();
  const payWith = async () => { paidCalls++; await client.createPaymentPayload(challenge(signUsd)); return json(200, { paid: true }); };
  const c = callOf({ fetch: payWith, x402Client: client, maxPerCallUsd: 0.1, dailyLimitUsd: 0.1 });
  ok(client.policies.length === 1 && client.before.length === 1, `the guard is registered on the x402Client once (policies ${client.policies.length}, hooks ${client.before.length})`);
  const before = paidCalls;
  quoteUsd = 0.05; signUsd = 0.5;
  const ec = await errOf(dear(c));
  ok(ec?.code === "SPENDING_LIMIT" && /at signing/.test(ec.message) && paidCalls === before + 1, `a paid request whose own 402 asks $0.5 is refused at signing though the unpaid read quoted $0.05 (${ec?.message})`);
  // The hook itself: a selected accept over the allowance aborts; one under it passes.
  const hook = client.before[0];
  const aborted = await hook({ paymentRequired: { x402Version: 2 }, selectedRequirements: accept(0.5) });
  ok(aborted?.abort === true && /nothing was signed/.test(aborted.reason || ""), `onBeforePaymentCreation aborts a selected accept over the allowance (${aborted?.reason})`);
  const unpriced = await hook({ paymentRequired: { x402Version: 2 }, selectedRequirements: accept(0.01, `0x${"2".repeat(40)}`) });
  ok(unpriced?.abort === true, `onBeforePaymentCreation aborts a selected accept it cannot price`);
  ok(client.policies[0](2, [accept(0.01, `0x${"2".repeat(40)}`), accept(0.5), accept(0.02)]).map((a) => a.amount).join() === "20000", "the policy drops accepts it cannot price or that are over the allowance");
  // Nothing was recorded for the refused call: a call signing $0.08 (quoted
  // $0.05) fits the $0.1 daily cap, and is recorded at the signed $0.08.
  signUsd = 0.08;
  const rc = await dear(c).catch((e) => e);
  ok(rc?.paid === true, `a refused payment leaves nothing in the ledger: a $0.08 signing then fits dailyLimitUsd 0.1 (${rc?.message ?? "paid"})`);
  // (d) The daily cap sums signed amounts: $0.08 signed leaves $0.02, so a
  // call quoted $0.01 that signs $0.03 is refused at signing (counting the
  // $0.05 quote instead would leave $0.05 and let it through).
  quoteUsd = 0.01; signUsd = 0.03;
  const ed = await errOf(dear(c));
  ok(ed?.code === "SPENDING_LIMIT" && ed.limit === "dailyLimitUsd" && /at signing/.test(ed.message), `dailyLimitUsd sums the signed amounts: $0.03 over the $0.02 left is refused at signing (${ed?.message})`);
  signUsd = 0.02;
  const rd = await dear(c).catch((e) => e);
  ok(rd?.paid === true, `control: a $0.02 signing fits the $0.02 left (${rd?.message ?? "paid"})`);
}

// 0. Offline: a tool call names this package in its User-Agent, the token
// matching package.json's version.
{
  const { readFileSync } = await import("node:fs");
  const version = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")).version;
  const seen = [];
  const discovery = [];
  const stub = async (url, init = {}) => {
    if (String(url).endsWith("/api/pricing")) { discovery.push(init.headers?.["User-Agent"] ?? null); return new Response(JSON.stringify({ endpoints: [{ slug: "hash", path: "/api/hash", method: "POST", computePayable: true }] }), { status: 200 }); }
    seen.push(init.headers?.["User-Agent"] ?? null);
    return new Response(JSON.stringify({ hex: "b94d27b9" }), { status: 200 });
  };
  const call = agent402ToolSpecs({ baseUrl: "http://offline.test", fetchImpl: stub }).find((s) => s.name === "agent402_call");
  await call.execute({ slug: "hash", params: { text: "hello world" } });
  ok(seen.length === 1 && seen[0] === `agent402-stream-tools/${version}`, `a tool call sends User-Agent agent402-stream-tools/${version} (got ${JSON.stringify(seen)})`);
  ok(discovery.length >= 1 && discovery.every((u) => u === `agent402-stream-tools/${version}`), `the catalog read sends it too (got ${JSON.stringify(discovery)})`);
}

const specs = agent402ToolSpecs({ baseUrl: BASE });

// 1. Four meta tools, all with the expected fields.
ok(specs.length === 4, `4 specs returned (got ${specs.length})`);
for (const s of specs) {
  ok(typeof s.name === "string" && s.name.startsWith("agent402_"), `spec "${s.name}" has agent402_ prefix`);
  ok(typeof s.description === "string" && s.description.length > 20, `spec "${s.name}" has description`);
  ok(s.parametersJsonSchema?.type === "object", `spec "${s.name}" has object parametersJsonSchema`);
  ok(typeof s.execute === "function", `spec "${s.name}" has execute()`);
}

const byName = Object.fromEntries(specs.map((s) => [s.name, s]));

// 2. agent402_about returns the service manifest.
const about = await byName.agent402_about.execute({});
ok(about?.spec === "agent402-service-manifest/1", `agent402_about returns the service manifest (got spec=${about?.spec})`);
ok(about?.discovery?.spec === "x402-discovery/1", `manifest exposes the x402-discovery surface`);

// 3. agent402_find resolves a task to a real slug.
const find = await byName.agent402_find.execute({ task: "hash text with sha256", limit: 3 });
ok(Array.isArray(find?.results) && find.results.some((r) => r.slug === "hash"), `agent402_find returns the hash tool`);

// 4. agent402_route honors include=local + echoes the parameter.
const route = await byName.agent402_route.execute({ query: "hash", top: 3, include: "local" });
ok(route?.include === "local", `agent402_route echoes include=local`);
ok(route?.results?.length > 0 && route.results.every((r) => r.seller === "self"), `include=local returns only self`);

// 5. agent402_route default include is "all".
const routeDefault = await byName.agent402_route.execute({ query: "hash", top: 3 });
ok(routeDefault?.include === "all", `agent402_route default include is "all"`);

// 6. agent402_call executes a real local tool end-to-end.
const call = await byName.agent402_call.execute({ slug: "hash", params: { text: "hello world", algo: "sha256" } });
ok(call?.hex?.startsWith("b94d27b9"), `agent402_call returns the hash result (got ${call?.hex?.slice(0, 8)})`);

// 7. The framework-native wrapper on the INSTALLED `ai`: AI SDK 5+ reads
// `inputSchema` and nothing else, so a `parameters`-only tool reaches the model
// with no schema (found against ai@7.0.100, 2026-09-15). Both keys are set.
{
  const { execSync } = await import("node:child_process");
  const { existsSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const HERE = dirname(fileURLToPath(import.meta.url));
  if (!existsSync(join(HERE, "node_modules", "ai"))) execSync("npm install ai@7.0.100 zod@4.6.5 --no-save --silent --ignore-scripts --no-audit --no-fund", { cwd: HERE, stdio: "inherit" });
  const { agent402Tools } = await import("./index.js");
  const tools = await agent402Tools({ baseUrl: BASE });
  const t = tools.agent402_call;
  const aiVersion = JSON.parse((await import("node:fs")).readFileSync(join(HERE, "node_modules", "ai", "package.json"), "utf8")).version;
  ok(t && t.inputSchema && t.parameters && typeof t.execute === "function", `native tool carries inputSchema AND parameters (ai@${aiVersion})`);
  ok(typeof t.inputSchema.safeParse === "function" && t.inputSchema.safeParse({ slug: "hash" }).success === true, "inputSchema is the zod schema and accepts a call");
}

console.log(`PASS: agent402-stream-tools: ${pass} assertions passed against ${BASE}`);
