#!/usr/bin/env node
// Every JavaScript framework adapter pays a wallet-only tool from a prepaid
// credits key (offline, loopback stub):
//   - the `creditsKey` option, and the AGENT402_CREDITS_KEY environment
//     variable when no option and no wallet option is passed;
//   - `creditsKey: null` reads neither, and a wallet option keeps the
//     variable unread;
//   - a malformed key is refused at construction and never printed;
//   - the key rides Authorization: Bearer on the paid request only, a refusal
//     by the credits gate names the balance and never the key;
//   - under a spending cap, a call priced over it is refused before the key
//     is sent;
//   - whitespace, quotes and a leading "Bearer " around a key are dropped; any
//     other malformed key is a TypeError;
//   - a low balance's next step is topping up, naming the balance page;
//   - a failed answer that states nothing was charged holds nothing against
//     the caps and reads paid: false; one that does not state it is held;
//   - with a credits key as the only payment, a default tool set leaves out
//     the tools a credits key does not pay for;
//   - a dead host is named, with that nothing was paid;
//   - the adapters built on agent402-client hand back the signed receipt
//     beside the answer with withReceipt.
// The action provider, the worker functions and the actions plugin run the
// shared checks below; the two Python adapters are covered by their test.py.
//   - any answer arrives whole: one with nulls, a list, a bare null, bytes,
//     text that is not JSON, one of several megabytes;
//   - a slow tool is asked for as a job, polled and paid once, and a job that
//     outlives the wait is collected by the next call, not bought again;
//   - the service address and the caps are read from the shared setting names,
//     the lower of two caps applies, and an option wins;
//   - creditsBalance() says whether the key works and what is left;
//   - a wrong key is not told to top up, and a tool a credits key does not pay
//     for says so in plain words.
//   node scripts/test-adapter-credits-key.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { readFileSync, existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, symlinkSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const KEY = `a402_${"k".repeat(40)}`;
const EMPTY = `a402_${"e".repeat(40)}`;
// The server's own low-balance answer, and three failures after the key was sent.
const LOW = `a402_${"l".repeat(40)}`;
const DOWN = `a402_${"d".repeat(40)}`;
const HEDGED = `a402_${"h".repeat(40)}`;
const SILENT = `a402_${"s".repeat(40)}`;
const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const accepts = [{ scheme: "exact", network: "eip155:8453", asset: USDC_BASE, amount: "2000", payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }];
const pricing = { endpoints: [
  { slug: "paid", path: "/api/paid", method: "POST", price: "$0.002", computePayable: false, name: "Paid", category: "test", description: "A wallet-only tool." },
  { slug: "render", path: "/api/render", method: "POST", price: "$0.002", computePayable: false, name: "Render", category: "browser", description: "A paid flagship." },
  { slug: "memory-read", path: "/api/memory-read", method: "POST", price: "$0.002", computePayable: false, identityBound: true, name: "Memory", category: "memory", description: "Bound to the paying wallet." },
] };
const spec = { paths: Object.fromEntries(["paid", "render", "memory-read"].map((s) => [`/api/${s}`, { post: { operationId: s, summary: s, requestBody: { content: { "application/json": { schema: { type: "object", properties: { q: { type: "string" } } } } } } } }])) };
const RECEIPT = "aGVhZA.cmVjb3Jk.c2ln"; // a stand-in: its checks are client/test.js's
const seen = [], signed = [];
const stub = createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  req.resume();
  const reply = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
  if (u.pathname === "/api/pricing") return reply(200, pricing);
  if (u.pathname === "/openapi.json") return reply(200, spec);
  if (u.pathname === "/api/memory-read") return reply(402, { x402Version: 2, error: "payment required", accepts });
  if (u.pathname !== "/api/paid") return reply(404, {});
  const auth = req.headers.authorization || null;
  seen.push(auth);
  if (req.headers["payment-signature"] || req.headers["x-payment"]) signed.push(u.pathname);
  if (auth === `Bearer ${KEY}`) return reply(200, { ok: true, paidBy: "credits" }, { "x-credits-balance": "4.998", "agent402-receipt": RECEIPT, "payment-response": Buffer.from(JSON.stringify({ success: true, transaction: "0xfeed" })).toString("base64") });
  if (auth === `Bearer ${EMPTY}`) return reply(402, { error: "insufficient credits", balanceUsd: 0, topup: "https://agent402.tools/credits" });
  if (auth === `Bearer ${LOW}`) return reply(402, { error: "Insufficient credits: this call costs $0.002 and the key holds $0.001. Nothing was charged for this call.", reason: "insufficient", charged: false, balanceUsd: 0.001, priceUsd: 0.002, topup: "https://agent402.tools/credits", balancePage: "https://agent402.tools/credits/account" });
  if (auth === `Bearer ${DOWN}`) return reply(503, { error: "Prepaid credits are unavailable right now; nothing was charged. Retry shortly." });
  if (auth === `Bearer ${HEDGED}`) return reply(503, { error: "The run failed. If it had settled it is refunded, otherwise nothing was charged." });
  if (auth === `Bearer ${SILENT}`) return reply(502, { error: "upstream failed" });
  const required = { x402Version: 2, error: "payment required", resource: { url: `http://${req.headers.host}/api/paid` }, accepts };
  return reply(402, required, { "payment-required": Buffer.from(JSON.stringify(required)).toString("base64") });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${stub.address().port}`;

const STANDALONE = ["ai-sdk", "google-adk", "langchain", "openai-agents"];
const CATALOG = {
  "anthropic-tools": null,
  "openai-tools": null,
  strands: ["@strands-agents/sdk", "export function tool(spec) { return { ...spec }; }"],
  llamaindex: ["llamaindex", "export function tool(fn, meta) { return { ...meta, call: fn }; }"],
};

const work = mkdtempSync(join(tmpdir(), "a402-adapter-credits-"));
const hadEnv = process.env.AGENT402_CREDITS_KEY;
delete process.env.AGENT402_CREDITS_KEY;
// The address is the environment's here, so the environment's key may go to it;
// an address only passed in code is its own case below.
const hadUrl = process.env.AGENT402_URL;
process.env.AGENT402_URL = BASE;
try {
  // name -> (options) => a function that calls the paid tool
  const callers = {};
  for (const a of STANDALONE) {
    const mod = await import(join(ROOT, "adapters", a, "index.js"));
    callers[a] = (opts) => {
      const call = mod.agent402ToolSpecs({ baseUrl: BASE, ...opts }).find((s) => s.name === "agent402_call");
      return (q = "x") => call.execute({ slug: "paid", params: { q } });
    };
  }
  for (const [a, frameworkStub] of Object.entries(CATALOG)) {
    // Run from a copy whose node_modules holds the client (and a stub of the
    // framework package), as scripts/test-adapter-catalog-tools.js does.
    const dir = join(work, a);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const f of ["index.js", "catalog-tools.js", "package.json"]) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
    symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"));
    for (const dep of ["zod", "@x402", "viem"]) if (existsSync(join(ROOT, "node_modules", dep))) symlinkSync(join(ROOT, "node_modules", dep), join(dir, "node_modules", dep));
    if (frameworkStub) {
      const [name, body] = frameworkStub;
      const p = join(dir, "node_modules", ...name.split("/"));
      mkdirSync(p, { recursive: true });
      writeFileSync(join(p, "package.json"), JSON.stringify({ name, version: "0.0.0-stub", type: "module", main: "index.js" }));
      writeFileSync(join(p, "index.js"), body);
    }
    const mod = await import(join(dir, "index.js"));
    callers[a] = (opts) => {
      const execute = mod.agent402Execute({ baseUrl: BASE, ...opts });
      return (q = "x") => execute("catalog_call", { slug: "paid", params: { q } });
    };
    // The default set, with a credits key as the only payment.
    const names = async (opts) => (await mod.agent402Tools({ baseUrl: BASE, ...opts })).tools.map((t) => t?.function?.name ?? t.name).slice(3).sort().join();
    const [byKey, byWallet, listed, free] = [await names({ creditsKey: KEY }), await names({ creditsKey: KEY, fetch: (u, i) => fetch(u, i), maxPerCallUsd: "off" }), await names({ creditsKey: KEY, slugs: ["memory-read"], freeOnly: false }), await names({})];
    ok(byKey === "render" && byWallet === "memory-read,render" && free === "memory-read,render", `${a}: with a credits key and no wallet the default set leaves out memory-read, which a credits key does not pay for (${byKey}; with a wallet too: ${byWallet}; with neither: ${free})`);
    // Named slugs: a way to pay keeps the paid ones, no way to pay keeps the
    // free ones, an explicit freeOnly wins, and a wallet-only tool named with
    // only a key is said.
    {
      const said = [], warn = console.warn; console.warn = (...x) => said.push(x.join(" "));
      const kit = async (opts) => { said.length = 0; const k = await mod.agent402Tools({ baseUrl: BASE, slugs: ["render", "memory-read"], ...opts }); return { names: k.tools.map((t) => t?.function?.name ?? t.name).sort().join(), dropped: k.dropped.map((d) => d.slug).sort().join(), said: said.join(" | ") }; };
      try {
        const key = await kit({ creditsKey: KEY });
        ok(key.names === "render" && key.dropped === "memory-read" && /"memory-read" takes a wallet payment, not a credits key/.test(key.said), `${a}: named slugs with a credits key keep the paid tool; the one a key does not pay for is left out and named (${key.said.slice(0, 160)})`);
        process.env.AGENT402_CREDITS_KEY = KEY;
        try { ok((await kit({})).names === "render", `${a}: the same with the key in AGENT402_CREDITS_KEY`); } finally { delete process.env.AGENT402_CREDITS_KEY; }
        const wallet = await kit({ fetch: (u, i) => fetch(u, i), maxPerCallUsd: "off" });
        ok(wallet.names === "memory-read,render" && !wallet.said, `${a}: named slugs with a wallet keep every one`);
        const none = await kit({});
        ok(none.names === "" && none.dropped === "memory-read,render" && /no way to pay is set/.test(none.said), `${a}: with no way to pay the paid ones are left out and named`);
        const only = await kit({ creditsKey: KEY, freeOnly: true });
        ok(only.names === "" && !only.dropped && !only.said, `${a}: freeOnly: true wins over a key`);
        const all = await kit({ creditsKey: KEY, freeOnly: false });
        ok(all.names === "memory-read,render" && /"memory-read" takes a wallet payment/.test(all.said) && !/"render"/.test(all.said), `${a}: freeOnly: false keeps every named slug and warns about the one a key does not pay for`);
        said.length = 0;
        const whole = (await mod.agent402Tools({ baseUrl: BASE, creditsKey: KEY, fullCatalog: true })).tools.map((t) => t?.function?.name ?? t.name);
        ok(!whole.includes("render"), `${a}: fullCatalog with a key keeps free tools only`);
      } finally { console.warn = warn; }
    }
  }
  // The three packages shaped as their framework's own actions or functions.
  const shaped = {};
  for (const a of ["agentkit", "virtuals-game", "eliza"]) {
    const dir = join(work, a);
    mkdirSync(join(dir, "node_modules"), { recursive: true });
    for (const f of ["index.js", "package.json"]) cpSync(join(ROOT, "adapters", a, f), join(dir, f));
    symlinkSync(join(ROOT, "client"), join(dir, "node_modules", "agent402-client"));
    for (const dep of ["zod", "@x402", "viem"]) if (existsSync(join(ROOT, "node_modules", dep))) symlinkSync(join(ROOT, "node_modules", dep), join(dir, "node_modules", dep));
    shaped[a] = await import(join(dir, "index.js"));
  }

  const errOf = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  // (errOf(build(opts)) calls the paid tool once with the default input.)
  const textOf = (e) => `${e?.message || ""} ${e?.cause?.message || ""}`;
  for (const [a, build] of Object.entries(callers)) {
    // The option.
    seen.length = 0;
    const paid = await build({ creditsKey: KEY })();
    ok(paid?.ok === true && paid.paidBy === "credits" && seen.at(-1) === `Bearer ${KEY}`, `${a}: creditsKey pays a wallet-only tool with Authorization: Bearer <key>`);
    ok(seen.slice(0, -1).every((h) => h === null), `${a}: any earlier read of the price carries no key`);

    // The environment variable, only with no option and no wallet option.
    process.env.AGENT402_CREDITS_KEY = KEY;
    try {
      seen.length = 0;
      const fromEnv = await build({})();
      ok(fromEnv?.paidBy === "credits" && seen.at(-1) === `Bearer ${KEY}`, `${a}: AGENT402_CREDITS_KEY pays when no option is passed`);
      seen.length = 0;
      const off = await errOf(build({ creditsKey: null }));
      ok(off && /creditsKey/.test(textOf(off)) && !seen.includes(`Bearer ${KEY}`), `${a}: creditsKey: null leaves the variable unread, and the refusal names creditsKey (${off?.message?.slice(0, 120)})`);
      seen.length = 0;
      await errOf(build({ fetch: (url, init) => fetch(url, init), maxPerCallUsd: "off" }));
      ok(!seen.includes(`Bearer ${KEY}`), `${a}: with a wallet option passed the variable is not read`);
    } finally { delete process.env.AGENT402_CREDITS_KEY; }

    // No way to pay: nothing is sent with a key, and the message says how.
    seen.length = 0;
    const none = await errOf(build({}));
    ok(none && /creditsKey/.test(textOf(none)) && seen.every((h) => h === null), `${a}: with no key and no wallet the refusal names creditsKey`);

    // A malformed key is refused at construction, and never printed.
    const bad = await errOf(async () => build({ creditsKey: "a402_short-SECRETVALUE" })());
    ok(bad instanceof TypeError && /creditsKey/.test(bad.message) && !/SECRETVALUE/.test(bad.message), `${a}: a malformed creditsKey is refused without printing it (${bad?.message})`);
    process.env.AGENT402_CREDITS_KEY = "not-a-key-SECRETVALUE";
    try {
      const badEnv = await errOf(async () => build({})());
      ok(badEnv instanceof TypeError && /AGENT402_CREDITS_KEY/.test(badEnv.message) && !/SECRETVALUE/.test(badEnv.message), `${a}: a malformed AGENT402_CREDITS_KEY is refused by name, without printing it`);
    } finally { delete process.env.AGENT402_CREDITS_KEY; }

    // The credits gate's own refusal: balance named, key not.
    const empty = await errOf(build({ creditsKey: EMPTY }));
    ok(empty && /credits/.test(textOf(empty)) && /insufficient credits/.test(textOf(empty)) && !textOf(empty).includes(EMPTY), `${a}: a 402 from the credits gate is the tool's error, with the server's reason and no key (${empty?.message?.slice(0, 160)})`);

    // Under a cap below the price the key is never sent.
    seen.length = 0;
    const capped = await errOf(build({ creditsKey: KEY, maxPerCallUsd: 0.001 }));
    ok(capped && (capped.code === "SPENDING_LIMIT" || capped.name === "SpendingLimitError") && !seen.includes(`Bearer ${KEY}`), `${a}: a call priced over maxPerCallUsd is refused before the key is sent (${capped?.message?.slice(0, 120)})`);
    seen.length = 0;
    const within = await build({ creditsKey: KEY, maxPerCallUsd: 0.01, dailyLimitUsd: 0.003 });
    // A second input: the client answers a repeated one from its own cache.
    const first = await within("one");
    const second = await errOf(() => within("two"));
    ok(first?.paidBy === "credits" && second && (second.code === "SPENDING_LIMIT" || second.name === "SpendingLimitError") && seen.filter((h) => h === `Bearer ${KEY}`).length === 1, `${a}: credits calls count toward dailyLimitUsd (the second $0.002 call is refused under a $0.003 day)`);
  }

  // The same rules for every adapter that throws its errors.
  const { z: zod } = await import("zod");
  callers.agentkit = (opts, provider) => {
    const built = shaped.agentkit.agent402Actions({ baseUrl: BASE, zod, ...opts });
    return async (q = "x") => JSON.parse(await (await built).find((x) => x.name === "agent402_call").invoke(provider, { slug: "paid", params: { q } }));
  };
  const { toolErrorResult } = await import(join(ROOT, "client", "index.js"));
  const dead = await (async () => { const s = createServer(() => {}); await new Promise((r) => s.listen(0, "127.0.0.1", r)); const { port } = s.address(); await new Promise((r) => s.close(r)); return `127.0.0.1:${port}`; })();
  for (const [a, build] of Object.entries(callers)) {
    seen.length = 0;
    const trimmed = await build({ creditsKey: `  ${KEY}\n` })();
    ok(trimmed?.paidBy === "credits" && seen.at(-1) === `Bearer ${KEY}`, `${a}: whitespace around the key is trimmed`);
    for (const [label, value] of [["quotes", `"${KEY}"`], ["a leading Bearer", `Bearer ${KEY}`], ["both, as pasted", ` \'bearer ${KEY}\'\n`]]) {
      seen.length = 0;
      const r = await build({ creditsKey: value })();
      ok(r?.paidBy === "credits" && seen.at(-1) === `Bearer ${KEY}`, `${a}: ${label} around a pasted key ${label.startsWith("a ") ? "is" : "are"} dropped`);
    }
    for (const [label, value] of [["a space inside", `${KEY.slice(0, 20)} ${KEY.slice(20)}`]]) {
      const e = await errOf(async () => build({ creditsKey: value })());
      ok(e instanceof TypeError && /creditsKey is not a prepaid credits key/.test(e.message) && !e.message.includes("kkkk"), `${a}: ${label} is refused with the clear TypeError, the key unprinted (${e?.message})`);
    }
    process.env.AGENT402_CREDITS_KEY = `${KEY}\n`;
    try { ok((await build({})())?.paidBy === "credits", `${a}: AGENT402_CREDITS_KEY is read and trimmed the same way`); } finally { delete process.env.AGENT402_CREDITS_KEY; }

    const none = await errOf(build({}));
    ok(none?.code === "PAYMENT_SETUP_REQUIRED" && !/wallet-only/.test(none.message) && none.message.indexOf("creditsKey") > 0 && none.message.indexOf("creditsKey") < none.message.indexOf("x402Client"), `${a}: PAYMENT_SETUP_REQUIRED names the credits key first, a wallet second (${none?.message?.slice(0, 100)})`);

    const low = await errOf(build({ creditsKey: LOW }));
    const told = toolErrorResult(low).error;
    ok(low?.code === "PAYMENT_REFUSED" && low.paid === false && /add credits at \S+\/credits\/account/.test(told.nextStep) && /top(ped)? up/.test(told.nextStep) && !/wallet/.test(told.nextStep), `${a}: a low balance's nextStep is to top up, with the balance page (${told.nextStep})`);

    for (const [label, key, held] of [["a 503 that says nothing was charged", DOWN, false], ["control: a 503 whose sentence is conditional", HEDGED, true], ["control: a 502 that does not say", SILENT, true]]) {
      const call = build({ creditsKey: key, maxPerCallUsd: 1, dailyLimitUsd: 0.003 });
      const one = await errOf(() => call("one"));
      const two = await errOf(() => call("two"));
      ok(one?.code === "SERVER_ERROR" && (held ? one.paid === "unknown" && two?.code === "SPENDING_LIMIT" : one.paid === false && !/unknown/.test(one.message) && two?.code === "SERVER_ERROR"),
        `${a}: ${label} ${held ? "is held against the caps, paid unknown" : "holds nothing and reads paid: false"} (${one?.paid}; the next call: ${two?.code})`);
    }
    const over = await errOf(build({ creditsKey: KEY, maxPerCallUsd: 0.001 }));
    ok(over?.code === "SPENDING_LIMIT" && over.paid === false, `${a}: a SPENDING_LIMIT refusal carries paid: false (${over?.paid})`);

    const gone = await errOf(build({ baseUrl: `http://${dead}`, creditsKey: KEY }));
    ok(gone?.code === "NETWORK_ERROR" && gone.message.includes(dead) && /nothing was paid/i.test(gone.message) && gone.paid === false, `${a}: a dead host is named, with that nothing was paid (${gone?.message})`);
  }
  for (const a of STANDALONE) {
    const mod = await import(join(ROOT, "adapters", a, "index.js"));
    const call = (opts = {}) => mod.agent402ToolSpecs({ baseUrl: BASE, ...opts }).find((s) => s.name === "agent402_call");
    const e = await errOf(() => call().execute({ slug: 5 }));
    ok(e instanceof TypeError && !(e instanceof mod.Agent402Error) && /string/.test(e.message), `${a}: a slug that is not a string is a TypeError (${e?.message})`);
    const bound = await errOf(() => call().execute({ slug: "memory-read", params: {} }));
    ok(bound?.code === "PAYMENT_SETUP_REQUIRED" && !/creditsKey/.test(bound.message) && /x402Client/.test(bound.message), `${a}: a tool a credits key does not pay for is not said to take one`);
    // A connection lost once the key was sent: never said to be unpaid.
    let n = 0;
    const lost = await errOf(() => call({ creditsKey: KEY, maxPerCallUsd: "off", fetchImpl: (u, i) => { if (i?.headers?.Authorization) { n++; throw new TypeError("fetch failed"); } return fetch(u, i); } }).execute({ slug: "paid", params: {} }));
    ok(n === 1 && lost?.code === "NETWORK_ERROR" && lost.paid === "unknown" && !/nothing was paid/i.test(lost.message) && lost.message.includes(new URL(BASE).host), `${a}: control: a connection lost after the key was sent names the host and reads paid: unknown (${lost?.message})`);
  }

  // Answers of every kind, slow tools, settings, the balance and refusals.
  {
    const answers = {
      nulls: { a: null, list: [null, { b: null }], c: "x" },
      list: [{ type: "text", n: 1 }, { type: null }],
      none: null,
      big: { rows: Array.from({ length: 40000 }, (_, i) => ({ i, text: "row of a large answer, long enough to add up", none: null })) },
    };
    const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255]);
    const slugs = [...Object.keys(answers), "png", "csv", "slow", "wrong", "walletonly", "moved"];
    const got = { paid: 0, polls: 0, slowPolls: 1, auth: 0, moved: 0 };
    const strayed = []; // what reaches the other host a redirect names
    const otherHost = createServer((req, res) => { req.resume(); strayed.push(req.headers.authorization || null); res.writeHead(200, { "content-type": "application/json" }); res.end('{"c":"stray"}'); });
    await new Promise((r) => otherHost.listen(0, "127.0.0.1", r));
    // Packages that warn through the one shared agent402-client warn once between them.
    const CLIENT_BASED = new Set([...Object.keys(CATALOG), "agentkit", "virtuals-game"]);
    let warnedBefore = false;
    const service = createServer((req, res) => {
      const u = new URL(req.url, "http://x"), slug = u.pathname.replace("/api/", ""), auth = req.headers.authorization;
      req.resume();
      const reply = (status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
      if (auth) got.auth++;
      if (auth && slug === "moved") { got.moved++; return reply(307, {}, { location: `http://127.0.0.1:${otherHost.address().port}/api/moved` }); }
      if (u.pathname === "/api/pricing") return reply(200, { endpoints: slugs.map((s) => ({ slug: s, path: `/api/${s}`, method: "POST", price: "$0.002", computePayable: false, name: s, category: "test", description: "A tool.", ...(s === "slow" ? { async: { recommended: true, expectedSeconds: 40, maxSeconds: 240, prefer: "respond-async", statusUrl: "/api/jobs/{id}" } } : {}) })) });
      if (u.pathname === "/openapi.json") return reply(200, { paths: Object.fromEntries(slugs.map((s) => [`/api/${s}`, { post: { operationId: s, summary: s } }])) });
      if (u.pathname === "/api/credits/balance") return auth === `Bearer ${KEY}` ? reply(200, { balanceUsd: 4.5, status: "active" }) : reply(401, { error: "unknown credits key", reason: "unknown" });
      if (slug.startsWith("jobs/")) return ++got.polls % (got.slowPolls + 1) ? reply(200, { status: "working", state: "running", pollIntervalSeconds: 1 }, { "retry-after": "1" }) : reply(200, { status: "completed", state: "succeeded", result: { httpStatus: 200, body: { slow: "done", next: null } } });
      if (!auth) return reply(402, { x402Version: 2, error: "payment required", accepts });
      if (slug === "wrong") return reply(402, { error: "Unknown credits key. Nothing was charged for this call.", reason: "unknown", charged: false });
      if (slug === "walletonly") return reply(402, { error: "This tool buys from an outside seller, so prepaid credits do not pay for it. Nothing was charged to the credits key.", reason: "third-party-purchase", charged: false });
      if (slug === "slow" && req.headers.prefer !== "respond-async") return reply(400, { error: "respond_async_required" });
      got.paid++;
      if (slug === "slow") return reply(202, { jobId: "j", status: "working", statusUrl: "/api/jobs/j", pollIntervalSeconds: 1 }, { location: "/api/jobs/j", "retry-after": "1" });
      if (slug === "png") { res.writeHead(200, { "content-type": "image/png" }); return res.end(PNG); }
      if (slug === "csv") { res.writeHead(200, { "content-type": "text/csv" }); return res.end("a,b\n1,2\n"); }
      return reply(200, answers[slug]);
    });
    await new Promise((r) => service.listen(0, "127.0.0.1", r));
    const AT = `http://127.0.0.1:${service.address().port}`;
    // name -> (options) => (slug, params) => the tool's answer
    const runners = {};
    for (const a of STANDALONE) {
      const mod = await import(join(ROOT, "adapters", a, "index.js"));
      runners[a] = (opts) => { const t = mod.agent402ToolSpecs(opts).find((s) => s.name === "agent402_call"); return (slug, params = {}) => t.execute({ slug, params }); };
      runners[a].mod = mod;
    }
    for (const a of Object.keys(CATALOG)) {
      const mod = await import(join(work, a, "index.js"));
      runners[a] = (opts) => { const x = mod.agent402Execute(opts); return (slug, params = {}) => x("catalog_call", { slug, params }); };
      runners[a].mod = mod;
    }
    runners.agentkit = (opts) => { const built = shaped.agentkit.agent402Actions({ zod, ...opts }); return async (slug, params = {}) => JSON.parse(await (await built).find((x) => x.name === "agent402_call").invoke(undefined, { slug, params })); };
    runners.agentkit.mod = shaped.agentkit;
    runners["virtuals-game"] = (opts) => {
      const w = shaped["virtuals-game"].agent402FunctionSpecs({ slugs: [], ...opts });
      return async (slug, params = {}) => { const r = await (await w).specs.find((s) => s.name === "agent402_call").executable({ slug, params }); if (r.status !== "done") throw Object.assign(new Error(r.feedback), { feedback: true }); return JSON.parse(r.feedback); };
    };
    runners["virtuals-game"].mod = shaped["virtuals-game"];
    const settingOf = { baseUrl: "AGENT402_URL", creditsKey: "AGENT402_CREDITS_KEY", maxPerCallUsd: "AGENT402_MAX_PER_CALL_USD" };
    runners.eliza = (opts) => {
      const runtime = { getSetting: (k) => { const o = Object.entries(settingOf).find(([, n]) => n === k)?.[0]; return (o && opts[o]) ?? process.env[k]; } };
      return async (slug, params = {}) => { const r = await shaped.eliza.callAction.handler(runtime, { content: { text: "" } }, null, { parameters: { slug, params } }); if (!r.success) throw Object.assign(new Error(r.text), { feedback: true }); return r.data.result; };
    };
    runners.eliza.mod = shaped.eliza;
    try {
      for (const [a, build] of Object.entries(runners)) {
        const call = build({ baseUrl: AT, creditsKey: KEY });
        const wrong = [];
        for (const [slug, want] of Object.entries(answers)) { try { const r = await call(slug); if (JSON.stringify(r) !== JSON.stringify(a === "eliza" && want === null ? { result: null } : want)) /* its data is always an object */ wrong.push(`${slug}: ${JSON.stringify(r)?.slice(0, 80)}`); } catch (e) { wrong.push(`${slug}: ${e.message.slice(0, 160)}`); } }
        ok(wrong.length === 0, `${a}: an answer with nulls, a list, a bare null and one of ${(JSON.stringify(answers.big).length / 1e6).toFixed(1)} MB each arrive as sent (${wrong.join("; ") || "all"})`);
        const png = JSON.parse(JSON.stringify(await call("png")));
        ok(png.contentType === "image/png" && png.encoding === "base64" && Buffer.from(png.data, "base64").equals(PNG) && png.size === PNG.length, `${a}: an image arrives as its type, its bytes in base64 and its size`);
        const csv = JSON.parse(JSON.stringify(await call("csv")));
        ok(csv.contentType === "text/csv" && csv.text === "a,b\n1,2\n", `${a}: text that is not JSON arrives whole (${JSON.stringify(csv).slice(0, 90)})`);

        got.paid = 0; got.polls = 0; got.slowPolls = 1;
        const slow = await call("slow", { q: "one" }).catch((e) => e);
        ok(slow?.slow === "done" && got.paid === 1 && got.polls === 2, `${a}: a slow tool is asked for as a job, polled, answered and paid once (${JSON.stringify(slow?.message ?? slow)}, paid ${got.paid}, polls ${got.polls})`);

        const bad = await errOf(() => call("wrong"));
        ok(bad && /key/i.test(bad.message) && !/top(ped)? up|add credits|too low/i.test(`${bad.message} ${bad.feedback ? "" : JSON.stringify(toolErrorResult(bad))}`), `${a}: a key the service does not know is said so, with no advice to top up (${bad?.message?.slice(0, 220)})`);
        const only = await errOf(() => call("walletonly"));
        ok(only && /wallet/i.test(only.message) && !/top(ped)? up|third-party-purchase\b.*third-party-purchase/i.test(only.message), `${a}: a tool a credits key does not pay for says a wallet pays for it (${only?.message?.slice(0, 260)})`);

        const names = { AGENT402_URL: AT, AGENT402_CREDITS_KEY: `"${KEY}"` };
        const withEnv = async (extra, fn) => { const all = { ...names, ...extra }; const had = Object.fromEntries(Object.keys(all).map((k) => [k, process.env[k]])); Object.assign(process.env, all); try { return await fn(); } finally { for (const [k, v] of Object.entries(had)) if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
        ok((await withEnv({}, () => build({})("nulls")).catch((e) => e))?.c === "x", `${a}: AGENT402_URL and a quoted AGENT402_CREDITS_KEY are all a caller has to set`);
        for (const name of ["AGENT402_BASE_URL", "AGENT402_UPSTREAM"]) ok((await withEnv({ AGENT402_URL: "", [name]: AT }, () => build({})("nulls")).catch((e) => e))?.c === "x", `${a}: ${name} alone is the address too, never the live service`);
        ok((await withEnv({ AGENT402_BASE_URL: "http://127.0.0.1:1", AGENT402_UPSTREAM: "http://127.0.0.1:1" }, () => build({})("nulls")).catch((e) => e))?.c === "x", `${a}: AGENT402_URL is read before its other names`);
        const before = got.paid;
        const capped = await withEnv({ AGENT402_MAX_PER_CALL: "0.001", AGENT402_MAX_PER_CALL_USD: "3" }, () => errOf(() => build({})("nulls")));
        const daily = await withEnv({ AGENT402_MAX_USD_PER_DAY: "0.001", AGENT402_DAILY_LIMIT_USD: "3" }, () => errOf(() => build({})("nulls")));
        ok(capped && daily && got.paid === before, `${a}: a cap set under two names is the lower one, for a call and for a day, and refuses before paying (${capped?.message?.slice(0, 90)} | ${daily?.message?.slice(0, 90)})`);
        if (a !== "eliza") ok((await withEnv({ AGENT402_MAX_PER_CALL: "0.001" }, () => build({ maxPerCallUsd: 1 })("nulls")))?.c === "x", `${a}: an option wins over the setting`);

        const left = await build.mod.creditsBalance({ baseUrl: AT, creditsKey: `Bearer ${KEY}` });
        const unknown = await build.mod.creditsBalance({ baseUrl: AT, creditsKey: EMPTY });
        ok(left.valid === true && left.balanceUsd === 4.5 && unknown.valid === false && unknown.reason === "unknown" && got.paid === before + (a === "eliza" ? 0 : 1), `${a}: creditsBalance() says a key works and what is left, or that it is unknown (${left.message} | ${unknown.message})`);

        // An address passed in code: the environment's key stays here, and a warning says what to pass.
        {
          const said = [], warn = console.warn; console.warn = (...x) => said.push(x.join(" "));
          try {
            const paidBefore = got.paid; got.auth = 0;
            const held = await withEnv({ AGENT402_URL: "" }, () => errOf(() => build({ baseUrl: AT })("nulls")));
            const heldElsewhere = await withEnv({ AGENT402_URL: "http://127.0.0.1:1" }, () => errOf(() => build({ baseUrl: AT })("nulls")));
            ok(held && heldElsewhere && got.auth === 0 && got.paid === paidBefore, `${a}: AGENT402_CREDITS_KEY is never sent to an address passed in code (${got.auth} sends)`);
            ok(a === "eliza" ? said.some((m) => /AGENT402_CREDITS_KEY from the environment is not used/.test(m) && /set AGENT402_URL/.test(m)) : warnedBefore || said.some((m) => m.includes(`AGENT402_CREDITS_KEY is not sent to ${AT}`) && /pass \{ creditsKey \}/.test(m)), `${a}: a warning says to pass the key or set the address (${said[0] ?? "said once already, by the shared client"})`);
            ok(!said.some((m) => m.includes(KEY)), `${a}: the warning never prints the key`);
            if (CLIENT_BASED.has(a)) warnedBefore = true;
            ok((await withEnv({ AGENT402_URL: "" }, () => build({ baseUrl: AT, creditsKey: KEY })("nulls")))?.c === "x", `${a}: a key passed beside the address pays there`);
            ok((await withEnv({}, () => build({ baseUrl: `${AT}/` })("nulls")))?.c === "x", `${a}: an address passed in code that the environment names too takes the key`);
            const bal = await withEnv({ AGENT402_URL: "" }, () => build.mod.creditsBalance({ baseUrl: AT }));
            ok(bal.valid === false && bal.reason === "not-set" && /passed in code/.test(bal.message), `${a}: creditsBalance() holds it back too, and says why (${bal.message})`);
            const hops = strayed.length;
            const moved = await errOf(() => build({ baseUrl: AT, creditsKey: KEY })("moved"));
            ok(moved && got.moved > 0 && strayed.length === hops, `${a}: a call answered with a redirect to another host takes the key no further (${moved?.message?.slice(0, 120)})`);
          } finally { console.warn = warn; }
        }
      }
      // A job that outlives the wait: named with its link, then collected by
      // the same call made again, with no second purchase.
      for (const a of STANDALONE) {
        got.paid = 0; got.polls = 0; got.slowPolls = 2;
        const call = runners[a]({ baseUrl: AT, creditsKey: KEY, asyncTimeoutMs: 1500 });
        const late = await errOf(() => call("slow", { q: "late" }));
        let again = null;
        for (let i = 0; i < 4 && !again?.slow; i++) again = await call("slow", { q: "late" }).catch(() => null);
        ok(late?.name === "AsyncJobPendingError" && late.jobUrl === `${AT}/api/jobs/j` && again?.slow === "done" && got.paid === 1, `${a}: a job past asyncTimeoutMs throws AsyncJobPendingError with its link, and the same call again collects it without paying twice (${late?.name}, paid ${got.paid})`);
      }
    } finally { service.closeAllConnections?.(); service.close(); otherHost.closeAllConnections?.(); otherHost.close(); }
  }

  // The action provider: a wallet provider that can sign wins over the
  // variable; one that cannot, or none, pays from it; null reads neither.
  {
    const signer = { address: "0x0000000000000000000000000000000000000001", signTypedData: async () => { throw new Error("signer used"); } };
    process.env.AGENT402_CREDITS_KEY = KEY;
    try {
      seen.length = 0;
      const e = await errOf(callers.agentkit({}, { toSigner: async () => signer }));
      ok(e && !seen.includes(`Bearer ${KEY}`), `agentkit: with a wallet that signs, AGENT402_CREDITS_KEY is not read (${e?.message?.slice(0, 80)})`);
      ok((await callers.agentkit({}, { getAddress: () => "x" })())?.paidBy === "credits", "agentkit: with a wallet provider that signs nothing here, the variable pays");
      ok((await callers.agentkit({ creditsKey: KEY }, { toSigner: async () => signer })())?.paidBy === "credits", "agentkit: a creditsKey passed as the option pays");
      seen.length = 0;
      const off = await errOf(callers.agentkit({ creditsKey: null }));
      ok(off?.code === "PAYMENT_SETUP_REQUIRED" && !seen.includes(`Bearer ${KEY}`), "agentkit: creditsKey: null leaves the variable unread");
    } finally { delete process.env.AGENT402_CREDITS_KEY; }
  }
  // The worker functions answer in words and never throw.
  {
    const worker = async (opts) => { const w = await shaped["virtuals-game"].agent402FunctionSpecs({ baseUrl: BASE, ...opts }); return { ...w, call: (q = "x") => w.specs.find((s) => s.name === "agent402_call").executable({ slug: "paid", params: { q } }) }; };
    ok((await (await worker({ creditsKey: ` ${KEY}\n`, slugs: [] })).call()).status === "done", "virtuals-game: whitespace around the key is trimmed");
    {
      const said = [], warn = console.warn; console.warn = (...x) => said.push(x.join(" "));
      try { const w = await worker({ creditsKey: KEY, slugs: ["render", "memory-read"] }); ok(w.slugs.join() === "render,memory-read" && said.length === 1 && /"memory-read" takes a wallet payment/.test(said[0]), `virtuals-game: a named wallet-only tool is said when a key is the only payment (${said[0]?.slice(0, 120)})`); } finally { console.warn = warn; }
    }
    const bad = await errOf(() => worker({ creditsKey: `Bearer ${KEY.slice(0, 20)} ${KEY.slice(20)}` }));
    ok(bad instanceof TypeError && /creditsKey is not a prepaid credits key/.test(bad.message) && !bad.message.includes("kkkk"), `virtuals-game: a malformed key is the clear TypeError (${bad?.message})`);
    process.env.AGENT402_CREDITS_KEY = KEY;
    try {
      const w = await worker({});
      ok((await w.call()).status === "done" && w.slugs.includes("render") && !w.slugs.includes("memory-read") && w.skipped.includes("memory-read"), `virtuals-game: AGENT402_CREDITS_KEY pays when no wallet option is passed, and the default functions leave out memory-read (${w.slugs.join()})`);
      seen.length = 0;
      await (await worker({ payFetch: (u, i) => fetch(u, i), maxPerCallUsd: "off", slugs: [] })).call();
      ok(!seen.includes(`Bearer ${KEY}`), "virtuals-game: with a wallet option passed the variable is not read");
    } finally { delete process.env.AGENT402_CREDITS_KEY; }
    const none = (await (await worker({ slugs: [] })).call()).feedback;
    ok(!/wallet-only/.test(none) && none.indexOf("creditsKey") > 0 && none.indexOf("creditsKey") < none.indexOf("walletKey"), `virtuals-game: no way to pay names the credits key first (${none})`);
    const low = (await (await worker({ creditsKey: LOW, slugs: [] })).call()).feedback;
    ok(/add credits at \S+\/credits\/account/.test(low), `virtuals-game: a low balance says to top up (${low})`);
  }
  // The actions plugin reads its settings from the runtime.
  {
    const call = async (settings) => shaped.eliza.callAction.handler({ getSetting: (k) => ({ AGENT402_BASE_URL: BASE, ...settings })[k] }, { content: { text: "" } }, null, { parameters: { slug: "paid", params: { q: "x" } } });
    ok((await call({ AGENT402_CREDITS_KEY: ` "Bearer ${KEY}"\n` }))?.success === true, "eliza: whitespace, quotes and Bearer around the key are dropped");
    const bad = await call({ AGENT402_CREDITS_KEY: `"${KEY.slice(0, 20)}"` });
    ok(bad?.success === false && /AGENT402_CREDITS_KEY is not a prepaid credits key/.test(bad.text) && !bad.text.includes("kkkk"), `eliza: a malformed key is refused by the setting's name (${bad?.text})`);
    const none = await call({});
    ok(none?.data?.errorCode === "payment_required" && none.text.indexOf("AGENT402_CREDITS_KEY") > 0 && none.text.indexOf("AGENT402_CREDITS_KEY") < none.text.indexOf("AGENT402_WALLET_KEY"), `eliza: no way to pay names the credits key first (${none?.text?.slice(-120)})`);
    // The process's own wallet key is not signed with at an address only the character names.
    {
      const pk = `0x${"ab".repeat(32)}`, said = [], warn = console.warn; console.warn = (m) => said.push(String(m));
      process.env.AGENT402_WALLET_KEY = pk; process.env.AGENT402_URL = "http://127.0.0.1:1";
      try {
        const signedBefore = signed.length;
        const held = await call({ AGENT402_WALLET_KEY: pk });
        ok(held?.data?.errorCode === "payment_required" && signed.length === signedBefore && said.some((m) => /AGENT402_WALLET_KEY from the environment is not used/.test(m)) && !said.some((m) => m.includes(pk)), `eliza: the environment's wallet key signs nothing for an address in the character's settings (${held?.data?.errorCode})`);
        await call({ AGENT402_WALLET_KEY: `0x${"cd".repeat(32)}` });
        ok(signed.length === signedBefore + 1, "eliza: control: the character's own wallet key signs there");
      } finally { console.warn = warn; delete process.env.AGENT402_WALLET_KEY; process.env.AGENT402_URL = BASE; }
    }
    const low = await call({ AGENT402_CREDITS_KEY: LOW });
    ok(low?.data?.errorCode === "payment_required" && /add credits at \S+\/credits\/account/.test(low.text), `eliza: a low balance says to top up (${low?.text?.slice(-120)})`);
    const gone = await call({ AGENT402_BASE_URL: `http://${dead}`, AGENT402_CREDITS_KEY: KEY });
    ok(gone?.data?.errorCode === "upstream_error" && gone.text.includes(dead), `eliza: a dead host is named and is not a payment failure (${gone?.data?.errorCode})`);
  }

  // The catalog adapters run on agent402-client, so a tool result can carry
  // the signed receipt: off by default, { result, receipt, paymentResponse }
  // with withReceipt.
  for (const a of Object.keys(CATALOG)) {
    const withIt = await callers[a]({ creditsKey: KEY, withReceipt: true })("receipt");
    ok(withIt?.result?.paidBy === "credits" && withIt.receipt === RECEIPT && withIt.paymentResponse?.transaction === "0xfeed" && Object.keys(withIt).length === 3, `${a}: withReceipt resolves a call to { result, receipt, paymentResponse }`);
    const plain = await callers[a]({ creditsKey: KEY })("no-receipt");
    ok(plain?.paidBy === "credits" && plain.receipt === undefined, `${a}: without it a call resolves to the answer alone`);
    ok(/withReceipt\?: boolean;/.test(readFileSync(join(ROOT, "adapters", a, "index.d.ts"), "utf8")) && /withReceipt: true/.test(readFileSync(join(ROOT, "adapters", a, "README.md"), "utf8")), `adapters/${a} declares and documents withReceipt`);
  }

  // The standalone adapters capture the same themselves (they run no client):
  // agent402_call resolves to agent402-client's callWithReceipt fields, less
  // verify(), with bodySha256 for the answer's bytes; the bytes ride on a
  // property that is not enumerable, so a framework that serializes a tool
  // result for the model writes none of them.
  {
    const { createHash } = await import("node:crypto");
    const { Agent402 } = await import(join(ROOT, "client", "index.js"));
    const viaClient = await new Agent402({ baseUrl: BASE, creditsKey: KEY }).callWithReceipt("paid", { q: "receipt" });
    for (const a of STANDALONE) {
      const withIt = await callers[a]({ creditsKey: KEY, withReceipt: true })("receipt");
      ok(withIt?.result?.paidBy === "credits" && withIt.receipt === RECEIPT && withIt.paymentResponse?.transaction === "0xfeed" && withIt.paymentReceipt === null && withIt.cached === false,
        `${a}: withReceipt resolves agent402_call to the answer, the Agent402-Receipt header and the decoded settlement`);
      ok(Object.keys(withIt).sort().join() === "bodySha256,cached,paymentReceipt,paymentResponse,receipt,request,result" && viaClient.receipt === withIt.receipt && JSON.stringify(viaClient.paymentResponse) === JSON.stringify(withIt.paymentResponse),
        `${a}: the fields are the client's callWithReceipt fields (less verify), with the receipt and settlement the client reads`);
      ok(JSON.stringify(withIt.request) === JSON.stringify(viaClient.request) && withIt.request.method === "POST" && withIt.request.path === "/api/paid" && withIt.request.body.q === "receipt",
        `${a}: request is the one the client keeps for the receipt's digest (${JSON.stringify(withIt.request)})`);
      const sent = Buffer.from(JSON.stringify({ ok: true, paidBy: "credits" }));
      ok(Buffer.isBuffer(withIt.body) && withIt.body.equals(sent) && withIt.bodySha256 === createHash("sha256").update(sent).digest("hex"),
        `${a}: body holds the answer's bytes as delivered and bodySha256 their digest`);
      ok(!("body" in JSON.parse(JSON.stringify(withIt))) && !JSON.stringify(withIt).includes('"type":"Buffer"') && JSON.parse(JSON.stringify(withIt)).receipt === RECEIPT, `${a}: serialized for a model, the result holds no bytes`);
      const capped = await callers[a]({ creditsKey: KEY, withReceipt: true, maxPerCallUsd: 0.01 })("capped");
      ok(capped?.result?.paidBy === "credits" && capped.receipt === RECEIPT && capped.request?.body?.q === "capped", `${a}: under a cap (a priced read first) the receipt is the paid answer's`);
      const plain = await callers[a]({ creditsKey: KEY })("no-receipt");
      ok(plain?.paidBy === "credits" && plain.receipt === undefined, `${a}: without it a call resolves to the answer alone`);
      const dts = readFileSync(join(ROOT, "adapters", a, "index.d.ts"), "utf8");
      ok(/withReceipt\?: boolean;/.test(dts) && /interface ToolCallWithReceipt/.test(dts) && /withReceipt: true/.test(readFileSync(join(ROOT, "adapters", a, "README.md"), "utf8")), `adapters/${a} declares and documents withReceipt`);
    }
  }

  // Types and READMEs say so.
  for (const a of [...STANDALONE, ...Object.keys(CATALOG)]) {
    ok(/creditsKey\?: string \| null;/.test(readFileSync(join(ROOT, "adapters", a, "index.d.ts"), "utf8")), `adapters/${a}/index.d.ts declares creditsKey`);
    const readme = readFileSync(join(ROOT, "adapters", a, "README.md"), "utf8");
    ok(/creditsKey/.test(readme) && /AGENT402_CREDITS_KEY/.test(readme), `adapters/${a}/README.md documents creditsKey and AGENT402_CREDITS_KEY`);
  }
  for (const a of ["langchain-py", "virtuals-game-py"]) {
    const readme = readFileSync(join(ROOT, "adapters", a, "README.md"), "utf8");
    ok(/credits_key/.test(readme) && /AGENT402_CREDITS_KEY/.test(readme), `adapters/${a}/README.md documents credits_key and AGENT402_CREDITS_KEY`);
  }
} finally {
  if (hadEnv !== undefined) process.env.AGENT402_CREDITS_KEY = hadEnv;
  if (hadUrl !== undefined) process.env.AGENT402_URL = hadUrl; else delete process.env.AGENT402_URL;
  rmSync(work, { recursive: true, force: true });
  stub.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
