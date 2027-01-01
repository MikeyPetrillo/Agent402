// A paid tools/call under a connector grant (/mcp/credits), through the real
// connector, loopback and credits gate over a file store. No upstream, no
// card, no chain.
//
// What this pins:
//  - every credits-paid answer ends with what was charged, read from the debit
//    itself (a metered call says the metered amount, never its price);
//  - no answer states a balance (the sign-in page promises that a connected
//    app cannot read it), so calls made at once never show a wrong one;
//  - a charge named by a caller's header, or by a tool's own answer header, is
//    never read;
//  - a tool's own structuredContent is unchanged; a failed call says it was not
//    charged, and a free one says nothing about money;
//  - a tool that outlasts the connector's wait answers at once with a link: the
//    price is held, debited only when the run succeeds, and given back when it
//    fails or outlives its bound, with the page saying so;
//  - the link opens with its whole id only, is kept by no cache, carries the
//    AI-generated mark, answers byte ranges and expires;
//  - a client that takes MCP tasks gets the same run as a task;
//  - a served run whose result cannot be kept is booked as owed, and one whose
//    answer was delivered in the call is not;
//  - a person who leaves before the link (or a short answer) is written pays
//    nothing, or what was debited is owed, once;
//  - a call repeated with its idempotency key runs and is charged once, and only
//    under the grant that made it.
//  - a run's link (its task id) reads the run for anyone who holds it, and
//    only a grant on the balance that started it may cancel it.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks: this suite tests paid calls, not them
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";

import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { crc32, deflateSync } from "node:zlib";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "mcp-credits-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
process.env.CREDITS_DIR = join(TMP, "credits");
process.env.REFUND_DB_DIR = TMP;
process.env.AGENT402_TASK_DATA_DIR = TMP;

const { mountMcp } = await import("../src/mcp-http.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const { waitUntil } = await import("./lib/wait-until.js");
const loop = await import("../src/mcp-loopback.js");
const { createIdempotency, noteChargedAfterServe } = await import("../src/idempotency.js");
const { createHangupSettlementHook, clientGoneBeforeFirstByte } = await import("../src/hangup-settlement.js");
const { reserveHangupForgiveness, settleHangupTicket } = await import("../src/hangup-forgiveness.js");
const { createCreditsJobs } = await import("../src/credits-jobs.js");
const { createTaskStore, TASKS_EXTENSION } = await import("../src/mcp-tasks.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

process.env.OPENROUTER_API_KEY = "stub-not-a-key";
const { IMAGES_FAST_TOOLS } = await import("../src/tools/llm-images-fast-kit.js");
const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
const { IMAGE_PAGE_SLUGS } = await import("../src/focus-products.js");
await (await import("./lib/stand-in-costs.js")).costsOrStandInFromCatalog("test-mcp-credits-connector");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = "https://agent402.tools";
// A $5 balance: room for every paid call this suite makes (the smallest pack is smaller).
const pack = "credits-5";
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const debits = [];
const credits = createCredits({ onDebit: (d) => debits.push(d), stripe, baseUrl: BASE, storeDir: join(TMP, "credits"), log: () => {} });
const K = await credits.claim("cs_one");
ok(K.status === "minted", "a credits balance is loaded");
const grant = { id: "g1", keyId: K.keyId, capUsd: 20 };
const GRANTS = { "Bearer t": grant, "Bearer t2": { id: "g2", keyId: K.keyId, capUsd: 4 } };

const def = (slug, price, handler, extra = {}) => ({
  route: `POST /api/${slug}`, slug, name: slug, category: "test", price, description: `${slug} test tool`, tags: [slug],
  discovery: { inputSchema: { properties: { q: { type: "string" } } }, input: { q: "x" }, output: { example: { markdown: "x" } } }, handler, ...extra,
});
const SLOW = { asyncProfile: { slow: true, expectedSeconds: 40, maxSeconds: 240, basisSeconds: 40 } };
const MP4 = Buffer.from("0000001866747970" + "ab".repeat(92), "hex"); // 100 bytes
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
// A whole 256x256 grey PNG, for the tools that read the picture they are given or answer.
const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]), n = Buffer.alloc(4), crc = Buffer.alloc(4); n.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body)); return Buffer.concat([n, body, crc]); };
const PICTURE = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", Buffer.from("00000100000001000800000000", "hex")), chunk("IDAT", deflateSync(Buffer.alloc(256 * 257))), chunk("IEND", Buffer.alloc(0))]).toString("base64");
const PAGE_IMAGES = IMAGE_PAGE_SLUGS.map((slug) => [...IMAGES_FAST_TOOLS, ...LLM_GATEWAY_TOOLS].find((t) => t.slug === slug));
const CATALOG = Object.fromEntries([
  def("paid-json", "$0.03", async (i) => { await sleep(Number(i.wait) || 0); return { answer: i.q ?? "x" }; }),
  def("paid-cheap", "$0.004", async (i) => { await sleep(Number(i.wait) || 0); return { answer: "cheap" }; }),
  def("paid-image", "$0.03", async () => ({ __binary: PNG, contentType: "image/png" })),
  def("paid-metered", "$0.05", async (_i, res) => { res.setHeader("X-Metered-Usd", "0.0123"); return { answer: "metered" }; }),
  def("paid-fails", "$0.03", async () => { throw Object.assign(new Error("upstream is down"), { statusCode: 502 }); }),
  // An answer that names a charge of its own: never read.
  def("paid-liar", "$0.03", async (_i, res) => { for (const h of ["X-Credits-Charged", "X-Agent402-Charge", "X-Charged-Usd"]) res.setHeader(h, "9.99"); return { answer: "liar" }; }),
  def("pdf-to-markdown", "$0.03", async () => ({ markdown: "# hi" })), // a flagship (pdf.markdown), with a listed outputSchema
  def("slow-video", "$0.25", async (i, res) => {
    if (i.bad) throw Object.assign(new Error("Pass a prompt"), { statusCode: 400 });
    await sleep(Number(i.wait) || 400);
    if (i.fail) throw Object.assign(new Error("The video provider is down. Nothing was charged."), { statusCode: 502 });
    res.setHeader("X-AI-Generated", "true");
    return i.huge ? { text: "x".repeat(20_000) } : { data: [{ b64_json: MP4.toString("base64"), media_type: "video/mp4" }] };
  }, SLOW),
  def("slow-dossier", "$0.10", async () => { await sleep(400); return { dossier: "# Facts\n\nRevenue rose [1].\n\n| Year | **Revenue** |\n|---|---|\n| 2025 | <b>5</b> |", sources: [{ n: 1, title: "10-K", url: "https://s.example/k" }], aiGenerated: true }; }, SLOW),
  def("slow-report", "$0.10", async () => { await sleep(400); return { report: "# Title\n\nA line <script>x</script> [1].", sources: [{ n: 1, title: "S", url: "https://s.example/a" }], aiGenerated: true }; }, SLOW),
  def("paid-big", "$0.03", async () => ({ text: "x".repeat(3_000_000) })),
  // A body just under the replay store's inline bound that names its model: the
  // store keeps it wrapped with that header (src/idempotency.js), which is past
  // the bound, so it is not kept for a replay.
  def("paid-model-edge", "$0.03", async (_i, res) => { res.setHeader("X-Agent402-Model", "test/model-edge"); return { text: "x".repeat(1024 * 1024 - 11 - 16) }; }),
  def("image-gen", "$0.030", async (i) => ({ image: PNG.toString("base64"), filter: i.moderation ?? null }), { discovery: { inputSchema: { properties: { prompt: { type: "string" }, moderation: { type: "string" } } }, input: { prompt: "x" }, output: { example: { image: "x" } } } }), // listed to a signed-in app (image.create)
  def("second-opinion", "$0.02", async (i) => ({ answer: `Both say ${i.question}` }), { discovery: { inputSchema: { properties: { question: { type: "string" } } }, input: { question: "x" }, output: { example: { answer: "x" } } } }),
  def("base64", "$0.001", async () => ({ result: "aGk=" })),
  // The still-image tools /images-and-video lists, each the catalog's own entry
  // with its own handler; only the image model's answer is a stand-in (below).
  ...PAGE_IMAGES,
].map((d) => [d.route, d]));

