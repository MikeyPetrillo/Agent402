// What an app signed in to credits (/mcp/credits, or /mcp with a connector
// grant) reads in a tool description: no sentence that tells a wallet how to
// pay (src/credits-description.js). The wallet connector (/mcp unsigned)
// keeps the catalog's text unchanged.
//
// Three parts:
//  1. the rewrite on named cases, with controls a description that names x402
//     as its subject, or names no payment, is not changed;
//  2. through the real connector: tools/list, catalog.search and catalog.find
//     under a grant carry none of it (descriptions and access), and the same
//     calls with no grant still do;
//  3. every description the catalog serves (/api/pricing on a free-mode boot)
//     is clean after the rewrite, and one with no pay wording is unchanged.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
process.env.AGENT402_MCP_MAX_PER_MIN = "1000000";
process.env.AGENT402_MCP_MAX_PER_HOUR = "1000000";
process.env.AGENT402_MCP_REQ_PER_MIN = "1000000";
process.env.AGENT402_MCP_REQ_PER_HOUR = "1000000";

import express from "express";
import { creditsDescription, CREDITS_PAY_WORDING, X402_SUBJECT } from "../src/credits-description.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- 1. the rewrite ---------------------------------------------------------------
const CASES = [
  ["Transcribe audio to text. No API key needed; pay per call via x402. Max 4 minutes of audio.", "Transcribe audio to text. No API key needed. Max 4 minutes of audio."],
  ["Speech. No API key needed; pay per call over x402 or MPP.", "Speech. No API key needed."],
  ["Security audit skill pack: one x402 payment runs 7 underlying tools (dns, tls-cert); partial-success per step.", "Security audit skill pack: one call runs 7 underlying tools (dns, tls-cert); partial-success per step."],
  ["Text-to-video over x402: one clip. A failed or timed-out generation is not charged on x402.", "Text-to-video: one clip. A failed or timed-out generation is not charged."],
  ["Point a Google GenAI SDK at this gateway and pay per request with USDC, no account. Same models.", "Point a Google GenAI SDK at this gateway, no account. Same models."],
  ["A report. Payable in USDC (x402/MPP) or by card over MPP (card charges start at $0.50). Not cached.", "A report. Not cached."],
  ["Your history. Requires an EIP-3009 payment (USDC on Base, Polygon, or Arbitrum One).", "Your history."],
  ["A failed step answers an error and is not charged on x402, card and credits.", "A failed step answers an error and is not charged."],
];
for (const [i, [from, to]] of CASES.entries()) {
  const got = creditsDescription(from);
  ok(got === to && !CREDITS_PAY_WORDING.test(got), `case ${i + 1}: "${got}"`);
  ok(CREDITS_PAY_WORDING.test(from) || /one x402 payment|over x402|via x402/.test(from), `case ${i + 1}: the catalog text is read as pay wording before the rewrite`);
}
const CONTROLS = [
  "Grade any x402 seller's payment-security posture from the outside - a read-only black-box check.",
  "Current weather for any place on Earth. Weather data by Open-Meteo.com (CC BY 4.0).",
  "Read the USDC balance of any address on Base.",
];
for (const c of CONTROLS) ok(creditsDescription(c) === c, `control unchanged: "${c.slice(0, 60)}"`);

