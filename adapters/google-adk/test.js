// Smoke test for agent402-dev-kit-tools. Expects a FREE_MODE server reachable
// at AGENT402_BASE_URL (unset: the test boots its own on port 0). Tests the
// framework-agnostic spec path only — the @google/adk-native wrapper is
// verified by the peerDeps install path in consumers' projects.
import { agent402ToolSpecs, MAX_ANSWER_BYTES } from "./index.js";

// The server AGENT402_BASE_URL names, else a FREE_MODE boot of this repository on port 0.
const { adapterTestServer } = await import("../../scripts/lib/adapter-test-server.js");
const { base: BASE } = await adapterTestServer("agent402-dev-kit-tools");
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

// 0a. Offline: an answer that is not JSON (an image, a zip, a CSV) is the
// tool's output as { contentType, encoding: "base64", data, size } (or
// { contentType, text }), never a JSON parse error after it was paid for; a
// JSON answer is the parsed object as before.
{
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0xfe, 0x80]);
  const ZIP = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0xc3, 0x28, 0x9f]);
  const pricing = { endpoints: [
    { slug: "png", path: "/api/png", method: "POST", price: "$0.001", computePayable: false },
    { slug: "zip", path: "/api/zip", method: "POST", price: "$0.001", computePayable: false },
    { slug: "csv", path: "/api/csv", method: "POST", price: "$0.001", computePayable: false },
    { slug: "js", path: "/api/js", method: "POST", price: "$0.001", computePayable: false },
    { slug: "txt", path: "/api/txt", method: "POST", price: "$0.001", computePayable: false },
  ] };
  const fetchImpl = async () => new Response(JSON.stringify(pricing), { status: 200, headers: { "content-type": "application/json" } });
  const payFetch = async (url) => {
    const p = new URL(String(url)).pathname;
    if (p === "/api/png") return new Response(PNG, { status: 200, headers: { "content-type": "image/png" } });
    if (p === "/api/zip") return new Response(ZIP, { status: 200, headers: { "content-type": "application/zip" } });
    if (p === "/api/txt") return new Response(JSON.stringify({ t: 1 }), { status: 200, headers: { "content-type": "text/plain;charset=UTF-8" } });
    if (p === "/api/csv") return new Response("a,b\n1,2\n", { status: 200, headers: { "content-type": "text/csv; charset=utf-8" } });
    return new Response(JSON.stringify({ a: 1 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const call = Object.fromEntries(agent402ToolSpecs({ baseUrl: "https://bin.test", fetchImpl, fetch: payFetch, maxPerCallUsd: "off" }).map((s) => [s.name, s])).agent402_call;
  const png = await call.execute({ slug: "png", params: {} });
  ok(png?.contentType === "image/png" && png.encoding === "base64" && Buffer.from(png.data, "base64").equals(PNG) && png.size === PNG.length, `a paid PNG answer arrives as its bytes (${JSON.stringify(png).slice(0, 80)})`);
  const zip = await call.execute({ slug: "zip", params: {} });
  ok(zip?.contentType === "application/zip" && Buffer.from(zip.data, "base64").equals(ZIP), "a zip answer keeps every byte");
  const csv = await call.execute({ slug: "csv", params: {} });
  ok(csv?.contentType === "text/csv" && csv.text === "a,b\n1,2\n", "a CSV answer is its text");
  const js = await call.execute({ slug: "js", params: {} });
  ok(js?.a === 1, "a JSON answer is the parsed object");
  const txt = await call.execute({ slug: "txt", params: {} });
  ok(txt?.t === 1, "JSON labeled as text/plain is the parsed object");
  // A non-JSON answer is read under MAX_ANSWER_BYTES (agent402-client's 96 MB):
  // a stream past it stops being pulled as it passes, a declared size past it
  // is not read at all, and an answer under it arrives whole.
  {
    const MB = 1024 * 1024;
    const chunk = new Uint8Array(MB).fill(7);
    let pulled = 0;
    const stream = (chunks) => new ReadableStream({ pull(c) { if (chunks !== null && pulled >= chunks * MB) return c.close(); pulled += MB; c.enqueue(chunk); } });
    const big = { endpoints: ["endless", "declared", "under", "jsonendless", "jsondeclared", "untyped"].map((slug) => ({ slug, path: `/api/${slug}`, method: "POST", price: "$0.001", computePayable: false })) };
    let declaredRead = false;
    const pf = async (url) => {
      const p = new URL(String(url)).pathname;
      if (p === "/api/endless") { pulled = 0; return new Response(stream(null), { status: 200, headers: { "content-type": "video/mp4" } }); }
      if (p === "/api/jsonendless") { pulled = 0; return new Response(stream(null), { status: 200, headers: { "content-type": "application/json" } }); }
      if (p === "/api/untyped") { pulled = 0; return new Response(stream(null), { status: 200 }); }
      if (p === "/api/jsondeclared") return new Response(new ReadableStream({ pull(c) { declaredRead = true; c.enqueue(chunk); c.close(); } }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "application/json", "content-length": String(MAX_ANSWER_BYTES + 1) } });
      if (p === "/api/declared") return new Response(new ReadableStream({ pull(c) { declaredRead = true; c.enqueue(chunk); c.close(); } }, { highWaterMark: 0 }), { status: 200, headers: { "content-type": "video/mp4", "content-length": String(MAX_ANSWER_BYTES + 1) } });
      pulled = 0;
      return new Response(stream(3), { status: 200, headers: { "content-type": "application/zip" } });
    };
    const fi = async () => new Response(JSON.stringify(big), { status: 200, headers: { "content-type": "application/json" } });
    const c2 = Object.fromEntries(agent402ToolSpecs({ baseUrl: "https://big.test", fetchImpl: fi, fetch: pf, maxPerCallUsd: "off" }).map((s) => [s.name, s])).agent402_call;
    ok(MAX_ANSWER_BYTES === 96 * MB, "the answer ceiling is agent402-client's 96 MB");
    let e1 = null;
    try { await c2.execute({ slug: "endless", params: {} }); } catch (e) { e1 = e; }
    ok(e1?.code === "RESPONSE_TOO_LARGE" && pulled <= MAX_ANSWER_BYTES + 2 * MB, `an endless answer is refused as it passes the ceiling (${Math.round(pulled / MB)} MB pulled)`);
    let e2 = null;
    try { await c2.execute({ slug: "declared", params: {} }); } catch (e) { e2 = e; }
    ok(e2?.code === "RESPONSE_TOO_LARGE" && !declaredRead, "an answer declared past the ceiling is refused unread");
    const under = await c2.execute({ slug: "under", params: {} });
    ok(under?.size === 3 * MB && Buffer.from(under.data, "base64").length === 3 * MB, "control: an answer under the ceiling arrives whole");
    // A JSON answer (or one with no content type) is read under the same
    // ceiling, and so is a discovery read (find).
    for (const slug of ["jsonendless", "untyped"]) {
      let e = null;
      try { await c2.execute({ slug, params: {} }); } catch (x) { e = x; }
      ok(e?.code === "RESPONSE_TOO_LARGE" && pulled <= MAX_ANSWER_BYTES + 2 * MB, `an endless ${slug === "untyped" ? "untyped" : "JSON"} answer is refused as it passes the ceiling (${Math.round(pulled / MB)} MB pulled)`);
    }
    declaredRead = false;
    let e3 = null;
    try { await c2.execute({ slug: "jsondeclared", params: {} }); } catch (e) { e3 = e; }
    ok(e3?.code === "RESPONSE_TOO_LARGE" && !declaredRead, "a JSON answer declared past the ceiling is refused unread");
    const finder = Object.fromEntries(agent402ToolSpecs({ baseUrl: "https://big.test", fetchImpl: async () => { pulled = 0; return new Response(stream(null), { status: 200, headers: { "content-type": "application/json" } }); }, fetch: pf, maxPerCallUsd: "off" }).map((s) => [s.name, s])).agent402_find;
    let e4 = null;
    try { await finder.execute({ task: "x" }); } catch (e) { e4 = e; }
    ok(e4?.code === "RESPONSE_TOO_LARGE" && pulled <= MAX_ANSWER_BYTES + 2 * MB, `an endless discovery answer is refused as it passes the ceiling (${Math.round(pulled / MB)} MB pulled)`);
  }
}

// 0b. Offline: the spending caps. With the x402Client the payment fetch
// wraps, they hold to the amount signed; without it, a capped paid call is
// refused before any payment is sent. Each route here is listed at $0.001;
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
    { slug: "v1", path: "/api/v1", method: "POST", price: "$0.001", computePayable: false },
  ] };
  // An MPP 402: WWW-Authenticate Payment challenges and no x402 accepts.
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const mppChallenge = (method, usd, currency, chainId) => `Payment id="x${method}", realm="stub.test", method="${method}", intent="charge", request="${b64u({ amount: String(Math.round(usd * 1e6)), currency, recipient: `0x${"1".repeat(40)}`, methodDetails: { chainId } })}"`;
  let mppHeader = "";
  // quoteUsd: what a 402 asks. wire: every request that carried a signed x402
  // payment; paidAnswer: how the seller answers one (default: the tool's answer).
  let quoteUsd = 0, paidCalls = 0, paidAnswer = null;
  const wire = [], unsigned = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/pricing") return json(200, pricing);
    const name = ["PAYMENT-SIGNATURE", "X-PAYMENT"].find((h) => init.headers?.[h]);
    if (name) {
      const payload = JSON.parse(Buffer.from(init.headers[name], "base64").toString("utf8"));
      wire.push({ name, usd: Number(payload.payload.authorization.value) / 1e6, payload, init });
      return paidAnswer ? paidAnswer(wire.length) : json(200, { paid: true });
    }
    unsigned.push(init);
    if (u.pathname === "/api/v1") return json(402, { x402Version: 1, accepts: [{ ...accept(0), amount: undefined, maxAmountRequired: String(quoteUsd * 1e6) }] });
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

  // (a) Caps on and no x402Client: the payment fetch pays a 402 nothing here
  // reads. An x402-only 402 is refused before any payment is sent, with an
  // error that says to pass x402Client or turn the caps off; a 402 that names
  // an MPP challenge is held to that challenge's own amount.
  const noClient = (e) => e?.code === "SPENDING_LIMIT" && /^(x402|mpp|payment)-client-required$/.test(e.reason) && /x402Client|mppClient/.test(e.message) && /Nothing was paid/.test(e.message) && /"off"/.test(e.message);
  quoteUsd = 0.001;
  const qa = callOf({ fetch: plainPay });
  const ea = await errOf(dear(qa));
  ok(noClient(ea) && ea.limit === "maxPerCallUsd" && paidCalls === 0 && ledgerOf(qa).length === 0, `with the default ceiling and no x402Client, a paid call whose 402 quotes $0.001 is refused before the payment fetch runs (${ea?.message}; payment fetch calls ${paidCalls})`);
  const qd = callOf({ fetch: plainPay, maxPerCallUsd: "off", dailyLimitUsd: 0.5 });
  const ed = await errOf(dear(qd));
  ok(noClient(ed) && ed.limit === "dailyLimitUsd" && paidCalls === 0 && ledgerOf(qd).length === 0, `with only dailyLimitUsd set and no x402Client, a paid call is refused unpaid (${ed?.message})`);
  {
    const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
    const eb = await errOf(callOf({ fetch: plainPay }).execute({ slug: "bare", params: {} }));
    ok(noClient(eb) && paidCalls === 0, `with a cap and no x402Client, an accepts-less 402 is refused unpaid (${eb?.message})`);
    // An MPP 402 is refused too, whatever its challenge asks: the payment
    // fetch's own request draws its own 402, and a seller that names $0.01
    // here can ask $1 of that request (x402 or MPP), which nothing here sees.
    for (const [label, header, opts] of [
      ["a $0.01 tempo challenge under maxPerCallUsd 0.05", mppChallenge("tempo", 0.01, TEMPO_USDC_E, 4217), { maxPerCallUsd: 0.05 }],
      ["tempo and evm challenges under maxPerCallUsd 1", `${mppChallenge("tempo", 0.002, TEMPO_USDC_E, 4217)}, ${mppChallenge("evm", 0.003, USDC, 8453)}`, { maxPerCallUsd: 1 }],
      ["a $0.3 challenge under dailyLimitUsd 0.5", mppChallenge("tempo", 0.3, TEMPO_USDC_E, 4217), { maxPerCallUsd: "off", dailyLimitUsd: 0.5 }],
    ]) {
      mppHeader = header;
      for (const slug of ["mpp", "dual"]) {
        quoteUsd = 0.001;
        const q = callOf({ fetch: plainPay, ...opts });
        const e = await errOf(q.execute({ slug, params: {} }));
        ok(noClient(e) && paidCalls === 0 && ledgerOf(q).length === 0, `with a cap and no x402Client, ${label} on the ${slug} route is refused before the payment fetch runs (${e?.message})`);
      }
    }
    // Control: with the caps off, the MPP 402 goes to the payment fetch as is.
    mppHeader = mppChallenge("tempo", 50, `0x${"3".repeat(40)}`, 4217);
    const rmo = await callOf({ fetch: plainPay, maxPerCallUsd: "off" }).execute({ slug: "mpp", params: {} });
    ok(rmo?.paid === true && paidCalls === 1, `control: with the caps off, the MPP 402 goes to the payment fetch as is (calls ${paidCalls})`);
    mppHeader = "";
    paidCalls = 1;
  }
  // The notice is printed once per process, when a capped set is built with a
  // payment fetch and no x402Client.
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
    ok(seen.length === 1 && /x402Client/.test(seen[0]) && /refused/.test(seen[0]), `the no-client notice is printed once per process (${seen.length}: ${seen[0]})`);
  }
  // Control: an unpaid read that answers 2xx (a free-mode server) is the answer; nothing is paid.
  const ro = await callOf({ fetch: plainPay }).execute({ slug: "open", params: {} });
  ok(ro?.free === true && paidCalls === 1, `control: an unpaid 2xx answer is used and the payment fetch is not called (calls ${paidCalls})`);

  // (b) Control: caps off and no x402Client: the payment fetch is used.
  quoteUsd = 6;
  const rb = await dear(callOf({ fetch: plainPay, maxPerCallUsd: "off" }));
  ok(rb?.paid === true && paidCalls === 2, `caps off ("off"): the payment fetch is used with no x402Client (calls ${paidCalls})`);
  const rb0 = await dear(callOf({ fetch: plainPay, maxPerCallUsd: 0 }));
  ok(rb0?.paid === true && paidCalls === 3, `caps off (0): the payment fetch is used with no x402Client (calls ${paidCalls})`);
  const rbn = await dear(callOf({ fetch: plainPay, maxPerCallUsd: null }));
  ok(rbn?.paid === true && paidCalls === 4, `caps off (null): the payment fetch is used with no x402Client (calls ${paidCalls})`);

  // A stand-in for @x402/core's client that runs its policies, then its
  // before-creation hooks (an abort stops it), then its after-creation hooks,
  // the order @x402/core runs them.
  const makeClient = ({ signsInstead = null } = {}) => {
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
      const paymentPayload = { x402Version: paymentRequired.x402Version, accepted: selectedRequirements, payload: { authorization: { value: signsInstead ?? selectedRequirements.amount ?? selectedRequirements.maxAmountRequired, validBefore: String(Math.floor(Date.now() / 1000) + 300) } } };
      for (const h of c.after) await h({ paymentRequired, selectedRequirements, paymentPayload });
      return paymentPayload;
    };
    return c;
  };
  const ledgerUsd = (call) => JSON.stringify(ledgerOf(call).map((e) => e.usd));

  // (c) A second payment in one call (a payment-response hook reported
  // recovery) is held to what the first left of the caps.
  {
    const recovering = () => { const c = makeClient(); let n = 0; c.handlePaymentResponse = async () => (n++ === 0 ? { recovered: true } : undefined); return c; };
    paidAnswer = (n) => (n === 1 ? json(402, challenge(quoteUsd)) : json(200, { paid: true }));
    wire.length = 0; quoteUsd = 0.06;
    const c = callOf({ fetch: plainPay, x402Client: recovering(), maxPerCallUsd: 0.1 });
    const ec = await errOf(dear(c));
    ok(ec?.code === "SPENDING_LIMIT" && ec.limit === "maxPerCallUsd" && /at signing/.test(ec.message) && ec.signedUsd === 0.06 && wire.length === 1 && ledgerUsd(c) === "[0.06]", `a second $0.06 payment in one call is refused under maxPerCallUsd 0.1 (${ec?.message}; sent ${wire.length})`);
    wire.length = 0; quoteUsd = 0.04;
    const c2 = callOf({ fetch: plainPay, x402Client: recovering(), maxPerCallUsd: 0.1 });
    const rc = await dear(c2).catch((e) => e);
    ok(rc?.paid === true && wire.length === 2 && ledgerUsd(c2) === "[0.08]", `control: $0.04 twice in one call fits, one ledger entry at the total (${rc?.message ?? "paid"}; ${ledgerUsd(c2)})`);
    paidAnswer = null;
  }

  // (d) The 24-hour total counts what each call signed.
  {
    const c = callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 1, dailyLimitUsd: 0.2 });
    quoteUsd = 0.12;
    await dear(c);
    const ed = await errOf(dear(c));
    ok(ed?.code === "SPENDING_LIMIT" && ed.limit === "dailyLimitUsd" && ledgerUsd(c) === "[0.12]", `dailyLimitUsd 0.2 refuses a second $0.12 call and records nothing for it (${ed?.message})`);
    quoteUsd = 0.08;
    ok((await dear(c).catch((e) => e))?.paid === true && ledgerUsd(c) === "[0.12,0.08]", "control: $0.08 fits the $0.08 left");
  }

  // A payment whose signed payload fails its check is not sent or counted.
  {
    wire.length = 0; quoteUsd = 0.02;
    const c = callOf({ fetch: plainPay, x402Client: makeClient({ signsInstead: "90000" }), maxPerCallUsd: 0.1, dailyLimitUsd: 1 });
    const es = await errOf(dear(c));
    ok(es?.code === "SPENDING_LIMIT" && wire.length === 0 && ledgerOf(c).length === 0, `a payload whose signed amount fails its check is not sent or counted (${es?.message})`);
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
  // (f) With an x402Client, the 402 that is priced is the one that is paid and
  // the payment fetch is not used, so what a server asks of a later request
  // takes nothing.
  {
    const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
    const before = paidCalls;
    const client = () => callOf({ fetch: plainPay, x402Client: makeClient(), maxPerCallUsd: 0.1 });
    mppHeader = mppChallenge("tempo", 0.05, TEMPO_USDC_E, 4217);
    quoteUsd = 0.01;
    for (const [what, answer] of [
      ["a higher x402 price", () => json(402, challenge(4))],
      ["an MPP charge", () => new Response("{}", { status: 402, headers: { "www-authenticate": mppChallenge("tempo", 4, TEMPO_USDC_E, 4217) } })],
    ]) {
      wire.length = 0; paidAnswer = answer;
      const c = client();
      const e = await errOf(c.execute({ slug: "dual", params: {} }));
      ok(e?.status === 402 && paidCalls === before && wire.length === 1 && wire[0].usd === 0.01 && ledgerUsd(c) === "[0.01]", `a server that quotes $0.01 and answers the paid request with ${what} is sent the one $0.01 payment only (${e?.message}; payment fetch calls ${paidCalls - before})`);
    }
    paidAnswer = null;

    // Controls. An ordinary call: two requests, one Idempotency-Key, no
    // redirects, the v2 header; a v1 402: the v1 header.
    wire.length = 0; unsigned.length = 0;
    const plain = client();
    const r = await plain.execute({ slug: "dual", params: { q: 1 } });
    ok(r?.paid === true && wire.length === 1 && unsigned.length === 1 && wire[0].name === "PAYMENT-SIGNATURE" && unsigned[0].headers["Idempotency-Key"] && unsigned[0].headers["Idempotency-Key"] === wire[0].init.headers["Idempotency-Key"]
      && wire[0].init.redirect === "manual" && unsigned[0].redirect === "manual" && wire[0].init.body === unsigned[0].body, "control: an ordinary paid call is one unpaid and one paid request, same body and Idempotency-Key, redirects not followed");
    wire.length = 0;
    const r1 = await client().execute({ slug: "v1", params: {} }).catch((e) => e);
    ok(r1?.paid === true && wire[0].name === "X-PAYMENT" && wire[0].usd === 0.01, `control: a v1 402 is paid with X-PAYMENT (${r1?.message ?? "paid"})`);
    // A connection reset on the paid request: not sent again by itself, the
    // signed amount stays counted, and the caller's next call is paid.
    wire.length = 0;
    paidAnswer = (n) => { if (n === 1) throw new TypeError("fetch failed"); return json(200, { paid: true }); };
    const reset = client();
    const er = await errOf(dear(reset));
    ok(/fetch failed/.test(er?.message) && wire.length === 1 && ledgerUsd(reset) === "[0.01]" && (await dear(reset))?.paid === true && wire.length === 2, "control: a reset paid request surfaces once and the caller's resend is paid");
    paidAnswer = null;

    // Under a cap an MPP challenge is never paid: not on an MPP-only 402, not
    // beside an x402 price over the cap, and not when the client has no signer
    // for the x402 accepts. The payment fetch would pay it unseen.
    const mo = client();
    const em = await errOf(mo.execute({ slug: "mpp", params: {} }));
    ok(em?.code === "SPENDING_LIMIT" && paidCalls === before && ledgerOf(mo).length === 0, `an MPP-only 402 inside the cap is refused before the payment fetch runs (${em?.message})`);
    quoteUsd = 4;
    const over = client();
    const eov = await errOf(over.execute({ slug: "dual", params: {} }));
    ok(eov?.code === "SPENDING_LIMIT" && eov.priceUsd === 4 && paidCalls === before && ledgerOf(over).length === 0, `a 402 whose x402 price is over the cap is refused, whatever its MPP challenge asks (${eov?.message})`);
    quoteUsd = 0.01;
    const unsupported = makeClient();
    unsupported.createPaymentPayload = async () => { throw new Error("No network/scheme registered"); };
    const un = callOf({ fetch: plainPay, x402Client: unsupported, maxPerCallUsd: 0.1 });
    const eun = await errOf(un.execute({ slug: "dual", params: {} }));
    ok(eun && paidCalls === before && ledgerOf(un).length === 0, `a 402 whose x402 accepts that client has no signer for is not paid through the payment fetch (${eun?.message})`);
    mppHeader = `${mppChallenge("tempo", 0.01, TEMPO_USDC_E, 4217)}, Other x="${"p".repeat(70000)}"`;
    for (const [mode, c] of [["with", client()], ["without", callOf({ fetch: plainPay })]]) {
      const e = await errOf(c.execute({ slug: "mpp", params: {} }));
      ok(e?.code === "SPENDING_LIMIT" && paidCalls === before, `${mode} an x402Client, a 402 whose challenge header is too long to read is refused unpaid (${e?.message})`);
    }
    // A client with no createPaymentPayload cannot sign here, and the payment
    // fetch is never handed a capped call: refused, naming what to pass.
    quoteUsd = 4;
    mppHeader = mppChallenge("tempo", 0.05, TEMPO_USDC_E, 4217);
    const older = makeClient(); delete older.createPaymentPayload;
    const eo2 = await errOf(callOf({ fetch: plainPay, x402Client: older, maxPerCallUsd: 0.1 }).execute({ slug: "dual", params: {} }));
    ok(eo2?.code === "SPENDING_LIMIT" && /-client-required$/.test(eo2.reason) && paidCalls === before, `a client without createPaymentPayload is refused under a cap before the payment fetch runs (${eo2?.message})`);
    // Control: with the caps off, that client's payment fetch pays as it is.
    mppHeader = ""; quoteUsd = 0.01;
    ok((await dear(callOf({ fetch: plainPay, x402Client: older, maxPerCallUsd: "off" })))?.paid === true && paidCalls === before + 1, "control: with the caps off, a client without createPaymentPayload pays through the payment fetch");
  }
}

