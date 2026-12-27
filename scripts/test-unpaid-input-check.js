#!/usr/bin/env node
// An unpaid request with an input the handler can only refuse reads its 400
// before any 402, and nothing else changes (src/unpaid-input-check.js).
//
// Offline: the rules of the check on made-up tools.
// On a paid boot (port 0, stub facilitator, loopback-only fetch):
//   - EVERY priced route answers an empty request its 402 (the read agents and
//     directory validators make), and answers its own published example, sent
//     unpaid, the 402 too: the check refuses no documented call;
//   - bad input on several kinds of tool (a GET data tool, a POST page reader,
//     a pure-CPU tool, a binary route) is the 400 with the example and the
//     sentence that nothing was charged, and no payment challenge;
//   - a request that presents any payment, proof or key is left to its gate;
//   - a route priced from its body quotes what it quotes with the check off.
// On a free boot beside it (no name lookups, loopback-only fetch): every
// request the check refuses for a dropped field is one the handler refuses
// too, so the check is never stricter than the paid path.
//   node scripts/test-unpaid-input-check.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { bootServer, SEARCH_KEY_PLACEHOLDER } from "./lib/boot-server.js";
import { unpaidInputRefusal, unpaidInputCheck, isEmptyProbe, UNPAID_INPUT_HINT } from "../src/unpaid-input-check.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`NOT OK - ${m}`); } };
const bad = (m, statusCode = 400) => Object.assign(new Error(m), { statusCode });

// ---------------------------------------------------------------- the rules
{
  const req = (body, query = {}) => ({ method: "POST", path: "/api/zz", body, query, headers: {} });
  ok(isEmptyProbe(req(undefined)) && isEmptyProbe(req({})) && isEmptyProbe({ query: {}, body: null }), "no query and no body, or {}, is the empty read");
  ok(!isEmptyProbe(req({ a: 1 })) && !isEmptyProbe(req(undefined, { a: "1" })) && !isEmptyProbe(req(Buffer.from("x"))), "a body key, a query key or raw bytes is not");

  const plain = { slug: "zz", route: "POST /api/zz", discovery: { input: { url: "https://example.com/" }, inputSchema: { properties: { url: { type: "string" }, depth: { type: "number" } }, required: ["url"] } } };
  const r1 = unpaidInputRefusal(plain, req({ depth: 2 }));
  ok(r1?.status === 400 && /Missing required parameter: url/.test(r1.body.error) && r1.body.errorCode === "invalid_input" && r1.body.example?.url && r1.body.tool === "zz", "a required field absent beside declared fields only is the 400 with the example");
  ok(unpaidInputRefusal(plain, req({ depth: 2, website: "https://example.com/" })) === null, "a name the schema does not declare may be read in its place: left to the handler");
  ok(unpaidInputRefusal(plain, req({ link: "https://example.com/" })) === null, "an accepted alias fills the required field");
  ok(unpaidInputRefusal(plain, req({ params: { url: "https://example.com/" } })) === null && unpaidInputRefusal(plain, req({ params: { depth: 1 } }))?.status === 400, "an envelope is judged on the fields inside it");
  ok(unpaidInputRefusal(plain, req({ url: "https://example.com/" })) === null, "the example passes");

  const own = { ...plain, validateInput: (i) => { if (!(i.url ?? i.site)) throw bad("need url"); if (i.depth > 3) throw bad("depth too deep", 422); if (i.depth < 0) throw new Error("bug"); if (i.depth === 0) throw bad("pay", 402); } };
  ok(unpaidInputRefusal(own, req({ site: "x" })) === null, "a tool's own check decides: a value it reads under another name is served");
  ok(unpaidInputRefusal(own, req({ depth: 1 }))?.body.error === "need url", "its message is the answer");
  const r422 = unpaidInputRefusal(own, req({ url: "u", depth: 9 }));
  ok(r422?.status === 422 && r422.body.errorCode === "input_not_resolvable", "its 4xx status is kept, with that status's code");
  ok(unpaidInputRefusal(own, req({ url: "u", depth: -1 })) === null && unpaidInputRefusal(own, req({ url: "u", depth: 0 })) === null, "a throw that is not an input verdict (no status, a 402) is left to the handler");
  const pack = { ...plain, category: "skill-pack" };
  ok(unpaidInputRefusal(pack, req({ depth: 2 })) === null, "a skill pack is never refused for a missing argument");
  const many = { ...plain, slug: "extract" };
  ok(/reads one per call/.test(unpaidInputRefusal(many, req({ urls: ["https://a.example/", "https://b.example/"] }))?.body.error || ""), "a refused request shape is answered");

  const run = (r, o = {}) => { let nexted = false, sent = null; const res = { set() { return res; }, status(s) { sent = { status: s }; return res; }, json(b) { sent.body = b; return res; } };
    unpaidInputCheck({ defOf: () => plain, presentsPayment: () => false, ...o })(r, res, () => { nexted = true; }); return { nexted, sent }; };
  const refused = run(req({ depth: 1 }));
  ok(refused.sent?.status === 400 && refused.sent.body.charged === false && refused.sent.body.hint === UNPAID_INPUT_HINT, "the middleware answers with charged false and the nothing-was-charged sentence");
  ok(run(req({})).nexted && run(req(undefined)).nexted, "an empty request goes on to the 402");
  ok(run(req({ depth: 1 }), { presentsPayment: () => true }).nexted, "a request presenting a payment goes on to its gate");
  ok(run({ ...req({ depth: 1 }), __bodyUnread: true }).nexted && run(req([{ depth: 1 }])).nexted && run(req(Buffer.from("x"), { depth: "1" })).nexted, "an unread body, an array or raw bytes goes on");
  ok(run({ ...req({ depth: 1 }), method: "HEAD" }).nexted && run(req({ depth: 1 }), { enabled: () => false }).nexted && run(req({ depth: 1 }), { defOf: () => null }).nexted, "a HEAD, the switch off and a path that is no tool go on");
  let recorded = null; run(req({ depth: 1 }), { record: (...a) => { recorded = a; } });
  ok(recorded?.[1] === "zz" && recorded[2] === 400, "a refusal is recorded as a pre-payment refusal");
}

