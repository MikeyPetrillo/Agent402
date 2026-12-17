// /alerts: the three alert tools on one page (a tool price change, a coin
// crossing a level, a policy field on a site changing), with the delivery
// they share: one signed POST to your https URL, checked with the secret the
// answer gives you, canceled free.
//
// Nothing here is typed that a tool decides: each row is read from the
// catalog by slug (name, route and price), so a tool that is not listed on
// this server (coin alerts while their switch is off) has no row, and the
// lifetimes, cancel paths and signature header are the stores' own constants.
// While none of the three is listed the page is null and the route answers as
// any unknown path.
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB, codeBlock } from "./ledger-chrome.js";
import { siteOrgRef } from "./site-org.js";
import { PRICE_WEBHOOK_SLUG, UNSUBSCRIBE_PATH, SIGNATURE_HEADER, DELIVERY_HEADER, RETRY_DELAYS_MS, lifetimeMs } from "./price-webhooks.js";
import { COIN_ALERT_SLUG, COIN_ALERT_DAYS } from "./coin-alert-switch.js";
import { CANCEL_PATH as COIN_ALERT_CANCEL, checkEveryMs } from "./coin-alerts.js";
import { ATTRIBUTIONS } from "./data-attribution.js";
import { POLICY_ALERT_SLUG, POLICY_ALERT_CANCEL_PATH, POLICY_ALERT_DAYS, CHECK_EVERY_MS } from "./policy-alerts.js";

export const ALERTS_PAGE_PATH = "/alerts";
export const ALERTS_PAGE_TITLE = "Alerts by webhook";

const A = 'style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);"';
const P = (html) => `<p class="ml-measure" style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-3h);">${html}</p>`;
const H2 = (id, t) => `<h2 id="${esc(id)}" style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:0 0 var(--sp-3h);color:var(--ink);">${esc(t)}</h2>`;
const code = (t) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink);">${esc(t)}</code>`;
const section = (inner) => `<section style="margin:0 0 var(--sp-8);">${inner}</section>`;

/** The alert kinds in page order; `when` and `life` are sentences built from
 *  each store's constants. */
function kinds() {
  const webhookDays = Math.round(lifetimeMs() / 86_400_000);
  const hours = Math.round(CHECK_EVERY_MS / 3_600_000);
  const coinMinutes = Math.round(checkEveryMs() / 60_000);
  return [
    { slug: COIN_ALERT_SLUG, id: "coin", when: "A coin's price crosses a level you set, up or down.", give: ["coin", "level", "url"], life: `Fires once; lasts ${COIN_ALERT_DAYS} days if the level is never crossed. The price is checked about every ${coinMinutes} minutes; a move that crosses and comes back between checks is missed. Not investment advice.`, cancel: COIN_ALERT_CANCEL },
    { slug: POLICY_ALERT_SLUG, id: "policy", when: "A policy field on a site changes: a fee, a deposit, check-in times, refund, cancellation or return terms, auto-renew terms.", give: ["site", "topics", "url"], life: `The site is read every ${hours} hours for ${POLICY_ALERT_DAYS} days, robots.txt honored.`, cancel: POLICY_ALERT_CANCEL_PATH },
    { slug: PRICE_WEBHOOK_SLUG, id: "price", when: "The list price of a tool you watch changes on this server, or the tool is retired.", give: ["url", "slugs"], life: `Lasts ${webhookDays} days; register the same url from the same wallet to renew it.`, cancel: UNSUBSCRIBE_PATH },
  ];
}

const VERIFY = `import { createHash, createHmac, timingSafeEqual } from "node:crypto";

// header: the ${SIGNATURE_HEADER} value; body: the raw request body as received.
export function verified(secret, header, body) {
  const t = /t=(\\d+)/.exec(header)?.[1], v1 = /v1=([0-9a-f]+)/.exec(header)?.[1];
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const want = createHmac("sha256", secret).update(\`\${t}.\${body}\`).digest("hex");
  // Hash both sides, then compare in constant time: equal lengths, no early exit.
  const digest = (s) => createHash("sha256").update(s).digest();
  return timingSafeEqual(digest(want), digest(v1));
}`;

/** The data credit a tool's source requires (its `attribution` key, the
 *  sentence src/data-attribution.js holds), with "Name (url)" as a link. */
