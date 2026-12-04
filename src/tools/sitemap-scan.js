// Reads a sitemap's entries and the sitemaps a robots.txt names, for the sitemap,
// site-map and crawl tools.
const BLOCK_TAG = /<(\/?)(?:url|sitemap)>/gi;

/** The text of every <url> or <sitemap> element, in order, at most `max`. */
export function sitemapBlocks(xml, max = 500) {
  const s = String(xml || ""), out = [];
  let from = -1;
  for (const m of s.matchAll(BLOCK_TAG)) {
    if (!m[1]) { if (from < 0) from = m.index + m[0].length; continue; }
    if (from < 0) continue;
    out.push(s.slice(from, m.index));
    from = -1;
    if (out.length >= max) break;
  }
  return out;
}

const TEXT_OF = { loc: /<loc>([^<]*)<\/loc>/gi, lastmod: /<lastmod>([^<]*)<\/lastmod>/gi };
/** The text of every <loc> (or <lastmod>) that holds some, at most `max`. */
export function sitemapTexts(xml, tag, max = 5000) {
  const out = [];
  for (const m of String(xml || "").matchAll(TEXT_OF[tag])) {
    const t = m[1].trim();
    if (t) out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/** The sitemaps a robots.txt names, at most `max`. */
export function sitemapsDeclared(robotsText, max = 50) {
  const out = [];
  for (const m of String(robotsText || "").matchAll(/^[ \t]*sitemap[ \t]*:[ \t]*(\S+)/gim)) {
    out.push(m[1]);
    if (out.length >= max) break;
  }
  return out;
}
