// /weather: the weather tools in one place, for someone building an agent. It
// leads with WEATHER_LEAD_SLUG (many sites ranked in one call), then three jobs with their requests, the ways to call, every tool with its price,
// the data credit and the limits.
//
// Prices, names, one-line descriptions and counts are read from the catalog.
// The groups below name tools by slug, and a slug the catalog does not serve is
// left out. scripts/test-weather-page.js fails when a weather kit gains a tool
// that is neither in a group nor in WEATHER_NOT_LISTED, and checks each job's
// requests against the tools' own input schemas.
//
// The credit comes from the attribution each listed tool carries
// (src/data-attribution.js): Open-Meteo's license asks for a link to it and to
// the license beside its data, and the Copernicus and ECMWF sentences ride with
// the tools that read them.
import { minOf } from "./spread-safe.js";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { toolList, toolLine, priceWords, displayPrice } from "./pages.js";
import { isComputePayable } from "./pow.js";
import { mcpInstallHints } from "./mcp-flagship.js";
import { mppMethodsSummary } from "./mpp-offers.js";
import { creditsConnectorOn, CREDITS_CONNECTOR_PATH } from "./credits-sales.js";
import { START_APPS_PATH, START_WALLET_PATH } from "./next-step-copy.js";
import { failedCallFootnote } from "./settlement-footnote.js";
import { ATTRIBUTIONS, OPEN_METEO_ATTRIBUTION, OPEN_METEO_SITE_URL, CC_BY_4_URL } from "./data-attribution.js";
import { WEATHER_RISK_MAX_SITES } from "./tools/bundle-kit.js";
import { CLIMATE_REPORT_DISCLAIMER } from "./tools/weather-report-kit.js";

export const WEATHER_PATH = "/weather";
/** The tool the page and the home card lead with; its job is the first one. */
export const WEATHER_LEAD_SLUG = "weather-risk-brief";
export const WEATHER_LEAD_HEADING = "Rank your sites by weather risk";

export const WEATHER_GROUPS = [
  { id: "risk", h: "Site risk and climate", slugs: ["weather-risk-brief", "climate-risk-report", "climate-projection", "elevation-profile"] },
  { id: "forecast", h: "Now and next", slugs: ["weather-current", "weather-hourly", "weather-daily", "weather-forecast", "weather-alerts", "seasonal-outlook"] },
  { id: "plan", h: "Check a plan", slugs: ["weather-window", "weather-thresholds", "weather-probability", "forecast-skill", "forecast-accuracy"] },
  { id: "history", h: "Past weather", slugs: ["weather-history", "weather-anomaly", "degree-days"] },
  { id: "air-water", h: "Air, sea and rivers", slugs: ["weather-air-quality", "air-quality-forecast", "marine-forecast", "flood-outlook"] },
  { id: "energy", h: "Solar and wind", slugs: ["solar-forecast", "solar-history", "wind-power-forecast"] },
  { id: "packs", h: "Several tools in one call", slugs: ["skill-weather-brief", "skill-energy-weather", "skill-marine-weather"] },
  { id: "calc", h: "Places and calculators", slugs: ["place-lookup", "sun-times", "heat-index-calc", "aqi-calc", "degree-days-calc", "wmo-weather-code"] },
];

/** Weather kit tools this page does not present. */
export const WEATHER_NOT_LISTED = ["weather-market-brackets", "weather-market-board"];

/** Three jobs. Each `input` is the request the page prints; `ask` is what a
 *  person would type, `says` what the answer holds. */
export const WEATHER_JOBS = [
  {
    id: "delivery", h: "Delivery planner",
    ask: "Which depot has the roughest week ahead, and when can the Denver crew load without rain?",
    calls: [
      { slug: "weather-risk-brief", input: { sites: [{ place: "Denver" }, { place: "Chicago" }, { place: "Houston" }] }, says: "scores each depot 0 to 100 from the signals present in the week ahead, names them, and ranks the depots." },
      { slug: "weather-window", input: { place: "Denver", days: 7, minHours: 4, maxPrecipProbability: 20 }, says: "lists the daylight stretches of four hours or more with a rain chance of 20% or less." },
    ],
  },
  {
    id: "field", h: "Farm or event check",
    ask: "Will the orchard in Fresno freeze in the next three days, and how likely is a soaking tomorrow?",
    calls: [
      { slug: "weather-thresholds", input: { place: "Fresno", hours: 72, rules: [{ variable: "temperature", op: "<=", value: 0 }] }, says: "gives the first and last hour at or below freezing, and the lowest temperature reached." },
      { slug: "weather-probability", input: { place: "Fresno", variable: "precipitation_sum", op: "gte", value: 10 }, says: "gives the share of forecast runs with 10 mm of rain or more." },
    ],
  },
  {
    id: "property", h: "Property check",
    ask: "What was the weather at this property in the first week of June 2025, and what are its flood and climate figures?",
    calls: [
      { slug: "weather-history", input: { lat: 29.76, lon: -95.37, start: "2025-06-01", end: "2025-06-07" }, says: "gives each day's high, low, rain and wind at the point." },
      { slug: "climate-risk-report", input: { lat: 29.76, lon: -95.37 }, says: "sets the past year against the 1991-2020 normal, with the river flood outlook and the climate projection." },
    ],
  },
];

