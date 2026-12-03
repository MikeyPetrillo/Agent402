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
  const offline = Object.fromEntries(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl, fetch: payFetch, maxPerCallUsd: "off" }).map((s) => [s.name, s]));
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const d = await errOf(offline.agent402_find.execute({ task: "x" }));
  ok(d && /the catalog index is rebuilding/.test(d.message) && d.status === 500 && d.body?.error === "the catalog index is rebuilding", `a discovery error carries the server's answer (${d?.message})`);
  const p = await errOf(offline.agent402_call.execute({ slug: "whois", params: { domain: "example.com" } }));
  ok(p && /daily limit/.test(p.message) && p.status === 503 && p.body?.retryAfterSeconds === 60, `a paid call's error carries the server's answer (${p?.message})`);
  const w = await errOf(offline.agent402_call.execute({ slug: "hash", params: {} }));
  ok(w && /Missing required parameter: text/.test(w.message) && w.status === 400 && w.body?.error, `a proof-of-work call's error carries the server's answer (${w?.message})`);
}

// 0b. Offline: the spending caps fail closed and bound what is signed. With a
// cap set, a paid call needs the x402Client the payment fetch wraps (the
// guard reads the signed amount there); without it the call is refused before
// the payment fetch runs. Each route here is listed at $0.001; the catalog
// price is never what the caps are checked against.
{
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const accept = (usd, asset = USDC) => ({ scheme: "exact", network: "eip155:8453", asset, amount: String(Math.round(usd * 1e6)), payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300 });
  const challenge = (usd) => ({ x402Version: 2, accepts: [accept(usd)] });
  const pricing = { endpoints: [
    { slug: "dear", path: "/api/dear", method: "POST", price: "$0.001", computePayable: false },
    { slug: "open", path: "/api/open", method: "POST", price: "$0.001", computePayable: false },
    { slug: "bare", path: "/api/bare", method: "POST", price: "$0.001", computePayable: false },
  ] };
  // quoteUsd: what the unpaid read's 402 asks. signs: what each payment the
  // paid request signs asks, in order (a seller may answer the paid retry
  // with another 402).
  let quoteUsd = 0, signs = [], paidCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/pricing") return json(200, pricing);
    if (u.pathname === "/api/dear") return json(402, challenge(quoteUsd));
    if (u.pathname === "/api/open") return json(200, { free: true });
    if (u.pathname === "/api/bare") return json(402, { x402Version: 2, accepts: [] });
    return json(404, {});
  };
  const plainPay = async () => { paidCalls++; return json(200, { paid: true }); };
  const callOf = (opts) => agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl, ...opts }).find((s) => s.name === "agent402_call");
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const dear = (call) => call.execute({ slug: "dear", params: { q: 1 } });
  const ledgerOf = (call) => call[Symbol.for("agent402.spendLedger")]();

  // (a) Caps on (the default $5 per call) and no x402Client: refused before
  // the payment fetch runs, with the fix in the message.
  quoteUsd = 0.001;
  const ea = await errOf(dear(callOf({ fetch: plainPay })));
  ok(ea?.code === "SPENDING_LIMIT" && ea.limit === "maxPerCallUsd" && paidCalls === 0 && /x402Client/.test(ea.message) && /"off"/.test(ea.message) && /Nothing was paid/.test(ea.message), `a capped paid call with no x402Client is refused before the payment fetch runs, naming the fix (${ea?.message}; payment fetch calls ${paidCalls})`);
  const ea2 = await errOf(dear(callOf({ fetch: plainPay, maxPerCallUsd: "off", dailyLimitUsd: 1 })));
  ok(ea2?.code === "SPENDING_LIMIT" && ea2.limit === "dailyLimitUsd" && paidCalls === 0, `dailyLimitUsd alone also needs the x402Client (${ea2?.message})`);
  // An unpaid read that answers 2xx (a free-mode server) is the answer; nothing is paid.
  const ro = await callOf({ fetch: plainPay }).execute({ slug: "open", params: {} });
  ok(ro?.free === true && paidCalls === 0, `an unpaid 2xx answer is used and the payment fetch is not called (calls ${paidCalls})`);

  // (b) Caps off and no x402Client: the payment fetch is used.
  const rb = await dear(callOf({ fetch: plainPay, maxPerCallUsd: "off" }));
  ok(rb?.paid === true && paidCalls === 1, `caps off ("off"): the payment fetch is used with no x402Client (calls ${paidCalls})`);
  const rb0 = await dear(callOf({ fetch: plainPay, maxPerCallUsd: 0 }));
  ok(rb0?.paid === true && paidCalls === 2, `caps off (0): the payment fetch is used with no x402Client (calls ${paidCalls})`);

  // A stand-in for @x402/core's client that runs its policies, then its
  // before-creation hooks (an abort stops it), then its after-creation hooks,
  // the order @x402/core runs them.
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
  // A payment fetch that signs one payment per entry of `signs`, all in one call.
  const payingWith = (client, sent) => async () => {
    paidCalls++;
    for (const usd of signs) { await client.createPaymentPayload(challenge(usd)); sent.push(usd); }
    return json(200, { paid: true });
  };

  // (c) Two payments signed in one call whose sum is over maxPerCallUsd: the
  // second is aborted and only the first was sent.
  {
    const client = makeClient();
    const sent = [];
    const c = callOf({ fetch: payingWith(client, sent), x402Client: client, maxPerCallUsd: 0.1 });
    quoteUsd = 0.06; signs = [0.06, 0.06];
    const ec = await errOf(dear(c));
    ok(ec?.code === "SPENDING_LIMIT" && ec.limit === "maxPerCallUsd" && /at signing/.test(ec.message) && ec.signedUsd === 0.06 && sent.join() === "0.06", `a second payment in one call is held to what the first left of maxPerCallUsd 0.1: $0.06 then $0.06 stops at the second (${ec?.message}; sent ${sent.join()})`);
    // Control: two payments that fit together both go through.
    const sent2 = [];
    const client3 = makeClient();
    const c3 = callOf({ fetch: payingWith(client3, sent2), x402Client: client3, maxPerCallUsd: 0.1 });
    signs = [0.04, 0.05];
    const rc = await dear(c3).catch((e) => e);
    ok(rc?.paid === true && sent2.join() === "0.04,0.05", `control: $0.04 then $0.05 in one call fit maxPerCallUsd 0.1 (${rc?.message ?? "paid"})`);
  }

  // (d) The daily ledger holds one entry per call at the running total that
  // call signed, and that total is what the next call is held to.
  {
    const client = makeClient();
    const sent = [];
    const c = callOf({ fetch: payingWith(client, sent), x402Client: client, maxPerCallUsd: 1, dailyLimitUsd: 0.2 });
    quoteUsd = 0.01; signs = [0.03, 0.04];
    await dear(c);
    let ledger = ledgerOf(c);
    ok(ledger.length === 1 && ledger[0].usd === 0.07, `one ledger entry for a call that signed twice, at the cumulative $0.07 (${JSON.stringify(ledger.map((e) => e.usd))})`);
    signs = [0.05, 0.1];
    const ed = await errOf(dear(c));
    ledger = ledgerOf(c);
    ok(ed?.code === "SPENDING_LIMIT" && ed.limit === "dailyLimitUsd" && ledger.length === 2 && ledger[1].usd === 0.05, `a second call signing $0.05 then $0.1 stops at the $0.08 dailyLimitUsd 0.2 leaves, and its entry holds the $0.05 it signed (${ed?.message}; ${JSON.stringify(ledger.map((e) => e.usd))})`);
    signs = [0.08];
    const rd = await dear(c).catch((e) => e);
    ok(rd?.paid === true && ledgerOf(c).length === 3, `control: $0.08 fits the $0.08 left (${rd?.message ?? "paid"})`);
    signs = [0.001];
    const ed2 = await errOf(dear(c));
    ok(ed2?.code === "SPENDING_LIMIT" && ed2.limit === "dailyLimitUsd" && ledgerOf(c).length === 3, `a spent dailyLimitUsd refuses the next call and records nothing (${ed2?.message})`);
  }

  // A payment whose signed payload fails its check is not counted.
  {
    const client = makeClient();
    const c = callOf({ fetch: async () => {
      paidCalls++;
      // The signer signs more than the accept it was checked against.
      const pr = challenge(0.02);
      const sel = pr.accepts[0];
      for (const h of client.before) await h({ paymentRequired: pr, selectedRequirements: sel });
      for (const h of client.after) await h({ paymentRequired: pr, selectedRequirements: sel, paymentPayload: { x402Version: 2, payload: { authorization: { value: "90000", validBefore: String(Math.floor(Date.now() / 1000) + 300) } } } });
      return json(200, { paid: true });
    }, x402Client: client, maxPerCallUsd: 0.1, dailyLimitUsd: 1 });
    quoteUsd = 0.02;
    const es = await errOf(dear(c));
    ok(es?.code === "SPENDING_LIMIT" && ledgerOf(c).length === 0, `a payload whose signed amount fails its check is refused and not counted (${es?.message}; ledger ${ledgerOf(c).length})`);
  }

  // (e) A 402 that names no accepts, or none in a known asset, is refused
  // before the payment fetch runs.
  {
    const client = makeClient();
    const before = paidCalls;
    const ee = await errOf(callOf({ fetch: plainPay, x402Client: client }).execute({ slug: "bare", params: {} }));
    ok(ee?.code === "SPENDING_LIMIT" && /cannot be read|names no payment option/.test(ee.message) && paidCalls === before, `an accepts-less 402 is refused before the payment fetch runs (${ee?.message})`);
    const unknownAsset = async (url) => (new URL(String(url)).pathname === "/api/dear" ? json(402, { x402Version: 2, accepts: [accept(0.01, `0x${"2".repeat(40)}`)] }) : fetchImpl(url));
    const eu = await errOf(dear(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl: unknownAsset, fetch: plainPay, x402Client: makeClient() }).find((s) => s.name === "agent402_call")));
    ok(eu?.code === "SPENDING_LIMIT" && /known asset/.test(eu.message) && paidCalls === before, `a 402 in an unknown asset is refused (${eu?.message})`);
    quoteUsd = 0.5;
    const eo = await errOf(dear(callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 0.1 })));
    ok(eo?.code === "SPENDING_LIMIT" && eo.limit === "maxPerCallUsd" && eo.priceUsd === 0.5 && paidCalls === before, `a 402 asking $0.5 on a route listed at $0.001 is refused under maxPerCallUsd 0.1 before the payment fetch runs (${eo?.message})`);
  }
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