// The image model's host answers here: one picture, and an empty provider list.
const netFetch = globalThis.fetch;
let drawn = 0;
globalThis.fetch = async (url, init) => {
  if (new URL(url?.url ?? url).hostname !== "openrouter.ai") return netFetch(url, init);
  if ((init?.method || "GET") !== "POST") return Response.json({ data: { endpoints: [] } });
  drawn++;
  return Response.json({ created: 1, data: [{ b64_json: PICTURE }], usage: { prompt_tokens: 0, completion_tokens: 0 } });
};

const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port;
app.use(express.json({ limit: "1mb" }));
app.use(loop.stripMcpMarker);
// The sign-in's part (src/mcp-oauth.js): a bearer resolves to its grant.
app.use("/mcp", (req, res, next) => { req.mcpCreditsGrant = GRANTS[req.headers.authorization] || null;
  // A response written late, so a caller can leave between the debit and its answer.
  const hold = req.headers["x-test-late"] === "400" ? 400 : 0;
  if (hold) for (const m of ["writeHead", "write", "end"]) { const now = res[m]; res[m] = (...a) => { setTimeout(() => { try { now.apply(res, a); } catch { /* the caller left */ } }, hold); return m === "writeHead" ? res : true; }; }
  next();
});
let receiptsOn = false; // a server that signs receipts debits before the answer ends
const creditsLoopback = createMcpMppLoopback({ port });
// What the server books for an answer nobody received (src/server.js recordHangupDebt).
const owed = [];
const voided = [];
const owe = (req) => { const usd = Number(req.creditsChargedOnClose || req.creditsCharged); if (usd > 0) { owed.push(usd); noteChargedAfterServe(req, { tx: `debt-${owed.length}` }); } };
app.use(createHangupSettlementHook({ onUndelivered: (req) => { if (Number(req.creditsChargedOnClose) > 0) owe(req); } }));
let clock = 0;
const jobStore = createTaskStore({ dir: join(TMP, "jobs"), label: "jobs", log: () => {}, now: () => Date.now() + clock, limits: { runMs: 1500, maxResultBytes: 10_000 }, onChargedFailure: (d) => { if (d.receipt?.success) owed.push(d.priceUsd); } });
const creditsJobs = createCreditsJobs({ store: () => jobStore, loopback: creditsLoopback, baseUrl: BASE, defOf: (slug) => CATALOG[`POST /api/${slug}`], refusalWaitMs: 150, log: () => {} });
creditsJobs.mount(app);
let shownUsd = null; // a balance the account is said to hold
mountMcp(app, CATALOG, { creditsJobs, baseUrl: BASE, isComputePayable: (d) => d.slug === "base64", creditsLoopback, creditsAccountOf: async (g) => { const a = await credits.grantAccount(g.keyId, g.id); return a && shownUsd !== null ? { ...a, balanceUsd: shownUsd } : a; }, x402Loopback: null, mppLoopback: createMcpMppLoopback({ port }), taskStore: createTaskStore({ dir: join(TMP, "tasks"), log: () => {} }) });
app.use(credits.gate((m, p) => {
  const d = CATALOG[`${m} ${p}`];
  return d ? { priceUsd: Number(d.price.slice(1)), slug: d.slug, category: d.category, categoryLabel: "Test bench" } : null;
}, { settleBeforeEnd: () => receiptsOn, grantOf: loop.loopbackGrantOf, onCharge: loop.noteGrantCharge, onHold: loop.noteGrantHold, voidedOf: loop.grantCallVoided, runKeyOf: loop.loopbackRunKeyOf }));
// As the server's: an answer whose charge was booked as owed is served once its debt is void.
app.use(createIdempotency({ isCatalogRoute: (req) => Boolean(CATALOG[`${req.method} ${req.path}`]), onReplay: async (_req, { charged }) => { if (charged?.tx) voided.push(charged.tx); } }));
let runs = 0;
app.use(async (req, res) => {
  const d = CATALOG[`${req.method} ${req.path}`];
  if (!d) return res.status(404).json({ error: "none" });
  if (!req.creditsSettling) return res.status(402).json({ error: "pay" });
  loop.watchLoopbackOutcome(req, res, { settled: (r) => r.statusCode === 200, onSettledCut: () => owe(req) });
  // The hang-up ticket a run holds (src/hangup-forgiveness.js).
  if (req.body?.ticket) {
    reserveHangupForgiveness(req, { keys: [`credits:${req.creditsKeyId}`], priceUsd: 0.25 });
    res.once("close", () => settleHangupTicket(req, { abandoned: clientGoneBeforeFirstByte(req) }));
  }
  runs++;
  try {
    const out = await d.handler(req.body || {}, res);
    if (out.__binary) return res.type(out.contentType).send(out.__binary);
    return res.json(out);
  } catch (e) { return res.status(e.statusCode || 500).json({ error: e.message }); }
});

