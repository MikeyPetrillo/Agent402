// /listed - where the service is listed.
//
// A plain list of the outside directories, registries and marketplaces that
// carry an entry for this service, each row a link to our entry there and,
// where that service issues one, its badge as a picture inside that link. The
// pictures come from our own address (src/listed-badges.js), so a visitor's
// browser contacts no badge host. The rows are data
// (src/listed-places.json): an entry is added only after a GET of its address
// answered with our entry, and the page prints the day the list was read.
// The page claims nothing for any of them: a listing or a grade is that
// service's own, and the page says so once. The AWS Marketplace row is printed
// only while the site names that listing (src/aws-presence.js).
import { readFileSync } from "node:fs";
import { siteOrgRef } from "./site-org.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { awsPresence } from "./aws-presence.js";
import { OFFICIAL_PAGE_PATH } from "./official-surfaces.js";
import { createBadgeRelay } from "./listed-badges.js";

export const LISTED_PATH = "/listed";
export const LISTED_TITLE = "Where we're listed";

// The groups, in page order: a kind, its heading and one sentence of our own.
export const LISTED_GROUPS = Object.freeze([
  { kind: "registry", h: "Registries", p: `Where the connector and the packages are published. The full list of official packages is on the <a href="${OFFICIAL_PAGE_PATH}">company page</a>.` },
  { kind: "mcp-directory", h: "MCP and agent directories", p: "Directories of MCP servers and agent plugins that carry an entry for the connector or its package." },
  { kind: "payment-index", h: "Payment explorers and indexes", p: "Explorers and indexes of x402 and MPP services that carry our paid routes." },
  { kind: "marketplace", h: "Marketplaces", p: "Where the service can be bought through another company's billing." },
  { kind: "readiness-score", h: "Agent-readiness scores", p: "Outside projects that score how ready a site is for AI agents. Each uses its own method, and some sell related services. A score is not an endorsement by them or by us." },
  { kind: "launch-directory", h: "Launch directories", p: "Product directories that carry a page for the service." },
  { kind: "feed-catalog", h: "Feed catalogs", p: "Catalogs of news feeds that carry the blog's feed." },
  // A listing we have claimed as its provider. The directory's own figures
  // (endpoint counts, uptime, rank) change and are not ours to vouch for, so
  // our words repeat none, and its badge, which prints one of them, is not shown.
  { kind: "claimed-directory", h: "Claimed listings", p: "Independent directories of x402 APIs where the service is listed and the listing is claimed by us." },
  // One entry an edition: the edition's month is the end of its address, and the
  // group's sentence names the editions (listEditionsLine), which stays true
  // after the month ends. No count, rating or amount from the list is repeated
  // in our words; its badge, like every other, is that service's own picture.
  { kind: "monthly-list", h: "Monthly lists", p: "A monthly list by Agent Economy Report. It ranks the x402 services that it rates BBB or above by its own count of use by AI agents." },
]);
const KINDS = new Set(LISTED_GROUPS.map((g) => g.kind));

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** The edition a monthly-list entry links ("November 2026"), read from the
 *  year and month its address ends with; "" for any other entry. */
