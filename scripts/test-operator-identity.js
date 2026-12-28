// A server that is not the hosted service never presents itself as the
// hosted company.
//
// Offline: src/operator-identity.js (the one signal, the settings, the boot
// warning, the wallet name) and the mailbox pass every page goes through.
// Booted: a paid server on a throwaway wallet with no BASE_URL of the hosted
// service, first with no operator settings and then with them, read across
// its public surfaces. None may carry the hosted company's legal name, its
// wallet name, its receiving wallet as this server's own, its mailboxes, its
// phone number or its "official" statement; each must name the operator the
// settings give, or say the server is run by its operator.
//
// scripts/test-hosted-render-unchanged.js is the other half: the hosted
// service still renders as before.
import "./lib/offline-stores.js";
import { bootPaidServer } from "./lib/paid-boot.js";
import { HOSTED_ORIGIN as HARNESS_ORIGIN } from "./lib/hosted-render.js";
import {
  HOSTED_ORIGIN, HOSTED_WALLET_NAME, UNNAMED_OPERATOR_SENTENCE, isHostedService, operatorIdentity, operatorSettings,
  operatorIdentityWarnings, walletDisplayName, operatorContactText, fetcherInfoUrl,
} from "../src/operator-identity.js";
import { withOperatorContacts } from "../src/ledger-chrome.js";
import { ownEvmWalletsFrom, ownSolanaDefault, OWN_EVM_WALLETS } from "../src/own-wallet-list.js";
import { scannedEvmKeys } from "../src/revenue-live.js";
import { exitOnConfigError, ConfigError } from "../src/config-error.js";
import { nodeFloorWarning, olderThan, nodeFloor } from "../src/node-floor.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- The signal ------------------------------------------------------------
ok(HOSTED_ORIGIN === HARNESS_ORIGIN, "the render harness and the module name one hosted origin");
ok(isHostedService("https://agent402.tools", {}) && isHostedService("https://agent402.tools/", {}) && isHostedService("https://www.agent402.tools", {}) && isHostedService("HTTPS://AGENT402.TOOLS", {}), "the production origin (and its www spelling) is the hosted service");
for (const u of ["", undefined, "http://127.0.0.1:3000", "http://agent402.tools", "https://agent402.tools.example.com", "https://tools.example.com", "https://agent402.tools:8443", "not a url"]) {
  ok(!isHostedService(u, {}), `not the hosted service: ${JSON.stringify(u)}`);
}

// The suites' own seam: a loopback test boot renders as the hosted service,
// and never under NODE_ENV=production (the image, the hosted service).
ok(isHostedService("http://127.0.0.1:3000", { TEST_RENDER_AS_HOSTED: "1" }) && isHostedService(undefined, { TEST_RENDER_AS_HOSTED: "1", NODE_ENV: "test" }), "the test seam renders a loopback boot as the hosted service");
ok(!isHostedService("http://127.0.0.1:3000", { TEST_RENDER_AS_HOSTED: "1", NODE_ENV: "production" }) && !isHostedService("http://127.0.0.1:3000", { TEST_RENDER_AS_HOSTED: "true" }) && !isHostedService("http://127.0.0.1:3000", { TEST_RENDER_AS_HOSTED: "" }), "the seam is refused in production and reads the one value the helpers set");

// --- The hosted identity ignores the operator settings ----------------------
{
  const env = { OPERATOR_NAME: "Someone Else", OPERATOR_CONTACT_EMAIL: "x@example.org", OPERATOR_TERMS_URL: "https://example.org/t" };
  const h = operatorIdentity(HOSTED_ORIGIN, env);
  ok(h.hosted && h.name === "Havok Holdings LLC" && h.contactEmail === "help@agent402.tools" && h.security.value === "security@agent402.tools" && h.termsUrl === "", "the hosted service keeps its own name and mailboxes whatever OPERATOR_* says");
  ok(walletDisplayName(HOSTED_ORIGIN, {}) === HOSTED_WALLET_NAME && walletDisplayName(HOSTED_ORIGIN, { WALLET_ENS: "other.eth" }) === "other.eth", "the hosted service keeps its wallet name, and WALLET_ENS still replaces it");
  ok(operatorIdentityWarnings({ baseUrl: HOSTED_ORIGIN, env: {} }).length === 0, "the hosted service gets no operator warning");
}