// ------------------------------------------------------------- booted servers
const QUIET = {
  CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "",
  MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", OPENROUTER_API_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
  REDIS_URL: "", STATE_DATABASE_URL: "", DATABASE_URL: "", ANALYTICS_DATABASE_URL: "", BROWSER_WORKER_URL: "",
  FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off",
  FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true", NODE_ENV: "test",
};
const LOOPBACK = ["--import", "./scripts/lib/loopback-only-preload.js"];
let paid = null, off = null, free = null, facilitator = null;
const send = async (base, how, { drop, headers = {} } = {}) => {
  const u = new URL(String(how.url).replace(/^https?:\/\/[^/]+/, base));
  const body = how.body && typeof how.body === "object" ? { ...how.body } : undefined;
  if (drop) { if (body && drop in body) delete body[drop]; else u.searchParams.delete(drop); }
  const res = await fetch(u, { method: how.method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(30_000) });
  const text = await res.text(); let json = null; try { json = JSON.parse(text); } catch { /* bytes */ }
  return { status: res.status, json, text: text.slice(0, 160), challenge: res.headers.get("payment-required") };
};
const each = async (list, n, fn) => { let i = 0; await Promise.all(Array.from({ length: n }, async () => { while (i < list.length) await fn(list[i++]); })); };
const amounts = (h) => { try { return JSON.parse(Buffer.from(h, "base64").toString("utf8")).accepts.map((a) => `${a.network}:${a.scheme}:${a.amount ?? a.maxAmountRequired}`).join(","); } catch { return null; } };