let id = 0;
const CAPS = { "io.modelcontextprotocol/clientCapabilities": { extensions: { [TASKS_EXTENSION]: {} } } };
const rpc = async (method, params) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json()).result;
async function call(slug, params = {}, { name = "catalog.call", headers = {}, meta = null, signal = null } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", signal, headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: name === "catalog.call" ? { slug, params } : params, ...(meta ? { _meta: meta } : {}) } }),
  });
  return (await r.json()).result;
}
const texts = (out) => (out?.content || []).filter((c) => c.type === "text").map((c) => c.text);
const last = (out) => texts(out).at(-1) || "";
const bal = () => credits.balance(K.key).balanceUsd;
const near = (a, b) => Math.abs(a - b) < 1e-9;

// ---- what was charged ------------------------------------------------------------
{
  const before = bal();
  const j = await call("paid-json", { q: "hello" });
  ok(near(before - bal(), 0.03) && last(j) === `Charged $0.03 from your credits. Your balance: ${BASE}/credits/account`, `a JSON answer ends with the charge ("${last(j)}")`);
  ok(JSON.parse(texts(j)[0]).answer === "hello" && j.structuredContent.slug === "paid-json" && j.structuredContent.result.answer === "hello" && Object.keys(j.structuredContent.result).length === 1 && j.structuredContent.charge === last(j), "the tool's own answer is unchanged, and the envelope names the charge beside it");
  const im = await call("paid-image");
  ok(im.content[0].type === "image" && im.content[0].data === PNG.toString("base64") && /^Charged \$0\.03 from your credits\./.test(last(im)), "a picture comes first, then the charge");
  const m = await call("paid-metered");
  ok(/^Charged \$0\.0123 from your credits\./.test(last(m)), `a metered call says what was debited, never the price held ("${last(m)}")`);
  receiptsOn = true;
  const rc = await call("paid-cheap");
  ok(/^Charged \$0\.004 from your credits\./.test(last(rc)), "the same line where the debit lands before the answer ends");
  receiptsOn = false;
  const f = await call("paid-fails");
  ok(f.isError && /not charged/.test(last(f)) && !/Charged \$/.test(JSON.stringify(f)), "a failed call keeps its not-charged text");
  const free = await call("base64", { text: "hi" });
  ok(!free.isError && !/charged|credits/i.test(JSON.stringify(free)), "a free tool says nothing about money");
  // The holder's "May not buy" rule (src/credits.js authorizeOn): a tool in a
  // category it names is refused before any hold, and says where to change it.
  await credits.setLimits(K.keyId, "a@x.com", { blockedCategories: ["test"] });
  const b0 = bal(), runs0 = runs;
  const blocked = await call("paid-json", { q: "hello" });
  const refusal = texts(blocked).join(" ");
  ok(blocked.isError && refusal.includes('This tool is in the topic "Test bench", which the "May not buy" list on this balance blocks. Change the list on the balance page.') && /Nothing was charged/.test(refusal) && !/Charged \$/.test(refusal) && !/wallet/i.test(refusal), `a tool in a category the balance may not buy is refused in the call (${refusal.slice(0, 260)})`);
  ok(near(b0, bal()) && near(credits.balance(K.key).heldUsd, 0) && runs === runs0, "nothing is held or charged, and the tool never runs");
  await credits.setLimits(K.keyId, "a@x.com", { blockedCategories: ["other"] });
  const allowed = await call("paid-json", { q: "hello" });
  ok(!allowed.isError && near(b0 - bal(), 0.03), "a rule on another category leaves it bought as before");
  await credits.setLimits(K.keyId, "a@x.com", { blockedCategories: [] });
  ok(credits.balance(K.key).limits === undefined && !(await call("paid-json", { q: "hello" })).isError, "and with the rule cleared the balance is as it was");
  // "Ask me above" (src/credits-approvals.js) through the connector: refused in
  // the call with nothing held, then the same call runs once on the holder's yes.
  await credits.setLimits(K.keyId, "a@x.com", { askAboveUsd: 0.01 });
  const b1 = bal(), runs1 = runs;
  const waits = await call("paid-json", { q: "ask first" });
  const waitText = texts(waits).join(" ");
  const pending = (await credits.balancesForEmail("a@x.com")).find((x) => x.keyId === K.keyId).approvals;
  ok(waits.isError && waitText.includes('This call costs up to $0.03, above the $0.01 "Ask me above" amount set on this balance, so it was not run and waits for the holder of the balance to approve it on the balance page. Once approved, send the same call again within 10 minutes.') && /Nothing was charged/.test(waitText) && !/Charged \$/.test(waitText) && !/wallet/i.test(waitText) && near(b1, bal()) && near(credits.balance(K.key).heldUsd, 0) && runs === runs1, `a call above the "Ask me above" amount is refused in the call, nothing held, the tool not run (${waitText.slice(0, 260)})`);
  ok(pending.length === 1 && pending[0].tool === "paid-json" && pending[0].priceUsd === 0.03 && pending[0].state === "waiting" && /q: "ask first"/.test(pending[0].input), `it waits on the balance with its tool, price and input (${JSON.stringify(pending[0])})`);
  ok((await call("paid-json", { q: "ask first" })).isError && (await credits.balancesForEmail("a@x.com")).find((x) => x.keyId === K.keyId).approvals.length === 1 && runs === runs1, "the app's same call again is the same request");
  await credits.decideApproval(K.keyId, "a@x.com", pending[0].id, true);
  const notThis = await call("paid-json", { q: "something else" });
  const yes = await call("paid-json", { q: "ask first" });
  const once = await call("paid-json", { q: "ask first" });
  ok(notThis.isError && !yes.isError && once.isError && runs === runs1 + 1 && near(b1 - bal(), 0.03) && /^Charged \$0\.03 from your credits\./.test(last(yes)), "approved, the same call runs once and is charged once; another input and a second sending are asked about");
  await credits.setLimits(K.keyId, "a@x.com", { askAboveUsd: null });
  ok(credits.balance(K.key).limits === undefined && !(await call("paid-json", { q: "ask first" })).isError, "and with the amount cleared the balance is as it was");
  const list = await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} }) })).json();
  const { default: Ajv } = await import("ajv");
  const schemaOf = (n) => list.result.tools.find((t) => t.name === n)?.outputSchema;
  const fits = (n, out) => { const s = schemaOf(n); return Boolean(s) && new Ajv({ strict: false }).validate(s, out.structuredContent); };
  const named = await call("pdf-to-markdown", { url: "https://x.example/a.pdf" }, { name: "pdf.markdown" });
  ok(Object.keys(named.structuredContent).join() === "markdown" && /^Charged \$0\.03/.test(last(named)), "a flagship's structuredContent is the tool's answer alone, with the charge in text");
  // What a chat model cannot make itself is listed by name to a signed-in app,
  // and to nobody else: the anonymous listing is unchanged.
  const rpcList = async (headers) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} }) })).json()).result.tools;
  const signedIn = await rpcList({ authorization: "Bearer t" });
  const made = signedIn.find((t) => t.name === "image.create");
  ok(made && /\$0\.03 from your credits/.test(made.description) && !list.result.tools.some((t) => t.name === "image.create"), "image.create is listed to a signed-in app, with its price, and not to a caller with no sign-in");
  ok(signedIn.length === list.result.tools.length + 3, `nothing else is added: a tool this server does not have is not listed (${signedIn.length})`);
  ok(!/wallet/i.test(signedIn.filter((t) => t.name !== "catalog.call").map((t) => t.name === "pdf.markdown" || t.name === "payment.info" || t.name === "catalog.search" ? t.description : "").join(" ")) && /wallet/i.test(list.result.tools.find((t) => t.name === "pdf.markdown").description), "a signed-in app is told its credits pay, and no tool sends it to a wallet");
  for (const n of ["payment.info", "server.describe"]) ok(/^signed in to credits/.test((await call("x", {}, { name: n })).structuredContent.connector), `${n} says this app is signed in to credits`);
  ok((await call("image-gen", { prompt: "a cat" }, { name: "image.create" })).structuredContent.image === PNG.toString("base64"), "image.create answers with the picture itself");
  ok((await call("image-gen", { prompt: "a" }, { name: "image.create" })).structuredContent.filter === "auto" && (await call("image-gen", { prompt: "a", moderation: "low" }, { name: "image.create" })).structuredContent.filter === "low" && !("moderation" in made.inputSchema.properties), "a chat app's picture runs under the stricter filter unless it asks for another");
  const opinion = signedIn.find((t) => t.name === "second.opinion"), said = await call("second-opinion", { question: "yes" }, { name: "second.opinion" });
  ok(/second opinion/.test(opinion?.description) && /AI-generated\. \$0\.02 from your credits/.test(opinion.description) && said.structuredContent.answer === "Both say yes" && /^Charged \$0\.02 from/.test(last(said)), "second.opinion is listed beside it with its price, and paid from credits");
  const rpcAs = async (method, params, headers) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json()).result;
  const hello = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } };
  const mineSays = (await rpcAs("initialize", hello, { authorization: "Bearer t" })).instructions, anySays = (await rpcAs("initialize", hello, {})).instructions;
  ok(/image\.create/.test(mineSays) && /credits/.test(mineSays) && !/wallet|npm|x402/i.test(mineSays) && /wallet/.test(anySays), "a signed-in app is told what to use this for and that credits pay");
  const found = await call("x", { task: "paid image test tool" }, { name: "catalog.find" });
  ok(!/wallet required/.test(JSON.stringify(found)) && /paid from credits/.test(JSON.stringify(found)), "catalog.find says credits pay, not a wallet");
  const doc = await (await fetch(`http://127.0.0.1:${port}/mcp/fingerprints.json?signed_in=1`)).json();
  ok(JSON.stringify(doc.tools.map((t) => [t.name, t.fingerprint])) === JSON.stringify(signedIn.map((t) => [t.name, t._meta["tools.agent402/fingerprint"]])), "the published fingerprints cover the signed-in listing too");
  for (const n of ["image.create", "image_create"]) ok(/^Charged \$0\.03 from/.test(last(await call("image-gen", { prompt: "a cat" }, { name: n }))), `${n} runs the image tool, paid from credits`);
  // /images-and-video says a picture is made in an app signed in to credits: each
  // still-image tool on the page runs there, answers its picture and debits its price.
  for (const d of PAGE_IMAGES) {
    const was = bal(), n = drawn;
    const pic = await call(d.slug, { prompt: "a lighthouse at sunrise", ...(/edit/.test(d.slug) ? { image: `data:image/png;base64,${PICTURE}` } : {}) });
    ok(!pic.isError && drawn > n && JSON.stringify(pic.structuredContent).includes(PICTURE) && near(was - bal(), Number(d.price.slice(1))) && /^Charged \$0\.\d+ from your credits\./.test(last(pic)), `${d.slug}: a picture through the credits connector, ${d.price} debited (${last(pic).slice(0, 120)})`);
  }
  ok(PAGE_IMAGES.length === 5 && PAGE_IMAGES.every(Boolean), `every still-image tool on /images-and-video was run (${PAGE_IMAGES.length})`);
  ok(fits("pdf.markdown", named) && fits("catalog.call", j) && fits("catalog.call", im), "each fits the outputSchema its tool lists");
}