// --- A server run by someone else -------------------------------------------
{
  const none = operatorIdentity("https://tools.example.com", {});
  ok(!none.hosted && none.name === "" && none.contactEmail === "" && none.security === null && none.sentence === UNNAMED_OPERATOR_SENTENCE && none.operatedBy === "run by its operator", "with nothing set it is run by its operator, with no name and no contact");
  ok(walletDisplayName("https://tools.example.com", {}) === "" && walletDisplayName(undefined, {}) === "", "it has no wallet name unless WALLET_ENS is set");
  ok(walletDisplayName("https://tools.example.com", { WALLET_ENS: "mine.base.eth" }) === "mine.base.eth", "WALLET_ENS names its wallet");
  const env = { OPERATOR_NAME: "Example Tools", OPERATOR_LEGAL_ENTITY: "Example Tools Ltd", OPERATOR_SITE_NAME: "ExampleHub", OPERATOR_CONTACT_EMAIL: "ops@example.org", SECURITY_CONTACT_EMAIL: "https://example.org/security", OPERATOR_TERMS_URL: "https://example.org/terms", OPERATOR_PRIVACY_URL: "https://example.org/privacy" };
  const set = operatorIdentity("https://tools.example.com", env);
  ok(set.name === "Example Tools" && set.legalEntity === "Example Tools Ltd" && set.siteName === "ExampleHub" && set.contactEmail === "ops@example.org" && set.security.kind === "url" && set.termsUrl === "https://example.org/terms" && set.privacyUrl === "https://example.org/privacy" && set.sentence === "This server is run by Example Tools.", "the settings name the operator");
  ok(operatorIdentity("https://tools.example.com", { OPERATOR_CONTACT_EMAIL: "ops@example.org" }).security.value === "ops@example.org", "the contact address stands in for an unset security contact");
  const bad = operatorSettings({ OPERATOR_CONTACT_EMAIL: "not-an-address", OPERATOR_TERMS_URL: "javascript:alert(1)", SECURITY_CONTACT_EMAIL: "ftp://x", OPERATOR_NAME: "A<script>B\nC" });
  ok(bad.contactEmail === "" && bad.termsUrl === "" && bad.security === null && bad.problems.length === 3 && !/[<>\n]/.test(bad.name), "a value that does not parse is ignored and named, and a name carries no markup");
  ok(operatorContactText("https://tools.example.com", {}) === "this server's operator" && operatorContactText("https://tools.example.com", env) === "ops@example.org", "a message names the operator's address, or the operator");
  ok(fetcherInfoUrl({ BASE_URL: HOSTED_ORIGIN }) === "https://agent402.tools/crawler" && fetcherInfoUrl({ BASE_URL: "https://tools.example.com" }) === "https://tools.example.com/crawler" && !/agent402\.tools/.test(fetcherInfoUrl({})) && !/agent402\.tools/.test(fetcherInfoUrl({ BASE_URL: "http://127.0.0.1:3000" })), "an outbound request links this server's own /crawler page, never the hosted one");
}

// --- The boot warning --------------------------------------------------------
{
  const w = operatorIdentityWarnings({ baseUrl: "http://127.0.0.1:3000", env: {}, freeMode: false });
  ok(w.length === 1 && /names no operator/.test(w[0]) && /OPERATOR_NAME/.test(w[0]) && /OPERATOR_CONTACT_EMAIL/.test(w[0]) && /SECURITY_CONTACT_EMAIL/.test(w[0]) && /OPERATOR_TERMS_URL/.test(w[0]) && /OPERATOR_PRIVACY_URL/.test(w[0]) && /OPERATOR_REFUND_URL/.test(w[0]), "a paid server with nothing set is warned once, with every setting named");
  ok(operatorIdentityWarnings({ baseUrl: "http://127.0.0.1:3000", env: {}, freeMode: true }).length === 0, "free mode is not warned");
  const full = { OPERATOR_NAME: "Example", OPERATOR_SITE_NAME: "ExampleHub", OPERATOR_CONTACT_EMAIL: "ops@example.org", OPERATOR_TERMS_URL: "https://example.org/t", OPERATOR_PRIVACY_URL: "https://example.org/p", OPERATOR_REFUND_URL: "https://example.org/r" };
  ok(operatorIdentityWarnings({ baseUrl: "https://tools.example.com", env: full }).length === 0, "a server with its identity set is not warned");
  { const { OPERATOR_SITE_NAME, ...unnamed } = full; void OPERATOR_SITE_NAME; const left = operatorIdentityWarnings({ baseUrl: "https://tools.example.com", env: unnamed }); ok(left.length === 1 && /OPERATOR_SITE_NAME/.test(left[0]), "an unset site name is named in the warning"); }
  const part = operatorIdentityWarnings({ baseUrl: "https://tools.example.com", env: { OPERATOR_NAME: "Example", OPERATOR_CONTACT_EMAIL: "ops@example.org" } });
  ok(part.length === 1 && /incomplete/.test(part[0]) && !/names no operator/.test(part[0]) && /OPERATOR_TERMS_URL/.test(part[0]), "a named server missing its terms is told what is missing, not that it has no name");
}

