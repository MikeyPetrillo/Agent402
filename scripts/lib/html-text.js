// Text extraction for tests that assert over rendered pages.
//
// Each strip repeats until the string stops changing, so markup that one pass
// would splice back together (`<scr<b></b>ipt>`) cannot survive it, and the
// script/style patterns match any letter case and a closing tag carrying
// whitespace or attributes (`</script >`). Entities decode `&amp;` last, so
// `&amp;lt;` reads as the literal `&lt;` the page shows, never as `<`.

/** Drop <script> and <style> elements with their contents. */
export function stripScripts(html, sep = " ") {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, sep);
    s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>/gi, sep);
  } while (s !== prev);
  return s;
}

/** Drop each named element with its contents (any letter case, a closing tag
 *  with whitespace or attributes), repeating until nothing changes; `keep(m)`
 *  may return true to leave one matched element in place. */
export function stripElements(html, tags, sep = " ", keep = () => false) {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    for (const t of tags) s = s.replace(new RegExp(`<${t}\\b[^>]*>[\\s\\S]*?<\\/${t}\\b[^>]*>`, "gi"), (m) => (keep(m) ? m : sep));
  } while (s !== prev);
  return s;
}

/** Drop the spans whose text is never markup: script, style, textarea and
 *  title elements and comments, each from its opening to its first closer
 *  (any letter case, a closing tag with whitespace or attributes, a comment
 *  closed by `-->` or `--!>`), in one alternation so whichever opens first
 *  wins, repeating until nothing changes. An opening with no closer stays. */
export function stripRawText(html, sep = "") {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>|<style\b[^>]*>[\s\S]*?<\/style\b[^>]*>|<textarea\b[^>]*>[\s\S]*?<\/textarea\b[^>]*>|<title\b[^>]*>[\s\S]*?<\/title\b[^>]*>|<!--[\s\S]*?--!?>/gi, sep);
  } while (s !== prev);
  return s;
}

/** The bodies of the page's JSON-LD blocks, as text. */
export function jsonLdBlocks(html) {
  return [...String(html ?? "").matchAll(/<script\b[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script\b[^>]*>/gi)].map((m) => m[1]);
}

/** Drop every tag, keeping the text between them. */
export function stripTags(html, sep = " ") {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    s = s.replace(/<[^>]*>/g, sep);
  } while (s !== prev);
  return s;
}

/** Drop only the inline tags (code, a, b, i, em, strong, span), so the words
 *  they wrap stay joined to the text around them. */
export function stripInlineTags(html) {
  let s = String(html ?? "");
  let prev;
  do {
    prev = s;
    s = s.replace(/<\/?(?:code|a|b|i|em|strong|span)\b[^>]*>/gi, "");
  } while (s !== prev);
  return s;
}

/** Decode the entities the page renderers emit; `&amp;` goes last. */
export function decodeEntities(s) {
  return String(s ?? "")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#47;|&#x2f;/gi, "/")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** What a reader sees: no scripts or styles, no tags, entities decoded,
 *  whitespace collapsed. */
export function pageText(html) {
  return decodeEntities(stripTags(stripScripts(html))).replace(/\s+/g, " ");
}
