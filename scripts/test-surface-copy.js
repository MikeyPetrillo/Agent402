// Surface-copy gate: every surface that names what Agent402 IS must name the
// category (Agentic Finance / AIFI) and BOTH payment wires (x402 and MPP).
//
// Why a gate and not a sweep: on 2026-08-18 a hand sweep found the site (134
// pages) fully positioned but the eight JS adapters + the Python adapter, the
// hosted MCP serverInfo/instructions, /api/pricing's description, and 25 wiki
// pages still single-wire or moniker-less - copy that had been updated once by
// hand on the "main" surfaces and never on the long tail. The sweep is now this
// file, so a new package, wiki page or connector string that ships without the
// positioning fails CI instead of quietly reading as x402-only.
//
// Offline: reads the repo, calls the pure text generators (llms.txt, MCP
// instructions), never boots a server or touches the network.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { llmsTxt } from "../src/seo.js";
import { MCP_SERVER_DESCRIPTION as HOSTED_DESC, mcpInitializeInstructions as hostedInstructions } from "../src/mcp-flagship.js";
import { MCP_SERVER_DESCRIPTION as STDIO_DESC, mcpInitializeInstructions as stdioInstructions } from "../mcp/output-schemas.js";
import { serverSource } from "./lib/server-source.js";
import { oursMs } from "./lib/ours-clock.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const hasAifi = (s) => /Agentic Finance/.test(s);
const hasMpp = (s) => /\bMPP\b/.test(s);
const hasX402 = (s) => /x402/i.test(s);
const all3 = (s) => hasAifi(s) && hasMpp(s) && hasX402(s);

// --- npm packages: description + keywords ---------------------------------------
const pkgDirs = ["mcp", "client", "tollbooth", ...readdirSync(join(ROOT, "adapters")).map((d) => `adapters/${d}`).filter((d) => existsSync(join(ROOT, d, "package.json")))];
for (const d of pkgDirs) {
  const pkg = JSON.parse(read(`${d}/package.json`));
  ok(all3(pkg.description || ""), `${d}/package.json description names Agentic Finance + MPP + x402`);
  // npm's registry (and npmjs.com, and `npm view`) TRUNCATE description at 255
  // characters - measured 2026-08-18: agent402-mcp's MPP mention sat at char
  // 700+ and was invisible everywhere npm shows it. All three must land early.
  ok(all3((pkg.description || "").slice(0, 255)), `${d}/package.json description names all three within npm's 255-char cut`);
  const kw = (pkg.keywords || []).map((k) => String(k).toLowerCase());
  ok(kw.includes("aifi") && kw.includes("agentic-finance") && kw.includes("mpp") && kw.includes("x402"), `${d}/package.json keywords carry aifi, agentic-finance, mpp, x402`);
  // A keyword list is a short index, not a second description: at most 25,
  // none repeated.
  ok(kw.length <= 25 && new Set(kw).size === kw.length, `${d}/package.json lists at most 25 distinct keywords (${kw.length})`);
  const readme = read(`${d}/README.md`);
  ok(hasAifi(readme.slice(0, 2500)) && hasMpp(readme.slice(0, 2500)), `${d}/README.md lead (first 2.5k chars) names Agentic Finance + MPP`);
}
// Python adapter (PyPI)
if (existsSync(join(ROOT, "adapters/langchain-py/pyproject.toml"))) {
  const py = read("adapters/langchain-py/pyproject.toml");
  const desc = (py.match(/^description = "(.*)"$/m) || [])[1] || "";
  ok(all3(desc), "adapters/langchain-py/pyproject.toml description names Agentic Finance + MPP + x402");
  const kwLine = (py.match(/^keywords = \[(.*)\]$/m) || [])[1] || "";
  ok(/"aifi"/.test(kwLine) && /"mpp"/.test(kwLine) && /"agentic-finance"/.test(kwLine), "langchain-py keywords carry aifi, mpp, agentic-finance");
  const readme = read("adapters/langchain-py/README.md");
  ok(hasAifi(readme.slice(0, 2500)) && hasMpp(readme.slice(0, 2500)), "adapters/langchain-py/README.md lead names Agentic Finance + MPP");
}
// MCP registry manifest
const serverJson = JSON.parse(read("mcp/server.json"));
ok(all3(serverJson.description || ""), "mcp/server.json description names Agentic Finance + MPP + x402");

