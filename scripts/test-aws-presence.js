#!/usr/bin/env node
// Where the site names the AWS Marketplace listing (src/aws-presence.js): one
// switch, AWS_MARKETPLACE_LISTING_URL.
//   - offline: the address is accepted only as https on aws.amazon.com under
//     /marketplace/ (the listing's own /marketplace/pp/prodview-<id> form among
//     them); the presence reads null while the gate is off, the address is
//     unset or unusable, or the gate could not be built;
//   - booted three times in paid mode: the gate on with the listing named
//     (every entry point appears: /aws/start indexed, canonical, in both
//     sitemaps with a lastmod, opening with the listing link; /how-to-pay,
//     /pricing, /integrations, /integrations/agentcore, the homepage, the Docs
//     menu, the wiki page at /docs/AWS-Bedrock-AgentCore, /llms.txt, /llms-full.txt, /openapi.json and payment.info link the
//     guide), and two controls that name no listing anywhere: the gate on with
//     the variable unset (today's behavior), and the variable set with the
//     gate off.
//
//   node scripts/test-aws-presence.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { bootPaidServer } from "./lib/paid-boot.js";
import { waitUntil } from "./lib/wait-until.js";

const { awsListingUrl, awsListingUrlProblem, awsPresence, noteAwsGateFailed, AWS_LISTING_URL_VAR } = await import("../src/aws-presence.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const LISTING = "https://aws.amazon.com/marketplace/pp/prodview-77f44jq2e4kki";

// ---- offline ---------------------------------------------------------------
{
  const v = (u) => ({ [AWS_LISTING_URL_VAR]: u });
  ok(awsListingUrl(v(LISTING)) === LISTING && awsListingUrlProblem(v(LISTING)) === "", "the listing's /marketplace/pp/prodview-<id> address is accepted as given");
  ok(awsListingUrl(v(` ${LISTING}?ref=x `)) === `${LISTING}?ref=x`, "surrounding spaces are trimmed and a query is kept");
  for (const bad of [
    "http://aws.amazon.com/marketplace/pp/prodview-77f44jq2e4kki",
    "https://aws.amazon.com.example.com/marketplace/pp/prodview-1",
    "https://evil.aws.amazon.com/marketplace/pp/prodview-1",
    "https://example.com/marketplace/pp/prodview-1",
    "https://aws.amazon.com/",
    "https://aws.amazon.com/marketplace/",
    "https://aws.amazon.com/bedrock/",
    "https://user:pw@aws.amazon.com/marketplace/pp/prodview-1",
    "https://aws.amazon.com:8443/marketplace/pp/prodview-1",
    "https://aws.amazon.com/marketplace/pp/prodview-1#x",
    "https://aws.amazon.com/marketplace/pp/\"><script>",
    "javascript:alert(1)",
    "not a url",
  ]) ok(awsListingUrl(v(bad)) === null && awsListingUrlProblem(v(bad)) !== "", `refused: ${bad}`);
  ok(awsListingUrl({}) === null && awsListingUrlProblem({}) === "", "unset: no address and no problem to report");
  ok(awsPresence(v(LISTING), { offered: true })?.listingUrl === LISTING && awsPresence(v(LISTING), { offered: true }).guidePath === "/aws/start", "gate on and the listing named: the presence carries the listing and the guide");
  ok(awsPresence(v(LISTING), { offered: false }) === null, "control: the gate off names nothing");
  ok(awsPresence({}, { offered: true }) === null && awsPresence(v("http://aws.amazon.com/marketplace/pp/x"), { offered: true }) === null, "control: unset or unusable names nothing");
  noteAwsGateFailed();
  ok(awsPresence(v(LISTING), { offered: true }) === null, "a gate that could not be built names nothing");
  noteAwsGateFailed(false);
  ok(awsPresence(v(LISTING), { offered: true }) !== null, "the mark clears");
  ok(awsPresence(v(LISTING)) === null, "the default reads the gate's own switch (off in this process)");
}

// ---- booted ------------------------------------------------------------------
const gateEnv = () => {
  const seller = generateKeyPairSync("ec", { namedCurve: "P-256" });
  return {
    SQL_CERT_SIGNING_KEY: generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }),
    AWS_MARKETPLACE_QUOTE_KEY: Buffer.from(seller.privateKey.export({ type: "pkcs8", format: "pem" })).toString("base64"),
    AWS_MARKETPLACE_QUOTE_KEY_ID: "quote-test-1", AWS_MARKETPLACE_PRODUCT_ID: "prod-testproduct01",
    AWS_MARKETPLACE_SLUGS: "", AWS_MARKETPLACE_QUOTES_PER_MIN: "1000",
  };
};