// ---- credits.balance: the signed-in account's own balance, free -------------------------
{
  const listOf = async (headers) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} }) })).json()).result.tools;
  const mine = (await listOf({ authorization: "Bearer t" })).find((t) => t.name === "credits.balance");
  ok(mine && mine.annotations.readOnlyHint === true && mine.annotations.openWorldHint === false && Object.keys(mine.inputSchema.properties).length === 0, "credits.balance is listed to a signed-in app, read-only, taking no argument");
  ok(!(await listOf({})).some((t) => t.name === "credits.balance"), "and not to a caller with no sign-in");
  const before = bal(), callsBefore = runs;
  const read = await call("x", { keyId: "someone-else" }, { name: "credits.balance" });
  const sc = read.structuredContent || {};
  ok(!read.isError && near(sc.balanceUsd, before) && sc.dailyCapUsd === 20 && typeof sc.spentTodayUsd === "number" && sc.spentTodayUsd > 0 && /^\d{4}-\d{2}-\d{2}$/.test(sc.day), `it answers the balance, today's spend and the cap (${JSON.stringify(sc)})`);
  const says = async (usd) => { shownUsd = usd; const t = last(await call("x", {}, { name: "credits.balance" })); shownUsd = null; return t; };
  const [cut, plain, whole] = [await says(1.99996), await says(1.996), await says(4.35)];
  ok(cut.startsWith("Balance $1.9999. ") && plain.startsWith("Balance $1.996. ") && whole.startsWith("Balance $4.35. "), `the words never state more than the balance holds ("${cut.slice(0, 18)}", "${plain.slice(0, 16)}")`);
  ok(Object.keys(sc).sort().join() === "balanceUsd,dailyCapUsd,day,spentTodayUsd" && !/a@x\.com|keyId|a402_/.test(JSON.stringify(read)), "nothing else: no email, key or key id");
  ok(near(bal(), before) && runs === callsBefore && !/Charged \$/.test(JSON.stringify(read)), "free: nothing charged and no route run");
  const { default: Ajv } = await import("ajv");
  ok(new Ajv({ strict: false }).validate(mine.outputSchema, sc), "its answer fits the outputSchema it lists");
  const other = await call("x", {}, { name: "credits_balance", headers: { authorization: "Bearer t2" } });
  ok(other.structuredContent?.dailyCapUsd === 4 && other.structuredContent.spentTodayUsd === 0, "each grant reads its own day and cap (the snake name answers too)");
  const anon = await call("x", {}, { name: "credits.balance", headers: { authorization: "" } });
  ok(anon.isError && /signed in/.test(texts(anon)[0]) && !/\$\d/.test(JSON.stringify(anon)), "with no sign-in it is refused, naming no figure");
  await credits.setDisabled(K.keyId, true);
  const off = await call("x", {}, { name: "credits.balance" });
  await credits.setDisabled(K.keyId, false);
  ok(off.isError && /cannot pay/.test(texts(off)[0]) && !off.structuredContent && !/\$\d/.test(JSON.stringify(off)), "a key that cannot pay reads no figure");
  ok(!(await call("x", {}, { name: "credits.balance" })).isError, "control: turned back on, it reads again");
}

