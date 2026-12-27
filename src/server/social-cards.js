// The share cards (site, section, X header and repository preview) and the
// shared answers with their operator takedown.
//
// Moved from src/server.js unchanged. Importing this module has no effect:
// the exported function runs the moved code, and src/server.js calls it at the
// line the code held (its `// @inline` marker), so every route registers, and
// every environment read happens, in the same order as before. The moved
// lines keep their indentation, so every handler keeps its source text;
// scripts read them inlined back into server.js through
// scripts/lib/server-source.js.
import express from "express";
import { createHash } from "node:crypto";
import { mountAnswerShares, removeShare } from "../answer-share.js";
import { brandMarkTile } from "../brand-mark.js";
import { decideConfig } from "../decide/config.js";
import { setOgImageVersion } from "../ledger-chrome.js";
import { socialCardText } from "../ledger-home.js";
import { ogSectionIds, sectionCardSvg } from "../og-cards.js";
import { liveRails } from "../rails.js";
import { hashMarkedStyles } from "../style-hash.js";
import { MONITOR_PRODUCTS } from "../stripe-subscriptions.js";
import { rasterizeSvg } from "../tools/render.js";

export function registerSocialCards(app, ctx) {
const { BASE_URL, BRAND, BRAND_DEFS, BRAND_FONT_STYLE, CATALOG, notFoundPage, operatorAuthed, operatorNotFound } = ctx;
// @inline-begin
// 1200×630 social card for link previews (og:image / twitter:image).
// `width`/`height` letterbox the same art onto other canvases — GitHub's
// repo social preview wants exactly 1280×640.
const cardSvg = (width = 1200, height = 630) => {
  const n = Object.keys(CATALOG).length;
  const s = Math.min(width / 1200, height / 630);
  const tx = (width - 1200 * s) / 2;
  const ty = (height - 630 * s) / 2;
  const mono = JSON.stringify(BRAND.mono);
  const display = JSON.stringify(BRAND.display);
  const { subtitle, railsTag, toolsTag } = socialCardText(n);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${BRAND_FONT_STYLE}${BRAND_DEFS}
  <rect width="${width}" height="${height}" fill="${BRAND.paper}"/>
  <g transform="translate(${tx},${ty}) scale(${s})">
  <!-- nav row: the brand mark + wordmark -->
  ${brandMarkTile(72, 64, 44, { stroke: BRAND.hairline })}
  <text x="132" y="96" font-size="30" font-weight="600" font-family=${display} letter-spacing="-0.5" fill="${BRAND.ink}">Agent402</text>
  <text x="1128" y="95" font-size="20" font-family=${mono} text-anchor="end" fill="${BRAND.faint}">agent402.tools</text>
  <!-- headline -->
  <text x="72" y="238" font-size="86" font-weight="600" font-family=${display} letter-spacing="-3.5" fill="${BRAND.ink}">Payment and trust</text>
  <text x="72" y="330" font-size="86" font-weight="600" font-family=${display} letter-spacing="-3.5" fill="${BRAND.faint}">for agentic commerce.</text>
  <text x="72" y="392" font-size="23" font-family=${display} fill="${BRAND.muted}">${subtitle}</text>
  <!-- handshake panel -->
  <rect x="72" y="430" width="1056" height="140" rx="16" fill="url(#panel)" stroke="${BRAND.hairline}" stroke-width="1.5"/>
  <text x="100" y="472" font-size="19" font-family=${mono} fill="${BRAND.faint}">$ curl agent402.tools/api/whois?domain=example.com</text>
  <text x="100" y="506" font-size="19" font-family=${mono} fill="${BRAND.amber}">HTTP/2 402  <tspan fill="${BRAND.muted}">payment-required: usdc · base · 0.001</tspan></text>
  <text x="100" y="540" font-size="19" font-family=${mono} fill="${BRAND.accent}">HTTP/2 200  <tspan fill="${BRAND.muted}">payment-response: settled · tx 0x9ec4…</tspan></text>
  <text x="1100" y="472" font-size="15" font-family=${mono} text-anchor="end" fill="${BRAND.faint}">${railsTag}</text>
  <text x="1100" y="506" font-size="15" font-family=${mono} text-anchor="end" fill="${BRAND.faint}">${liveRails().length} rails · USDC · USDG</text>
  <text x="1100" y="540" font-size="15" font-family=${mono} text-anchor="end" fill="${BRAND.faint}">${toolsTag}</text>
  </g>
</svg>`;
};
// The card URL's version (set at boot by tool count, above) also carries a
// short hash of the card itself, so a crawler refetches when its text changes
// (the card clause follows the sales switches) and not only its count. It is
// read over the card as served (its stylesheet mark stripped, src/style-hash.js),
// so every process names the same version.
setOgImageVersion(`${Object.keys(CATALOG).length}.${createHash("sha256").update(hashMarkedStyles(cardSvg()).html).digest("hex").slice(0, 8)}`);
// X (Twitter) profile header, 1500x500 - the platform's own spec. Designed for
// how X actually crops it: the avatar sits over the BOTTOM-LEFT, the sides are
// shaved on narrow viewports, and the bottom strip is covered by profile text
// on some clients. So everything that must be readable lives in the middle band
// and away from the lower left; the corners carry only texture.
const xHeaderSvg = (width = 1500, height = 500) => {
  const n = Object.keys(CATALOG).length;
  const mono = JSON.stringify(BRAND.mono);
  const display = JSON.stringify(BRAND.display);
  // LAYOUT IS DICTATED BY X'S CHROME, not by taste. The avatar is a circle that
  // hangs over the BOTTOM-LEFT (roughly x < 400, y > 330 in these coordinates)
  // and the buttons sit bottom-right, so the readable band is the top two
  // thirds. Type is sized for that band: at profile width the header renders
  // about 1160px wide, so anything under ~30px here reads as fine print.
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 1500 500">${BRAND_FONT_STYLE}${BRAND_DEFS}
  <rect width="1500" height="500" fill="${BRAND.paper}"/>
  <defs><linearGradient id="xfade" x1="0" y1="0" x2="1" y2="0">
    <stop offset="0" stop-color="${BRAND.milledA}" stop-opacity="0"/>
    <stop offset="1" stop-color="${BRAND.milledA}" stop-opacity="0.13"/>
  </linearGradient></defs>
  <rect x="760" y="0" width="740" height="500" fill="url(#xfade)"/>
  ${brandMarkTile(88, 66, 62, { stroke: BRAND.hairline })}
  <text x="170" y="115" font-size="50" font-weight="600" font-family=${display} letter-spacing="-1" fill="${BRAND.ink}">Agent402</text>
  <text x="88" y="238" font-size="80" font-weight="600" font-family=${display} letter-spacing="-3" fill="${BRAND.ink}">The web, priced per call.</text>
  <text x="88" y="292" font-size="30" font-family=${display} fill="${BRAND.muted}">${n.toLocaleString("en-US")} tools an agent can pay for and use, in one call.</text>
  <text x="88" y="336" font-size="23" font-family=${mono} fill="${BRAND.faint}">x402 · MPP · prepaid card · ${liveRails().length} chains · USDC &amp; USDG</text>
  <text x="1412" y="112" font-size="23" font-family=${mono} text-anchor="end" fill="${BRAND.faint}">agent402.tools</text>
  <text x="1412" y="238" font-size="30" font-family=${mono} text-anchor="end" fill="${BRAND.amber}">HTTP/2 402</text>
  <text x="1412" y="288" font-size="30" font-family=${mono} text-anchor="end" fill="${BRAND.accent}">HTTP/2 200</text>
</svg>`;
};
app.get("/x-header.svg", (_req, res) => res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(xHeaderSvg()));
let xHeaderPngCache = null;
app.get("/x-header.png", async (_req, res) => {
  try {
    xHeaderPngCache ??= await rasterizeSvg(xHeaderSvg(), { width: 1500, height: 500 });
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(xHeaderPngCache);
  } catch {
    res.redirect(302, "/x-header.svg");
  }
});
// Section cards (src/og-cards.js): /og/<section>.png is the og:image the shell
// derives for every section page, rendered once per process like /card.png.
// Prices in the card copy are read from the booted catalog, never typed.
const OG_SECTION_IDS = new Set(ogSectionIds());
const ogSectionCache = new Map();
const ogSectionCtx = () => ({
  BRAND, BRAND_DEFS, BRAND_FONT_STYLE,
  toolCount: Object.keys(CATALOG).length,
  railCount: liveRails().length,
  price: (slug) => { const d = Object.values(CATALOG).find((t) => t && t.slug === slug); return d && typeof d.price === "string" ? d.price : null; },
  decide: CATALOG["POST /api/decide"] ? (() => { const d = decideConfig().prices; const f = (n) => `$${Number(n).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}`; return { quick: f(d.quick), full: f(d.full) }; })() : null,
  monitorPrice: (() => { const c = Number(Object.values(MONITOR_PRODUCTS)[0]?.price); return Number.isFinite(c) && c > 0 ? `$${(c / 100).toFixed(0)}` : "$5"; })(),
});
// The decide card follows the decide page: no card for a product that is not live.
const ogSectionServed = (id) => OG_SECTION_IDS.has(id) && (id !== "decide" || Boolean(CATALOG["POST /api/decide"]));
app.get("/og/:id.svg", (req, res) => {
  const id = String(req.params.id || "");
  if (!ogSectionServed(id)) return res.status(404).type("text/plain").send("Not found");
  res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(sectionCardSvg(id, ogSectionCtx()));
});
app.get("/og/:id.png", async (req, res) => {
  const id = String(req.params.id || "");
  if (!ogSectionServed(id)) return res.status(404).type("text/plain").send("Not found");
  try {
    if (!ogSectionCache.has(id)) ogSectionCache.set(id, await rasterizeSvg(sectionCardSvg(id, ogSectionCtx()), { width: 1200, height: 630 }));
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(ogSectionCache.get(id));
  } catch {
    res.redirect(302, `/og/${id}.svg`);
  }
});
app.get("/card.svg", (_req, res) => res.type("image/svg+xml").set("Cache-Control", "public, max-age=86400").send(cardSvg()));
let cardPngCache = null;
app.get("/card.png", async (_req, res) => {
  try {
    cardPngCache ??= await rasterizeSvg(cardSvg(), { width: 1200, height: 630 });
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(cardPngCache);
  } catch {
    res.redirect(302, "/card.svg");
  }
});
// Shared answers (src/answer-share.js): the page, its card and the expiry
// sweep for web.answer calls made with share=true. The id is the bearer.
mountAnswerShares(app, {
  baseUrl: BASE_URL, notFoundPage, rasterizeSvg,
  brand: { BRAND, BRAND_DEFS, BRAND_FONT_STYLE },
  priceOf: () => CATALOG["GET /api/answer"]?.price || "",
  nameOf: () => CATALOG["GET /api/answer"]?.name || "",
});
// Operator takedown of one shared answer: its page, JSON and card answer 410
// "removed" from then on. Body {"id": "<share id>", "note": "<why>"}.
app.post("/__operator/answer-shares/delete", express.json({ limit: "8kb" }), async (req, res) => {
  if (!operatorAuthed(req)) return operatorNotFound(req, res);
  res.set("Cache-Control", "private, no-store");
  const id = String(req.body?.id || "").trim().replace(/^.*\/answers\//, "").replace(/(\.json|\/card\.(png|svg))$/, "");
  let r;
  try { r = await removeShare(id, req.body?.note); } catch { return res.status(503).json({ error: "the share store could not be written" }); }
  if (r.status === "unknown") return res.status(404).json({ ok: false, status: "unknown", note: "no shared answer has that id" });
  res.json({ ok: true, status: r.status, id });
});
// GitHub repo social preview (Settings → Social preview) wants 1280×640.
let cardGithubCache = null;
app.get("/card-1280.png", async (_req, res) => {
  try {
    cardGithubCache ??= await rasterizeSvg(cardSvg(1280, 640), { width: 1280, height: 640 });
    res.type("image/png").set("Cache-Control", "public, max-age=86400").send(cardGithubCache);
  } catch {
    res.redirect(302, "/card.svg");
  }
});
// @inline-end
return { ogSectionCache };
}