// --- repo README + docs ----------------------------------------------------------
ok(all3(read("README.md").slice(0, 3000)), "README.md lead names Agentic Finance + MPP + x402");
ok(all3(read("docs/ecosystem-listings.md")), "docs/ecosystem-listings.md (listing copy) names all three");

// --- wiki: every page names MPP; identity pages name the moniker ------------------
const wikiPages = readdirSync(join(ROOT, "wiki")).filter((f) => f.endsWith(".md"));
const wikiMissingMpp = wikiPages.filter((f) => f !== "_Sidebar.md" && !hasMpp(read(`wiki/${f}`)));
ok(wikiMissingMpp.length === 0, `every wiki page names MPP (missing: ${wikiMissingMpp.join(", ") || "none"})`);
for (const f of ["Home.md", "_Sidebar.md", "_Footer.md", "Agentic-Finance.md", "Paying-with-MPP.md", "Paying-with-x402.md"]) {
  ok(hasAifi(read(`wiki/${f}`)), `wiki/${f} names Agentic Finance`);
}
ok(hasMpp(read("wiki/_Footer.md")) && hasX402(read("wiki/_Footer.md")), "wiki/_Footer.md (every wiki page's footer) names both wires");

// --- connectors: serverInfo description + initialize instructions ------------------
ok(HOSTED_DESC === STDIO_DESC, "hosted and stdio MCP server descriptions are byte-identical (one source of truth per surface, kept in sync)");
ok(all3(HOSTED_DESC), "MCP serverInfo.description names Agentic Finance + MPP + x402");
const hi = hostedInstructions("https://example.test"), si = stdioInstructions("https://example.test");
ok(all3(hi) && all3(si), "MCP initialize instructions (hosted + stdio) name Agentic Finance + MPP + x402");
ok(hi === si, "hosted and stdio initialize instructions are byte-identical");
{
  const hd = hostedInstructions("https://example.test", { decide: true }), sd = stdioInstructions("https://example.test", { decide: true });
  ok(hd === sd && /decide\.plan/.test(hd) && /decide\.execute/.test(hd), "with the decide tools listed, both instruction copies name decide.plan and decide.execute, identically");
  ok(!/decide\.plan/.test(hi), "without them, the instructions never name a tool the connector does not list");
}
// The published package describes the hosted service: its hosted line is the
// one the hosted connector renders for the same wires, and the package renders
// it with the wires the hosted service takes in the call (both).
{
  const { HOSTED_CONNECTOR_WIRES } = await import("../mcp/output-schemas.js");
  const hostedLine = (t) => t.split("\n").find((l) => l.startsWith("Hosted connector")) || "";
  for (const x402 of [false, true]) for (const mpp of [false, true]) {
    for (const o of [{ cardConnector: true }, { creditsKey: false }]) {
      const h = hostedLine(hostedInstructions("https://example.test", { x402, mpp, ...o }));
      ok(h === hostedLine(stdioInstructions("https://example.test", { x402, mpp, ...o })) && (o.cardConnector ? /other tools paid from prepaid credits, with no wallet, at https:\/\/example\.test\/mcp\/credits, or/.test(h) : !/credits/.test(h)), `both copies' hosted line names the credits connector first where it is offered, and no credits key where the server takes none (${h.slice(0, 130)})`);
    }
    ok(hostedLine(hostedInstructions("https://example.test", { x402, mpp })) === hostedLine(stdioInstructions("https://example.test", { x402, mpp })),
      `the stdio package's hosted line matches the hosted connector's with x402 ${x402 ? "on" : "off"} and MPP ${mpp ? "on" : "off"}`);
  }
  ok(HOSTED_CONNECTOR_WIRES.x402 === true && HOSTED_CONNECTOR_WIRES.mpp === true, "the package names both wires for the hosted service");
  const published = hostedLine(stdioInstructions("https://example.test", HOSTED_CONNECTOR_WIRES));
  ok(published.includes("other tools paid in the call over x402 or MPP from a wallet)") && !/wallet on the npm package/.test(published), `the published hosted line names both wires (${published.slice(0, 100)})`);
  ok(/const instructionsFor = \(stock, card = false, \{ creditsKey = true, cardConnector = false \} = \{\}\) => mcpInitializeInstructions\(BASE, \{ \.\.\.hostedConnectorWiresFor\(BASE\), demand: true, stock, card, credits: CREDITS_ONLY, freePow: PREFER_POW, creditsKey, cardConnector \}\);/.test(read("mcp/index.js")) && /name: META_MCP_NAMES\.request_tool,/.test(read("mcp/index.js")), "the stdio server renders its instructions with the wires of the server it points at, and names demand.request, which it lists");
  // market.quote is named only while it is listed: the text is rebuilt from
  // the first-class list after every catalog read (mcp/test.js reads both states).
  ok((read("mcp/index.js").match(/curated = requested\.map\(\(slug\) => catalog\.get\(slug\)\)\.filter\(Boolean\);\n\s*syncInstructions\(\);/g) || []).length === 2, "the stdio server rebuilds its instructions after each catalog read");
  ok(!/market\.quote/.test(stdioInstructions("https://example.test")) && /market\.quote/.test(stdioInstructions("https://example.test", { stock: true })), "the stdio instructions name market.quote only with the stock flag");
  ok(!/demand\.request/.test(stdioInstructions("https://example.test", { demand: false })) && /demand\.request/.test(stdioInstructions("https://example.test")) && hostedInstructions("https://example.test", { demand: false }) === stdioInstructions("https://example.test", { demand: false }), "demand: false drops demand.request from both copies alike");
  const { hostedConnectorWiresFor, HOSTED_SERVICE_URL } = await import("../mcp/output-schemas.js");
  ok(HOSTED_SERVICE_URL === "https://agent402.tools" && hostedConnectorWiresFor("https://agent402.tools") === HOSTED_CONNECTOR_WIRES && hostedConnectorWiresFor("https://agent402.tools/") === HOSTED_CONNECTOR_WIRES,
    "the hosted service's URL gets both wires");
  // Closing slashes are counted off the end (no pattern): any number of them reads as the same address, and a long run costs its length and no more.
  {
    const t0 = oursMs();
    const long = hostedConnectorWiresFor(`https://agent402.tools${"/".repeat(200_000)}`) === HOSTED_CONNECTOR_WIRES && Object.keys(hostedConnectorWiresFor(`${"/".repeat(200_000)}x`)).length === 0;
    ok(long && oursMs() - t0 < 1000 && hostedConnectorWiresFor("https://agent402.tools///") === HOSTED_CONNECTOR_WIRES && Object.keys(hostedConnectorWiresFor("https://agent402.tools/x/")).length === 0 && Object.keys(hostedConnectorWiresFor("/")).length === 0 && Object.keys(hostedConnectorWiresFor(null)).length === 0,
      "closing slashes on the service URL are dropped whatever their number, and no other address gets the wires");
    const { mintFundLink } = await import("../mcp/fund-link.js");
    const asked = [];
    const signer = { address: "0x0000000000000000000000000000000000000001", signMessage: async () => "0x" };
    for (const base of ["https://svc.example", "https://svc.example/", "https://svc.example///", "https://svc.example/sub//"]) await mintFundLink({ base, caip: "eip155:8453", signer, fetchImpl: async (url) => { asked.push(url); return new Response("{}", { status: 404, headers: { "content-type": "application/json" } }); } });
    ok(JSON.stringify(asked) === JSON.stringify(["https://svc.example/api/onramp-session", "https://svc.example/api/onramp-session", "https://svc.example/api/onramp-session", "https://svc.example/sub/api/onramp-session"]), `the funding link is asked at the base without its closing slashes (${asked.join(" ")})`);
  }
  for (const self of ["https://my-agent402.example", "http://127.0.0.1:3000", "https://agent402.tools.evil.example", ""]) {
    const line = hostedLine(stdioInstructions(self || "https://x.example", hostedConnectorWiresFor(self)));
    ok(!/x402|MPP/.test(line) && /other tools run on the npm package, most paid by a credits key and all by a wallet/.test(line), `a self-host URL's hosted line names no wire (${self || "empty"}: ${line.slice(0, 90)})`);
  }
}
ok(/positioning: `\$\{leadSentence\(\{ mpp: mppMethodsSummary\(\)\.enabled, receipts: receiptsServed\(\) \}\)\} \$\{SUPPORT_LINE\} It is the applied layer of Agentic Finance/.test(read("src/mcp-http.js")), "hosted describe_server carries a positioning field that leads with the lead sentence and names Agentic Finance");
ok((read("mcp/index.js").match(/positioning: `[^`]*Agentic Finance[^`]*MPP/g) || []).length >= 2, "stdio describe payloads (both aliases) carry Agentic Finance + MPP positioning");