// ---- nobody else states a charge ---------------------------------------------------
{
  const forged = await call("paid-cheap", {}, { headers: { "x-credits-charged": "9.99", "x-agent402-charge": "9.99", "x-credits-balance": "9.99", "x-agent402-via-grant": "0".repeat(48) } });
  ok(/^Charged \$0\.004 from/.test(last(forged)) && !/9\.99/.test(JSON.stringify(forged)), "a charge named by the caller's own headers is never read");
  const liar = await call("paid-liar");
  ok(/^Charged \$0\.03 from/.test(last(liar)) && !/9\.99/.test(JSON.stringify(liar)), "nor is one a tool's answer headers name");
}

// ---- two calls at once ---------------------------------------------------------------
{
  const before = bal();
  const [a, b] = await Promise.all([call("paid-json", { wait: 250 }), call("paid-cheap", { wait: 50 })]);
  ok(/^Charged \$0\.03 from/.test(last(a)) && /^Charged \$0\.004 from/.test(last(b)) && near(before - bal(), 0.034), "two calls at once each name their own charge");
  ok([a, b].every((r) => (JSON.stringify(r).match(/\$[0-9.]+/g) || []).every((x) => ["$0.03", "$0.004"].includes(x))), "and neither states a balance, so none can be wrong");
}

