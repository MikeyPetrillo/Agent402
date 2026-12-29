#!/usr/bin/env node
// Consumer-facing obligations, read from what the server renders (offline):
//   - age: terms and privacy say 18 and older, not directed at children,
//     nothing knowingly collected under 13, and how to have it deleted;
//   - fonts: no source file or rendered page loads a font or stylesheet from a
//     third-party host, and the CSP allows fonts from our own origin only;
//   - page analytics: the PostHog config renders with autocapture, session
//     recording and heatmaps off;
//   - recurring email: every monitor email carries its manage-or-cancel link;
//   - renewal: the monitor welcome email states the price, the monthly
//     renewal until canceled and the online cancel path, and the thanks page
//     shows the same renewal sentence as the storefront;
//   - copyright: /terms names a designated agent (email, phone, postal
//     address when set) and the notice and counter-notice steps;
//   - abuse reports: /terms Enforcement and /privacy Abuse say what a report
//     needs and what never to send, and /privacy says provider reports are
//     acted on, each inside its own section.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { textNamesUrl } from "./lib/url-host.js";
import { stripScripts, stripTags } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

process.env.POSTHOG_API_KEY = "phc_test_compliance";
process.env.COMPANY_POSTAL_ADDRESS = "Havok Holdings LLC\nPO Box 65\nSample Town, NC 00000";
const BASE = "https://agent402.tools";
const { termsPage } = await import("../src/terms.js");
const { privacyPage } = await import("../src/privacy.js");
const { buildMonitorEmail, subscriptionPriceText } = await import("../src/email.js");
const { monitorThanksPage, monitorsPage } = await import("../src/monitors-page.js");
const { RENEWAL_TERMS, CANCEL_EFFECT, MONITOR_PRODUCTS } = await import("../src/stripe-subscriptions.js");
const { priceUsd } = await import("../src/report-upgrade.js");
const { COMPANY_PHONE } = await import("../src/company.js");
const sec = await import("../src/security-headers.js");

// The page's text: its <style> and <script> bodies are not what a reader sees
// (the shell's design tokens name sizes such as 18).
const strip = (h) => stripScripts(h).replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const terms = termsPage(BASE), termsText = strip(terms);
const privacy = privacyPage(BASE), privacyText = strip(privacy);

// Abuse reports: the reporting guidance, inside each page's own section.
{
  const GUIDE = "A report is most useful with the time of the request, the paying wallet or transaction, and the route it used. Never send a wallet key, a password, or a copy of an image or file showing child sexual exploitation: describe it and tell us where you saw it.";
  const section = (text, from, to) => { const i = text.indexOf(from), j = text.indexOf(to, i + 1); return i >= 0 && j > i ? text.slice(i, j) : ""; };
  const enforcement = section(termsText, "Enforcement We may refuse service", "The published index");
  const abuse = section(privacyText, "Abuse and legal requests Wallet addresses associated", "Operator and contact");
  ok(enforcement.length > 0 && abuse.length > 0, "control: the terms Enforcement and privacy Abuse sections are found");
  ok(enforcement.includes(GUIDE), "terms Enforcement: what a report needs and what never to send");
  ok(abuse.includes(GUIDE), "privacy Abuse: what a report needs and what never to send");
  ok(abuse.includes("We act on abuse reports, including reports from the model providers we use."), "privacy Abuse: reports from the model providers we use are acted on");
}

// 1. Age
ok(/<style\b/.test(terms) && /--brand-mark/.test(terms) && !/--brand-mark/.test(termsText), "control: the shell's style text is in the page and out of its text");
ok(/You must be 18 or older/.test(termsText) && (termsText.match(/\b18\b/g) || []).length <= 3 && !/at least 18/.test(termsText) && /not directed at children/.test(termsText) && /under 13/.test(termsText), "terms: 18 and older, not directed at children, nothing knowingly collected under 13");
ok(/Google Analytics keeps its event and user data for 2 months/.test(privacyText) && /PostHog\) are kept for one year/.test(privacyText) && !/14 months/.test(privacyText), "privacy: the analytics retention periods set in each tool");
ok(/IP address the request came from/.test(privacyText) && /sanctioned country or region code/.test(privacyText) && /kept privately for ten years/.test(privacyText), "privacy: every field the sanctions events store keeps, and for how long");
ok(/consent a card checkout records/.test(privacyText) && /No follow-up emails/.test(privacyText), "privacy: checkout consent records and the follow-up opt-out");
ok(/18 and older/.test(privacyText) && /under 13/.test(privacyText) && /we will delete it/.test(privacyText), "privacy: children statement says how to have a child's data deleted");

// 2. Externally loaded fonts and stylesheets
const FONT_HOSTS = /fonts\.googleapis\.com|fonts\.gstatic\.com|use\.typekit\.net|p\.typekit\.net|fonts\.bunny\.net|use\.fontawesome\.com|@import\s+url\(\s*["']?https?:/i;
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const files = [];
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    const s = statSync(p);
    if (s.isDirectory()) { if (n !== "node_modules" && n !== "fixtures") walk(p); }
    else if (/\.(js|mjs|css|html)$/.test(n)) files.push(p);
  }
})(join(ROOT, "src"));
(function walk(d) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    const s = statSync(p);
    if (s.isDirectory()) { if (n !== "fixtures") walk(p); }
    else if (/\.(js|css|html)$/.test(n)) files.push(p);
  }
})(join(ROOT, "assets"));
const offenders = files.filter((f) => FONT_HOSTS.test(readFileSync(f, "utf8")));
ok(files.length > 50, `control: the scan read the served trees (${files.length} files)`);
ok(FONT_HOSTS.test('<link href="https://fonts.googleapis.com/css2?family=Inter">') && FONT_HOSTS.test("@import url('https://cdn.example/x.css')"), "control: the pattern sees a Google Fonts link and a remote @import");
ok(offenders.length === 0, `no served source loads a third-party font or stylesheet (${offenders.map((f) => f.slice(ROOT.length)).join(", ") || "none"})`);
for (const [name, html] of [["/terms", terms], ["/privacy", privacy], ["/monitors", monitorsPage(BASE)]]) {
  ok(!FONT_HOSTS.test(html) && /href="\/fonts\/geist-400-latin\.woff2"/.test(html), `${name}: fonts load from our own origin only`);
}
for (const analytics of [false, true]) {
  const csp = sec.contentSecurityPolicy({ analytics });
  ok(/(^|; )font-src 'self'(;|$)/.test(csp), `CSP (analytics ${analytics}): font-src is 'self' only`);
  ok(/(^|; )style-src 'self'(;|$)/.test(csp), `CSP (analytics ${analytics}): style-src names no outside host and allows no inline style`);
}