// One list per render: the home page asks for it more than once, and a later
// turn reads the catalog again.
let turn = null;
function bySlugOf(catalog) {
  if (turn?.catalog !== catalog) {
    turn = { catalog, map: new Map(toolList(catalog || {}).filter((t) => t.slug).map((t) => [t.slug, t])) };
    queueMicrotask(() => { turn = null; });
  }
  return turn.map;
}

/** The listed weather tools this catalog serves, in page order. */
export function weatherTools(catalog) {
  const bySlug = bySlugOf(catalog);
  return WEATHER_GROUPS.flatMap((g) => g.slugs).map((s) => bySlug.get(s)).filter(Boolean);
}

const usdOf = (price) => Number(String(price ?? "").replace(/[^0-9.]/g, "")) || 0;
const usd = (n) => displayPrice(`$${n.toFixed(4)}`);

/** The jobs this catalog can run whole, each call with its tool and the price
 *  of the printed request (quoted where the tool quotes by input). */
export function weatherJobs(catalog) {
  const bySlug = bySlugOf(catalog);
  return WEATHER_JOBS.filter((j) => j.calls.every((c) => bySlug.has(c.slug))).map((j) => {
    const calls = j.calls.map((c) => {
      const tool = bySlug.get(c.slug);
      return { ...c, tool, usd: typeof tool.quote === "function" ? Number(tool.quote(c.input)) : usdOf(tool.price) };
    });
    return { ...j, calls, price: usd(calls.reduce((n, c) => n + c.usd, 0)) };
  });
}

/** The lead tool as this catalog serves it, with its price in words, or null. */
export function weatherLead(catalog) {
  const tool = bySlugOf(catalog).get(WEATHER_LEAD_SLUG);
  return tool ? { tool, price: `${priceWords(tool).short.replace(/^from /, "")} a site`, maxSites: WEATHER_RISK_MAX_SITES } : null;
}

/** The lowest price among the listed tools, as the catalog states it. */
export function weatherFloor(catalog) {
  const nums = weatherTools(catalog).map((t) => usdOf(t.price)).filter((n) => n > 0);
  return nums.length ? usd(minOf(nums)) : "";
}

/** One request as a command, from the same input object the tests check. */
export function weatherCurl(baseUrl, tool, input) {
  if (tool.method === "GET") return `curl -i "${baseUrl}${tool.path}?${new URLSearchParams(input)}"`;
  return `curl -i -X POST ${baseUrl}${tool.path} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(input)}'`;
}

/** Every credit sentence the listed tools carry, once each. */
export function weatherCredits(tools) {
  const out = new Set();
  for (const t of tools) for (const s of String(ATTRIBUTIONS[t.attribution] || "").split(/(?<=[^.]{2}\.) (?=[A-Z])/)) if (s) out.add(s);
  out.delete(OPEN_METEO_ATTRIBUTION);
  return [...out];
}

const H2 = 'style="font-weight:700;font-size:var(--fs-2xl);line-height:1.1;letter-spacing:-.02em;margin:0 0 18px;color:var(--ink);"';
const code = (t) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);">${esc(t)}</code>`;
const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';

