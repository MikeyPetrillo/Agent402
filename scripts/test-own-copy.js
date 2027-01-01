// A self-hosted copy speaks as its own operator, and refuses the settings a
// first boot gets wrong.
//
// Offline: the boot settings (src/boot-settings.js), the text a copy sends as
// its own (src/own-copy.js: every mail builder, the card checkout), the
// sample tool the docs print, and the reader scripts/check-own-copy.js runs.
// Booted: bad settings stop the boot with one line and no secret in it; a paid
// server with every OPERATOR_* set names itself in its machine documents,
// lists only its own networks, and carries no text of the hosted company on
// any page its sitemap or docs list.
// The hosted service's own pages: scripts/test-hosted-render-unchanged.js.
import "./lib/offline-stores.js";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { oursMs } from "./lib/ours-clock.js";
import { ownSamples } from "../src/own-samples.js";
import { bootPaidServer } from "./lib/paid-boot.js";
import { ownStoreEnv } from "./lib/own-stores.js";
import { checkOwnCopy, hostedTextIn, sitemapPaths, FIXED_PATHS } from "./lib/own-copy-check.js";
import { looksLikeWalletSecret, printableSetting, walletAddressProblem, portProblem, baseUrlProblem, bootSettingProblems, freeModeNote, listenErrorText } from "../src/boot-settings.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const HOSTED = { BASE_URL: "https://agent402.tools" };
const OWN = {
  BASE_URL: "https://tools.example.com", TEST_RENDER_AS_HOSTED: "", WALLET_ADDRESS: "0xa5460681b007D3322a697ac50c027574ffcA7D73", WALLET_ENS: "example-ops.base.eth",
  OPERATOR_NAME: "Example Tools", OPERATOR_LEGAL_ENTITY: "Example Tools Ltd", OPERATOR_SITE_NAME: "ExampleHub", OPERATOR_CONTACT_EMAIL: "ops@example.org", SECURITY_CONTACT_EMAIL: "sec@example.org",
  OPERATOR_TERMS_URL: "https://example.org/terms", OPERATOR_PRIVACY_URL: "https://example.org/privacy", OPERATOR_REFUND_URL: "https://example.org/refunds",
};