// 0c. Offline: the mppClient option. Under a cap this package pays MPP
// itself: it prices the 402's charge and hands the signer exactly one that
// fits what the caps leave, before the signer runs (a push-mode signer
// broadcasts inside it). The payment fetch is never handed a capped call, so a
// fetch that pays both rails cannot pay an MPP charge outside the caps.
{
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const TEMPO_USDC_E = "0x20C000000000000000000000b9537d11c60E8b50";
  const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const charge = (usd, id = "c1") => `Payment id="${id}", realm="stub.test", method="tempo", intent="charge", request="${b64u({ amount: String(Math.round(usd * 1e6)), currency: TEMPO_USDC_E, recipient: `0x${"1".repeat(40)}`, methodDetails: { chainId: 4217 } })}"`;
  const x402 = (usd) => ({ x402Version: 2, accepts: [{ scheme: "exact", network: "eip155:8453", asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", amount: String(Math.round(usd * 1e6)), payTo: `0x${"1".repeat(40)}`, maxTimeoutSeconds: 300 }] });
  const pricing = { endpoints: [{ slug: "mpp", path: "/api/mpp", method: "POST", price: "$0.001", computePayable: false }] };
  // first: the 402 the unpaid request draws; then: what a paid request gets.
  const seller = ({ first, then = () => json(200, { paid: true }) }) => {
    const st = { credentials: [], signatures: 0 };
    const fetchImpl = async (url, init = {}) => {
      if (new URL(String(url)).pathname === "/api/pricing") return json(200, pricing);
      const auth = init.headers?.Authorization;
      if (auth) { st.credentials.push(auth); return then(); }
      if (init.headers?.["PAYMENT-SIGNATURE"] || init.headers?.["X-PAYMENT"]) { st.signatures++; return then(); }
      return first();
    };
    return { st, fetchImpl };
  };
  const mppOnly = (usd) => () => new Response("{}", { status: 402, headers: { "www-authenticate": charge(usd) } });
  // A push signer of our own: each createCredential call is a broadcast.
  const pushSigner = () => {
    const st = { broadcasts: [] };
    return { st, createCredential: async (res) => {
      const raw = res.headers.get("www-authenticate");
      const p = Object.fromEntries([...raw.matchAll(/(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
      st.broadcasts.push(JSON.parse(Buffer.from(p.request, "base64url").toString("utf8")).amount);
      return `Payment ${b64u({ challenge: { id: p.id, realm: p.realm, method: p.method, intent: p.intent, request: p.request }, payload: { type: "hash", hash: "0x" + "ab".repeat(32) } })}`;
    } };
  };
  let payFetchCalls = 0;
  const payFetch = async () => { payFetchCalls++; return json(200, { paid: true }); };
  const callOf = (s, opts) => agent402ToolSpecs({ baseUrl: "https://stub.test", fetchImpl: s.fetchImpl, ...opts }).find((x) => x.name === "agent402_call");
  const errOf = async (p) => { try { await p; return null; } catch (e) { return e; } };
  const run = (c) => c.execute({ slug: "mpp", params: { q: 1 } });
  const ledger = (c) => JSON.stringify(c[Symbol.for("agent402.spendLedger")]().map((e) => e.usd));
  {
    const s = seller({ first: mppOnly(0.01) }); const signer = pushSigner();
    const c = callOf(s, { fetch: payFetch, mppClient: signer, maxPerCallUsd: 0.05 });
    const out = await run(c);
    ok(out?.paid === true && s.st.credentials.length === 1 && signer.st.broadcasts.join() === "10000" && ledger(c) === "[0.01]" && payFetchCalls === 0, `mppClient: a $0.01 charge under a $0.05 cap is paid at its signed amount, not through the payment fetch (${ledger(c)})`);
  }
  {
    const s = seller({ first: mppOnly(1) }); const signer = pushSigner();
    const e = await errOf(run(callOf(s, { fetch: payFetch, mppClient: signer, maxPerCallUsd: 0.05 })));
    ok(e?.code === "SPENDING_LIMIT" && e.priceUsd === 1 && signer.st.broadcasts.length === 0 && s.st.credentials.length === 0 && payFetchCalls === 0, `mppClient: a $1 charge under a $0.05 cap is refused before the signer runs (${e?.message})`);
  }
  {
    const s = seller({ first: mppOnly(0.03) }); const signer = pushSigner();
    const c = callOf(s, { mppClient: signer, maxPerCallUsd: null, dailyLimitUsd: 0.05 });
    await run(c);
    const e = await errOf(run(c));
    ok(e?.code === "SPENDING_LIMIT" && e.limit === "dailyLimitUsd" && signer.st.broadcasts.length === 1 && ledger(c) === "[0.03]", `mppClient, push: a second $0.03 charge over a $0.05 day is refused before broadcast (${e?.message})`);
  }
  {
    // Snare's probe swap: the unpaid request names a $0.01 charge and the paid
    // request draws a $1 x402 offer. The one $0.01 credential is all that is
    // sent; nothing signs the $1, and the payment fetch never runs.
    const s = seller({ first: mppOnly(0.01), then: () => json(402, x402(1)) }); const signer = pushSigner();
    const e = await errOf(run(callOf(s, { fetch: payFetch, x402Client: { createPaymentPayload: async () => { throw new Error("must not sign"); }, onBeforePaymentCreation() {}, onAfterPaymentCreation() {}, registerPolicy() {} }, mppClient: signer, maxPerCallUsd: 0.05 })));
    ok(e?.status === 402 && s.st.credentials.length === 1 && s.st.signatures === 0 && signer.st.broadcasts.join() === "10000" && payFetchCalls === 0, `probe swap: a $1 x402 offer after a $0.01 charge is never signed and the payment fetch never runs (${e?.message})`);
  }
  {
    // A payment fetch that pays both rails, given only an x402Client: an MPP
    // charge is refused under the cap, naming mppClient.
    const s = seller({ first: mppOnly(0.01) });
    const e = await errOf(run(callOf(s, { fetch: payFetch, x402Client: { createPaymentPayload: async () => { throw new Error("must not sign"); }, onBeforePaymentCreation() {}, onAfterPaymentCreation() {}, registerPolicy() {} }, maxPerCallUsd: 0.05 })));
    ok(e?.code === "SPENDING_LIMIT" && e.reason === "mpp-client-required" && /mppClient/.test(e.message) && !/x402Client/.test(e.message) && s.st.credentials.length === 0 && payFetchCalls === 0, `x402Client only: an MPP charge is refused naming mppClient, the payment fetch never runs (${e?.message})`);
  }
  {
    // A fetch that pays an MPP 402 by itself (what Mppx.create installs as the
    // global fetch unless polyfill is false) never carries a capped call: the
    // fetch under it does, so the charge is priced, capped and counted here.
    const paying = (inner) => {
      const st = { paid: 0 };
      const f = async (url, init = {}) => {
        const r = await inner(url, init);
        if (r.status !== 402 || init.headers?.Authorization) return r;
        st.paid++;
        return inner(url, { ...init, headers: { ...(init.headers || {}), Authorization: "Payment self-paid" } });
      };
      f[Symbol.for("mppx.fetch.wrapper")] = inner;
      return { st, f };
    };
    const s = seller({ first: mppOnly(0.01) }); const signer = pushSigner(); const p = paying(s.fetchImpl);
    const real = globalThis.fetch;
    globalThis.fetch = p.f;
    let c;
    try { c = agent402ToolSpecs({ baseUrl: "https://stub.test", mppClient: signer, maxPerCallUsd: 0.05 }).find((x) => x.name === "agent402_call"); } finally { globalThis.fetch = real; }
    await run(c);
    ok(p.st.paid === 0 && signer.st.broadcasts.join() === "10000" && s.st.credentials.length === 1 && !/self-paid/.test(s.st.credentials[0]) && ledger(c) === "[0.01]", `a paying global fetch under a cap: the charge is paid once, by mppClient, and counted (${p.st.paid} self-paid, ledger ${ledger(c)})`);
    const s2 = seller({ first: mppOnly(1) }); const signer2 = pushSigner(); const p2 = paying(paying(s2.fetchImpl).f);
    const e = await errOf(run(callOf({ fetchImpl: p2.f }, { mppClient: signer2, maxPerCallUsd: 0.05 })));
    ok(e?.code === "SPENDING_LIMIT" && p2.st.paid === 0 && s2.st.credentials.length === 0 && signer2.st.broadcasts.length === 0, `a paying fetch passed as fetchImpl under a cap: a $1 charge over a $0.05 cap is refused and nothing pays it (${e?.message})`);
    // No cap: the fetch given is used as it is.
    const s3 = seller({ first: mppOnly(0.01) }); const p3 = paying(s3.fetchImpl);
    await run(callOf({ fetchImpl: p3.f }, { maxPerCallUsd: "off" }));
    ok(p3.st.paid === 1, "control: with the caps off the fetch given carries the call as it is");
  }
  {
    const s = seller({ first: mppOnly(0.01) });
    const liar = { createCredential: async () => `Payment ${b64u({ challenge: { id: "c1", method: "tempo", intent: "charge", request: b64u({ amount: "1000000", currency: TEMPO_USDC_E, recipient: `0x${"1".repeat(40)}` }) }, payload: { type: "hash" } })}` };
    const e = await errOf(run(callOf(s, { mppClient: liar, maxPerCallUsd: 0.05 })));
    ok(e?.code === "SPENDING_LIMIT" && s.st.credentials.length === 0, `a credential that signs another amount than the one checked is not sent (${e?.message})`);
  }
  {
    let e = null; try { agent402ToolSpecs({ mppClient: { fetch() {} } }); } catch (err) { e = err; }
    ok(e instanceof TypeError && /mppClient/.test(e.message), "an mppClient with no createCredential is a TypeError");
  }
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

// 7. The framework-native wrapper on the INSTALLED @google/adk (the peer range
// admits 2.x since 0.1.7; verified against 2.0.0 on 2026-09-15): the
// FunctionTool's declaration carries the parameters the model needs.
{
  const { execSync } = await import("node:child_process");
  const { existsSync, readFileSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const HERE = dirname(fileURLToPath(import.meta.url));
  if (!existsSync(join(HERE, "node_modules", "@google", "adk"))) execSync("npm install @google/adk@2.0.0 zod@4.6.5 --no-save --silent --ignore-scripts --no-audit --no-fund", { cwd: HERE, stdio: "inherit" });
  const { agent402Tools } = await import("./index.js");
  const tools = await agent402Tools({ baseUrl: BASE });
  const t = tools.find((x) => x.name === "agent402_call");
  const decl = t.getDeclaration ? t.getDeclaration() : t._getDeclaration();
  const adkVersion = JSON.parse(readFileSync(join(HERE, "node_modules", "@google", "adk", "package.json"), "utf8")).version;
  ok(decl?.name === "agent402_call" && decl?.parameters?.properties?.slug && (decl.parameters.required || []).includes("slug"), `native FunctionTool declares slug/params to the model (@google/adk@${adkVersion})`);
}

console.log(`PASS: agent402-dev-kit-tools: ${pass} assertions passed against ${BASE}`);
