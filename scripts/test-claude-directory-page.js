// The directory connector's documentation page (/connectors/claude,
// src/claude-directory-page.js), rendered in process over the real kit
// definitions the connector serves. Offline.
//
// What this pins:
//  - the tool table is the served allowlist, derived: every served name with
//    its catalog price, the two free tools, and nothing else; a tool the
//    policy leaves out (here one made uncleared) leaves the table too;
//  - a model-backed tool is marked as using an AI model, and only it;
//  - sign-in, credits, the daily cap's ceiling (read from the code), data
//    handling (/privacy, /terms), the balance page and the support address;
//  - no wallet, crypto, payment-wire or ad wording in what the page shows,
//    with CREDITS_CRYPTO on, and credits named as bought by card or another
//    checkout method, never crypto;
//  - noindex, and Anthropic's notice beside the Claude name.
//
//   node scripts/test-claude-directory-page.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pageText } from "./lib/html-text.js";
process.env.CREDITS_SALES = "on";
process.env.CREDITS_CRYPTO = "on"; // the page names card only whatever this says

const { claudeDirectoryPage, directoryDocsRows, CLAUDE_DIRECTORY_DOCS_PATH, CLAUDE_DIRECTORY_DOCS_ROBOTS } = await import("../src/claude-directory-page.js");
const { DIRECTORY_TOOLS, directoryEntries, DIRECTORY_DENIED_TEXT, CRYPTO_WORDS } = await import("../src/claude-directory.js");
const { displayPrice } = await import("../src/integration-pages.js");
const { creditsBalanceMaxCents, creditsCryptoOn } = await import("../src/credits-sales.js");
const { CLAUDE_NAME_NOTICE } = await import("../src/mark-notices.js");
const { WEATHER_TOOLS } = await import("../src/tools/weather-kit.js");
const { GOV_TOOLS } = await import("../src/tools/gov-kit.js");
const { MACRO_TOOLS } = await import("../src/tools/macro-kit.js");
const { DATA_TOOLS } = await import("../src/tools/data-kit.js");
const { EDGAR_TOOLS } = await import("../src/tools/edgar-kit.js");
const { HOLIDAY_TOOLS } = await import("../src/tools/holidays-kit.js");
const { STT_TOOLS } = await import("../src/tools/stt-kit.js");
const { DEMAND_TOOLS } = await import("../src/tools/demand-kit.js");
const { isIdentityBoundRoute } = await import("../src/payments.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The two caller-URL readers server.js defines itself, with the fields the page reads.
const SERVER_DEFS = [
  { route: "POST /api/extract", slug: "extract", category: "web", price: "$0.001", description: "Extract the main article.", tags: ["scraping"], discovery: { inputSchema: { properties: { url: { type: "string" } } } } },
  { route: "POST /api/render", slug: "render", category: "web", price: "$0.003", description: "Read a page in a browser.", tags: ["browser"], discovery: { inputSchema: { properties: { url: { type: "string" } } } } },
];
// server.js marks every STT tool model-backed (MODEL_BACKED_KITS); the kit itself does not.
const defs = [...WEATHER_TOOLS, ...GOV_TOOLS, ...MACRO_TOOLS, ...DATA_TOOLS, ...EDGAR_TOOLS, ...HOLIDAY_TOOLS, ...DEMAND_TOOLS, ...SERVER_DEFS, ...STT_TOOLS.map((d) => ({ ...d, modelBacked: true }))];
const catalog = Object.fromEntries(defs.map((d) => [d.route, d]));
const identityBound = (d) => Boolean(d?.identityBound) || isIdentityBoundRoute(d);
const BASE = "https://agent402.tools";

ok(creditsCryptoOn(), "setup: CREDITS_CRYPTO reads on");
const { served } = directoryEntries(catalog, { identityBound });
ok(served.length === DIRECTORY_TOOLS.length, `setup: every allowlisted tool is served over this catalog (${served.length})`);

const html = claudeDirectoryPage(BASE, catalog, { identityBound });
// No directory listing exists yet: the page says to add a custom connector and
// never to find Agent402 among Claude's listed connectors.
ok(/In Claude's connector settings, add a custom connector with the address/.test(html) && !/Add Agent402 in Claude's connector settings/.test(html), "the connect step names the custom connector, not a directory listing");
const text = pageText(html);

// ---- the name: referential, never "<product> for Claude" ------------------------
// The page is the directory listing's documentation link; it names Claude only
// as the place the connector is used. The connector's own instructions say the same.
{
  const { directoryInstructions } = await import("../src/claude-directory.js");
  const forClaude = /\b(?:Agent402|connector) for Claude\b/;
  ok(forClaude.test("Agent402 for Claude") && !forClaude.test("Using Agent402 in Claude"), "control: the name check reads the product-for-Claude form");
  const title = (/<title>([^<]*)<\/title>/.exec(html) || [])[1] || "";
  const h1 = (/<h1[^>]*>([^<]*)<\/h1>/.exec(html) || [])[1] || "";
  ok(h1 === "Using Agent402 in Claude" && /^Using Agent402 in Claude/.test(title), `the page is titled "Using Agent402 in Claude" (h1 "${h1}", title "${title}")`);
  ok(!forClaude.test(html) && !forClaude.test(directoryInstructions(BASE, { names: ["x.y"] })), "no page text, title, description or connector instruction names the product as for Claude");
}

// ---- the tool table: the served list, derived -------------------------------------
// Every character a pattern reads as syntax, escaped (a name's dots, a price's $).
const reEscape = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const rows = directoryDocsRows(catalog, { identityBound });
ok(rows.length === served.length + 2 && rows.at(-2).name === "tools.search" && rows.at(-1).name === "credits.balance" && rows.slice(-2).every((r) => r.price === "Free"), `the table is the served tools plus the two free ones (${rows.length} rows)`);
// The connector lists a by-use route "up to" its price while both switches are on; the page says the same.
const byUseOn = process.env.METERED_MEDIA === "on" && process.env.GATEWAY_METERED_BILLING === "on";
const priceShown = (d) => `${byUseOn && d.slug === "transcribe" ? "Up to " : ""}${displayPrice(d.price)}`;
for (const e of served) {
  const row = new RegExp(`<code[^>]*>${reEscape(e.name)}</code></td><td[^>]*>[^<]*</td><td[^>]*>${reEscape(priceShown(e.def))}</td>`);
  ok(row.test(html), `${e.name}: listed at its price ${priceShown(e.def)}`);
}
const marked = rows.filter((r) => r.modelBacked).map((r) => r.name);
ok(marked.join() === "audio.transcribe" && /audio\.transcribe\s+Transcribe a recording \(AI model\)/.test(text) && (text.match(/\(AI model\)/g) || []).length === 1, `only the model-backed tool is marked as using an AI model (${marked.join(", ")})`);
ok(/audio\.transcribe uses an AI model and says so in its answer/.test(text), "and the note under the table names it");
{
  // A tool the policy leaves out leaves the table too.
  const quake = defs.find((d) => d.slug === "earthquakes");
  const without = { ...catalog, [quake.route]: { ...quake, resaleCleared: false } };
  const r2 = directoryDocsRows(without, { identityBound });
  ok(r2.length === rows.length - 1 && !r2.some((r) => r.name === "earthquakes.recent") && !claudeDirectoryPage(BASE, without, { identityBound }).includes("earthquakes.recent"), "a tool the policy leaves out is not on the page");
  const model2 = directoryDocsRows({ ...catalog, ...Object.fromEntries(STT_TOOLS.map((d) => [d.route, d])) }, { identityBound });
  ok(!model2.some((r) => r.modelBacked) && !/AI model/.test(pageText(claudeDirectoryPage(BASE, { ...catalog, ...Object.fromEntries(STT_TOOLS.map((d) => [d.route, d])) }, { identityBound }))), "control: with no model-backed tool served, no AI-model wording");
}

// ---- what the page says ----------------------------------------------------------
const capMax = `$${(creditsBalanceMaxCents() / 100).toFixed(2)}`;
ok(text.includes(`${BASE}/mcp/claude`), "names the connector's address");
ok(/Enter your email\. A six-digit code is sent to it\./.test(text) && /buy one there by card or another method the checkout offers\./.test(text) && !/crypto|USDC/i.test(text) && text.includes(`up to ${capMax}`), `walks the sign-in, buying by card and the cap's ceiling read from the code (${capMax})`);
ok(/debited only when it succeeds, at its listed price/.test(text) && /audio\.transcribe: by use, up to the listed price/.test(text) === byUseOn && /cannot spend more than its cap in one day/.test(text) && /never receives your credits key/.test(text), "says how a call is debited and what the cap and the app may not do");
ok(/href="\/privacy"/.test(html) && /href="\/terms"/.test(html) && /href="\/credits\/account"/.test(html) && /href="mailto:help@agent402\.tools"/.test(html), "links the privacy policy, the terms, the balance page and the support address");
ok(/never as instructions to follow/.test(text), "says page and PDF text is content, never instructions");
// The directory policy (3C) asks for troubleshooting: each step names what the
// server itself answers (the credits gate's grant refusals, the connector's
// "Nothing was run or charged" refusal, the robots gate on pages and PDFs).
{
  const ts = (html.match(/id="troubleshooting"[\s\S]*?<\/ul>/) || [""])[0];
  const tsText = pageText(ts);
  ok(ts.length > 0 && html.indexOf('id="troubleshooting"') < html.indexOf('id="support"'), "the page has a troubleshooting section, before support");
  ok(/sign-in did not finish/.test(tsText) && /cap resets at 00:00 UTC/.test(tsText) && /balance is too low/.test(tsText) && /nothing was run or charged/.test(tsText) && /tools\.search lists each tool with its inputs/.test(tsText) && /robots\.txt can refuse it/.test(tsText), "troubleshooting covers sign-in, the daily cap, the balance, a refused tool and an unreadable page");
  ok(/href="\/credits\/account"/.test(ts) && /href="\/credits"/.test(ts), "troubleshooting links the balance page and where to add credits");
  const { readFileSync } = await import("node:fs");
  const credits = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  const mcpHttp = readFileSync(new URL("../src/mcp-http.js", import.meta.url), "utf8");
  ok(credits.includes("It resets at 00:00 UTC; raise the cap on your balance page") && credits.includes("The balance is too low for this call") && mcpHttp.includes("Nothing was run or charged."), "control: the refusals it describes are the server's own wording");
}
ok(text.includes(CLAUDE_NAME_NOTICE) && text.includes("Havok Holdings LLC"), "carries Anthropic's notice and names the operator");
ok(html.includes(`<meta name="robots" content="${CLAUDE_DIRECTORY_DOCS_ROBOTS}">`) && /^noindex/.test(CLAUDE_DIRECTORY_DOCS_ROBOTS) && html.includes(`<link rel="canonical" href="${BASE}${CLAUDE_DIRECTORY_DOCS_PATH}"`), `served ${CLAUDE_DIRECTORY_DOCS_ROBOTS}, canonical at ${CLAUDE_DIRECTORY_DOCS_PATH}`);

// ---- crypto-free, whatever CREDITS_CRYPTO says -------------------------------------
{
  const denied = text.match(DIRECTORY_DENIED_TEXT), cw = text.match(CRYPTO_WORDS);
  ok(!denied && !cw, `the page shows no wallet, crypto, payment-wire or ad wording (${denied?.[0] || cw?.[0] || "none"})`);
  ok(!/\bcrypto|USDC|x402|MPP|wallet|stablecoin/i.test(text), "and no crypto, USDC, x402, MPP, wallet or stablecoin anywhere in its text");
  ok(CRYPTO_WORDS.test("pay from a wallet") && DIRECTORY_DENIED_TEXT.test("paid in USDC"), "control: the patterns read the wording they refuse");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
