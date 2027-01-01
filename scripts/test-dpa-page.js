// /dpa, the Data Processing Addendum (src/dpa.js):
//   - names the controller entity /company names, both roles, the SCC modules
//     (Two and Three) and the UK Addendum by reference, Switzerland;
//   - its sub-processor table is the /trust table plus the mailbox, row for row;
//   - offered on request (binds once confirmed by email), breach notice to the
//     customers we can reach, outside sellers and data sources named as
//     recipients; a sub-processor change needs specific prior authorization,
//     asked for at least the constant's days ahead; noindex while unlisted;
//   - every figure it prints is read from the module that runs it;
//   - unlisted: served at /dpa, but not linked from /privacy or the footer and
//     not in the sitemap or llms.txt; /privacy says it is available on request
//     at the contact address, with no link; dated like the legal pages; no em
//     dashes, no raw hex.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const B = "https://agent402.tools";

const D = await import("../src/dpa.js");
const { trustSubprocessors } = await import("../src/trust-page.js");
const { backupKeepDays } = await import("../src/backup.js");
const html = D.dpaPage(B);
const doc = new JSDOM(html).window.document;
const text = doc.querySelector("main").textContent.replace(/\s+/g, " ");

ok(/last updated \d{4}-\d{2}-\d{2}\./.test(text) && text.includes(`last updated ${D.DPA_DATE}.`), `the page prints its date (${D.DPA_DATE})`);
const { companyPage } = await import("../src/company.js");
const { LEGAL_ENTITY_NAME, FORMER_LEGAL_NAME } = await import("../src/legal-entity.js");
const legalName = (companyPage(B).match(/"legalName":"([^"]+)"/) || [])[1];
ok(legalName === LEGAL_ENTITY_NAME && text.includes(`${legalName} (formerly ${FORMER_LEGAL_NAME})`) && !/doing business as/.test(text), `the processor is the legal entity /company names, with its former name (${legalName})`);
ok(/you are the controller/.test(text) && /we are your processor/.test(text) && /independent controller/.test(text), "both roles are stated");
ok(/Implementing Decision \(EU\) 2021\/914/.test(text) && /Module Two/.test(text) && /Module Three/.test(text), "the EU Standard Contractual Clauses, Modules Two and Three, by reference");
ok(/International Data Transfer Addendum/.test(text) && /Switzerland/.test(text) && /Federal Act on Data Protection/.test(text), "the UK Addendum and the Swiss adaptation");
ok(/available on request/.test(text) && /from the day we confirm it by email/.test(text) && !/needs no signature/.test(text) && !/for every business customer that uses/.test(text), "the addendum is offered on request, not incorporated for every caller");
ok(/without undue delay/.test(text) && /customers we can identify and reach/.test(text) && !/within \d+ hours/.test(text), "breach notice: without undue delay to customers we can identify and reach, no hour figure a wallet-only caller could not receive");
ok(!/no less protective than these/.test(text) && /Article 28\(3\)/.test(text), "the sub-processor flow-down says what is true: each provider's own terms, chosen to meet Article 28(3)");
ok(/Recipients that are not our sub-processors/.test(text) && /Outside sellers/.test(text) && /decide\/execute/.test(text) && /Data sources/.test(text) && /blockchain node provider/.test(text), "outside sellers and data sources are named as recipients");
ok(/clause 13/.test(text), "an SCC clause 13 supervisory authority is chosen");
{ const dpaSrc = readFileSync(new URL("../src/dpa.js", import.meta.url), "utf8"); ok(!dpaSrc.includes(LEGAL_ENTITY_NAME) && !dpaSrc.includes(FORMER_LEGAL_NAME), "the entity name and its former name are read from src/legal-entity.js, never typed"); }
ok(text.includes(`at least ${D.DPA_SUBPROCESSOR_REQUEST_DAYS} days`) && /specific prior authorization/.test(text) && /clause 9 option 1/.test(text) && !/option 2|general authorization|changelog/.test(text), "sub-processor changes need the customer's specific prior authorization (SCC clause 9 option 1), consistently");
ok(/<meta name="robots" content="noindex">/.test(html), "the unlisted page carries noindex");
ok(!/href="\/status"/.test(html.slice(html.indexOf("Our commitments"), html.indexOf("Sub-processors</h2>"))) && !/post the notice/.test(text), "the breach commitment names no status-page notice");
ok(text.includes(`after ${backupKeepDays()} days`), "the backup period is read from src/backup.js");
{
  const rows = [...doc.querySelectorAll(".dp-table tbody tr")].map((tr) => [...tr.children].map((td) => td.textContent));
  const want = [...trustSubprocessors().filter((s) => s.controllerOnly !== true), D.DPA_MAILBOX_ROW];
  ok(rows.length === want.length && want.every((s, i) => rows[i][0] === s.category && rows[i][1] === s.name && rows[i][2] === s.gets), `the sub-processor table is the /trust table, less the rows where we are the controller, plus the mailbox (${rows.length} rows)`);
  ok(JSON.stringify(D.dpaSubprocessors()) === JSON.stringify(want), "the page's table is dpaSubprocessors(), the list the date pin reads");
  ok(rows.some((r) => r[1] === "Zoho Mail"), "the mailbox that receives requests is listed");
}
ok(!/—/.test(text) && !/never use it to train a model[^.]*—/.test(text), "no em dash");
ok(!/#[0-9a-fA-F]{3,6}\b/.test(readFileSync(new URL("../src/dpa.js", import.meta.url), "utf8").replace(/&#\d+;/g, "")), "styles use design tokens, no raw hex");
{
  const { privacyPage } = await import("../src/privacy.js");
  const { ledgerFooterCompact } = await import("../src/ledger-chrome.js");
  const pp = privacyPage(B);
  ok(!/href="\/dpa"/.test(pp) && /ask for our Data Processing Addendum at <a href="mailto:help@agent402\.tools">/.test(pp), "/privacy offers the addendum on request at the contact address, with no link to the page");
  ok(!/href="\/dpa"/.test(ledgerFooterCompact()), "the footer does not link it");
  const seo = await import("../src/seo.js");
  const sm = seo.sitemapPages(B, {});
  ok(!/\/dpa\b/.test(String(await sm)), "the sitemap does not list it");
  ok(!/\$\{baseUrl\}\/dpa/.test(readFileSync(new URL("../src/seo.js", import.meta.url), "utf8")), "llms.txt does not list it");
  const { pageLastmod } = await import("../src/page-dates.js");
  ok(pageLastmod("/dpa") === D.DPA_DATE, `the sitemap's lastmod is the printed date (${pageLastmod("/dpa")})`);
  {
    const { dpaPage } = await import("../src/dpa.js");
    const prev = process.env.OPERATOR_SESSION_IDLE_SECONDS;
    process.env.OPERATOR_SESSION_IDLE_SECONDS = "600";
    const h = dpaPage(B);
    if (prev === undefined) delete process.env.OPERATOR_SESSION_IDLE_SECONDS; else process.env.OPERATOR_SESSION_IDLE_SECONDS = prev;
    ok(/ends after 10 minutes without use and 8 hours at most/.test(h), "the operator session figures are read from the limits the server enforces");
    ok(/identical calls \(up to\s+one day; an encrypted copy of a large one can remain in storage, unreadable, for up to two days\), memory data until you delete it or its time to live ends, and job and task results\s+for the periods the privacy policy states\./.test(h), "the cache bound matches /privacy (up to one day), with the encrypted copy's two days inside the same parenthesis");
    // One sentence in both states: the clause says a copy "can" remain, so it
    // reads true with the copies configured and with them off.
    const { keptAnswerCopiesOn } = await import("../src/idempotency-durable.js");
    const COPY_ENV = { IDEM_LARGE_S3_ENDPOINT: "https://storage.example", IDEM_LARGE_S3_BUCKET: "b", IDEM_LARGE_S3_KEY_ID: "k", IDEM_LARGE_S3_SECRET: "s", REDIS_URL: "redis://127.0.0.1:1" };
    const before = Object.fromEntries(Object.keys(COPY_ENV).map((k) => [k, process.env[k]]));
    const offState = keptAnswerCopiesOn();
    Object.assign(process.env, COPY_ENV);
    const onState = keptAnswerCopiesOn(), hOn = dpaPage(B);
    for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    ok(offState === false && onState === true && hOn === dpaPage(B), "the duration clause is the same text with kept-answer copies configured and with them off");
  }
  const server = serverSource();
  ok(/const OP_SESSION_IDLE_MS = opSessionIdleMs\(\);/.test(server) && /import \{ OP_SESSION_TTL_MS, opSessionIdleMs \} from "\.\/operator-session-limits\.js";/.test(server), "the server enforces the same session limits the page states");
  ok(/app\.get\("\/dpa", \(_req, res\) => htmlCache\(res, 300, 900\)\.send\(HOSTED \? dpaPage\(BASE_URL\) : operatorNoticePage\(BASE_URL, "dpa"\)\)\);/.test(server), "served at /dpa on the hosted service (a server run by someone else shows its operator's notice), cached like the legal pages");
}

// The page-speed beacon measures visits to our own site, where we are the
// controller (section 1): with its token set it is a row on /trust and never
// a sub-processor here, and the addendum's text and date do not change.
{
  const { trustPage } = await import("../src/trust-page.js");
  const saved = process.env.CF_WEB_ANALYTICS_TOKEN;
  const off = D.dpaPage(B);
  process.env.CF_WEB_ANALYTICS_TOKEN = "f".repeat(32);
  const onTrust = trustPage(B), onDpa = D.dpaPage(B);
  const row = trustSubprocessors().find((s) => s.name === "Cloudflare Web Analytics");
  if (saved === undefined) delete process.env.CF_WEB_ANALYTICS_TOKEN; else process.env.CF_WEB_ANALYTICS_TOKEN = saved;
  ok(Boolean(row) && row.controllerOnly === true && onTrust.includes("Cloudflare Web Analytics"), "control: with the beacon's token set, /trust lists it, marked as ours to control");
  // The page body, not the shell: the shell carries the beacon's own loader.
  const main = (h) => new JSDOM(h).window.document.querySelector("main").textContent;
  ok(!main(onDpa).includes("Cloudflare Web Analytics") && main(onDpa) === main(off) && !D.dpaSubprocessors().some((s) => s.controllerOnly), "with the beacon's token set, /dpa does not list it and its text and date are unchanged");
}

console.log(`\ntest-dpa-page: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
