// Tool cards with real answers: each card on /tools and /free-tools shows the
// answer its tool gives to its own published example.
//
// The answers are made ahead of time by scripts/gen-tool-previews.js and
// committed in src/generated/tool-previews.json: a page view never calls a
// tool. A proof-of-work tool's preview is its example run on a local
// FREE_MODE server; a tool that reads the network (weather, a PDF from a URL)
// shows the answer its published example lists in the catalog instead, never
// an upstream read. scripts/test-tool-previews.js fails when a committed
// preview no longer matches its tool's example input or answer shape.
import { readFileSync } from "node:fs";
import { esc } from "./ledger-chrome.js";
import { isComputePayable } from "./pow.js";

export const TOOL_PREVIEWS_URL = new URL("./generated/tool-previews.json", import.meta.url);

// The /tools grid, in order: weather first, then QR, PDF to markdown, then
// tools whose answers draw well in a small card. Three columns, two rows.
export const CATALOG_PREVIEW_SLUGS = Object.freeze(["weather-current", "qr", "pdf-to-markdown", "aqi-calc", "sun-times", "amortization"]);
// The tools behind the /free-tools pages (src/free-tool-pages.js), and the
// quote tool whose answer the x402 tester page reads.
export const FREE_PAGE_PREVIEW_SLUGS = Object.freeze(["aqi-calc", "amortization", "json-format", "jwt-decode", "x402-quote"]);
export const PREVIEW_SLUGS = Object.freeze([...new Set([...CATALOG_PREVIEW_SLUGS, ...FREE_PAGE_PREVIEW_SLUGS])]);

/** The shape of an answer: an object's sorted keys with each value's shape,
 *  an array as the shape of its first item, anything else as its type. */
export function answerShape(v) {
  if (Array.isArray(v)) return v.length ? [answerShape(v[0])] : [];
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, answerShape(v[k])]));
  return v === null ? "null" : typeof v;
}

let cached = null;
/** The committed previews, keyed by slug ({} when the file is missing). */
export function loadToolPreviews() {
  if (cached) return cached;
  try { cached = JSON.parse(readFileSync(TOOL_PREVIEWS_URL, "utf8")).previews || {}; } catch { cached = {}; }
  return cached;
}