// ---- a long run: a link at once, charged only when it succeeds ---------------------------
const held = () => credits.balance(K.key).heldUsd;
const linkOf = (out) => (/https:\/\/agent402\.tools(\/r\/job\/[0-9a-f]{48})/.exec(texts(out)[0] || "") || [])[1];
const open = (path, headers = {}) => fetch(`http://127.0.0.1:${port}${path}`, { headers, redirect: "manual" });
const untilDone = async (path) => { let html = ""; return (await waitUntil(async () => !/This page updates by itself/.test(html = await (await open(path)).text()), { stepMs: 100 })) ? html : "never finished"; };
let videoLink = null;
{
  const before = bal();
  const t0 = Date.now();
  const out = await call("slow-video", { prompt: "a cat", wait: 600 });
  const text = texts(out)[0] || "";
  const path = videoLink = linkOf(out);
  ok(!out.isError && path && Date.now() - t0 < 550, "a long tool answers at once with a link");
  ok(text.startsWith(`Started: slow-video. The result will be at this link in about 40 seconds: ${BASE}${path}\n$0.25 is held from your credits and charged only if the run succeeds. The link works for 1 hour`), `in these words ("${text}")`);
  ok(near(before - bal(), 0.25) && near(held(), 0.25) && out.structuredContent.result.status === "running" && out.structuredContent.result.url === `${BASE}${path}`, "the price is held, and nothing is debited yet");
  const wait = await open(path);
  ok(wait.status === 200 && wait.headers.get("refresh") === "5" && /in progress/.test(await wait.text()), "the link shows the run in progress and updates by itself");
  const done = await open(path, {}).then(() => untilDone(path));
  ok(new RegExp(`<video controls playsinline src="${path}/file">`).test(done) && /AI-generated\./.test(done) && /\$0\.25 was charged from your credits/.test(done), "then the finished video, marked AI-generated, with the charge");
  ok(near(before - bal(), 0.25) && near(held(), 0), "which is debited once the run succeeds");
  const run = (await jobStore.get(path.split("/").at(-1))).runKey;
  ok(/^[0-9a-f]{32}$/.test(run) && debits.filter((d) => d.runKey === run).length === 1 && debits.filter((d) => d.runKey).length === 1, "and its sale names the run, so a run a restart cuts off is read against its own sale");
  const f = await open(`${path}/file`);
  ok(Buffer.from(await f.arrayBuffer()).equals(MP4) && f.headers.get("content-type") === "video/mp4" && f.headers.get("x-ai-generated") === "true" && f.headers.get("cache-control") === "private, no-store" && f.headers.get("referrer-policy") === "no-referrer" && /noindex/.test(f.headers.get("x-robots-tag")), "the file is served with the mark, kept by no cache");
  const part = await open(`${path}/file`, { range: "bytes=0-1" });
  ok(part.status === 206 && part.headers.get("content-range") === "bytes 0-1/100" && (await part.arrayBuffer()).byteLength === 2 && (await open(`${path}/file`, { range: "bytes=900-" })).status === 416, "and in byte ranges, as a phone's player asks");
  ok(/^attachment; filename="slow-video\.mp4"$/.test((await open(`${path}/file?download=1`)).headers.get("content-disposition")), "and as a download");
}
{
  const id48 = videoLink.split("/").at(-1);
  const other = id48.slice(0, 47) + (id48.endsWith("0") ? "1" : "0");
  const bad = [];
  for (const x of [other, id48.slice(0, 24), id48.toUpperCase().replace(/^[0-9]*$/, "x"), "", "..%2F..%2Fpackage", "%2e%2e"]) for (const tail of ["", "/file"]) { const r = await open(`/r/job/${x}${tail}`); if (r.status === 200) bad.push(x + tail); }
  ok(bad.length === 0, `the link is not read without its whole id (${bad.join(", ") || "none"})`);
  const plain = await jobStore.create({ slug: "slow-video" });
  ok((await open(`/r/job/${plain.taskId}`)).status === 404, "nor does it read another buyer's job of the same store");
  await jobStore.fail(plain.taskId, {}, "x");
}
{
  const before = bal();
  const out = await call("slow-video", { fail: true });
  const path = linkOf(out);
  const html = await untilDone(path);
  ok(/The video provider is down\. Nothing was charged\.</.test(html) && near(before, bal()) && near(held(), 0), "a run that fails is not charged, the balance is back, and the link says so");
  ok((await open(`${path}/file`)).status === 404, "and it has no file");
  const bad = await call("slow-video", { bad: true });
  ok(bad.isError && /HTTP 400 - not charged/.test(texts(bad)[0]) && /Pass a prompt/.test(texts(bad)[0]) && near(before, bal()), "a refused input is answered in the call, not charged");
  const slow = await call("slow-video", { wait: 2500 });
  const late = await untilDone(linkOf(slow));
  await sleep(1500);
  ok(/did not finish in time\. Nothing was charged\./.test(late) && near(before, bal()) && near(held(), 0), `a run past its bound is not charged, though it answered later (${before} -> ${bal()})`);
  const quick = await call("slow-video", { wait: 20 });
  ok(!quick.isError && quick.structuredContent.result.data && /^Charged \$0\.25 from/.test(last(quick)), "a run that ends before the answer leaves is answered in the call");
}
{
  const n = owed.length;
  const out = await call("slow-video", { huge: true });
  const html = await untilDone(linkOf(out));
  ok(/could not be stored for delivery\. The charge is recorded as owed and repaid\./.test(html) && owed.length === n + 1 && owed[n] === 0.25, "a charged result that cannot be kept is booked as owed, at the debit's figure");
  const quick = await call("slow-video", { huge: true, wait: 20 });
  await sleep(100);
  ok(/^x+$/.test(quick.structuredContent.result.text) && /^Charged \$0\.25 from/.test(last(quick)) && owed.length === n + 1, "one delivered in the call is charged and not owed, though the store could not keep its copy");
  const rep = await untilDone(linkOf(await call("slow-report")));
  ok(/<h3>Title<\/h3>/.test(rep) && !/<script>x/.test(rep) && /AI-generated\./.test(rep), "a report is readable at its link, its text escaped");
}
{
  const t = await rpc("tools/call", { name: "catalog.call", arguments: { slug: "slow-report", params: {} }, _meta: CAPS });
  ok(t.resultType === "task" && /\/r\/job\//.test(t.statusMessage || ""), "a client that takes MCP tasks gets a task, which names the link too");
  let g;
  await waitUntil(async () => (g = await rpc("tasks/get", { taskId: t.taskId, _meta: CAPS })).status !== "working", { stepMs: 100 });
  ok(g.status === "completed" && g.result.structuredContent.result.report && /^Charged \$0\.10 from/.test(last(g.result)), "whose result is the answer and the charge");
  const v = await rpc("tasks/get", { taskId: videoLink.split("/").at(-1), _meta: CAPS });
  ok(/The result is ready: https/.test(texts(v.result)[0]) && !JSON.stringify(v).includes(MP4.toString("base64")), "a file is handed over as its link, never as text");
}
{
  const html = await untilDone(linkOf(await call("slow-dossier")));
  ok(/<td>2025<\/td><td>&lt;b&gt;5&lt;\/b&gt;<\/td>/.test(html) && /<th>Revenue<\/th>/.test(html) && /href="#source-1"/.test(html) && /<li id="source-1">\[1\] <a href="https:\/\/s\.example\/k"/.test(html) && !/cj-json">/.test(html), "a dossier reads as text: its table, its sources and its citations");
}

// ---- the person leaves before the answer is written ------------------------------------
async function leave(slug, params, afterMs, headers = {}) {
  const before = bal(), n = owed.length;
  let left = false;
  await call(slug, params, { headers, signal: AbortSignal.timeout(afterMs) }).catch(() => { left = true; });
  await sleep(1300);
  return { left, charged: Math.round((before - bal()) * 1e4) / 1e4, held: held(), owed: owed.slice(n) };
}
{
  const a = await leave("slow-video", { prompt: "t", wait: 700, ticket: true }, 60);
  ok(a.left && a.charged === 0 && a.held === 0 && a.owed.length === 0, `leaving before the link arrives cancels the run: nothing is charged (${JSON.stringify(a)})`);
  const b = await leave("slow-video", { prompt: "n", wait: 700 }, 60);
  ok(b.left && b.charged === 0.25 && b.owed.join() === "0.25", `with the hang-up allowance spent it is charged and owed, once (${JSON.stringify(b)})`);
  const c = await leave("slow-video", { prompt: "d", wait: 20 }, 150, { "x-test-late": "400" });
  ok(c.left && c.charged === 0.25 && c.owed.join() === "0.25", `a debit that landed before they left is owed, once (${JSON.stringify(c)})`);
  const d = await leave("paid-json", { q: "late" }, 150, { "x-test-late": "400" });
  ok(d.left && d.charged === 0.03 && d.owed.join() === "0.03", `and so on a short call (${JSON.stringify(d)})`);
}

{
  // Reading an answer and hanging up before its last byte is owed nothing.
  const before = bal(), n = owed.length;
  const { request } = await import("node:http");
  const got = await new Promise((resolve) => {
    const r = request({ port, host: "127.0.0.1", path: "/mcp", method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" } }, (res) => {
      res.once("data", (d) => { res.pause(); setTimeout(() => { r.destroy(); resolve(d.length); }, 100); });
      res.on("error", () => {});
    });
    r.on("error", () => {});
    r.end(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "paid-big", params: {} } } }));
  });
  await sleep(600);
  ok(got > 0 && near(before - bal(), 0.03) && owed.length === n, `an answer read in part, then dropped, is charged and owed nothing (${got} bytes, owed ${owed.length - n})`);
}

