// page-images: every image one public page shows, its sliders and lightbox
// galleries included. The page is loaded in the shared headless Chromium
// (render.js: admission, public-address guard, byte budget), robots.txt is
// read first, and the answer holds addresses, sizes, positions and alt text
// only: no image byte is stored or returned.
//
// The reader runs in an ISOLATED WORLD of the page (its own JavaScript
// globals over the same DOM), so a page that rewrites Array or JSON cannot
// change what is read. Everything it does is bounded (PAGE_IMAGES_LIMITS): a
// gallery that never ends, a page that stops answering or a page that streams
// images stops the read, and `notReached` says what was left out.
//
// CLICKS. A slider's "next" control and a "view photos" button are clicked,
// never a form control and never a link to another page. While clicking, the
// page may not navigate and may send no request but GET and HEAD, so a click
// cannot submit, book or change anything.
import { withPublicPage } from "./render.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { partialFields } from "../partial-answer.js";
import { responseOn } from "../response-events.js";
import { judgePhotos, allowHostsInput, statusOfAnswer, statusOfLoadError, retryAfterSeconds, challengeCheck, challengeByHeaders } from "../page-status.js";
import { POLITE, politeTurnFor, noteRefusal, hostOfUrl } from "./polite-hosts.js";

const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

export const PAGE_IMAGES_SLUG = "page-images";
export const PAGE_IMAGES_LIMITS = Object.freeze({
  navTimeoutMs: 12_000,
  readMs: 14_000, // scrolling, clicks and the read, after the load
  stepMs: 3_000, // one script turn inside the page
  settleMs: 600,
  clickWaitMs: 250,
  maxClicks: 40,
  idleClicks: 3, // clicks in a row that showed no new image: that gallery is done
  maxControls: 8,
  softBytes: 30 * 1024 * 1024, // past it no further image is downloaded
  maxFound: 400,
  maxImages: 200,
  maxUrlChars: 2_000,
  maxTextChars: 40_000,
  maxElements: 6_000,
});