// 3. Page analytics
const island = terms.match(/<script type="application\/json" id="posthog-config">([^<]+)<\/script>/);
ok(!!island, "control: with the key set, the page carries the PostHog config island");
const ph = island ? JSON.parse(island[1].replace(/\\u003c/g, "<")) : { cfg: {} };
ok(ph.cfg.autocapture === false, "PostHog: autocapture off (no clicks or inputs captured)");
ok(ph.cfg.disable_session_recording === true, "PostHog: session recording off");
ok(!ph.cfg.enable_heatmaps && !ph.cfg.capture_dead_clicks, "PostHog: heatmaps and dead-click capture not turned on");
ok(ph.cfg.persistence === "memory", "PostHog: no cookie and no browser storage (memory only)");
ok(/no session replay/i.test(privacyText) && /Google Analytics/.test(privacyText), "privacy names the page counter, its lack of replay, and Google Analytics");

// 4. Recurring email carries its stop path
const manageUrl = `${BASE}/monitors/manage?report=r1&k=sig`;
for (const reason of ["welcome", "scheduled", "change", "tls-expiring", "filing", "problem", "recall", "safety-change", "filing-new", "digest"]) {
  const m = buildMonitorEmail({ reason, label: "Domain security monitor", target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: "domain" });
  ok(m.html.includes(manageUrl.replace(/&/g, "&amp;")) && m.text.includes(manageUrl) && /until you cancel/.test(m.text), `monitor email (${reason}): manage-or-cancel link in HTML and text`);
}

// 5. Renewal terms after purchase
const product = MONITOR_PRODUCTS["domain-monitor"];
const price = priceUsd(product.price);
const welcome = buildMonitorEmail({ reason: "welcome", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: product.kind, priceCents: product.price });
for (const [part, body] of [["text", welcome.text], ["HTML", strip(welcome.html) + welcome.html]]) {
  ok(body.includes(`${price} a month`), `welcome email ${part}: states the price per month (${price})`);
  ok(/renews each month until you cancel/i.test(body), `welcome email ${part}: renews each month until canceled`);
  ok(/cancel anytime online through the manage or cancel link below/i.test(body) && body.includes(CANCEL_EFFECT), `welcome email ${part}: how to cancel online and what canceling does`);
  ok(/end of the period you already paid for/.test(body) && /not renewed/.test(body) && /no partial refund/.test(body), `welcome email ${part}: active to the end of the paid period, not renewed, no partial refund`);
  ok(body.includes(`${BASE}/terms`), `welcome email ${part}: links the terms`);
}
const scheduled = buildMonitorEmail({ reason: "scheduled", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: product.kind, priceCents: product.price });
ok(!/a month/.test(scheduled.text), "control: a scheduled report email does not repeat the purchase terms");
const noPrice = buildMonitorEmail({ reason: "welcome", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: product.kind });
ok(/renews each month until you cancel/i.test(noPrice.text) && !/\$NaN|undefined/.test(noPrice.text), "a welcome email built without a price still states the renewal and cancel terms");
// A wallet (MPP) subscriber has no portal: its emails name its cancel endpoint and the authorization.
const mppManage = `${BASE}/api/mpp/monitors/mpp_1?token=tok`, mppCancel = `${BASE}/api/mpp/monitors/mpp_1/cancel?token=tok`;
for (const reason of ["welcome", "scheduled", "problem"]) {
  const m = buildMonitorEmail({ reason, label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl: mppManage, kind: product.kind, priceCents: product.price, rail: "mpp", cancelUrl: mppCancel, withTerms: reason === "problem" });
  for (const [part, body] of [["text", m.text], ["HTML", m.html.replace(/&amp;/g, "&")]]) {
    ok(body.includes(mppCancel) && /POST request/.test(body), `MPP ${reason} email ${part}: names the POST cancel endpoint`);
    ok(!/manage or cancel link/i.test(body) && !/change your card/.test(body), `MPP ${reason} email ${part}: no card-portal cancel instruction`);
  }
  if (reason !== "scheduled") ok(/revoking the authorization/.test(m.text) && /renews each month until you cancel/i.test(m.text), `MPP ${reason} email: the renewal terms and the authorization path`);
}
const mppNoCancel = buildMonitorEmail({ reason: "welcome", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl: mppManage, kind: product.kind, priceCents: product.price, rail: "mpp" });
ok(/revoking the authorization/.test(mppNoCancel.text) && !/manage or cancel link/.test(mppNoCancel.text), "MPP welcome email without a cancel endpoint still names the authorization path");

// A first report that failed: the problem email carries the renewal terms and the cancel path.
const firstFail = buildMonitorEmail({ reason: "problem", label: product.label, target: "example.com", reportUrl: `${BASE}/monitors`, manageUrl: `${BASE}/monitors#manage`, kind: product.kind, priceCents: product.price, withTerms: true });
ok(firstFail.text.includes(`${price} a month`) && /renews each month until you cancel/i.test(firstFail.text) && /enter your checkout email/.test(firstFail.text) && firstFail.text.includes(CANCEL_EFFECT), "first-run problem email: price, renewal, how to cancel and what canceling does");
const laterFail = buildMonitorEmail({ reason: "problem", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: product.kind, priceCents: product.price });
ok(!/a month/.test(laterFail.text), "control: a later problem email does not repeat the purchase terms");

