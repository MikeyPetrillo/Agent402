// Machine Ledger — Integrations page
// Every published package (one row per /integrations/<slug> page), shared code example, CTA, compact footer.

import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { INTEGRATIONS, NO_WALLET_NOTE, CREDITS_HELD } from "./integration-pages.js";
import { listedPlatformIntegrations } from "./platform-integrations.js";
import { awsPresence } from "./aws-presence.js";
import * as MARK_NOTICES from "./mark-notices.js";

// Rows are derived from the per-package pages, so the hub lists exactly the
// packages that have an /integrations/<slug> page.
const ADAPTERS = INTEGRATIONS.map((i) => ({ name: i.name, desc: i.what.split(". ")[0].replace(/\.$/, "").replace(/`([^`]+)`/g, '<span style="font-family:var(--font-mono);font-size:var(--fs-xs);">$1</span>') + ".", pkg: i.pkg, slug: i.slug, registry: i.registry }));

// Which packages share which shape, read from each page's own `exposes` list
// (PER_SLUG_EXPOSES / META_EXPOSES in integration-pages.js), so the note names
// exactly the packages that have the shape it describes.
const shapeOf = (i) => (i.exposes.some((e) => e.startsWith("One native tool per catalog slug")) ? "perSlug" : i.exposes.filter((e) => /^`agent402_(find|route|call|about)`/.test(e)).length === 4 ? "meta" : "other");
const namesOf = (shape) => INTEGRATIONS.filter((i) => shapeOf(i) === shape).map((i) => i.short);
const listJoin = (a) => (a.length < 2 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`);
const SHAPE_NOTE = `The per-slug adapters (${listJoin(namesOf("perSlug"))}) share this shape. ${listJoin(namesOf("meta"))} expose four meta tools: find, route, call and about. ${listJoin(namesOf("other"))} have their own shapes. See each package's page.`;

function adapterRow(a, isLast) {
  return `<div class="ml-adapter-row" style="display:grid;grid-template-columns:220px 1fr auto;gap:18px;align-items:center;padding:16px 20px;${isLast ? "" : "border-bottom:1px solid var(--hairline);"}"><div style="font-weight:700;font-size:var(--fs-lg);"><a href="${a.href || `/integrations/${a.slug}`}" class="ml-tap-up" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">${a.name}</a></div><div style="font-size:var(--fs-md);color:var(--muted);">${a.desc}</div><code style="font-family:var(--font-mono);font-size:var(--fs-xs);background:var(--panel);color:var(--on-panel);padding:6px 10px;white-space:nowrap;">${a.pkg}</code></div>`;
}

// The notices the listed platforms' owners ask for beside their marks, once
// each, in list order (src/platform-integrations.js names each one).
function platformNotices() {
  return [...new Set(listedPlatformIntegrations().map((p) => MARK_NOTICES[p.mark]).filter(Boolean))];
}

// The platform rows: each listed platform page, then the AWS Marketplace
// setup guide while the public listing is named (src/aws-presence.js).
function platformRows() {
  const aws = awsPresence();
  return [
    ...listedPlatformIntegrations().map((p) => ({ name: esc(p.name), desc: esc(p.line), pkg: esc(p.surface), slug: p.slug })),
    ...(aws ? [{ name: "AWS Marketplace", desc: "Agent402 tools billed per call on your AWS bill, paid through AgentCore Payments with the AWS Billing connector.", pkg: esc(aws.guidePath), href: esc(aws.guidePath) }] : []),
  ];
}

export function ledgerIntegrationsPage(baseUrl) {
  const canonical = baseUrl + "/integrations";
  const title = "Integrations - Agent402";
  const description = "Packages that turn the Agent402 catalog into native tools for the major agent frameworks and MCP, plus the buyer SDK, tollbooth and OpenClaw provider.";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": "WebPage",
    name: title,
    url: canonical,
    description,
    isPartOf: { "@id": `${baseUrl}/#website` },
  };

  const extraCss = `
@media (max-width: 900px) {
  .ml-adapter-row { grid-template-columns: 1fr !important; gap: 8px !important; }
  .ml-adapter-row code { white-space: normal !important; overflow-wrap: anywhere; justify-self: start; }
}`;

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Integrations", "/integrations"]]);
  const body = `
  <!-- HEAD -->
  <section style="max-width:1180px;margin:0 auto;padding:56px 30px 30px;">
    ${crumbs.nav}
    <div style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);margin-bottom:14px;">$ GET /integrations</div>
    <h1 class="ml-h1-display">Integrations</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:76ch;margin:0;">Packages that turn the catalog into native tool objects for your stack, with payment handled underneath: proof-of-work for free tools, x402 or MPP for paid ones, or ${CREDITS_HELD}. Each package has its own page with the install line, a working example and how it pays. New to the protocols? Start with <a href="/learn" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">the explainers</a>.</p>
  </section>

  <!-- ADAPTERS -->
  <section style="max-width:1180px;margin:0 auto;padding:0 30px;">
    <div style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
      ${ADAPTERS.map((a, i) => adapterRow(a, i === ADAPTERS.length - 1)).join("\n      ")}
    </div>
  </section>

  <!-- PLATFORMS -->
  <section style="max-width:1180px;margin:0 auto;padding:56px 30px 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 22px;">Agent platforms</h2>
    <div style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);">
      ${platformRows().map((p, i, all) => adapterRow(p, i === all.length - 1)).join("\n      ")}
    </div>
    ${platformNotices().length ? `<p class="ml-mark-notice" style="color:var(--faint);font-size:var(--fs-xs);line-height:1.6;margin:var(--sp-3) 0 0;max-width:76ch;">${platformNotices().map(esc).join(" ")}</p>` : ""}
  </section>

  <!-- EXAMPLE -->
  <section style="max-width:1180px;margin:0 auto;padding:56px 30px 0;">
    <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-3xl);line-height:1;letter-spacing:-.02em;margin:0 0 22px;">Install, get tools, pass them in.</h2>
    ${codeBlock(`<span style="color:var(--on-panel-faint);"># pick your stack
</span>npm install agent402-function-calling @x402/fetch @x402/core @x402/evm viem

import { agent402Toolkit } from "agent402-function-calling";
<span style="color:var(--on-panel-faint);">// web search, then a cited answer, paid per call from a wallet (payFetch: an @x402/fetch fetch)
</span>const { tools, execute } = await agent402Toolkit({ slugs: ["search","answer"], freeOnly: false, fetch: payFetch });
<span style="color:var(--on-panel-faint);">// pass tools to openai.chat.completions.create({ tools })
// call execute(name, args) on each tool_call; the wallet pays underneath.</span>`, { html: true, wrap: true, style: "margin:0" })}
    <p style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:14px 0 10px;"><strong style="color:var(--ink);">No wallet yet?</strong> ${NO_WALLET_NOTE}</p>
    ${codeBlock(`const { tools, execute } = await agent402Toolkit({ slugs: ["hash","markdown-to-html","text-stats"] });
<span style="color:var(--on-panel-faint);">// no fetch: proof-of-work pays these underneath</span>`, { html: true, wrap: true, style: "margin:0" })}
    <p style="font-size:var(--fs-sm);line-height:1.6;color:var(--faint);margin:12px 0 0;max-width:76ch;">${esc(SHAPE_NOTE)}</p>
  </section>

  <!-- CTA -->
  <section style="max-width:1180px;margin:0 auto;padding:56px 30px 64px;">
    <div style="border:1px solid var(--hairline);background:var(--card);padding:32px 30px;display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;border-radius:var(--radius);">
      <div>
        <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);line-height:1;letter-spacing:-.02em;margin:0 0 6px;">Wire it into your framework.</h2>
        <p class="ml-meta" style="color:var(--muted);margin:0;"><span>open source (MIT)</span><span>non-custodial</span><span>proof-of-work or USDC</span></p>
      </div>
      <div style="display:flex;gap:11px;">
        <a class="btn btn-secondary" href="/docs">Quickstart &rarr;</a>
        <a class="btn btn-secondary" href="/tools">Browse tools</a>
      </div>
    </div>
  </section>

  ${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/integrations", jsonLd: [jsonLd, crumbs.ld], extraCss, body });
}
