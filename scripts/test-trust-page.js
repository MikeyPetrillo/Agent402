#!/usr/bin/env node
// /trust and the /company contact block state only what the code runs.
//
//   node scripts/test-trust-page.js          (offline, no server)
//
// Each statement on /trust is pinned to its source here: a provider it names
// must be named in the privacy policy and called from src/, a figure it prints
// must equal the value its module runs, the outside probe's schedule is the
// Worker's cron, the restore suites must sit in a CI lane, and the alarm words
// it quotes must be the ones both pagers read. Change the code without the
// page (or the page without the code) and this fails. It also checks the
// page is reachable (route, footer, /security, /privacy, /company, sitemap,
// page-dates source list, llms.txt) and that /company prints the business
// phone, the legal entity sentence, the postal address from the variable the
// mail footer reads, and only mailboxes the site already uses.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { pageText } from "./lib/html-text.js";
import { expandedDeployWorkflow } from "./lib/ci-workflow.js";
import { CONFORMANCE_PATH } from "../src/conformance-path.js";
import { REFUND_TERMS_PATH } from "../src/refund-terms-path.js";
import { TOOL_RELIABILITY_PATH, TOOL_RELIABILITY_MIN_SAMPLE } from "../src/tool-reliability.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const BASE = "https://agent402.tools";
delete process.env.COMPANY_POSTAL_ADDRESS;
delete process.env.BACKUP_UTC_HOUR;
delete process.env.BACKUP_KEEP_DAYS;
delete process.env.BACKUP_STALE_HOURS;

const { trustPage, trustSubprocessors, hstsYears } = await import("../src/trust-page.js");
const { privacyPage } = await import("../src/privacy.js");
const { securityPage } = await import("../src/security-page.js");
const { companyPage, COMPANY_PHONE, COMPANY_MAILBOXES, LEGAL_ENTITY_SENTENCE } = await import("../src/company.js");
const { ledgerFooterCompact } = await import("../src/ledger-chrome.js");
const { backupKeepDays, backupUtcHour, backupStaleHours, encryptBackupBuffer, decryptBackupBuffer, parseEncKey } = await import("../src/backup.js");
const { IDEM_TTL_MS } = await import("../src/idempotency-store.js");
const { ALWAYS_HEADERS } = await import("../src/security-headers.js");
const { sitemapPages, sitemapXml, llmsFullTxt } = await import("../src/seo.js");
const { PAGE_SOURCES } = await import("../src/page-dates.js");

const trustHtml = trustPage(BASE);
const trust = pageText(trustHtml);
const privacy = pageText(privacyPage(BASE));

// ---- the page renders --------------------------------------------------------
ok(/<title>[^<]*Trust/.test(trustHtml) && /<h1[^>]*>Trust at Agent402\.<\/h1>/.test(trustHtml), "/trust renders with its title and h1");
for (const h of ["Subprocessors", "What we store, and where", "Encryption", "Backups and restore tests", "Incidents and status", "Security reports"]) {
  ok(trust.includes(h), `/trust has the "${h}" section`);
}