// A promotion code: the first period and the renewal as Stripe reported them.
const promo = buildMonitorEmail({ reason: "welcome", label: product.label, target: "example.com", reportUrl: `${BASE}/m/r1`, manageUrl, kind: product.kind, priceCents: product.price, firstPeriodCents: 123, renewalCents: 456 });
ok(promo.text.includes("$1.23 for the first month with your promotion code, then $4.56 a month"), "promo welcome email: the first-period and renewal prices read at checkout");
ok(subscriptionPriceText({ priceCents: 500, firstPeriodCents: 0, renewalCents: 500 }) === "Free for the first month with your promotion code, then $5 a month, billed in advance.", "a free first month reads as free, then the renewal price");
ok(subscriptionPriceText({ priceCents: 500, firstPeriodCents: 250 }) === "$2.50 for the first month with your promotion code, then the monthly amount shown in your billing portal, billed in advance.", "an unread renewal amount points to the billing portal, never a typed price");
ok(subscriptionPriceText({ priceCents: 500, firstPeriodCents: 400, renewalCents: 400 }).startsWith("$4 for the first month"), "a lasting discount states the discounted renewal");
ok(subscriptionPriceText({ priceCents: 500 }) === "$5 a month, billed in advance." && subscriptionPriceText({}) === "", "no promotion: the catalog price; no price: nothing");