try {
  facilitator = createServer((req, res) => {
    req.resume(); req.on("end", () => {
      const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
      if (req.url === "/supported") return reply(200, { kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }], extensions: [], signers: {} });
      if (req.url === "/verify") return reply(200, { isValid: false, invalidReason: "this suite pays nothing" });
      if (req.url === "/rpc") return reply(200, { jsonrpc: "2.0", id: 1, result: "0x0" });
      return reply(404, {});
    });
  });
  await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
  const STUB = `http://127.0.0.1:${facilitator.address().port}`;
  const PAID = { ...QUIET, FREE_MODE: "", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base", FACILITATOR_URL: STUB, AGENT402_BASE_RPC: `${STUB}/rpc`, PAYMENT_SETTLE_FALLBACK: "", POW_SECRET: "test-unpaid-input-check" };
  // The free boot runs each handler to compare its refusal with the check's. A
  // server with no search key answers its search tools 503 before any handler
  // (src/tool-requirements.js), so this boot holds a placeholder key: the
  // handlers refuse the missing field themselves, and the preload refuses
  // every lookup, so nothing is sent with it.
  [paid, off, free] = await Promise.all([
    bootServer({ stores: "unpaid-input-paid", args: LOOPBACK, env: PAID }),
    bootServer({ stores: "unpaid-input-off", args: LOOPBACK, env: { ...PAID, UNPAID_INPUT_CHECK: "off" } }),
    bootServer({ stores: "unpaid-input-free", args: [...LOOPBACK, "--import", "./scripts/lib/dns-refuse-preload.js"], env: { ...QUIET, FREE_MODE: "true", WALLET_ADDRESS: "", BRAVE_API_KEY: SEARCH_KEY_PLACEHOLDER } }),
  ]);
  const P = paid.url;
  const post = (path, body, headers) => send(P, { method: "POST", url: `${P}${path}`, body }, { headers });
  const get = (path, headers) => send(P, { method: "GET", url: `${P}${path}` }, { headers });
  const refusedFree = (r) => r.status >= 400 && r.status < 500 && r.status !== 402 && r.json?.charged === false && r.json?.hint === UNPAID_INPUT_HINT && !r.challenge;

  // --- bad input on several kinds of tool
  const w = await get("/api/weather-current?lat=999&lon=abc");
  ok(refusedFree(w) && w.status === 400 && /lat/.test(w.json.error) && w.json.errorCode === "invalid_input" && w.json.example && w.json.howToCall?.url, `a GET data tool: lat=999&lon=abc is the free 400 naming the field, with the example (${w.status} ${w.text})`);
  const e1 = await post("/api/extract", { url: "not a url" });
  ok(refusedFree(e1) && e1.json.error === "Invalid URL" && e1.json.tool === "extract", `a POST page reader: a value that is no URL is the free 400 (${e1.status} ${e1.text})`);
  const s1 = await get("/api/screenshot?url=ftp://example.com/x");
  ok(refusedFree(s1) && /http\(s\)/.test(s1.json.error), `a binary route: a non-http URL is the free 400 (${s1.status} ${s1.text})`);
  const m1 = await get("/api/meta?url=example");
  ok(refusedFree(m1), `a GET page route: a bare word for a URL is the free 400 (${m1.status})`);
  const h1 = await post("/api/hash", { text: "a", algo: "md99" });
  ok(refusedFree(h1) && /sha256/.test(h1.json.error), `a pure-CPU tool: an unknown value for a listed option is the free 400 naming the allowed values (${h1.status} ${h1.text})`);
  const h2 = await post("/api/hash", { algo: "sha256" });
  ok(refusedFree(h2) && /text/.test(h2.json.error), `a missing required field is the free 400 (${h2.status} ${h2.text})`);
  const viaGet = await get("/api/extract?url=nope");
  ok(refusedFree(viaGet), `a GET of a POST tool with a bad query is refused the same way (${viaGet.status})`);

  // --- what still reads the 402
  for (const [label, r] of [
    ["POST with no body", await post("/api/extract")],
    ["POST {}", await post("/api/extract", {})],
    ["GET with no query", await get("/api/weather-current")],
    ["a valid call", await get("/api/weather-current?lat=48.85&lon=2.35")],
    ["a place name in place of coordinates", await get("/api/weather-current?place=Paris")],
    ["whois with the URL its handler reads for the domain", await post("/api/whois", { url: "https://example.com/x" })],
    ["whois with a host name under its accepted alias", await post("/api/whois", { hostname: "example.com" })],
  ]) ok(r.status === 402 && !!r.challenge, `${label} reads the 402 and its challenge (${r.status})`);

  // --- a request that presents a payment, a proof or a key is left to its gate
  for (const [label, headers] of [
    ["a credits key", { authorization: "Bearer a402_live_notakey" }],
    ["any Authorization", { authorization: "Bearer something-else" }],
    ["a payment header", { "payment-signature": Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { signature: "0x00", authorization: {} } })).toString("base64") }],
    ["a proof-of-work solution", { "x-pow-solution": "token:1" }],
  ]) {
    const r = await post("/api/hash", { algo: "md99", text: "a" }, headers);
    ok(r.json?.hint !== UNPAID_INPUT_HINT, `${label} with a bad input is answered by its own gate, not by this check (${r.status})`);
  }

  // --- every priced route: the empty read and the published example read the 402
  const endpoints = (await (await fetch(`${P}/api/pricing`)).json()).endpoints;
  ok(endpoints.length >= 400, `the booted catalog lists its routes (${endpoints.length})`);
  const emptyNot402 = [], exampleNot402 = [], noExample = [], dropped = [];
  const hows = new Map();
  await each(endpoints, 6, async (e) => {
    const probe = await send(P, { method: e.method, url: `${P}${e.path}` });
    if (probe.status !== 402) { emptyNot402.push(`${e.slug} ${probe.status}`); return; }
    const how = probe.json?.howToCall;
    if (!how?.url) { noExample.push(e.slug); return; }
    hows.set(e.slug, how);
    const ex = await send(P, how);
    if (ex.status !== 402) exampleNot402.push(`${e.slug} ${ex.status} ${ex.text}`);
    const keys = [...new Set([...Object.keys(how.body && typeof how.body === "object" ? how.body : {}), ...new URL(how.url).searchParams.keys()])];
    if (keys.length < 2) return; // dropping the only field leaves the empty read
    for (const k of keys) {
      const pre = await send(P, how, { drop: k });
      if (refusedFree(pre)) dropped.push({ slug: e.slug, how, key: k, error: pre.json.error });
    }
  });
  ok(emptyNot402.length === 0, `every route answers an empty request its 402 (${emptyNot402.length} did not${emptyNot402.length ? `: ${emptyNot402.slice(0, 8).join("; ")}` : ""})`);
  ok(exampleNot402.length === 0, `every route answers its published example, unpaid, the 402 (${exampleNot402.length} did not${exampleNot402.length ? `: ${exampleNot402.slice(0, 8).join("; ")}` : ""})`);
  ok(noExample.length === 0, `every 402 carries the example call (${noExample.length} did not: ${noExample.slice(0, 8).join(", ")})`);
  ok(dropped.length >= 100, `dropping a field of an example is refused before payment on many routes (${dropped.length} refusals)`);

  // --- never stricter than the handler: what the check refuses, the handler refuses
  // A route whose handler answers that it is not configured on this keyless,
  // offline boot before it reads its input cannot be compared here.
  const NOT_COMPARABLE = new Set(["v1-chat-metered", "v1-chat-metered-messages", "v1-chat-metered-responses", "v1-chat-metered-gemini", "v1-videos-clip", "pdf-extract-pages"]);
  const stricter = [];
  await each(dropped, 6, async (d) => {
    const r = await send(free.url, d.how, { drop: d.key });
    if (r.status >= 400 && r.status < 500) return;
    if (r.status === 503 && NOT_COMPARABLE.has(d.slug)) return;
    stricter.push(`${d.slug} without ${d.key}: check says "${d.error}", handler answers ${r.status} ${r.text}`);
  });
  ok(stricter.length === 0, `every refusal is one the handler makes too (${stricter.length} were not${stricter.length ? `:\n  ${stricter.slice(0, 12).join("\n  ")}` : ""})`);

  // --- a route priced from its body quotes the same with the check off
  const quoted = endpoints.filter((e) => e.quoted || e.fromInput || e.pricedByModel);
  ok(quoted.length > 0, `the catalog has routes priced from the request (${quoted.length})`);
  const moved = [];
  await each(quoted, 4, async (e) => {
    const how = hows.get(e.slug); if (!how) return;
    const [a, b] = await Promise.all([send(P, how), send(off.url, how)]);
    if (a.status !== b.status || !a.challenge || amounts(a.challenge) !== amounts(b.challenge)) moved.push(`${e.slug}: ${a.status} ${amounts(a.challenge)} vs ${b.status} ${amounts(b.challenge)}`);
  });
  ok(moved.length === 0, `each quotes its example at the same amounts with the check on and off (${moved.length} differ${moved.length ? `: ${moved.slice(0, 6).join("; ")}` : ""})`);
  const offBad = await send(off.url, { method: "POST", url: `${off.url}/api/extract`, body: { url: "not a url" } });
  ok(offBad.status === 402, `control: with UNPAID_INPUT_CHECK=off the same bad input reads the 402 (${offBad.status})`);
} catch (e) {
  failed++; console.error(`NOT OK - the suite threw: ${e?.stack || e}`);
} finally {
  await Promise.all([paid, off, free].map((s) => s?.stop().catch(() => {})));
  facilitator?.close();
}
console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