export function listEdition(row) {
  if (row?.kind !== "monthly-list") return "";
  const m = /-(\d{4})-(0[1-9]|1[0-2])$/.exec(String(row.url || ""));
  return m ? `${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "";
}
/** The sentence after a monthly-list group's own: the editions its entries
 *  link, as a placement that stays true ("... placed first in the November
 *  2026 edition."); "" for a group with no such entry. */
export function listEditionsLine(rows) {
  const editions = [...new Set((rows || []).map(listEdition).filter(Boolean))];
  if (!editions.length) return "";
  const named = editions.length === 1 ? editions[0] : `${editions.slice(0, -1).join(", ")} and ${editions.at(-1)}`;
  return ` <span data-list-edition>The service was placed first in the ${named} ${editions.length === 1 ? "edition" : "editions"}.</span>`;
}

let places = null;
/** The entries of the data file that are well formed: { name, url, kind, badge? }, and the day they were read. */
export function listedPlaces() {
  if (places) return places;
  const https = (u) => { try { return typeof u === "string" && new URL(u).protocol === "https:"; } catch { return false; } };
  try {
    const j = JSON.parse(readFileSync(new URL("./listed-places.json", import.meta.url), "utf8"));
    const rows = (Array.isArray(j.places) ? j.places : []).filter((p) => p && typeof p.name === "string" && p.name.length > 0 && p.name.length <= 40 && https(p.url) && KINDS.has(p.kind) && (p.badge === undefined || https(p.badge)) && (p.kind !== "monthly-list" || listEdition(p) !== ""));
    places = { read: /^\d{4}-\d{2}-\d{2}$/.test(String(j.read)) ? j.read : null, rows: rows.map((p) => ({ name: p.name, url: p.url, kind: p.kind, ...(p.badge ? { badge: p.badge } : {}) })) };
  } catch {
    places = { read: null, rows: [] };
  }
  return places;
}

/** Every row the page prints, the AWS Marketplace listing included while the site names it. */
export function listedRows(env = process.env) {
  const aws = awsPresence(env);
  return [...listedPlaces().rows, ...(aws ? [{ name: "AWS Marketplace", url: aws.listingUrl, kind: "marketplace" }] : [])];
}

/** The badges this server holds for the data file's rows. */
export const listedBadges = createBadgeRelay({ places: () => listedPlaces().rows });

export const LISTED_NOTE = "Each service runs its own checks, and we do not control what it shows. A listing, a grade or a badge is not an endorsement by that service or by us.";

export function listedPage(baseUrl, { env = process.env, badges = listedBadges } = {}) {
  const canonical = `${baseUrl}${LISTED_PATH}`;
  const title = "Where Agent402 is listed";
  const description = "The directories, registries and marketplaces that list Agent402, each linked to our entry there.";
  const { read } = listedPlaces();
  const rows = listedRows(env).map((r) => ({ ...r, picture: badges.shown(r) }));
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, [LISTED_TITLE, LISTED_PATH]]);
  const item = (r) => `<li><a class="ml-tap" href="${esc(r.url)}">${esc(r.name)}</a></li>`;
  // A row with a badge is one link: the name, then the picture (no arrow is added to a link that holds one, so it is written here).
  const badgeItem = (r) => `<li><a class="wl-badge" href="${esc(r.url)}"><span class="wl-name">${esc(r.name)}<span class="ml-out" aria-hidden="true">&#160;↗</span></span><img src="${esc(r.picture.src)}" width="${r.picture.width}" height="${r.picture.height}" alt="Agent402 badge on ${esc(r.name)}" decoding="async"></a></li>`;
  const list = (cls, rs, one) => (rs.length ? `<ul class="${cls}">${rs.map(one).join("")}</ul>` : "");
  const groups = LISTED_GROUPS.map((g) => ({ ...g, rows: rows.filter((r) => r.kind === g.kind) })).filter((g) => g.rows.length > 0);
  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <h1 class="ml-h1-display" style="max-width:var(--measure);">Where we're listed.</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3);">The directories, registries and marketplaces that list Agent402. Each name links to our entry there${read ? `, as read on <time datetime="${esc(read)}">${esc(read)}</time>` : ""}.</p>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0;">${esc(LISTED_NOTE)}${rows.some((r) => r.picture) ? " A badge's picture comes from that service, or from the image service it uses. We read it about once a day and show it unchanged." : ""}</p>
  </div>
</header>
${groups.map((g) => `
<section style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0;">
  <div class="wl-2col" style="display:grid;grid-template-columns:260px 1fr;gap:var(--sp-6);padding-bottom:var(--sp-7);border-bottom:1px solid var(--hairline);">
    <h2 style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);font-weight:700;margin:var(--sp-1) 0 0;">${esc(g.h)}</h2>
    <div>
      <p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3h);">${g.p}${listEditionsLine(g.rows)}</p>
      ${list("wl-badges", g.rows.filter((r) => r.picture), badgeItem)}${list("wl-list", g.rows.filter((r) => !r.picture), item)}
    </div>
  </div>
</section>`).join("")}
${ledgerFooterCompact()}`;
  const extraCss = `@media (max-width:900px){.wl-2col{grid-template-columns:minmax(0,1fr)!important}}
.wl-list{list-style:none;margin:0;padding:0;max-width:var(--measure);columns:2;column-gap:var(--sp-6)}
.wl-list li{font-size:var(--fs-lg);line-height:1.55;color:var(--muted);padding:var(--sp-1) 0;break-inside:avoid;overflow-wrap:anywhere}
.wl-list a,.wl-badges a{color:var(--ink)}
.wl-badges{list-style:none;margin:0;padding:0;max-width:var(--measure)}
.wl-badges+.wl-list{margin-top:var(--sp-2)}
.wl-badges li{font-size:var(--fs-lg);line-height:1.55;margin:0;padding:0}
.wl-badges a{display:grid;grid-template-columns:220px minmax(0,1fr);gap:var(--sp-1) var(--sp-4);align-items:center;min-height:40px;padding:var(--sp-1) 0;text-decoration:none}
.wl-badges .wl-name{justify-self:start;text-decoration:underline;text-underline-offset:3px;text-decoration-thickness:1px}
.wl-badges img{display:block;max-width:100%;height:auto}
@media (max-width:600px){.wl-list{columns:1}.wl-badges a{grid-template-columns:minmax(0,1fr);padding:var(--sp-2) 0}}`;
  const jsonLd = [
    crumbs.ld,
    { "@type": "WebPage", "@id": canonical, name: title, description, publisher: siteOrgRef(baseUrl) },
  ];
  return ledgerShell({ title, description, canonical, baseUrl, activePath: LISTED_PATH, extraCss, jsonLd, body });
}