function credit(def) {
  const sentence = ATTRIBUTIONS[def?.attribution];
  if (!sentence) return "";
  const html = esc(sentence).replace(/([A-Z][\w.-]*(?: [A-Z][\w.-]*)*) \((https:\/\/[^)\s]+)\)/g, (_, name, url) => `<a href="${url}" rel="noopener" ${A}>${name}</a>`);
  return `\n      <p data-alert-credit style="font-size:var(--fs-sm);line-height:1.6;color:var(--faint);margin:var(--sp-2) 0 0;">${html}</p>`;
}

const ALERT_SLUGS = () => new Set(kinds().map((k) => k.slug));
/** True while at least one alert tool is in the catalog. */
export const alertsPageOffered = (catalog = {}) => Object.values(catalog || {}).some((d) => ALERT_SLUGS().has(d?.slug));

/** The /alerts page, or null while no alert tool is listed. */
export function alertsPage(baseUrl, catalog = {}) {
  const bySlug = new Map(Object.entries(catalog || {}).map(([route, def]) => [def?.slug, { route, ...def }]));
  const rows = kinds().map((k) => ({ ...k, def: bySlug.get(k.slug) })).filter((k) => k.def);
  if (!rows.length) return null;
  const canonical = `${baseUrl}${ALERTS_PAGE_PATH}`;
  const watched = { coin: "a coin crosses a price", policy: "a site's policy changes", price: "a tool's price changes" };
  const whens = rows.map((k) => watched[k.id]);
  const description = `Get a signed POST at your own https URL when ${whens.length > 1 ? `${whens.slice(0, -1).join(", ")} or ${whens.at(-1)}` : whens[0]}. Paid once per alert, canceled free.`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Alerts", ALERTS_PAGE_PATH]]);

  const cards = rows.map((k) => `
    <div id="${esc(k.id)}" style="border:1px solid var(--hairline);background:var(--card);border-radius:var(--radius);padding:var(--sp-5);margin:0 0 var(--sp-4);">
      <h3 style="font-family:var(--font-body);font-weight:600;font-size:var(--fs-xl);margin:0 0 var(--sp-1);color:var(--ink);"><a href="/tools/${esc(k.slug)}" ${A}>${esc(k.def.name)}</a></h3>
      <p style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);font-weight:500;margin:0 0 var(--sp-2);"><span data-alert-price>${esc(k.def.price)}</span> per alert</p>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-2);">${esc(k.when)} ${esc(k.life)}</p>
      <p style="font-size:var(--fs-sm);line-height:1.6;color:var(--muted);margin:0;">${code(k.def.route)} with ${k.give.map((g) => code(g)).join(", ")}. Cancel free: ${code(`POST ${k.cancel}`)}.</p>${credit(k.def)}
    </div>`).join("");

  const body = `
<div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
  ${crumbs.nav}
  <h1 class="ml-h1-display">${esc(ALERTS_PAGE_TITLE)}</h1>
  <p class="ml-measure" style="color:var(--ink);font-size:var(--fs-lg);line-height:1.55;margin:0 0 var(--sp-7);">Make an alert with one paid call and get a signed POST at your own https URL when the thing you watch changes. One price covers the alert's whole life, and you cancel it free.</p>

  ${section(`${H2("kinds", "What you can watch")}${cards}`)}

  ${section(`${H2("delivery", "What arrives")}
    ${P(`A JSON POST to your URL, signed in ${code(SIGNATURE_HEADER)} with the secret the alert's answer gave you. A POST your receiver does not accept is tried up to ${RETRY_DELAYS_MS.length + 1} times, with the same ${code(DELIVERY_HEADER)} id, so a repeat is easy to drop; a ${code("410")} answer ends the alert. Check the signature before you act on it:`)}
    ${codeBlock(VERIFY, { label: "Node: check a delivery", name: "the signature check" })}
    ${P("Your URL must be https on a public address, with no credentials in it. Keep the secret: with the alert's id it is what cancels the alert.")}`)}

  ${section(`${H2("more", "More")}
    <ul class="ml-measure" style="margin:0;padding-left:var(--sp-5);color:var(--muted);font-size:var(--fs-base);line-height:1.8;">
      <li><a href="/how-to-pay" ${A}>How to pay</a></li>
      <li><a href="/tools" ${A}>Every tool</a></li>
      <li><a href="/start" ${A}>Start here</a></li>
    </ul>`)}
</div>
${ledgerFooterCompact()}`;
  const jsonLd = [crumbs.ld, { "@type": "WebPage", "@id": canonical, name: ALERTS_PAGE_TITLE, description, publisher: siteOrgRef(baseUrl) }];
  return ledgerShell({ title: `${ALERTS_PAGE_TITLE} - Agent402`, description, canonical, baseUrl, activePath: ALERTS_PAGE_PATH, jsonLd, body });
}