export function weatherPage(baseUrl, catalog, { mpp = mppMethodsSummary().enabled, connector = creditsConnectorOn() } = {}) {
  const canonical = `${baseUrl}${WEATHER_PATH}`;
  const tools = weatherTools(catalog);
  const bySlug = new Map(tools.map((t) => [t.slug, t]));
  const jobs = weatherJobs(catalog);
  const floor = weatherFloor(catalog);
  const lead = weatherLead(catalog);
  const title = "Weather tools for AI agents, paid per call";
  const description = `Rank up to ${WEATHER_RISK_MAX_SITES} sites by weather risk in one call, then ask about forecasts, history, air quality and climate. ${tools.length} tools, from ${floor} a call.`;
  const install = mcpInstallHints(baseUrl);
  const toolHref = (t) => (t.slug.startsWith("skill-") ? `/skills/${t.slug.slice(6)}` : `/tools/${t.slug}`);

  const jobHtml = (j) => `<article class="wx-job" id="${esc(j.id)}">
      <div>
        <div class="wx-job-h"><h3>${esc(j.h)}</h3><span class="wx-price">${esc(j.price)}</span></div>
        <p class="wx-ask">&ldquo;${esc(j.ask)}&rdquo;</p>
        <ul class="ml-ticks">${j.calls.map((c) => `<li><a href="${toolHref(c.tool)}" ${A}>${esc(c.slug)}</a> ${esc(c.says)}</li>`).join("")}</ul>
      </div>
      ${codeBlock(j.calls.map((c) => weatherCurl(baseUrl, c.tool, c.input)).join("\n\n"), { name: `the ${j.h.toLowerCase()} requests`, wrap: true, size: "xs", style: "margin:0" })}
    </article>`;

  const row = (t) => `<a class="wx-row" href="${toolHref(t)}"><span class="wx-slug">${esc(t.slug)}</span><span class="wx-price">${isComputePayable(t) ? "free" : esc(priceWords(t).short)}</span><p class="wx-line">${esc(toolLine(t))}</p></a>`;
  const groupHtml = (g) => {
    const rows = g.slugs.map((s) => bySlug.get(s)).filter(Boolean);
    return rows.length ? `<section class="wx-group" id="${g.id}"><h3>${esc(g.h)}</h3>${rows.map(row).join("")}</section>` : "";
  };

  const daily = bySlug.get("weather-daily");
  const callInput = { place: "Denver", days: 7 };
  const payLine = connector
    ? `Paid tools are paid from prepaid credits after an email sign-in: <a href="${START_APPS_PATH}" ${A}>connect your app</a>.`
    : `Paid tools are paid from a wallet: <a href="${START_WALLET_PATH}" ${A}>set one up</a>.`;
  const ways = daily ? [
    { h: "Claude", p: `Add the hosted connector, then ask in your own words. ${payLine}`, code: connector ? install.claudeCodeHosted.replace(install.hostedUrl, `${baseUrl}${CREDITS_CONNECTOR_PATH}`) : install.claudeCodeHosted, name: "the connector command" },
    { h: "curl", p: "An unpaid call to a paid tool answers 402 with its price. A paying client signs that and sends the call again.", code: weatherCurl(baseUrl, daily, callInput), name: "the request" },
    { h: "JavaScript", p: `${code("payFetch")} is a fetch that pays from your wallet and ${code("payClient")} the x402Client it wraps: <a href="/how-to-pay" ${A}>how to make them</a>.`, code: `import { Agent402 } from "agent402-client";\n\nconst a = new Agent402({ fetch: payFetch, x402Client: payClient });\nconst week = await a.call(\n  "weather-daily",\n  ${JSON.stringify(callInput)},\n);`, name: "the SDK call" },
  ] : [];

  const limits = [
    "It issues no official warnings. Flood and marine answers are model output, and the marine forecast is not for navigation.",
    `It promises nothing about how a forecast turns out. ${code("forecast-accuracy")} shows how past ones compared at your place.`,
    "It does not find street addresses. A place name is a city, town, region or postal code; for one property, send coordinates.",
    `US alerts and ${code("weather-forecast")} cover the United States only, and pollen levels cover Europe only.`,
    esc(CLIMATE_REPORT_DISCLAIMER.slice(CLIMATE_REPORT_DISCLAIMER.indexOf("Information only"))).replace("Information only", "Site reports are information only"),
  ];

  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Tools", "/tools"], ["Weather", WEATHER_PATH]]);
  const pageLd = { "@type": "CollectionPage", "@id": `${canonical}#page`, name: title, url: canonical, description, isPartOf: { "@id": `${baseUrl}/#website` }, publisher: siteOrgRef(baseUrl), mainEntity: { "@id": `${canonical}#list` } };
  const listLd = { "@type": "ItemList", "@id": `${canonical}#list`, name: title, itemListElement: tools.map((t, i) => ({ "@type": "ListItem", position: i + 1, name: t.name, description: t.description, url: `${baseUrl}${toolHref(t)}` })) };

  const extraCss = `
.wx-price{font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);white-space:nowrap}
.wx-job{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:28px;align-items:start;background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:24px;margin:0 0 14px;scroll-margin-top:90px}
.wx-job-h{display:flex;justify-content:space-between;align-items:baseline;gap:12px;margin:0 0 10px}
.wx-job h3,.wx-way h3{font-weight:600;font-size:var(--fs-lg);margin:0;color:var(--ink)}
.wx-ask{font-size:var(--fs-base);line-height:1.55;color:var(--ink);margin:0 0 14px}
.wx-job .ml-ticks{margin:0}
.wx-ways{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px}
.wx-way{display:flex;flex-direction:column;gap:10px;background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);padding:20px;min-width:0}
.wx-way p{font-size:var(--fs-md);line-height:1.55;color:var(--muted);margin:0}
.wx-groups{columns:2;column-gap:40px}
.wx-group{break-inside:avoid;margin:0 0 30px}
.wx-group h3{font-weight:600;font-size:var(--fs-lg);margin:0 0 8px;color:var(--ink)}
.wx-row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:2px 12px;padding:11px 0;border-top:1px solid var(--hairline);text-decoration:none;color:var(--ink)}
.wx-slug{font-family:var(--font-mono);font-size:var(--fs-sm)}
.wx-line{grid-column:1/-1;margin:0;font-size:var(--fs-md);line-height:1.5;color:var(--muted)}
.wx-row:hover .wx-slug{color:var(--accent)}
@media (max-width:900px){.wx-job,.wx-ways{grid-template-columns:minmax(0,1fr)}.wx-groups{columns:1}}
@media (max-width:600px){.wx-job{padding:18px 16px;gap:18px}}
`;

  const section = (id, h, inner) => `<section id="${id}" style="max-width:1180px;margin:0 auto;padding:48px 30px 0;scroll-margin-top:70px;"><h2 ${H2}>${h}</h2>${inner}</section>`;
  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:52px 30px 44px;">
    ${crumbs.nav}
    <h1 style="font-family:var(--font-display);font-weight:400;letter-spacing:-.01em;font-size:var(--fs-5xl);line-height:.98;margin:0 0 18px;color:var(--ink);text-wrap:balance;">${lead ? esc(WEATHER_LEAD_HEADING) : "Weather tools for agents"}</h1>
    <p class="ml-measure" style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);margin:0 0 22px;">${lead ? `One call to ${code(lead.tool.slug)} reads the week ahead and the air quality now for up to ${lead.maxSites} sites, scores each 0 to 100 from the signals present (frost, heat, gusts, rain, snow, poor air) and ranks them, at ${esc(lead.price)}. ` : ""}Other weather tools answer one question at a time, from ${esc(floor)}. Pay per call over x402${mpp ? " or MPP" : ""}, with no API key.</p>
    <div style="display:flex;gap:11px;flex-wrap:wrap;">${lead ? `<a class="btn btn-primary" href="${toolHref(lead.tool)}">Rank your sites</a>` : ""}<a class="btn btn-secondary" href="#tools">See the tools</a></div>
    <p style="font-size:var(--fs-sm);color:var(--muted);margin:22px 0 0;"><a href="${OPEN_METEO_SITE_URL}" rel="noopener" ${A}>Weather data by Open-Meteo.com</a> (<a href="${CC_BY_4_URL}" rel="noopener license" ${A}>CC BY 4.0</a>)</p>
  </div>