// ---- subprocessors: named in the privacy policy, called from src/ -------------
// Every src/*.js and src/tools/*.js file, read once.
const srcFiles = [];
const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); if (statSync(p).isDirectory()) { if (f !== "generated") walk(p); } else if (p.endsWith(".js")) srcFiles.push(p); } };
walk(fileURLToPath(new URL("../src", import.meta.url)));
const srcAll = srcFiles.filter((f) => !/\/(privacy|trust-page)\.js$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
// The provider -> a host or marker its client code uses. A provider on the
// page with no entry here fails, so a new row needs its call site named.
const CALL_SITE = {
  Railway: ".railway.internal",
  Stripe: "api.stripe.com",
  ZeptoMail: "api.zeptomail.com",
  Resend: "api.resend.com",
  OpenAI: "api.openai.com",
  OpenRouter: "openrouter.ai/api",
  "Brave Search API": "api.search.brave.com",
  // No direct call: report products and /v1 web searches reach it through the model aggregator's web search, by this engine name.
  Exa: 'engine: "exa"',
  "X API": "api.x.com",
  TypeSafe: "api.typesafe.ai",
  "Coinbase CDP": "api.cdp.coinbase.com",
  "Tempo's relay": "TEMPO_API_KEY",
  "Tempo's transfer data feed": "api.tempo.xyz",
  "Google Analytics": "googletagmanager.com",
  PostHog: "posthog.com",
  "Circle Gateway": "gateway-api.circle.com",
  // The page-speed beacon's host, which the pages' loader and policy name.
  "Cloudflare Web Analytics": "static.cloudflareinsights.com",
  // The edge in front of the site: the server reads the client address it sets.
  Cloudflare: "CF-Connecting-IP",
  "direct inference provider": "DIRECT_UPSTREAM_URL",
  "Example Inference": "DIRECT_UPSTREAM_URL",
};
// A provider /trust names ahead of the privacy policy, which waits on an owner
// decision. The entry fails once /privacy names it, so it is removed then.
const subs = trustSubprocessors();
ok(subs.length >= 10, `the subprocessor table lists ${subs.length} rows`);
for (const s of subs) {
  ok(trust.includes(s.name) && trust.includes(s.category), `/trust prints the ${s.category} row (${s.name})`);
  ok(Array.isArray(s.providers) && s.providers.length > 0 && s.providers.every((p) => s.name.includes(p)), `the ${s.category} row names each of its providers (${(s.providers || []).join(", ")})`);
  for (const part of s.providers || []) {
    const site = CALL_SITE[part];
    ok(Boolean(site), `"${part}" has a call site named in this test`);
    if (site) ok(srcAll.includes(site), `"${part}" is called from src/ (${site})`);
    ok(privacy.includes(part), `"${part}" is named in the privacy policy`);
  }
}
// The search engine the report products and /v1 web searches reach through the
// model aggregator stays named on both pages for as long as any call site names
// it, whether or not a tool of its own is in the catalog.
{
  const reportSearchSites = srcFiles.filter((f) => !/\/(privacy|trust-page)\.js$/.test(f) && readFileSync(f, "utf8").includes(CALL_SITE.Exa)).length;
  const row = subs.find((s) => s.providers.includes("Exa"));
  ok(reportSearchSites >= 2, `control: report and model web searches name their search engine in src/ (${reportSearchSites} files)`);
  ok(Boolean(row) && row.providers.includes("OpenRouter") && /report/i.test(row.gets) && /search quer/i.test(row.gets), "/trust lists the report search engine, reached through the model aggregator, with what it gets");
  ok(/report products[^<]{0,200}search quer[^<]{0,80}Exa[^<]{0,40}OpenRouter/i.test(privacy.replace(/\s+/g, " ")), "/privacy says report and model web searches send their search queries to it through the model aggregator");
  ok(!/exa-search|exa-answer|exa-contents/.test(privacy) && !/exa-search|exa-answer|exa-contents/.test(trust), "neither page names a retired search route");
}
ok(subs.some((s) => s.name === "Cloudflare") && /Cloudflare[\s\S]{0,200}IP address/.test(trust), "the network edge in front of the site is a row, with what it sees");
{
  const stripe = subs.find((s) => s.name === "Stripe")?.gets || "";
  ok(/ledger mirror/.test(stripe) && /wallet address, transaction id, amount/.test(stripe) && /optional Stripe ledger mirror[\s\S]*wallet address, transaction id, amount/.test(privacy), "the Stripe row names the optional ledger mirror and its fields, as the privacy policy does");
  const ph = subs.find((s) => s.providers.includes("PostHog"))?.gets || "";
  for (const field of ["keyed hash of the paying wallet", "first word of the caller's User-Agent", "keyed hash of one declared input field", "error message"]) {
    ok(ph.includes(field) && privacy.includes(field), `the PostHog row names the server's service events: ${field} (as /privacy does)`);
  }
}
{
  // The newsletter's provider: a row of its own exactly while the newsletter is on, ours to control (not on /dpa).
  const ON = { NEWSLETTER: "on", EMAIL_FROM: "news@example.test", RESEND_API_KEY: "unit", COMPANY_POSTAL_ADDRESS: "1 Test Road", NEWSLETTER_SECRET: "unit-newsletter-secret-0123456789abcdef" };
  const saved = Object.fromEntries(Object.keys(ON).map((k) => [k, process.env[k]]));
  const row = () => trustSubprocessors().find((s) => s.category === "Newsletter");
  ok(!row() && !/newsletter/i.test(trust), "newsletter off: /trust does not mention it");
  Object.assign(process.env, ON);
  const on = row(), { dpaPage } = await import("../src/dpa.js");
  ok(on?.name === "Resend" && on.controllerOnly === true && pageText(trustPage(BASE)).includes(on.gets) && /The newsletter is sent through Resend/.test(pageText(privacyPage(BASE))) && !/newsletter/i.test(pageText(dpaPage(BASE)).split("Get Agent402 news")[0]), "newsletter on: /trust names its provider, as /privacy does, and /dpa does not");
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
{
  // The direct inference provider: a row exactly while /privacy names it.
  const KEYS = ["DIRECT_UPSTREAM_URL", "DIRECT_UPSTREAM_KEY", "DIRECT_UPSTREAM_MODELS", "DIRECT_UPSTREAM_NAME"];
  const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const direct = () => trustSubprocessors().find((s) => s.category === "AI models (direct)");
  ok(!direct() && !privacy.includes("direct inference provider"), "with the direct upstream off, neither page names a direct inference provider");
  Object.assign(process.env, { DIRECT_UPSTREAM_URL: "https://inference.example.test/v1", DIRECT_UPSTREAM_KEY: "unit", DIRECT_UPSTREAM_MODELS: "a/b=c" });
  delete process.env.DIRECT_UPSTREAM_NAME;
  for (const name of ["", "Example Inference"]) {
    if (name) process.env.DIRECT_UPSTREAM_NAME = name;
    const row = direct(), p = pageText(privacyPage(BASE)), t = pageText(trustPage(BASE));
    const part = row?.providers?.[0] || "";
    ok(Boolean(row) && t.includes(row.name) && p.includes(part) && Boolean(CALL_SITE[part]) && srcAll.includes(CALL_SITE[part]), `with the direct upstream on${name ? " and named" : ""}, /trust has its row and /privacy names it (${part})`);
    ok(/zero data retention/.test(row?.gets || "") && /zero data retention/.test(p), "the direct row states zero data retention, as /privacy does");
  }
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  ok(!direct(), "control: the row leaves with the switch");
}
{
  // The page-speed beacon: a row on /trust exactly while a valid site token
  // turns it on (src/cdn-rum.js cdnRumOn), as /privacy describes it.
  const { dpaPage } = await import("../src/dpa.js");
  const saved = process.env.CF_WEB_ANALYTICS_TOKEN;
  const rum = () => trustSubprocessors().find((s) => s.name === "Cloudflare Web Analytics");
  const pages = () => ({ p: pageText(privacyPage(BASE)), t: pageText(trustPage(BASE)), d: pageText(dpaPage(BASE)) });
  for (const [label, value] of [["unset", undefined], ["not a site token", "not-a-site-token"]]) {
    if (value === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = value;
    const { p, t, d } = pages();
    ok(!rum() && ![p, t, d].some((x) => x.includes("Cloudflare Web Analytics")), `with the beacon's token ${label}, no page names Cloudflare Web Analytics`);
  }
  process.env.CF_WEB_ANALYTICS_TOKEN = "f".repeat(32);
  {
    const row = rum(), { p, t, d } = pages();
    ok(Boolean(row) && t.includes(row.name) && t.includes(row.category) && p.includes(row.name) && srcAll.includes(CALL_SITE[row.name]), `with a site token, /trust lists the beacon and /privacy names it (${row?.category})`);
    // We are the controller of what it measures (visits to our own site), so
    // it is no sub-processor of the addendum (src/dpa.js dpaSubprocessors).
    ok(row?.controllerOnly === true && !d.includes(row.name), "with a site token, /dpa does not list the beacon");
    ok(/without cookies/.test(row?.gets || "") && /without cookies/.test(p) && /outside the EU, the EEA, the UK and Switzerland/.test(row?.gets || ""), "the beacon row says who loads it and that it sets no cookie, as /privacy does");
  }
  if (saved === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = saved;
}
ok(!srcAll.includes("api.example-provider.invalid") && CALL_SITE.Stripe && srcAll.includes(CALL_SITE.Stripe), "control: the call-site scan finds a real host and not a made-up one");
ok(/outside seller/.test(trust) && /outside seller/.test(privacy), "outside sellers are described by role, as in the privacy policy");

// ---- what we store ------------------------------------------------------------
ok(trust.includes(`cached answers up to ${Math.round(IDEM_TTL_MS / 60000)} minutes`), `the retry cache window is the idempotency store's (${Math.round(IDEM_TTL_MS / 60000)} min)`);
ok(/for one hour, or 24 hours for the per-client daily allowance/.test(privacy) && trust.includes("one hour, or 24 hours for the free trial's daily allowance"), "counter windows match the privacy policy");
ok(/An entry is removed only\s*\n?\/\/ after its database write committed/.test(src("src/ledger-journal-redis.js")) && trust.includes("until its database write commits"), "a journaled money record lives until its database write commits (src/ledger-journal-redis.js)");
ok(trust.includes(`A nightly copy of the state database ${backupKeepDays()} days`) || new RegExp(`nightly copy of the state database\\s+${backupKeepDays()} days`).test(trust), `backup retention on /trust is backupKeepDays() (${backupKeepDays()})`);
ok(privacy.includes(`deleted by the storage's retention rule after ${backupKeepDays()} days`) && trust.includes(`deleted by the storage's retention rule after ${backupKeepDays()} days`), "the privacy policy states the same backup retention, kept by the storage's retention rule as /trust says");
ok(!/deletes each copy|each copy is deleted\s+after/.test(trust + privacy), "neither page says the server itself deletes the backups (the storage's retention rule does)");
ok(trust.includes(`not-expiring`) && /if \(status\.retention === "not-expiring"/.test(src("src/backup.js")), "/trust names the not-expiring word, which the backup word reads from the retention reading");
{
  // The word fires past the retention period plus its grace, and /trust says exactly that.
  const { RETENTION_GRACE_DAYS, retentionWord } = await import("../src/backup.js");
  const keep = backupKeepDays(), day = 86_400_000, now = Date.parse("2026-12-16T12:00:00Z");
  const night = (ago) => [{ key: `backups/${new Date(now - ago * day).toISOString().slice(0, 10)}/x.gz` }];
  ok(retentionWord(night(keep + RETENTION_GRACE_DAYS), { keepDays: keep, now }) === "expiring" && retentionWord(night(keep + RETENTION_GRACE_DAYS + 1), { keepDays: keep, now }) === "not-expiring", `not-expiring fires only past ${keep} days plus the ${RETENTION_GRACE_DAYS}-day grace`);
  ok(trust.includes(`not-expiring when a copy is still stored more than ${RETENTION_GRACE_DAYS} days past those ${keep} days`) && !trust.includes(`older than ${keep} days is still stored`), "/trust states the grace the code runs, not the bare period");
}

ok(trust.includes("Backups (separate object storage)") && !/offsite/i.test(trust) && privacy.includes("object storage"), "backups are named as separate object storage, consistent with the hosting row and /privacy");

// ---- encryption -----------------------------------------------------------------
const hsts = (ALWAYS_HEADERS.find(([k]) => k === "Strict-Transport-Security") || [])[1];
ok(/max-age=\d+; includeSubDomains; preload/.test(hsts || ""), `every answer's HSTS header carries includeSubDomains and preload (${hsts})`);
ok(/for \(const \[name, value\] of ALWAYS_HEADERS\) res\.setHeader\(name, value\);/.test(src("src/security-headers.js")), "the middleware sets ALWAYS_HEADERS on every answer");
ok(trust.includes(`Strict-Transport-Security: ${hsts}`), "/trust quotes the HSTS header exactly");
ok(hstsYears() === 2 && /for two years/.test(trust), `/trust's HSTS lifetime is the header's (${hstsYears()} years)`);
{
  const key = parseEncKey("ab".repeat(32));
  const enc = encryptBackupBuffer(Buffer.from("row"), key);
  ok(enc.subarray(0, 8).toString() === "A402ENC1" && decryptBackupBuffer(enc, key).toString() === "row", "backup objects encrypt and decrypt with the AES-256-GCM envelope");
  ok(/createCipheriv\("aes-256-gcm"/.test(src("src/backup.js")) && trust.includes("AES-256-GCM"), "/trust names the cipher src/backup.js uses");
}
{
  // The emailed report link (/r/<checkout session>) is not signed: the HMAC claim is scoped as /security scopes it.
  const scope = "Links we email (confirmations, unsubscribes, monitor management) are HMAC-signed";
  ok(trust.includes(scope) && pageText(securityPage(BASE)).includes(scope) && !/the links we email are HMAC-signed/i.test(trust), "the HMAC claim on /trust carries the scope /security states");
  ok(/\/r\/\$\{/.test(src("src/human-checkout.js")), "control: the report link is a bare /r/<session> path");
}
ok(/if \(keyState === "unset" && backupProduction\(\)\) return "unencrypted";/.test(src("src/backup.js")), "the backup word reads unencrypted in production without a key");

// ---- backups and restore tests ---------------------------------------------------
ok(backupUtcHour() === 4 && trust.includes("starting at 04:00 UTC"), "the nightly hour on /trust is backupUtcHour()");
ok(/now\.getUTCHours\(\) !== cfg\(\)\.utcHour/.test(src("src/backup.js")), "the scheduler runs in that hour");
ok(backupStaleHours() === 26 && trust.includes(`no run has succeeded in ${backupStaleHours()} hours`), "the stale threshold on /trust is backupStaleHours()");
ok(/const staleMs = backupStaleHours\(\) \* 3600_000;/.test(src("src/backup.js")), "backupAlarmStatus reads the same stale threshold");
{
  const worker = src("workers/status-probe/src/index.js"), hb = src(".github/workflows/heartbeat.yml");
  const bad = (worker.match(/const BACKUP_BAD = new Set\(\[([^\]]*)\]\)/) || [])[1] || "";
  for (const w of ["stale", "failed", "held", "unencrypted", "not-expiring"]) {
    ok(bad.includes(`"${w}"`) && new RegExp(`held\\|failed\\|stale\\|unencrypted`).test(hb), `both observers page on backup=${w}`);
  }
}
{
  const deploy = expandedDeployWorkflow();
  ok(/^\s+t node scripts\/test-backup-restore\.js$/m.test(deploy), "the object restore test runs in a CI lane");
  ok(/^\s+t node scripts\/test-backup-state\.js$/m.test(deploy) && /state-restore/.test(src("scripts/test-backup-state.js")), "the state-table restore test runs in a CI lane and drives scripts/state-restore.js");
}

// ---- incidents and status ---------------------------------------------------------
ok(/crons = \["\*\/5 \* \* \* \*"\]/.test(src("workers/status-probe/wrangler.toml")) && trust.includes("an outside probe that runs every five minutes"), "the outside probe's five-minute schedule is the Worker's cron");
ok(/refundsOwed: await/.test(serverSource()) && /if \(w === "owed" \|\| w === "aging" \|\| w === "overdue" \|\| w === "stuck"\) return "bad";/.test(src("workers/status-probe/src/index.js")), "refundsOwed is a gateway-status word the status Worker pages on");
ok(/export function receiptProvesCharge/.test(src("src/refund-ledger.js")) && /repaid only after the charge is proven on chain/.test(trust), "refunds wait for on-chain proof (src/refund-ledger.js)");
ok(/workflow_dispatch:/.test(src(".github/workflows/refund.yml")), "the refund run is dispatched by hand");

// ---- security reports ----------------------------------------------------------------
ok(/acknowledgement within two business days/.test(src("SECURITY.md")) && trust.includes("acknowledge within two business days"), "the acknowledgement window matches SECURITY.md");
ok(/node scripts\/advisory-triage-check\.js/.test(src(".github/workflows/heartbeat.yml")), "the heartbeat checks reports waiting in triage");

// ---- refund terms, payer screening, per-tool reliability ------------------------------
{
  ok(trust.includes(REFUND_TERMS_PATH) && /Every first-contact 402 links it/.test(trust) && /refundTerms: `\$\{origin\}\$\{REFUND_TERMS_PATH\}`/.test(src("src/payment-guide.js")), "/trust names the refund terms document and the 402 block links it (src/payment-guide.js)");
  const { PAYER_SCREEN_RAILS } = await import("../src/payer-screen-rails.js");
  ok(PAYER_SCREEN_RAILS.credits.identifier === null && PAYER_SCREEN_RAILS["mpp-stripe"].identifier === null && /carry no payer address/.test(trust), "/trust says the card and credits rails carry no payer address, as the screen table does");
  ok(["x402-evm", "x402-svm", "x402-stellar", "x402-avm", "mpp-tempo-relay"].every((k) => typeof PAYER_SCREEN_RAILS[k].identifier === "string") && /the paying wallet on Tempo/.test(trust), "every rail /trust says is screened has an identifier in the screen table");
  ok(trust.includes(TOOL_RELIABILITY_PATH) && trust.includes(`fewer than ${TOOL_RELIABILITY_MIN_SAMPLE} calls`) && /last seven days/.test(trust) && /measured or not enough data/.test(trust) && !/sample/i.test(trust.slice(trust.indexOf(TOOL_RELIABILITY_PATH), trust.indexOf(TOOL_RELIABILITY_PATH) + 400)), "/trust states the per-tool window and the sample floor the module runs");
  process.env.TOOL_RELIABILITY_PUBLIC = "off";
  const offText = pageText(trustPage(BASE));
  delete process.env.TOOL_RELIABILITY_PUBLIC;
  ok(!offText.includes(TOOL_RELIABILITY_PATH), "TOOL_RELIABILITY_PUBLIC=off: /trust no longer offers the per-tool table");
}

// ---- every internal link on /trust is a served route --------------------------------
{
  const server = serverSource();
  // The page's own content: from its h1 to the shared footer (the nav and footer have their own tests).
  const content = trustHtml.slice(trustHtml.indexOf("Trust at Agent402."), trustHtml.indexOf("<footer"));
  const hrefs = [...content.matchAll(/href="(\/[^"#?]*)/g)].map((m) => m[1]).filter((h) => !h.startsWith("//"));
  // A route registered under a path constant (app.get(CONFORMANCE_PATH, ...)) counts with its value.
  const viaConstant = new Set([[CONFORMANCE_PATH, "CONFORMANCE_PATH"], [REFUND_TERMS_PATH, "REFUND_TERMS_PATH"], [TOOL_RELIABILITY_PATH, "TOOL_RELIABILITY_PATH"]].filter(([, name]) => server.includes(`app.get(${name},`)).map(([path]) => path));
  const missing = [...new Set(hrefs)].filter((h) => h !== "/" && !viaConstant.has(h) && !server.includes(`app.get("${h}"`) && !server.includes(`"${h}"`));
  ok(hrefs.length > 5 && missing.length === 0, `every internal link on /trust is a route (${missing.join(", ") || "all served"})`);
}

// ---- reachability ----------------------------------------------------------------------
ok(/app\.get\("\/trust", /.test(serverSource()), "server.js serves /trust");
ok(ledgerFooterCompact().includes('href="/trust"'), "the footer links /trust");
// The page's own body, before the shared footer (which links /trust on every page).
const ownBody = (html) => html.slice(0, html.indexOf("<footer"));
ok(!ownBody("<p>x</p>" + ledgerFooterCompact()).includes('href="/trust"') && ownBody('<p><a href="/trust">t</a></p>' + ledgerFooterCompact()).includes('href="/trust"'), "control: the body slice leaves the footer's link out");
ok(ownBody(securityPage(BASE)).includes('href="/trust"'), "/security links /trust in its own text");
ok(ownBody(privacyPage(BASE)).includes('href="/trust"'), "/privacy links /trust in its own text");
ok(ownBody(companyPage(BASE)).includes('href="/trust"'), "/company links /trust in its own text");
ok(sitemapPages(BASE, {}).includes(`<loc>${BASE}/trust</loc>`) && sitemapXml(BASE, {}).includes(`<loc>${BASE}/trust</loc>`), "both sitemaps list /trust");
ok(JSON.stringify(PAGE_SOURCES["/trust"]) === JSON.stringify(["src/trust-page.js"]), "page-dates dates /trust from its module");
ok(llmsFullTxt(BASE, {}).includes(`(${BASE}/trust)`), "llms-full.txt lists /trust beside /security and /company");

// ---- /company contact block -----------------------------------------------------------
{
  const html = companyPage(BASE), text = pageText(html);
  ok(text.includes(COMPANY_PHONE.display) && html.includes(`href="tel:${COMPANY_PHONE.tel}"`), "/company prints the business phone with a tel link");
  ok(COMPANY_PHONE.tel.replace(/\D/g, "").endsWith(COMPANY_PHONE.display.replace(/\D/g, "")), "the tel link dials the printed number");
  ok(LEGAL_ENTITY_SENTENCE === "Havok Holdings LLC (formerly CardHavok LLC)" && text.includes(LEGAL_ENTITY_SENTENCE), "/company states the legal entity sentence");
  ok(pageText(ledgerFooterCompact()).includes(`© ${new Date().getUTCFullYear()} `) && pageText(ledgerFooterCompact()).includes("Havok Holdings LLC"), "the brand credit stays Havok Holdings LLC");
  for (const role of ["Email", "Security", "Partnerships and investors", "Phone"]) ok(new RegExp(`<th scope="row">${role}</th>`).test(html), `/company lists the ${role} contact`);
  {
    // One email row names every role the operator mailbox answers, so the address is printed once in the table.
    const table = (html.match(/<table class="co-contacts"[\s\S]*?<\/table>/) || [""])[0];
    ok((table.match(/mailto:help@agent402\.tools/g) || []).length === 1 && /Support, billing and refunds, legal and abuse/.test(table) && (table.match(/mailto:security@agent402\.tools/g) || []).length === 1, "/company prints the help address once, with the roles it answers, and the security address once in its own row");
    ok((pageText(html).match(/help@agent402\.tools/g) || []).length === 1 && !/mike@agent402\.tools/.test(html), "/company shows the help address as text once (the contact table); the form and the footer link to it without repeating it");
  }
  ok(!/<th scope="row">Mail<\/th>/.test(html), "with COMPANY_POSTAL_ADDRESS unset, no postal row is printed");
  // Every role reads one of the role addresses: no other address on the page.
  const boxes = [...new Set([...html.matchAll(/mailto:([^"?]+)/g)].map((m) => m[1]))].sort();
  ok(JSON.stringify(boxes) === JSON.stringify(Object.values(COMPANY_MAILBOXES).sort()), `/company prints exactly the role addresses: help, security and the company mailbox (${boxes.length})`);
  const others = ["src/privacy.js", "src/security-page.js", "SECURITY.md"].map(src).join("\n");
  ok(src("src/privacy.js").includes(COMPANY_MAILBOXES.operator) && src("src/security-page.js").includes(COMPANY_MAILBOXES.security) && src("SECURITY.md").includes(COMPANY_MAILBOXES.security), "/privacy names the help address; /security and SECURITY.md name the security address");
  void others;
  ok(/"@type": "ContactPoint", contactType: "billing support"/.test(src("src/company.js")) && html.includes('"telephone":"+17043138483"'), "the JSON-LD carries the billing contact and the phone");
  process.env.COMPANY_POSTAL_ADDRESS = "Havok Holdings LLC\nPO Box 65\nSample Town, NC 00000";
  const withPostal = companyPage(BASE);
  ok(/<th scope="row">Mail<\/th><td>Havok Holdings LLC, PO Box 65, Sample Town, NC 00000<\/td>/.test(withPostal), "/company prints COMPANY_POSTAL_ADDRESS as one line, the value the mail footer appends");
  const { postalAddress } = await import("../src/email.js");
  ok(postalAddress().replace(/\s*\n\s*/g, ", ") === "Havok Holdings LLC, PO Box 65, Sample Town, NC 00000", "the mail footer reads the same variable");
  delete process.env.COMPANY_POSTAL_ADDRESS;
}

// /privacy covers /scorecard, and its sample-transaction sentence follows SCORECARD_PUBLISH_TX
{
  const prev = process.env.SCORECARD_PUBLISH_TX;
  delete process.env.SCORECARD_PUBLISH_TX;
  const off = pageText(privacyPage(BASE));
  process.env.SCORECARD_PUBLISH_TX = "on";
  const on = pageText(privacyPage(BASE));
  if (prev === undefined) delete process.env.SCORECARD_PUBLISH_TX; else process.env.SCORECARD_PUBLISH_TX = prev;
  ok(/buyer scorecard[\s\S]{0,200}monthly[\s\S]{0,120}counts only[\s\S]{0,200}never a wallet\s+address/.test(off), "/privacy says the scorecard publishes monthly counts only, never a wallet address");
  ok(!/sample settlement transactions/.test(off), "/privacy names no scorecard transaction links while SCORECARD_PUBLISH_TX is off");
  ok(/sample settlement transactions[\s\S]{0,120}paying wallet/.test(on), "/privacy says the scorecard links sample transactions that show the payer while SCORECARD_PUBLISH_TX is on");
  ok(/Cloudflare[\s\S]{0,200}IP address/.test(off), "/privacy names Cloudflare and what it sees");
}
// Chain nodes, the live stores and a personal data breach: each sentence is
// read against the code it describes.
{
  const { storesOnPrivateNetwork, CHAIN_NODE_SENTENCE } = await import("../src/trust-page.js");
  const { OP_SESSION_TTL_MS, opSessionIdleMs, durationWords } = await import("../src/operator-session-limits.js");
  const keep = { db: process.env.STATE_DATABASE_URL, redis: process.env.REDIS_URL };
  const text = pageText(trustPage(BASE));
  ok(text.includes(CHAIN_NODE_SENTENCE) && /PublicNode/.test(CHAIN_NODE_SENTENCE) && /Alchemy/.test(CHAIN_NODE_SENTENCE), "/trust says which chain nodes receive a wallet address or a transaction id");
  ok(/publicnode\.com/.test(src("src/rpc-terms.js")) && /alchemy\.com/.test(src("src/rpc-terms.js")) && /alchemyRpcFor/.test(src("src/evm-rpcs.js")), "both node providers the sentence names are hosts the server's RPC list reads");
  ok(!trustSubprocessors().some((r) => /PublicNode|Alchemy/.test(r.name)), "the node providers sit under the table, so the addendum's authorized list does not move");
  ok(text.includes(`a browser operator session ends after ${durationWords(opSessionIdleMs())} without a request and after ${durationWords(OP_SESSION_TTL_MS)} at most`), "/trust prints the operator session limits the server enforces");
  ok(!/private network/.test(text), "no store configured: /trust does not say the stores are on a private network");
  ok(storesOnPrivateNetwork({}) === false && storesOnPrivateNetwork({ STATE_DATABASE_URL: "postgres://u:p@db.example.com:5432/x" }) === false
    && storesOnPrivateNetwork({ STATE_DATABASE_URL: "postgres://u:p@pg.railway.internal:5432/x", REDIS_URL: "redis://cache.example.com:6379" }) === false
    && storesOnPrivateNetwork({ STATE_DATABASE_URL: "not a url" }) === false
    && storesOnPrivateNetwork({ STATE_DATABASE_URL: "postgres://u:p@pg.railway.internal.example.com/x" }) === false
    && storesOnPrivateNetwork({ STATE_DATABASE_URL: "postgres://u:p@pg.railway.internal:5432/x", REDIS_URL: "redis://default:p@redis.railway.internal:6379" }) === true,
  "the private-network sentence needs every configured store on a private host");
  process.env.STATE_DATABASE_URL = "postgres://u:p@pg.railway.internal:5432/x"; process.env.REDIS_URL = "redis://default:p@redis.railway.internal:6379";
  ok(/reaches the live database and Redis over the hosting platform's private network/.test(pageText(trustPage(BASE))), "both stores on private hosts: /trust says so");
  process.env.REDIS_URL = "redis://default:p@redis.example.com:6379";
  ok(!/private network/.test(pageText(trustPage(BASE))), "one store on a public host: the sentence is gone");
  for (const [k, v] of [["STATE_DATABASE_URL", keep.db], ["REDIS_URL", keep.redis]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  const { BREACH_NOTICE_SENTENCE } = await import("../src/trust-page.js");
  const privacyText = pageText(privacyPage(BASE));
  ok(BREACH_NOTICE_SENTENCE === "If a breach affects your personal data, we notify you and the authorities the law requires, without undue delay." && text.includes(BREACH_NOTICE_SENTENCE) && privacyText.includes(BREACH_NOTICE_SENTENCE) && /id="breach"/.test(privacyPage(BASE)), "/trust and /privacy state the breach notice in the same words");
  ok(/gives us no contact address/.test(text) && /gives us no\s+contact address/.test(privacyText) && /href="\/dpa"/.test(trustPage(BASE)), "both pages say a wallet-only buyer gave no contact address, and /trust links the addendum's notice");
  // The sentence ships with what the operator works from: the contact counts by product.
  const server = serverSource();
  ok(/app\.get\("\/__operator\/buyer-contacts\.json", async \(req, res\) => \{\n  if \(!operatorAuthed\(req\)\) return operatorNotFound\(req, res\);/.test(server) && /buyerContactCounts/.test(src("src/buyer-contacts.js")), "the operator can read which buyer contact points are held, by product");
}
// A copy of a large kept answer in object storage (src/idempotency-durable.js):
// the stores row and the encryption sentence print only while the store makes
// one (its bucket settings and a shared store named by REDIS_URL), so a server
// with no bucket names no store it does not have. The hosting row says the
// same thing either way.
{
  const { keptAnswerCopiesOn } = await import("../src/idempotency-durable.js");
  ok(/import \{ keptAnswerCopiesOn \} from "\.\/idempotency-durable\.js";/.test(src("src/trust-page.js")) && !/function keptAnswerCopiesOn/.test(src("src/trust-page.js")), "/trust reads the store's own predicate for the copies, with none of its own");
  const KEYS = ["REDIS_URL", "IDEM_LARGE_DURABLE", "IDEM_LARGE_S3_ENDPOINT", "IDEM_LARGE_S3_BUCKET", "IDEM_LARGE_S3_KEY_ID", "IDEM_LARGE_S3_SECRET"];
  const keep = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  const render = (env) => { for (const k of KEYS) delete process.env[k]; Object.assign(process.env, env); return { on: keptAnswerCopiesOn(), text: pageText(trustPage(BASE)).replace(/\s+/g, " ") }; };
  const BUCKET = { IDEM_LARGE_S3_ENDPOINT: "https://storage.example", IDEM_LARGE_S3_BUCKET: "kept", IDEM_LARGE_S3_KEY_ID: "id", IDEM_LARGE_S3_SECRET: "not-a-secret" };
  const ROW = "Kept-answer copies (object storage)", HELD = "An encrypted copy of a paid answer over 1 MB while it is kept for a repeat; the key to each copy is kept in Redis, not with the copy", KEPT = "As long as the answer is kept; a copy left behind is deleted within minutes, or by the storage's retention rule within two days", ENC = "A copy of a large kept answer is encrypted the same way before upload, under a key made for that one copy.";
  const off = render({}), noStore = render(BUCKET), turnedOff = render({ ...BUCKET, REDIS_URL: "redis://store.example:6379", IDEM_LARGE_DURABLE: "off" }), partial = render({ ...BUCKET, IDEM_LARGE_S3_SECRET: "", REDIS_URL: "redis://store.example:6379" }), on = render({ ...BUCKET, REDIS_URL: "redis://store.example:6379" });
  for (const [k, v] of Object.entries(keep)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  ok(on.on && [ROW, HELD, KEPT, ENC].every((t) => on.text.includes(t)), "with a bucket and a shared store set, /trust prints the kept-answer copies row and its encryption sentence");
  ok([off, noStore, turnedOff, partial].every((r) => !r.on && !/Kept-answer copies/.test(r.text) && !r.text.includes(ENC)), "with no bucket, no shared store, a setting missing or IDEM_LARGE_DURABLE=off, /trust names no such store");
  const hosting = subs.find((s) => s.providers.includes("Railway"));
  ok(hosting.category === "Hosting and object storage" && hosting.gets === "Everything the service stores, the nightly backups and any copy of a large kept answer (each encrypted before upload)" && off.text.includes(hosting.gets), "the hosting row names object storage and the copies it may hold, in every render");
  // The hosting provider's own snapshots of the database's disk: a stores row
  // after the nightly backups in every render, the same fact under Backups,
  // and an encryption sentence that speaks of the nightly backup objects only
  // (we do not encrypt the provider's snapshots). The settings behind it are
  // read back daily (scripts/disk-snapshots-check.js).
  const SNAP = "Database disk snapshots (hosting provider) A daily snapshot of the state database's disk, taken and kept by the hosting provider Each deleted within a week";
  ok([off, on].every((r) => r.text.includes(`A nightly copy of the state database ${backupKeepDays()} days ${SNAP}`)) && on.text.includes(`${SNAP} ${ROW}`) && off.text.includes(`${SNAP} Operational logs`), "the provider's disk snapshots are a stores row right after the nightly backups, with the copies row on or off");
  ok([off, on].every((r) => r.text.includes("both outside observers page on each word. The hosting provider also takes a daily snapshot of the database's disk and deletes each within a week.") && r.text.includes("At rest: each nightly backup object is encrypted on our server") && !/each backup object/.test(r.text)), "the backups paragraph says the same, and the encryption sentence claims the nightly backup objects only");
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
