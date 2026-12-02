// One image's input tokens on the model families that count an image in
// 32 px patches with no patch budget at the provider's default detail level.
//
// On these families the provider reads an image sent with no `detail` (or
// with "auto" or "original") at its own size, up to 30,000 patches, and
// counts ceil(patches x multiplier) tokens; at "high" it first fits the image
// inside 2048 x 2048 and a 2,500 patch budget, and at "low" inside 512 x 512.
// So this gateway sends "high" when the caller names no level (a caller who
// wants the image read at its own size says "auto" or "original" and is
// quoted for that), and the estimate is the provider's own arithmetic on the
// level sent: from the picture's real width and height when it rides in the
// request (a data: URL), and the level's most when it is a link.
// Token counts, not prices. Pure, bounded, never throws.
import { imageSize } from "./image-size.js";

/** Families read in patches with no budget at the default level (longest prefix wins). */
export const PATCH_FAMILIES = Object.freeze([
  Object.freeze({ prefix: "openai/gpt-5.6", multiplier: 1.2 }),
  Object.freeze({ prefix: "openai/gpt-6", multiplier: 1.2 }),
]);
export const PATCH_PX = 32;
export const LEVELS = Object.freeze({
  low: Object.freeze({ maxSide: 512, maxPatches: 256 }),
  high: Object.freeze({ maxSide: 2048, maxPatches: 2_500 }),
  original: Object.freeze({ maxSide: 65_535, maxPatches: 30_000 }),
});
/** The level this gateway sends when the caller names none. */
export const DEFAULT_DETAIL = "high";

export function patchFamilyOf(model) {
  const m = String(model || "");
  let best = null;
  for (const f of PATCH_FAMILIES) if (m.startsWith(f.prefix) && (!best || f.prefix.length > best.prefix.length)) best = f;
  return best;
}
/** The level a `detail` value is priced as: an unnamed one is the default, "auto" is the provider's own size. */
export function levelOf(detail) {
  if (detail === "low" || detail === "high") return detail;
  if (detail === "auto" || detail === "original") return "original";
  return DEFAULT_DETAIL;
}
const patchesOf = (w, h) => Math.ceil(w / PATCH_PX) * Math.ceil(h / PATCH_PX);
/** The patches the provider counts for a w x h image at a level (scaled down to fit, never up). */
export function patchesAt(level, w, h) {
  const L = LEVELS[level] || LEVELS[DEFAULT_DETAIL];
  if (!(w > 0) || !(h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return L.maxPatches;
  const fit = Math.min(1, L.maxSide / Math.max(w, h));
  let sw = Math.max(1, Math.floor(w * fit)), sh = Math.max(1, Math.floor(h * fit));
  let n = patchesOf(sw, sh);
  if (n > L.maxPatches) {
    // Shrink to the budget, keeping the shape; the last steps settle the rounding.
    const k = Math.sqrt((L.maxPatches * PATCH_PX * PATCH_PX) / (sw * sh));
    sw = Math.max(1, Math.floor(sw * k)); sh = Math.max(1, Math.floor(sh * k));
    for (let i = 0; i < 64 && (n = patchesOf(sw, sh)) > L.maxPatches; i++) { sw = Math.max(1, Math.floor(sw * 0.99)); sh = Math.max(1, Math.floor(sh * 0.99)); }
    n = Math.min(patchesOf(sw, sh), L.maxPatches);
  }
  return n;
}
/** Tokens for one image on a patch family at a level; `size` null for a link. */
export function patchImageTokens(family, level, size = null) {
  const patches = size ? patchesAt(level, size.width, size.height) : (LEVELS[level] || LEVELS[DEFAULT_DETAIL]).maxPatches;
  return Math.ceil(patches * family.multiplier);
}
/** The most one image costs on a patch family when the wire cannot name a level. */
export const patchFamilyMost = (family) => Math.ceil(LEVELS.original.maxPatches * family.multiplier);

// ---- the size a data: URL's picture declares -------------------------------
const DATA_RE = /^data:image\/(png|jpe?g|gif|webp);base64,/i;
const HEAD_B64 = 1_500_000; // the request cap on an inline image
/** { width, height } of an inline image (PNG, JPEG, GIF, WebP), or null. */
export function inlineImageSize(url) {
  if (typeof url !== "string") return null;
  const m = DATA_RE.exec(url.slice(0, 40));
  if (!m) return null;
  let buf;
  try { buf = Buffer.from(url.slice(m[0].length, m[0].length + HEAD_B64), "base64"); } catch { return null; }
  const kind = m[1].toLowerCase();
  try {
    let s = null;
    if (kind === "png") s = imageSize(buf, "png");
    else if (kind === "jpg" || kind === "jpeg") s = imageSize(buf, "jpeg");
    else if (kind === "gif") s = buf.length >= 10 && buf.toString("latin1", 0, 3) === "GIF" ? { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) } : null;
    else if (kind === "webp" && buf.length >= 30 && buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") {
      const fourcc = buf.toString("latin1", 12, 16);
      if (fourcc === "VP8X") s = { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      else if (fourcc === "VP8L") { const b = buf.readUInt32LE(21); s = { width: 1 + (b & 0x3fff), height: 1 + ((b >> 14) & 0x3fff) }; }
      else if (fourcc === "VP8 ") s = { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
    return s && s.width > 0 && s.height > 0 && s.width <= 65_535 && s.height <= 65_535 ? s : null;
  } catch { return null; }
}

/** What a probe keeps of an image part: the level named and the inline size, never the picture. */
export function imageProbeFields(url, detail) {
  const s = inlineImageSize(url);
  return { ...(typeof detail === "string" ? { detail } : {}), ...(s ? { w: s.width, h: s.height } : {}) };
}

const IMAGE_TYPES = new Set(["image_url", "input_image", "image"]);
/** The image parts of a body's messages (or input items), in order; bounded. */
export function imagePartsOf(body) {
  const out = [];
  const items = Array.isArray(body?.messages) ? body.messages : Array.isArray(body?.input) ? body.input : [];
  for (const it of items) {
    for (const list of [it?.content, it?.output]) {
      if (!Array.isArray(list)) continue;
      for (const p of list) if (p && typeof p === "object" && IMAGE_TYPES.has(p.type)) { out.push(p); if (out.length >= 256) return out; }
    }
  }
  return out;
}
/** Tokens for one image part on a patch family, at the level the part names;
 *  a part that names none is read at the provider's own size. */
export function partTokens(family, part) {
  const url = typeof part?.image_url === "string" ? part.image_url : part?.image_url?.url;
  const detail = part?.image_url?.detail ?? part?.detail;
  const size = part?.w > 0 && part?.h > 0 ? { width: part.w, height: part.h } : inlineImageSize(url);
  return patchImageTokens(family, typeof detail === "string" ? levelOf(detail) : "original", size);
}