// --- The mailbox pass --------------------------------------------------------
{
  const page = 'a <a class="x" href="mailto:help@agent402.tools?subject=s">help@agent402.tools</a> b <a href="mailto:security@agent402.tools">report</a> c safety@agent402.tools d hello@havok.holdings';
  const anon = withOperatorContacts(page, operatorIdentity("https://tools.example.com", {}));
  ok(!/agent402\.tools|havok\.holdings|mailto:/.test(anon) && anon.includes('<a href="/company#contact">this server\'s operator</a>') && anon.includes('<a href="/company#contact">report</a>'), "with no contact set, a hosted mailbox becomes a link to who runs the server");
  const named = withOperatorContacts(page, operatorIdentity("https://tools.example.com", { OPERATOR_CONTACT_EMAIL: "ops@example.org", SECURITY_CONTACT_EMAIL: "sec@example.org" }));
  ok(!/agent402\.tools|havok\.holdings/.test(named) && named.includes("mailto:ops@example.org?subject=s") && named.includes("mailto:sec@example.org") && named.includes("c ops@example.org"), "with one set, each becomes the operator's address (the security one its security address)");
  ok(withOperatorContacts(page, operatorIdentity(HOSTED_ORIGIN, {})) === page && withOperatorContacts(page) === page, "the hosted service's pages are not touched");
}

// --- Wallet lists and chain reads --------------------------------------------
{
  const W = "0xa5460681b007D3322a697ac50c027574ffcA7D73";
  ok(ownEvmWalletsFrom({ BASE_URL: HOSTED_ORIGIN }, { server: true }).wallets.length === OWN_EVM_WALLETS.length, "the hosted server starts from the committed wallet list");
  ok(ownEvmWalletsFrom({}).wallets.length === OWN_EVM_WALLETS.length, "so do the scan scripts, which name no origin");
  const mine = ownEvmWalletsFrom({ BASE_URL: "https://tools.example.com", WALLET_ADDRESS: W }, { server: true }).wallets;
  ok(mine.length === 1 && mine[0] === W.toLowerCase(), "a server run by someone else starts from its own wallet");
  ok(ownEvmWalletsFrom({ BASE_URL: "https://tools.example.com" }, { server: true }).wallets.length === 0 && ownSolanaDefault({ BASE_URL: "https://tools.example.com" }) === "" && ownSolanaDefault({ BASE_URL: HOSTED_ORIGIN }).split(",").length >= 2, "and from none when it has no wallet");
  ok(scannedEvmKeys({ BASE_URL: HOSTED_ORIGIN }).length > 6, "the hosted server reads every live chain");
  ok(scannedEvmKeys({ NETWORK: "base-sepolia" }).length === 0, "a testnet server run by someone else reads no mainnet chain");
  const two = scannedEvmKeys({ NETWORK: "base", PAYMENT_NETWORKS: "base, polygon ,solana" });
  ok(two.length === 2 && two.includes("base") && two.includes("polygon"), "a mainnet one reads the chains it accepts");
}

// --- Expected configuration errors and the Node floor -------------------------
{
  const seen = [];
  const r = await exitOnConfigError(Promise.reject(new ConfigError("set X")), { exit: (c) => `exit ${c}`, log: (m) => seen.push(m) });
  ok(r === "exit 1" && seen.length === 1 && seen[0] === "ERROR: set X", "a configuration error prints its message alone and exits 1");
  let thrown = null;
  try { await exitOnConfigError(Promise.reject(new TypeError("bug")), { exit: () => {}, log: () => {} }); } catch (e) { thrown = e; }
  ok(thrown instanceof TypeError, "any other error is thrown on, with its trace");
  ok(olderThan("v24.22.3", "24.24.0") && !olderThan("v24.24.0", "24.24.0") && !olderThan("v25.0.0", "24.24.0") && olderThan("v22.9.0", "24.24.0"), "versions compare by number");
  ok(/^\d+\.\d+\.\d+$/.test(nodeFloor()) && nodeFloorWarning("v1.0.0") && /update Node/.test(nodeFloorWarning("v1.0.0")) && nodeFloorWarning("v99.0.0") === null, "an older Node is warned at boot, a current one is not");
}

