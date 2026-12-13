#!/usr/bin/env node
// The detail page template (DESIGN.md: crumb, h1 on the template scale, lede)
// on the account and notice pages: the credits balance and spend pages, the
// connector sign-in (/oauth), the monitor manage-link notices and the other
// email notices, and the delivered reports (/r/<session>, /m/<report>).
// The pages render from their modules; the server-wired ones are read from a
// port-0 boot whose placeholder card key mounts the delivery routes.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const B = "https://agent402.tools";
// The shared shell (markPageHead) may add its ml-ph-* marks to the trail and
// the head; the structure and the text are held exactly either way.
const CRUMB_RE = /<nav class="(?:ml-ph-trail )?ml-crumb ml-crumb-nav" aria-label="Breadcrumb">([\s\S]*?)<\/nav>/;
const trailOf = (html) => (CRUMB_RE.exec(html) || [])[1] || null;
const h1Count = (html) => (html.match(/<h1[\s>]/g) || []).length;
const headAt = (html) => html.search(/<header class="(?:ml-ph-in ml-ph-col0 )?page-head"/);
const hasH1 = (html, h1) => html.includes(`<h1>${h1}</h1>`) || html.includes(`<h1 class="ml-ph-h1">${h1}</h1>`);
const { PAGE_HEAD_CSS, REPORTS_CSS } = await import("../src/human-reports-page.js");

// --- the credits balance and spend pages (Dan D-14) ---------------------------
{
  const { creditsAccountPage } = await import("../src/credits-account-page.js");
  const { creditsSpendPage } = await import("../src/credits-spend.js");
  for (const [label, html, current, h1] of [
    ["/credits/account", creditsAccountPage(B, { packs: [{ id: "credits-20", usd: 20 }] }), "Your balance", "Your credits balance"],
    ["/credits/spend", creditsSpendPage(B, { salesOn: true }), "Your spend", "Your credits spend"],
    ["/credits/spend (sales off)", creditsSpendPage(B, { salesOn: false }), "Your spend", "Your credits spend"],
  ]) {
    const trail = trailOf(html);
    ok(trail && trail.includes('href="/"') && trail.includes('href="/credits"') && trail.includes(current), `${label}: breadcrumb Home / Credits / ${current}`);
    ok(h1Count(html) === 1 && hasH1(html, h1) && headAt(html) > html.indexOf('aria-label="Breadcrumb"'), `${label}: one h1 in the page head, after the trail`);
    ok(!/<section class="hero">/.test(html) && !/<h1>[^<]*<em>/.test(html), `${label}: no serif hero heading`);
    ok(html.includes("padding-top:var(--head-top)"), `${label}: the column opens at the page-head step`);
  }
  // The balance page's script retitles the page head for a chosen pack.
  const js = readFileSync(new URL("../assets/credits/account.js", import.meta.url), "utf8");
  ok(/querySelector\("\.page-head h1"\)/.test(js) && !/\.hero h1/.test(js), "credits/account.js reads the page head, not the old hero");
}

// --- the template scale itself ------------------------------------------------
ok(/\.page-head h1\{[^}]*font-weight:800[^}]*font-size:var\(--fs-3xl\)/.test(PAGE_HEAD_CSS) && REPORTS_CSS.includes(PAGE_HEAD_CSS.trim()), "PAGE_HEAD_CSS sets the template h1 (800, --fs-3xl) and rides in REPORTS_CSS");

// --- the connector sign-in (/oauth) --------------------------------------------
{
  const { consentPage, consentErrorPage } = await import("../src/mcp-oauth-page.js");
  const client = { name: "Test App", returnHost: "app.example" };
  const pages = [
    ["email step", consentPage(B, { step: "email", client, rid: "r", csrf: "c" }), "Sign in by email"],
    ["code step", consentPage(B, { step: "code", client, rid: "r", csrf: "c", email: "a@example.com" }), "Enter your code"],
    ["choose step", consentPage(B, { step: "choose", client, rid: "r", csrf: "c", email: "a@example.com", balances: [{ keyId: "k1", balanceUsd: 5, createdAt: "2026-12-01T00:00:00Z" }] }), "Allow this app to pay from your credits"],
    ["error page", consentErrorPage(B, "This sign-in has expired", "Start again from the app."), "This sign-in has expired"],
  ];
  for (const [label, html, h1] of pages) {
    ok(h1Count(html) === 1 && html.includes(`<header class="page-head"><h1>${h1}</h1></header>`), `/oauth ${label}: one h1, in the page head`);
    ok(html.includes(".page-head h1{") && html.includes("padding-top:var(--head-top)"), `/oauth ${label}: template scale and page-head step`);
    // A sign-in page leads nowhere mid sign-in: no linked trail.
    ok(!trailOf(html), `/oauth ${label}: no linked trail on a sign-in page`);
  }
  ok(!pages[2][1].slice(pages[2][1].indexOf('class="pcard"')).includes("<h1"), "/oauth: the card under the page head holds no heading of its own");
}

// --- served: the delivered reports and the notices -----------------------------
const srv = await bootServer({ env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", STRIPE_SECRET_KEY: "sk_test_detail_heads_offline" }, stores: "detail-page-heads" });
try {
  for (const [path, parent, current] of [["/r/cs_test_heads01", "/reports", "Your report"], ["/m/mr_test_heads01", "/monitors", "Your monitor report"]]) {
    const res = await fetch(`${srv.url}${path}`);
    const html = await res.text();
    const trail = trailOf(html);
    ok(res.status === 200 && trail && trail.includes('href="/"') && trail.includes(`href="${parent}"`) && trail.includes(current), `${path}: breadcrumb Home / ${parent.slice(1)} / ${current}`);
    ok(trail && !trail.includes(path), `${path}: the bearer address is never written into the trail`);
    ok(html.indexOf('aria-label="Breadcrumb"') < html.indexOf('id="app"') && html.includes("padding-top:var(--head-top)"), `${path}: the trail sits above the report, at the page-head step`);
  }
  // A monitor manage-link notice (the one form every expired link posts to) and a reports-family notice.
  // The boot sends no mail, so the manage form answers its mail-off notice.
  for (const [label, req, status, parent, h1] of [
    ["/monitors/manage/fresh", () => fetch(`${srv.url}/monitors/manage/fresh`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "k=bad" }), 503, "/monitors", "Contact support"],
    ["/alerts/confirm", () => fetch(`${srv.url}/alerts/confirm?id=nope&k=nope`), 400, "/reports", "That link did not work"],
  ]) {
    const res = await req();
    const html = await res.text();
    const trail = trailOf(html);
    ok(res.status === status && trail && trail.includes(`href="${parent}"`) && trail.includes(h1), `${label}: notice with breadcrumb Home / ${parent.slice(1)} / ${h1}`);
    ok(h1Count(html) === 1 && hasH1(html, h1) && headAt(html) > html.indexOf('aria-label="Breadcrumb"') && html.includes(".page-head h1{"), `${label}: one h1 in the page head on the template scale`);
  }
  // Control: a page outside these families is unchanged by them.
  const home = await (await fetch(`${srv.url}/`)).text();
  ok(!home.includes("Your monitor report") && !/<header class="(?:ml-ph-in ml-ph-col0 )?page-head"><h1(?: class="ml-ph-h1")?>Contact support/.test(home), "control: the home page carries none of these heads");
} finally {
  await srv.stop();
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