// --- Where a sentence opens -----------------------------------------------------
{
  const { ownNames } = await import("../src/own-copy.js");
  const env = { PORT: "0" }; // no name set: "this server", with a capital where a sentence opens
  const earlier = /(?:^|[.!?]["')\]]?\s+|<(?:h[1-6]|p|li|td|th|div|title|summary|dd|dt|figcaption|button)\b[^>]{0,300}>\s*|\n\s*\n\s*|\n\s*[#>*-]+\s+)(?:<(?:a|b|strong|em|i|span)\b[^>]{0,300}>\s*)*$/;
  const parts = ["\n", " ", "\r", "\u00a0", "#", ".", "x", "<p>", "<b>"];
  let texts = [""], apart = [], tried = 0;
  for (let n = 0; n < 5; n++) {
    texts = texts.flatMap((t) => parts.map((p) => t + p));
    const open = texts.filter((t) => !/[.x]$/.test(t)); // a name right after one of these is part of a word
    const whole = open.map((t) => `x${t}Agent402 is up`);
    for (let i = 0; i < whole.length; i++) { tried++; const want = earlier.test(`x${open[i]}`) ? "This server" : "this server"; if (ownNames(whole[i], env) !== `x${open[i]}${want} is up`) apart.push(JSON.stringify(open[i])); }
  }
  ok(tried > 50_000 && apart.length === 0, `${tried} openings read as before (${apart.slice(0, 5).join(" ")})`);
  for (const [name, run] of [["line breaks", "\n"], ["spaced line breaks", " \n"], ["Windows line breaks", "\r\n"]]) {
    const text = `${run.repeat(Math.floor(690 / run.length))}x Agent402 is `.repeat(40);
    const t0 = oursMs(); ownNames(text, env); const ms = oursMs() - t0;
    ok(ms < 1000, `a long run of ${name} is read once (${ms.toFixed(0)} ms for 40)`);
  }
}

// --- The boot settings --------------------------------------------------------
const KEYISH = `0x${"ab12".repeat(16)}`; // a made-up value with a key's shape
{
  ok(looksLikeWalletSecret(KEYISH) && looksLikeWalletSecret(KEYISH.slice(2)) && looksLikeWalletSecret(`"${KEYISH}"`) && looksLikeWalletSecret(Array(12).fill("apple").join(" ")) && looksLikeWalletSecret(`S${"A".repeat(55)}`) && looksLikeWalletSecret(`[${Array(64).fill(7).join(",")}]`), "a value shaped like a private key, a seed or a recovery phrase is recognized");
  ok(![OWN.WALLET_ADDRESS, "example.eth", "", `G${"A".repeat(55)}`, "A".repeat(58), "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"].some(looksLikeWalletSecret), "control: an address or a name is not");
  ok(!printableSetting(KEYISH).includes("ab12") && printableSetting("0x12") === '"0x12"', "a setting is printed without a secret");
  const [p] = bootSettingProblems({ WALLET_ADDRESS: KEYISH });
  ok(/^WALLET_ADDRESS looks like a private key/.test(p) && /exposed/.test(p) && /0x and 40 hexadecimal/.test(p) && !p.includes("ab12"), "the message says what it looks like, that it is exposed if shared, and what an address looks like");
  for (const name of ["SOLANA_WALLET_ADDRESS", "STELLAR_WALLET_ADDRESS", "ALGORAND_WALLET_ADDRESS", "WALLET_ENS"]) ok(bootSettingProblems({ [name]: KEYISH }).length === 1, `${name} is checked too`);
  ok(walletAddressProblem(OWN.WALLET_ADDRESS) === null && !walletAddressProblem(`${KEYISH}0`).includes("ab12"), "a value that is not an address is never repeated");
  ok(["", undefined, "0", "3000", "65535"].every((v) => portProblem(v) === null) && ['"4504"', "65536", "abc", "-1", "80.5", " 80"].every((v) => /PORT must be a number from 1 to 65535/.test(portProblem(v))), "PORT is a number from 1 to 65535 (0 is kept for the suites)");
  ok(["", undefined, "https://tools.example.com", "http://127.0.0.1:3000"].every((v) => baseUrlProblem(v) === null) && /BASE_URL=https:\/\/tools\.example\.com$/.test(baseUrlProblem("tools.example.com")), "BASE_URL needs its scheme, and the message writes it out");
  ok(["1", "yes", "TRUE", '"true"'].every((v) => /paid mode/.test(freeModeNote({ FREE_MODE: v }))) && ["true", "", "false", "0", undefined].every((v) => freeModeNote({ FREE_MODE: v }) === null), "FREE_MODE other than true stays paid and says so");
  ok(/port 80 is already in use/.test(listenErrorText({ code: "EADDRINUSE" }, 80)) && /1024/.test(listenErrorText({ code: "EACCES" }, 80)), "a listen error is one sentence");
}
const bootEnv = (label, env) => ({ ...process.env, ...ownStoreEnv(label), TEST_RENDER_AS_HOSTED: "", FREE_MODE: "true", PORT: "0", BASE_URL: "", REDIS_URL: "", STATE_DATABASE_URL: "", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", REVENUE_WARMUP: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", MONITOR_SCHEDULER: "off", ...env });
for (const [label, env, re] of [
  ["key", { WALLET_ADDRESS: KEYISH }, /ERROR: WALLET_ADDRESS looks like a private key/],
  ["port", { PORT: '"4504"' }, /ERROR: PORT must be a number/],
  ["base", { BASE_URL: "tools.example.com" }, /ERROR: BASE_URL is not a web address/],
]) {
  const r = spawnSync(process.execPath, ["src/server.js"], { cwd: ROOT, encoding: "utf8", timeout: 120_000, env: bootEnv(`own-copy-${label}`, env) });
  const out = `${r.stdout}\n${r.stderr}`;
  ok(r.status === 1 && re.test(out) && !/listening on/.test(out) && !/^\s+at /m.test(out) && !out.includes("ab12ab12"), `a bad ${label} setting stops the boot with one line (exit ${r.status})`);
}
{
  const holder = createServer();
  await new Promise((r) => holder.listen(0, "::", r));
  const port = holder.address().port;
  const child = spawn(process.execPath, ["--import", "./scripts/lib/loopback-only-preload.js", "src/server.js"], { cwd: ROOT, env: bootEnv("own-copy-used", { PORT: String(port) }), stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout.on("data", (d) => { out += d; }); child.stderr.on("data", (d) => { out += d; });
  const code = await new Promise((r) => { const t = setTimeout(() => { child.kill("SIGKILL"); r("still running"); }, 150_000); child.on("exit", (c) => { clearTimeout(t); r(c); }); });
  ok(code === 1 && out.includes(`port ${port} is already in use`) && !/listening on :/.test(out), `a port in use stops the boot and prints no listening line (exit ${code})`);
  await new Promise((r) => holder.close(r));
}

// --- The text a copy sends as its own ------------------------------------------
for (const [k, v] of Object.entries(OWN)) process.env[k] = v;
Object.assign(process.env, { RESEND_API_KEY: "test", EMAIL_FROM: "mail@example.org", ZEPTOMAIL_TOKEN: "", EMAIL_FROM_NAME: "", COMPANY_POSTAL_ADDRESS: "" });
const { ownMail, ownVoice, ownNames, ownContacts, ownAddresses, ownStrings, ownText } = await import("../src/own-copy.js");
const account = await import("../src/credits-account.js");
const oauth = await import("../src/mcp-oauth.js");
const email = await import("../src/email.js");
const { buildManageLinkEmail } = await import("../src/monitor-manage-link.js");
const { creditsProductData } = await import("../src/credits.js");
const { withTermsConsent } = await import("../src/checkout-consent.js");
{
  const B = OWN.BASE_URL, at = Date.parse("2026-12-01T00:00:00Z");
  const mails = {
    "sign-in code": account.buildSignInEmail({ code: "123456", link: `${B}/credits/account` }),
    receipt: account.buildReceiptEmail({ kind: "purchase", amountUsd: 20, balanceUsd: 20, keyId: "k1", at, paymentIntent: "pi_1", accountUrl: `${B}/credits/account`, termsUrl: `${B}/terms`, termsVersion: "v" }),
    refund: account.buildReceiptEmail({ kind: "refund", amountUsd: 20, balanceUsd: 0, keyId: "k1", at, paymentIntent: "pi_1", accountUrl: `${B}/credits/account`, termsUrl: `${B}/terms`, termsVersion: "v" }),
    "low balance": account.buildLowBalanceEmail({ balanceUsd: 1, keyId: "k1", accountUrl: `${B}/credits/account`, unsubscribeUrl: `${B}/u` }),
    "spend limit": account.buildSpendLimitEmail({ keyId: "k1", limitUsd: 5, accountUrl: `${B}/credits/account`, unsubscribeUrl: `${B}/u` }),
    "new key": account.buildNewKeyEmail({ keyId: "k1", accountUrl: `${B}/credits/account` }),
    "connector code": oauth.buildCodeEmail({ code: "123456", appName: "An app" }),
    connected: oauth.buildConnectedEmail({ appName: "An app", capUsd: 5, manageUrl: `${B}/credits/account` }),
    "monitor links": buildManageLinkEmail({ links: [{ label: "Watch", target: "example.org", url: `${B}/m/1` }] }),
    monitor: email.buildMonitorEmail({ reason: "baseline", label: "Domain watch", target: "example.org", reportUrl: `${B}/reports/1`, manageUrl: `${B}/m/1`, renewalCents: 900, priceCents: 900, withTerms: true }),
    report: email.buildReportReadyEmail({ reportUrl: `${B}/reports/1`, productLabel: "Domain audit", subjectOf: "example.org", baseUrl: B }),
  };
  const realFetch = globalThis.fetch;
  for (const [name, m] of Object.entries(mails)) {
    let sent = null;
    globalThis.fetch = async (_u, init) => { sent = JSON.parse(init.body); return new Response("{}", { status: 200 }); };
    try { await email.sendEmail({ to: "buyer@example.net", ...m }); } finally { globalThis.fetch = realFetch; }
    const all = sent ? `${sent.subject}\n${sent.text}\n${sent.html}` : "";
    const left = all.match(/Agent402|agent402\.tools|Havok|North Carolina/g) || [];
    ok(sent && left.length === 0, `the ${name} mail names nothing of the hosted service${left.length ? `: ${[...new Set(left)].join(", ")}` : ""}`);
  }
  ok(/ExampleHub/.test(JSON.stringify(ownMail(mails["sign-in code"]))) && /tools\.example\.com\/credits\/account/.test(ownMail(mails["sign-in code"]).text), "the sign-in mail names the site and its own address");
  ok(JSON.stringify(ownMail(mails.receipt, HOSTED)) === JSON.stringify({ subject: mails.receipt.subject, html: mails.receipt.html, text: mails.receipt.text }), "control: on the hosted service a mail is sent as written");
  const line = '{"kind":"monitor-subscription-period","product":"Agent402 watch","target":"agent402.tools"}';
  ok(ownVoice(`Agent402\n${line}`) === `ExampleHub\n${line}` && ownVoice("<b>Agent402</b><code>Agent402</code>", { html: true }) === "<b>ExampleHub</b><code>Agent402</code>", "a signed statement and a code block stay as they are");
  ok(ownVoice("Your watch for agent402.tools changed, on agent402.tools.") === "Your watch for agent402.tools changed, on tools.example.com.", "a watched site keeps its name");
  ok(ownVoice("<p>Agent402</p>", { html: true, env: { ...OWN, OPERATOR_SITE_NAME: "A & C" } }) === "<p>A &amp; C</p>", "a site name is escaped in HTML");

  const product = JSON.stringify([creditsProductData({ label: "Starter", cents: 2000 }), creditsProductData({ label: "Starter", cents: 2000 }, { topup: true })]);
  ok(/ExampleHub credits/.test(product) && !/Agent402/.test(product), "the checkout's product is the site's credits");
  const consent = JSON.stringify(withTermsConsent({}, B));
  ok(consent.includes("https://example.org/terms") && !/North Carolina|arbitration|agent402\.tools/i.test(consent), "the consent line names the operator's own terms");
  ok(!/North Carolina|Agent402/.test(ownVoice(readFileSync(join(ROOT, "src/credits.js"), "utf8").match(/"Prices are the full amount charged\."/)[0])), "the price sentence makes no tax claim");
}
{
  ok(ownNames("Agent402.Tools runs the open source Agent402 software; new Agent402({}); X-Agent402-Key; agent402-mcp") === "ExampleHub runs the open source Agent402 software; new Agent402({}); X-Agent402-Key; agent402-mcp", "a machine document takes the site's name; the software's credit, its client and its headers stay");
  ok(ownNames("Agent402", { BASE_URL: "https://tools.example.com" }) === "tools.example.com" && ownNames("Agent402", HOSTED) === "Agent402", "with no site name it is the host; the hosted service keeps its name");
  ok(ownAddresses("https://agent402.tools/v1 https://agent402.tools/api/hash https://agent402.tools/fixtures/a.wav") === "https://tools.example.com/v1 https://tools.example.com/api/hash https://agent402.tools/fixtures/a.wav", "an address to call is this server's; a sample input stays");
  ok(ownContacts("help@agent402.tools security@agent402.tools agent402.base.eth") === "ops@example.org sec@example.org example-ops.base.eth", "mailboxes and the wallet name are the operator's");
  const doc = ownStrings({ name: "Agent402", software: { name: "Agent402" }, n: 1, list: ["Agent402"] });
  ok(doc.name === "ExampleHub" && doc.software.name === "Agent402" && doc.n === 1 && doc.list[0] === "ExampleHub", "a JSON document's software credit stays");
}

// --- Code samples name this server ------------------------------------------------
{
  const B = "https://tools.example.com";
  const named = [
    ["new Agent402({ fetch: payFetch })", /baseUrl: '/], ["new Agent402()", /baseUrl: '/], ["await agent402Tools({ fetch })", /baseUrl: '/], ["agent402Toolkit()", /baseUrl: '/],
    ["Agent402Toolkit()", /base_url='/], ["agent402_tool_specs(max=3)", /base_url='/],
    ["npx -y agent402-mcp@0.25.4", /^AGENT402_URL=https/], ["claude mcp add agent402 -s user -- npx -y agent402-mcp@0.25.4", / -e AGENT402_URL=https/], ["codex mcp add agent402 -- npx -y agent402-mcp@0.25.4", / --env AGENT402_URL=https/],
    ['"command": "npx",\n"args": ["-y", "agent402-mcp@0.25.4"]', /"env": \{ ?"AGENT402_URL": "https/], ['&quot;args&quot;: [&quot;-y&quot;, &quot;agent402-mcp@0.25.4&quot;], &quot;env&quot;: { &quot;X&quot;: &quot;1&quot; }', /&quot;AGENT402_URL&quot;: &quot;https/],
    ['args = ["-y", "agent402-mcp@0.25.4"]', /env = \{ AGENT402_URL = "https/], ["npx agent402-model-provider setup --write", /^AGENT402_UPSTREAM=https/],
  ];
  for (const [sample, re] of named) {
    const out = ownSamples(sample, B);
    ok(re.test(out) && out.includes(B) && ownSamples(out, B) === out && hostedTextIn(sample).length === 1 && hostedTextIn(out).length === 0, `a sample names this server, once, and the check tells the two apart: ${sample.slice(0, 50).replace(/\n/g, " ")}${re.test(out) ? "" : ` (${out})`}`);
  }
  for (const s of ["npx -y agent402-mcp@0.25.4 wallet new", "npx agent402-mcp receipts", "npx -y agent402-mcp@0.25.4 --version", "new Agent402({ baseUrl: 'https://x.example' })", "npm install agent402-client"]) ok(ownSamples(s, B) === s && hostedTextIn(s).length === 0, `a line that calls no server stays: ${s}`);
  ok(ownText("new Agent402()").includes(B) && ownText("new Agent402()", HOSTED) === "new Agent402()", "a page's text carries it; the hosted service's samples stay as written");
  const { claudeCodeNpmCommand } = await import("../src/mcp-flagship.js");
  ok(claudeCodeNpmCommand(undefined, B).includes(`AGENT402_URL=${B}`), "the connector's own install hint names this server");
}

{
  const { serveSellerRow } = await import("../src/own-copy.js");
  const row = { name: "Someone", wallet: OWN.WALLET_ADDRESS, self: true };
  ok(serveSellerRow(row).name === "ExampleHub" && serveSellerRow({ wallet: "0x1", name: "Other" }).name !== "ExampleHub", "a leaderboard names this server's own row by its site, and no other");
}

// --- The card line on /pricing follows the switch /reports follows; the footer's year is the clock's ---
{
  const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
  const { cardReportsOnSale } = await import("../src/human-checkout.js");
  const KEYS = ["BASE_URL", "TEST_RENDER_AS_HOSTED", "STRIPE_SECRET_KEY", "OPENROUTER_API_KEY", "OPENAI_API_KEY"], was = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const withEnv = (env, f) => { for (const k of KEYS) process.env[k] = env[k] || ""; try { return f(); } finally { for (const k of KEYS) if (was[k] === undefined) delete process.env[k]; else process.env[k] = was[k]; } };
  const says = () => { const h = ledgerPricingPage("https://tools.example.com", {}); return [/card welcome at/.test(h), /card welcome for reports/.test(h), /No minimum\.<\/p>/.test(h), cardReportsOnSale()]; };
  const off = withEnv({ BASE_URL: "https://tools.example.com" }, says), on = withEnv({ TEST_RENDER_AS_HOSTED: "1" }, says);
  ok(!off[0] && !off[1] && off[2] && !off[3], `no card checkout: /pricing says no card is welcome at /reports (${off})`);
  ok(on[0] && on[1] && !on[2] && on[3], `reports on sale: it does (${on})`);
  const { ledgerFooterCompact } = await import("../src/ledger-chrome.js");
  const RealDate = globalThis.Date, at = (iso) => { globalThis.Date = class extends RealDate { constructor(...a) { super(...(a.length ? a : [iso])); } static now() { return RealDate.parse(iso); } }; try { return withEnv({ TEST_RENDER_AS_HOSTED: "1" }, () => ledgerFooterCompact().match(/© (\d{4}) /)?.[1]); } finally { globalThis.Date = RealDate; } };
  ok(at("2026-12-31T23:59:59Z") === "2026" && at("2027-01-01T00:00:00Z") === "2027" && at("2031-06-01T00:00:00Z") === "2031", "the hosted footer's year is the clock's, in UTC");
  ok(/© YEAR/.test(readFileSync(join(ROOT, "scripts/lib/hosted-render.js"), "utf8")), "and the page snapshot masks it");
}

// --- Links, commands and examples of the docs --------------------------------
{
  const B = OWN.BASE_URL;
  const links = [
    ["[credits](https://agent402.tools/credits)", `[credits](${B}/credits)`], ["https://agent402.tools/fixtures/a.wav", `${B}/fixtures/a.wav`],
    ["read [the post](https://agent402.tools/blog/x) first", "read the post first"], ['<a href="/changelog">notes</a>', "notes"],
    ["Agent402 lets it act", "ExampleHub lets it act"], ["is not the hosted service at agent402.tools.", "is not the hosted service at agent402.tools."],
  ];
  for (const [from, to] of links) ok(ownContacts(from) === to && ownContacts(from, HOSTED) === from, `${from} reads ${to} (${ownContacts(from)})`);
  // A site with no name is "this server", which opens a sentence with a capital.
  const NONE = { BASE_URL: "", TEST_RENDER_AS_HOSTED: "" };
  for (const [from, to] of [
    ["about the world. Agent402 lets it act: open", "about the world. This server lets it act: open"], ["<p><b>Agent402 lets it act</b>", "<p><b>This server lets it act</b>"],
    ["On a copy Agent402 lets it act", "On a copy this server lets it act"], ["wrapped\nAgent402 lets it act", "wrapped\nthis server lets it act"], ["see <a href=\"/\">Agent402 lets it act</a>", "see <a href=\"/\">this server lets it act</a>"],
  ]) ok(ownContacts(from, NONE) === to, `with no site name: ${JSON.stringify(from)} reads ${JSON.stringify(ownContacts(from, NONE))}`);
  const { ownDiscovery, applyOwnExamples } = await import("../src/own-examples.js");
  const def = (o) => ({ slug: "x", discovery: Object.freeze(o) });
  const d = def({ input: { url: "https://agent402.tools/fixtures/sample-invoice.pdf", site: "https://agent402.tools/docs", n: 1 }, output: { example: { url: "https://agent402.tools/docs" } } });
  const pub = ownDiscovery(d, B), local = ownDiscovery(d, "http://localhost:3000");
  ok(pub.input.url === `${B}/fixtures/sample-invoice.pdf` && pub.input.site === `${B}/docs` && pub.input.n === 1, "an example reads this server's own pages and sample files");
  ok(/^https:\/\/raw\.githubusercontent\.com\/.*\/fixtures\/sample-invoice\.pdf$/.test(local.input.url) && local.input.site === "https://example.com/" && local.output.example.url === "https://example.com/docs", "on a local server it reads the repository's file and example.com, which the fetch tools can reach");
  ok(ownDiscovery(def({ input: { domain: "agent402.tools" } }), B).input.domain === "example.com" && d.discovery.input.site === "https://agent402.tools/docs", "a bare domain is example.com, and the tool's own definition is not changed");
  const feeds = ownDiscovery(def({ input: { feed: "https://agent402.tools/changelog.xml", map: "https://agent402.tools/sitemap.xml" } }), "http://localhost:3000").input;
  ok(/rfcrss\.xml$/.test(feeds.feed) && /sitemap\.xml$/.test(feeds.map) && !/agent402|example\.com/.test(JSON.stringify(feeds)), "a feed and a sitemap example read a real one");
  const catalog = { a: { ...d } };
  applyOwnExamples(catalog, [], HOSTED.BASE_URL, HOSTED);
  ok(catalog.a.discovery === d.discovery, "the hosted service's examples stay as written");
  const { ownDemo, servedDemo } = await import("../src/served-demo.js");
  const source = readFileSync(join(ROOT, "scripts/demo-payment.js"), "utf8");
  ok(servedDemo(HOSTED.BASE_URL, HOSTED) === source, "the hosted service sends the demo as written");
  const demo = ownDemo(source, { base: B, name: "ExampleHub" });
  const guard = demo.match(/function assertOwnPaidTarget[\s\S]*?\n\}/)?.[0] || "";
  const allowed = (t) => { try { new Function("TARGET", "process", `${guard}; return assertOwnPaidTarget(TARGET);`)(t, { env: {}, exit: () => { throw new Error("refused"); } }); return true; } catch { return false; } };
  ok(guard && allowed(B) && allowed("http://localhost:3000"), "its wallet mode pays the server it came from, or a local one");
  for (const t of ["https://agent402.tools", "http://tools.example.com", "https://tools.example.com.evil.example", "https://evil.example"]) ok(!allowed(t), `and refuses ${t}`);
  let threw = false; try { ownDemo(source.replace("not our service (Agent402)", ""), { base: B, name: "x" }); } catch { threw = true; }
  ok(threw, "a demo edited past what is replaced stops with an error, never a wrong host");
  // OPERATOR_DOCS=off
  const docs = await import("../src/docs.js"), { guideSlugs } = await import("../src/guides.js");
  ok(docs.docsSlugs().length > 20 && guideSlugs().length > 5 && docs.docInRepo("Credits") === null, "control: the bundled docs and guides are listed");
  process.env.OPERATOR_DOCS = "off";
  try {
    ok(docs.docsSlugs().length === 0 && guideSlugs().length === 0 && docs.docsPage(B, "Credits") === null && /\/blob\/main\/wiki\/Credits\.md$/.test(docs.docInRepo("Credits")) && docs.docInRepo("nope") === null, "OPERATOR_DOCS=off lists none, and an old link goes to the repository's page");
    process.env.BASE_URL = HOSTED.BASE_URL;
    ok(docs.docsSlugs().length > 20, "the hosted service does not read it");
  } finally { delete process.env.OPERATOR_DOCS; process.env.BASE_URL = OWN.BASE_URL; }
}

// --- What the operator never promised ------------------------------------------------
{
  const all = ownText("Unspent balance refunded on request. An owed refund is reviewed within 7 days.");
  ok(hostedTextIn(all).length === 0, `the hosted service's refund promises leave the text (${all})`);
  const { humanReportsPage, reportRefundTrust, withoutBuyForms } = await import("../src/human-reports-page.js");
  const { cardReportsOnSale, NOT_ON_SALE_HERE } = await import("../src/human-checkout.js");
  ok(!cardReportsOnSale({ ...OWN }) && !cardReportsOnSale({ ...OWN, STRIPE_SECRET_KEY: "x" }) && !cardReportsOnSale({ ...OWN, STRIPE_SECRET_KEY: "x", OPENROUTER_API_KEY: "y" }) && cardReportsOnSale({ ...OWN, STRIPE_SECRET_KEY: "x", STRIPE_WEBHOOK_SECRET: "z", OPENROUTER_API_KEY: "y" }) && cardReportsOnSale({ ...HOSTED }), "a card report is on sale with a card processor, its webhook secret and a model key, and on the hosted service");
  const off = humanReportsPage(OWN.BASE_URL, { onSale: false }), on = humanReportsPage(OWN.BASE_URL, { onSale: true });
  ok(off.includes(NOT_ON_SALE_HERE) && !/>Get dossier/.test(off) && /OutOfStock/.test(off) && />Get dossier/.test(on) && !on.includes(NOT_ON_SALE_HERE), "/reports offers no purchase this server cannot take, and offers it where it can");
  ok(!/<form/.test(withoutBuyForms('<form class="pcard-form" action="/api/buy"><button>Get dossier</button></form>')), "the order forms are gone");
  ok(/href="https:\/\/example\.org\/refunds"/.test(on) && /https:\/\/example\.org\/refunds/.test(reportRefundTrust()) && !/[Aa]uto-refunded/.test(on), "it links the operator's refund terms");
  const { creditsPage } = await import("../src/credits-page.js");
  { const c = creditsPage(OWN.BASE_URL, true); ok(!/refunded on request/.test(c) && /href="https:\/\/example\.org\/refunds"/.test(c), "/credits says how to ask for a balance back, and links those terms"); }
  const { contentSecurityPolicy } = await import("../src/security-headers.js");
  const own = contentSecurityPolicy();
  process.env.BASE_URL = HOSTED.BASE_URL;
  const hosted = contentSecurityPolicy();
  process.env.BASE_URL = OWN.BASE_URL;
  ok(!own.includes("live.agent402.tools") && /frame-src 'self' https:\/\/live\.agent402\.tools/.test(hosted) && /connect-src [^;]*https:\/\/live\.agent402\.tools/.test(hosted), "the security header allows the hosted live view on the hosted service alone");
}

// --- One network, and one with no page ------------------------------------------------
{
  const rails = await import("../src/rails.js");
  const was = rails.liveRails().map((r) => r.caip2);
  rails.setOwnRails(["eip155:84532"]);
  try {
    const { chainLogoStrip } = await import("../src/chain-logos.js");
    const { ledgerHomePage } = await import("../src/ledger-home.js");
    const html = `${chainLogoStrip({})}${ledgerHomePage(OWN.BASE_URL, {}, {}, {}, [])}`;
    ok(rails.liveRails().length === 1 && !rails.railHasPage(rails.liveRails()[0]), "a test network is the one rail, and has no page here");
    ok(!/href="\/base-sepolia"/.test(html), "nothing links a page it does not have");
    ok(!/\b(?:[Oo]ne|(?<![\d.,])1) (?:chains|rails|networks)\b/.test(ownText(html).replace(/<[^>]+>/g, "")), "one network is counted as one");
  } finally { rails.setOwnRails(was); }
}

// --- The sample tool the docs print -------------------------------------------
{
  const { declareDiscoveryExtension } = await import("@x402/extensions/bazaar");
  const samples = { "CONTRIBUTING.md": readFileSync(join(ROOT, "CONTRIBUTING.md"), "utf8"), "wiki/Contributing.md": readFileSync(join(ROOT, "wiki/Contributing.md"), "utf8"), "src/guides.js": readFileSync(join(ROOT, "src/guides.js"), "utf8").replaceAll("\\`", "`") };
  for (const [file, body] of Object.entries(samples)) {
    const code = (body.match(/```js\n(\{\n {2}route: "POST \/api\/reverse"[\s\S]*?\n\})\n```/) || [])[1];
    // The committed sample, read as the object a kit file would hold.
    const tool = code ? (await import(`data:text/javascript,${encodeURIComponent(`export default ${code}`)}`)).default : null;
    ok(tool, `${file}: the sample is found`);
    if (!tool) continue;
    const answer = await tool.handler(tool.discovery.input);
    ok(JSON.stringify(answer) === JSON.stringify(tool.discovery.output.example), `${file}: the sample answers its own example`);
    const input = declareDiscoveryExtension(tool.discovery).bazaar?.info?.input;
    ok(input?.bodyType === "json" && input.body?.text === "abc" && input.queryParams === undefined, `${file}: its 402 describes a POST body with the example in it (${JSON.stringify(input)})`);
  }
}

// --- The reader -----------------------------------------------------------------
{
  const hits = hostedTextIn("by Havok Holdings LLC, help@agent402.tools, https://agent402.tools/api/hash and agent402.base.eth");
  ok(hits.length === 4 && hits.every((h) => h.what && h.text), "check-own-copy names each remaining text");
  for (const s of ["agent402-client is an independent package published by Havok Holdings LLC", '"name":"Agent402.Tools"', '"brand":{"@type":"Brand","name":"Agent402"}', "paid to Agent402", "Agent402 runs this index", "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0", "content-security-policy: frame-src 'self' https://live.agent402.tools", "reviewed within 7 days", "Auto-refunded if a report fails"]) ok(hostedTextIn(s).length >= 1, `it finds: ${s}`);
  ok(hostedTextIn("runs the open source Agent402 software, paid to Agent402 software users").length === 0, "the software's credit is not one");
  ok(hostedTextIn('"name":"Agent402.Tools" https://agent402.tools/api/hash', "/marketplace/x").length === 0 && hostedTextIn("Agent402 runs this index", "/marketplace").length === 1, "on a market page the hosted service may be a listed seller, and not the page's owner");
  // Any link, command or input with a hosted address, wherever it is planted.
  for (const s of ['<a href="https://agent402.tools/credits">credits</a>', "curl -s https://agent402.tools/demo.js -o demo.js", "[Skills](https://agent402.tools/skills)", '{"url":"https://agent402.tools"}', "https://live.agent402.tools", '<a href="https://ask402.ai">guide</a>', "agent402.tools/reports", "This server is not the hosted service at https://agent402.tools"]) ok(hostedTextIn(s, "/docs/Credits").length === 1, `a planted hosted link or command is found: ${s.slice(0, 60)}`);
  for (const s of ["It runs the open source Agent402 software and is not the hosted service at agent402.tools.", "The terms published at agent402.tools cover that hosted service only.", "https://agent402.tools.example.org/", "a@notagent402.tools"]) ok(hostedTextIn(s).length === 0, `a truthful notice or another site is not one: ${s.slice(0, 60)}`);
  {
    const page = (extra) => async () => new Response(`<p>is not the hosted service at agent402.tools.</p>${extra}`, { status: 200 });
    const clean = await checkOwnCopy("http://x.test", { paths: ["/docs/Credits"], get: page("") }), planted = await checkOwnCopy("http://x.test", { paths: ["/docs/Credits"], get: page('<a href="https://agent402.tools/credits">') });
    ok(clean.found.length === 0 && planted.found.length === 1 && planted.found[0].path === "/docs/Credits" && planted.found[0].set === "BASE_URL", "a page with one planted link is reported, by its path");
  }
  // The walk: a page nothing lists but another page links, on the address the server prints.
  const pages = { "/": '<a href="/a?x=1&amp;y=2">', "/a?x=1&y=2": "see https://tools.example.com/b.md, or /c", "/b.md": "Havok Holdings", "/openapi.json": JSON.stringify({ servers: [{ url: "https://tools.example.com" }], paths: { "/api/paid": {} } }), "/api/paid": "Havok Holdings" };
  const asked = [];
  const get = async (u) => { const p = u.slice("http://x.test".length); asked.push(p); return new Response(pages[p] ?? "", { status: pages[p] === undefined ? 404 : 200 }); };
  pages["/a?x=1&y=2"] += ' <a href="https://tools.example.com/api/paid">';
  const walk = await checkOwnCopy("http://x.test", { paths: ["/"], get, follow: true });
  ok(walk.found.map((f) => f.path).join() === "/b.md" && walk.read === 3 && !asked.includes("/api/paid"), `it follows links and printed addresses, and calls no paid route (${asked.join(" ")})`);
  ok((await checkOwnCopy("http://x.test", { paths: ["/"], get })).read === 1, "control: without follow it reads what it is given");
  const refuse = spawnSync(process.execPath, ["scripts/check-own-copy.js", "https://agent402.tools"], { cwd: ROOT, encoding: "utf8" });
  ok(refuse.status === 2 && spawnSync(process.execPath, ["scripts/check-own-copy.js"], { cwd: ROOT, encoding: "utf8" }).status === 2, "it refuses the hosted service and a missing address, without a request");
}

// --- A paid copy, whole ------------------------------------------------------------
{
  const example = readFileSync(join(ROOT, "wiki/Self-Hosting.md"), "utf8").match(/TOOL_OVERRIDES_JSON[\s\S]*?```json\n([\s\S]*?)```/)[1];
  const srv = await bootPaidServer({ label: "own-copy", env: { ...OWN, FREE_MODE: "1", A2A_ENDPOINT: "on", TOOL_OVERRIDES_JSON: JSON.stringify(JSON.parse(example)), TOOL_OVERRIDES_FILE: "", OPERATOR_TOOLS_DIR: "./examples/own-tools" } });
  const get = async (p, init) => { const r = await fetch(srv.url + p, { redirect: "manual", ...init }); return { status: r.status, headers: r.headers, body: await r.text() }; };
  try {
    ok(/WARNING: FREE_MODE is set, but only the exact value true/.test(srv.log()) && (await get("/api/hash", { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"a"}' })).status === 402, "FREE_MODE=1 boots paid, with a warning");
    ok(/\[overrides\]/.test(srv.log()) && !/"category":"crypto"/.test((await get("/api/pricing")).body), "the documented tool-overrides example boots as printed");
    const health = await get("/health");
    ok(JSON.parse(health.body).meta?.version === JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version, "/health shows the running version");
    ok(health.headers.get("strict-transport-security") === "max-age=63072000", "Strict-Transport-Security binds this host alone");

    const card = JSON.parse((await get("/.well-known/agent-card.json")).body), api = JSON.parse((await get("/openapi.json")).body), man = JSON.parse((await get("/.well-known/x402")).body);
    const llms = (await get("/llms.txt")).body;
    const init = await get("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
    ok(card.name === "ExampleHub" && api.info.title === "ExampleHub" && man.name === "ExampleHub" && /^# ExampleHub\n/.test(llms) && /"name":"examplehub"/.test(init.body) && /"title":"ExampleHub"/.test(init.body), "the agent card, OpenAPI title, manifest, llms.txt and connector carry the site's name");
    ok(man.baseApp === undefined && man.software?.name === "Agent402", "the manifest has no hosted app id, and credits the software");
    ok(JSON.stringify(man.ecosystem?.chains) === '["Base"]', `the manifest names the one network it takes (${JSON.stringify(man.ecosystem?.chains)})`);

    const solana = await get("/solana"), base = await get("/base");
    ok(solana.status === 200 && /does not accept payment on Solana/.test(solana.body) && /noindex/.test(solana.body) && !/does not accept/.test(base.body), "a chain it does not take has a short notice, the one it takes has its page");
    ok(!/href="\/(?:solana|algorand|stellar|polygon)"/.test((await get("/pricing")).body) && !/<loc>[^<]*\/(?:solana|stellar)<\/loc>/.test((await get("/sitemap-pages.xml")).body), "the menu, footer and sitemap leave it out");

    const refunds = await get("/refunds"), terms = JSON.parse((await get("/.well-known/agent402-refund-terms.json")).body);
    ok(refunds.body.includes('href="https://example.org/refunds"') && !/word for word/.test(refunds.body) && /name="tx"/.test(refunds.body), "/refunds links the operator's policy and keeps the lookup");
    ok(terms.refundPolicy === "https://example.org/refunds" && terms.clauses.length === 0 && terms.termsVersion === undefined && terms.rails.length > 0, "the refund-terms document names that policy, with what the software does and no hosted clause");
    const access = (await get("/accessibility")).body;
    ok(/ops@example\.org/.test(access) && !/every change before it ships/.test(access), "/accessibility is the operator's notice");
    for (const p of ["/status", "/proof", "/what-is-mpp", "/agentic-finance", "/docs", "/base"]) ok(!/daily (?:real-money )?canary|paid canary|proven daily|every heartbeat run/i.test((await get(p)).body), `${p} claims no daily paid check`);
    const faq = (await get("/docs/FAQ")).body;
    ok(/This page documents the open source Agent402 software/.test(faq) && /This server is run by Example Tools\./.test(faq), "a docs page says whose service it describes, and the FAQ who runs this one");

    // The documented example of an operator's own tool, on sale here.
    const mine = await get("/api/own/reverse-text", { method: "POST", headers: { "content-type": "application/json" }, body: '{"text":"abc"}' });
    ok(mine.status === 402 && JSON.parse(mine.body).accepts?.every((a) => String(a.amount ?? a.maxAmountRequired) === "1000") && JSON.parse(mine.body).accepts.every((a) => a.payTo === OWN.WALLET_ADDRESS), "a tool from OPERATOR_TOOLS_DIR asks its own price, paid to the operator");
    ok(/\[own tools\] 1 from OPERATOR_TOOLS_DIR: reverse-text \(\$0\.001\)/.test(srv.log()) && (await get("/tools/reverse-text")).status === 200 && api.paths["/api/own/reverse-text"]?.post && /"slug":"reverse-text"/.test((await get("/api/pricing")).body), "the boot log, its page, /openapi.json and /api/pricing carry it");

    const paths = [...new Set([...FIXED_PATHS, ...await sitemapPaths(srv.url), ...readdirSync(join(ROOT, "wiki")).filter((f) => /^[A-Z].*\.md$/.test(f)).map((f) => `/docs/${f}`)])];
    const { read, found, failed } = await checkOwnCopy(srv.url, { paths, follow: true });
    ok(read > 1500 && failed.length === 0 && found.length === 0, `${read} pages and documents carry nothing of the hosted company${found.length ? `: ${found.slice(0, 8).map((f) => `${f.path} ${f.text}`).join("; ")}` : ""}${failed.length ? `; not read: ${failed.slice(0, 8).map((f) => `${f.path} ${f.error}`).join("; ")}` : ""}`);
    const demo = (await get("/demo.js")).body;
    ok(!demo.includes("agent402.tools") && /process\.env\.TARGET_URL \|\| "https:\/\/tools\.example\.com"/.test(demo), "/demo.js calls the server that sent it");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