// --- prominence (2026-08-18, the operator): the BRAND leads; the AIFI acronym lives only on the
// definitional pages (/agentic-finance, /glossary, the post, the card), never in a
// <title>, OpenAPI title, serverInfo/package/manifest description or the homepage hero.
{
  const home = read("src/ledger-home.js");
  const { LEAD_TITLE } = await import("../src/positioning.js");
  ok(/const title = LEAD_TITLE;/.test(home) && LEAD_TITLE.startsWith("Agent402: ") && !/AIFI/.test(LEAD_TITLE), "homepage <title> leads with the brand word Agent402 (the entity Google must tie to this domain) and carries no AIFI acronym");
  ok(!/<h1[^>]*>[^<]*Agentic Finance/.test(home), "homepage hero H1 is not the category name");
  ok(/title: "Agent402\.tools",/.test(read("src/pages.js")), "openapi.json title is the plain product name Agent402.tools");
  // The front door's lead (src/front-door-copy.js, its card sentence on its switch) opens it, then the first call and the lead sentence.
  ok(/`\$\{frontDoorLead\(\{ mpp: Boolean\(mppShort\) \}\)\}\$\{cardPaySentence\(baseUrl\) \? ` \$\{cardPaySentence\(baseUrl\)\}` : ""\} \$\{frontDoorOneLine\(originCatalog\)\} \$\{leadSentence\(\{ mpp: Boolean\(mppShort\), receipts: receiptsServed\(\) \}\)\} \$\{SUPPORT_LINE\} /.test(read("src/pages.js")), "openapi.json description opens with the front door's lead, then the first call, the lead sentence (wires and receipts from their switches) and the supporting line");
  {
    const line = read("src/pages.js").split("\n").find((l) => l.includes("${SUPPORT_LINE} The open-source")) || "";
    const n = (line.match(/500\+/g) || []).length;
    ok(n === 0, `openapi.json description types no "500+" of its own beside the supporting line (${n})`);
  }
  // It opens with the front door's lead (scripts/test-positioning.js), which names Agent402 in its second sentence.
  ok(!/AIFI/.test(HOSTED_DESC) && /^Your AI can read about the world\. Agent402 /.test(HOSTED_DESC), "MCP serverInfo.description names Agent402 in its lead, no acronym");
  for (const d of pkgDirs) ok(!/AIFI/.test(JSON.parse(read(`${d}/package.json`)).description), `${d} description carries no AIFI acronym`);
  ok(!/AIFI/.test(serverJson.description), "mcp/server.json description carries no AIFI acronym");
  ok(!/AIFI/.test(read("README.md").split("\n")[0]), "README H1 carries no AIFI acronym");
}

// --- machine surfaces ---------------------------------------------------------------
const llms = llmsTxt("https://example.test", {});
ok(all3(llms.slice(0, 4000)), "llms.txt lead names Agentic Finance + MPP + x402");
ok(/description: `\$\{serviceName\(\)\} - pay-per-call tools[^`]*MPP[^`]*Agentic Finance/.test(serverSource()), "/api/pricing description leads with Agent402 and names MPP + Agentic Finance");
ok(all3(read("src/discovery.js")), "/.well-known/x402 manifest source names Agentic Finance + MPP + x402");
ok(hasAifi(read("src/agentic-finance.js")) && hasAifi(read("src/glossary.js")), "category + glossary pages exist");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