// ---- 2. through the connector -----------------------------------------------------
const { mountMcp } = await import("../src/mcp-http.js");
const PAY = "No API key needed; pay per call via x402.";
const def = (slug, description, extra = {}) => ({
  route: `POST /api/${slug}`, slug, name: slug, category: "test", price: "$0.02", description, tags: [slug, "audio"],
  discovery: { inputSchema: { properties: { url: { type: "string" } } }, input: { url: "https://x.example/a" }, output: { example: { text: "x" } } },
  handler: async () => ({ text: "x" }), ...extra,
});
const CATALOG = Object.fromEntries([
  def("transcribe", `Transcribe audio to text. ${PAY} Max 4 minutes of audio.`), // a flagship (audio.transcribe)
  def("skill-audio-pack", "Audio pack skill: one x402 payment runs 3 underlying tools (transcribe, media-info, audio-convert); partial-success per step."),
  def("my-audio-usage", "Your own audio purchase history. Requires an EIP-3009 payment (USDC on Base).", { identityBound: true }),
  def("audio-x402-audit", "Grade any x402 seller's audio payment-security posture from the outside."),
].map((d) => [d.route, d]));
const app = express();
const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
const port = server.address().port;
app.use(express.json());
app.use("/mcp", (req, _res, next) => { req.mcpCreditsGrant = req.headers.authorization === "Bearer t" ? { id: "g1", keyId: "k1", capUsd: 5 } : null; next(); });
mountMcp(app, CATALOG, { baseUrl: "https://agent402.tools", isComputePayable: () => false, creditsLoopback: async () => ({ status: 200, json: {} }), creditsAccountOf: async () => null });
let id = 0;
const rpc = async (method, params, auth) => (await (await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(auth ? { authorization: auth } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) })).json()).result;
const served = async (auth) => {
  const list = (await rpc("tools/list", {}, auth)).tools;
  const search = (await rpc("tools/call", { name: "catalog.search", arguments: { query: "audio" } }, auth)).structuredContent;
  const find = (await rpc("tools/call", { name: "catalog.find", arguments: { task: "transcribe audio" } }, auth)).structuredContent;
  return { list, search, find };
};
const WIRE_ACCESS = /USDC via x402|wallet required/;
{
  const signed = await served("Bearer t");
  const texts = [...signed.list.map((t) => t.description), ...signed.search.results.map((r) => r.description), ...signed.find.results.map((r) => r.description)];
  ok(signed.search.results.length >= 3 && signed.find.results.length >= 1, `a signed-in search and find answer rows (${signed.search.results.length}, ${signed.find.results.length})`);
  ok(texts.every((t) => !CREDITS_PAY_WORDING.test(t)), "signed in: no listed tool or search or find row tells a wallet how to pay");
  ok(![...signed.search.results, ...signed.find.results].some((r) => WIRE_ACCESS.test(r.access)), "signed in: no row's access names a wallet wire");
  ok(signed.search.results.find((r) => r.slug === "my-audio-usage")?.access === "not payable from credits", "signed in: a tool credits cannot pay says so, with no wire");
  ok(/one call runs 3 underlying tools/.test(signed.search.results.find((r) => r.slug === "skill-audio-pack")?.description), "signed in: a pack keeps what it runs");
  ok(/x402 seller's audio payment-security posture/.test(signed.search.results.find((r) => r.slug === "audio-x402-audit")?.description), "signed in: a tool about x402 keeps its own words");
  ok(/Max 4 minutes of audio/.test(signed.list.find((t) => t.name === "audio.transcribe")?.description), "signed in: the listed flagship keeps what it does");
  const anon = await served(null);
  ok(anon.list.find((t) => t.name === "audio.transcribe")?.description.includes(PAY), "no sign-in: the wallet connector's listing keeps the catalog's pay sentence");
  ok(anon.search.results.some((r) => r.description.includes("one x402 payment")) && anon.search.results.some((r) => WIRE_ACCESS.test(r.access)), "no sign-in: catalog.search keeps the catalog's text and the wallet access");
}
server.close();

// ---- 3. every description the catalog serves ----------------------------------------
{
  const srv = await bootServer({ env: { FREE_MODE: "true" }, stores: "credits-description" });
  try {
    const endpoints = (await (await fetch(`${srv.url}/api/pricing`)).json()).endpoints || [];
    // The wallet phrases a signed-in app must never read, named, and the
    // general pay wording, outside a sentence whose subject is x402 itself.
    const WALLET_PHRASES = [/Pay the quote (?:over x402 )?exact/i, /an upto \(Permit2\) buyer settles/i, /per (?:call|request|image|picture) in USDC/i, /upto and credits payments cover/i, /a Tempo push payment is final/i, /except a Tempo transfer (?:you send|sent) before the call/i, /\bon x402\b/i, /\bx402 upto\b/i];
    const sentencesOf = (t) => String(t).split(/(?<=[.!?])\s+(?=[A-Z("'`$])/);
    const left = [], changedClean = [];
    let changed = 0;
    const out = new Map();
    for (const e of endpoints) {
      const o = creditsDescription(e.description);
      out.set(e.slug, o);
      const offending = sentencesOf(o).filter((x) => !X402_SUBJECT.test(x) && (CREDITS_PAY_WORDING.test(x) || WALLET_PHRASES.some((r) => r.test(x)) || /other rails keep the quote/.test(x)));
      if (offending.length) left.push(`${e.slug}: ${offending[0].slice(0, 80)}`);
      if (o !== e.description) changed++;
      if (o !== e.description && !/pay|x402|USDC|MPP|EIP-?3009|EVM|\bupto\b|Tempo|Permit2|settle/i.test(e.description)) changedClean.push(e.slug);
    }
    ok(endpoints.length > 400, `the catalog is read (${endpoints.length} descriptions)`);
    ok(left.length === 0, `no catalog description keeps a wallet phrase or pay wording after the rewrite (${left.slice(0, 6).join(" | ")})`);
    ok(changed > 50, `the rewrite reaches the descriptions that carry it (${changed})`);
    ok(changedClean.length === 0, `a description with no pay wording is unchanged (${changedClean.slice(0, 8).join(", ")})`);
    // Sentences rewritten, never dropped: each keeps what it says about the tool.
    const has = (slug, re) => (out.has(slug) ? re.test(out.get(slug)) : true);
    const KEEP = [
      ["policy-finder", /Priced per page read \([^)]*\), paid from credits; a rendered page adds/], ["policy-finder", /robots\.txt is honored/], ["policy-finder", /notReached lists each page not read and why/],
      ["site-crawl-large", /credits are debited for the pages requested/], ["site-crawl-large", /Takes up to 3 minutes to answer[^.]*\(credits are debited only on a delivered result\)/], ["site-crawl-large", /A paid call with neither header is answered 400/],
      ["onchain-sql", /on credits only the days read are debited/], ["multi-search", /a call where every query fails is not charged\./],
      ["v1-chat-metered", /Credits are debited actual usage\./], ["v1-chat-metered-responses", /credits are debited actual usage/], ["image-describe", /credits cover only the images answered/],
      ["v1-chat-nano", /\$0\.003 per call,/], ["v1-chat-grounded", /\$0\.03 per call, no API key/], ["video-join", /Credits are debited only when the joined video is answered/],
      ["receipt-verify", /use x402-verify/], ["x402-audit", /Five Attacks on x402/], ["transfer-authorization", /transferWithAuthorization typed data/],
    ];
    const lost = KEEP.filter(([slug, re]) => !has(slug, re)).map(([slug, re]) => `${slug} ${re}`);
    ok(lost.length === 0, `each named sentence is kept, rewritten for credits (${lost.join(" | ") || "all kept"})`);
  } finally { await srv.stop(); }
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