</header>
${jobs.length ? section("jobs", "Jobs an agent can run today", jobs.map(jobHtml).join("\n")) : ""}
${ways.length ? section("call", "Call them", `<div class="wx-ways">${ways.map((w) => `<div class="wx-way"><h3>${w.h}</h3><p>${w.p}</p>${codeBlock(w.code, { name: w.name, wrap: true, size: "xs", style: "margin:auto 0 0" })}</div>`).join("")}</div>
  <p class="ml-measure" style="font-size:var(--fs-md);line-height:1.6;color:var(--muted);margin:16px 0 0;">${esc(failedCallFootnote())}</p>`) : ""}
${section("tools", "The weather tools", `<div class="wx-groups">${WEATHER_GROUPS.map(groupHtml).join("")}</div>`)}
${section("limits", "What it does not do", `<ul class="ml-measure" style="margin:0;padding-left:20px;font-size:var(--fs-base);line-height:1.6;color:var(--muted);">${limits.map((l) => `<li style="margin:0 0 8px;">${l}</li>`).join("")}</ul>`)}
<section id="credit" style="max-width:1180px;margin:0 auto;padding:48px 30px 56px;"><h2 ${H2}>Data credit</h2>
  <p class="ml-measure" style="font-size:var(--fs-sm);line-height:1.6;color:var(--muted);margin:0;">${esc(OPEN_METEO_ATTRIBUTION)} ${weatherCredits(tools).map(esc).join(" ")} US alerts and ${code("weather-forecast")} read the National Weather Service. Each answer carries its own credit.</p>
</section>
${ledgerFooterCompact()}`;

  return ledgerShell({ title, description, canonical, baseUrl, activePath: WEATHER_PATH, extraCss, jsonLd: [crumbs.ld, pageLd, listLd], body });
}