/** Runs inside the page's isolated world, once: installs `globalThis.__a402`. */
function pageReader(L) {
  const found = new Map();
  const state = { full: false, skipped: 0, frames: 0 };
  const IMG = /\.(?:jpe?g|png|webp|avif|gif)(?:[?#]|$)/i;
  // Image addresses written in a text (JSON escapes its slashes), one pass over it.
  const imagesIn = (text, max = 200) => {
    const out = [];
    for (const m of text.replaceAll("\\/", "/").matchAll(/https?:\/\/[^\s"'<>()\\]{1,1000}/gi)) {
      const end = IMG_END.exec(m[0]);
      if (end && out.push(m[0].slice(0, end.index + end[0].length)) >= max) break;
    }
    return out;
  };
  const IMG_END = /\.(?:jpe?g|png|webp|avif|gif)(?![a-z0-9])/i;
  const GALLERY = "[class*=gallery i],[class*=slider i],[class*=slick i],[class*=swiper i],[class*=carousel i],[class*=lightbox i],[class*=fancybox i],[class*=splide i],[class*=flickity i],[id*=gallery i],[id*=carousel i]";
  const abs = (u) => {
    try {
      const x = new URL(String(u).trim().slice(0, L.maxUrlChars + 1), document.baseURI);
      if (x.protocol !== "http:" && x.protocol !== "https:") return null;
      x.hash = "";
      if (x.href.length > L.maxUrlChars) { state.skipped++; return null; }
      return x.href;
    } catch { return null; }
  };
  const fromSrcset = (v) => String(v || "").slice(0, 20_000).split(/,\s+/).map((part) => {
    const [u, d] = part.trim().split(/\s+/);
    const n = parseFloat(d);
    return { url: u ? abs(u) : null, width: /w$/.test(d || "") && n > 0 ? n : null, density: /x$/.test(d || "") ? n : 0 };
  }).filter((c) => c.url);
  // A lazy loader's placeholder can carry the real address, plain or base64.
  const fromPlaceholder = (src) => {
    if (!/^data:image\/svg/i.test(src)) return [];
    let text = "";
    try { const i = src.indexOf(","); const body = src.slice(i + 1, i + 8_000); text = /;base64/i.test(src.slice(0, i)) ? atob(body) : decodeURIComponent(body); } catch { return []; }
    const out = imagesIn(text, 4);
    for (const t of text.match(/aHR0c[A-Za-z0-9+/=]{10,2000}/g) || []) { try { const u = atob(t); if (IMG.test(u)) out.push(u); } catch { /* not base64 */ } }
    return out.slice(0, 4).map(abs).filter(Boolean);
  };
  // What the photo judgment reads (src/page-status.js judgePhotos): decoded
  // and declared sizes, class and id, and whether it sits in the page's header
  // or navigation. Kept beside the row, never answered.
  const CHROME = "header,nav,[role=banner],[role=navigation]";
  const factsOf = (el, extra = {}) => ({ cls: `${el.getAttribute("class") || ""} ${el.id || ""}`.slice(0, 200), inChrome: !!el.closest(CHROME), ...extra });
  const add = (url, row) => {
    if (!url) return;
    const had = found.get(url);
    if (had) {
      for (const k of ["alt", "width", "height", "position"]) if (had[k] == null && row[k] != null) had[k] = row[k];
      had.inGallery ||= row.inGallery;
      // One copy outside the header and navigation is a picture of the page.
      if (row.facts && had.facts) had.facts.inChrome = had.facts.inChrome && row.facts.inChrome;
      return;
    }
    if (found.size >= L.maxFound) { state.full = true; return; }
    found.set(url, { url, alt: null, width: null, height: null, position: null, inGallery: false, ...row });
  };
  const place = (el) => {
    const r = el.getBoundingClientRect();
    return r.width || r.height ? { x: Math.round(r.x + scrollX), y: Math.round(r.y + scrollY), width: Math.round(r.width), height: Math.round(r.height) } : null;
  };
  const altOf = (el) => (el.getAttribute("alt") || el.getAttribute("aria-label") || el.closest("figure")?.querySelector("figcaption")?.textContent || el.getAttribute("title") || "").trim().slice(0, 300) || null;
  // A lazy loader's own names for the real address (read whatever the value
  // looks like); any other data-* attribute counts when its value is an image
  // address, and, while src is only a placeholder, any attribute at all (a
  // loader's custom name, such as bv-img-url) holding an absolute one.
  const LAZY = /^(?:data-(?:src|lazy-src|lazy|original|original-src|full-src|large-src|hi-?res|zoom-src|img|image|bg)|bv-img-url)$/i;
  const PLAIN = /^(?:src|srcset|sizes|alt|title|class|id|style|width|height|loading|decoding|fetchpriority|crossorigin|referrerpolicy|usemap|ismap|role|aria-[\w-]+)$/i;
  const readImg = (img) => {
    const cands = [];
    const raw = img.getAttribute("src") || "";
    const src = img.currentSrc || img.src || "";
    const nat = img.naturalWidth || null;
    // A 1 or 2 pixel src, or one named as a stand-in, holds the place of the
    // real address a lazy loader keeps in another attribute. The name is read
    // from the address's last segment (before any query), in one pass.
    const lastSeg = raw.split(/[?#]/, 1)[0].split("/").pop();
    const standIn = /\.(?:gif|png|svg)$/i.test(lastSeg) && /(?:^|[_.-])(?:blank|spacer|placeholder|lazy|loading|transparent|pixel)/i.test(lastSeg);
    const placeholder = /^data:/i.test(src) || !raw.trim() || (nat && nat <= 2) || standIn;
    if (!placeholder) cands.push({ url: abs(src), width: nat, density: 0.5 });
    cands.push(...fromSrcset(img.getAttribute("srcset")));
    for (const s of img.closest("picture")?.querySelectorAll("source[srcset]") || []) cands.push(...fromSrcset(s.getAttribute("srcset")));
    for (const { name, value } of [...img.attributes].slice(0, 60)) {
      if (value.length > 20_000 || PLAIN.test(name)) continue;
      const v = value.trim();
      if (/srcset/i.test(name)) { if (/^data-/i.test(name)) cands.push(...fromSrcset(value)); continue; }
      if (/[{[\s]/.test(v) || /^data:/i.test(v)) continue;
      if (LAZY.test(name) && v) cands.push({ url: abs(v), width: null, density: 1 });
      else if (/^data-/i.test(name) ? IMG.test(v) : placeholder && /^https?:\/\//i.test(v) && IMG.test(v)) cands.push({ url: abs(v), width: null, density: 1 });
    }
    for (const url of fromPlaceholder(src)) cands.push({ url, width: nat, density: 1 });
    // The page's own link to the full-size picture.
    const link = img.closest("a[href]");
    if (link && IMG.test(link.getAttribute("href"))) cands.push({ url: abs(link.href), width: null, density: 99 });
    let ok = cands.filter((c) => c.url);
    // Nothing behind the stand-in: the src itself is listed, so a tracking
    // pixel is named among the skipped images, never dropped unsaid.
    if (!ok.length && raw.trim() && !/^data:/i.test(src) && abs(src)) ok = [{ url: abs(src), width: nat, density: 0.5 }];
    if (!ok.length) return;
    const best = ok.reduce((a, b) => ((b.density >= 99) !== (a.density >= 99) ? (b.density >= 99 ? b : a) : (b.width || 0) !== (a.width || 0) ? ((b.width || 0) > (a.width || 0) ? b : a) : b.density > a.density ? b : a));
    const declared = parseInt(img.getAttribute("width"), 10);
    const own = best.url === abs(src);
    // A stand-in pixel's size says nothing of the picture behind it.
    const natUse = nat && nat <= 2 && !own ? null : nat;
    const width = best.width || (best.density < 99 && (natUse || (declared > 0 ? declared : null))) || null;
    const ratio = natUse && img.naturalHeight ? img.naturalHeight / natUse : null;
    const declaredH = parseInt(img.getAttribute("height"), 10);
    // Decoded sizes describe the copy the browser shows.
    const facts = factsOf(img, own ? { naturalWidth: nat, naturalHeight: img.naturalHeight || null, declaredWidth: declared > 0 ? declared : null, declaredHeight: declaredH > 0 ? declaredH : null } : {});
    add(best.url, { alt: altOf(img), width, height: width && ratio ? Math.round(width * ratio) : null, position: place(img), inGallery: !!img.closest(GALLERY), from: "img", facts });
  };
  const roots = () => {
    const out = [document];
    for (let i = 0; i < out.length && out.length < 50; i++) for (const el of [...out[i].querySelectorAll("*")].slice(0, L.maxElements)) if (el.shadowRoot && out.length < 50) out.push(el.shadowRoot);
    return out;
  };
  const scan = (deep) => {
    for (const root of deep ? roots() : [document]) {
      for (const img of [...root.querySelectorAll("img")].slice(0, 2_000)) readImg(img);
      if (!deep) continue;
      for (const el of [...root.querySelectorAll("*")].slice(0, L.maxElements)) {
        const bg = getComputedStyle(el).backgroundImage;
        if (bg && bg !== "none") for (const m of bg.slice(0, 8_000).matchAll(/url\(["']?([^"'()]{4,2000})["']?\)/g)) if (!/^data:/i.test(m[1])) add(abs(m[1]), { alt: altOf(el), position: place(el), inGallery: !!el.closest(GALLERY), from: "background", facts: factsOf(el) });
        if (el.tagName === "A" && IMG.test(el.getAttribute("href") || "") && !el.querySelector("img")) add(abs(el.href), { alt: (el.getAttribute("title") || el.textContent || "").trim().slice(0, 300) || null, position: place(el), inGallery: true, from: "link", facts: factsOf(el) });
        // A gallery's own list, kept in an attribute as JSON.
        if (el.tagName !== "IMG") for (const { name, value } of [...el.attributes].slice(0, 60)) {
          if (!/^data-/i.test(name) || value.length < 12 || value.length > 200_000) continue;
          for (const u of imagesIn(value)) add(abs(u), { inGallery: !!el.closest(GALLERY), from: "data", facts: factsOf(el) });
        }
      }
      for (const s of [...root.querySelectorAll('script[type*="json"]')].slice(0, 40)) for (const u of imagesIn(s.textContent.slice(0, 1_000_000))) add(abs(u), { from: "json" });
    }
    state.frames = document.querySelectorAll("iframe[src]").length;
    return found.size;
  };
  const safe = (el) => {
    if (el.closest("form") || el.disabled || !el.checkVisibility?.()) return false;
    const a = el.closest("a[href]");
    if (a && !/^\s*(?:#|javascript:|$)/i.test(a.getAttribute("href"))) return false;
    return !/^(?:input|select|textarea|option)$/i.test(el.tagName);
  };
  const label = (el) => `${el.getAttribute("class") || ""} ${el.getAttribute("aria-label") || ""} ${el.getAttribute("title") || ""} ${el.id || ""}`.slice(0, 400);
  const short = (el) => (el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 60);
  const OPEN = /(?:\b(?:view|see|show|open|all|more)\b.{0,20}\b(?:photos?|images?|pictures?|gallery)\b|\b\d{1,4} ?\+? ?(?:photos|images|pictures)\b)/i;
  const NEXT = /(?:^|[\s_-])next(?:$|[\s_-])|slick-next|swiper-button-next|arrow[-_ ]?right|chevron-right|splide__arrow--next/i;
  const PAGING = /pagination|page-numbers|month|calendar|date|step|review|testimonial/i;
  const controls = (kind) => [...document.querySelectorAll("button,[role=button],a,[class*=next i],[class*=arrow i]")].slice(0, 4_000)
    .filter((el) => (kind === "open" ? OPEN.test(`${short(el)} ${el.getAttribute("aria-label") || ""}`) : NEXT.test(label(el)) && !PAGING.test(label(el))) && safe(el)).slice(0, L.maxControls);
  let held = [];
  globalThis.__a402 = {
    scan,
    list: (kind) => { held = controls(kind); return held.length; },
    click: (i) => { const el = held[i]; if (!el?.isConnected || !safe(el)) return -1; el.click(); return scan(false); },
    scroll: (k) => { const h = Math.min(document.documentElement.scrollHeight, 40_000); scrollTo(0, (h * k) / 8); return h; },
    // Visible text in document order, headings marked, the page's own chrome left out.
    text: () => {
      const SKIP = "script,style,noscript,template,nav,header,footer,form,select,iframe,svg,[role=dialog],[aria-modal=true],[role=navigation],[class*=cookie i],[id*=cookie i]";
      const FOLD = "details,[role=tabpanel],[class*=accordion i],[class*=collapse i]";
      const BLOCK = /^(?:P|DIV|LI|UL|OL|SECTION|ARTICLE|MAIN|TR|TABLE|DL|DT|DD|BR|H[1-6]|FIGURE|BLOCKQUOTE)$/;
      let out = "", n = 0;
      const walk = (node) => {
        for (const c of node.childNodes) {
          if (out.length > L.maxTextChars || n++ > 60_000) return;
          if (c.nodeType === 3) { out += c.data.slice(0, 4_000).replace(/\s+/g, " "); continue; }
          if (c.nodeType !== 1 || (c.matches(SKIP) && !c.querySelector("h1"))) continue;
          if (!c.checkVisibility?.() && !c.closest(FOLD)) continue;
          const h = /^H([1-6])$/.exec(c.tagName);
          if (BLOCK.test(c.tagName)) out += "\n";
          if (h) { out += `${"#".repeat(Number(h[1]))} ${(c.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300)}\n`; continue; }
          walk(c);
          if (BLOCK.test(c.tagName)) out += "\n";
        }
      };
      if (document.body) walk(document.body);
      return out.replace(/[ \t]+/g, " ").replace(/ ?\n[ \n]*/g, "\n").trim();
    },
    // The page's own main picture (og:image): judged as a photo, never a logo.
    dump: () => ({ title: document.title.slice(0, 300), mainPhoto: (() => { const c = (document.querySelector('meta[property="og:image" i],meta[name="og:image" i]')?.getAttribute("content") || "").trim(); return c ? abs(c) : null; })(), images: [...found.values()], ...state }),
  };
  return true;
}

/** { call(expression) } over an isolated world of the page's main frame. */
async function isolatedWorld(cdp, L) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "a402-reader" });
  return async (expression) => {
    let timer = null;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the page stopped answering")), L.stepMs + 1_000); });
    try {
      const r = await Promise.race([cdp.send("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, timeout: L.stepMs }), late]);
      if (r.exceptionDetails) throw new Error("the page could not be read");
      return r.result?.value;
    } finally { clearTimeout(timer); }
  };
}

// A resized copy the publishing tool wrote beside the original ("-300x156").
const familyOf = (url) => url.replace(/-(\d{2,4})x(\d{2,4})(?=\.[a-z]{3,4}(?:\?|$))/i, "");
const sizeIn = (url) => { const m = /-(\d{2,4})x(\d{2,4})(?=\.[a-z]{3,4}(?:\?|$))/i.exec(url); return m ? [Number(m[1]), Number(m[2])] : [null, null]; };

/** The reader's rows as the answer lists them: one row per picture (its
 *  largest copy), narrower than `minWidth` left out. Pure. */
export function shapeImages(rows, { minWidth = 0, limits = PAGE_IMAGES_LIMITS, withFacts = false } = {}) {
  const byFamily = new Map();
  for (const r of rows) {
    if (!r || typeof r.url !== "string" || !/^https?:\/\//.test(r.url)) continue;
    const [w, h] = sizeIn(r.url);
    const row = { url: r.url, alt: r.alt || null, width: r.width || w, height: r.height || h, position: r.position || null, inGallery: r.inGallery === true, foundIn: r.from || "img" };
    if (withFacts) row.facts = r.facts && typeof r.facts === "object" ? r.facts : {};
    const key = familyOf(r.url);
    const had = byFamily.get(key);
    if (!had) { byFamily.set(key, row); continue; }
    const bigger = r.url === key || (had.url !== key && (row.width || 0) > (had.width || 0));
    const [keep, other] = bigger ? [row, had] : [had, row];
    byFamily.set(key, { ...keep, alt: keep.alt || other.alt, position: keep.position || other.position, width: keep.width || (keep.url === key ? null : other.width), inGallery: keep.inGallery || other.inGallery,
      ...(withFacts ? { facts: { ...keep.facts, inChrome: keep.facts.inChrome === true && other.facts.inChrome === true } } : {}) });
  }
  const all = [...byFamily.values()].filter((r) => !(minWidth > 0 && r.width && r.width < minWidth));
  // Page order; what has no place on the page comes last.
  all.sort((a, b) => (a.position ? a.position.y : Infinity) - (b.position ? b.position.y : Infinity) || 0);
  return { images: all.slice(0, limits.maxImages), matched: all.length };
}

export const SKIPPED_MAX = 100;
/** The page's photos from the reader's rows: resized copies folded, then each
 *  image judged (src/page-status.js judgePhotos), at most maxImages kept and
 *  SKIPPED_MAX of the left-out ones named with their reason. Pure. */
export function photoRows(rows, { minWidth = 0, pageUrls = [], allowHosts = [], mainPhoto = null, limits = PAGE_IMAGES_LIMITS } = {}) {
  const { images: all } = shapeImages(rows, { limits: { maxImages: Infinity }, withFacts: true });
  const { kept, skipped, cdnHosts } = judgePhotos(all, { pageUrls, minWidth, allowHosts, mainPhoto });
  const strip = ({ facts: _facts, ...row }) => row;
  return {
    images: kept.slice(0, limits.maxImages).map(strip), matched: kept.length,
    skipped: skipped.slice(0, SKIPPED_MAX), skippedPartial: partialFields(skipped.length, Math.min(skipped.length, SKIPPED_MAX)),
    cdnHosts,
  };
}

/** Validate the input. Pure. */
export function pageImagesInput(input = {}) {
  const url = typeof input?.url === "string" ? input.url.trim() : "";
  if (!/^https?:\/\//i.test(url)) throw bad('"url" must be a public http(s) page URL');
  const w = input.minWidth === undefined || input.minWidth === null || input.minWidth === "" ? 0 : Number(input.minWidth);
  if (!Number.isInteger(w) || w < 0 || w > 10_000) throw bad('"minWidth" must be a whole number of pixels from 0 to 10000');
  const t = input.includeText, p = input.polite;
  return { url, minWidth: w, includeText: t === true || t === "true", allowHosts: allowHostsInput(input.allowHosts), polite: p === true || p === "true" };
}

/** Whether a page load is a bot check: the page's own check (`shown`, read
 *  in the page) or a challenge its navigation's headers declare (`headers`, a
 *  lower-cased record), by the one header rule the fetch helper reads too
 *  (src/page-status.js challengeByHeaders). Pure; the test calls it. */
export function loadChallenged({ shown = false, headers = null } = {}) {
  return shown === true || challengeByHeaders((n) => (headers && typeof headers === "object" ? headers[n] : undefined));
}

/** An error with the page's status word, when one can be named. */
function withPageStatus(err) {
  if (err && typeof err === "object" && !err.pageStatus) { const ps = statusOfLoadError(err); if (ps) err.pageStatus = ps; }
  return err;
}

/** Read one page. `limits` is a test seam. */
export async function readPageImages(input, { signal, limits = PAGE_IMAGES_LIMITS } = {}) {
  const L = { ...PAGE_IMAGES_LIMITS, ...limits };
  const { url, minWidth, includeText, allowHosts, polite } = pageImagesInput(input);
  try { await assertRobotsAllow(url); } catch (e) { throw withPageStatus(e); }
  if (polite) await politeTurnFor(url, signal);
  let bytes = 0, locked = false, clicking = false, status = null, retryAfter = null, navHeaders = null, heldImages = 0, refused = 0;
  try {
    return await withPublicPage(url, async (page, { cdp }) => {
      if (!cdp) throw bad("Browser unavailable", 503);
      // A bot check answers 200, 403 or 503 alike: read before the status decides.
      let run = null, challenge = false;
      try { run = await isolatedWorld(cdp, L); challenge = (await run(challengeCheck())) === true; } catch { /* a page that cannot be asked is judged by its status */ }
      // A challenge the navigation's own headers declare counts whatever the page shows.
      challenge = loadChallenged({ shown: challenge, headers: navHeaders });
      const pageStatus = statusOfAnswer(status, { challenge, retryAfter });
      if (pageStatus !== "ok") {
        // A host-wide stop is written on the host whose own answer refused
        // (the page the load ended on), never on a host that only redirected there.
        noteRefusal([hostOfUrl(page.url()) || hostOfUrl(url)], pageStatus, status, retryAfter, { challenge, polite, urls: [url, page.url()] });
        const why = challenge ? "The page is a bot check" : `The page answered HTTP ${status}`;
        // The page that refused is the one the load ended on (after any
        // redirect), named so a record of refusing sites blames its domain.
        let refusedUrl = null;
        try { refusedUrl = String(page.url() || "") || null; } catch { refusedUrl = null; }
        throw bad(`${why}, so it was not read (${pageStatus})`, 422, { upstreamStatus: status, attribution: "upstream", pageStatus, ...(refusedUrl ? { refusedUrl } : {}), ...(retryAfter != null ? { retryAfter } : {}), ...(challenge ? { hint: "bot-challenge" } : {}) });
      }
      // The page the load ended on is the one read: its own robots.txt decides too.
      const finalUrl = page.url();
      if (finalUrl !== url) await assertRobotsAllow(finalUrl);
      locked = true;
      const until = Date.now() + L.readMs;
      const left = () => until - Date.now();
      const notReached = [];
      run ||= await isolatedWorld(cdp, L);
      const gallery = { controls: 0, clicks: 0, stopped: "none found" };
      let text = null, got = null;
      try {
        await run(`(${pageReader})(${JSON.stringify(L)})`);
        for (let k = 1; k <= 8 && left() > L.readMs / 2; k++) { await run(`__a402.scroll(${k})`); await page.waitForTimeout(120); }
        await run("__a402.scroll(0)");
        await page.waitForTimeout(L.settleMs);
        let n = await run("__a402.scan(true)");
        clicking = true;
        for (const kind of ["open", "next"]) {
          const count = (await run(`__a402.list("${kind}")`)) || 0;
          gallery.controls += count;
          for (let i = 0; i < count && gallery.stopped !== "limit"; i++) {
            for (let idle = 0; idle < (kind === "open" ? 1 : L.idleClicks);) {
              if (gallery.clicks >= L.maxClicks || left() < L.stepMs || n >= L.maxFound) { gallery.stopped = "limit"; break; }
              if ((await run(`__a402.click(${i})`)) === -1) break;
              gallery.clicks++;
              await page.waitForTimeout(L.clickWaitMs);
              const now = await run("__a402.scan(false)");
              if (now > n) { n = now; idle = 0; if (kind === "open") break; } else idle++;
            }
          }
        }
        clicking = false;
        if (gallery.controls && gallery.stopped !== "limit") gallery.stopped = "no new images";
        if (gallery.stopped === "limit") notReached.push(`Gallery images past ${gallery.clicks} clicks: the read stopped at its limit`);
        await run("__a402.scan(true)");
      } catch (e) {
        notReached.push(`The read ended early: ${/stopped answering/.test(e?.message) ? "the page stopped answering" : "the page changed or could not be read further"}`);
      }
      try {
        if (includeText) text = String((await run("__a402.text()")) ?? "");
        got = await run("__a402.dump()");
      } catch { got = null; }
      if (!got || !Array.isArray(got.images)) throw bad("The page stopped answering before its images could be read", 504, { attribution: "upstream" });
      const mainPhoto = typeof got.mainPhoto === "string" && /^https?:\/\//.test(got.mainPhoto) ? got.mainPhoto.slice(0, L.maxUrlChars) : null;
      const { images, matched, skipped, skippedPartial, cdnHosts } = photoRows(got.images, { minWidth, pageUrls: [url, finalUrl], allowHosts, mainPhoto, limits: L });
      if (got.full || matched > images.length) notReached.push(`Images past the first ${images.length}`);
      if (got.skipped) notReached.push(`${got.skipped} image address(es) longer than ${L.maxUrlChars} characters`);
      if (got.frames) notReached.push(`${got.frames} embedded frame(s): another page inside this one is not read`);
      if (heldImages) notReached.push(`The size of ${heldImages} image(s) not downloaded past ${Math.round(L.softBytes / 1048576)} MB`);
      if (refused) notReached.push(`What ${refused} request(s) to this site would have added: a click may only read, never send`);
      return {
        url, finalUrl, title: String(got.title || "") || null, pageStatus: "ok",
        ...(mainPhoto ? { mainPhoto } : {}),
        images, imagesPartial: partialFields(matched, images.length),
        skipped, skippedPartial, cdnHosts,
        gallery, notReached, complete: notReached.length === 0,
        ...(includeText ? { text: text ?? "" } : {}),
        untrustedContent: true,
      };
    }, {
      signal, waitUntil: "load", navTimeoutMs: L.navTimeoutMs,
      beforeGoto: async ({ page, cdp }) => {
        page.on("response", (r) => { try { if (r.request().isNavigationRequest() && r.frame() === page.mainFrame()) { status = r.status(); navHeaders = r.headers(); retryAfter = retryAfterSeconds(navHeaders["retry-after"]); } } catch { /* frame gone */ } });
        cdp?.on("Network.dataReceived", (e) => { bytes += e.encodedDataLength || e.dataLength || 0; });
        // Falls through to the context's public-address check.
        await page.route("**/*", (route) => {
          const r = route.request();
          const type = r.resourceType();
          if (type === "media") return route.abort("blockedbyclient");
          if (type === "image" && bytes > L.softBytes) { heldImages++; return route.abort("blockedbyclient"); }
          if (locked && (!/^(?:GET|HEAD)$/.test(r.method()) || (r.isNavigationRequest() && r.frame() === page.mainFrame()))) {
            // A visitor counter's own posts are refused too and change nothing here.
            if (clicking && /^(?:xhr|fetch|document)$/.test(type) && new URL(r.url()).host === new URL(page.url()).host) refused++;
            // A refused navigation answered "no content" leaves the page in place; an abort would replace it with an error page.
            return type === "document" ? route.fulfill({ status: 204 }) : route.abort("blockedbyclient");
          }
          return route.fallback();
        });
      },
    });
  } catch (err) {
    if (err?.statusCode) throw withPageStatus(err);
    const pageStatus = statusOfLoadError(err);
    throw bad(`page could not be loaded: ${String(err?.message || err).slice(0, 200)}`, pageStatus === "timeout" ? 504 : 502, { attribution: "upstream", ...(pageStatus ? { pageStatus } : {}) });
  }
}


const L0 = PAGE_IMAGES_LIMITS;
export const PAGE_IMAGES_TOOL = {
  route: "POST /api/page-images", name: "Page images (galleries included)", slug: PAGE_IMAGES_SLUG, category: "web", price: "$0.01",
  aliases: ["image-urls", "extract-images", "gallery-images", "page-photos"],
  description:
    `List the photos on a public web page, sliders and lightbox galleries included: the page is loaded in headless Chromium and each photo comes back with its largest srcset URL, alt text, size in pixels where known, and position on the page. "Next" and "view photos" buttons are clicked (up to ${L0.maxClicks} clicks), a gallery's own list is read, and a lazy loader's real address is read from data-src, data-srcset, data-original and similar attributes. Tracking pixels, beacons, logos, icons, sprites, header and navigation images (banners), images narrower than minWidth (unknown width is kept) and images on hosts that are neither the page's own site nor one it loads most of its pictures from (cdnHosts) are left out, each named in skipped with its reason; allowHosts keeps more hosts. pageStatus is ok on an answer; a blocked (401, 403, bot check), rate_limited (429, Retry-After), server_error, not_found, timeout or dns page is an error naming it. polite: true spaces reads of one host and stops them on a 429 or Retry-After; a bot check stops only that page. includeText: true adds the page's visible text with its headings. notReached says what was left out and complete is true when nothing was. Up to ${L0.maxImages} images. robots.txt is honored. Addresses only: no image is stored or returned. Deterministic code, no model; to ask what a photo shows, send the URLs to image-describe.`,
  tags: ["images", "photos", "gallery", "slider", "carousel", "lightbox", "srcset", "alt-text", "browser", "scraping"],
  discovery: {
    bodyType: "json",
    input: { url: "https://agent402.tools/fixtures/sample-rooms.html", minWidth: 200 },
    inputSchema: {
      properties: {
        url: { type: "string", description: "Public http(s) URL of the page" },
        minWidth: { type: "integer", description: "Leave out images known to be narrower than this many pixels (default 0)" },
        includeText: { type: "boolean", description: "true adds the page's visible text, headings marked with # (default false)" },
        allowHosts: { type: "array", items: { type: "string" }, maxItems: 20, description: "Image hosts to keep besides the page's own site and the hosts it loads most of its pictures from; \"*\" keeps every host" },
        polite: { type: "boolean", description: `true when reading many pages of one site: reads of one host start ${POLITE.gapMs / 1000} seconds apart, and after a host answers 429 or a Retry-After, reads of it stop until its Retry-After or for ${POLITE.stopMs / 60_000} minutes; a bot check stops reads of only that page for as long, and a 401 or 403 stops nothing (default false)` },
      },
      required: ["url"],
    },
    output: {
      example: {
        url: "https://agent402.tools/fixtures/sample-rooms.html", finalUrl: "https://agent402.tools/fixtures/sample-rooms.html", title: "Sample rooms", pageStatus: "ok",
        // What the example input returns (scripts/test-page-images.js reads the fixture page and compares).
        images: [
          { url: "https://agent402.tools/fixtures/sample-kitchen.png", alt: "Garden Studio kitchen", width: 800, height: 500, position: { x: 8, y: 166, width: 400, height: 250 }, inGallery: true, foundIn: "img" },
          { url: "https://agent402.tools/fixtures/sample-bedroom.png", alt: "Harbor Suite bedroom", width: 800, height: 500, position: { x: 8, y: 522, width: 400, height: 250 }, inGallery: true, foundIn: "img" },
        ],
        imagesPartial: { returned: 2, matched: 2, complete: true, truncated: false },
        skipped: [], skippedPartial: { returned: 0, matched: 0, complete: true, truncated: false }, cdnHosts: [],
        gallery: { controls: 0, clicks: 0, stopped: "none found" }, notReached: [], complete: true, untrustedContent: true,
      },
      optional: {
        text: { type: "string", description: "The page's visible text, headings marked with #: present when includeText is true" },
        mainPhoto: { type: "string", description: "The page's own main picture (its og:image), present when the page declares one; it is never skipped as a logo or a banner" },
      },
    },
  },
  validateInput: pageImagesInput,
  handler: async (input, ctx) => {
    const res = ctx?.res;
    if (!res || typeof res.on !== "function") return readPageImages(input, { signal: ctx?.signal });
    const ac = new AbortController();
    responseOn(res, "close", () => { if (!res.writableEnded) ac.abort(); });
    return readPageImages(input, { signal: ac.signal });
  },
};
