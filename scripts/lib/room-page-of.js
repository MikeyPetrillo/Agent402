// A stand-in for page-images on hand-written room pages (scripts/fixtures/room-pages,
// scripts/fixtures/room-regression): the page's visible text with headings marked
// by #, its images with their real addresses (a lazy image's placeholder skipped
// for bv-img-url, data-src or data-lazy-src) and the facts page-images reads
// (class, inside the header or navigation), and its og:image as mainPhoto. For
// these fixtures only: shared by scripts/test-room-rows.js and
// scripts/test-room-regression.js.
// The page as page-images answers it: visible text with headings marked by #
// (form controls left out, as its reader leaves them out), and each image with
// its real address (a lazy image's base64 placeholder skipped for bv-img-url,
// data-src or data-lazy-src). A stand-in for the browser, for these fixtures only.
export function pageOf(html, url) {
  // One pass over the entities, so "&amp;lt;" reads "&lt;" and is never decoded twice.
  const ENTITY = { amp: "&", "#39": "'", quot: '"', lt: "<", gt: ">" };
  const decode = (s) => s.replace(/&(amp|#39|quot|lt|gt);/g, (_, e) => ENTITY[e]);
  // Each removal runs until the text stops changing, so a removal never leaves a new tag behind.
  const noTags = (s) => { let prev; do { prev = s; s = s.replace(/<[^>]+>/g, ""); } while (s !== prev); return s; };
  // Comments are cut by position, not by a pattern: an unclosed "<!--" drops the rest.
  const stripComments = (s) => { let out = "", i = 0; for (;;) { const a = s.indexOf("<!--", i); if (a < 0) return out + s.slice(i); out += s.slice(i, a); const b = s.indexOf("-->", a + 4); if (b < 0) return out; i = b + 3; } };
  // script, style, form, select and head blocks are cut by position too: from "<tag"
  // to the end of its "</tag ...>", or to the end of the text when it never closes.
  const stripBlocks = (s) => {
    for (const tag of ["script", "style", "form", "select", "head"]) {
      let out = "", i = 0; const low = s.toLowerCase();
      for (;;) {
        let a = low.indexOf("<" + tag, i);
        while (a >= 0 && /[a-z0-9-]/.test(low[a + tag.length + 1] || "")) a = low.indexOf("<" + tag, a + 1);
        if (a < 0) { out += s.slice(i); break; }
        out += s.slice(i, a);
        const c = low.indexOf("</" + tag, a); if (c < 0) break;
        const e = low.indexOf(">", c); if (e < 0) break;
        i = e + 1;
      }
      s = out;
    }
    return s;
  };
  let body = html, prev;
  do { prev = body; body = stripBlocks(stripComments(body)); } while (body !== prev);
  const text = decode(noTags(body
    .replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n${"#".repeat(Number(n))} ${noTags(t).trim()}\n`)
    .replace(/<\/?(?:p|div|li|ul|ol|section|details|summary|br|tr|table)\b[^>]*>/gi, "\n"))).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
  // Header and navigation spans (page-images reads them as facts.inChrome).
  const chrome = [...html.matchAll(/<(header|nav)\b[\s\S]*?<\/\1>/gi)].map((m) => [m.index, m.index + m[0].length]);
  const images = [...html.matchAll(/<img\b([^>]*)>/gi)].map(({ 0: tag, 1: a, index }) => {
    const attr = (n) => new RegExp(`\\b${n}="([^"]*)"`, "i").exec(a)?.[1] ?? null;
    const src = [attr("bv-img-url"), attr("data-src"), attr("data-lazy-src"), attr("src")].find((s) => s && !/^data:/i.test(s));
    void tag;
    return { url: new URL(src, url).href, alt: attr("alt") ? decode(attr("alt")) : null, width: Number(attr("width")) || null, height: Number(attr("height")) || null, inGallery: /gallery/i.test(attr("class") || ""), foundIn: "img",
      facts: { cls: attr("class") || "", inChrome: chrome.some(([x, y]) => index > x && index < y) } };
  });
  const og = /<meta\s+property="og:image"\s+content="([^"]+)"/i.exec(html)?.[1];
  const title = /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
  return { url, finalUrl: url, title: decode(title), ...(og ? { mainPhoto: new URL(og, url).href } : {}), text, images, notReached: [], untrustedContent: true };
}