const fmt = (n, d = 0) => (Number.isFinite(Number(n)) ? Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : String(n ?? ""));
const hm = (iso) => (/T(\d{2}:\d{2})/.exec(String(iso || "")) || [])[1] || "";
const facts = (pairs) => `<dl class="tpv-facts">${pairs.filter((p) => p[1] !== "" && p[1] != null).map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join("")}</dl>`;
const big = (n, label) => `<p class="tpv-big"><span class="tpv-big-n">${esc(n)}</span><span class="tpv-big-l">${esc(label)}</span></p>`;
// Literal answer text (formatted JSON) in a mono box, one block per line held on its line: not a
// <pre> (a <pre> on these pages is a copyable code block) and not one wrapping block (short mono
// text that wraps reads as a split label); data-wrap="off" keeps the page's wrap passes off it.
const pre = (text) => `<div class="tpv-pre" data-wrap="off">${String(text ?? "").split("\n").map((l) => `<span class="tpv-line">${l ? esc(l) : "&#160;"}</span>`).join("")}</div>`;
// Markdown text: its paragraphs as prose, a heading line as a literal line.
const doc = (md) => String(md ?? "").split("\n").filter((l) => l.trim()).map((l) => (/^#/.test(l) ? pre(l) : `<p class="tpv-doc">${esc(l)}</p>`)).join("");

const https = (u) => (/^https:\/\/[^\s"<>]+$/.test(String(u || "")) ? String(u) : "");
const at = (lat, lon) => `${Number(lat)}, ${Number(lon)}`;
// A card's answer is a fixed example, never a reading made for the page view,
// so a card whose answer reads like a live one names its input and says so.
// A source's credit keeps its links (Open-Meteo's CC BY 4.0 asks for a link
// to the source beside its data, and one to the license).
const credit = (a) => {
  const t = String(a.attributionText || "");
  if (!t) return "";
  const src = https(a.sourceUrl), lic = https(a.licenseUrl);
  // "Weather data by Open-Meteo.com (CC BY 4.0).": the name links the source,
  // the license's name links the license.
  const m = /^(.*?)(\s*\()(CC BY[^)]*)(\)\.?)$/.exec(t);
  const name = m ? m[1] : t;
  const link = (u, s) => (u ? `<a href="${esc(u)}" rel="noopener">${esc(s)}</a>` : esc(s));
  return `<p class="tpv-note">${link(src, name)}${m ? `${esc(m[2])}${link(lic, m[3])}${esc(m[4])}` : ""}</p>`;
};

// One drawing per tool; a tool with none shows its answer as JSON. A drawer
// reads the answer and the committed record (its input and how it was made).
const DRAW = {
  "weather-current": (a, p) => {
    const c = a.current || {};
    const when = String(c.time || "").replace("T", " ");
    return big(`${fmt(c.temperature, 1)}${c.unit || ""}`, c.condition || "")
      + facts([["Feels like", `${fmt(c.feelsLike, 1)}${c.unit || ""}`], ["Humidity", `${fmt(c.humidity)}%`], ["Wind", `${fmt(c.windSpeed, 1)} ${c.windUnit || ""}`.trim()]])
      + `<p class="tpv-note">${esc(`${p.source === "published-example" ? "Published example" : "Example"}, not a live reading: ${at(a.lat ?? p.input?.lat, a.lon ?? p.input?.lon)}${when ? ` at ${when}` : ""}.`)}</p>`
      + credit(a);
  },
  "pdf-to-markdown": (a) => doc(a.markdown) + facts([["Pages", fmt(a.pages)], ["Words", fmt(a.wordCount)]]),
  "aqi-calc": (a) => {
    const dom = (a.pollutants || []).find((p) => p.pollutant === a.dominantPollutant);
    return big(fmt(a.aqi), a.category || "") + facts((a.pollutants || []).slice(0, 3).map((p) => [p.name, fmt(p.aqi)]))
      + (dom ? `<p class="tpv-note">${esc(`Set by ${dom.name}.`)}</p>` : "");
  },
  "sun-times": (a, p) => big(`${Math.floor(Number(a.dayLengthMinutes) / 60)}h ${Number(a.dayLengthMinutes) % 60}m`, "of daylight") + facts([["Sunrise", `${hm(a.sunrise)} UTC`], ["Sunset", `${hm(a.sunset)} UTC`], ["Solar noon", `${hm(a.solarNoon)} UTC`]])
    + `<p class="tpv-note">${esc(`Example: ${at(a.lat ?? p.input?.lat, a.lon ?? p.input?.lon)} on ${a.date || p.input?.date || ""}.`)}</p>`,
  amortization: (a) => big(fmt(a.payment, 2), "a payment") + facts([["Payments", fmt(a.periods)], ["Interest", fmt(a.totalInterest, 2)], ["Total paid", fmt(a.totalPaid, 2)]]),
  "json-format": (a) => pre(a.formatted),
  "jwt-decode": (a) => pre(JSON.stringify(a.payload, null, 2)) + facts([["Algorithm", a.header?.alg || ""], ["Expired", a.expired ? "Yes" : "No"]]),
  "x402-quote": (a) => {
    const o = (a.accepts || [])[0] || {};
    return big(String(a.status ?? ""), a.paymentRequired ? "Payment required" : "") + facts([["Scheme", o.scheme || ""], ["Network", o.network || ""], ["Asset", o.asset || ""]]);
  },
};

/** The preview of `slug` as HTML, or "" when none is committed. */
export function previewHtml(slug, previews = loadToolPreviews()) {
  const p = previews[slug];
  if (!p) return "";
  if (p.image && /^data:image\/(png|jpeg);base64,[A-Za-z0-9+/=]+$/.test(String(p.image.dataUrl || ""))) {
    return `<img class="tpv-img" src="${esc(p.image.dataUrl)}" width="${Number(p.image.width) || 128}" height="${Number(p.image.height) || 128}" alt="${esc(p.image.alt || "")}">`;
  }
  if (!p.answer || typeof p.answer !== "object") return "";
  const draw = DRAW[slug];
  return draw ? draw(p.answer, p) : pre(JSON.stringify(p.answer, null, 2));
}

/** One card: the answer, then the tool's name (a link) and its route and
 *  price, read from the catalog entry. `href`, `title` and `text` override the
 *  tool page link, the name and add a line (the free tool pages use them);
 *  `route: false` leaves out the route and price line. */
export function previewCardHtml(def, { href, title, text, previews, headingTag = "h3", route = true } = {}) {
  if (!def || !def.slug) return "";
  const out = previewHtml(def.slug, previews);
  if (!out) return "";
  const [method, path] = String(def.route || "").split(" ");
  const price = isComputePayable(def) ? "free" : String(def.price || "");
  return `<article class="tpv-card" data-preview="${esc(def.slug)}">
  <div class="tpv-out">${out}</div>
  <div class="tpv-meta">
    <${headingTag} class="tpv-h"><a class="ml-tap" href="${esc(href || `/tools/${def.slug}`)}">${esc(title || def.name || def.slug)}</a></${headingTag}>
    ${text ? `<p class="tpv-text">${esc(text)}</p>` : ""}
    ${route ? `<p class="tpv-route"><span>${esc(`${method} ${path}`)}</span><span class="tpv-price">${esc(price)}</span></p>` : ""}
  </div>
</article>`;
}

/** The cards for `slugs` that the catalog serves and a preview exists for. */
export function previewGridHtml(catalog, slugs, { className = "tpv-grid", previews } = {}) {
  const bySlug = new Map(Object.values(catalog || {}).filter((d) => d && d.slug).map((d) => [d.slug, d]));
  const cards = slugs.map((s) => previewCardHtml(bySlug.get(s), { previews })).filter(Boolean);
  return cards.length ? `<div class="${esc(className)}">${cards.join("\n")}</div>` : "";
}

export const TOOL_PREVIEW_CSS = `
.tpv-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--sp-4);margin:0;padding:0}
.tpv-grid-2{grid-template-columns:repeat(2,minmax(0,1fr))}
.tpv-grid-2>.tpv-card:last-child:nth-child(odd){grid-column:1 / -1}
.tpv-card{display:flex;flex-direction:column;min-width:0;background:var(--card);border:1px solid var(--hairline);border-radius:var(--radius);overflow:hidden}
.tpv-out{flex:1 1 auto;min-height:176px;padding:var(--sp-4) var(--sp-4h);background:var(--card-zebra);border-bottom:1px solid var(--hairline);min-width:0}
.tpv-meta{padding:var(--sp-3h) var(--sp-4h) var(--sp-4)}
.tpv-h{font-size:var(--fs-lg);font-weight:600;line-height:1.25;margin:0 0 var(--sp-1)}
.tpv-h a{color:var(--ink);text-decoration:underline;text-decoration-color:var(--control);text-underline-offset:3px}
.tpv-h a:hover{text-decoration-color:var(--accent)}
.tpv-text{font-size:var(--fs-base);line-height:1.55;color:var(--muted);margin:0 0 var(--sp-2)}
.tpv-route{display:flex;flex-wrap:wrap;justify-content:space-between;gap:var(--sp-1) var(--sp-3);margin:0;font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint)}
.tpv-route span{white-space:nowrap}
.tpv-price{color:var(--muted)}
.tpv-big{display:flex;flex-wrap:wrap;align-items:baseline;gap:var(--sp-1) var(--sp-3);margin:0 0 var(--sp-3)}
.tpv-big-n{font-family:var(--font-mono);font-size:var(--fs-3xl);line-height:1;color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.tpv-big-l{font-size:var(--fs-base);font-weight:600;color:var(--ink)}
.tpv-facts{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:var(--sp-2);margin:0;padding:0}
.tpv-facts>div{min-width:0}
.tpv-facts dt{font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);margin:0 0 var(--sp-1);white-space:nowrap}
.tpv-facts dd{margin:0;font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);font-variant-numeric:tabular-nums;white-space:nowrap}
.tpv-pre{margin:0 0 var(--sp-3);font-family:var(--font-mono);font-size:var(--fs-xs);line-height:1.55;color:var(--ink)}
.tpv-line{display:block;white-space:pre}
.tpv-doc{margin:0 0 var(--sp-2);font-size:var(--fs-sm);line-height:1.55;color:var(--ink)}
.tpv-pre:last-child{margin-bottom:0}
.tpv-note{font-size:var(--fs-xs);line-height:1.4;color:var(--faint);margin:var(--sp-3) 0 0}
.tpv-note+.tpv-note{margin-top:var(--sp-1)}
.tpv-note a{color:inherit;text-decoration:underline;text-underline-offset:2px}
.tpv-img{display:block;width:128px;height:128px;margin:0 auto;border-radius:var(--radius);background:var(--card);image-rendering:pixelated}
@media (max-width:1199px){.tpv-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.tpv-grid>.tpv-card:last-child:nth-child(odd){grid-column:1 / -1}}
@media (max-width:600px){.tpv-grid,.tpv-grid-2{grid-template-columns:minmax(0,1fr)}.tpv-out{min-height:0}}
`;
