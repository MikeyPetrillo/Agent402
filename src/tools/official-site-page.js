// What a candidate page says about whose site it is, and how well that matches
// the business official-site (src/tools/official-site-kit.js) was asked for.
// Pure: no fetch, no imports beyond the text passes. Every pass reads a bounded
// copy of the page once (no pattern here can backtrack over the page).
import { withoutElements, withoutNestedTags } from "../linear-text.js";
import { lowerSameLength } from "../text-fold.js";

// Bounds on what is read from one page.
const HEAD_CHARS = 512 * 1024;
const TEXT_CHARS = 200_000;
const LD_SCRIPTS_MAX = 12;
const LD_SCRIPT_CHARS = 200_000;
const LD_NODES_MAX = 200;
const FIELD_MAX = 200;

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", "#39": "'", "#x27": "'", "#8211": "-", "#8212": "-", "#038": "&" };
const decode = (s) => String(s ?? "").replace(/&(#39|#x27|#8211|#8212|#038|amp|lt|gt|quot|apos|nbsp);/g, (_m, e) => ENTITIES[e]);
const clip = (s) => { const t = decode(s).replace(/\s+/g, " ").trim(); return t.length > FIELD_MAX ? t.slice(0, FIELD_MAX) : t; };

/** Words of a name or text: lowercase, accents dropped, "&" read as "and". */
export function words(s) {
  return String(s ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/&/g, " and ").replace(/['’]/g, "").split(/[^a-z0-9]+/).filter(Boolean);
}

// Words that carry no identity of their own: a page that drops one still names
// the business ("The Seaside" and "Seaside Resort" are one name).
const FILLER = new Set(["the", "a", "an", "and", "of", "at", "by", "on", "in", "inc", "llc", "ltd", "co", "company",
  "hotel", "hotels", "resort", "resorts", "inn", "suites", "suite", "motel", "lodge", "spa", "official", "site", "website", "home"]);

/** The words of a business name that identify it (all its words when every one is filler). */
export function nameKeys(name) {
  const all = words(name);
  const keys = all.filter((w) => !FILLER.has(w));
  return [...new Set(keys.length ? keys : all)];
}

// Words a page uses to name a business of another kind than the one asked for:
// a realty company, a rental agency, a booking or travel site.
const OTHER_KINDS = [
  ["realty", ["realty", "realtor", "realtors", "real estate"]],
  ["rental agency", ["vacation rentals", "rental management", "property management", "rentals"]],
  ["booking site", ["booking", "reservations", "travel deals", "hotel deals"]],
  ["travel agency", ["travel agency"]],
];
const OTHER_TYPES = { realestateagent: "realty", travelagency: "travel agency" };

// Schema types that are a page or a part of one, never the business itself.
const PART_TYPES = new Set(["webpage", "website", "breadcrumblist", "listitem", "imageobject", "searchaction", "readaction", "sitenavigationelement", "wpheader", "wpfooter", "faqpage", "question", "answer", "offer", "aggregaterating", "review", "rating", "videoobject", "collectionpage", "itemlist", "person", "entrypoint", "contactpoint", "geocoordinates", "postaladdress", "propertyvalue", "openinghoursspecification"]);

function attr(tag, name) {
  const re = new RegExp(`\\s${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i");
  const m = re.exec(tag);
  return m ? (m[2] ?? m[3] ?? m[4] ?? "") : null;
}

function typesOf(node) {
  const t = node?.["@type"];
  return (Array.isArray(t) ? t : [t]).filter((x) => typeof x === "string").map((x) => x.toLowerCase().replace(/^.*[/#]/, ""));
}

function ldNodes(head) {
  const nodes = [];
  const lower = lowerSameLength(head);
  let at = 0;
  for (let n = 0; n < LD_SCRIPTS_MAX; n++) {
    const open = lower.indexOf("<script", at);
    if (open < 0) break;
    const gt = lower.indexOf(">", open);
    if (gt < 0) break;
    const close = lower.indexOf("</script", gt);
    if (close < 0) break;
    at = close + 8;
    if (!/application\/ld\+json/.test(lower.slice(open, gt))) { n--; continue; }
    const body = head.slice(gt + 1, close);
    if (body.length > LD_SCRIPT_CHARS) continue;
    let data;
    try { data = JSON.parse(body); } catch { continue; }
    const stack = [data];
    while (stack.length && nodes.length < LD_NODES_MAX) {
      const v = stack.pop();
      if (Array.isArray(v)) { for (const x of v.slice(0, LD_NODES_MAX)) stack.push(x); continue; }
      if (!v || typeof v !== "object") continue;
      if (v["@type"]) nodes.push(v);
      if (v["@graph"]) stack.push(v["@graph"]);
    }
  }
  return nodes;
}

function addressOf(a) {
  if (!a) return null;
  if (typeof a === "string") return { text: clip(a) };
  if (Array.isArray(a)) return addressOf(a[0]);
  if (typeof a !== "object") return null;
  const pick = (k) => (typeof a[k] === "string" ? clip(a[k]) : typeof a[k]?.name === "string" ? clip(a[k].name) : null);
  const out = { street: pick("streetAddress"), locality: pick("addressLocality"), region: pick("addressRegion"), postalCode: pick("postalCode"), country: pick("addressCountry") };
  return Object.values(out).some(Boolean) ? out : null;
}

/**
 * The page's own account of itself: its title, og:site_name, the business
 * entries of its JSON-LD (name, types, address, url, sameAs, phone), a phone
 * number in its text, and its visible text as words (bounded), for the
 * location check. Text the site's owner wrote: the caller marks it untrusted.
 */
export function readSiteIdentity(html) {
  const page = typeof html === "string" ? html : "";
  const head = page.slice(0, HEAD_CHARS);
  const lower = lowerSameLength(head);
  let title = null;
  const t0 = lower.indexOf("<title");
  if (t0 >= 0) {
    const gt = lower.indexOf(">", t0), end = lower.indexOf("</title", gt);
    if (gt >= 0 && end > gt) title = clip(withoutNestedTags(head.slice(gt + 1, Math.min(end, gt + 2000)))) || null;
  }
  let siteName = null, ogTitle = null;
  for (let at = lower.indexOf("<meta"); at >= 0 && !(siteName && ogTitle); at = lower.indexOf("<meta", at + 5)) {
    const gt = lower.indexOf(">", at);
    if (gt < 0) break;
    const tag = head.slice(at, Math.min(gt + 1, at + 2000));
    const key = (attr(tag, "property") || attr(tag, "name") || "").toLowerCase();
    if (key === "og:site_name" && !siteName) siteName = clip(attr(tag, "content")) || null;
    else if (key === "og:title" && !ogTitle) ogTitle = clip(attr(tag, "content")) || null;
  }
  const businesses = [];
  for (const node of ldNodes(head)) {
    const types = typesOf(node);
    if (!types.length || types.every((t) => PART_TYPES.has(t))) continue;
    const sameAs = (Array.isArray(node.sameAs) ? node.sameAs : [node.sameAs]).filter((u) => typeof u === "string").slice(0, 10);
    businesses.push({
      name: typeof node.name === "string" ? clip(node.name) : null,
      types,
      url: typeof node.url === "string" ? clip(node.url) : null,
      sameAs,
      address: addressOf(node.address),
      telephone: typeof node.telephone === "string" ? clip(node.telephone) : null,
    });
    if (businesses.length >= 10) break;
  }
  const visible = decode(withoutNestedTags(withoutElements(page.slice(0, HEAD_CHARS * 2), ["script", "style", "noscript", "svg", "template"])));
  const text = words(visible.slice(0, TEXT_CHARS * 2)).join(" ").slice(0, TEXT_CHARS);
  let phone = businesses.find((b) => b.telephone)?.telephone || null;
  if (!phone) {
    const tel = /href\s*=\s*["']tel:([+0-9().\s-]{7,24})["']/i.exec(head);
    const m = tel || /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/.exec(visible.slice(0, TEXT_CHARS));
    phone = m ? clip(tel ? m[1] : m[0]) : null;
  }
  return { title, siteName, ogTitle, businesses, phone, text };
}

/** The names a page gives itself, strongest first: its JSON-LD business names
 *  and og:site_name (structured), then its title and og:title. */
export function pageNames(id) {
  const structured = [...id.businesses.map((b) => b.name).filter(Boolean), id.siteName].filter(Boolean);
  const titles = [id.title, id.ogTitle].filter(Boolean);
  return { structured, titles };
}

/** How a page's names match the business asked for: "full" (every key word in
 *  one name), "partial" (at least half of them), "none"; and where. */
export function matchName(name, id, host = "") {
  const keys = nameKeys(name);
  const covered = (s) => { const set = new Set(words(s)); return keys.filter((k) => set.has(k)).length / keys.length; };
  const { structured, titles } = pageNames(id);
  const best = (list) => list.reduce((m, s) => Math.max(m, covered(s)), 0);
  const s = best(structured), t = best(titles);
  const label = String(host).toLowerCase().replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9]/g, "");
  const compact = keys.join("");
  const domain = Boolean(label) && (label.includes(compact) || keys.every((k) => label.includes(k)));
  const level = s === 1 || t === 1 ? "full" : Math.max(s, t) >= 0.5 ? "partial" : "none";
  const where = s === 1 ? "structured" : t === 1 ? "title" : null;
  return { level, where, domain, named: structured.length + titles.length > 0 };
}

/** The other kind of business a page names itself as (a realty company, a
 *  rental agency, a booking or travel site), or null: read from its JSON-LD
 *  types and its own names, never from a word the asked-for name holds. */
export function otherBusinessKind(name, id) {
  const asked = ` ${words(name).join(" ")} `;
  for (const b of id.businesses) for (const t of b.types) if (OTHER_TYPES[t] && !asked.includes(` ${OTHER_TYPES[t]} `)) return OTHER_TYPES[t];
  const { structured, titles } = pageNames(id);
  const own = ` ${[...structured, ...titles].map((s) => words(s).join(" ")).join(" | ")} `;
  for (const [kind, phrases] of OTHER_KINDS) {
    for (const p of phrases) if (own.includes(` ${p} `) && !asked.includes(` ${p} `)) return kind;
  }
  return null;
}

const US_STATES = {
  al: "alabama", ak: "alaska", az: "arizona", ar: "arkansas", ca: "california", co: "colorado", ct: "connecticut", de: "delaware",
  fl: "florida", ga: "georgia", hi: "hawaii", id: "idaho", il: "illinois", in: "indiana", ia: "iowa", ks: "kansas", ky: "kentucky",
  la: "louisiana", me: "maine", md: "maryland", ma: "massachusetts", mi: "michigan", mn: "minnesota", ms: "mississippi", mo: "missouri",
  mt: "montana", ne: "nebraska", nv: "nevada", nh: "new hampshire", nj: "new jersey", nm: "new mexico", ny: "new york",
  nc: "north carolina", nd: "north dakota", oh: "ohio", ok: "oklahoma", or: "oregon", pa: "pennsylvania", ri: "rhode island",
  sc: "south carolina", sd: "south dakota", tn: "tennessee", tx: "texas", ut: "utah", vt: "vermont", va: "virginia", wa: "washington",
  wv: "west virginia", wi: "wisconsin", wy: "wyoming", dc: "district of columbia",
};
const STATE_CODES = Object.fromEntries(Object.entries(US_STATES).map(([c, n]) => [n, c]));

/** The spellings a region is matched by: itself, and a US state's code or name. */
function regionForms(region) {
  const w = words(region).join(" ");
  if (!w) return [];
  const forms = new Set([w]);
  if (US_STATES[w]) forms.add(US_STATES[w]);
  if (STATE_CODES[w]) forms.add(STATE_CODES[w]);
  return [...forms];
}

/** Whether the page places the business where it was asked: the city (or the
 *  region) in its JSON-LD address, else in its visible text. "not_asked" when
 *  no city or region was sent. */
export function matchLocation({ city, region } = {}, id) {
  const c = words(city).join(" ");
  const regions = regionForms(region);
  if (!c && !regions.length) return { level: "not_asked", on: null };
  const addr = id.businesses.map((b) => b.address).filter(Boolean)
    .map((a) => ` ${words([a.text, a.street, a.locality, a.region, a.postalCode].filter(Boolean).join(" ")).join(" ")} `).join(" ");
  const text = ` ${id.text} `;
  const has = (hay, w) => Boolean(w) && hay.includes(` ${w} `);
  if (c && has(addr, c)) return { level: "city", on: "address" };
  if (c && has(text, c)) return { level: "city", on: "text" };
  // A region alone answers for the place only when no city was asked, or the
  // page names the region and never the city (a weaker match).
  for (const r of regions) if (has(addr, r)) return { level: "region", on: "address" };
  for (const r of regions) if (r.length > 2 && has(text, r)) return { level: "region", on: "text" };
  return { level: "none", on: null };
}