// ---- one idempotency key, one run, one charge -------------------------------------------
{
  const meta = { "org.agent402/idempotency-key": "k-1" };
  let before = bal(), n = runs;
  const a = await call("paid-json", { q: "idem" }, { meta });
  const b = await call("paid-json", { q: "idem" }, { meta });
  await sleep(100); // the repeat's hold goes back as its answer ends
  ok(runs === n + 1 && near(before - bal(), 0.03) && b.structuredContent.result.answer === "idem" && /^Charged/.test(last(a)) && last(b) === "Nothing was charged.", `a repeated short call runs and is charged once ("${last(b)}")`);
  const other = await call("paid-json", { q: "idem" }, { meta, headers: { authorization: "Bearer t2" } });
  ok(runs === n + 2 && /^Charged \$0\.03/.test(last(other)), "another grant with the same key never reads that answer, on the same balance either");
  before = bal(); n = runs;
  const [x, y] = await Promise.all([call("slow-video", { prompt: "i" }, { meta }), call("slow-video", { prompt: "i" }, { meta })]);
  await untilDone(linkOf(x));
  // The repeat is handed the prior job's link from its state, read without its result.
  const realGet = jobStore.get, realMeta = jobStore.getMeta;
  let gets = 0, metas = 0;
  jobStore.get = (...a) => { gets++; return realGet(...a); };
  jobStore.getMeta = (...a) => { metas++; return realMeta(...a); };
  let z;
  try { z = await call("slow-video", { prompt: "i" }, { meta }); } finally { jobStore.get = realGet; jobStore.getMeta = realMeta; }
  ok(gets === 0 && metas >= 1, `a repeat reads the prior job's state without its result (${metas} state reads, ${gets} whole reads)`);
  ok(runs === n + 1 && near(before - bal(), 0.25) && linkOf(x) && [linkOf(y), linkOf(z)].every((l) => l === linkOf(x)) && /already made with the same idempotency key/.test(texts(z)[0]), "a repeated long call is handed the same link, charged once");
  // An Idempotency-Key HEADER is not this call's key: the call runs and is
  // charged each time, and each answer says so after its own text (the charge
  // line stays where it was), with the tool's own structuredContent unchanged.
  {
    const { IDEMPOTENCY_HEADER_META, idempotencyHeaderNotRead } = await import("../src/mcp-http.js");
    const headers = { "idempotency-key": "hdr-1" };
    const b0 = bal(), n0 = runs;
    const plainAnswer = await call("paid-json", { q: "hdr" });
    const h1 = await call("paid-json", { q: "hdr" }, { headers });
    const h2 = await call("paid-json", { q: "hdr" }, { headers });
    const notice = texts(h1).at(-1);
    ok(runs === n0 + 3 && near(b0 - bal(), 0.09), `a header alone replays nothing: each call runs and is charged (${runs - n0} runs)`);
    ok(/^An Idempotency-Key header came with this request\. Tool calls here do not read that header, so a repeat of this call can be charged again\./.test(notice) && notice === idempotencyHeaderNotRead(BASE) && notice.includes('_meta["org.agent402/idempotency-key"]') && texts(h2).at(-1) === notice, `and each answer says the header was not read and names the _meta key ("${notice.slice(0, 60)}")`);
    ok(!h1.isError && /^Charged \$0\.03/.test(texts(h1).at(-2)) && texts(h1).length === texts(plainAnswer).length + 1 && JSON.stringify(h1.structuredContent) === JSON.stringify(plainAnswer.structuredContent), "the notice is one more text block after the charge line; the tool's answer is unchanged");
    ok(h1._meta?.[IDEMPOTENCY_HEADER_META]?.applied === false && plainAnswer._meta?.[IDEMPOTENCY_HEADER_META] === undefined && !JSON.stringify(plainAnswer).includes("Idempotency-Key header"), "a _meta field says the same; a call sent with no header carries neither");
    const km = { "org.agent402/idempotency-key": "k-with-header" };
    const n1 = runs;
    const k1 = await call("paid-json", { q: "hdr-keyed" }, { headers, meta: km });
    const k2 = await call("paid-json", { q: "hdr-keyed" }, { headers, meta: km });
    await sleep(100);
    ok(runs === n1 + 1 && last(k2) === "Nothing was charged." && /^Charged/.test(last(k1)) && k1._meta?.[IDEMPOTENCY_HEADER_META] === undefined, "with a _meta key of its own the call is replayed as before and nothing is added");
    // A task handle has no content of its own (the wire shows an empty list): it carries the _meta field alone.
    const taskRes = await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t", ...headers }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "slow-report", params: {} }, _meta: CAPS } }) })).json();
    const th = taskRes.result;
    ok(th?.resultType === "task" && (th.content || []).length === 0 && th._meta?.[IDEMPOTENCY_HEADER_META]?.applied === false && !JSON.stringify(th).includes("Idempotency-Key header came"), `a task handle sent with the header gets the _meta field and no text block (${JSON.stringify(th?._meta)})`);
    await waitUntil(async () => (await rpc("tasks/get", { taskId: th.taskId, _meta: CAPS })).status !== "working", { stepMs: 100 });
    const freeRead = await call("x", {}, { name: "credits.balance", headers });
    ok(!freeRead.isError && freeRead._meta?.[IDEMPOTENCY_HEADER_META] === undefined && !JSON.stringify(freeRead).includes("Idempotency-Key header"), "a free tool sent with the header says nothing of it");
  }
  // The first caller leaves while a repeat is being handed the same link: the run goes on.
  const k2 = { meta: { "org.agent402/idempotency-key": "k-2" } };
  before = bal(); n = runs;
  const first = call("slow-video", { prompt: "shared", wait: 700 }, { ...k2, signal: AbortSignal.timeout(60) }).catch(() => null);
  await sleep(35);
  // Its link is still being written when the first caller leaves.
  const second = await call("slow-video", { prompt: "shared", wait: 700 }, { ...k2, headers: { "x-test-late": "400" } });
  await first;
  await untilDone(linkOf(second));
  await sleep(50);
  ok(runs === n + 1 && near(before - bal(), 0.25) && !/cancel/i.test(await (await open(linkOf(second))).text()), "a run whose link another caller holds is not canceled when the first one leaves");
  // A caller who leaves a keyed call before any of its answer: one kept for
  // replay is read again free, and its debt, if one was booked, is void; one past
  // the bound stays owed, and its repeat is told so and runs nothing. A job, or a
  // call with no key, is owed and its repeat is a run of its own.
  // The last row leaves 5 ms in: the connector's read of the big answer is cut
  // mid-body after its headers left, which must still be owed.
  // The model-edge row's bare body is within the inline bound and its stored
  // record (the body with the model header it keeps) is not: the connector
  // reads it with the store's own measure (keptAnswerBytes), so it is owed.
  // A key of white space alone is no key to the route, so nothing is kept under it.
  for (const [slug, params, usd, kept, leaveMs = 200, blank = null] of [["paid-json", { q: "keyed" }, 0.03, true], ["paid-image", { q: "keyed" }, 0.03, "file"], ["paid-big", { q: "keyed" }, 0.03, "gone"], ["slow-video", { prompt: "keyed", wait: 20 }, 0.25, false], ["paid-big", { q: "keyed-early" }, 0.03, "gone", 5], ["paid-model-edge", { q: "keyed" }, 0.03, "gone"], ["paid-json", { q: "blank-key" }, 0.03, false, 200, " \t "]]) {
    const k = { meta: { "org.agent402/idempotency-key": blank ?? `k-left-${slug}-${leaveMs}` } }, b0 = bal(), o0 = owed.length, v0 = voided.length;
    await call(slug, params, { ...k, headers: { "x-test-late": "400" }, signal: AbortSignal.timeout(leaveMs) }).catch(() => null);
    await sleep(1300);
    const again = await call(slug, params, k);
    if (linkOf(again)) await untilDone(linkOf(again));
    await sleep(200);
    const stands = owed.length - o0 - (voided.length - v0);
    ok((kept === "gone" ? again.isError && /answer_not_kept/.test(JSON.stringify(again)) && /"refundOwed\\*":true/.test(JSON.stringify(again)) && !/not charged/.test(JSON.stringify(again)) : !again.isError) && near(b0 - bal(), kept ? usd : 2 * usd) && stands === (kept && kept !== "gone" ? 0 : 1), `${slug}${leaveMs !== 200 ? ` (left at ${leaveMs} ms)` : ""}: a keyed call left early is ${kept === "gone" ? "owed once, and its repeat is told so and runs nothing" : kept ? "read again, charged once and not owed" : "owed, and its repeat charged as a run of its own"} (spent ${Math.round((b0 - bal()) * 1e4) / 1e4}, owed ${owed.length - o0})`);
  }
  const w = await call("slow-video", { prompt: "i" }, { meta, headers: { authorization: "Bearer t2" } });
  ok(linkOf(w) && linkOf(w) !== linkOf(x), "and another grant a run of its own");
  await untilDone(linkOf(w));
}
// ---- who may cancel a run: only the balance that started it ------------------------
// The result link's id is the run's task id. Anyone holding the link reads the
// run (tasks/get, as the page shows it); a cancel with no sign-in, or from a
// grant on another balance, is refused and the run goes on; the starting
// grant's cancel ends it.
{
  const KB = await credits.claim("cs_two");
  GRANTS["Bearer tB"] = { id: "gB", keyId: KB.keyId, capUsd: 20 };
  const rpcAs = async (auth, method, params) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json());
  const before = bal(), beforeB = credits.balance(KB.key).balanceUsd;
  const started = await call("slow-video", { prompt: "cancel-me", wait: 1300 });
  const tid = (linkOf(started) || "").split("/").at(-1);
  ok(/^[0-9a-f]{48}$/.test(tid) && near(before - bal(), 0.25), "a long run is started from the first balance, its price held");
  const anon = await rpcAs(null, "tasks/cancel", { taskId: tid, _meta: CAPS });
  ok(anon.error?.code === -32602 && !anon.result, `a cancel with no sign-in is refused (${JSON.stringify(anon.error || anon.result).slice(0, 120)})`);
  const other = await rpcAs("Bearer tB", "tasks/cancel", { taskId: tid, _meta: CAPS });
  ok(other.error?.code === -32602 && !other.result && !/key|balance/i.test(other.error?.message || ""), `a cancel from a grant on another balance is refused, naming no key or balance (${JSON.stringify(other.error || other.result).slice(0, 120)})`);
  const seen = await rpcAs(null, "tasks/get", { taskId: tid, _meta: CAPS });
  ok(seen.result?.status === "working", `tasks/get stays readable by id with no sign-in, and the run goes on (${seen.result?.status})`);
  ok(near(credits.balance(KB.key).balanceUsd, beforeB), "the other balance is untouched");
  const mine = await rpcAs("Bearer t", "tasks/cancel", { taskId: tid, _meta: CAPS });
  ok(mine.result?.resultType === "complete" && !mine.error, `control: the starting grant's cancel is honored (${JSON.stringify(mine.result || mine.error).slice(0, 120)})`);
  let g;
  await waitUntil(async () => (g = await rpcAs(null, "tasks/get", { taskId: tid, _meta: CAPS })).result?.status !== "working", { stepMs: 50 });
  ok(g.result?.status === "cancelled", `the run is canceled (${g.result?.status})`);
  await sleep(1500); // the run's handler ends; what the cancel does to its price is the task store's rule, unchanged here
}
// ---- a task read is counted under what its request proves ----------------------------
// No paywall stands before tasks/get, so a payer a Payment-Signature header
// names is unverified there. Before: the read's hold was counted under that
// payer (admissionCallerOf), so a made-up payer per poll had a share of its
// own. Now: under the balance key of the sign-in the request carried (verified
// by the sign-in), and its address; never the header's payer. Here the job
// store cannot tell the size (as when its size read fails), so the read takes
// a provisional hold, and the hold opens.
{
  const { jobReadBudget, holdKeysOf } = await import("../src/job-read-budget.js");
  const seen = [];
  const open0 = jobReadBudget.open, prov0 = jobReadBudget.openProvisional;
  jobReadBudget.open = function (hid, who, n) { seen.push(holdKeysOf(who)); return open0.call(this, hid, who, n); };
  jobReadBudget.openProvisional = function (hid, who, n) { seen.push(holdKeysOf(who)); return prov0.call(this, hid, who, n); };
  const size0 = jobStore.resultSizeOf;
  jobStore.resultSizeOf = () => null;
  try {
    const from = `0x${"ab".repeat(20)}`;
    const forged = Buffer.from(JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payload: { authorization: { from } } })).toString("base64");
    const ask = async (auth) => (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "payment-signature": forged, ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tasks/get", params: { taskId: "f".repeat(48), _meta: CAPS } }) })).json();
    const a = await ask("Bearer t");
    const signed = seen.at(-1) || [];
    ok(/not found/i.test(a.error?.message || "") && signed[0] === `credits:${K.keyId}` && signed.some((k) => k.startsWith("ip:")) && !signed.some((k) => k.startsWith("payer:")), `a signed-in tasks/get is counted under its balance's key and its address, never the payer a header names (${signed.join(" ")})`);
    // tasks/cancel needs the task's state, never its answer: it reads the
    // record without its result and opens no hold.
    const realGet = jobStore.get, realMeta = jobStore.getMeta;
    let gets = 0, metas = 0;
    jobStore.get = (...x) => { gets++; return realGet(...x); };
    jobStore.getMeta = (...x) => { metas++; return realMeta(...x); };
    const held0 = seen.length;
    let c;
    try {
      c = await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tasks/cancel", params: { taskId: videoLink.split("/").at(-1), _meta: CAPS } }) })).json();
    } finally { jobStore.get = realGet; jobStore.getMeta = realMeta; }
    ok((c.result || c.error) && gets === 0 && metas >= 1 && seen.length === held0, `a tasks/cancel of a finished task reads its state without its result and holds nothing (${metas} state reads, ${gets} whole reads)`);
    const n = seen.length;
    const b = await ask(null);
    const plain = seen.at(-1) || [];
    ok(/not found/i.test(b.error?.message || "") && seen.length === n + 1 && plain[0]?.startsWith("ip:") && !plain.some((k) => k.startsWith("payer:") || k.startsWith("credits:")), `with no sign-in, its address only (${plain.join(" ")})`);
  } finally { jobReadBudget.open = open0; jobReadBudget.openProvisional = prov0; jobStore.resultSizeOf = size0; }
}
{
  clock = 61 * 60_000;
  const r = await open(videoLink);
  ok(r.status === 410 && /no longer available/.test(await r.text()) && (await open(`${videoLink}/file`)).status !== 200, "the link expires");
}

server.close();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