const thanks = monitorThanksPage("cs_test_1", BASE);
ok(strip(thanks).includes(RENEWAL_TERMS), "/monitors/thanks shows the renewal sentence the storefront shows");
ok(strip(thanks).replace(/&#39;/g, "'").includes(CANCEL_EFFECT), "/monitors/thanks says what canceling does");
const thanksJs = readFileSync(join(ROOT, "assets/js/monitor-thanks.js"), "utf8");
ok(/s\.priceText/.test(thanksJs), "/monitors/thanks draws the price sentence /api/monitors/confirm returns");
const serverSrc = serverSource();
const confirmSrc = serverSrc.slice(serverSrc.indexOf('app.get("/api/monitors/confirm"'), serverSrc.indexOf('app.get("/monitors/manage"'));
ok(/priceText = r\.status === "active" \? subscriptionPriceText\(r\)/.test(confirmSrc) && /res\.json\(\{[^}]*\.\.\.\(priceText \? \{ priceText \} : \{\}\)[,} ]/.test(confirmSrc), "/api/monitors/confirm derives the price sentence from the subscription record and returns it");
ok(/s\.signedReceipt/.test(thanksJs) && /signedReceipt: last/.test(confirmSrc), "/monitors/thanks draws the latest period's signed receipt /api/monitors/confirm returns");
{
  const { buildMonitorEmail } = await import("../src/email.js");
  const base = { reason: "scheduled", label: "Domain security monitor", target: "example.com", reportUrl: "https://agent402.tools/m/abc", manageUrl: "https://agent402.tools/monitors/manage?report=abc&k=T" };
  const withR = buildMonitorEmail({ ...base, signedReceipt: { receipt: "aa.bb.cc", statement: "{\"kind\":\"monitor-subscription-period\"}" } });
  ok(withR.text.includes("aa.bb.cc") && withR.text.includes("monitor-subscription-period") && textNamesUrl(withR.text, "agent402.tools", "/api/receipts/verify") && withR.html.includes("aa.bb.cc"), "a monitor email carries the latest period's signed receipt, its statement and where to check them");
  const noR = buildMonitorEmail(base);
  ok(!/Signed receipt/.test(noR.text) && !/Signed receipt/.test(noR.html), "a monitor email with no receipt says nothing about one");
}

// 6. Copyright agent and process
const cr = termsText.slice(termsText.indexOf("Copyright complaints"));
ok(cr.length > 0 && /designated agent/i.test(cr), "terms: a copyright section names a designated agent");
ok(cr.includes("mike@agent402.tools") && cr.includes(COMPANY_PHONE.display) && cr.includes("PO Box 65"), "terms: the agent's email, business phone and postal address");
ok(/counter-notice/i.test(cr) && /10 to 14 business days/.test(cr) && /repeat infringers/.test(cr), "terms: counter-notice, restore window and repeat-infringer policy");
ok(/the person who sent the notice or that person's agent/.test(cr.replace(/&#39;/g, "'")), "terms: counter-notice consent to service from the notifier or that person's agent");
ok(/take reasonable steps to notify the person who provided it, where we can identify them/.test(cr) && !/promptly and tell the person/.test(cr), "terms: notice to the provider is reasonable steps, not a promise");
ok(/shared answer page deletes it, so it cannot be restored/.test(cr) && /for material we can restore, restore it/.test(cr), "terms: no restoration promised for a deleted shared answer");
const subsTerms = termsText.slice(termsText.indexOf("Monitors renew automatically"));
ok(/POST request to the cancel link/.test(subsTerms) && /revoking the authorization/.test(subsTerms) && /stays active until the end of the period you already paid for and is not renewed/.test(subsTerms) && /no partial refund for the remaining days/.test(subsTerms), "terms: each rail's cancel path and what canceling does");
ok(/renews automatically at the price shown when you subscribed until you cancel/.test(subsTerms) && /Cancel anytime online/.test(subsTerms) && /price of an active subscription does not change/.test(subsTerms) && !/email you the new price/.test(subsTerms), "terms: automatic renewal, its price, online cancel; no price-change notice the code has no path for");
ok(/separate, required consent to the automatic renewal/.test(subsTerms) && /first full charge is the price shown when you subscribed, made when that month ends/.test(subsTerms) && !/we email you before/.test(subsTerms), "terms: the renewal consent and the free month's first charge, with no email promise");
ok(/We do not serve requests from Cuba, Iran and North Korea or from the Crimea, Sevastopol, Donetsk and Luhansk regions of Ukraine \(where the request carries region data\), which are under comprehensive U\.S\. sanctions\. Such a request is refused/.test(termsText) && !/Syria/.test(termsText) && !/As a business choice/.test(termsText), "terms: the refused regions are named, and by default no other country is");
{
  // The sentence follows the country set the server runs with: a country an
  // operator re-adds is named apart, never as one under a sanctions program.
  const { refusedRegionsText } = await import("../src/terms.js");
  const readded = refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" });
  ok(/from Cuba, Iran and North Korea or from the Crimea, Sevastopol, Donetsk and Luhansk regions of Ukraine \(where the request carries region data\), which are under comprehensive U\.S\. sanctions\. As a business choice we also do not serve requests from Syria\. Such a request is refused/.test(readded) && !/Syria[^.]*comprehensive/.test(readded), "terms: a country re-added by SANCTIONS_GEO_COUNTRIES is named apart from the sanctioned ones");
  const onlyChoice = refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "SY" });
  ok(/^We do not serve requests from the Crimea, Sevastopol, Donetsk and Luhansk regions of Ukraine \(where the request carries region data\), which are under comprehensive U\.S\. sanctions\. As a business choice we also do not serve requests from Syria\./.test(onlyChoice) && !/Cuba|Iran|North Korea/.test(onlyChoice), "terms: a list that drops the defaults names only what the server refuses");
  ok(refusedRegionsText({}) === refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "" }) && !/Syria|business choice|We also do not serve/.test(refusedRegionsText({})), "terms: the default set names no country by choice");
  // An added country on no choice list is named with no reason: never as
  // sanctioned (the code names no program for it) and never as a choice.
  const added = refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE" });
  ok(/which are under comprehensive U\.S\. sanctions\. We also do not serve requests from Venezuela\. Such a request is refused/.test(added) && !/Venezuela[^.]*comprehensive/.test(added) && !/business choice/.test(added) && added.indexOf("Venezuela") > added.indexOf("comprehensive U.S. sanctions"), "terms: an added country on no choice list is named apart, with no reason");
  const both = refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE,SY,RU" });
  ok(/sanctions\. We also do not serve requests from Russia and Venezuela\. As a business choice we also do not serve requests from Syria\. Such a request/.test(both), "terms: added countries and countries blocked by choice are each named in their own sentence");
  const named = refusedRegionsText({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE", SANCTIONS_GEO_CHOICE_COUNTRIES: "VE,CU" });
  ok(/from Cuba, Iran and North Korea or from the Crimea[^.]*\), which are under comprehensive U\.S\. sanctions\. As a business choice we also do not serve requests from Venezuela\. Such a request/.test(named) && !/We also do not serve requests from Venezuela/.test(named), "terms: a country named in SANCTIONS_GEO_CHOICE_COUNTRIES reads as a business choice, and a program country named there stays sanctioned");
}
ok(/refused before its payment is verified or settled/.test(termsText) && !/before any payment is read/.test(termsText), "terms: the refusal's timing is worded as the code runs it");
ok(/No part of a run's budget is kept as a credit/.test(termsText) && /A decision paid with a wallet, when its answer includes a plan, comes with an execution credit worth its fee, usable only toward running that decision's plan[^.]*until the expiry its answer states; it has no cash value/.test(termsText) && !/service credit/.test(termsText), "terms: decide-execute keeps no run budget as credit; the decision-fee credit is scoped (a plan, its fee as configured, execute only, expiry, no cash value)");
ok(/does not apply to\s+a claim by a consumer/.test(termsText) && !/permanently barred/.test(termsText), "terms: the one-year limit yields to consumer law");
ok(/The token tools report facts read from the chain and named public sources; they are not an assessment of any token's legitimacy and must not be relied on for trading or investment decisions\./.test(termsText.replace(/&#39;|&rsquo;/g, "'")), "terms: the token tools are facts, not an assessment");
ok(/required choice, to request that we start at once/.test(termsText), "terms: the withdrawal sentence names the checkout choice");
{
  const disputes = termsText.slice(termsText.indexOf("Governing law"));
  ok(/decided by the state\s+and federal courts located in North Carolina/.test(disputes) && /governed by the laws of the State of North Carolina/.test(disputes) && /small-claims court/.test(disputes), "terms: disputes go to the North Carolina courts under North Carolina law, or to small claims");
  ok(!/arbitrat/i.test(termsText) && !/\bjury\b/i.test(termsText) && !/id="arbitration"/.test(terms), "terms: no arbitration clause and no jury waiver anywhere on the page");
  ok(/To the extent the law allows, you and we each agree to bring claims only in an individual capacity/.test(disputes) && /Nothing in this section waives a right you have by law/.test(disputes), "terms: the class waiver holds only as far as the law allows, and the section waives no right the law gives");
  ok(/A change applies to\s+calls and purchases made on or after that date, and never to a dispute that arose before it/.test(termsText) && /An active subscription keeps the price it was bought at/.test(termsText) && !/30 days before|we (?:also )?email[^.]*change|notify you/i.test(termsText), "terms: a change applies from its date, never to an earlier dispute; no notice promise");
  ok(/DOES NOT REDUCE ANY REFUND OR REPAYMENT THESE TERMS SAY WE OWE YOU/.test(termsText), "terms: the liability cap never reduces a refund we owe");
  ok(/may be blocked permanently/.test(termsText) && !/report as required by law/.test(termsText), "terms: no permanent-block or reporting promise the code does not keep");
  ok(/Export Administration Regulations/.test(termsText) && /comprehensive U\.S\. sanctions/.test(termsText), "terms: export controls and sanctioned regions");
  ok(/keep the attribution and license notice with it/.test(termsText), "terms: open data licenses travel with the data");
  // /terms and /crawler say one thing of a listing's removal: the removal file on the origin, an email from the listed domain or a note on the origin, never a robots.txt rule.
  const { crawlerPage } = await import("../src/crawler-page.js");
  const crawlerText = stripTags(crawlerPage("https://agent402.tools", { unpaidQuoteBudget: 0 })).replace(/\s+/g, " ");
  ok(/how to have a service removed: serve the removal file described at \/sell on the listed origin, or email us from an address at the listed domain or, if no address there can write to us, serve a note we name in our reply; we need no reason/.test(termsText.replace(/\s+/g, " ")) && /with a one-word file on the origin/.test(crawlerText) && /from an address at the listed domain and we will remove the origin from the index and stop crawling it; we need no reason/.test(crawlerText) && /only with such an email or, when no address at the domain can write to us, a note we name in our reply, served on the origin/.test(crawlerText), "terms and /crawler agree: who may ask for a removal, and that no reason is needed");
  ok(/rule limits later reads but does not remove a listing/.test(termsText.replace(/\s+/g, " ")) && !/disallowing the User-Agent/.test(termsText) && /robots\.txt rule limits later reads but does not remove a listing/.test(crawlerText), "terms and /crawler agree: a robots.txt rule does not remove a listing");
  ok(/right of withdrawal/.test(termsText) && /id="withdrawal"/.test(terms) && /id="refunds"/.test(terms) && /id="disputes"/.test(terms) && /id="courts"/.test(terms) && /href="\/accessibility"/.test(terms), "terms: the withdrawal clause and the anchors checkout links to; the accessibility statement is linked");
}
// No notice or email promise on a legal page (owner rule): a sentence on
// /terms, /privacy or /dpa that speaks of notice, notifying or email is
// either a legally required duty, a notice someone else gives, or an action
// on the reader's own request, each listed here with why; anything else fails.
{
  const { dpaPage } = await import("../src/dpa.js");
  const legalText = (h) => stripTags(stripScripts(h)).replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
  const NOTICE_RE = /\b\d+\s+days?'?\s+(?:of\s+)?notice\b|\bdays'?\s+notice\b|\bby e-?mail\b|\bin writing\b|\bnotif(?:y|ies|ied|ying|ication)\b|\bnotices?\b|\bwe(?:'ll| will)? (?:e-?mail|tell|inform|alert|write to) you\b/i;
  const ALLOWED = [
    [/keep the attribution and license notice with it/, "a data license's own notice, the reader's duty"],
    [/with or without notice/, "disclaims notice"],
    [/how to have a service removed, which takes an email from an address at the listed domain or, if no address there can write to us, a note we name in our reply, served on the origin; we need no reason/, "the site owner writes to us"],
    [/a notice may concern that content too/, "a copyright notice someone sends us"],
    [/send a notice to our designated agent/, "the DMCA notice a complainant sends (17 U.S.C. 512(c)(3))"],
    [/take reasonable steps to notify the person who provided it, where we can identify them/, "the DMCA duty to notify the provider (17 U.S.C. 512(g)(2)(A))"],
    [/send a counter-notice to the same agent/, "the DMCA counter-notice a provider sends (17 U.S.C. 512(g)(3))"],
    [/We forward the counter-notice to that person/, "the DMCA duty to forward the counter-notice (17 U.S.C. 512(g)(2)(B))"],
    [/It starts only after you confirm by email/, "the reader confirms"],
    [/enter your checkout email under "Already subscribed\?" on \/monitors and we email you a new link/, "an answer to the reader's own request"],
    [/Legal notices to us go to/, "notices to us"],
    [/follow-up emails about that purchase/, "describes processing the reader can turn off"],
    [/from the day we confirm it by email/, "how the addendum is formed"],
    [/We use that email for the monitor's reports and alerts and for notices about the subscription itself \(a reminder once a year of what renews, at what price and how to cancel, and a notice when the terms that cover it change\), and the record keeps when each notice was sent, so it is sent once\./, "privacy: the scheduler's own sends (src/monitor-scheduler.js lifecycleNotices: the yearly reminder, and the terms notice for MONITOR_TERMS_NOTICE_DATE)"],
    [/If a breach affects your personal data, we notify you and the authorities the law requires, without undue delay\./, "a duty the law sets (GDPR Art. 33 and 34, N.C.G.S. 75-65); the operator's runbook and /__operator/buyer-contacts.json are how it is met"],
    [/We notify a personal data breach affecting your data without undue delay after becoming aware of it, to the customers we can identify and reach\./, "GDPR Art. 33(2): a processor notifies its controller without undue delay"],
    [/we ask for it in writing at least \d+ days before the engagement/, "SCC clause 9(a) option 1: specific prior authorization, requested in writing ahead of the engagement"],
    [/at a time we agree in writing/, "an audit's time, agreed with the customer who asks for it"],
    [/We email a receipt for each purchase and top-up, and a notice once each time a balance drops under .+ unless you turn that notice off/, "the credits code's own sends (src/credits.js receipt, src/credits-account.js low-balance email), shown only while credit sales are on"],
    [/We email a receipt for each purchase and top-up, a note when you ask for a refund, a notice once each time a balance drops under .+, and a notice when a call is refused by a daily spending limit you set \(at most once a day\); both notices can be turned off/, "privacy: the same sends plus the refund note and the spend-limit email (src/credits-account.js buildRefundEmail, buildSpendLimitEmail), shown only while credit sales are on"],
    [/We email you the tool and the price, not the input\./, "privacy: the \"Ask me above\" email, one for each call that waits for the holder's yes (src/credits-approvals.js requestApprovalOn, src/credits-account.js buildApprovalAskEmail: the tool and the price, never the input), shown only while credit sales are on"],
    [/signed in at \/credits\/account with your email: a code we email you \(or the link beside it\), valid once for/, "a sign-in code and link sent on the reader's own request (src/credits-account.js, src/email-code.js)"],
    [/When our payment notice creates the key before the thanks page loads, we keep the key encrypted for at most .+ and delete it as soon as it is shown\./, "privacy: Stripe's payment notice (its webhook) creates the key; the sealed copy lapses within REVEAL_KEEP_MS (src/credits.js, src/credits-figures.js)"],
    [/bought and managed signed in by email at \/credits\/account/, "sign-in by email, on the reader's own request"],
    [/a job or task you start with a job-done notice keeps what the notice needs in the server's memory only|Both are optional and used only to send that one notice\.|Each is deleted once its notice is sent or given up, the job is canceled, or the job's record expires|The notice names the job's id and final status|An email notice is sent through the same transactional email provider as our other mail|Each notice email carries a link to a page whose button stops all job-done email to that address/, "privacy: the one job-done notice a caller asks for on its own call, to the URL or address it names (src/job-notify.js)"],
  ];
  const offenders = [];
  const used = new Set();
  // Every page is read with credit sales off and on: the on branch adds its
  // own sentences (src/terms.js, src/privacy.js).
  const priorSales = process.env.CREDITS_SALES;
  try {
    for (const sales of ["off", "on"]) {
      if (sales === "on") process.env.CREDITS_SALES = "on"; else delete process.env.CREDITS_SALES;
      for (const [page, h] of [["/terms", termsPage(BASE)], ["/privacy", privacyPage(BASE)], ["/dpa", dpaPage(BASE)]]) {
        for (const sentence of legalText(h).split(/(?<=[.!?])\s+(?=[A-Z("])/)) {
          if (!NOTICE_RE.test(sentence)) continue;
          const hit = ALLOWED.find(([re]) => re.test(sentence));
          if (hit) used.add(hit[0].source); else offenders.push(`${page} (credit sales ${sales}): ${sentence.slice(0, 160)}`);
        }
      }
    }
  } finally { if (priorSales === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = priorSales; }
  ok(offenders.length === 0, `legal pages (credit sales off and on): no notice or email promise outside the listed duties (${offenders.join(" | ") || "none"})`);
  ok(used.has(String.raw`We email a receipt for each purchase and top-up, and a notice once each time a balance drops under .+ unless you turn that notice off`) && used.has(String.raw`we ask for it in writing at least \d+ days before the engagement`), "the credits receipt sentence and the DPA's written request are read (the on render and the in-writing pattern reach them)");
  // The pattern sees the promises it exists for.
  const control = ["We will give at least 30 days' notice of a change on this site and by email.", "We give 30 days notice before the service stops.", "We will notify you before a change.", "We'll email you before the first full charge.", "We post the notice on /status."];
  ok(control.every((c) => NOTICE_RE.test(c) && !ALLOWED.some(([re]) => re.test(c))), "control: the pattern catches each phrasing of a notice promise");
}
// The region block's sentences follow its switch on both pages, by content.
{
  const geoPrivacy = /we read only the country and the region, to refuse requests from the countries and regions we do not serve \(see the terms\), to leave out an AI model its provider does not offer there or refuse a call that needs it \(counted by country, in memory only\), for the tax record each sale keeps \(see On-chain payments\) and, for the analytics choice above, the country\. Apart from that tax record we do not store or log any of them, with one exception: a request refused from a region under U\.S\. sanctions that carried a payment keeps the country or region code as the reason it was refused, in an hourly count, or, when it named a transfer already sent whose sender the chain shows, with that sender \(see Retention\)/;
  ok(geoPrivacy.test(privacyText) && /or refused because it came from a region under U\.S\. sanctions/.test(privacyText), "privacy: the location sentence and the retention clause, as worded, while the block is on");
  ok(/a transfer that a payment credential says was already sent is not claimed for it/.test(termsText), "terms: a push transfer from a refused region is not claimed");
  const prior = process.env.SANCTIONS_GEO_BLOCK;
  process.env.SANCTIONS_GEO_BLOCK = "off";
  try {
    const t = strip(termsPage(BASE)), p = strip(privacyPage(BASE));
    ok(!/We do not serve requests from/.test(t) && !/comprehensive U\.S\. sanctions/.test(t) && !/refused before its payment is verified or settled/.test(t), "terms (block off): no region sentence");
    ok(!/countries and regions we do not serve/.test(p) && !/region under U\.S\. sanctions/.test(p) && /we read only the country and the region, to leave out an AI model its provider does not offer there or refuse a call that needs it \(counted by country, in memory only\), for the tax record each sale keeps \(see On-chain payments\) and, for the analytics choice above, the country\. Apart from that tax record we do not store or log them/.test(p), "privacy (block off): no sanctions sentence; the place is read for the models and the analytics choice");
    const priorRegions = process.env.PROVIDER_REGIONS;
    process.env.PROVIDER_REGIONS = "off"; // src/provider-regions.js
    const q = strip(privacyPage(BASE));
    if (priorRegions === undefined) delete process.env.PROVIDER_REGIONS; else process.env.PROVIDER_REGIONS = priorRegions;
    ok(/we read only the country and the region, for the tax record each sale keeps \(see On-chain payments\) and, for the analytics choice above, the country\. Apart from that tax record we do not store or log them/.test(q), "privacy (both off): the place is read only for the tax record and the analytics choice");
  } finally { if (prior === undefined) delete process.env.SANCTIONS_GEO_BLOCK; else process.env.SANCTIONS_GEO_BLOCK = prior; }
  // /privacy follows the country set the server runs with, as /terms does. A
  // country an operator added is never called sanctioned; one whose paid
  // refusals are recorded as a program country's are is named beside the
  // sanctions record; one blocked by choice (counted only) is not.
  const NAMES = ["SANCTIONS_GEO_BLOCK", "SANCTIONS_GEO_COUNTRIES", "SANCTIONS_GEO_CHOICE_COUNTRIES", "CREDITS_SALES", "CREDITS_PERSONAL_US", "CREDITS_PERSONAL_ALL"];
  const saved = Object.fromEntries(NAMES.map((n) => [n, process.env[n]]));
  const render = (env) => {
    for (const n of NAMES) { if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n]; }
    try { return strip(privacyPage(BASE)); } finally { for (const n of NAMES) { if (saved[n] === undefined) delete process.env[n]; else process.env[n] = saved[n]; } }
  };
  const SALES = { CREDITS_SALES: "on", CREDITS_PERSONAL_US: "on", CREDITS_PERSONAL_ALL: "on" };
  const KEEPS_SAME = /with that sender \(see Retention\)\. We keep the same for a request refused from ([^.]+) that carried a payment\./;
  const RECORDED_SAME = /kept privately for ten years, as US sanctions rules require\. A payment refused because it came from ([^.]+), which we also do not serve, is recorded with the same fields and kept as long\./;
  const dflt = render(SALES);
  ok(/to offer credits for personal use outside the regions under U\.S\. sanctions and, kept with the checkout/.test(dflt) && /decide only that personal-use credits are not sold in a region under U\.S\. sanctions\./.test(dflt) && !KEEPS_SAME.test(dflt) && !RECORDED_SAME.test(dflt) && !/We keep the same for|which we also do not serve/.test(dflt), "privacy (default country set, personal use sold): the sanctions wording, and no added country named");
  ok(render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "kp, ir ,CU" }) === dflt && render({ ...SALES, SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" }) === dflt, "CONTROL: a list of the program countries alone, or a choice entry the list does not refuse, renders the default page");
  const added = render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE" });
  ok(/to offer credits for personal use outside the regions we do not serve and, kept with the checkout/.test(added) && /decide only that personal-use credits are not sold in a region we do not serve\./.test(added) && !/personal use outside the regions under U\.S\. sanctions|not sold in a region under U\.S\. sanctions/.test(added), "privacy (an added country): the personal-use sentences say we do not serve, never that the buyer's region is under sanctions");
  ok((KEEPS_SAME.exec(added) || [])[1] === "Venezuela" && (RECORDED_SAME.exec(added) || [])[1] === "Venezuela" && !/Venezuela[^.]*under U\.S\. sanctions|under U\.S\. sanctions[^.]*Venezuela/.test(added), "privacy (an added country on no choice list): its recorded refusal is named in both retention sentences, never as sanctioned");
  ok(added.replace(KEEPS_SAME, "with that sender (see Retention).").replace(RECORDED_SAME, "kept privately for ten years, as US sanctions rules require.").replaceAll("we do not serve and, kept", "under U.S. sanctions and, kept").replace("not sold in a region we do not serve.", "not sold in a region under U.S. sanctions.") === dflt, "CONTROL: those four places are all that differs from the default page");
  const choice = render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,SY" });
  ok(/personal use outside the regions we do not serve/.test(choice) && !KEEPS_SAME.test(choice) && !RECORDED_SAME.test(choice) && !/Syria/.test(choice), "privacy (Syria re-added, a choice): counted only, so no record is claimed for it");
  const named = render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE", SANCTIONS_GEO_CHOICE_COUNTRIES: "VE" });
  ok(!KEEPS_SAME.test(named) && !RECORDED_SAME.test(named) && !/Venezuela/.test(named), "privacy (the added country named a choice): no record is claimed for it");
  const several = render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE,SY,RU,BY" });
  ok((KEEPS_SAME.exec(several) || [])[1] === "Belarus, Russia and Venezuela" && (RECORDED_SAME.exec(several) || [])[1] === "Belarus, Russia and Venezuela" && !/Syria/.test(several), "privacy: several recorded added countries are named together, a choice country beside them is not");
  const noSales = render({ SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE" });
  ok(KEEPS_SAME.test(noSales) && RECORDED_SAME.test(noSales) && !/personal use outside the regions/.test(noSales), "privacy (an added country, no personal-use sales): the record sentences alone");
  const off = render({ ...SALES, SANCTIONS_GEO_COUNTRIES: "CU,IR,KP,VE", SANCTIONS_GEO_BLOCK: "off" });
  ok(!KEEPS_SAME.test(off) && !RECORDED_SAME.test(off) && !/Venezuela/.test(off) && !/region under U\.S\. sanctions/.test(off) && /not sold in a region we do not serve\./.test(off), "privacy (block off, an added country): no region record sentence, as before; the personal-use sentence still follows the country set");
}
// Router call records: what is kept, for how long, and who sees it (src/router-calls.js).
{
  const { keepDaysOf } = await import("../src/router-calls.js");
  ok(keepDaysOf() === 90 && /for each call to route-and-execute or one of its tiers, we keep a private record of the time, the tier, the HTTP status, the price, rail and network when the call was charged, the paying wallet address the payment names or, for a call paid with prepaid credits, the credits key's id \(kept whether or not the call was charged\), and what the run did: which of our tools served it, or the host of the outside seller bought from, the chain, and whether it delivered or its answer was withheld; never the request, the task text or the seller's answer\. Only the operator sees it, and each record is deleted 90 days after the call/.test(privacyText)
    && /A route-and-execute call's record \(the payer's wallet address or credits key id, the outcome and the seller host\) is kept privately for 90 days\./.test(privacyText), "privacy: the router call record, its fields, the operator-only view and its 90 days");
}
// "No accounts" and "No signup" are scoped to wallet payments while credits
// (managed by an email sign-in) are on sale, and unchanged while they are not.
{
  const { ledgerPricingPage } = await import("../src/ledger-pricing.js");
  const catalog = { "POST /api/hash": { slug: "hash", price: "$0.001", category: "text", description: "Hash text." } };
  const metaOf = (h) => (h.match(/<meta name="description" content="([^"]*)"/) || [])[1] || "";
  const prior = process.env.CREDITS_SALES;
  try {
    delete process.env.CREDITS_SALES;
    const pOff = metaOf(privacyPage(BASE));
    process.env.CREDITS_SALES = "on";
    const pOn = metaOf(privacyPage(BASE)), prOn = metaOf(ledgerPricingPage(BASE, catalog));
    ok(/policy: no accounts, Google Analytics/.test(pOff) && /policy: no accounts to pay from a wallet, Google Analytics/.test(pOn), `privacy meta: "no accounts" bare while credits are off, scoped to a wallet while on (${pOn.slice(0, 70)})`);
    // The shell clips a description to the sentences that fit, so the template
    // is read too: the sentence that says it is scoped wherever it is shown.
    const pricingSrc = readFileSync(new URL("../src/ledger-pricing.js", import.meta.url), "utf8");
    ok(!/No signup(?! to pay from a wallet)/.test(prOn) && /No signup\$\{credits \? " to pay from a wallet" : ""\}, no minimum/.test(pricingSrc) && /export function ledgerPricingPage\(baseUrl, catalog, \{ credits = creditsSalesEnabled\(\), mpp = mppMethodsSummary\(\)\.enabled \} = \{\}\)/.test(pricingSrc) && !/No signup, no minimum/.test(pricingSrc), `pricing meta: "No signup" is bare only while credits are off, scoped to a wallet while on`);
  } finally { if (prior === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = prior; }
}
// "No signup, no API key" and "No accounts" said of the whole service are the
// wallet path's while credits (a bearer key bought signed in by email) are on
// sale (src/credits-sales.js noSignupSentence, noAccountsSentence).
{
  const { securityPage } = await import("../src/security-page.js");
  const { trustPage } = await import("../src/trust-page.js");
  const { frontDoor } = await import("../src/front-door.js");
  const { buildAgentRegistration, buildOurAgentCard } = await import("../src/tools/a2a-card.js");
  const { WALLET_NO_SIGNUP } = await import("../src/credits-sales.js");
  const catalog = { "POST /api/hash": { slug: "hash", price: "$0.001", category: "text", description: "Hash text." } };
  const render = () => ({
    security: strip(securityPage(BASE)), trust: strip(trustPage(BASE)), access: frontDoor(catalog, BASE).access,
    registration: buildAgentRegistration({ baseUrl: BASE, toolCount: 500 }).description, card: buildOurAgentCard({ baseUrl: BASE, version: "1", toolCount: 500 }).description,
  });
  const prior = process.env.CREDITS_SALES, priorOauth = process.env.MCP_OAUTH;
  try {
    delete process.env.CREDITS_SALES; delete process.env.MCP_OAUTH;
    const off = render(), privOff = strip(privacyPage(BASE));
    process.env.CREDITS_SALES = "on"; process.env.MCP_OAUTH = "on";
    const on = render(), privOn = strip(privacyPage(BASE));
    ok(/No accounts and no passwords\./.test(off.security) && /No accounts and no passwords\./.test(off.trust) && /^No account, no API key\./.test(off.access) && /No account and no API key\.$/.test(off.registration) && /No account and no API key\. The same catalog/.test(off.card), "credits off: the bare no-account and no-key sentences are unchanged");
    const bare = /No accounts and no passwords|No account, no API key|No account and no API key|No signup, no API keys?/;
    const scoped = /Paying from a wallet needs no account and no password; prepaid credits are managed by signing in with an emailed code\./;
    ok(Object.values(on).every((t) => !bare.test(t)) && scoped.test(on.security) && scoped.test(on.trust) && on.access.startsWith(WALLET_NO_SIGNUP) && on.registration.endsWith(WALLET_NO_SIGNUP) && on.card.includes(WALLET_NO_SIGNUP), `credits on: each is scoped to paying from a wallet (${Object.entries(on).filter(([, t]) => bare.test(t)).map(([k]) => k).join(", ") || "none bare"})`);
    ok(/The hosted connector takes no account\. An unpaid call/.test(privOff) && /The hosted connector takes no account to pay from a wallet \(connecting an app to a credits balance signs in by email, described above ?\)\./.test(privOn), "privacy: the connector takes no account, scoped while the credits connector is on");
  } finally {
    if (prior === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = prior;
    if (priorOauth === undefined) delete process.env.MCP_OAUTH; else process.env.MCP_OAUTH = priorOauth;
  }
  // The pages rendered elsewhere (the /tools, /skills and chain market pages)
  // type the bare phrase only as the off-state argument of the scoping call.
  for (const f of ["src/ledger-catalog.js", "src/skills.js", "src/market-page.js", "src/security-page.js", "src/trust-page.js", "src/front-door.js", "src/tools/a2a-card.js", "src/pages.js", "src/seo.js", "src/acp.js", "src/mcp-http.js"]) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    const loose = [...src.matchAll(/(?<!Sentence\(")(?:No (?:human, no )?signup, no API keys?|No accounts and no passwords|No account,? (?:and )?no API key)/g)].map((m) => m[0]);
    ok(loose.length === 0, `${f}: no bare "no signup / no account" sentence outside the credits switch (${loose.join(" | ") || "none"})`);
  }
  // The per-tool page, llms.txt and the ACP manifest, rendered both ways.
  {
    const { toolPage } = await import("../src/pages.js");
    const { llmsTxt, llmsFullTxt } = await import("../src/seo.js");
    const { acpManifest } = await import("../src/acp.js");
    const tool = { route: "/api/hash", slug: "hash", name: "Hash", category: "text", price: "$0.001", description: "Hash text.", tags: [], discovery: { inputSchema: { type: "object", properties: {} } } };
    const cat = { "POST /api/hash": tool };
    const renderMore = () => ({
      tool: toolPage(BASE, tool, []), llms: llmsTxt(BASE, cat), llmsFull: llmsFullTxt(BASE, cat),
      acp: acpManifest({ baseUrl: BASE, network: "eip155:8453", networks: ["eip155:8453"], wallet: null, toolCount: 1, powDifficulty: 18 }).payment.note,
    });
    const prior = process.env.CREDITS_SALES;
    try {
      delete process.env.CREDITS_SALES;
      const off = renderMore();
      process.env.CREDITS_SALES = "on";
      const on = renderMore();
      ok(/x402 in [^"]*\. No signup, no API key\./.test(off.tool) && /No human, no signup, no API key: the payment is the identity\./.test(off.llmsFull) && /^Send a signed x402 payment header with each API call\. No signup, no API key - the payment IS the authentication\.$/.test(off.acp), "credits off: the tool page, llms-full.txt and the ACP note keep their bare sentence");
      const bare = /No (?:human, no )?signup, no API keys?/;
      ok(Object.values(on).every((t) => !bare.test(t)) && on.tool.includes(WALLET_NO_SIGNUP) && on.llmsFull.includes(WALLET_NO_SIGNUP) && on.acp.endsWith(WALLET_NO_SIGNUP), `credits on: the tool page, llms.txt, llms-full.txt and the ACP note scope it to a wallet (${Object.entries(on).filter(([, t]) => bare.test(t)).map(([k]) => k).join(", ") || "none bare"})`);
      const summaryOf = (t) => t.split("\n").find((l) => l.startsWith("> ")) || "";
      ok(summaryOf(off.llms).length > 0 && ![summaryOf(off.llms), summaryOf(on.llms)].some((l) => /no signup/i.test(l)), "llms.txt drops the sentence from its summary either way");
    } finally { if (prior === undefined) delete process.env.CREDITS_SALES; else process.env.CREDITS_SALES = prior; }
  }
  const skillsSrc = readFileSync(new URL("../src/skills.js", import.meta.url), "utf8");
  ok(/per pack, no signup\$\{creditsSalesEnabled\(\) \? " to pay from a wallet" : ""\}\./.test(skillsSrc), "/skills: the description's no-signup clause is scoped while credits are on");
}
ok(/under penalty of perjury/.test(cr) && /physical or electronic signature/.test(cr), "terms: the notice elements");
delete process.env.COMPANY_POSTAL_ADDRESS;
const termsNoAddr = strip(termsPage(BASE));
ok(!/PO Box/.test(termsNoAddr) && /\/company/.test(termsNoAddr.slice(termsNoAddr.indexOf("Copyright complaints"))), "with no postal address set, the section points to /company instead of printing one");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