// --- Booted: every public surface ---------------------------------------------
const WALLET = "0xa5460681b007D3322a697ac50c027574ffcA7D73";
const HOSTED_WALLET = /0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0/i;
const LEAK = /Havok Holdings|CardHavok|havok\.holdings|agent402\.base\.eth|[a-z]+@agent402\.tools|313-8483|142233542|official Agent402|x\.com\/Agent402Tools/i;
// Where the hosted company is named truthfully on any server, as a third
// party: the release notes of the software, the statement of who publishes a
// package, and who owns the code. Nothing here says it runs this server.
const NAMED_AS_THIRD_PARTY = new Set(["/changelog", "/changelog/archive", "/integrations/openai", "/transparency", "/llms-full.txt", "/llms.txt", "/blog"]);
const SURFACES = ["/", "/tools", "/tools/hash", "/pricing", "/start", "/docs", "/faq", "/support", "/refunds", "/accessibility", "/crawler", "/status", "/revenue", "/reports", "/monitors", "/marketplace", "/sell", "/leaderboard", "/skills", "/company", "/terms", "/privacy", "/dpa", "/security", "/trust", "/agents.md", "/SKILL.md", "/openapi.json", "/api/pricing", "/api/stats", "/api/reliability", "/api/rails", "/.well-known/x402", "/.well-known/x402-services.json", "/.well-known/agent-card.json", "/.well-known/agent-registration.json", "/robots.txt", "/llms.txt", "/llms-full.txt", "/integrations/openai", "/transparency", "/changelog", "/no-such-page"];

async function sweep(srv, label) {
  for (const p of SURFACES) {
    const r = await fetch(srv.url + p, { redirect: "manual" });
    const t = await r.text();
    // Tool examples carry public addresses as sample input; a wallet is this
    // server's own only where a surface says so (payTo, the home page's link).
    const own = p === "/" || p.startsWith("/.well-known/") || p === "/api/stats" || p === "/company" || p === "/revenue";
    const hits = [...new Set([...(NAMED_AS_THIRD_PARTY.has(p) ? [] : (t.match(new RegExp(LEAK.source, "gi")) || [])), ...(own ? (t.match(new RegExp(HOSTED_WALLET.source, "gi")) || []) : [])])];
    ok(hits.length === 0, `${label}: ${p} (${r.status}) names nothing of the hosted company${hits.length ? `: ${hits.slice(0, 4).join(", ")}` : ""}`);
  }
}
const text = async (srv, p, init) => { const r = await fetch(srv.url + p, { redirect: "manual", ...init }); return { status: r.status, body: await r.text() }; };

