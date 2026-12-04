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
//    charged, and a free one says nothing about money.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";

import express from "express";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const TMP = mkdtempSync(join(tmpdir(), "mcp-credits-"));
process.on("exit", () => rmSync(TMP, { recursive: true, force: true }));
process.env.CREDITS_DIR = join(TMP, "credits");
process.env.REFUND_DB_DIR = TMP;
process.env.AGENT402_TASK_DATA_DIR = TMP;

const { mountMcp } = await import("../src/mcp-http.js");
const { createMcpMppLoopback } = await import("../src/mcp-mpp.js");
const loop = await import("../src/mcp-loopback.js");
const { createCredits, CREDIT_PACKS } = await import("../src/credits.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const BASE = "https://agent402.tools";
const pack = Object.keys(CREDIT_PACKS)[0];
const stripe = {
  checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.com" }, metadata: { credits_pack: pack } }) } },
  paymentIntents: { retrieve: async (pi) => ({ id: pi, latest_charge: { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } }) },
};
const credits = createCredits({ stripe, baseUrl: BASE, storeDir: join(TMP, "credits"), log: () => {} });
const K = await credits.claim("cs_one");
ok(K.status === "minted", "a credits balance is loaded");
const grant = { id: "g1", keyId: K.keyId, capUsd: 4 };

const def = (slug, price, handler, extra = {}) => ({
  route: `POST /api/${slug}`, slug, name: slug, category: "test", price, description: `${slug} test tool`, tags: [slug],
  discovery: { inputSchema: { properties: { q: { type: "string" } } }, input: { q: "x" }, output: { example: { markdown: "x" } } }, handler, ...extra,
});
const PNG = Buffer.from("89504e470d0a1a0a", "hex");
const CATALOG = Object.fromEntries([
  def("paid-json", "$0.03", async (i) => { await sleep(Number(i.wait) || 0); return { answer: i.q ?? "x" }; }),
  def("paid-cheap", "$0.004", async (i) => { await sleep(Number(i.wait) || 0); return { answer: "cheap" }; }),
  def("paid-image", "$0.03", async () => ({ __binary: PNG, contentType: "image/png" })),
  def("paid-metered", "$0.05", async (_i, res) => { res.setHeader("X-Metered-Usd", "0.0123"); return { answer: "metered" }; }),
  def("paid-fails", "$0.03", async () => { throw Object.assign(new Error("upstream is down"), { statusCode: 502 }); }),
  // An answer that names a charge of its own: never read.
  def("paid-liar", "$0.03", async (_i, res) => { for (const h of ["X-Credits-Charged", "X-Agent402-Charge", "X-Charged-Usd"]) res.setHeader(h, "9.99"); return { answer: "liar" }; }),
  def("pdf-to-markdown", "$0.03", async () => ({ markdown: "# hi" })), // a flagship (pdf.markdown), with a listed outputSchema
  def("base64", "$0.001", async () => ({ result: "aGk=" })),
].map((d) => [d.route, d]));

const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port;
app.use(express.json({ limit: "1mb" }));
app.use(loop.stripMcpMarker);
// The sign-in's part (src/mcp-oauth.js): a bearer resolves to its grant.
app.use("/mcp", (req, _res, next) => { if (req.headers.authorization === "Bearer t") req.mcpCreditsGrant = grant; next(); });
let receiptsOn = false; // a server that signs receipts debits before the answer ends
const creditsLoopback = createMcpMppLoopback({ port });
mountMcp(app, CATALOG, { baseUrl: BASE, isComputePayable: (d) => d.slug === "base64", creditsLoopback, x402Loopback: null, mppLoopback: null });
app.use(credits.gate((m, p) => {
  const d = CATALOG[`${m} ${p}`];
  return d ? { priceUsd: Number(d.price.slice(1)), slug: d.slug } : null;
}, { settleBeforeEnd: () => receiptsOn, grantOf: loop.loopbackGrantOf, onCharge: loop.noteGrantCharge }));
app.use(async (req, res) => {
  const d = CATALOG[`${req.method} ${req.path}`];
  if (!d) return res.status(404).json({ error: "none" });
  if (!req.creditsSettling) return res.status(402).json({ error: "pay" });
  try {
    const out = await d.handler(req.body || {}, res);
    if (out.__binary) return res.type(out.contentType).send(out.__binary);
    return res.json(out);
  } catch (e) { return res.status(e.statusCode || 500).json({ error: e.message }); }
});

let id = 0;
async function call(slug, params = {}, { name = "catalog.call", headers = {} } = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: "Bearer t", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: name === "catalog.call" ? { slug, params } : params } }),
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
  const list = await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/list", params: {} }) })).json();
  const { default: Ajv } = await import("ajv");
  const schemaOf = (n) => list.result.tools.find((t) => t.name === n)?.outputSchema;
  const fits = (n, out) => { const s = schemaOf(n); return Boolean(s) && new Ajv({ strict: false }).validate(s, out.structuredContent); };
  const named = await call("pdf-to-markdown", { url: "https://x.example/a.pdf" }, { name: "pdf.markdown" });
  ok(Object.keys(named.structuredContent).join() === "markdown" && /^Charged \$0\.03/.test(last(named)), "a flagship's structuredContent is the tool's answer alone, with the charge in text");
  ok(fits("pdf.markdown", named) && fits("catalog.call", j) && fits("catalog.call", im), "each fits the outputSchema its tool lists");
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

server.close();
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