async function surfaces(srv) {
  const get = async (path, init) => { const r = await fetch(`${srv.url}${path}`, init); return { status: r.status, headers: r.headers, text: await r.text() }; };
  const mcp = await get("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "payment.info", arguments: {} } }) });
  return {
    home: await get("/"), howToPay: await get("/how-to-pay"), pricing: await get("/pricing"), integrations: await get("/integrations"),
    agentcore: await get("/integrations/agentcore"), llms: await get("/llms.txt"), llmsFull: await get("/llms-full.txt"),
    openapi: await get("/openapi.json"), sitemap: await get("/sitemap.xml"), sitemapLearn: await get("/sitemap-learn.xml"),
    start: await get("/aws/start"), docs: await get("/docs/AWS-Bedrock-AgentCore"), mcp,
    revenue: await get("/revenue"), changelog: await get("/changelog"),
  };
}

// AWS's mark notice in the shared footer: every page while the listing is
// named (the Docs menu row names AWS Marketplace on every page), none otherwise.
const FOOTER_PAGES = ["home", "pricing", "integrations", "revenue", "changelog"];
const { AWS_MARK_NOTICE: FOOTER_NOTICE } = await import("../src/mark-notices.js");
const footerOf = (t) => { const i = t.lastIndexOf("<footer "); return i < 0 ? "" : t.slice(i); };
const footerNotice = (s, k) => s[k].status === 200 && footerOf(s[k].text).includes(`class="ml-foot-marks"`) && footerOf(s[k].text).includes(FOOTER_NOTICE);

const GUIDE = 'href="/aws/start"';
// Each entry point and what shows it is on.
const MARKS = {
  home: (s) => s.home.text.includes('id="hm-pay-aws"') && s.home.text.includes(GUIDE),
  howToPay: (s) => s.howToPay.text.includes('<section id="aws"') && s.howToPay.text.includes(GUIDE) && s.howToPay.text.includes(`href="${LISTING}"`) && s.howToPay.text.includes('href="#aws"'),
  pricing: (s) => s.pricing.text.includes('id="pricing-aws"') && s.pricing.text.includes(GUIDE),
  integrations: (s) => /<div class="ml-adapter-row"[^>]*><div[^>]*><a href="\/aws\/start"/.test(s.integrations.text),
  agentcore: (s) => s.agentcore.text.includes('id="aws-bill"'),
  docsMenu: (s) => /<a href="\/aws\/start" class="mlnav-row"><span style="font-weight:700;">AWS Marketplace<\/span>/.test(s.pricing.text),
  llms: (s) => /\*\*Pay on your AWS bill\.\*\* .*\/aws\/start\./.test(s.llms.text),
  llmsFull: (s) => /\*\*Pay on your AWS bill\.\*\* .*\/aws\/start\./.test(s.llmsFull.text),
  openapi: (s) => /\/aws\/start\./.test(JSON.parse(s.openapi.text).info.description),
  sitemap: (s) => /<loc>[^<]*\/aws\/start<\/loc>\s*<lastmod>\d{4}-\d\d-\d\d<\/lastmod>/.test(s.sitemap.text),
  sitemapLearn: (s) => /<loc>[^<]*\/aws\/start<\/loc>/.test(s.sitemapLearn.text),
  docs: (s) => s.docs.text.includes("Pay on your AWS bill") && /<a [^>]*href="[^"]*\/aws\/start"[^>]*>agent402\.tools\/aws\/start<\/a>/.test(s.docs.text),
  paymentInfo: (s) => /\/aws\/start/.test(s.mcp.text),
};
const anyListing = (s) => Object.entries(s).filter(([, v]) => v.text.includes("aws.amazon.com/marketplace")).map(([k]) => k);

async function boot(label, env) {
  const srv = await bootPaidServer({ label, env });
  // The gate is built asynchronously; with it on, wait for its page.
  if (env.AWS_MARKETPLACE_QUOTE_KEY) await waitUntil(async () => (await fetch(`${srv.url}/aws/start`)).status === 200, { stepMs: 200 });
  return srv;
}

