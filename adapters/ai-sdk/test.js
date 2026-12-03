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

// 0b. Offline: the spending caps in both modes. With the x402Client the
// payment fetch wraps, they hold to the amount signed; without it, to the
// amount the call's own 402 quotes (x402 accepts and MPP challenges alike),
// checked before the payment fetch runs. Each route here is listed at $0.001;
// the catalog price is not what the caps are checked against.
{
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
  const accept = (usd, asset = USDC) => ({ scheme: "exact", network: "eip155:8453", asset, amount: String(Math.round(usd * 1e6)), payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300 });
  const challenge = (usd) => ({ x402Version: 2, accepts: [accept(usd)] });
  const pricing = { endpoints: [
    { slug: "dear", path: "/api/dear", method: "POST", price: "$0.001", computePayable: false },
    { slug: "open", path: "/api/open", method: "POST", price: "$0.001", computePayable: false },
    { slug: "bare", path: "/api/bare", method: "POST", price: "$0.001", computePayable: false },
    { slug: "mpp", path: "/api/mpp", method: "POST", price: "$0.001", computePayable: false },
    { slug: "dual", path: "/api/dual", method: "POST", price: "$0.001", computePayable: false },
    { slug: "dualh", path: "/api/dualh", method: "POST", price: "$0.001", computePayable: false },
  ] };
  // An MPP 402: WWW-Authenticate Payment challenges and no x402 accepts.
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const mppChallenge = (method, usd, currency, chainId) => `Payment id="x${method}", realm="stub.test", method="${method}", intent="charge", request="${b64u({ amount: String(Math.round(usd * 1e6)), currency, recipient: `0x${"1".repeat(40)}`, methodDetails: { chainId } })}"`;
  let mppHeader = "";
  // quoteUsd: what the unpaid read's 402 asks. signs: what each payment the
  // paid request signs asks, in order (a seller may answer the paid retry
  // with another 402).
  let quoteUsd = 0, signs = [], paidCalls = 0;
  // /api/dualh honors X-Payment-Offers: x402 as an Agent402 server does (no
  // MPP challenge); /api/dual ignores it. unpaidHeaders records each read.
  const unpaidHeaders = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/pricing") return json(200, pricing);
    if (u.pathname === "/api/dualh") {
      unpaidHeaders.push(init.headers || {});
      const only = String(init.headers?.["X-Payment-Offers"] || "").trim().toLowerCase() === "x402";
      return new Response(JSON.stringify(challenge(quoteUsd)), { status: 402, headers: { "content-type": "application/json", ...(only ? {} : { "www-authenticate": mppHeader }) } });
    }
    if (u.pathname === "/api/dear") return json(402, challenge(quoteUsd));
    if (u.pathname === "/api/open") return json(200, { free: true });
    if (u.pathname === "/api/bare") return json(402, { x402Version: 2, accepts: [] });
    if (u.pathname === "/api/dual") return new Response(JSON.stringify(challenge(quoteUsd)), { status: 402, headers: { "content-type": "application/json", "www-authenticate": mppHeader } });
    if (u.pathname === "/api/mpp") return new Response(JSON.stringify({ error: "Payment required" }), { status: 402, headers: { "content-type": "application/json", "www-authenticate": mppHeader } });
    return json(404, {});
  };
  const plainPay = async () => { paidCalls++; return json(200, { paid: true }); };
  const callOf = (opts) => agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl, ...opts }).find((s) => s.name === "agent402_call");
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const dear = (call) => call.execute({ slug: "dear", params: { q: 1 } });
  const ledgerOf = (call) => call[Symbol.for("agent402.spendLedger")]();

  // (a) Caps on and no x402Client: the caps hold to the amount the call's 402
  // quotes. A quote over the cap is refused before the payment fetch runs; one
  // under it is paid and counted. Nothing is refused for the missing client.
  quoteUsd = 0.001;
  const qa = callOf({ fetch: plainPay });
  const ra = await dear(qa);
  ok(ra?.paid === true && paidCalls === 1 && ledgerOf(qa).length === 1 && ledgerOf(qa)[0].usd === 0.001, `a capped paid call with no x402Client is paid at its $0.001 quote and counted (calls ${paidCalls}; ledger ${JSON.stringify(ledgerOf(qa).map((e) => e.usd))})`);
  quoteUsd = 6;
  const ea = await errOf(dear(qa));
  ok(ea?.code === "SPENDING_LIMIT" && ea.limit === "maxPerCallUsd" && ea.priceUsd === 6 && paidCalls === 1 && ledgerOf(qa).length === 1 && /Nothing was paid/.test(ea.message), `with no x402Client, a 402 quoting $6 is refused by the default $5 ceiling before the payment fetch runs (${ea?.message}; payment fetch calls ${paidCalls})`);
  quoteUsd = 0.3;
  const qd = callOf({ fetch: plainPay, maxPerCallUsd: "off", dailyLimitUsd: 0.5 });
  const rd1 = await dear(qd);
  const ea2 = await errOf(dear(qd));
  ok(rd1?.paid === true && ea2?.code === "SPENDING_LIMIT" && ea2.limit === "dailyLimitUsd" && paidCalls === 2 && ledgerOf(qd).length === 1, `with no x402Client, dailyLimitUsd 0.5 counts each quote: $0.3 is paid, the next $0.3 is refused unpaid (${ea2?.message})`);
  // The quote is the dearest option the payment fetch may sign.
  {
    const mixed = async (url) => (new URL(String(url)).pathname === "/api/dear" ? json(402, { x402Version: 2, accepts: [accept(0.01), { ...accept(0.2), network: "eip155:10", asset: "0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85" }] }) : fetchImpl(url));
    const em = await errOf(dear(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl: mixed, fetch: plainPay, maxPerCallUsd: 0.1 }).find((s) => s.name === "agent402_call")));
    ok(em?.code === "SPENDING_LIMIT" && em.priceUsd === 0.2 && paidCalls === 2, `with no x402Client, a 402 whose dearest option asks $0.2 is refused under maxPerCallUsd 0.1 though its cheapest asks $0.01 (${em?.message})`);
    const partly = async (url) => (new URL(String(url)).pathname === "/api/dear" ? json(402, { x402Version: 2, accepts: [accept(0.01), accept(0.01, `0x${"2".repeat(40)}`)] }) : fetchImpl(url));
    const ep = await errOf(dear(agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl: partly, fetch: plainPay }).find((s) => s.name === "agent402_call")));
    ok(ep?.code === "SPENDING_LIMIT" && /cannot be priced/.test(ep.message) && paidCalls === 2, `with no x402Client, a 402 with one option in an unknown asset is refused unpaid (${ep?.message})`);
    const eb = await errOf(callOf({ fetch: plainPay }).execute({ slug: "bare", params: {} }));
    ok(eb?.code === "SPENDING_LIMIT" && paidCalls === 2, `with no x402Client, an accepts-less 402 is refused unpaid (${eb?.message})`);
  }
  // An MPP 402 (an mppx fetch): each challenge is priced from its method,
  // chain and currency, and the dearest is held to the caps.
  {
    const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
    mppHeader = `${mppChallenge("tempo", 0.002, TEMPO_USDC_E, 4217)}, ${mppChallenge("evm", 0.003, USDC, 8453)}`;
    const qm = callOf({ fetch: plainPay, maxPerCallUsd: 1 });
    const rm = await qm.execute({ slug: "mpp", params: {} });
    ok(rm?.paid === true && paidCalls === 3 && ledgerOf(qm)[0]?.usd === 0.003, `an MPP 402 (tempo and evm challenges) is priced at its dearest challenge, $0.003, paid and counted (${JSON.stringify(ledgerOf(qm))})`);
    mppHeader = mppChallenge("tempo", 2, TEMPO_USDC_E, 4217);
    const emc = await errOf(qm.execute({ slug: "mpp", params: {} }));
    ok(emc?.code === "SPENDING_LIMIT" && emc.priceUsd === 2 && paidCalls === 3, `an MPP challenge asking $2 is refused under maxPerCallUsd 1 before the payment fetch runs (${emc?.message})`);
    mppHeader = mppChallenge("tempo", 0.001, `0x${"3".repeat(40)}`, 4217);
    const emu = await errOf(qm.execute({ slug: "mpp", params: {} }));
    ok(emu?.code === "SPENDING_LIMIT" && /cannot be priced/.test(emu.message) && paidCalls === 3, `an MPP challenge in an unknown currency is refused while a cap is set (${emu?.message})`);
    mppHeader = mppChallenge("tempo", 50, `0x${"3".repeat(40)}`, 4217);
    const rmo = await callOf({ fetch: plainPay, maxPerCallUsd: "off" }).execute({ slug: "mpp", params: {} });
    ok(rmo?.paid === true && paidCalls === 4, `control: with the caps off, the MPP 402 goes to the payment fetch as is (calls ${paidCalls})`);
    paidCalls = 2;
  }
  // The notice recommending x402Client is printed once per process.
  {
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", `
      const { agent402ToolSpecs } = await import(${JSON.stringify(new URL("./index.js", import.meta.url).href)});
      const seen = []; console.warn = (m) => seen.push(String(m));
      const pay = async () => new Response("{}");
      agent402ToolSpecs({ baseUrl: "https://stub.test", fetch: pay });
      agent402ToolSpecs({ baseUrl: "https://stub.test", fetch: pay, dailyLimitUsd: 1 });
      agent402ToolSpecs({ baseUrl: "https://stub.test", fetch: pay, maxPerCallUsd: "off" });
      agent402ToolSpecs({ baseUrl: "https://stub.test" });
      process.stdout.write(JSON.stringify(seen));
    `], { encoding: "utf8" });
    const seen = JSON.parse(out);
    ok(seen.length === 1 && /x402Client/.test(seen[0]) && /quotes/.test(seen[0]), `the quote-mode notice is printed once per process (${seen.length}: ${seen[0]})`);
  }
  // An unpaid read that answers 2xx (a free-mode server) is the answer; nothing is paid.
  const ro = await callOf({ fetch: plainPay }).execute({ slug: "open", params: {} });
  ok(ro?.free === true && paidCalls === 2, `an unpaid 2xx answer is used and the payment fetch is not called (calls ${paidCalls})`);

  // (b) Caps off and no x402Client: the payment fetch is used.
  const rb = await dear(callOf({ fetch: plainPay, maxPerCallUsd: "off" }));
  ok(rb?.paid === true && paidCalls === 3, `caps off ("off"): the payment fetch is used with no x402Client (calls ${paidCalls})`);
  const rb0 = await dear(callOf({ fetch: plainPay, maxPerCallUsd: 0 }));
  ok(rb0?.paid === true && paidCalls === 4, `caps off (0): the payment fetch is used with no x402Client (calls ${paidCalls})`);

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
  const payingWith = (client, sent, seenHeaders = []) => async (_url, init = {}) => {
    seenHeaders.push(init.headers || {});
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
  // (f) With an x402Client, a dual-stack 402 (x402 accepts and MPP
  // challenges): the guard sees only x402 signing, so a call the payment fetch
  // paid with no x402 signing (an MPP challenge) is booked at the 402's MPP
  // quote, and that fetch's later calls hold their MPP challenges to the caps.
  {
    const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
    const before = paidCalls;
    quoteUsd = 0.01;
    mppHeader = mppChallenge("tempo", 0.5, TEMPO_USDC_E, 4217);
    const viaMpp = callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 1, dailyLimitUsd: 0.6 });
    const r1 = await viaMpp.execute({ slug: "dual", params: {} });
    ok(r1?.paid === true && paidCalls === before + 1 && ledgerOf(viaMpp).length === 1 && ledgerOf(viaMpp)[0].usd === 0.5, `x402Client mode: a dual-stack call paid with no x402 signing is booked at its $0.5 MPP quote (${JSON.stringify(ledgerOf(viaMpp))})`);
    const e2 = await errOf(viaMpp.execute({ slug: "dual", params: {} }));
    ok(e2?.code === "SPENDING_LIMIT" && e2.limit === "dailyLimitUsd" && e2.priceUsd === 0.5 && /x402 offer alone/.test(e2.message) && paidCalls === before + 1, `x402Client mode: the next $0.5 MPP challenge, over the $0.1 dailyLimitUsd leaves, is refused before paying when the server keeps offering it (${e2?.message})`);
    // The first call already: an MPP challenge over the caps beside an x402
    // accept that fits, on a server that ignores X-Payment-Offers, is refused
    // before the payment fetch runs, and nothing is booked.
    const first = callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 0.1 });
    const e1 = await errOf(first.execute({ slug: "dual", params: {} }));
    ok(e1?.code === "SPENDING_LIMIT" && e1.priceUsd === 0.5 && paidCalls === before + 1 && ledgerOf(first).length === 0, `x402Client mode: a first dual-stack call whose $0.5 MPP challenge is over maxPerCallUsd 0.1 is refused unpaid on a server that ignores X-Payment-Offers (${e1?.message})`);
    // An MPP-only 402: the x402Client cannot sign it, so it is held to its quote.
    mppHeader = mppChallenge("tempo", 0.05, TEMPO_USDC_E, 4217);
    const mo = callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 0.1 });
    const r3 = await mo.execute({ slug: "mpp", params: {} });
    ok(r3?.paid === true && paidCalls === before + 2 && ledgerOf(mo)[0]?.usd === 0.05, `x402Client mode: an MPP-only 402 quoting $0.05 under maxPerCallUsd 0.1 is paid and counted (${JSON.stringify(ledgerOf(mo))})`);
    mppHeader = mppChallenge("tempo", 0.5, TEMPO_USDC_E, 4217);
    const e4 = await errOf(mo.execute({ slug: "mpp", params: {} }));
    ok(e4?.code === "SPENDING_LIMIT" && e4.priceUsd === 0.5 && paidCalls === before + 2, `x402Client mode: an MPP-only 402 quoting $0.5 is refused under maxPerCallUsd 0.1 before the payment fetch runs (${e4?.message})`);
    // Controls: an x402 payment fetch signing through the guarded client on the
    // same dual-stack 402 is paid and counted once at what it signed, and an
    // MPP challenge over the cap does not refuse it.
    const client = makeClient();
    const sent = [], seenHeaders = [];
    const viaX402 = callOf({ fetch: payingWith(client, sent, seenHeaders), x402Client: client, maxPerCallUsd: 0.1 });
    signs = [0.01];
    unpaidHeaders.length = 0;
    const r5 = await viaX402.execute({ slug: "dualh", params: {} });
    const r6 = await viaX402.execute({ slug: "dualh", params: {} });
    ok(r5?.paid === true && r6?.paid === true && sent.join() === "0.01,0.01" && JSON.stringify(ledgerOf(viaX402).map((e) => e.usd)) === "[0.01,0.01]", `x402Client mode: on a server that honors X-Payment-Offers, a dual-stack call whose MPP challenge asks $0.5 is paid over x402 under maxPerCallUsd 0.1, booked at what it signed (${JSON.stringify(ledgerOf(viaX402))})`);
    ok(seenHeaders.length === 2 && seenHeaders.every((h) => h["X-Payment-Offers"] === "x402") && unpaidHeaders.filter((h) => h["X-Payment-Offers"] === "x402").length === 2, `and each paid request asked for the x402 offer alone (${JSON.stringify(seenHeaders.map((h) => h["X-Payment-Offers"] ?? null))})`);
    // Control: MPP challenges inside the caps leave the request as it was.
    mppHeader = mppChallenge("tempo", 0.01, TEMPO_USDC_E, 4217);
    const seen2 = [];
    const c2 = makeClient();
    const inCap = callOf({ fetch: payingWith(c2, [], seen2), x402Client: c2, maxPerCallUsd: 0.1 });
    const r7 = await inCap.execute({ slug: "dualh", params: {} });
    ok(r7?.paid === true && seen2.length === 1 && seen2[0]["X-Payment-Offers"] === undefined, `control: MPP challenges inside the caps leave the paid request without X-Payment-Offers (${JSON.stringify(seen2)})`);
    mppHeader = "";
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