{
  const srv = await bootPaidServer({ label: "operator-identity-unset", env: { A2A_ENDPOINT: "on", TEST_RENDER_AS_HOSTED: "", WALLET_ADDRESS: WALLET, WALLET_ENS: "", OPERATOR_NAME: "", OPERATOR_LEGAL_ENTITY: "", OPERATOR_SITE_NAME: "", OPERATOR_CONTACT_EMAIL: "", SECURITY_CONTACT_EMAIL: "", OPERATOR_TERMS_URL: "", OPERATOR_PRIVACY_URL: "", GLAMA_MAINTAINER_EMAIL: "" } });
  try {
    ok(/WARNING: this paid server names no operator/.test(srv.log()), "the boot log warns that no operator is named");
    await sweep(srv, "unset");
    const home = (await text(srv, "/")).body;
    ok(home.includes(UNNAMED_OPERATOR_SENTENCE) && home.includes("is not the hosted service at agent402.tools") && home.includes(`https://basescan.org/address/${WALLET}#tokentxns`), "the home page says the server is run by its operator and links ITS wallet");
    const man = JSON.parse((await text(srv, "/.well-known/x402")).body);
    const flat = JSON.stringify(man);
    ok(/class="mlc-brand-name">Agent402</.test(home) && /viewBox="75 85 340 340"/.test(home) && /<title>[^<]*Agent402/.test(home), "control: with no site name set, the name and logo stay as they are");
    ok(flat.includes(WALLET) && !/"payToName":"[^"]/.test(flat) && man.official === undefined && man.maintainer?.name === null && man.maintainer?.note === UNNAMED_OPERATOR_SENTENCE && /not the hosted service/.test(man.software?.note || ""), "the payment manifest carries the configured wallet with no name, no official statement, and names the software");
    ok(man.trust && man.trust.testedBeforeEveryDeploy === undefined && man.trust.productionHeartbeat === undefined && man.trust.productionHeartbeatMinutes === undefined && man.trust.namedMaintainer === null, "it claims no pre-deploy test run and no outside heartbeat");
    const rel = JSON.parse((await text(srv, "/api/reliability")).body);
    ok(Array.isArray(rel.guarantees) && rel.guarantees.length >= 2 && !rel.guarantees.some((g) => /canary|outside production|before each deploy|blocks the release/i.test(g.claim)) && rel.incidents === undefined && rel.operator === UNNAMED_OPERATOR_SENTENCE, "the reliability report drops the hosted-only guarantees");
    const sec = await text(srv, "/.well-known/security.txt");
    ok(sec.status === 404 && /published no security contact/.test(sec.body), "security.txt is not served without a contact");
    ok((await text(srv, "/.well-known/glama.json")).status === 404, "nor is the directory ownership document");
    for (const p of ["/terms", "/privacy", "/dpa", "/company", "/security", "/trust"]) {
      const r = await text(srv, p);
      ok(r.status === 200 && /set by its operator|decided by its operator|its operator's responsibility|between you and its operator|run by its operator/.test(r.body) && r.body.includes("AGPL-3.0-or-later") && r.body.includes("/blob/main/LICENSE") && r.body.length < 140_000, `${p} stays alive as a short notice that names the operator's role and links the license`);
    }
    ok((await text(srv, "/terms")).body.includes('id="trademarks"'), "/terms keeps the trademarks anchor the footer links");
    {
      const press = await text(srv, "/press"), listed = await text(srv, "/listed");
      ok(press.status === 200 && listed.status === 200 && !LEAK.test(press.body) && !LEAK.test(listed.body) && /go to its operator/.test(press.body) && /up to its operator/.test(listed.body), "the hosted company's press kit and listings page give way to a short operator notice (the paths stay served: the sitemap and the site's links name them)");
    }
    {
      // The hosted company's release notes, blog and disclosures.
      for (const [p, to] of [["/changelog", "/changelog"], ["/changelog/archive", "/changelog/archive"], ["/changelog.xml", "/changelog.xml"], ["/blog", "/blog"], ["/Blog/", "/blog"], ["/blog.xml", "/blog.xml"], ["/blog/building-with-mcp", "/blog/building-with-mcp"], ["/transparency?email=x", "/transparency"]]) {
        const r = await fetch(srv.url + p, { redirect: "manual" });
        ok(r.status === 302 && r.headers.get("location") === `https://agent402.tools${to}` && r.headers.get("referrer-policy") === "no-referrer", `${p} is sent to the hosted service's page, with no query and no referrer (${r.status} ${r.headers.get("location")})`);
      }
      const LINKS = /href="\/(?:changelog|blog|transparency)["/?#.]/;
      const map = (await text(srv, "/sitemap.xml")).body + (await text(srv, "/sitemap-pages.xml")).body;
      ok(/<loc>/.test(map) && !/\/(?:changelog|blog|transparency)(?:<|\/)/.test(map), "the sitemap lists none of them");
      const chrome = home.replace(/<main[\s\S]*?<\/main>/, "");
      ok(/href="\/docs"/.test(chrome) && !LINKS.test(chrome), "the menu and footer link none of them");
    }
    const stats = JSON.parse((await text(srv, "/api/stats")).body);
    ok(stats.wallet === WALLET && stats.walletName === null, "/api/stats names the configured wallet and no wallet name");
    const api = JSON.parse((await text(srv, "/openapi.json")).body);
    ok(api.info?.contact && api.info.contact.name === undefined && api.info.contact.email === undefined, "the openapi contact block names nobody");
    const init = await text(srv, "/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
    ok(init.status === 200 && !LEAK.test(init.body), "the connector's initialize answer names nothing of the hosted company");
    const quote = await text(srv, "/api/hash", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: "hello" }) });
    ok(quote.status === 402 && quote.body.includes(WALLET) && !LEAK.test(quote.body) && !HOSTED_WALLET.test(quote.body), "the 402 pays the configured wallet and names nothing else");
  } finally { await srv.stop(); }
}