// 1. Gate on, the listing named: every entry point appears.
{
  const srv = await boot("aws-presence-on", { ...gateEnv(), [AWS_LISTING_URL_VAR]: LISTING });
  try {
    const s = await surfaces(srv);
    for (const [k, f] of Object.entries(MARKS)) ok(f(s), `on: ${k} names the AWS bill and links the guide`);
    ok(/"pay":\{[^]*"aws":\{/.test(s.mcp.text.replace(/\\"/g, '"')) && (s.mcp.text.replace(/\\"/g, '"').match(/https:\/\/[^"\s\\]+/g) || []).some((u) => u === LISTING), "on: payment.info carries pay.aws with the guide and the listing");
    const origin = new URL(/<link rel="canonical" href="([^"]+)"/.exec(s.start.text)[1]).origin;
    ok(s.start.status === 200 && /^index, follow$/.test(s.start.headers.get("x-robots-tag") || "") && /<meta name="robots" content="index, follow">/.test(s.start.text), "on: /aws/start is indexed (header and meta)");
    ok(s.start.text.includes(`<link rel="canonical" href="${origin}/aws/start">`), "on: /aws/start names its canonical address");
    ok(/<a class="btn btn-primary" id="aws-listing" href="https:\/\/aws\.amazon\.com\/marketplace\/pp\/prodview-77f44jq2e4kki" rel="noopener">View on AWS Marketplace<\/a>/.test(s.start.text), "on: /aws/start opens with the listing link");
    const { AWS_MARK_NOTICE } = await import("../src/mark-notices.js");
    ok(s.start.text.includes(AWS_MARK_NOTICE) && s.howToPay.text.includes(AWS_MARK_NOTICE), "on: /aws/start and the /how-to-pay section carry the AWS mark notice");
    ok(AWS_MARK_NOTICE.includes("AWS Marketplace"), "the AWS mark notice names AWS Marketplace");
    for (const k of FOOTER_PAGES) ok(footerNotice(s, k), `on: ${k} carries the AWS mark notice in its footer`);
    const anchors = [...s.start.text.matchAll(/<a\b[^>]*\bhref="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    const allowed = (h) => h.startsWith("#") || h.startsWith(`${origin}/aws/`) || /^mailto:(?:help|security)@agent402\.tools$/.test(h) || h.startsWith("https://docs.aws.amazon.com/") || h === LISTING;
    ok(anchors.every(allowed), `on: /aws/start still links only the listing, the /aws addresses, AWS's documentation and the mailboxes (${anchors.filter((h) => !allowed(h)).join(", ") || "none off it"})`);
    ok(!/<nav\b|<footer\b/.test(s.start.text), "on: /aws/start stays self-contained (no site navigation or footer)");
    ok(!/<img\b[^>]*aws|<svg\b[^>]*aws/i.test(s.howToPay.text + s.start.text + s.home.text), "on: no AWS logo or badge, text only");
  } finally { await srv.stop(); }
}

// 2. Control: the gate on, the variable unset (today's behavior).
{
  const srv = await boot("aws-presence-unset", { ...gateEnv(), [AWS_LISTING_URL_VAR]: "" });
  try {
    const s = await surfaces(srv);
    for (const [k, f] of Object.entries(MARKS)) ok(!f(s), `unset: ${k} names no AWS listing`);
    for (const k of FOOTER_PAGES) ok(s[k].status === 200 && footerOf(s[k].text).includes("<footer ") && !footerOf(s[k].text).includes("ml-foot-marks"), `unset: ${k} has a footer with no AWS mark notice`);
    ok(anyListing(s).length === 0, `unset: no surface links the listing (${anyListing(s).join(", ") || "none"})`);
    ok(s.start.status === 200 && /noindex/.test(s.start.headers.get("x-robots-tag") || "") && /<meta name="robots" content="noindex, nofollow">/.test(s.start.text) && !/rel="canonical"/.test(s.start.text) && !/id="aws-listing"/.test(s.start.text), "unset: /aws/start is served unindexed, with no canonical and no listing link");
  } finally { await srv.stop(); }
}

// 3. Control: the variable set, the gate off (no quote key).
{
  const srv = await boot("aws-presence-gate-off", { AWS_MARKETPLACE_QUOTE_KEY: "", [AWS_LISTING_URL_VAR]: LISTING });
  try {
    const s = await surfaces(srv);
    for (const [k, f] of Object.entries(MARKS)) ok(!f(s), `gate off: ${k} names no AWS listing`);
    for (const k of FOOTER_PAGES) ok(s[k].status === 200 && footerOf(s[k].text).includes("<footer ") && !footerOf(s[k].text).includes("ml-foot-marks"), `gate off: ${k} has a footer with no AWS mark notice`);
    ok(anyListing(s).length === 0 && s.start.status === 404, `gate off: nothing links the listing and /aws/start is not served (${s.start.status}; ${anyListing(s).join(", ") || "none"})`);
  } finally { await srv.stop(); }
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
