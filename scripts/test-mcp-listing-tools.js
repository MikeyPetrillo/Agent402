#!/usr/bin/env node
// The listing scripts and the hosted connector's MCP tool listings
// (scripts/lib/mcp-listings.js): refresh-bazaar.js MODE=mcp, bazaar-presence.js,
// bazaar-validate.js --mcp and keepalive-plan.js mcp.
//
//   node scripts/test-mcp-listing-tools.js
//
// Offline. The pure halves run on fixtures; the dry run is the script itself
// against a stub catalog on port 0; the buy is the script itself against the
// REAL server booted in paid mode (Base) with a stub facilitator that records
// every /verify and /settle and settles nothing on a chain, signed with a
// throwaway key.
//   - the script's list of MCP tool listings is the server's own;
//   - a feed row at /mcp#<tool> is read as that tool's listing, and stale mode
//     never reads it as a stale route;
//   - an explicit slug list buys exactly the listed slugs: any other slug
//     refuses the whole run before anything is asked or signed;
//   - the dry run prints each listing's list price and the total, and sends
//     nothing to the connector;
//   - an offer that is not the tool's MCP listing offer is never signed;
//   - a listing is bought once: one verify, one settle, on the resource /mcp
//     with an MCP extension; a settle that fails is not sent again;
//   - a boot with no x402 on the connector buys nothing and fails validation;
//   - the presence check finds the listings, pages on one that was listed and
//     left, never on one not yet listed, and never buys one;
//   - the plan lists them, refuses over its cap, and the burner low-water
//     figure covers the pass;
//   - the workflow buys only an explicit list, the scheduled run only behind
//     its switch.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { createServer } from "node:http";
import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { generatePrivateKey } from "viem/accounts";
import { load } from "js-yaml";
import { bootServer } from "./lib/boot-server.js";
import {
  MCP_LISTING_TOOLS, RETIRED_MCP_LISTING_TOOLS, mcpListingRoutes, selectMcpListings, mcpOfferProblems, mcpToolOfResource, isMcpFeedRow, mcpListingKey, usdText,
  mcpListingSlugsOf, mcpSignableOffer, publishedPayTo, MCP_OFFER_MAX_VALIDITY_SECONDS,
} from "./lib/mcp-listings.js";
import { buyMcpListing, askMcpOffer, signedPaymentProblems, X402_PAYMENT_META, X402_PAYMENT_RESPONSE_META } from "./lib/mcp-x402-client.js";
import { staleCandidates, buyMcpListings, buildPayClient, signedSpendBudget } from "./refresh-bazaar.js";
import { decide, issueBody, mcpIssueBody, ISSUE_TITLE, MCP_ISSUE_TITLE, issueListedKeys, logLines, listingKeyOnHost, mcpCatalogRows, readListing, run as runPresence } from "./bazaar-presence.js";
import { run as planRun, mcpPassRoutes, presenceCheckMicros, repeatUseCheckMicros, buyerJourneyMicros } from "./keepalive-plan.js";
import { aboveCeilingRoutes, passMicros, burnerLowWaterUsd, microsToUsd, MCP_PASSES_PER_DAY, MCP_PASS_MAX_GAP_HOURS, cronMaxGapHours, cronStartsPerDay } from "./lib/keepalive-plan.js";
import { runMcpValidation, mcpListingOfferProblems } from "./bazaar-validate.js";
import { decide as decideIssue, issueBody as issueOf, recordedSlugs } from "./mcp-listings-issue.js";

const { MCP_X402_SLUGS, MCP_X402_TRANSPORT } = await import("../src/mcp-x402-routes.js");
const { FLAGSHIP_MCP_NAMES } = await import("../src/mcp-flagship.js");
const bazaar = await import("@x402/extensions/bazaar");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const ROOT = fileURLToPath(new URL("../", import.meta.url));
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const ORIGIN = "https://agent402.tools";
const SIX = "pdf-to-markdown,us-macro-series,weather-current,stock-quote,render,memory-read";

// ---- the list is the server's ------------------------------------------------------
{
  const server = Object.fromEntries(MCP_X402_SLUGS.map((s) => [s, FLAGSHIP_MCP_NAMES[s]]));
  ok(JSON.stringify(server) === JSON.stringify(MCP_LISTING_TOOLS) && Object.keys(MCP_LISTING_TOOLS).length === 6, `the scripts' MCP tool listings are the server's twins, in order (${Object.values(MCP_LISTING_TOOLS).join(", ")})`);
  ok(Object.keys(MCP_LISTING_TOOLS).join(",") === SIX && MCP_X402_TRANSPORT === "streamable-http", "the six fixed-price flagship tools, over streamable-http");
}

// ---- fixtures ----------------------------------------------------------------------
const PRICES = { "pdf-to-markdown": "$0.010", "us-macro-series": "$0.010", "weather-current": "$0.080", "stock-quote": "$0.001", render: "$0.010", "memory-read": "$0.001" };
const PATHS = { "pdf-to-markdown": ["POST", "/api/pdf-to-markdown"], "us-macro-series": ["GET", "/api/us-macro-series"], "weather-current": ["GET", "/api/weather-current"], "stock-quote": ["GET", "/api/stock-quote"], render: ["POST", "/api/render"], "memory-read": ["GET", "/api/memory"] };
const PRICING = {
  endpoints: [
    ...Object.keys(PRICES).map((slug) => ({ slug, method: PATHS[slug][0], path: PATHS[slug][1], price: PRICES[slug] })),
    { slug: "hash", method: "POST", path: "/api/hash", price: "$0.001", computePayable: true },
    { slug: "memory-write", method: "POST", path: "/api/memory", price: "$0.002" },
    { slug: "report", method: "POST", path: "/api/report", price: "$0.85" },
  ],
};
const SPEC = { paths: Object.fromEntries(Object.values(PATHS).map(([m, p]) => [p, { [m.toLowerCase()]: { parameters: [{ name: "q", example: "x402" }] } }])) };
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const PAY_TO = "0x000000000000000000000000000000000000dEaD";
const OTHER = "0x00000000000000000000000000000000000000A1";
const offerFor = (toolName, micros, over = {}) => ({
  x402Version: 2, error: "Payment required",
  resource: { url: `${ORIGIN}/mcp`, description: toolName, mimeType: "application/json" },
  accepts: [{ scheme: "exact", network: "eip155:8453", amount: String(micros), asset: USDC, payTo: "0x000000000000000000000000000000000000dEaD", maxTimeoutSeconds: 60, extra: { name: "USD Coin", version: "2" } }],
  extensions: bazaar.declareDiscoveryExtension({ toolName, transport: "streamable-http", inputSchema: { type: "object", properties: { q: { type: "string" } } }, example: { q: "x402" } }),
  ...over,
});

// ---- feed rows ---------------------------------------------------------------------
{
  ok(mcpToolOfResource(`${ORIGIN}/mcp#pdf.markdown`, "agent402.tools") === "pdf.markdown" && mcpListingKey("pdf.markdown") === "/mcp#pdf.markdown", "a feed resource /mcp#pdf.markdown on our host is the pdf.markdown listing");
  ok(mcpToolOfResource(`${ORIGIN}/mcp`, "agent402.tools") === null && mcpToolOfResource("https://other.example/mcp#pdf.markdown", "agent402.tools") === null
    && mcpToolOfResource(`${ORIGIN}/api/search#pdf.markdown`, "agent402.tools") === null && mcpToolOfResource(`${ORIGIN}/mcp#a b\n`, "agent402.tools") === null && mcpToolOfResource("not a url", "agent402.tools") === null,
    "no fragment, another host, another path, or a fragment that is no tool name is not a listing of ours");
  ok(listingKeyOnHost(`${ORIGIN}/mcp#macro.series`, "agent402.tools") === "/mcp#macro.series" && listingKeyOnHost(`${ORIGIN}/api/hash`, "agent402.tools") === "/api/hash" && listingKeyOnHost("https://x.example/api/hash", "agent402.tools") === null,
    "the presence check keys an MCP listing by /mcp#<tool> and a route by its path");
  const rows = [{ resource: `${ORIGIN}/mcp#pdf.markdown`, type: "mcp", serviceName: "Web search" }, { resource: `${ORIGIN}/mcp`, serviceName: "x" }, { resource: `${ORIGIN}/api/hash`, type: "http", serviceName: "Hash" }];
  ok(isMcpFeedRow(rows[0]) && isMcpFeedRow(rows[1]) && !isMcpFeedRow(rows[2]) && !isMcpFeedRow(null), "a row of type mcp, or on the connector's path, is an MCP row");
  ok(staleCandidates(rows).length === 1 && staleCandidates(rows)[0].resource.endsWith("/api/hash"), "stale mode reads no MCP row as a route whose name drifted");
}

// ---- selection: the listed slugs and nothing else ------------------------------------
{
  const all = selectMcpListings(PRICING, SIX.split(","));
  ok(all.refused.length === 0 && all.routes.map((r) => r.toolName).join(",") === "pdf.markdown,macro.series,weather.current,market.quote,browser.render,memory.read", "the six slugs select the six listings");
  ok(passMicros(all.routes) === 112000 && usdText(112000) === "$0.112" && usdText(1000) === "$0.001" && usdText(80000) === "$0.080" && usdText(2500000) === "$2.500" && usdText(1234) === "$0.001234",
    `their list prices sum in micro-USD and print as the catalog prints them (${usdText(passMicros(all.routes))})`);
  const extra = selectMcpListings(PRICING, ["pdf-to-markdown", "hash", "memory-write", "nope", "report"]);
  ok(extra.routes.length === 1 && extra.refused.map((r) => r.slug).join(",") === "hash,memory-write,nope,report" && extra.refused.every((r) => r.why === "not an MCP tool listing"),
    "a slug that is not an MCP tool listing (a free tool, a writer, an unknown, a report) is refused by name");
  ok(selectMcpListings(PRICING, ["pdf-to-markdown", "pdf-to-markdown", " pdf-to-markdown "]).routes.length === 1, "a slug named twice is bought once");
  ok(selectMcpListings({ endpoints: PRICING.endpoints.filter((e) => e.slug !== "render") }, ["render"]).refused[0]?.why === "not in the live catalog", "a listing the catalog does not carry is refused");
  const quoted = { endpoints: PRICING.endpoints.map((e) => (e.slug === "weather-current" ? { ...e, quoted: true } : e.slug === "render" ? { ...e, price: "free" } : e)) };
  const q = selectMcpListings(quoted, ["weather-current", "render"]);
  ok(q.routes.length === 0 && /exempt kind \(quoted\)/.test(q.refused[0].why) && q.refused[1].why === "unpriced", "the exempt kinds stand for an MCP listing too, and an unpriced one is refused");
  ok(mcpListingRoutes(PRICING).length === 6 && mcpListingRoutes({}).length === 0 && selectMcpListings(PRICING, []).routes.length === 0, "no slugs, no listings");
}