{
  const env = { TEST_RENDER_AS_HOSTED: "", WALLET_ADDRESS: WALLET, WALLET_ENS: "example-ops.base.eth", OPERATOR_NAME: "Example Tools", OPERATOR_LEGAL_ENTITY: "Example Tools Ltd", OPERATOR_SITE_NAME: "ExampleHub", OPERATOR_CONTACT_EMAIL: "ops@example.org", SECURITY_CONTACT_EMAIL: "sec@example.org", OPERATOR_TERMS_URL: "https://example.org/terms", OPERATOR_PRIVACY_URL: "https://example.org/privacy", OPERATOR_REFUND_URL: "https://example.org/refunds" };
  const srv = await bootPaidServer({ label: "operator-identity-set", env: { ...env, A2A_ENDPOINT: "on" } });
  try {
    ok(!/WARNING: this paid server/.test(srv.log()), "a server with its identity set boots without the operator warning");
    await sweep(srv, "set");
    const home = (await text(srv, "/")).body;
    {
      // OPERATOR_SITE_NAME is the site's name and mark, everywhere the shell draws them.
      const logo = (await text(srv, "/logo.svg")).body, icon = (await text(srv, "/favicon.svg")).body;
      ok(logo === icon && /<circle/.test(logo) && !/<path/.test(logo), "the icon files are the plain mark, not the Agent402 logo");
      const png = Buffer.from(await (await fetch(`${srv.url}/logo.png`)).arrayBuffer());
      const { readFileSync } = await import("node:fs");
      ok(!png.equals(readFileSync(new URL("../assets/brand/logo.png", import.meta.url))), "nor is /logo.png");
      const man = JSON.parse((await text(srv, "/manifest.webmanifest")).body);
      ok(man.name === "ExampleHub" && man.short_name === "ExampleHub", "the web manifest carries the site's name");
      for (const p of ["/", "/pricing", "/tools", "/tools/hash", "/docs", "/company", "/no-such-page"]) {
        const b = (await text(srv, p)).body;
        const title = (b.match(/<title>([^<]*)/) || [])[1] || "";
        const names = [...b.matchAll(/class="mlc-(?:brand|foot)-name">([^<]*)/g)].map((m) => m[1]);
        ok(title && !/Agent402/.test(title) && names.length === 2 && names.every((x) => x === "ExampleHub"), `${p}: the title, header and footer name the site (${title}; ${names.join(", ")})`);
        ok(!/<meta (?:property="og:(?:title|site_name)"|name="twitter:title") content="[^"]*Agent402/.test(b) && !/og:image|twitter:image|twitter:site|base:app_id/.test(b), `${p}: link previews name the site and carry no Agent402 card or account`);
        ok(!/viewBox="75 85 340 340"/.test(b.replace(/<main[\s\S]*?<\/main>/, "")), `${p}: the header and footer draw no Agent402 logo`);
        ok(/It runs the open source <a [^>]*>Agent402/.test(b), `${p}: the footer still says the server runs the Agent402 software`);
      }
    }
    ok(home.includes("This server is run by Example Tools.") && home.includes("mailto:ops@example.org"), "the footer names the operator and its contact");
    const man = JSON.parse((await text(srv, "/.well-known/x402")).body);
    ok(man.maintainer?.name === "Example Tools" && man.maintainer?.email === "ops@example.org" && JSON.stringify(man).includes('"payToName":"example-ops.base.eth"'), "the manifest names the operator and the wallet name it set");
    const sec = await text(srv, "/.well-known/security.txt");
    ok(sec.status === 200 && /^Contact: mailto:sec@example\.org$/m.test(sec.body) && !/Policy:/.test(sec.body), "security.txt carries the operator's security contact");
    const terms = (await text(srv, "/terms")).body, privacy = (await text(srv, "/privacy")).body, company = (await text(srv, "/company")).body;
    ok(terms.includes('href="https://example.org/terms"') && privacy.includes('href="https://example.org/privacy"'), "/terms and /privacy link the operator's own documents");
    ok(company.includes("Example Tools Ltd") && company.includes("mailto:ops@example.org") && company.includes("mailto:sec@example.org"), "/company names the operator, its legal entity and both contacts");
    const api = JSON.parse((await text(srv, "/openapi.json")).body);
    ok(api.info.contact.name === "Example Tools" && api.info.contact.email === "ops@example.org", "the openapi contact block names the operator");
    ok(/ops@example\.org/.test((await text(srv, "/support")).body), "a page that tells a reader where to write names the operator's address");
    const card = JSON.parse((await text(srv, "/.well-known/agent-card.json")).body);
    ok(card.provider?.organization === "Example Tools", "the agent card's provider is the operator");
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