// ---- the offer check ---------------------------------------------------------------
{
  const good = offerFor("pdf.markdown", 10000);
  const args = { toolName: "pdf.markdown", origin: ORIGIN, micros: 10000, payTo: PAY_TO };
  ok(mcpOfferProblems(good, args).length === 0, "the tool's MCP listing offer at the list price has no problem");
  const bad = (over, re, label) => { const p = mcpOfferProblems({ ...good, ...over }, args); ok(p.some((x) => re.test(x)), `${label} (${p.join("; ").slice(0, 110)})`); };
  bad({ resource: { url: `${ORIGIN}/api/search` } }, /resource is/, "an offer naming the HTTP route is refused");
  bad({ extensions: offerFor("macro.series", 10000).extensions }, /toolName is "macro\.series"/, "another tool's extension is refused");
  bad({ extensions: bazaar.declareDiscoveryExtension({ method: "GET", input: { q: "x" } }) }, /type is/, "an HTTP discovery extension is refused");
  bad({ extensions: {} }, /no bazaar discovery extension/, "an offer with no discovery extension is refused");
  // The Bazaar indexes an MCP tool by calling it with the example as its arguments: none, or an empty one, is not indexed.
  const exampleOf = (example) => bazaar.declareDiscoveryExtension({ toolName: "pdf.markdown", transport: "streamable-http", inputSchema: { type: "object", properties: { q: { type: "string" } } }, ...(example !== undefined ? { example } : {}) });
  bad({ extensions: exampleOf({}) }, /example holds no argument/, "an offer whose example holds no argument is refused (a buy would not list it)");
  bad({ extensions: exampleOf(undefined) }, /example is not an object/, "an offer with no example is refused");
  bad({ accepts: [{ ...good.accepts[0], amount: "10001" }] }, /list price/, "a Base accept asking another amount is refused");
  bad({ accepts: [{ ...good.accepts[0], network: "eip155:10" }] }, /no exact accept on eip155:8453/, "an offer with no Base accept is refused");
  bad({ x402Version: 1 }, /x402Version/, "a v1 offer is refused");
  // What a signature would authorize: where it pays, for how long, and that there is one accept to sign.
  bad({ accepts: [{ ...good.accepts[0], payTo: OTHER }] }, /published receiving address/, "an offer at the list price paying ANOTHER address is refused");
  bad({ accepts: [{ ...good.accepts[0], payTo: undefined }] }, /published receiving address/, "an offer with no payTo is refused");
  bad({ accepts: [{ ...good.accepts[0], maxTimeoutSeconds: 10 * 365 * 86400 }] }, /validity window/, "an offer asking a ten-year validity window is refused");
  bad({ accepts: [{ ...good.accepts[0], maxTimeoutSeconds: MCP_OFFER_MAX_VALIDITY_SECONDS + 1 }] }, /validity window/, "one second past the bounded window is refused");
  bad({ accepts: [{ ...good.accepts[0], maxTimeoutSeconds: undefined }] }, /validity window/, "an offer with no validity window is refused");
  bad({ accepts: [good.accepts[0], { ...good.accepts[0], payTo: OTHER }] }, /2 exact USDC accepts .* not exactly one/, "two exact USDC accepts on Base are refused: the signer could pick either");
  bad({ accepts: [{ ...good.accepts[0], asset: OTHER }] }, /no exact accept on eip155:8453/, "a Base accept in another asset is refused");
  ok(mcpOfferProblems({ ...good, accepts: [{ ...good.accepts[0], maxTimeoutSeconds: MCP_OFFER_MAX_VALIDITY_SECONDS }] }, args).length === 0 && mcpOfferProblems({ ...good, accepts: [{ ...good.accepts[0], payTo: PAY_TO.toLowerCase() }] }, args).length === 0, "the bound itself and another letter case of the address pass");
  // Other ways to pay on Base ride beside the plain accept (Permit2, a batched authorization with a week-long window): never the ones signed.
  const beside = { ...good, accepts: [{ ...good.accepts[0], scheme: "upto", extra: { assetTransferMethod: "permit2" } }, good.accepts[0], { ...good.accepts[0], maxTimeoutSeconds: 604900, extra: { name: "GatewayWalletBatched", version: "1", verifyingContract: OTHER } }, { ...good.accepts[0], network: "eip155:10" }] };
  // The Permit2 marker alone (exact, Base, USDC, the same pay-to and window) keeps an accept out.
  const permit2 = { ...good.accepts[0], extra: { ...good.accepts[0].extra, assetTransferMethod: "permit2" } };
  const marked = mcpSignableOffer({ ...good, accepts: [permit2, good.accepts[0]] });
  ok(marked?.accepts.length === 1 && marked.accepts[0] === good.accepts[0] && mcpSignableOffer({ ...good, accepts: [permit2] }) === null && mcpOfferProblems({ ...good, accepts: [permit2, good.accepts[0]] }, args).length === 0,
    "an exact USDC accept on Base marked Permit2 is never the one signed, and beside the plain accept the offer still passes");
  const eip3009 = { ...good.accepts[0], extra: { ...good.accepts[0].extra, assetTransferMethod: "eip3009" } };
  ok(mcpSignableOffer({ ...good, accepts: [eip3009] })?.accepts[0] === eip3009, "control: the same accept marked eip3009 is the one signed");
  const signable = mcpSignableOffer(beside);
  ok(mcpOfferProblems(beside, args).length === 0 && signable?.accepts.length === 1 && signable.accepts[0] === good.accepts[0] && signable.resource === beside.resource && mcpSignableOffer({ ...good, accepts: [] }) === null,
    "beside other Base accepts the plain one is checked, and it alone is handed to the signer");
  ok(publishedPayTo({ payment: { x402: { payTo: PAY_TO } } }) === PAY_TO && publishedPayTo({ payment: { x402: { payTo: "0x12" } } }) === null && publishedPayTo({}) === null && publishedPayTo(null) === null, "the published receiving address is read from the service manifest, or is none");
  const sse = JSON.parse(JSON.stringify(good)); sse.extensions.bazaar.info.input.transport = "sse";
  ok(mcpOfferProblems(sse, args).some((x) => /transport/.test(x)), "another transport is refused");
  const noSchema = JSON.parse(JSON.stringify(good)); delete noSchema.extensions.bazaar.info.input.inputSchema;
  ok(mcpOfferProblems(noSchema, args).some((x) => /inputSchema/.test(x)), "a missing input schema is refused");
  ok(mcpOfferProblems(null, args)[0] === "no PaymentRequired object" && mcpOfferProblems(good, { ...args, origin: "http://127.0.0.1:1" }).length === 1, "no offer, or another origin, is refused");
  const validators = { validateDiscoveryExtension: bazaar.validateDiscoveryExtension, validateDiscoveryExtensionSpec: bazaar.validateDiscoveryExtensionSpec };
  ok(mcpListingOfferProblems(good, args, validators).length === 0, "the validation adds the protocol's validators and passes the good offer");
  const drift = JSON.parse(JSON.stringify(good)); drift.extensions.bazaar.info.input.toolName = 7;
  ok(mcpListingOfferProblems(drift, args, validators).some((x) => /^validateDiscoveryExtension/.test(x)), "an extension the protocol's validator refuses is named by that validator");
}

// ---- one buy, in memory: never sign a wrong offer, never send twice --------------------
{
  const route = { slug: "pdf-to-markdown", toolName: "pdf.markdown", micros: 10000 };
  const mk = (answers) => { const calls = []; return { calls, callTool: async (name, args, meta) => { calls.push({ name, meta }); const a = answers[calls.length - 1]; if (a instanceof Error) throw a; return a; } }; };
  // The connector's ask: the offer as JSON in the first text block, no structuredContent.
  const ask = (offer) => ({ isError: true, content: [{ type: "text", text: JSON.stringify(offer) }, { type: "text", text: "This tool requires payment." }] });
  ok((await askMcpOffer(async () => ask(offerFor("pdf.markdown", 10000)), "pdf.markdown", {})).offer?.accepts?.length === 1 && (await askMcpOffer(async () => ({ isError: true, structuredContent: offerFor("pdf.markdown", 10000), content: [] }), "pdf.markdown", {})).offer?.x402Version === 2,
    "the offer is read from the first text block, and from structuredContent where a server sends it");
  let signed = 0, lastSigned = null;
  const authFor = (over = {}) => ({ x402Version: 2, payload: { signature: "0x00", authorization: { to: PAY_TO, value: "10000", validAfter: "0", validBefore: String(Math.floor(Date.now() / 1000) + 60), ...over } } });
  const signPayment = async (offer) => { signed++; lastSigned = offer; return authFor(); };
  // Every buy below is held to the published receiving address.
  const buy1 = (o) => buyMcpListing({ payTo: PAY_TO, ...o });
  const paidOk = { content: [{ type: "text", text: "{}" }], _meta: { [X402_PAYMENT_RESPONSE_META]: { success: true, transaction: "0x1" } } };

  let c = mk([ask(offerFor("pdf.markdown", 10000)), paidOk]);
  let r = await buy1({ ...c, signPayment, route, args: { q: "x" }, origin: ORIGIN });
  ok(r.ok && signed === 1 && c.calls.length === 2 && !c.calls[0].meta && c.calls[1].meta?.[X402_PAYMENT_META]?.payload?.signature === "0x00", "a buy is one unpaid ask, one signature, one paid call carrying the payment in _meta");

  signed = 0; c = mk([ask(offerFor("pdf.markdown", 10000, { resource: { url: `${ORIGIN}/api/search` } })), paidOk]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && !r.signed && signed === 0 && c.calls.length === 1 && /not this tool's MCP listing offer/.test(r.why), `the HTTP route's offer (a build without the twins) is never signed (${String(r.why).slice(0, 90)})`);

  signed = 0; c = mk([ask(offerFor("pdf.markdown", 20000)), paidOk]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && signed === 0 && c.calls.length === 1, "an offer above the list price is never signed");

  signed = 0; c = mk([{ content: [{ type: "text", text: "served free" }] }]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && signed === 0 && /without asking for a payment/.test(r.why), "a tool that answers without a payment is not a buy");

  signed = 0; c = mk([{ isError: true, content: [{ type: "text", text: "wallet required: run the npm package" }] }]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && signed === 0 && /no x402 offer/.test(r.why), "a refusal with no x402 offer (no paywall on the connector) is not a buy");

  signed = 0; c = mk([ask(offerFor("pdf.markdown", 10000)), new Error("timeout")]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && r.sent && signed === 1 && c.calls.length === 2 && /not sent again/.test(r.why), "a paid call that does not answer is reported and never sent again");

  signed = 0; c = mk([ask(offerFor("pdf.markdown", 10000)), { isError: true, content: [{ type: "text", text: "settlement failed" }], _meta: { [X402_PAYMENT_RESPONSE_META]: { success: false } } }]);
  r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && r.sent && signed === 1 && c.calls.length === 2 && /did not settle/.test(r.why), "a settle that fails is reported and never sent again");

  signed = 0; c = mk([ask(offerFor("pdf.markdown", 10000)), paidOk]);
  r = await buy1({ ...c, signPayment: async () => { throw new Error("selected accept refused: over the cap"); }, route, origin: ORIGIN });
  ok(!r.ok && !r.sent && c.calls.length === 1 && /no payment was signed/.test(r.why), "a signature the cap refuses sends nothing");

  // Where the money goes and for how long: never signed otherwise.
  for (const [over, label] of [
    [{ payTo: OTHER }, "an offer at the list price to another address"],
    [{ maxTimeoutSeconds: 10 * 365 * 86400 }, "an offer with a ten-year validity window"],
  ]) {
    const o = offerFor("pdf.markdown", 10000); o.accepts = [{ ...o.accepts[0], ...over }];
    signed = 0; c = mk([ask(o), paidOk]);
    r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
    ok(!r.ok && !r.signed && signed === 0 && c.calls.length === 1, `${label} is never signed (${String(r.why).slice(-70)})`);
  }
  { const o = offerFor("pdf.markdown", 10000); o.accepts = [o.accepts[0], { ...o.accepts[0], payTo: OTHER }];
    signed = 0; c = mk([ask(o), paidOk]);
    r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
    ok(!r.ok && signed === 0 && c.calls.length === 1, "an offer with two exact USDC accepts on Base is never signed"); }
  { const o = offerFor("pdf.markdown", 10000); o.accepts = [{ ...o.accepts[0], maxTimeoutSeconds: 604900, extra: { name: "GatewayWalletBatched", verifyingContract: OTHER } }, o.accepts[0]];
    signed = 0; lastSigned = null; c = mk([ask(o), paidOk]);
    r = await buy1({ ...c, signPayment, route, origin: ORIGIN });
    ok(r.ok && signed === 1 && lastSigned.accepts.length === 1 && lastSigned.accepts[0].maxTimeoutSeconds === 60 && lastSigned.accepts[0].extra?.verifyingContract === undefined, "the signer is handed the one checked accept, never the batched one listed before it"); }
  signed = 0; c = mk([ask(offerFor("pdf.markdown", 10000)), paidOk]);
  r = await buyMcpListing({ ...c, signPayment, route, origin: ORIGIN });
  ok(!r.ok && signed === 0 && c.calls.length === 0 && /no published receiving address/.test(r.why), "with no published receiving address to hold the offer to, nothing is asked or signed");
  // The signed authorization is read back before it is sent.
  for (const [over, re, label] of [
    [{ to: OTHER }, /another address/, "an authorization that pays another address"],
    [{ value: "10001" }, /list price/, "an authorization for another amount"],
    [{ validBefore: String(Math.floor(Date.now() / 1000) + 10 * 365 * 86400) }, /longer than the bounded window/, "an authorization valid for ten years"],
  ]) {
    c = mk([ask(offerFor("pdf.markdown", 10000)), paidOk]);
    r = await buy1({ ...c, signPayment: async () => authFor(over), route, origin: ORIGIN });
    ok(!r.ok && r.signed && !r.sent && c.calls.length === 1 && re.test(r.why), `${label} is not sent`);
  }
  ok(signedPaymentProblems(authFor(), { micros: 10000, payTo: PAY_TO }).length === 0 && signedPaymentProblems({ payload: {} }, { micros: 10000, payTo: PAY_TO })[0] === "no readable transfer authorization", "the read-back passes the authorization the offer asked for, and refuses a payload without one");
}

// ---- the two holds on what a run may sign, with the real capped client --------------------
{
  const key = generatePrivateKey();
  const mkRoutes = () => [{ slug: "pdf-to-markdown", toolName: "pdf.markdown", micros: 10000 }, { slug: "us-macro-series", toolName: "macro.series", micros: 10000 }, { slug: "memory-read", toolName: "memory.read", micros: 1000 }];
  const quiet = { log: () => {}, err: () => {} };
  const valueOf = (payment) => String(payment?.payload?.authorization?.value);
  // A buy that signs whatever offer it is given: what a missed offer check would do.
  const blindBuy = (offerOf) => async ({ signPayment, route }) => {
    try { const payment = await signPayment(offerOf(route)); return { ok: true, signed: true, sent: true, payment }; } catch (e) { return { ok: false, signed: false, sent: false, why: String(e?.message || e) }; }
  };
  // The capped client logs each refusal; those lines are kept out of this
  // suite's output, and every assertion is printed with the real console.
  const origError = console.error, origLog = console.log;
  const mute = () => { console.error = () => {}; console.log = () => {}; };
  const say = (c, m) => { console.error = origError; console.log = origLog; ok(c, m); mute(); };
  mute();
  try {
    // The per-listing hold: the first tool's offer asks ten times its list
    // price, while nothing is signed yet and the run total would cover it.
    {
      const routes = mkRoutes().reverse();
      const budget = signedSpendBudget(routes.reduce((n, r) => n + r.micros, 0) / 1e6);
      const client = await buildPayClient(budget, { key });
      const seenValues = [];
      const out = await buyMcpListings({ routes, budget, callTool: null, signPayment: async (offer) => { const p = await client.createPaymentPayload(offer); seenValues.push(valueOf(p)); return p; }, origin: ORIGIN, payTo: PAY_TO, ...quiet,
        buy: blindBuy((r) => offerFor(r.toolName, r.toolName === "memory.read" ? 10000 : r.micros)) });
      say(out.okCount === 2 && out.failed.join() === "memory.read" && seenValues.join() === "10000,10000" && budget.signatures === 2 && budget.signedMicros === 20000,
        `an offer asking above its listing's list price is not signed, though the run's total would still cover it (signed ${seenValues.join(",")}; failed ${out.failed.join()})`);
      let after = null;
      try { await client.createPaymentPayload(offerFor("memory.read", 1000)); after = "signed"; } catch { after = "refused"; }
      say(after === "refused" && budget.signatures === 2, "once the loop ends nothing more is signable with that client");
    }
    // The run total: the sum of the listed prices, and no signature past it.
    {
      const routes = mkRoutes().slice(0, 2);
      const budget = signedSpendBudget(0.015); // one listing fits, two do not
      const client = await buildPayClient(budget, { key });
      const asked = [];
      const out = await buyMcpListings({ routes, budget, callTool: null, signPayment: (offer) => client.createPaymentPayload(offer), origin: ORIGIN, payTo: PAY_TO, ...quiet,
        buy: async (o) => { asked.push(o.route.toolName); return blindBuy((r) => offerFor(r.toolName, r.micros))(o); } });
      say(out.okCount === 1 && out.failed.join() === "macro.series" && asked.join() === "pdf.markdown" && budget.signatures === 1 && budget.signedMicros === 10000, `a listing that does not fit under what the run may still sign is not asked for (asked ${asked.join()})`);
    }
    {
      // The same total held at the signature itself: a second signature of a listing already bought.
      const routes = [mkRoutes()[0]];
      const budget = signedSpendBudget(0.01);
      const client = await buildPayClient(budget, { key });
      let second = null;
      const out = await buyMcpListings({ routes, budget, callTool: null, signPayment: (offer) => client.createPaymentPayload(offer), origin: ORIGIN, payTo: PAY_TO, ...quiet,
        buy: async (o) => { const first = await blindBuy((r) => offerFor(r.toolName, r.micros))(o); try { await o.signPayment(offerFor(o.route.toolName, o.route.micros)); second = "signed"; } catch { second = "refused"; } return first; } });
      say(out.okCount === 1 && second === "refused" && budget.signatures === 1 && budget.signedMicros === 10000, "past the listings' list prices together, a further signature is refused");
    }
  } finally { console.error = origError; console.log = origLog; }
}

// ---- the presence check ------------------------------------------------------------
{
  const pricing = PRICING;
  const httpKeys = pricing.endpoints.map((e) => e.path);
  const DAY_ON = Date.now() + 25 * 3_600_000;
  const mcpKeys = Object.values(MCP_LISTING_TOOLS).map(mcpListingKey);
  const reading = (keys) => ({ pricing, passes: [{ keys: new Set(keys) }, { keys: new Set(keys) }] });
  ok(mcpCatalogRows(pricing).length === 6 && mcpCatalogRows(pricing)[0].key === "MCP /mcp#pdf.markdown" && mcpCatalogRows(pricing)[0].slug === "pdf-to-markdown", "the catalog's MCP listings are read as MCP /mcp#<tool>");

  // The listings are decided apart from the routes, whatever the switch says.
  for (const sw of [true, false]) {
    const tag = sw ? "switch on" : "switch off";
    const dec = (o) => decide({ mcpKeepalive: sw, ...o });
    // Before the first listing buy: none listed, none seen.
    let d = dec({ reading: reading(httpKeys), prev: { missing: {}, unreadable: 0 } });
    ok(d.notYetListed.length === 6 && d.mcpMissing.length === 0 && d.newlyMissing.length === 0 && d.buy.length === 0 && d.action === "none" && d.mcpAction === "none" && d.state.mcpSeen.length === 0,
      `${tag}: six MCP listings never seen in the listing are not yet listed: not missing, not bought, no page`);
    ok(logLines(d).some((l) => /MCP tool listings not yet listed[^\n]*: 6\./.test(l)), `${tag}: the log counts them`);
    d = dec({ reading: reading(httpKeys), prev: d.state });
    ok(d.action === "none" && d.mcpAction === "none", `${tag}: nor on the check after`);
    // Listed: seen and remembered.
    d = dec({ reading: reading([...httpKeys, ...mcpKeys]), prev: { missing: {}, unreadable: 0 } });
    ok(d.notYetListed.length === 0 && d.mcpMissing.length === 0 && d.state.mcpSeen.join(",") === [...Object.values(MCP_LISTING_TOOLS)].sort().join(","), `${tag}: a reading that holds the six listings finds them`);
    const seenState = d.state;
    // One leaves: named in the log, never bought, no page on the first check.
    const without = [...httpKeys, ...mcpKeys.filter((k) => k !== "/mcp#weather.current")];
    d = dec({ reading: reading(without), prev: seenState });
    ok(d.mcpMissing.map((m) => m.key).join() === "MCP /mcp#weather.current" && d.newlyMissing.length === 0 && d.buy.length === 0 && d.mcpAction === "none" && d.action === "none" && d.state.mcpMissing.join() === "MCP /mcp#weather.current" && !Object.hasOwn(d.state.missing, "MCP /mcp#weather.current"),
      `${tag}: a listing that was seen and leaves is missing apart from the routes, never in the route buy, no page on the first check`);
    ok(d.mcpBuy.map((m) => m.slug).join() === "weather-current" && !d.mcpRefused, `${tag}: it is planned for one MCP listing buy, whatever the switch says`);
    const lines1 = logLines(d);
    ok(lines1.some((l) => /^  missing MCP \/mcp#weather\.current \(catalog slug weather-current\)$/.test(l)) && lines1.some((l) => /^::warning::[^\n]*\/mcp#weather\.current/.test(l)) && lines1.some((l) => (sw ? /pass is on/ : /pass is off \(BAZAAR_MCP_KEEPALIVE\)/).test(l)),
      `${tag}: the log names the missing listing and its slug, warns, and says whether the scheduled pass runs (${lines1.filter((l) => /MCP/.test(l)).join(" | ")})`);
    ok(d.state.mcpSeen.includes("weather.current"), `${tag}: it stays remembered as seen`);
    // Still missing on the next check: no issue yet. A day absent: its own issue opens; the route issue does not.
    const soon = dec({ reading: reading(without), prev: d.state });
    ok(soon.mcpRepeat.length === 1 && soon.mcpAction === "none" && soon.mcpBuy.length === 0, `${tag}: still missing on the next check: no issue until it has been absent a day`);
    const d2 = dec({ reading: reading(without), prev: soon.state, now: DAY_ON });
    ok(d2.mcpRepeat.length === 1 && d2.mcpAction === "open" && d2.action === "none" && d2.repeat.length === 0 && d2.buy.length === 0 && d2.mcpBuy.length === 0, `${tag}: still missing a day on: the MCP listing issue opens, the route issue does not, nothing bought`);
    ok(logLines(d2).some((l) => /^  still missing MCP \/mcp#weather\.current \(catalog slug weather-current\)$/.test(l)), `${tag}: the log names it as still missing`);
    // Open and still missing: never edited.
    const d3 = dec({ reading: reading(without), prev: d2.state, mcpOpenIssue: true });
    ok(d3.mcpAction === "none" && d3.mcpRepeat.length === 1, `${tag}: with its issue open and the listing still missing, the issue is kept and not edited`);
    // State lost with that issue open: held as is for that check, the absent listing not recorded.
    const lost = dec({ reading: reading(without), prev: null, mcpOpenIssue: true });
    ok(lost.mcpRepeat.length === 0 && lost.mcpMissing.length === 0 && lost.mcpAction === "none" && !lost.state.mcpSeen.includes("weather.current") && lost.state.mcpMissing.length === 0, `${tag}: state lost with the MCP issue open: the issue is held and the absent listing is not recorded as seen or missing`);
    ok(dec({ reading: reading([...httpKeys, ...mcpKeys]), prev: null, mcpOpenIssue: true }).mcpAction === "close", `${tag}: state lost, every listing back: the MCP issue closes`);
    // It returns: the issue closes.
    const back = dec({ reading: reading([...httpKeys, ...mcpKeys]), prev: d2.state, mcpOpenIssue: true });
    ok(back.mcpAction === "close" && back.mcpMissing.length === 0 && back.state.mcpMissing.length === 0, `${tag}: the MCP issue closes when the listing is back`);
    // An unreadable check keeps what was seen and missing, and touches no MCP issue.
    const blind = dec({ reading: null, prev: d2.state, mcpOpenIssue: true });
    ok(blind.state.mcpSeen.length === 6 && blind.state.mcpMissing.join() === "MCP /mcp#weather.current" && blind.mcpAction === "none", `${tag}: an unreadable check keeps the seen and missing listings`);
    // A route missing beside the absent listing is bought on the first miss;
    // it pages under the route issue alone once absent PAGE_AFTER_ABSENT_MS
    // (24 hours), as the listing's own issue does.
    const routeGone = [...httpKeys.filter((k) => k !== "/api/hash"), ...mcpKeys.filter((k) => k !== "/mcp#weather.current")];
    const T0 = Date.UTC(2026, 11, 1), H = 3_600_000;
    const r1 = dec({ reading: reading(routeGone), prev: { ...d.state, mcpAbsentSince: { "MCP /mcp#weather.current": new Date(T0 - 23 * H).toISOString() } }, now: T0 });
    const r2 = dec({ reading: reading(routeGone), prev: r1.state, now: T0 + 2 * H });
    const r3 = dec({ reading: reading(routeGone), prev: r2.state, now: T0 + 25 * H });
    ok(r1.buy.map((b) => b.slug).join() === "hash" && r1.action === "none", `${tag}: a route missing beside the absent listing is bought on the first miss, no page`);
    ok(r2.repeat.map((m) => m.key).join() === "POST /api/hash" && r2.action === "none" && r2.mcpAction === "open",
      `${tag}: two hours on, the route is still missing and does not page yet; the listing, absent a day by then, opens its own issue`);
    ok(r3.paging.map((m) => m.key).join() === "POST /api/hash" && r3.action === "open" && [...issueListedKeys(issueBody(r3))].join() === "POST /api/hash",
      `${tag}: a route missing beside the absent listing is bought, then pages in the route issue once absent a day, which never lists the listing`);
    // The route issue opened over a route closes when the route is back, the listing still absent.
    const routeBack = dec({ reading: reading(without), prev: r2.state, openIssue: true, mcpOpenIssue: true });
    ok(routeBack.action === "close" && routeBack.mcpAction === "none", `${tag}: the route issue closes on its own; the MCP issue stays open`);
  }
  // State lost while the MCP issue is open: a listing never observed is not made seen or missing.
  {
    const onlySearch = [...httpKeys, "/mcp#pdf.markdown"];
    let d = decide({ reading: reading(onlySearch), prev: { missing: {}, unreadable: 0 } });
    d = decide({ reading: reading(httpKeys), prev: d.state });
    d = decide({ reading: reading(httpKeys), prev: d.state, now: DAY_ON });
    ok(d.mcpAction === "open" && d.mcpRepeat.map((m) => m.key).join() === "MCP /mcp#pdf.markdown", "only pdf.markdown was listed; it stays away a day: the MCP issue opens");
    const lostHeld = decide({ reading: reading(httpKeys), prev: null, mcpOpenIssue: true });
    ok(lostHeld.mcpAction === "none" && lostHeld.mcpRepeat.length === 0 && lostHeld.mcpMissing.length === 0 && lostHeld.state.mcpSeen.length === 0 && lostHeld.state.mcpMissing.length === 0,
      `state lost with the MCP issue open: the issue is held for one check and no absent listing is recorded as seen or missing (seen ${lostHeld.state.mcpSeen.join()}, missing ${lostHeld.state.mcpMissing.join()})`);
    d = decide({ reading: reading(onlySearch), prev: lostHeld.state, mcpOpenIssue: true });
    ok(d.mcpAction === "close" && d.mcpRepeat.length === 0 && d.state.mcpSeen.join() === "pdf.markdown" && d.state.mcpMissing.length === 0,
      `after lost state, the listing that was seen is back: the MCP issue closes (action ${d.mcpAction}, repeat ${d.mcpRepeat.map((m) => m.key).join()})`);
    const lostBack = decide({ reading: reading(onlySearch), prev: null, mcpOpenIssue: true });
    ok(lostBack.state.mcpSeen.join() === "pdf.markdown" && lostBack.state.mcpMissing.length === 0, "state lost, only pdf.markdown listed: only the observed listing becomes seen");
    let after = decide({ reading: reading(onlySearch), prev: lostBack.state, mcpOpenIssue: true });
    for (let i = 0; i < 3; i++) after = decide({ reading: reading(onlySearch), prev: after.state, mcpOpenIssue: after.mcpAction !== "close" });
    ok(after.mcpAction === "none" && after.mcpRepeat.length === 0 && after.state.mcpMissing.length === 0, "never-listed listings never become permanent repeats");
  }
  // An older state that kept a listing in the route set still counts it as missing before.
  {
    const legacy = { missing: { "MCP /mcp#weather.current": "mcp listing" }, unreadable: 0, mcpSeen: [...Object.values(MCP_LISTING_TOOLS)].sort() };
    const d = decide({ reading: reading([...httpKeys, ...mcpKeys.filter((k) => k !== "/mcp#weather.current")]), prev: { ...legacy, mcpAbsentSince: { "MCP /mcp#weather.current": new Date(Date.now() - 25 * 3_600_000).toISOString() } } });
    ok(d.mcpRepeat.length === 1 && d.mcpAction === "open" && d.action === "none" && !Object.hasOwn(d.state.missing, "MCP /mcp#weather.current"), "an older state's listing entry counts as missing before, under the MCP issue only");
  }
  // A deliberate flagship change: the retired listings (RETIRED_MCP_LISTING_TOOLS)
  // were seen, one was missing and the MCP issue is open. One still in the feed
  // and the others gone: never missing, never paged, dropped from the state, and
  // the one in the feed named in the log as expected.
  {
    ok(RETIRED_MCP_LISTING_TOOLS.join() === "web.search,web.news,web.answer" && RETIRED_MCP_LISTING_TOOLS.every((t) => !Object.values(MCP_LISTING_TOOLS).includes(t)), "the retired MCP listings are the former flagships, none of them a listing now");
    const prev = { missing: {}, unreadable: 0, mcpSeen: [...RETIRED_MCP_LISTING_TOOLS, ...Object.values(MCP_LISTING_TOOLS)].sort(), mcpMissing: ["MCP /mcp#web.news"] };
    for (const open of [false, true]) {
      const d = decide({ reading: reading([...httpKeys, ...mcpKeys, "/mcp#web.answer"]), prev, mcpOpenIssue: open });
      ok(d.mcpMissing.length === 0 && d.mcpRepeat.length === 0 && d.mcpAction === (open ? "close" : "none") && d.action === "none",
        `retired listings gone from the feed are never missing or paged (MCP issue ${open ? "open: closed" : "closed: none"}, ${d.mcpAction})`);
      ok(RETIRED_MCP_LISTING_TOOLS.every((t) => !d.state.mcpSeen.includes(t)) && d.state.mcpMissing.length === 0, "the state drops the retired listings");
      ok(d.mcpRetiredListed.join() === "web.answer" && logLines(d).some((l) => /^Retired MCP tool listings still in the Bazaar listing \(expected after a flagship change; never counted, never paged\): \/mcp#web\.answer\.$/.test(l)), "a retired listing still in the feed is named in the log as expected");
    }
    const quiet = decide({ reading: reading([...httpKeys, ...mcpKeys]), prev });
    ok(quiet.mcpRetiredListed.length === 0 && !logLines(quiet).some((l) => /Retired MCP/.test(l)), "control: none in the feed, no retired line");
  }
  // The MCP issue's body is fixed text: no listing named, no figure, the pass that buys it.
  {
    const b = mcpIssueBody("https://github.com/o/r/actions/runs/1");
    ok(b === mcpIssueBody("https://github.com/o/r/actions/runs/1") && !/weather\.current|pdf\.markdown/.test(b) && /bazaar-mcp-listings\.yml/.test(b) && /BAZAAR_MCP_KEEPALIVE/.test(b) && !/\$\s?\d/.test(b) && /Run: https:\/\/github\.com\/o\/r\/actions\/runs\/1$/.test(b) && issueListedKeys(b).size === 0,
      "the MCP issue body is fixed text naming no listing and no figure");
    ok(MCP_ISSUE_TITLE !== ISSUE_TITLE, "the MCP issue has its own title");
  }
  // run() reads the switch and the MCP issue from the environment, and writes the MCP action and body.
  {
    const seenState = decide({ reading: reading([...httpKeys, ...mcpKeys]), prev: { missing: {}, unreadable: 0 } }).state;
    const feed = [...httpKeys.map((p) => ({ resource: `${ORIGIN}${p}`, type: "http" })), ...Object.values(MCP_LISTING_TOOLS).filter((t) => t !== "weather.current").map((t) => ({ resource: `${ORIGIN}/mcp#${t}`, type: "mcp" }))];
    const fj = async (url) => url.endsWith("/api/pricing") ? pricing : { items: Number(new URL(url).searchParams.get("offset") || 0) === 0 ? feed : [], pagination: { total: feed.length, limit: 1000, offset: Number(new URL(url).searchParams.get("offset") || 0) } };
    const { mkdtempSync, writeFileSync: wf, readFileSync: rf, existsSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/presence-mcp-switch-`);
    const outOf = async (sw, extra = {}) => {
      const tag = `${sw || "unset"}-${Object.keys(extra).join("")}`;
      const state = `${dir}/state-${tag}.json`, gho = `${dir}/gho-${tag}.txt`, out = `${dir}/out-${tag}`;
      wf(state, JSON.stringify({ v: 1, ...seenState })); wf(gho, "");
      const lines = [];
      const env = { TARGET_URL: ORIGIN, BAZAAR_REGISTRY_URL: "https://registry.example/resources", STATE_FILE: state, GITHUB_OUTPUT: gho, OUT_DIR: out, BAZAAR_MCP_KEEPALIVE: sw, ...extra };
      await runPresence({ env, log: (l) => lines.push(l), fetchJson: fj });
      const first = { lines, state: JSON.parse(rf(state, "utf8")), gho: rf(gho, "utf8") };
      wf(gho, "");
      // A day passes between the two checks.
      wf(state, JSON.stringify({ ...first.state, mcpAbsentSince: Object.fromEntries(Object.keys(first.state.mcpAbsentSince).map((k) => [k, new Date(Date.now() - 25 * 3_600_000).toISOString()])) }));
      const lines2 = [];
      await runPresence({ env, log: (l) => lines2.push(l), fetchJson: fj });
      return { first, second: { lines: lines2, state: JSON.parse(rf(state, "utf8")), gho: rf(gho, "utf8") }, body: existsSync(`${out}/mcp-body.md`) ? rf(`${out}/mcp-body.md`, "utf8") : "" };
    };
    for (const sw of ["on", undefined, "off"]) {
      const r = await outOf(sw);
      ok(r.first.state.mcpMissing.join() === "MCP /mcp#weather.current" && !Object.hasOwn(r.first.state.missing, "MCP /mcp#weather.current") && r.first.lines.some((l) => /^  missing MCP \/mcp#weather\.current/.test(l)) && /mcp_action=none/.test(r.first.gho) && /\naction=none/.test(`\n${r.first.gho}`),
        `run() BAZAAR_MCP_KEEPALIVE=${sw}: the absent listing is named in the log and remembered apart from the routes`);
      ok(/mcp_action=open/.test(r.second.gho) && /(^|\n)action=none/.test(r.second.gho) && r.second.lines.includes("MCP listing issue: open.") && r.body === mcpIssueBody(""),
        `run() BAZAAR_MCP_KEEPALIVE=${sw}: a day later the MCP listing issue opens with its fixed body, the route issue does not`);
      const want = selectMcpListings(pricing, ["weather-current"]).routes[0];
      ok(/(^|\n)mcp_slugs=weather-current\n/.test(r.first.gho) && new RegExp(`(^|\\n)mcp_cap=${microsToUsd(want.micros)}\\n`).test(r.first.gho) && /(^|\n)mcp_slugs=\n/.test(r.second.gho) && /(^|\n)mcp_cap=\n/.test(r.second.gho),
        `run() BAZAAR_MCP_KEEPALIVE=${sw}: the first check writes the listing for one buy, capped at its list price; the second writes none (${r.first.gho.match(/mcp_\w+=.*/g)?.join(" ")})`);
    }
    const kept = await outOf("off", { MCP_OPEN_ISSUE: "12" });
    ok(/mcp_action=none/.test(kept.second.gho), "run(): with the MCP issue open (MCP_OPEN_ISSUE) and the listing still missing, nothing is edited");
  }

  // The reader finds the six rows in a feed.
  const items = [
    ...httpKeys.map((p) => ({ resource: `${ORIGIN}${p}`, type: "http" })),
    ...Object.values(MCP_LISTING_TOOLS).map((t) => ({ resource: `${ORIGIN}/mcp#${t}`, type: "mcp" })),
    { resource: "https://other.example/mcp#pdf.markdown", type: "mcp" },
  ];
  const fetchJson = async (url) => {
    if (url.endsWith("/api/pricing")) return pricing;
    const u = new URL(url);
    const offset = Number(u.searchParams.get("offset") || 0);
    return { items: offset === 0 ? items : [], pagination: { total: items.length, limit: 1000, offset } };
  };
  const got = await readListing({ target: ORIGIN, registryUrl: "https://registry.example/resources", fetchJson });
  const keys = got?.passes?.[0]?.keys || new Set();
  ok(mcpKeys.every((k) => keys.has(k)) && keys.has("/api/hash") && keys.size === new Set(httpKeys).size + 6, `a feed read holds the six MCP listings of ours beside the routes (${keys.size} keys)`);
  const dRead = decide({ reading: got, prev: { missing: {}, unreadable: 0 } });
  ok(dRead.state.mcpSeen.length === 6 && dRead.newlyMissing.length === 0 && dRead.mcpMissing.length === 0, "and the decision over that read finds all six listed");
}

// ---- the plan ----------------------------------------------------------------------
{
  const lines = [];
  const dir = mkdtempSync(join(tmpdir(), "mcp-plan-"));
  const out = join(dir, "out");
  const fetchPricing = async () => PRICING;
  let code = await planRun(["mcp"], { env: { MAX_SPEND_USD: "1", GITHUB_OUTPUT: out }, log: (l) => lines.push(l), err: (l) => lines.push(l), fetchPricing });
  const written = readFileSync(out, "utf8");
  ok(code === 0 && written.includes(`slugs=${SIX}\n`) && /count=6/.test(written), `the plan writes the six slugs for the buy (${written.replace(/\n/g, " ")})`);
  ok(lines.some((l) => /MCP tool listings live in the catalog[^\n]*: 6 \(pdf\.markdown, /.test(l)) && !lines.some((l) => /\$\s?\d/.test(l)), "its log names the tools and no figure");
  code = await planRun(["mcp"], { env: { MAX_SPEND_USD: "0.10" }, log: () => {}, err: (l) => lines.push(l), fetchPricing });
  ok(code === 3 && lines.some((l) => /refusing: 6 routes/.test(l)), "it refuses when the listings together are over the cap");
  code = await planRun(["mcp"], { env: {}, log: () => {}, err: () => {}, fetchPricing });
  ok(code === 3, "and with no cap set");
  const exempt = { endpoints: PRICING.endpoints.map((e) => (e.slug === "weather-current" ? { ...e, quoted: true } : e)) };
  ok(mcpPassRoutes(exempt).length === 5 && !mcpPassRoutes(exempt).some((r) => r.slug === "weather-current"), "an exempt kind is left out of the plan");
  const low = [];
  await planRun(["low-water"], { env: { BAZAAR_MCP_KEEPALIVE: "on" }, log: (l) => low.push(l), err: () => {}, fetchPricing });
  const tail = microsToUsd(passMicros(aboveCeilingRoutes(PRICING)));
  // One presence check's most counts whatever the switch says (its MCP buy runs on every check).
  const presence = microsToUsd(presenceCheckMicros(PRICING, {}));
  // The daily repeat-use check's run cap is counted whatever the MCP switch says.
  // So is the weekly buyer-journey check's (both buy with the same burner).
  const repeatUse = microsToUsd(repeatUseCheckMicros({}) + buyerJourneyMicros({}));
  const lowOff = [];
  await planRun(["low-water"], { env: {}, log: (l) => lowOff.push(l), err: () => {}, fetchPricing });
  const lowOff2 = [];
  await planRun(["low-water"], { env: { BAZAAR_MCP_KEEPALIVE: "off" }, log: (l) => lowOff2.push(l), err: () => {}, fetchPricing });
  ok(Number(lowOff[0]) === burnerLowWaterUsd(tail + presence + repeatUse) && lowOff2[0] === lowOff[0] && /BAZAAR_MCP_KEEPALIVE: \$\{\{ vars\.BAZAAR_MCP_KEEPALIVE \}\}/.test(read(".github/workflows/heartbeat.yml")), `with the scheduled pass off, the figure counts no MCP listings pass, and the heartbeat hands the switch to the plan (${lowOff[0]})`);
  ok(Number(low[0]) === burnerLowWaterUsd(tail + MCP_PASSES_PER_DAY * 0.112 + presence + repeatUse) && tail === 0.85 && repeatUse > 0, `the burner low-water figure covers one pass above the ceiling and one day of MCP listings passes (${low[0]})`);
  const big = { endpoints: [...PRICING.endpoints.filter((e) => e.slug !== "weather-current"), { slug: "weather-current", method: "GET", path: "/api/weather-current", price: "$19.50" }, { slug: "pack", method: "POST", path: "/api/pack", price: "$0.60" }] };
  const lowBig = [];
  await planRun(["low-water"], { env: { BAZAAR_MCP_KEEPALIVE: "on" }, log: (l) => lowBig.push(l), err: () => {}, fetchPricing: async () => big });
  const tailBig = microsToUsd(passMicros(aboveCeilingRoutes(big))) + microsToUsd(presenceCheckMicros(big, {})) + repeatUse;
  ok(Number(lowBig[0]) === burnerLowWaterUsd(tailBig + MCP_PASSES_PER_DAY * microsToUsd(passMicros(mcpPassRoutes(big)))) && Number(lowBig[0]) > burnerLowWaterUsd(tailBig), `a dearer MCP pass raises the figure (${lowBig[0]} over ${burnerLowWaterUsd(tailBig)})`);
  // Every scheduled pass in a day is counted, not one: the figure sits above
  // what a single dear pass would ask (MCP_PASSES_PER_DAY is pinned to the cron below).
  ok(MCP_PASSES_PER_DAY >= 2 && Number(lowBig[0]) > burnerLowWaterUsd(tailBig + microsToUsd(passMicros(mcpPassRoutes(big)))), `the figure counts a day of MCP passes, above one pass (${lowBig[0]})`);
  const lowBigOff = [];
  await planRun(["low-water"], { env: { BAZAAR_MCP_KEEPALIVE: "" }, log: (l) => lowBigOff.push(l), err: () => {}, fetchPricing: async () => big });
  ok(Number(lowBigOff[0]) === burnerLowWaterUsd(tailBig) && Number(lowBigOff[0]) < Number(lowBig[0]), `and with the scheduled pass off that dearer MCP pass is not counted (${lowBigOff[0]} under ${lowBig[0]})`);
  // Control: with the MCP pass off, a dearer repeat-use run cap still raises the figure.
  const lowRepeat = [];
  await planRun(["low-water"], { env: { BAZAAR_MCP_KEEPALIVE: "", REPEAT_USE_CHECK_MAX_USD: "9" }, log: (l) => lowRepeat.push(l), err: () => {}, fetchPricing: async () => big });
  ok(Number(lowRepeat[0]) === burnerLowWaterUsd(tailBig - repeatUse + 9) && Number(lowRepeat[0]) > Number(lowBigOff[0]), `and the repeat-use run cap is counted with the MCP pass off (${lowRepeat[0]} over ${lowBigOff[0]})`);
}

// ---- the script, as a process ----------------------------------------------------------
const runScript = (script, args, env) => new Promise((resolve) => {
  const child = spawn(process.execPath, [join(ROOT, script), ...args], { cwd: ROOT, env: { ...process.env, BURNER_KEY: "", KEY_FILE: "/nonexistent/agent-key", POW_SECRET: "", SLUGS: "", MODE: "", DRY_RUN: "", MAX_SPEND_USD: "", PAY_NETWORK: "", REQUIRE_SLUGS: "", ...env } });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  child.on("exit", (code) => resolve({ code, out, err, all: out + err }));
});

// The dry run against a stub catalog: exact output, nothing sent to /mcp.
{
  let mcpHits = 0, hits = 0;
  const stub = createServer((req, res) => {
    hits++;
    if (req.url.startsWith("/mcp")) { mcpHits++; res.writeHead(500); return res.end(); }
    const body = req.url === "/api/pricing" ? PRICING : req.url === "/openapi.json" ? SPEC : req.url === "/.well-known/x402" && manifest ? manifest : null;
    res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body || {}));
  });
  let manifest = null;
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const T = `http://127.0.0.1:${stub.address().port}`;
  try {
    // No published receiving address: a paying run stops before a key is loaded or the connector asked.
    const noAddr = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: "pdf-to-markdown", BURNER_KEY: generatePrivateKey() });
    ok(noAddr.code === 2 && /published receiving address could not be read/.test(noAddr.err) && mcpHits === 0 && !/Paying via/.test(noAddr.all), "a paying run with no published receiving address to hold the offer to signs nothing and asks nothing");
    manifest = { payment: { x402: { payTo: "not-an-address" } } };
    const badAddr = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: "pdf-to-markdown", BURNER_KEY: generatePrivateKey() });
    ok(badAddr.code === 2 && mcpHits === 0 && !/Paying via/.test(badAddr.all), "an unreadable published address is no address");
    manifest = null;
    const dry = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: SIX });
    const want = [
      `MCP tool listings to buy through ${T}/mcp (x402 MCP transport, Base, one buy each): 6`,
      "  pdf.markdown (pdf-to-markdown) $0.010",
      "  macro.series (us-macro-series) $0.010",
      "  weather.current (weather-current) $0.080",
      "  market.quote (stock-quote) $0.001",
      "  browser.render (render) $0.010",
      "  memory.read (memory-read) $0.001",
      "Total: 6 listings, $0.112",
      "DRY_RUN=1: nothing signed, nothing sent.",
      "",
    ].join("\n");
    ok(dry.code === 0 && dry.out === want && dry.err === "", `the six-slug dry run prints each listing, its price and the total, exactly (${JSON.stringify(dry.all.slice(-90))})`);
    ok(mcpHits === 0, "the dry run sends nothing to the connector");
    const one = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: "memory-read" });
    ok(one.code === 0 && /\n {2}memory\.read \(memory-read\) \$0\.001\nTotal: 1 listing, \$0\.001\n/.test(one.out) && !/web\./.test(one.out), "one slug: one listing and its own total");
    const more = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: `${SIX},hash` });
    ok(more.code === 2 && /refused "hash": not an MCP tool listing/.test(more.err) && /Refusing the whole run; nothing bought/.test(more.err) && !/Total:/.test(more.out), "a list that holds more than the listed slugs refuses the whole run");
    const before = hits;
    const none = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: "" });
    ok(none.code === 2 && /needs an explicit SLUGS list/.test(none.err) && hits === before, "no slug list: refused before anything is read");
    const spaces = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: " , ," });
    ok(spaces.code === 2 && /needs an explicit SLUGS list/.test(spaces.err), "a list of blanks is no list");
    // A paying run over more than the listed slugs refuses before the key is read or the connector asked.
    const paying = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: "pdf-to-markdown,report", BURNER_KEY: generatePrivateKey() });
    ok(paying.code === 2 && /refused "report"/.test(paying.err) && mcpHits === 0 && !/Paying via/.test(paying.all), "a paying run refuses the same list before it loads a key or asks the connector");
    const cap = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: SIX, MAX_SPEND_USD: "0.10" });
    ok(cap.code === 2 && /over the MAX_SPEND_USD cap/.test(cap.err) && !/\$\s?\d/.test(cap.all), "listings over the spend cap refuse the run, with no figure");
    const sol = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: SIX, PAY_NETWORK: "solana" });
    ok(sol.code === 2 && /Base only/.test(sol.err), "another pay network is refused");
  } finally {
    stub.closeAllConnections?.();
    await new Promise((r) => stub.close(r));
  }
}

// ---- booted: the real connector, a stub facilitator ------------------------------------
const BASE_NET = "eip155:8453";
const TMP = mkdtempSync(join(tmpdir(), "mcp-listing-tools-"));
const seen = { verify: [], settle: [] };
const stubState = { settleFail: false };
let txN = 0;
const facilitator = createServer((req, res) => {
  let b = ""; req.on("data", (c) => { b += c; });
  req.on("end", () => {
    const reply = (obj) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.url === "/supported") return reply({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }], extensions: [], signers: {} });
    if (req.url === "/rpc") return reply({ jsonrpc: "2.0", id: 1, result: "0x0" });
    let parsed = {}; try { parsed = b ? JSON.parse(b) : {}; } catch { /* ignore */ }
    const payer = parsed.paymentPayload?.payload?.authorization?.from;
    if (req.url === "/verify") { seen.verify.push(parsed); return reply({ isValid: true, payer }); }
    if (req.url === "/settle") {
      seen.settle.push(parsed);
      if (stubState.settleFail) return reply({ success: false, errorReason: "transaction_failed", transaction: "", network: BASE_NET, payer });
      return reply({ success: true, transaction: `0x${(++txN).toString(16).padStart(64, "0")}`, network: BASE_NET, payer });
    }
    reply({});
  });
});
await new Promise((r) => facilitator.listen(0, "127.0.0.1", r));
const FAC = `http://127.0.0.1:${facilitator.address().port}`;
const QUIET = {
  NODE_ENV: "test", REDIS_URL: "", STATE_DATABASE_URL: "", TARGET_URL: "", POSTHOG_API_KEY: "",
  STATS_ALLOW_EPHEMERAL: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off",
  MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", REVENUE_WARMUP: "off",
  AGENT402_MCP_MAX_PER_MIN: "1000", AGENT402_MCP_MAX_PER_HOUR: "100000", AGENT402_MCP_REQ_PER_MIN: "1000", AGENT402_MCP_REQ_PER_HOUR: "100000",
};
let paid = null, free = null;
try {
  paid = await bootServer({
    stores: "mcp-listing-tools",
    args: ["--import", "./scripts/lib/loopback-only-preload.js"],
    env: {
      ...QUIET, FREE_MODE: "", BASE_URL: ORIGIN, TRUST_PROXY_HOPS: "1",
      WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", NETWORK: "base", PAYMENT_NETWORKS: "base",
      FACILITATOR_URL: FAC, PAYAI_FACILITATOR_URL: FAC, AGENT402_BASE_RPC: `${FAC}/rpc`, EVM_RPC_8453: `${FAC}/rpc`, FACILITATOR_GAS_CHECK: "off",
      CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", SOLVADOR_KEY: "", CIRCLE_FACILITATOR_API_KEY: "",
      MPP_SECRET_KEY: "", TEMPO_API_KEY: "", STRIPE_SECRET_KEY: "", ROBINHOOD_RELAYER_KEY: "",
      SALES_LEDGER_DB: join(TMP, "sales.db"), REFUND_DB_DIR: TMP, HANGUP_FORGIVE_FILE: join(TMP, "hangup.json"),
    },
  });
  const T = paid.url;
  const livePricing = await (await fetch(`${T}/api/pricing`)).json();
  const live = mcpListingRoutes(livePricing);
  ok(live.some((r) => r.slug === "memory-read"), `the paid boot carries MCP listing tools (${live.map((r) => r.toolName).join(", ")})`);

  // Validation of the live offers.
  const vLines = [];
  const vCode = await runMcpValidation({ target: T, env: { LISTING_ORIGIN: ORIGIN }, log: (l) => vLines.push(l) });
  ok(vCode === 0 && live.every((r) => vLines.some((l) => l.startsWith(`ok   MCP ${r.toolName} - valid MCP listing offer`))) && vLines.includes("BAZAAR VALIDATION OK"),
    `bazaar-validate --mcp passes every live MCP listing offer (${vLines.filter((l) => /^(ok|FAIL|\?\?)/.test(l)).length} read, exit ${vCode})`);
  const wrongOrigin = [];
  const wCode = await runMcpValidation({ target: T, env: {}, log: (l) => wrongOrigin.push(l) });
  ok(wCode === 1 && wrongOrigin.some((l) => /^FAIL MCP memory\.read - resource is "https:\/\/agent402\.tools\/mcp"/.test(l)), "an offer whose resource is not the expected origin's /mcp fails validation (exit 1)");
  const asProcess = await runScript("scripts/bazaar-validate.js", ["--mcp"], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN });
  ok(asProcess.code === 0 && /BAZAAR VALIDATION OK/.test(asProcess.out), "the --mcp flag runs it as a process");

  // The dry run with the offer check.
  const chk = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN, MODE: "mcp", DRY_RUN: "1", CHECK_OFFER: "1", SLUGS: "memory-read" });
  ok(chk.code === 0 && /offer memory\.read: the MCP listing offer, at the list price/.test(chk.out) && seen.verify.length === 0 && seen.settle.length === 0, "the dry run's offer check reads the offer and pays nothing");
  const chkBad = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", CHECK_OFFER: "1", SLUGS: "memory-read" });
  ok(chkBad.code === 1 && /offer memory\.read: NOT the MCP listing offer/.test(chkBad.out), "and says so when the offer is not the listing's");

  // The buy, as the workflow runs it. memory.read answers every wallet (its example lists keys).
  const KEY = generatePrivateKey();
  const buy = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN, MODE: "mcp", SLUGS: "memory-read", BURNER_KEY: KEY, MAX_SPEND_USD: "1" });
  ok(buy.code === 0 && /\n {2}OK memory\.read\n/.test(buy.out) && /1 ok, 0 failed, 1 signature\(s\)/.test(buy.out), `the buy settles the listing once (${buy.all.split("\n").filter((l) => /OK|FAIL|complete/.test(l)).join(" | ")})`);
  ok(seen.verify.length === 1 && seen.settle.length === 1, `one verify and one settle reached the facilitator (${seen.verify.length}, ${seen.settle.length})`);
  const settled = seen.settle[0]?.paymentPayload || {};
  ok(settled.resource?.url === `${ORIGIN}/mcp` && settled.extensions?.bazaar?.info?.input?.type === "mcp" && settled.extensions.bazaar.info.input.toolName === "memory.read",
    `the settled payment names the resource /mcp and the MCP extension for memory.read (${settled.resource?.url})`);
  ok(String(settled.payload?.authorization?.value) === "1000" && seen.settle[0]?.paymentRequirements?.network === BASE_NET, "at the listing's list price, on Base");
  ok(!/\$\s?\d/.test(buy.out.split("\n").filter((l) => !/refusing accept/.test(l)).join("\n")) && !buy.all.includes(KEY), "a paying run's log names no price, total or cap, and never the key");

  // A slug outside the list beside a good one: nothing is bought.
  const n0 = seen.settle.length;
  const mixed = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN, MODE: "mcp", SLUGS: "memory-read,memory-write", BURNER_KEY: KEY });
  ok(mixed.code === 2 && seen.settle.length === n0 && seen.verify.length === 1, "a list with one slug outside the MCP listings buys nothing at all");

  // An origin the offer does not name: never signed.
  const off = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", SLUGS: "memory-read", BURNER_KEY: KEY });
  ok(off.code === 1 && /FAIL memory\.read: the offer is not this tool's MCP listing offer/.test(off.err) && /0 ok, 1 failed, 0 signature\(s\)/.test(off.out) && seen.verify.length === 1, "an offer that is not the listing's is not signed (0 signatures)");

  // A settle that fails: one attempt, not sent again, exit 1.
  stubState.settleFail = true;
  const s0 = seen.settle.length;
  const bad = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN, MODE: "mcp", SLUGS: "memory-read", BURNER_KEY: KEY });
  stubState.settleFail = false;
  ok(bad.code === 1 && /FAIL memory\.read: the payment did not settle/.test(bad.err) && /0 ok, 1 failed, 1 signature\(s\)/.test(bad.out) && /Failed buys \(1\): memory\.read/.test(bad.err), `a settle that fails fails the run (${bad.err.split("\n")[0].slice(0, 100)})`);
  ok(seen.settle.length - s0 >= 1 && new Set(seen.settle.slice(s0).map((x) => x.paymentPayload?.payload?.authorization?.nonce)).size === 1, "with one signature: nothing is signed or sent a second time");

  // A cap under the listing's price: refused before anything is signed.
  const v0 = seen.verify.length;
  const capped = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, LISTING_ORIGIN: ORIGIN, MODE: "mcp", SLUGS: "memory-read", BURNER_KEY: KEY, MAX_SPEND_USD: "0.0005" });
  ok(capped.code === 2 && seen.verify.length === v0, "a cap under the listing's price refuses the run before a signature");

  // No x402 on the connector (FREE_MODE): nothing to buy, validation fails.
  free = await bootServer({ stores: "mcp-listing-tools-free", env: { ...QUIET, FREE_MODE: "true", BASE_URL: ORIGIN } });
  const fLines = [];
  const fCode = await runMcpValidation({ target: free.url, env: { LISTING_ORIGIN: ORIGIN }, log: (l) => fLines.push(l) });
  ok(fCode === 1 && fLines.some((l) => /^FAIL MCP memory\.read - no x402 offer/.test(l)), `a boot with no paywall has no MCP listing offer to validate (exit ${fCode})`);
  const fBuy = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: free.url, LISTING_ORIGIN: ORIGIN, MODE: "mcp", SLUGS: "memory-read", BURNER_KEY: KEY });
  ok(fBuy.code !== 0 && !/OK memory\.read/.test(fBuy.out) && (/0 ok, 1 failed, 0 signature\(s\)/.test(fBuy.out) || /published receiving address could not be read/.test(fBuy.err)), "and the buy signs nothing there");
} catch (e) {
  ok(false, e?.stack || String(e));
} finally {
  if (paid) await paid.stop();
  if (free) await free.stop();
  facilitator.closeAllConnections?.();
  await new Promise((r) => facilitator.close(r));
}

// ---- the workflow ------------------------------------------------------------------
{
  const src = read(".github/workflows/bazaar-mcp-listings.yml");
  const wf = load(src);
  const planJob = wf.jobs?.plan || {}, buyJob = wf.jobs?.buy || {}, reportJob = wf.jobs?.report || {};
  const plan = (planJob.steps || []).find((s) => s.id === "plan") || {};
  const buy = (buyJob.steps || []).find((s) => /refresh-bazaar\.js/.test(String(s.run || ""))) || {};
  const install = (buyJob.steps || []).find((s) => /npm ci/.test(String(s.run || ""))) || {};
  const report = (reportJob.steps || []).find((s) => /mcp-listings-issue\.js/.test(String(s.run || ""))) || {};
  ok(wf.on?.workflow_dispatch?.inputs?.slugs?.default === "" && (wf.on?.schedule || []).length >= 1, "the workflow is dispatched with an explicit slug list (empty by default) and scheduled");
  // The group is taken by the buying job alone, after the plan decided there is something to buy.
  ok(!wf.concurrency && !planJob.concurrency && !reportJob.concurrency && buyJob.concurrency?.group === load(read(".github/workflows/bazaar-keepalive-tail.yml")).concurrency?.group && buyJob.concurrency?.["cancel-in-progress"] === false,
    "only the buy job joins the keep-alive passes' concurrency group: a run that buys nothing never takes a place in it");
  ok(buyJob.needs === "plan" && /needs\.plan\.outputs\.slugs != ''/.test(String(buyJob.if)) && planJob.outputs?.slugs === "${{ steps.plan.outputs.slugs }}", "the buy job starts only on a planned list");
  for (const [name, s] of [["the buy job", buyJob], ["the install step", install], ["the buy step", buy]]) {
    ok(/needs\.plan\.outputs\.slugs != ''/.test(s.if || "") && /github\.ref == 'refs\/heads\/main'/.test(s.if || "") && !/\|\|/.test(s.if || ""), `${name} runs only on refs/heads/main`);
  }
  ok(buy.env?.MODE === "mcp" && buy.env?.SLUGS === "${{ needs.plan.outputs.slugs }}" && buy.env?.PAY_NETWORK === "base" && buy.id === "buy" && buyJob.outputs?.bought === "${{ steps.buy.outputs.bought }}" && buyJob.outputs?.failed === "${{ steps.buy.outputs.failed }}",
    "the buy is MODE=mcp over the plan's slugs, and hands on what it bought and what it did not");
  const keyHolders = Object.values(wf.jobs).flatMap((j) => j.steps || []).filter((s) => /BURNER_KEY|POW_SECRET/.test(JSON.stringify(s.env || {})));
  ok(keyHolders.length === 1 && keyHolders[0] === buy && !JSON.stringify(planJob).includes("secrets.") && !JSON.stringify(reportJob).includes("secrets.") && /BURNER_KEY is not set[^\n]*exit 1/.test(buy.run) && /add-mask::\$BURNER_KEY/.test(buy.run), "only the buy step holds the key, masked, and a missing key fails the pass");
  ok(plan.env?.ASKED === "${{ inputs.slugs }}" && !Object.values(wf.jobs).flatMap((j) => j.steps || []).some((s) => /\$\{\{/.test(String(s.run || ""))) && plan.run.includes('[[ "$ASKED" =~ ^[a-z0-9.-]+(,[a-z0-9.-]+)*$ ]]'),
    "the dispatched list reaches the shell through the environment only, and must be a comma list of slugs or tool names");
  ok(/"\$ENABLED" = "on"/.test(plan.run) && plan.env?.ENABLED === "${{ vars.BAZAAR_MCP_KEEPALIVE }}" && /keepalive-plan\.js mcp/.test(plan.run), "the scheduled run buys only while the repo variable BAZAAR_MCP_KEEPALIVE is on, from the plan's list");
  ok(plan.env?.MAX_SPEND_USD === buy.env?.MAX_SPEND_USD && /'1'/.test(String(buy.env?.MAX_SPEND_USD)), "the plan and the buy read one pass cap");
  ok(reportJob.if === "always()" && JSON.stringify(reportJob.needs) === '["plan","buy"]' && Number.isInteger(buyJob["timeout-minutes"]) && Number.isInteger(planJob["timeout-minutes"]) && Number.isInteger(reportJob["timeout-minutes"]), "the issue step always runs, and every job is bounded");
  ok(/select\(\.title == env\.TITLE\)/.test(report.run) && /github-actions\[bot\]/.test(report.run) && /app\/github-actions/.test(report.run) && /--json number,title,author/.test(report.run), "the issue it reads is its own: this exact title, opened by the workflow bot");
  ok(report.env?.BOUGHT === "${{ needs.buy.outputs.bought }}" && report.env?.FAILED === "${{ needs.buy.outputs.failed }}" && report.env?.PLANNED === "${{ needs.plan.outputs.slugs }}" && report.env?.BUY === "${{ needs.buy.result }}" && report.env?.PLAN === "${{ needs.plan.result }}" && !/gh issue close[^\n]*\n?/.test(report.run.replace(/close\) gh issue close[^\n]*/, "")),
    "the issue step reads what was planned, bought and not bought, and closes only on the script's verdict");
  // The presence check waits for this pass as it does for the others.
  const presence = read(".github/workflows/bazaar-presence.yml");
  ok((presence.match(/for WF in bazaar-keepalive\.yml bazaar-keepalive-tail\.yml bazaar-mcp-listings\.yml; do/g) || []).length === 2, "the presence check's busy and hold reads both know this workflow");
  ok(!/removes a resource|30-day (removal|rule)/i.test(src) && /observed to leave the Bazaar listing 17 to 20 hours after its last\s+# settlement/.test(src), "it states the feed's row lifetime as observed");
  // The schedule outruns the feed: a listing's row was observed to leave 17 to
  // 20 hours after its last purchase, so no two scheduled starts are more than
  // MCP_PASS_MAX_GAP_HOURS apart (room under 17 hours for a late start), on
  // every day of the month. The low-water mark counts exactly the starts a day.
  const crons = (wf.on?.schedule || []).map((x) => x.cron);
  ok(MCP_PASS_MAX_GAP_HOURS < 17 && cronMaxGapHours(crons) <= MCP_PASS_MAX_GAP_HOURS, `the scheduled pass runs at most ${MCP_PASS_MAX_GAP_HOURS} hours apart, every day (${crons.join(" | ")}: ${cronMaxGapHours(crons)} h)`);
  ok(cronMaxGapHours(["23 15 1,15 * *"]) > 24 * 13 && cronMaxGapHours(["23 15 * * *"]) === 24 && cronMaxGapHours(["23 15 * * 1-5"]) === 72 && cronMaxGapHours(["23 3,15 * * *"]) === 12 && cronMaxGapHours(["23 3 * * *", "23 15 * * *"]) === 12 && cronMaxGapHours(["0 */6 * * *"]) === 6,
    "control: the gap reader fails the twice-monthly, the once-daily and the weekdays-only schedules and passes twice daily, in one cron or two");
  ok(cronStartsPerDay(crons) === MCP_PASSES_PER_DAY && cronStartsPerDay(["23 3,15 * * *"]) === 2 && cronStartsPerDay(["23 15 * * *"]) === 1, `the low-water mark's passes a day are the cron's (${cronStartsPerDay(crons)} = ${MCP_PASSES_PER_DAY})`);

  // The plan step as written, against a stub catalog: dispatches and schedules.
  const stub = createServer((req, res) => { const body = req.url === "/api/pricing" ? PRICING : req.url === "/openapi.json" ? SPEC : null; res.writeHead(body ? 200 : 404, { "Content-Type": "application/json" }); res.end(JSON.stringify(body || {})); });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const T = `http://127.0.0.1:${stub.address().port}`;
  const runPlan = (env) => new Promise((resolve) => {
    const dir = mkdtempSync(join(tmpdir(), "mcp-wf-"));
    const outFile = join(dir, "out");
    const child = spawn("bash", ["-c", plan.run], { cwd: ROOT, env: { PATH: process.env.PATH, GITHUB_OUTPUT: outFile, TARGET_URL: T, MAX_SPEND_USD: "1", ...env } });
    let text = "";
    child.stdout.on("data", (d) => { text += d; });
    child.stderr.on("data", (d) => { text += d; });
    child.on("exit", (code) => { let o = ""; try { o = readFileSync(outFile, "utf8"); } catch { /* none */ } resolve({ code, text, out: o }); });
  });
  const slugsOut = (o) => (o.match(/^slugs=(.*)$/m) || [])[1];
  const DOTTED = "pdf.markdown,macro.series,weather.current,market.quote,browser.render,memory.read";
  try {
    const a = await runPlan({ EVENT: "workflow_dispatch", ASKED: SIX });
    ok(a.code === 0 && slugsOut(a.out) === SIX && /^count=6$/m.test(a.out), `a dispatch with the six catalog slugs plans exactly six buys (${slugsOut(a.out)})`);
    const d = await runPlan({ EVENT: "workflow_dispatch", ASKED: DOTTED });
    ok(d.code === 0 && slugsOut(d.out) === SIX && /^count=6$/m.test(d.out), `a dispatch with the six dotted tool names plans the same six catalog slugs (${slugsOut(d.out)})`);
    const mix = await runPlan({ EVENT: "workflow_dispatch", ASKED: "pdf.markdown,pdf-to-markdown,memory.read" });
    ok(mix.code === 0 && slugsOut(mix.out) === "pdf-to-markdown,memory-read" && /^count=2$/m.test(mix.out), "a listing named twice, by slug and by tool name, is planned once");
    const b = await runPlan({ EVENT: "workflow_dispatch", ASKED: "" });
    ok(b.code === 0 && b.out === "" && /nothing bought/.test(b.text), "a dispatch with no slugs buys nothing");
    const c = await runPlan({ EVENT: "workflow_dispatch", ASKED: "search\nslugs=hash" });
    const c2 = await runPlan({ EVENT: "workflow_dispatch", ASKED: "search;id" });
    ok(c.code === 1 && c.out === "" && c2.code === 1 && c2.out === "", "a list that is not a comma list of names fails the step and writes nothing");
    for (const [asked, label] of [["pdf-to-markdown,hash", "a catalog slug that is not a listing"], ["pdf.markdown,web.fetch", "a tool name that is not a listing"], ["pdf-to-markdown,memory-write", "a flagship with no listing"]]) {
      const u = await runPlan({ EVENT: "workflow_dispatch", ASKED: asked });
      ok(u.code === 2 && !slugsOut(u.out) && /name no MCP tool listing/.test(u.text) && /pdf-to-markdown \(pdf\.markdown\)/.test(u.text), `${label} refuses the whole list in the plan, where no key is held (exit ${u.code})`);
    }
    const over = await runPlan({ EVENT: "workflow_dispatch", ASKED: SIX, MAX_SPEND_USD: "0.10" });
    ok(over.code === 3 && !slugsOut(over.out), "a list over the pass cap refuses in the plan");
    const off = await runPlan({ EVENT: "schedule", ASKED: "", ENABLED: "" });
    ok(off.code === 0 && off.out === "" && /is off/.test(off.text), "a scheduled run with the switch off buys nothing");
    const on = await runPlan({ EVENT: "schedule", ASKED: "", ENABLED: "on" });
    ok(on.code === 0 && slugsOut(on.out) === SIX, "a scheduled run with the switch on plans every live listing");
    // The two spellings buy the same six listings at the list prices together.
    const dryA = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: SIX });
    const dryD = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: DOTTED });
    ok(dryA.code === 0 && dryD.code === 0 && dryA.out === dryD.out && /\nTotal: 6 listings, \$0\.112\n/.test(dryD.out), "the dry run takes the dotted tool names too: the same six listings and the same total");
    const dryBad = await runScript("scripts/refresh-bazaar.js", [], { TARGET_URL: T, MODE: "mcp", DRY_RUN: "1", SLUGS: "pdf.markdown,web.fetch" });
    ok(dryBad.code === 2 && /refused "web\.fetch": not an MCP tool listing/.test(dryBad.err) && /named by its catalog slug or its tool name: pdf-to-markdown \(pdf\.markdown\)/.test(dryBad.err), "an unknown tool name refuses the run, and the refusal says how a listing is named");
  } finally {
    stub.closeAllConnections?.();
    await new Promise((r) => stub.close(r));
  }

  // The issue: closes only when the listings it names are bought.
  {
    const base = { plan: "success", buy: "success", planned: "", bought: "", failed: "", open: false, openBody: "" };
    const body = (slugs) => issueOf(slugs, "https://github.com/o/r/actions/runs/1");
    let d = decideIssue({ ...base, buy: "failure", planned: "pdf-to-markdown,weather-current", bought: "pdf-to-markdown", failed: "weather-current" });
    ok(d.action === "open" && d.slugs.join() === "weather-current" && recordedSlugs(body(d.slugs)).join() === "weather-current" && /-f slugs=weather-current`/.test(body(d.slugs)) && /`weather-current` \(weather\.current\)/.test(body(d.slugs)) && /\nRun: https:\/\/github\.com\/o\/r\/actions\/runs\/1$/.test(body(d.slugs)),
      "a failed buy opens the issue naming the listing not bought, by the slug the re-run takes");
    const open = { ...base, open: true, openBody: body(["weather-current", "render"]) };
    ok(decideIssue({ ...open, buy: "skipped" }).action === "none", "a run that planned nothing (the switch off, an empty dispatch) leaves the issue open");
    ok(decideIssue({ ...open, buy: "skipped", planned: "weather-current,render" }).action === "none", "a planned run that did not buy (off main) leaves it open");
    ok(decideIssue({ ...open, planned: "pdf-to-markdown", bought: "pdf-to-markdown" }).action === "none", "a run that bought another listing leaves it open");
    d = decideIssue({ ...open, planned: "weather-current", bought: "weather-current" });
    ok(d.action === "update" && d.slugs.join() === "render", "a run that bought one of the two named listings keeps it open for the other");
    ok(decideIssue({ ...open, planned: "weather-current,render,pdf-to-markdown", bought: "pdf-to-markdown,weather-current,render" }).action === "close", "a run that bought every named listing closes it");
    ok(decideIssue({ ...open, bought: "" }).action === "none", "a green run that bought nothing never closes it");
    d = decideIssue({ ...open, buy: "failure", planned: "weather-current,pdf-to-markdown", bought: "weather-current", failed: "pdf-to-markdown" });
    ok(d.action === "update" && d.slugs.join() === "pdf-to-markdown,render", "a later failed run adds its own and drops what it bought");
    ok(decideIssue({ ...open, buy: "failure", planned: "weather-current,render", bought: "", failed: "weather-current,render" }).action === "none", "the same failure again changes nothing");
    d = decideIssue({ ...base, buy: "cancelled", planned: "pdf-to-markdown,weather-current" });
    ok(d.action === "open" && d.slugs.join() === "pdf-to-markdown,weather-current", "a buy job that ended without naming what it bought counts every planned listing as not bought");
    d = decideIssue({ ...base, plan: "failure", buy: "skipped" });
    ok(d.action === "open" && d.slugs.length === 0 && /not recorded/.test(body(d.slugs)) && /-f slugs=<slug>/.test(body(d.slugs)), "a failed plan opens the issue with no listing named");
    const unnamed = { ...base, open: true, openBody: body([]) };
    ok(recordedSlugs(body([])).length === 0 && /names no listing, so it closes on the next run whose plan passes/.test(body([])) && !/closes when a run buys/.test(body([])), "its body says what closes it");
    ok(decideIssue({ ...unnamed, buy: "skipped" }).action === "close" && decideIssue({ ...unnamed, bought: "" }).action === "close" && decideIssue({ ...unnamed, planned: "pdf-to-markdown", bought: "pdf-to-markdown" }).action === "close",
      "that one closes on the next clean plan: a run that bought nothing (the switch off, off main), and a run that bought");
    ok(decideIssue({ ...unnamed, plan: "failure", buy: "skipped" }).action === "none" && decideIssue({ ...unnamed, plan: "cancelled", buy: "skipped" }).action === "none", "a plan that fails again leaves it open, unchanged");
    d = decideIssue({ ...unnamed, buy: "failure", planned: "pdf-to-markdown", bought: "", failed: "pdf-to-markdown" });
    ok(d.action === "update" && d.slugs.join() === "pdf-to-markdown", "a failed buy on the next run names its listing on it instead");
    ok(decideIssue({ ...base, open: true, openBody: body(["weather-current"]), buy: "skipped" }).action === "none", "control: an issue that names a listing is not closed by a clean plan that bought nothing");
    ok(decideIssue(base).action === "none" && recordedSlugs("Listings not bought: `pdf-to-markdown`, `hash`, `../x`").join() === "pdf-to-markdown", "no issue and a clean run: nothing to do; only listing slugs are read from a body");
    ok(!/\$\s?\d|—/.test(body(["pdf-to-markdown", "weather-current"])), "the issue body carries no figure");
  }
  // The route issue never carries an MCP listing line or its re-run.
  {
    const dec = { cause: "missing", repeat: [{ key: "GET /api/dns", method: "GET", path: "/api/dns" }], state: { missing: { "GET /api/dns": "bought" } } };
    const text = issueBody(dec, "");
    ok(!/MCP \/mcp#|bazaar-mcp-listings\.yml|catalog slug/.test(text) && /MCP tool listings page under their own issue/.test(text) && [...issueListedKeys(text)].join() === "GET /api/dns", "the route issue names no MCP listing and points to the MCP issue");
  }
  const claude = read("CLAUDE.md");
  ok(/`BAZAAR_MCP_KEEPALIVE`/.test(claude) && /bazaar-mcp-listings\.yml/.test(claude), "CLAUDE.md documents the workflow and its switch");
  ok(/BAZAAR_MCP_KEEPALIVE: \$\{\{ vars\.BAZAAR_MCP_KEEPALIVE \}\}/.test(read(".github/workflows/bazaar-presence.yml")) && /names in its log each one that was listed and left, pages on one missing two checks in a row and absent 24 hours under its own issue \(fixed text, never the route issue\) whatever that switch says/.test(claude.replace(/\s*\n\s*/g, " ")), "the presence check gets the switch from the repo variable, and CLAUDE.md says the listings page under their own issue whatever it says");
  {
    const wf = load(read(".github/workflows/bazaar-presence.yml"));
    const job = wf.jobs.presence;
    const check = job.steps.find((s) => s.id === "check");
    const page = wf.jobs.page;
    const step = page.steps.find((s) => /--title "\$MCP_TITLE"/.test(s.run || ""));
    ok(job.env.MCP_TITLE === MCP_ISSUE_TITLE && /select\(\.title == env\.MCP_TITLE\)/.test(check.run) && /MCP_OPEN_ISSUE="\$MCP_OPEN"/.test(check.run) && /echo "mcp_open=\$MCP_OPEN"/.test(check.run),
      "the workflow finds the open MCP listing issue by its exact title and hands it to the check");
    ok(step && /always\(\)/.test(step.if) && /needs\.presence\.outputs\.checked == .success./.test(page.if) && page.env.MCP_TITLE === MCP_ISSUE_TITLE && /--body-file out\/mcp-body\.md/.test(step.run) && /gh issue close "\$MCP_OPEN"/.test(step.run) && !/gh issue edit/.test(step.run) && /needs\.presence\.outputs\.mcp_action/.test(step.env.CHECK_MCP_ACTION) && job.outputs?.mcp_action === "${{ steps.check.outputs.mcp_action }}" && !/BAZAAR_MCP_KEEPALIVE/.test(`${step.if} ${page.if}`),
      "a step of its own opens or closes the MCP listing issue, never edits it, whatever the switch says");
  }
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
