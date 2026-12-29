// Budget image tiers + a bounded video tier over OpenRouter's DEDICATED media
// APIs (`POST /api/v1/images`, `POST /api/v1/videos`), not the chat wire the
// flagship `/v1/images/generations` route rides.
//
// Why a second kit: the chat wire only reaches the Gemini/GPT image models
// that are token-priced per image, while
// the dedicated Image API lists 40+ models with FLAT per-image / per-megapixel
// prices and ALL-OR-NOTHING billing (a failed or cancelled generation is a
// 502 and is not billed - their docs, "Billing and Cancellation"). Flat prices
// make the worst-case upstream cost a constant per link, so the margin bound
// (same MARGIN as the chat tiers) holds with no token math. Every knob that multiplies cost is server-owned: n is
// locked to 1, output size/quality are locked to the provider default (1024 x
// 1024 measured on every link), reference images (image-to-image, billed
// extra) are refused, and each link is pinned to the provider whose listed
// price the bound was computed from (`provider.only`).
//
// Measured live 2026-08-22 (one call each), latency and output:
//   flux.2-klein-4b        2.0 s  jpeg 1024x1024
//   gpt-image-1-mini med. 14.1 s  png  1024x1024
//   flux.2-pro             8.7 s  jpeg 1024x1024
//   qwen-image-3          65.7 s  png  2048x2048
//   flux-3-image-klein     5-7 s  jpeg 1024x1024 (2026-10-17; edits 9-12 s,
//                                  output follows the reference's aspect)
//   veo-3.1-lite 4s 720p   40 s   mp4, no audio
//   recraft-v4.1-flash     2 s    webp 1024x1024 (2026-11-05)
//   mai-image-2.6-flash   11 s    png  1024x1024 (2026-11-05)
//   mai-image-2.7-flash   12 s    png  1024x1024 (2026-12-04)
//
// Repricing guard: the Image API has no documented `max_price`, so a silent
// upstream reprice cannot be refused per request the way the chat tiers do.
// Instead each link carries the listed price its bound was computed from and
// the handler re-reads the model's live endpoint listing (1h cache, fail-open
// on a listing outage, loud) and SKIPS a link whose listed output price rose
// above it - the chain walks to the next link, and a chain that is repriced
// end-to-end answers 503 (not charged). The post-call `usage.cost` is also
// compared to the bound and logged loudly when it is over.
//
// Video (`/v1/videos/generations`): the Video API is asynchronous (submit ->
// poll -> download); the handler does all three inside the request so the
// buyer gets bytes back on the same paid call. Duration, resolution and audio
// are LOCKED (4 s, 720p, no audio, on the listed per-second SKU) so the
// price is a constant; aspect ratio (16:9 / 9:16) is free to choose. Measured
// 40 s end to end; the handler waits up to VIDEOS_MAX_WAIT_MS and answers 504
// past it (not charged on our side). The upstream job keeps running, so it is
// parked for VIDEO_PARK_MS and an identical retry collects that clip instead
// of starting a new one; uncollected, it is bounded at one clip. Content is fetched with our key (the unsigned URLs 401
// without it - measured) and returned inline as base64, never as a URL that
// would expose our job ids.
import { capByCeiling } from "../run-ceiling.js";
import { maxOf } from "../spread-safe.js";
import { parseMultipartFile } from "../multipart.js";
import { examplePngBase64 } from "./image-size.js";
import { bad, fetchOpenRouter, readUpstreamBody, throwUpstreamError, assertUpstreamBody, MARGIN, OPENROUTER_ATTRIBUTION, upstreamUserId, IMAGES_PATH, IMAGES_PRICE, stripBilling } from "./llm-gateway-kit.js";
import { redactSecrets } from "./redact.js";
import { SETTLE_FIRST_SENTENCE } from "../settle-first-copy.js";
import { upstreamCosts } from "../upstream-costs.js";
import { createHash } from "node:crypto";
import { shared } from "../shared-limits.js";
import { payerFromRequest } from "../payer.js";
import { reportProgress } from "../job-progress.js";
import { cdnSyncLeftMs } from "../cdn-sync-window.js";
import { notChargedHere } from "../not-charged.js";
import { providerContentFiltered, providerBodyContentFiltered, withProviderRefusal } from "./content-filter.js";
import { pictureSourceOf, pictureFromBytes, readPicture } from "./picture-input.js";
import { pngChunks } from "./image-headers.js";
import { EVM_RUN_SECONDS, SETTLE_MARGIN_SECONDS, evmCredentialBudgetMs, evmCredentialSettleableMs } from "../evm-validity.js";
import { inflateSync, constants as zlibConstants } from "node:zlib";
import { readNoText, withNoText, noTextProperty, NO_TEXT_LISTING_OMIT } from "./no-text-option.js";
import { imageOutputOptions, imageOutputOptionProperties, IMAGE_FORMAT_MEDIA_TYPES, CONVERTED_JPEG_QUALITY, IMAGE_LISTING_OMITS, IMAGE_UPSCALE_SENTENCE } from "./image-output-options.js";
import { sniffFormat } from "./image-ops.js";
import { markMediaBytes } from "../ai-media-mark.js";
import { runImageOffThread, LARGE_JOB_TIMEOUT_MS } from "./image-pool.js";
import { setActualCharge, chargesActualSpend } from "../actual-charge.js";
import { VIDEO_CLIP_MAX_BYTES } from "../job-result-ceiling.js";

export const OPENROUTER_IMAGES_URL = "https://openrouter.ai/api/v1/images";
export const OPENROUTER_VIDEOS_URL = "https://openrouter.ai/api/v1/videos";
const OPENROUTER_KEY = () => (process.env.OPENROUTER_API_KEY || "").trim();

export const IMAGES_FAST_PATH = "/v1/images/fast";
export const IMAGES_PRO_PATH = "/v1/images/pro";
export const IMAGES_EDIT_PATH = "/v1/images/edits";
// The pro edit: OpenAI's own edits path under /v1/pro, so an SDK pointed at
// base_url https://agent402.tools/v1/pro calls it with images.edit() unchanged.
export const IMAGES_EDIT_PRO_PATH = "/v1/pro/images/edits";
export const VIDEOS_PATH = "/v1/videos/generations";
export const ANIMATE_PATH = "/api/image-animate";
export const IMAGE_MAX_PROMPT_CHARS = 4_000;
// Reference images on the edit route. Billing is flat per output image at the
// pinned resolution whatever the references (measured with one and two), and
// the provider accepts up to ten; four keeps the body bounded. Each is read
// for its type and size from the bytes, so only an image the provider accepts
// (it refuses one under 256 px a side) reaches the upstream.
export const IMAGE_EDIT_MAX_REFS = 4;
export const IMAGE_EDIT_MAX_REF_BYTES = 6 * 1024 * 1024;
export const IMAGE_EDIT_MIN_SIDE = 256;
// The canvas a reference may declare (read from its header, never decoded
// here): past it the picture is refused before it reaches the provider, so a
// small file that names a huge canvas is never sent on.
export const IMAGE_EDIT_MAX_SIDE = 12_000;
export const IMAGE_EDIT_MAX_PIXELS = 64_000_000;
/** How a reference is judged, inline or read from its URL (src/tools/picture-input.js). */
export const editPictureOptions = (label) => ({ label, maxBytes: IMAGE_EDIT_MAX_REF_BYTES, minSide: IMAGE_EDIT_MIN_SIDE, maxSide: IMAGE_EDIT_MAX_SIDE, maxPixels: IMAGE_EDIT_MAX_PIXELS });

// FLUX 3 Image Klein, flat per image at the pinned 1K resolution. Square on the
// text-to-image tiers (their documented 1024x1024); unset on the edit tier,
// where the output follows the reference image's aspect.
const KLEIN3 = "black-forest-labs/flux-3-image-klein";
const klein3Link = (params) => ({ model: KLEIN3, provider: "black-forest-labs", params: { resolution: "1K", ...params },
  listed: { unit: "image", variant: "1k" }, output: "jpeg" });

// FLUX 3.1 Image (the pro edit), from the upstream's listing (read
// 2026-12-07): text-to-image and multi-reference editing with up to ten input
// pictures, a `resolution` setting (1K to 4K), a `quality` setting (low,
// high) and `output_format` jpeg or png, billed flat per output picture for
// each quality and resolution (`output_image` lines by variant). Pinned to
// high quality at the 2K setting, the one variant its row in the private
// table bounds; the container is asked for by name, so the output is the one
// the request names.
const FLUX31 = "black-forest-labs/flux-3-1-image";
export const EDIT_PRO_RESOLUTION = "2K";
const FLUX31_FORMATS = Object.freeze({ png: Object.freeze({ output_format: "png" }), jpeg: Object.freeze({ output_format: "jpeg" }) });

// FLUX.2 Pro makes either container itself, at the same per-megapixel price:
// the pro tier's request (no output_format) answers JPEG and the
// /v1/images/generations request (output_format png) answers PNG, both
// measured. A request's `format` picks one of those two bodies; a link with
// no `formatParams` is sent its own body and its answer is converted.
const FLUX2_PRO_FORMATS = Object.freeze({ png: Object.freeze({ output_format: "png" }), jpeg: Object.freeze({}) });

// The container each link answers with (measured, in the table above). A
// product that post-processes the picture in Jimp (src/tools/image-ops.js)
// walks only the links whose output Jimp decodes: Jimp's default build reads
// these formats and not WebP, so a WebP link there would be billed upstream
// and then fail the resize. The tiers themselves serve every link.
export const JIMP_DECODABLE_OUTPUTS = new Set(["png", "jpeg", "gif", "bmp", "tiff"]);

// One link = one model on one provider. Its bounds live in the private table
// (src/upstream-costs.js, `media`, never committed): `worstCaseUsd` is the
// bound the tier price was set against, `listedMaxUsd` the ceiling the live
// listing's `output_image` line for `listed.unit` (and variant) must not
// exceed. A link without bounds is skipped (503, never charged).
export function linkBounds(link) {
  const b = upstreamCosts().media?.[link.model];
  return b && Number.isFinite(b.worstCaseUsd) && Number.isFinite(b.listedMaxUsd) ? b : null;
}
export const IMAGE_TIERS = {
  "v1-images-fast": {
    path: IMAGES_FAST_PATH,
    price: 0.02,
    chain: [
      // Per-megapixel pricing, locked 1024x1024 billed as 1 MP.
      { model: "black-forest-labs/flux.2-klein-4b", provider: "black-forest-labs", params: {},
        listed: { unit: "megapixel" }, output: "jpeg" },
      klein3Link({ aspect_ratio: "1:1" }),
      // Flat per image, a provider outside the two Klein links. Replaced
      // gpt-5-image-mini 2026-11-05, which the upstream catalog stamps to
      // expire 2026-12-01: of the live non-expiring image models, this is the
      // one other provider whose listed per-image price fits under this
      // tier's bound (measured that day: 2 s, lossless WebP 1024x1024 at 1:1).
      { model: "recraft/recraft-v4.1-flash", provider: "recraft", params: { aspect_ratio: "1:1" },
        listed: { unit: "image" }, output: "webp" },
    ],
    // Former links a caller may still name in `model`; the response names the
    // model actually served.
    retired: ["openai/gpt-5-image-mini"],
  },
  "v1-images-pro": {
    path: IMAGES_PRO_PATH,
    price: 0.05,
    chain: [
      // Per-megapixel pricing, locked 1024x1024.
      { model: "black-forest-labs/flux.2-pro", provider: "black-forest-labs", params: {},
        listed: { unit: "megapixel" }, output: "jpeg", formatParams: FLUX2_PRO_FORMATS },
      // Replaced qwen-image-3 (66 s per image) 2026-10-17: a few seconds, and
      // the same 1024x1024 JPEG the primary returns. When it serves, a rail
      // that settles after the answer pays the fast tier's price, the price
      // this model is sold at on its own (servedLinkPriceUsd).
      { ...klein3Link({ aspect_ratio: "1:1" }), priceAsTier: "v1-images-fast" },
    ],
  },
  // Image edit: a prompt plus one to four reference images. One link; no other
  // listed edit model fits under this price's bound, so an outage is a 503
  // (not charged). Re-read 2026-11-12: black-forest-labs/flux-3-image takes
  // reference images but lists above this bound at every resolution, so it
  // is not a link at this price. Read 2026-12-13: google/gemini-nano-banana-3
  // edits well (two supervised calls, 1024x1024 JPEG in about 8 s) but bills
  // reasoning tokens beside its image tokens, and the images wire takes no
  // cap on them, so it has no worst case to hold to a bound. Each measured
  // call sat far above this price's bound and just under the pro edit's,
  // with nothing left for longer reasoning or more references. Not a link.
  "v1-images-edit": {
    path: IMAGES_EDIT_PATH,
    price: 0.02,
    edit: true,
    chain: [klein3Link({})],
  },
  // The pro edit: the same wire and reference rules as v1-images-edit, on
  // FLUX 3.1 Image at high quality and its 2K resolution setting. One link, so
  // every picture of a series comes from the one model (an outage is a 503,
  // not charged); the answer's upscale option resamples past it.
  "v1-images-edit-pro": {
    path: IMAGES_EDIT_PRO_PATH,
    price: 0.06,
    edit: true,
    chain: [
      { model: FLUX31, provider: "black-forest-labs", params: { resolution: EDIT_PRO_RESOLUTION, quality: "high", output_format: "jpeg" },
        listed: { unit: "image", variant: `high_${EDIT_PRO_RESOLUTION.toLowerCase()}` }, output: "jpeg", formatParams: FLUX31_FORMATS },
    ],
  },
  // The flagship /v1/images/generations route (tool def in llm-gateway-kit.js,
  // which hands the call to imageTierHandler here). It rode
  // google/gemini-2.5-flash-image over chat modalities until 2026-09-24; Google
  // shuts that model down on 2026-10-02. Same two links as the pro tier's
  // primary and the fast tier's failover, pinned to PNG so the route keeps the
  // output format it documents (media_type image/png, 1024x1024), and both
  // decode in Jimp for the products that post-process images.
  "v1-images": {
    path: IMAGES_PATH,
    price: IMAGES_PRICE,
    chain: [
      // Per-megapixel pricing; the locked 1024x1024 output bills as 1 MP (PNG).
      { model: "black-forest-labs/flux.2-pro", provider: "black-forest-labs", params: { output_format: "png" },
        listed: { unit: "megapixel" }, output: "png", formatParams: FLUX2_PRO_FORMATS },
      // Token-priced, about 1024 image tokens per square image plus the text
      // prompt; answers PNG 1024x1024 at 1:1 natively (measured 2026-11-05,
      // 11 s). Replaced gpt-5-image-mini that day, ahead of its 2026-12-01
      // expiry: another provider than the primary, PNG, and within this
      // route's bound.
      { model: "microsoft/mai-image-2.6-flash", provider: "azure", params: { aspect_ratio: "1:1" },
        listed: { unit: "token" }, output: "png" },
    ],
    // Links that join the walk, after the chain, only while the private table
    // holds their own row (tierLinks below); without it the route is the chain
    // above and nothing else. The successor of the token-priced link: same
    // provider, billing unit and parameters, and a supervised call with this
    // request answered the PNG at 1024x1024 the route documents (2026-12-04,
    // 12 s; 1024 image tokens). The row is the switch.
    rowGated: [
      { model: "microsoft/mai-image-2.7-flash", provider: "azure", params: { aspect_ratio: "1:1" },
        listed: { unit: "token" }, output: "png" },
    ],
  },
};
/** The price a call on `tier` pays when `link` drew the picture, where the
 *  payment rail can settle less than the list price (prepaid credits, debited
 *  after the answer; the tiers that use this are long-running, so their x402
 *  offer is exact only and never upto): the price of the tier
 *  the link's model is sold at on its own (`priceAsTier`), when that is below
 *  this tier's. Null when the link serves at the tier's list price. The
 *  margin table holds the link's bound to that price too. */
export function servedLinkPriceUsd(tier, link) {
  const own = link?.priceAsTier ? IMAGE_TIERS[link.priceAsTier]?.price : null;
  return Number.isFinite(own) && Number.isFinite(tier?.price) && own < tier.price ? own : null;
}
/** The links a tier walks on this call: its chain, then each row-gated link
 *  whose bounds are in the table. */
export function tierLinks(tier) {
  return [...tier.chain, ...(tier.rowGated || []).filter((l) => linkBounds(l))];
}

export const VIDEOS_MODEL = "google/veo-3.1-lite";
export const VIDEOS_PRICE = 0.25;
/** The default clip: what a request that names no length or sound gets. */
export const VIDEOS_DURATION_SECONDS = 4;
export const VIDEOS_RESOLUTION = "720p";
/** A clip over the size a job keeps: the upstream's, answered before settlement. */
const clipTooLarge = () => bad(`The generated clip is larger than ${VIDEO_CLIP_MAX_BYTES / 1048576} MB, the most one answer carries; retry.`, 502);
// The shapes a clip can take. Each model makes only the ones its listing
// names (VIDEO_LINKS `aspects`): a square clip is made by the second model alone.
export const VIDEOS_ASPECT_RATIOS = ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"];
const ASPECT_VALUE = { "16:9": 16 / 9, "9:16": 9 / 16, "1:1": 1, "4:3": 4 / 3, "3:4": 3 / 4, "3:2": 3 / 2, "2:3": 2 / 3 };
export const VIDEOS_MAX_PROMPT_CHARS = 2_000;
// Listed SKU `duration_seconds_without_audio_720p` x 4 s, from the private table.
export function videosWorstCaseUsd() {
  const v = upstreamCosts().media?.[VIDEOS_MODEL]?.worstCaseUsd;
  return Number.isFinite(v) ? v : null;
}

// Length and sound. A request may ask for `seconds` (a whole number from
// VIDEOS_MIN_SECONDS to VIDEOS_MAX_SECONDS) and `audio` (true or false); the
// default, 4 silent seconds, is served and priced exactly as before. The
// price is per second of clip, one rate for a silent clip and one for a clip
// with sound, so the default stays VIDEOS_PRICE. It is quoted in the 402 from
// the body (the tool's `quote`), before anything is paid.
export const VIDEOS_MIN_SECONDS = 4;
export const VIDEOS_MAX_SECONDS = 10;
export const VIDEOS_SECONDS = Object.freeze(Array.from({ length: VIDEOS_MAX_SECONDS - VIDEOS_MIN_SECONDS + 1 }, (_, i) => VIDEOS_MIN_SECONDS + i));
export const VIDEOS_SILENT_PER_SECOND_USD = VIDEOS_PRICE / VIDEOS_DURATION_SECONDS;
export const VIDEOS_AUDIO_PER_SECOND_USD = 0.075;
/** The list price of one clip of `seconds`, silent or with sound (USD, 6 places). */
export function videoPriceUsd(seconds = VIDEOS_DURATION_SECONDS, audio = false) {
  return Math.round(seconds * (audio ? VIDEOS_AUDIO_PER_SECOND_USD : VIDEOS_SILENT_PER_SECOND_USD) * 1e6) / 1e6;
}

// The models a clip is made on, in the order they are tried. Each serves
// only the lengths its listing allows (`durations`, read from the Video API's
// model list), so a length only one of them makes has no failover. The
// second model is another company's, so one provider's outage or retirement
// leaves the route serving. `imageInputBilled`: the listing bills a first
// frame picture on its own line, priced from its own row. `listed`: the
// Video API's pricing SKUs the rows are held to by the live guard
// (scripts/test-gateway-model-ids.js), in dollars or, where `cents`, cents.
export const VIDEOS_FAILOVER_MODEL = "x-ai/grok-imagine-video-1.5-lite";
export const VIDEO_LINKS = Object.freeze([
  Object.freeze({ model: VIDEOS_MODEL, durations: Object.freeze([4, 6, 8]), aspects: Object.freeze(["16:9", "9:16"]), imageInputBilled: false,
    listed: Object.freeze({ silent: "duration_seconds_without_audio_720p", audio: "duration_seconds_with_audio_720p", cents: false }) }),
  Object.freeze({ model: VIDEOS_FAILOVER_MODEL, durations: Object.freeze(Array.from({ length: 15 }, (_, i) => i + 1)), aspects: Object.freeze(["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"]), imageInputBilled: true,
    listed: Object.freeze({ silent: "cents_per_video_output_second_720p", audio: "cents_per_video_output_second_720p", image: "cents_per_image_input", cents: true }) }),
]);
/** The private-table row of one model's per-second rate for one option. The
 *  720p rows carry no resolution; another resolution is a row of its own. */
export const videoRateKey = (model, audio, resolution = VIDEOS_RESOLUTION) => `${model}:${audio ? "audio" : "silent"}-second${resolution === VIDEOS_RESOLUTION ? "" : `-${resolution}`}`;
/** The private-table row of one model's charge per input picture. */
export const videoImageKey = (model) => `${model}:image-input`;
/** The most one clip on `link` can cost us (USD), from the private table, or
 *  null when a row it needs is missing (the link is then not used). The
 *  default clip on the first model keeps its own rows (videosWorstCaseUsd,
 *  animateWorstCaseUsd), so a table without the option rows serves the
 *  default exactly as before. */
export function videoLinkWorstUsd(link, { seconds = VIDEOS_DURATION_SECONDS, audio = false, firstFrame = false } = {}) {
  if (!link || !link.durations.includes(seconds)) return null;
  if (link.model === VIDEOS_MODEL && !link.resolution && seconds === VIDEOS_DURATION_SECONDS && !audio) return firstFrame ? animateWorstCaseUsd() : videosWorstCaseUsd();
  const media = upstreamCosts().media || {};
  const rate = media[videoRateKey(link.model, audio, link.resolution)]?.perSecondUsd;
  if (!Number.isFinite(rate)) return null;
  let image = 0;
  if (firstFrame && link.imageInputBilled) {
    image = media[videoImageKey(link.model)]?.perImageUsd;
    if (!Number.isFinite(image)) return null;
  }
  return Math.round((rate * seconds + image) * 1e6) / 1e6;
}
/** The links that may serve this clip, in order: each makes the length and
 *  the shape and has its rows. A named `model` goes first. Each row is held
 *  inside the margin share of every clip it prices by the rate checks
 *  (scripts/test-video-options.js) and to the live listing by the live guard
 *  (scripts/test-gateway-model-ids.js), as the image links are. */
export function videoLinksFor({ seconds = VIDEOS_DURATION_SECONDS, audio = false, firstFrame = false, model = null, aspect = null } = {}) {
  const order = model ? [...VIDEO_LINKS.filter((l) => l.model === model), ...VIDEO_LINKS.filter((l) => l.model !== model)] : [...VIDEO_LINKS];
  return order.filter((l) => {
    if (aspect && !l.aspects.includes(aspect)) return false;
    return videoLinkWorstUsd(l, { seconds, audio, firstFrame }) != null;
  });
}
/** The shape of a clip made from a picture of width x height: the one the
 *  picture has when a model makes it, else the nearest a model makes for this
 *  clip (`links` for it non-empty). `note` says what changed and why, or is
 *  null. A shape within 3% of the picture's counts as the picture's own. */
export function animateAspectFor(width, height, opts = {}) {
  const r = Math.log(width / height);
  const ranked = VIDEOS_ASPECT_RATIOS.map((a) => ({ a, d: Math.abs(r - Math.log(ASPECT_VALUE[a])) })).sort((x, y) => x.d - y.d);
  const own = ranked[0].d <= Math.log(1.03) ? ranked[0].a : null;
  for (const { a } of ranked) {
    const links = videoLinksFor({ ...opts, aspect: a });
    if (!links.length) continue;
    if (a === own) return { aspect_ratio: a, links, note: null };
    const why = own ? `a ${own} clip cannot be made for this request right now` : `the picture is ${width}x${height} and the models make ${VIDEOS_ASPECT_RATIOS.join(", ")}`;
    return { aspect_ratio: a, links, note: `The clip is ${a}, the nearest shape to the picture that can be made: ${why}, so the picture is fitted inside the frame and bars may show. Send aspect_ratio to choose the shape.` };
  }
  return { aspect_ratio: null, links: [], note: null };
}

/** Every (route, length, sound, model) a clip can be asked for, with its
 *  price and bound, for the margin test. `worst` is null where a row is
 *  missing. The fixed routes sell the default clip at the price of the same
 *  clip here (a suite holds the two equal), so these rows bound them too. */
export function videoOptionMarginTable() {
  const rows = [];
  for (const [tier, firstFrame] of [["v1-videos", false], ["image-animate", true]]) {
    for (const seconds of VIDEOS_SECONDS) for (const audio of [false, true]) for (const link of VIDEO_LINKS) {
      if (!link.durations.includes(seconds)) continue;
      rows.push({ tier, seconds, audio, model: link.model, price: videoPriceUsd(seconds, audio), worst: videoLinkWorstUsd(link, { seconds, audio, firstFrame }) });
    }
  }
  return rows;
}
/** Every option row a served clip can read (the default clip's rows are
 *  listed in REQUIRED in src/upstream-costs.js). */
export function videoOptionCostKeys() {
  const keys = [];
  for (const link of VIDEO_LINKS) {
    for (const audio of [false, true]) keys.push(videoRateKey(link.model, audio));
    if (link.imageInputBilled) keys.push(videoImageKey(link.model));
  }
  return keys;
}

const truthy = new Set([true, "true", "1", 1]);
const falsy = new Set([false, "false", "0", 0]);
/** `seconds` (or `duration`) and `audio` (or `generate_audio`) of a request:
 *  each a 400 when it is not one this route makes. */
export function validateVideoOptions(input) {
  const raw = input?.seconds ?? input?.duration;
  let seconds = VIDEOS_DURATION_SECONDS;
  if (raw !== undefined && raw !== null && raw !== "") {
    const n = typeof raw === "number" ? raw : typeof raw === "string" && /^\d{1,3}\s*s?$/i.test(raw.trim()) ? parseInt(raw.trim(), 10) : NaN;
    if (!Number.isInteger(n) || n < VIDEOS_MIN_SECONDS || n > VIDEOS_MAX_SECONDS) {
      throw bad(`"seconds" must be a whole number from ${VIDEOS_MIN_SECONDS} to ${VIDEOS_MAX_SECONDS} (default ${VIDEOS_DURATION_SECONDS})`);
    }
    seconds = n;
  }
  if (input?.seconds !== undefined && input?.duration !== undefined && String(input.seconds).trim() !== String(input.duration).trim() && Number(input.seconds) !== Number(input.duration)) {
    throw bad('"seconds" and "duration" name different lengths; send one');
  }
  const a = input?.audio !== undefined ? input.audio : input?.generate_audio;
  let audio = false;
  if (a !== undefined && a !== null) {
    if (truthy.has(a)) audio = true;
    else if (!falsy.has(a)) throw bad('"audio" must be true (a clip with sound) or false (silent, the default)');
  }
  if (input?.audio !== undefined && input?.generate_audio !== undefined && truthy.has(input.audio) !== truthy.has(input.generate_audio)) {
    throw bad('"audio" and "generate_audio" disagree; send one');
  }
  return { seconds, audio };
}
/** The quote for a body: the clip it asks for, or the default clip's price
 *  for a body the handler will refuse (a 400 is never charged). */
export function videoQuoteUsd(body) {
  try { const { seconds, audio } = validateVideoOptions(body || {}); return videoPriceUsd(seconds, audio); } catch { return VIDEOS_PRICE; }
}
// Image-to-video (`/api/image-animate`): the same model, clip and SKU as the
// text-to-video route, with the buyer's picture as the clip's first frame
// (`frame_images`, frame_type first_frame). The listing bills an image-to-video
// clip on the same per-second SKU (no image line), so the bound is the same
// 4 s silent 720p clip; it has a row of its own in the private table, so a
// reprice of either input mode is one table edit.
export const ANIMATE_COST_KEY = `${VIDEOS_MODEL}:first-frame`;
export const ANIMATE_PRICE = 0.25;
// The fixed-price routes: the default clip (4 s, silent) at one list price,
// with no length or sound to choose. Like the routes they mirror they are
// long-running, so their x402 offer is EVM exact only (x402EvmOnly,
// src/rails.js) and Tempo and Lightning withhold them. The same models, rows
// and parking as the routes they mirror.
export const VIDEOS_CLIP_PATH = "/v1/videos/clip";
export const ANIMATE_CLIP_PATH = "/api/image-animate-clip";
export const VIDEOS_CLIP_PRICE = VIDEOS_PRICE;
export const ANIMATE_CLIP_PRICE = ANIMATE_PRICE;
// The lower-priced clip: the same 4 silent seconds at 480p, on one model with
// no failover. No other link fits this price inside the margin share, so a
// failure is an uncharged error and never a dearer model. Its bound reads the
// model's own 480p row (VIDEOS_CLIP_LITE_COST_KEY, in REQUIRED in
// src/upstream-costs.js); without the row the route is a 503 before any
// upstream call. The answer names the model; a request may not
// (videoModelOf's rule: the route chooses this model itself).
export const VIDEOS_CLIP_LITE_PATH = `${VIDEOS_CLIP_PATH}-lite`;
export const VIDEOS_CLIP_LITE_PRICE = 0.12;
export const VIDEOS_CLIP_LITE_RESOLUTION = "480p";
export const VIDEOS_CLIP_LITE_LINK = Object.freeze({ model: VIDEOS_FAILOVER_MODEL, resolution: VIDEOS_CLIP_LITE_RESOLUTION, durations: Object.freeze([VIDEOS_DURATION_SECONDS]),
  aspects: Object.freeze([...VIDEOS_ASPECT_RATIOS]), imageInputBilled: false, listed: Object.freeze({ silent: "cents_per_video_output_second_480p", cents: true }) });
export const VIDEOS_CLIP_LITE_COST_KEY = videoRateKey(VIDEOS_FAILOVER_MODEL, false, VIDEOS_CLIP_LITE_RESOLUTION);
const CLIP_LITE_SIZES = Object.freeze({ "848x480": "16:9", "480x848": "9:16", "480x480": "1:1" });
const ANIMATE_TIERS = new Set(["image-animate", "image-animate-clip"]);
/** A fixed route's body: the default clip only. A length or sound other
 *  than the default is refused (400, never charged) and pointed at the route
 *  that sells it. */
function defaultClipOnly(input, quotedPath) {
  const { seconds, audio } = validateVideoOptions(input && typeof input === "object" ? input : {});
  if (seconds !== VIDEOS_DURATION_SECONDS || audio) throw bad(`This route makes the ${VIDEOS_DURATION_SECONDS}-second silent clip at a fixed price; for ${audio ? "sound" : `${seconds} seconds`}, send the same body to ${quotedPath}, priced per second`);
  return input;
}
// The picture: PNG or JPEG, read for its type and size from the bytes. The
// byte cap is the edit route's; a URL is read through the SSRF guard
// (src/tools/fetch-guard.js) under the same cap, counted on the decoded body,
// so a compressed transfer cannot carry more. The pixel cap is the image
// tools' source cap (MAX_SRC_PIXELS in src/tools/image-ops.js), read from the
// container header before anything decodes it.
export const ANIMATE_MAX_IMAGE_BYTES = IMAGE_EDIT_MAX_REF_BYTES;
export const ANIMATE_MIN_SIDE = IMAGE_EDIT_MIN_SIDE;
export const ANIMATE_MAX_SIDE = 8_192;
export const ANIMATE_MAX_PIXELS = 40_000_000;
const ANIMATE_FETCH_TIMEOUT_MS = 15_000;
/** How the picture to animate is judged, inline or read from its URL
 *  (src/tools/picture-input.js), with this route's own pixel-data check. */
const ANIMATE_PICTURE = Object.freeze({ label: '"image"', maxBytes: ANIMATE_MAX_IMAGE_BYTES, minSide: ANIMATE_MIN_SIDE, maxSide: ANIMATE_MAX_SIDE, maxPixels: ANIMATE_MAX_PIXELS, timeoutMs: ANIMATE_FETCH_TIMEOUT_MS, check: (buf, format, width) => assertAnimatePixelsReadable(buf, format, width) });
export function animateWorstCaseUsd() {
  const v = upstreamCosts().media?.[ANIMATE_COST_KEY]?.worstCaseUsd;
  return Number.isFinite(v) ? v : null;
}
const VIDEOS_POLL_MS = () => Math.max(100, parseInt(process.env.VIDEOS_POLL_MS || "5000", 10) || 5000);
// The wait before each status poll. A clip takes 20 to 50 s (the second
// model about 20 s, measured 2026-12-04), so nothing is lost by polling every
// 5 s for the first VIDEOS_POLL_FAST_AFTER_MS; after that the clip may be
// done, and a 2 s poll answers on average about 1.5 s sooner than a 5 s one
// (half the interval). A 429 or 5xx poll is already tolerated
// (VIDEOS_MAX_POLL_FAILURES). VIDEOS_POLL_MS set explicitly keeps one fixed interval.
const VIDEOS_POLL_FAST_MS = 2_000;
const VIDEOS_POLL_FAST_AFTER_MS = 10_000;
export function videosPollWaitMs(elapsedMs) {
  if (process.env.VIDEOS_POLL_MS) return VIDEOS_POLL_MS();
  return elapsedMs < VIDEOS_POLL_FAST_AFTER_MS ? VIDEOS_POLL_MS() : VIDEOS_POLL_FAST_MS;
}
const VIDEOS_MAX_WAIT_MS = () => Math.max(1_000, parseInt(process.env.VIDEOS_MAX_WAIT_MS || "180000", 10) || 180_000);
// Per-link generation timeout. Deliberately short: a timeout AFTER the image was
// generated is billed upstream while the chain walks on to the next link, so the
// chain sum can exceed the tier price. 45 s sits past every measured generation
// (klein 2 s, flux.2-pro 9 s, qwen 66 s is the exception and is the LAST link).
const IMAGE_LINK_TIMEOUT_MS = Math.max(5_000, parseInt(process.env.IMAGE_LINK_TIMEOUT_MS || "45000", 10) || 45_000);
// A link starts only with this much of the CDN wait left, and ends this long
// before it, so settlement and the write fit.
const CDN_LINK_MIN_START_MS = 15_000;
const CDN_LINK_TAIL_MS = 5_000;
/** The per-link timeout under the CDN wait and the run's presented window
 *  (the connector's deadline or a short-lived payment's expiry, read through
 *  evmCredentialSettleableMs, which also reads an EVM authorization's own
 *  settleable life); `defaultMs` with neither; null when a further link could
 *  not finish in time. The first link always starts. */
export function cdnLinkTimeoutMs(req, defaultMs, startedLinks, now = Date.now()) {
  const cdnLeft = cdnSyncLeftMs(req, now);
  let windowLeft = null;
  try { windowLeft = req && typeof req === "object" && req.headers ? evmCredentialSettleableMs(req, { nowMs: now }) : null; } catch { windowLeft = null; }
  const left = cdnLeft == null ? windowLeft : windowLeft == null ? cdnLeft : Math.min(cdnLeft, windowLeft);
  if (left == null) return defaultMs;
  const usable = left - CDN_LINK_TAIL_MS;
  if (startedLinks > 0 && usable < CDN_LINK_MIN_START_MS) return null;
  return Math.max(1_000, Math.min(defaultMs, usable));
}

/** Margin table for the pricing-margin CI test: every link's bound against
 *  its tier price, plus the video tier. Integer micro-dollars, so an exact
 *  boundary compares as equal rather than as a float near-miss. */
export function mediaMarginTable() {
  const rows = [];
  for (const [tier, t] of Object.entries(IMAGE_TIERS)) {
    for (const link of tierLinks(t)) {
      rows.push({ tier, price: t.price, model: link.model, worst: linkBounds(link)?.worstCaseUsd ?? null });
      const served = servedLinkPriceUsd(t, link);
      if (served != null) rows.push({ tier: `${tier} (served by ${link.model})`, price: served, model: link.model, worst: linkBounds(link)?.worstCaseUsd ?? null });
    }
  }
  rows.push({ tier: "v1-videos", price: VIDEOS_PRICE, model: VIDEOS_MODEL, worst: videosWorstCaseUsd() });
  rows.push({ tier: "image-animate", price: ANIMATE_PRICE, model: ANIMATE_COST_KEY, worst: animateWorstCaseUsd() });
  rows.push({ tier: "v1-videos-clip-lite", price: VIDEOS_CLIP_LITE_PRICE, model: VIDEOS_CLIP_LITE_COST_KEY, worst: videoLinkWorstUsd(VIDEOS_CLIP_LITE_LINK) });
  return rows;
}
/** The most one run of a fixed-price clip route can cost us (USD), for the
 *  cheaper retry's floor (src/cheaper-retry.js): the dearest link the route
 *  may walk, from the private table; null when no link's bound can be read. */
export function clipRouteWorstUsd(slug) {
  let worst = null;
  const take = (v) => { if (Number.isFinite(v) && (worst === null || v > worst)) worst = v; };
  if (IMAGE_TIERS[slug]) for (const link of tierLinks(IMAGE_TIERS[slug])) take(linkBounds(link)?.worstCaseUsd);
  else if (slug === "v1-videos-clip-lite") take(videoLinkWorstUsd(VIDEOS_CLIP_LITE_LINK));
  else if (slug === "v1-videos-clip" || slug === "image-animate-clip") {
    for (const link of VIDEO_LINKS) take(videoLinkWorstUsd(link, { seconds: VIDEOS_DURATION_SECONDS, audio: false, firstFrame: slug === "image-animate-clip" }));
  }
  return worst;
}
export function withinMargin(price, worst) {
  return Math.round(worst * 1e6) <= Math.round(price * 1e6 * MARGIN);
}

// ---------------------------------------------------------------------------
// Validation (OpenAI images wire: prompt, n, model, response_format).
export function validateImageTierRequest(input, tierSlug) {
  const tier = IMAGE_TIERS[tierSlug];
  if (!tier) throw bad("Unknown image tier", 500);
  if (input == null || typeof input !== "object" || Buffer.isBuffer(input)) throw bad("Request body must be a JSON object");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw bad('"prompt" is required - a text description of the image to generate');
  if (prompt.length > IMAGE_MAX_PROMPT_CHARS) throw bad(`Prompt too long (${prompt.length} chars). Maximum is ${IMAGE_MAX_PROMPT_CHARS}`);
  if (input.model !== undefined) {
    const m = String(input.model).trim();
    if (!tier.chain.some((l) => l.model === m) && !(tier.retired || []).includes(m)) {
      const failover = tier.chain.slice(1).map((l) => l.model).join(", ");
      throw bad(`"model" is fixed on this endpoint - omit it, or send ${tier.chain[0].model}${failover ? ` (served first; ${failover} is the failover)` : " (the one model served here)"}`);
    }
  }
  if (input.n !== undefined && parseInt(input.n, 10) !== 1) {
    throw bad('"n" is locked to 1 - the flat price is per image; call again for more');
  }
  if (input.response_format !== undefined && input.response_format !== "b64_json") {
    throw bad('"response_format" must be "b64_json" - generated images are returned inline, not hosted');
  }
  const { failover, format, upscale } = imageOutputOptions(input);
  const noText = readNoText(input);
  if (tier.edit) {
    if (input.mask !== undefined) throw bad('"mask" is not accepted - describe the change in the prompt; the model edits from the prompt and the reference images');
    return { prompt, refs: editReferences(input), failover, format, upscale, noText };
  }
  if (input.input_references !== undefined || input.image !== undefined || input.images !== undefined) {
    throw bad(`Reference images (image-to-image) are not accepted on this endpoint - it is priced for text-to-image only; send them to ${IMAGES_EDIT_PATH}`);
  }
  // size / quality / aspect_ratio / style are ignored, not rejected: the output
  // size is locked to the provider default the price was measured at, and
  // drop-in OpenAI clients send them by habit.
  return { prompt, failover, format, upscale, noText };
}

/** One reference image as a data URL, from bytes; the type and size are read
 *  from the bytes, never from what the caller declared. */
export function referenceDataUrl(buf, label = "image") {
  return pictureFromBytes(buf, editPictureOptions(label)).dataUrl;
}
/** One reference: inline bytes are judged here and become a data URL; an
 *  https URL (or an MCP block naming one) stays `{ url }`, read by the
 *  handler through the fetch guard before any upstream call. */
function decodeReference(v, label) {
  const source = pictureSourceOf(v, { label, maxBytes: IMAGE_EDIT_MAX_REF_BYTES });
  if (source.url) return source;
  const b64 = source.b64;
  return referenceDataUrl(Buffer.from(b64, b64.includes("-") || b64.includes("_") ? "base64url" : "base64"), label);
}
/** The edit route's references from a JSON body: `image` (one, or an array,
 *  as OpenAI's wire allows) or, when `image` is absent, `images` (its
 *  published other name, src/input-aliases.js; sent beside `image` it is
 *  named in ignoredParams and not read). Each is a data URL, or `{ url }`
 *  for a picture the handler reads from its https URL. */
function editReferences(input) {
  if (Array.isArray(input[EDIT_REFS])) return input[EDIT_REFS];
  const raw = input.image !== undefined ? input.image : input.images;
  const list = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
  if (!list.length) throw bad('"image" is required - one to four reference images, each an https URL, base64 or a data: URL (or a multipart "image" file)');
  if (list.length > IMAGE_EDIT_MAX_REFS) throw bad(`At most ${IMAGE_EDIT_MAX_REFS} reference images per edit (got ${list.length})`);
  return list.map((v, i) => decodeReference(v, list.length > 1 ? `image ${i + 1}` : "image"));
}
/** The references as data URLs: a `{ url }` one is read here, all at once,
 *  each under the same caps as an inline one. */
async function resolveEditReferences(refs) {
  if (!refs.some((r) => typeof r !== "string")) return refs;
  // An unconfigured server fetches nothing (the upstream call's own check answers the same 503 later).
  if (!OPENROUTER_KEY()) throw bad("LLM gateway unavailable: this tool's upstream is not configured on this server", 503);
  return Promise.all(refs.map((r, i) => (typeof r === "string" ? r : readPicture(r, editPictureOptions(refs.length > 1 ? `image ${i + 1}` : "image")).then((p) => p.dataUrl))));
}
// The references a multipart body's file part made, already judged
// (referenceDataUrl), handed to the handler under a Symbol: no JSON body can
// carry this key, so a caller's own field never stands in for checked references.
const EDIT_REFS = Symbol("editRefs");
/** OpenAI's images.edit() sends multipart/form-data: an `image` file part plus
 *  `prompt` (and fields it ignores here). One file part, by the parser's
 *  design; send JSON for more than one reference. */
export function editInputFromMultipart(req) {
  const ct = req?.headers?.["content-type"] || "";
  const body = req?.body;
  if (!/^multipart\/form-data/i.test(String(ct)) || !Buffer.isBuffer(body)) return null;
  const { fields, file } = parseMultipartFile(body, ct, { maxParts: 16 });
  if (!file) throw bad('multipart body has no "image" file part');
  const input = { ...fields };
  delete input.image; delete input["image[]"];
  input[EDIT_REFS] = [referenceDataUrl(file.buf, "image")];
  return input;
}

// ---------------------------------------------------------------------------
// Live-listing repricing guard.
const listingCache = new Map(); // model -> { at, endpoints|null }
const LISTING_TTL_MS = 60 * 60 * 1000;
async function listedEndpoints(model) {
  const hit = listingCache.get(model);
  if (hit && Date.now() - hit.at < LISTING_TTL_MS) return hit.endpoints;
  let endpoints = null;
  try {
    const res = await fetch(`${OPENROUTER_IMAGES_URL}/models/${model}/endpoints`, { headers: { ...OPENROUTER_ATTRIBUTION }, signal: AbortSignal.timeout(capByCeiling(6_000)) });
    if (res.ok) {
      const j = await res.json();
      const eps = (j?.data ?? j)?.endpoints;
      if (Array.isArray(eps)) endpoints = eps;
    }
  } catch { /* fail-open below, loudly */ }
  if (!endpoints) console.warn(`[images-fast] could not read the live price listing for ${model} - serving on the pinned bound`);
  listingCache.set(model, { at: Date.now(), endpoints });
  return endpoints;
}
/** True when the live listing shows this link's provider charging MORE for
 *  output than the bound was computed from. Null listing (unreadable) or a
 *  listing that no longer carries the provider => not "repriced" (fail-open;
 *  a vanished provider fails the call itself, which walks the chain). */
export function linkRepriced(link, endpoints) {
  if (!Array.isArray(endpoints)) return false;
  const ep = endpoints.find((e) => (e?.provider_tag || "").split("/")[0] === link.provider || e?.provider_tag === link.provider);
  if (!ep || !Array.isArray(ep.pricing)) return false;
  const lines = ep.pricing.filter((p) => p?.billable === "output_image" && p?.unit === link.listed.unit
    && (link.listed.variant ? p?.variant === link.listed.variant : true));
  if (!lines.length) return false;
  const max = maxOf(lines.map((p) => Number(p.cost_usd) || 0));
  const b = linkBounds(link);
  return !b || max > b.listedMaxUsd + 1e-12;
}
export function _resetListingCacheForTest() { listingCache.clear(); }

// ---------------------------------------------------------------------------
// Per-buyer `user` for OpenRouter's abuse isolation (see upstreamUserId in the
// gateway kit). These three routes sent none, which the OpenRouter log showed
// as an empty Client User ID on every FLUX / Veo row (2026-09-18), while chat,
// Messages, Responses, embeddings, rerank and /v1/images/generations all send
// it. It is what scopes an upstream provider policy block to ONE buyer; without
// it an abusive caller here is unattributed and the blast radius is the whole
// account. Call-time only and never part of a cache key - these routes cache
// nothing. A request we cannot key (no payer, no gate credential) sends none,
// exactly as the other wires behave.
function userOf(req) { try { return req ? upstreamUserId(req) : undefined; } catch { return undefined; } }

// Image handler: walk the chain, first link that returns an image wins.
// `zdr` (the /v1/images/generations route's documented knob) folds into the
// provider prefs next to the pin, the way the chat wire folds it.
// `jimpDecodable` (in-process callers only, never a request field) walks only
// the links whose output Jimp decodes (JIMP_DECODABLE_OUTPUTS).
/** The links this call may walk, in order. `failover: false` keeps only the
 *  tier's first link. A `format` keeps the links that make it themselves or
 *  answer a container the converter reads (a WebP link is left out: it would
 *  be billed and then could not be converted). */
export function imageLinksFor(tier, { failover = true, format = null, jimpDecodable = false } = {}) {
  let links = tierLinks(tier);
  if (!failover) links = links.slice(0, 1);
  if (jimpDecodable) links = links.filter((l) => JIMP_DECODABLE_OUTPUTS.has(l.output));
  if (format) links = links.filter((l) => l.output === format || l.formatParams?.[format] || JIMP_DECODABLE_OUTPUTS.has(l.output));
  return links;
}
/** The upstream body's model parameters for a link under a requested format:
 *  the link's own, unless it makes the format itself (`formatParams`). */
function linkParamsFor(link, format) {
  const own = format && link.formatParams?.[format];
  if (!own) return link.params;
  const { output_format: _drop, ...rest } = link.params;
  return { ...rest, ...own };
}
const NO_FAILOVER_NOTE = " The request set failover to false, so no other model was tried; send it without that to let the tier walk to its failover model.";

export async function imageTierHandler(tierSlug, input, req, { zdr = false, jimpDecodable = false } = {}) {
  const user = userOf(req);
  const tier = IMAGE_TIERS[tierSlug];
  const { prompt: asText, refs: asked, failover, format, upscale, noText } = validateImageTierRequest(input, tierSlug);
  // The prompt the provider receives (the no-text instruction only when asked).
  const prompt = withNoText(asText, noText);
  // An upscale is decoded in the image pool, so it walks only the links whose
  // picture that decoder reads, like a format conversion.
  const links = imageLinksFor(tier, { failover, format, jimpDecodable: jimpDecodable || !!upscale });
  // Pictures named by URL are read before the first link, so a URL that does
  // not serve a picture is the caller's 4xx before anything is bought.
  const refs = asked ? await resolveEditReferences(asked) : asked;
  let lastErr = null;
  let filtered = null;
  let started = 0;
  let served = null;
  for (const link of links) {
    // Through the CDN proxy the answer must start inside the proxy's wait
    // (src/cdn-sync-window.js): a fallback link that cannot finish in what is
    // left is not started, and the call ends with a 504 (not charged).
    const linkTimeoutMs = cdnLinkTimeoutMs(req, IMAGE_LINK_TIMEOUT_MS, started);
    if (linkTimeoutMs == null) throw bad(`The image did not finish within the time this call has left for an answer.${notChargedHere()} Retry, or send Prefer: respond-async for a job link.`, 504);
    if (!linkBounds(link)) {
      lastErr = bad("Image tier temporarily unavailable", 503);
      continue;
    }
    if (linkRepriced(link, await listedEndpoints(link.model))) {
      console.warn(`[images-fast] ${link.model} on ${link.provider} is listed above its bound - skipping`);
      lastErr = bad("Image tier temporarily unavailable - upstream repriced above the bound; the operator has been notified", 503);
      continue;
    }
    // The answer is read as inline base64 (`data[0].b64_json` below), so the
    // request says so: the upstream also offers a hosted URL, and its default
    // is not ours to rely on.
    const body = { model: link.model, prompt, n: 1, response_format: "b64_json", ...linkParamsFor(link, format),
      ...(refs ? { input_references: refs.map((url) => ({ type: "image_url", image_url: { url } })) } : {}), provider: { only: [link.provider], ...(zdr ? { zdr: true } : {}) }, ...(user ? { user } : {}) };
    try {
      started++;
      const res = await fetchOpenRouter(body, { url: OPENROUTER_IMAGES_URL, timeoutMs: linkTimeoutMs });
      if (!res.ok) {
        // A provider 4xx about the request whose error names its content
        // filter (the video rule, src/tools/content-filter.js). The chain
        // still walks on: another provider may draw it.
        const errText = await res.text().catch(() => "");
        if (res.status >= 400 && res.status < 500 && ![401, 402, 403, 429].includes(res.status) && providerBodyContentFiltered(errText)) filtered = errText;
        await throwUpstreamError({ status: res.status, text: async () => errText });
      }
      const text = await readUpstreamBody(res, { req });
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw bad("Upstream returned non-JSON", 502); }
      if (parsed?.error && !(Array.isArray(parsed.data) && parsed.data.length) && providerContentFiltered(parsed.error)) filtered = JSON.stringify({ error: parsed.error });
      assertUpstreamBody(parsed);
      const first = Array.isArray(parsed?.data) ? parsed.data[0] : null;
      if (!first || typeof first.b64_json !== "string" || !first.b64_json) throw bad("Upstream returned no image - retry, or rephrase the prompt", 502);

      const usage = parsed.usage && typeof parsed.usage === "object" ? parsed.usage : null;
      if (usage) {
        const upstreamUsd = stripBilling(usage);
        if (upstreamUsd != null && upstreamUsd > (linkBounds(link)?.worstCaseUsd ?? Infinity) + 1e-9) {
          console.warn(`[images-fast] ${link.model} billed above its bound on ${tierSlug}`);
        }
        try {
          const { capturePostHogGatewayUsage } = await import("../posthog.js");
          const lowered = servedCharge(tier, link, req);
          capturePostHogGatewayUsage({ tier: tierSlug, model: link.model, priceUsd: lowered?.lowered ? lowered.usd : tier.price, upstreamUsd, promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, serviceTier: "default" });
        } catch { /* telemetry must never fail a served response */ }
      }
      served = { link, first, usage };
      break;
    } catch (e) {
      if (![502, 503, 504].includes(e?.statusCode)) throw e;
      lastErr = e;
    }
  }
  if (!served) {
    // A link's provider said its content filter stopped the prompt and no link
    // drew it: the prompt is what has to change, so the answer is a 422 the
    // caller can branch on (reason content_filtered), not a 502.
    if (filtered != null) throw imageFilteredError(filtered);
    const err = lastErr || bad("No image link available", 503);
    if (!failover && typeof err.message === "string" && !err.message.includes(NO_FAILOVER_NOTE)) err.message = `${err.message.trimEnd()}${/[.!?]$/.test(err.message.trim()) ? "" : "."}${NO_FAILOVER_NOTE}`;
    throw err;
  }
  const { link, first, usage } = served;
  const shaped = format ? await pictureInFormat(first, format, req) : null;
  const shapedPicture = shaped ? shaped.picture : { b64_json: first.b64_json, ...(first.media_type ? { media_type: first.media_type } : {}) };
  const up = upscale ? await pictureUpscaled(shapedPicture, upscale, format, req) : null;
  const picture = up ? up.picture : shapedPicture;
  const charge = servedCharge(tier, link, req);
  const answer = {
    created: Math.floor(Date.now() / 1000),
    model: link.model,
    // The model that answered, and whether it is a later link than the
    // tier's first (a failover), at the top of every image answer.
    servedBy: link.model,
    failover: link.model !== tier.chain[0].model,
    // Only when a format was asked for: whether the picture is in it, and,
    // when not, why (the model's own picture is served, media_type its type).
    ...(shaped ? { formatApplied: shaped.applied, ...(shaped.note ? { formatNote: shaped.note } : {}) } : {}),
    // Only when an upscale was asked for: whether it was applied, the size
    // it made and how (resampling), or why the model's own picture is served.
    ...(up ? { upscale: up.field } : {}),
    // Only when the picture served is not the model's own bytes (a format
    // conversion or an upscale re-encoded it on our side): any content
    // credentials the model embedded are not carried over; our own
    // AI-generated mark is written on the served file (src/ai-generated.js).
    ...(picture.b64_json !== first.b64_json ? { reencoded: true } : {}),
    // Only when the model that drew it is sold for less than this tier
    // (servedLinkPriceUsd): what this call is charged, and why.
    ...(charge ? { charge: charge.field } : {}),
    data: [picture],
    ...(usage ? { usage } : {}),
  };
  // The lower price rides the answer to the route binder
  // (src/actual-charge.js): a prepaid-credits call is debited it after the
  // answer. A fixed amount signed before the handler (x402 exact, the only
  // x402 scheme these long-running tiers offer, and the other fixed rails) is
  // not changed.
  return charge?.lowered ? setActualCharge(answer, charge.usd, req, { credits: true }) : answer;
}

const usdText = (usd) => `$${usd.toFixed(2)}`;
/** What a call on `tier` that `link` served is charged, or null when the
 *  link serves at the list price. `lowered`: the rail settles after the
 *  answer (prepaid credits; x402 upto is never offered on these long-running
 *  tiers, and is read here only as the binder reads it), so the call pays the served model's
 *  price; otherwise the amount was fixed when the payment was signed. The
 *  rail is read exactly as the route binder reads it (applyActualCharge). */
export function servedCharge(tier, link, req) {
  const usd = servedLinkPriceUsd(tier, link);
  if (usd == null) return null;
  const rail = req?.creditsSettled === true ? "credits" : chargesActualSpend(req) ? "upto" : "fixed";
  const lowered = rail !== "fixed";
  const first = tier.chain[0].model;
  const note = lowered
    ? `${link.model} drew this picture, so this ${rail === "credits" ? "prepaid credits call" : "x402 upto payment"} is charged ${usdText(usd)}, the price that model is sold at, not the ${usdText(tier.price)} list price.`
    : `${link.model} drew this picture. A payment of a fixed amount (such as x402 exact) is signed before the model is chosen, so it pays the ${usdText(tier.price)} list price; prepaid credits pay ${usdText(usd)} when this model serves. Send failover:false to serve only ${first}.`;
  return { usd, lowered, field: { listPriceUsd: tier.price, servedPriceUsd: usd, basis: lowered ? "served-model-price" : "list-price", ...(lowered ? { chargedUsd: usd } : {}), note } };
}

// The most a conversion waits for its place and its run before the model's
// own picture is served instead; shortened to what the CDN wait leaves.
const FORMAT_CONVERT_MAX_WAIT_MS = 10_000;
const SNIFFED_MEDIA_TYPES = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif", bmp: "image/bmp", tiff: "image/tiff" };

/** The served picture in the requested format, as `{ picture, applied, note }`:
 *  as it came when the bytes already are that format, else re-encoded off the
 *  main thread at the same size (the image pool's bounded workers and queue).
 *  The upstream has answered by now and, on a run settled first, the buyer has
 *  paid, so the conversion never fails the call: a pool that is busy, a
 *  conversion past its wait or a picture the converter cannot read serves the
 *  model's own picture with applied false, its real media_type and why. No
 *  further link is bought for a conversion. */
async function pictureInFormat(first, format, req) {
  const buf = Buffer.from(first.b64_json, "base64");
  const got = sniffFormat(buf);
  if (got === format) return { picture: { b64_json: first.b64_json, media_type: IMAGE_FORMAT_MEDIA_TYPES[format] }, applied: true };
  const left = cdnSyncLeftMs(req);
  const waitMs = left == null ? FORMAT_CONVERT_MAX_WAIT_MS : Math.max(1_000, Math.min(FORMAT_CONVERT_MAX_WAIT_MS, left - CDN_LINK_TAIL_MS));
  let timer = null;
  let out = null, why = null;
  try {
    const job = runImageOffThread({ op: "convert", buffer: buf, params: { format, quality: CONVERTED_JPEG_QUALITY }, timeoutMs: LARGE_JOB_TIMEOUT_MS });
    job.catch(() => {}); // a job outrun by the wait below ends on its own; nobody reads it
    out = await Promise.race([job, new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); timer.unref?.(); })]);
    if (!out) why = "the converter did not answer in time";
  } catch (e) {
    why = e?.statusCode === 503 ? "the converter was busy" : `the model's ${got === "unknown" ? "picture" : got.toUpperCase()} could not be read by the converter`;
  } finally {
    clearTimeout(timer);
  }
  const bytes = reencodedBytes(out);
  if (bytes) return { picture: { b64_json: bytes.toString("base64"), media_type: IMAGE_FORMAT_MEDIA_TYPES[format], converted_from: got }, applied: true };
  const own = SNIFFED_MEDIA_TYPES[got] || (typeof first.media_type === "string" ? first.media_type : null);
  return {
    picture: { b64_json: first.b64_json, ...(own ? { media_type: own } : {}) },
    applied: false,
    note: `${format.toUpperCase()} was not applied: ${why || "the converter returned no picture"}. This is the model's own picture${own ? ` (${own})` : ""}; the image-convert tool converts it.`,
  };
}

// The most an upscale waits for its place and its run (a 4x resample of a
// 1024 px picture measured about 6 s) before the picture is served at the
// model's own size; shortened to what the CDN wait leaves.
const UPSCALE_MAX_WAIT_MS = 15_000;
const UPSCALE_METHOD = "bicubic resampling: more pixels from the ones the model drew, no new detail";

/** A picture the image pool re-encoded, as bytes that already carry the
 *  AI-generated mark (src/ai-media-mark.js), or null. Marked here, before the
 *  one base64 encode, so the answer's mark pass reads the text's head and
 *  leaves it (a 4096 px PNG is never decoded and encoded again on the main
 *  thread); read in place, never copied. */
function reencodedBytes(out) {
  const b = out?.__binary;
  if (!(Buffer.isBuffer(b) || b instanceof Uint8Array)) return null;
  return markMediaBytes(Buffer.from(b.buffer, b.byteOffset, b.byteLength));
}

/** The served picture resampled `factor` times on our side, as `{ picture,
 *  field }`. Like a format conversion it never fails the call (the upstream
 *  has answered and, on a run settled first, the buyer has paid): a busy
 *  pool, a run past its wait, a picture already at the cap or one the
 *  decoder cannot read serves the picture as it was, with applied false and
 *  why. The container is the requested format, else the picture's own. */
async function pictureUpscaled(picture, factor, format, req) {
  const buf = Buffer.from(picture.b64_json, "base64");
  const got = sniffFormat(buf);
  const target = format || (got === "png" || got === "jpeg" ? got : null);
  const own = { picture, field: { applied: false, factor, method: UPSCALE_METHOD } };
  if (!target) return { ...own, field: { ...own.field, note: `The upscale was not applied: the model's ${got === "unknown" ? "picture" : got.toUpperCase()} cannot be read by the resampler. This is the model's own picture; send format png or jpeg with upscale.` } };
  const left = cdnSyncLeftMs(req);
  const waitMs = left == null ? UPSCALE_MAX_WAIT_MS : Math.max(1_000, Math.min(UPSCALE_MAX_WAIT_MS, left - CDN_LINK_TAIL_MS));
  let timer = null;
  let out = null, why = null;
  try {
    const job = runImageOffThread({ op: "upscale", buffer: buf, params: { factor, format: target, quality: CONVERTED_JPEG_QUALITY }, timeoutMs: LARGE_JOB_TIMEOUT_MS });
    job.catch(() => {}); // a job outrun by the wait below ends on its own; nobody reads it
    out = await Promise.race([job, new Promise((resolve) => { timer = setTimeout(() => resolve(null), waitMs); timer.unref?.(); })]);
    if (!out) why = "the resampler did not answer in time";
  } catch (e) {
    why = e?.statusCode === 503 ? "the resampler was busy" : e?.statusCode === 422 ? String(e.message) : "the picture could not be read by the resampler";
  } finally {
    clearTimeout(timer);
  }
  const bytes = reencodedBytes(out);
  if (bytes && out.width && out.height) {
    return { picture: { b64_json: bytes.toString("base64"), media_type: IMAGE_FORMAT_MEDIA_TYPES[target] }, field: { applied: true, factor, width: out.width, height: out.height, method: UPSCALE_METHOD } };
  }
  return { ...own, field: { ...own.field, note: `The upscale was not applied: ${why || "the resampler returned no picture"}. This is the model's own picture; the image-resize tool resamples it.` } };
}

function imageFilteredError(bodyText) {
  let why = "";
  try { const e = JSON.parse(bodyText)?.error; why = typeof e === "string" ? e : (e?.message || ""); } catch { why = ""; }
  const quoted = why ? `: ${redactSecrets(String(why)).slice(0, 160)}` : "";
  return withProviderRefusal(Object.assign(bad(`The provider returned no image and says its content filter stopped this prompt${quoted}.${notChargedHere()} Rephrase the prompt and try again.`, 422), { contentFiltered: true }), bodyText);
}

// ---------------------------------------------------------------------------
// Video: validate, submit, poll, download.
export function validateVideosRequest(input) {
  if (input == null || typeof input !== "object") throw bad("Request body must be a JSON object");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw bad('"prompt" is required - a text description of the clip to generate');
  if (prompt.length > VIDEOS_MAX_PROMPT_CHARS) throw bad(`Prompt too long (${prompt.length} chars). Maximum is ${VIDEOS_MAX_PROMPT_CHARS}`);
  const model = videoModelOf(input);
  const { seconds, audio } = validateVideoOptions(input);
  if (input.resolution !== undefined && String(input.resolution) !== VIDEOS_RESOLUTION) {
    throw bad(`"resolution" is locked to ${VIDEOS_RESOLUTION} on this endpoint`);
  }
  if (input.size !== undefined && !["1280x720", "720x1280", "720x720"].includes(String(input.size))) {
    throw bad('"size" must be 1280x720, 720x1280 or 720x720 (720p: landscape, portrait or square)');
  }
  if (input.n !== undefined && parseInt(input.n, 10) !== 1) throw bad('"n" is locked to 1 - the flat price is per clip');
  if (input.frame_images !== undefined || input.input_references !== undefined || input.input_reference !== undefined) {
    throw bad("Reference / frame images are not accepted on this endpoint - it is priced for text-to-video only");
  }
  if (input.response_format !== undefined && input.response_format !== "b64_json") {
    throw bad('"response_format" must be "b64_json" - the clip is returned inline, not hosted');
  }
  let aspect = input.aspect_ratio !== undefined ? String(input.aspect_ratio) : null;
  if (input.size === "720x1280") aspect = "9:16";
  if (input.size === "1280x720") aspect = "16:9";
  if (input.size === "720x720") aspect = "1:1";
  if (aspect === null) aspect = VIDEOS_ASPECT_RATIOS[0];
  if (!VIDEOS_ASPECT_RATIOS.includes(aspect)) throw bad(`"aspect_ratio" must be one of ${VIDEOS_ASPECT_RATIOS.join(", ")}`);
  // The prompt the provider receives (the no-text instruction only when asked).
  return { prompt: withNoText(prompt, readNoText(input)), aspect_ratio: aspect, seconds, audio, model };
}

/** A named `model`: only the first video model may be named (it is tried
 *  first anyway); null when none is named. The second model is a backup the
 *  route chooses itself (a failover, and the only maker of the lengths and
 *  shapes the first does not make), so a request naming it is the caller's
 *  400, refused before anything is read, sent or charged. */
function videoModelOf(input) {
  if (input.model === undefined || input.model === null || input.model === "") return null;
  const m = String(input.model).trim();
  if (m !== VIDEOS_MODEL) throw bad(`"model" may only be ${VIDEOS_MODEL}, or omitted; the second model is a backup the route chooses itself and cannot be named`);
  return m;
}

/** The image-to-video request, every check that needs no network: the
 *  prompt, the locked clip, the aspect ratio and the shape of `image`. The
 *  picture itself is read afterwards (animateImage). */
export function validateAnimateRequest(input) {
  if (input == null || typeof input !== "object" || Buffer.isBuffer(input)) throw bad("Request body must be a JSON object");
  const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt) throw bad('"prompt" is required - describe the motion: what moves, how, and how the camera moves');
  if (prompt.length > VIDEOS_MAX_PROMPT_CHARS) throw bad(`Prompt too long (${prompt.length} chars). Maximum is ${VIDEOS_MAX_PROMPT_CHARS}`);
  const model = videoModelOf(input);
  const { seconds, audio } = validateVideoOptions(input);
  if (input.resolution !== undefined && String(input.resolution) !== VIDEOS_RESOLUTION) throw bad(`"resolution" is locked to ${VIDEOS_RESOLUTION} on this endpoint`);
  if (input.n !== undefined && parseInt(input.n, 10) !== 1) throw bad('"n" is locked to 1 - the flat price is per clip');
  if (input.last_frame !== undefined || input.frame_images !== undefined || input.input_references !== undefined || input.input_reference !== undefined) {
    throw bad('Send the one picture in "image"; it becomes the first frame of the clip (no last frame or reference images on this endpoint)');
  }
  if (input.response_format !== undefined && input.response_format !== "b64_json") throw bad('"response_format" must be "b64_json" - the clip is returned inline, not hosted');
  const aspect = input.aspect_ratio !== undefined ? String(input.aspect_ratio) : null;
  if (aspect !== null && !VIDEOS_ASPECT_RATIOS.includes(aspect)) throw bad(`"aspect_ratio" must be one of ${VIDEOS_ASPECT_RATIOS.join(", ")}`);
  // The picture: base64, a data: URL, an https URL or an MCP image block,
  // read by the shared picture input (src/tools/picture-input.js).
  const image = input.image !== undefined ? input.image : input.image_url;
  if (image === undefined || image === null || image === "") throw bad('"image" is required - the picture to animate, as base64, a data: URL or an https URL (PNG or JPEG)');
  const noText = readNoText(input);
  const source = pictureSourceOf(image, { label: '"image"', maxBytes: ANIMATE_MAX_IMAGE_BYTES });
  return { prompt: withNoText(prompt, noText), aspect_ratio: aspect, source, seconds, audio, model };
}

/** The picture's bytes checked from its header, never decoded: PNG or JPEG,
 *  one IHDR or one frame header (the size any decoder reads), each side and
 *  the pixel count inside the caps. Returns { dataUrl, width, height, digest }:
 *  `digest` is the sha256 of the bytes, which the parked-job key reads in
 *  place of the data URL. */
export function animateImageFromBytes(buf) {
  return pictureFromBytes(buf, ANIMATE_PICTURE);
}

// How much of a PNG's compressed image data is inflated to check its first
// rows: at most about a thousand times this many bytes come out (deflate's
// largest ratio), so the check is a few milliseconds whatever the picture.
const ANIMATE_PNG_PROBE_BYTES = 4096;
const PNG_SAMPLES = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
/** The picture's pixel data starts as its header says, read cheaply before
 *  anything is sent to the provider (a job submitted with a picture no
 *  decoder can read is a job we may be billed for): a PNG's compressed data
 *  must inflate, its first rows must each begin with a valid filter byte, and
 *  data that ends inside the probe must hold every row the header declares;
 *  a JPEG must carry a start of scan after its frame header. Nothing is
 *  decoded to pixels. */
export function assertAnimatePixelsReadable(buf, format, width) {
  if (format === "jpeg") {
    // The top-level walk (jpegFrameHeaders) stops at the scan; a file with a
    // frame header and no scan has no picture data at all.
    const sof = buf.indexOf(Buffer.from([0xff, 0xc0])) >= 0 || buf.indexOf(Buffer.from([0xff, 0xc2])) >= 0 || buf.indexOf(Buffer.from([0xff, 0xc1])) >= 0;
    const sos = buf.indexOf(Buffer.from([0xff, 0xda]));
    if (!sof || sos < 0 || sos + 4 >= buf.length) throw bad('"image" is a JPEG with no picture data (no start of scan); send the picture itself');
    return;
  }
  if (format !== "png" || buf.length < 29) return;
  const depth = buf[24], samples = PNG_SAMPLES[buf[25]], interlaced = buf[28] === 1;
  if (!samples || ![1, 2, 4, 8, 16].includes(depth)) throw bad('"image" is a PNG whose header names no valid color type or bit depth');
  const { idat } = pngChunks(buf, { payloads: true });
  let total = 0;
  for (const d of idat) total += d.length;
  if (!total) throw bad('"image" is a PNG with no image data');
  const parts = [];
  let taken = 0;
  for (const d of idat) { if (taken >= ANIMATE_PNG_PROBE_BYTES) break; const p = d.subarray(0, ANIMATE_PNG_PROBE_BYTES - taken); parts.push(p); taken += p.length; }
  const stride = 1 + Math.ceil((width * depth * samples) / 8);
  const height = buf.readUInt32BE(20);
  const declared = interlaced ? null : stride * height;
  let rows;
  try {
    rows = inflateSync(Buffer.concat(parts), { finishFlush: zlibConstants.Z_SYNC_FLUSH, ...(declared ? { maxOutputLength: declared + 64 } : { maxOutputLength: 8 * 1048576 }) });
  } catch (e) {
    if (e?.code === "ERR_BUFFER_TOO_LARGE" && declared) throw bad('"image" is a PNG whose data inflates past the size its header declares');
    if (e?.code === "ERR_BUFFER_TOO_LARGE") return;
    throw bad('"image" is a PNG whose image data cannot be read (it does not inflate); send the picture itself');
  }
  if (interlaced) { if (rows.length && rows[0] > 4) throw bad('"image" is a PNG whose first row is not readable'); return; }
  for (let at = 0; at < rows.length; at += stride) {
    if (rows[at] > 4) throw bad('"image" is a PNG whose rows are not readable (a row starts with no valid filter); send the picture itself');
  }
  // All of the data was read: it must hold every row the header declares.
  if (total <= ANIMATE_PNG_PROBE_BYTES && rows.length < declared) throw bad(`"image" is a PNG whose data ends before its last row (it declares ${width}x${height})`);
}

/** The picture a validated request names: decoded from base64, or read from
 *  its https URL through the SSRF guard (every address checked, each redirect
 *  hop checked at connect) under the byte cap. */
export async function animateImage(source) {
  return readPicture(source, ANIMATE_PICTURE);
}

async function animateHandler(input, req, { tier = "image-animate", path = ANIMATE_PATH } = {}) {
  // The run's clock starts here: the picture's read counts against the same
  // wait as the clip (runVideoJob), so a slow picture shortens the wait
  // rather than running past the payment's settle window.
  const started = Date.now();
  if (animateWorstCaseUsd() == null) throw bad(`${path} is temporarily unavailable.`, 503);
  const user = userOf(req);
  const { prompt, aspect_ratio: asked, source, seconds, audio, model } = validateAnimateRequest(input);
  // Which models can make this clip is known before anything is read or sent
  // (the shape, when unset, follows the picture and is decided once it is read).
  if (!videoLinksFor({ seconds, audio, firstFrame: true, model, aspect: asked }).length) throw videoOptionUnavailable(path, seconds, audio, asked);
  // The key check before any read of the buyer's URL: an unconfigured server
  // fetches nothing (the submit's own check answers the same 503 later).
  if (!OPENROUTER_KEY()) throw bad("LLM gateway unavailable: this tool's upstream is not configured on this server", 503);
  // The data URL is held in one place, let go of once a model holds the job
  // (`release`), so a call waiting minutes on its clip keeps no copy.
  let picture = await animateImage(source);
  const { width, height, digest } = picture;
  const held = { url: picture.dataUrl };
  picture = null;
  // Unset, the clip keeps the picture's shape where a model makes it, else
  // takes the nearest one and says so (animateAspectFor).
  const fit = asked ? { aspect_ratio: asked, links: videoLinksFor({ seconds, audio, firstFrame: true, model, aspect: asked }), note: null } : animateAspectFor(width, height, { seconds, audio, firstFrame: true, model });
  const { aspect_ratio, links } = fit;
  if (!links.length) throw videoOptionUnavailable(path, seconds, audio, aspect_ratio);
  const frame = (url) => [{ type: "image_url", image_url: { url }, frame_type: "first_frame" }];
  const head = (link) => ({ model: link.model, prompt, duration: seconds, resolution: VIDEOS_RESOLUTION, aspect_ratio, generate_audio: audio });
  // The parked-job key reads the picture by its bytes' hash: the same picture
  // gives the same key, and the megabytes of the data URL are never serialized
  // for it. `dropAfterSubmit` names what runVideoJob lets go of once the
  // provider holds the job, so a call waiting minutes on its clip holds no copy.
  return runVideoJob({
    links,
    bodyFor: (link) => ({ ...head(link), frame_images: frame(held.url), ...(user ? { user } : {}) }),
    release: () => { held.url = null; },
    parkBody: { ...head(links[0]), frame_images: frame(`sha256:${digest}`), ...(user ? { user } : {}) },
  }, req, { tier, priceUsd: videoPriceUsd(seconds, audio), firstFrame: true, seconds, audio, aspect_ratio, aspectNote: fit.note, dropAfterSubmit: ["frame_images"], started });
}

/** No model can make this clip now (a row missing from the private table, or
 *  a model's cost above the clip's bound): a 503 before any upstream call. */
function videoOptionUnavailable(path, seconds, audio, aspect = null) {
  const shape = aspect && !VIDEO_LINKS[0].aspects.includes(aspect) ? ` ${aspect}` : "";
  const asked = seconds === VIDEOS_DURATION_SECONDS && !audio && !shape ? "" : ` for a${shape} ${seconds}-second clip${audio ? " with sound" : " without sound"}`;
  return bad(`${path} is temporarily unavailable${asked}.${notChargedHere()}${asked ? ` A ${VIDEOS_DURATION_SECONDS}-second silent clip (the default) may still be available.` : ""}`, 503);
}

// `tier`: image-animate takes a picture, so its caller may change either;
// text-to-video (v1-videos) takes only the prompt.
function videoSubmitFilteredError(bodyText, tier) {
  let why = "";
  try { const e = JSON.parse(bodyText)?.error; why = typeof e === "string" ? e : (e?.message || ""); } catch { why = ""; }
  const quoted = why ? `: ${redactSecrets(String(why)).slice(0, 160)}` : "";
  return withProviderRefusal(Object.assign(bad(`The provider returned no video and says its content filter stopped this request${quoted}.${notChargedHere()} ${ANIMATE_TIERS.has(tier) ? "Change the prompt or the picture" : "Rephrase the prompt"} and try again.`, 422), { contentFiltered: true }), bodyText);
}

async function openRouterGet(url, { timeoutMs = 30_000, accept } = {}) {
  const key = OPENROUTER_KEY();
  if (!key) throw bad("LLM gateway unavailable: this tool's upstream is not configured on this server", 503);
  try {
    return await fetch(url, { method: "GET", headers: { Authorization: `Bearer ${key}`, ...OPENROUTER_ATTRIBUTION, ...(accept ? { Accept: accept } : {}) }, signal: AbortSignal.timeout(capByCeiling(timeoutMs)) });
  } catch (e) {
    throw bad(`Upstream request failed: ${e.message}`, 504);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// A failed video job whose error names the provider's content filter: the
// error text ("Video generation completed with no output (content may have
// been filtered)"), or a moderation code on the error object
// (src/tools/content-filter.js, the rule the image routes share).
export function videoFailureFiltered(st) {
  return providerContentFiltered(st?.error);
}
const VIDEOS_MAX_POLL_FAILURES = 5;
const VIDEOS_CONTENT_RETRIES = 2;
const videoTransientStatus = (s) => s === 429 || s >= 500;
// openRouterGet throws 504 on a network error or timeout (503 when unconfigured).
const videoTransientError = (e) => e?.statusCode === 504;
const videoContentBackoffMs = (attempt) => Math.min(VIDEOS_POLL_MS(), 1_000) * (attempt + 1);

// Parked video jobs: one upstream job per identical request (same buyer, same
// locked body), kept for VIDEO_PARK_MS on the shared store so a retry on
// either replica resumes it. Only a request with a signed payer identity
// (payerFromRequest) parks or resumes: without one, two buyers sending the same
// prompt would share a key. The key is a hash; the job id is never returned.
// A retry CLAIMS the parked id before polling it (an atomic counter on the
// shared store: the first claimant gets 1), so two concurrent identical retries
// cannot both collect one clip; the loser submits its own job. Every terminal
// error releases the id; only another timeout parks it again.
const VIDEO_PARK_MS = () => Math.max(60_000, parseInt(process.env.VIDEO_PARK_MS || "1800000", 10) || 1_800_000);
const videoParkKey = (payer, body) => createHash("sha256").update(JSON.stringify({ payer, body })).digest("hex").slice(0, 32);
// A parked job's member names its model when it is not the first one: a bare
// id is a job on VIDEOS_MODEL (the form parked before the second model).
const parkMember = (model, id) => (model === VIDEOS_MODEL ? id : `${model} ${id}`);
function parseParkedMember(member) {
  if (typeof member !== "string" || !member) return null;
  const at = member.indexOf(" ");
  return at < 0 ? { member, model: VIDEOS_MODEL, id: member } : { member, model: member.slice(0, at), id: member.slice(at + 1) };
}
async function parkedVideoJob(key) {
  try {
    const r = await shared.windowRead("video-park", key, { windowMs: VIDEO_PARK_MS() });
    const last = r?.ok && Array.isArray(r.entries) && r.entries.length ? r.entries[r.entries.length - 1] : null;
    return last && typeof last.member === "string" && last.member ? last.member : null;
  } catch { return null; }
}
async function claimParkedVideoJob(key, id) {
  try {
    const r = await shared.counterAdd("video-park-claim", `${key}:${id}`, 1, VIDEO_PARK_MS());
    if (!r?.ok || r.value !== 1) return false;
    await shared.windowRemove("video-park", key, { member: id });
    return true;
  } catch { return false; }
}
async function parkVideoJob(key, id) {
  try {
    await shared.counterClear("video-park-claim", `${key}:${id}`);
    await shared.windowAdd("video-park", key, { windowMs: VIDEO_PARK_MS(), member: id });
  } catch { /* best effort */ }
}
async function unparkVideoJob(key, id) {
  try { await shared.windowRemove("video-park", key, { member: id }); } catch { /* best effort */ }
}

async function videosHandler(input, req, { tier = "v1-videos", path = "/v1/videos" } = {}) {
  const started = Date.now();
  if (videosWorstCaseUsd() == null) throw bad(`${path} is temporarily unavailable.`, 503);
  const user = userOf(req);
  const { prompt, aspect_ratio, seconds, audio, model } = validateVideosRequest(input);
  const links = videoLinksFor({ seconds, audio, model, aspect: aspect_ratio });
  if (!links.length) throw videoOptionUnavailable(path, seconds, audio, aspect_ratio);
  const bodyFor = (link) => ({ model: link.model, prompt, duration: seconds, resolution: VIDEOS_RESOLUTION, aspect_ratio, generate_audio: audio, ...(user ? { user } : {}) });
  return runVideoJob({ links, bodyFor, parkBody: bodyFor(links[0]) }, req, { tier, priceUsd: videoPriceUsd(seconds, audio), seconds, audio, aspect_ratio, started });
}

/** The lower-priced 480p clip's body: the default length, silent, 480p, no
 *  named model. Everything else is read by the shared text-to-video rules. */
function validateClipLite(input) {
  defaultClipOnly(input, VIDEOS_PATH);
  if (input == null || typeof input !== "object") throw bad("Request body must be a JSON object");
  const { model, resolution, size, ...rest } = input;
  if (model !== undefined && model !== null && model !== "") throw bad(`"model" is not accepted here: this route makes its clip on one model it chooses itself, named in the answer; omit it. To name ${VIDEOS_MODEL}, use ${VIDEOS_CLIP_PATH}`);
  if (resolution !== undefined && String(resolution) !== VIDEOS_CLIP_LITE_RESOLUTION) throw bad(`"resolution" is locked to ${VIDEOS_CLIP_LITE_RESOLUTION} on this endpoint; for ${VIDEOS_RESOLUTION}, use ${VIDEOS_CLIP_PATH}`);
  if (size !== undefined) {
    if (!Object.hasOwn(CLIP_LITE_SIZES, String(size))) throw bad(`"size" must be ${Object.keys(CLIP_LITE_SIZES).join(", ")} on this endpoint (480p); for ${VIDEOS_RESOLUTION}, use ${VIDEOS_CLIP_PATH}`);
    rest.aspect_ratio = CLIP_LITE_SIZES[String(size)];
  }
  return validateVideosRequest(rest);
}
/** One model, no failover: a submit it refuses, a failed job or a timeout ends
 *  the call with an error that is not settled on x402. */
async function clipLiteHandler(input, req) {
  const started = Date.now();
  const { prompt, aspect_ratio, seconds, audio } = validateClipLite(input);
  if (videoLinkWorstUsd(VIDEOS_CLIP_LITE_LINK) == null) throw bad(`${VIDEOS_CLIP_LITE_PATH} is temporarily unavailable.${notChargedHere()} The ${VIDEOS_RESOLUTION} clip at ${VIDEOS_CLIP_PATH} may still be available.`, 503);
  const user = userOf(req);
  const resolution = VIDEOS_CLIP_LITE_RESOLUTION;
  const bodyFor = (link) => ({ model: link.model, prompt, duration: seconds, resolution, aspect_ratio, generate_audio: audio, ...(user ? { user } : {}) });
  return runVideoJob({ links: [VIDEOS_CLIP_LITE_LINK], bodyFor, parkBody: bodyFor(VIDEOS_CLIP_LITE_LINK) }, req, { tier: "v1-videos-clip-lite", priceUsd: VIDEOS_CLIP_LITE_PRICE, seconds, audio, resolution, aspect_ratio, started });
}

// The clip's download is left this much of the run (a quarter of a short
// one): the polls end that long before the run does (videoRunEndsAt).
const VIDEO_CONTENT_RESERVE_MS = 20_000;
// No upstream request starts with less than this left of the run.
const VIDEO_MIN_STEP_MS = 250;
/** When a video run's upstream work must end (epoch ms): the route's run time
 *  on the EVM floor (src/evm-validity.js EVM_RUN_SECONDS, which a payment is
 *  checked against on arrival) less the settle margin, counted from the
 *  handler's start, so the picture's read and the submit are inside it; and
 *  never past this request's own EVM authorization budget
 *  (evmCredentialBudgetMs), so a clip is never delivered on a payment that
 *  can no longer settle. Exported for the test. */
export function videoRunEndsAt(req, tier, started = Date.now(), nowMs = Date.now()) {
  const runS = Object.hasOwn(EVM_RUN_SECONDS, tier) ? EVM_RUN_SECONDS[tier] : EVM_RUN_SECONDS["v1-videos"];
  let end = started + (runS - SETTLE_MARGIN_SECONDS) * 1000;
  try {
    const b = req && typeof req === "object" ? evmCredentialBudgetMs(req, { nowMs }) : null;
    if (b !== null && Number.isFinite(b)) end = Math.min(end, nowMs + b);
  } catch { /* no authorization to read: the route's own bound stands */ }
  return end;
}

/** One clip on the Video API: submit (or resume a parked job), poll, download.
 *  Shared by the text-to-video route and the image-to-video route: `links`
 *  are the models that may make it (videoLinksFor), `bodyFor(link)` the
 *  upstream request on one, `parkBody` what the parked-job key reads; `tier`
 *  names the route in the bound check and telemetry. `started` is the
 *  handler's start: the wait, and every upstream request's timeout, count
 *  from it (videoRunEndsAt).
 *
 *  FAILOVER. The next model is tried only when the one before billed
 *  nothing: its submit was refused before a job existed (a 4xx other than
 *  our key, balance or spend limit). A submit that ends in a 5xx or a network error may have started a
 *  job that still bills, and a job that failed may have been billed, so
 *  either ends the call. A submit every model's content filter refused is
 *  the 422 with reason content_filtered. */
async function runVideoJob({ links, bodyFor, parkBody, release }, req, { tier, priceUsd, seconds = VIDEOS_DURATION_SECONDS, audio = false, firstFrame = false, resolution = VIDEOS_RESOLUTION, aspect_ratio, aspectNote = null, dropAfterSubmit = [], started = Date.now() }) {
  const endsAt = videoRunEndsAt(req, tier, started);
  const left = () => endsAt - Date.now();
  // The polls end at the wait cap or where the download's reserve begins.
  const pollEndsAt = Math.min(started + VIDEOS_MAX_WAIT_MS(), endsAt - Math.min(VIDEO_CONTENT_RESERVE_MS, Math.max(0, endsAt - started) / 4));
  const pollLeft = () => pollEndsAt - Date.now();
  const stepMs = (capMs, leftMs) => Math.max(1, Math.min(capMs, Math.floor(leftMs)));
  // A job that outlived the last identical request is picked up again rather
  // than paid for twice: the retry the 504 asks for collects the same clip.
  const payer = payerFromRequest(req);
  const parkKey = payer ? videoParkKey(payer, parkBody) : null;
  parkBody = null;
  let job = null, body = null, served = null;
  const parked = parkKey ? parseParkedMember(await parkedVideoJob(parkKey)) : null;
  if (parked && await claimParkedVideoJob(parkKey, parked.member)) {
    job = { id: parked.id, status: "pending" };
    served = links.find((l) => l.model === parked.model) || VIDEO_LINKS.find((l) => l.model === parked.model) || links[0];
    body = { model: served.model };
  } else {
    let filtered = null;
    for (let i = 0; i < links.length && !job; i++) {
      const link = links[i];
      const last = i === links.length - 1;
      // Nothing is submitted that could not be polled inside the run.
      if (pollLeft() < VIDEO_MIN_STEP_MS) throw bad(`There is not enough of this payment's time left to make the clip.${notChargedHere()} Send the request again with a fresh payment.`, 504);
      const linkBody = bodyFor(link);
      // A thrown submit (a network error, our own timeout) may have started a
      // job, so it ends the call.
      const res = await fetchOpenRouter(linkBody, { url: OPENROUTER_VIDEOS_URL, timeoutMs: stepMs(30_000, left()) });
      if (!res.ok) {
        // A submit the provider refuses for its content filter (the image
        // routes' rule, src/tools/content-filter.js): a 422 the caller can
        // branch on, not a 502. Key, balance and rate answers are never one.
        const errText = await res.text().catch(() => "");
        if (res.status >= 400 && res.status < 500 && ![401, 402, 403, 429].includes(res.status) && providerBodyContentFiltered(errText)) filtered = errText;
        // A 4xx from submit is never billed (the Video API's billing rules); our
        // key, balance and spend-limit answers would refuse the next model too.
        const billedNothing = res.status >= 400 && res.status < 500 && ![401, 402, 403].includes(res.status);
        if (billedNothing && !last) {
          console.warn(`[videos] ${link.model} refused the submit (HTTP ${res.status}) on ${tier}; trying ${links[i + 1].model}`);
          continue;
        }
        if (filtered != null) throw videoSubmitFilteredError(filtered, tier);
        await throwUpstreamError({ status: res.status, text: async () => errText });
      }
      const text = await readUpstreamBody(res, { req });
      let parsed;
      try { parsed = JSON.parse(text); } catch { throw bad("Upstream returned non-JSON", 502); }
      job = parsed;
      body = linkBody;
      served = link;
    }
    if (!job) throw bad("No video model available", 503);
  }
  bodyFor = null;
  release?.();
  const id = typeof job?.id === "string" ? job.id : "";
  if (!id) throw bad("Upstream accepted no video job", 502);
  // The provider holds the job: the request's large parts are not read again.
  for (const k of dropAfterSubmit) delete body[k];
  // Job progress (src/job-progress.js): a no-op outside an async job or task.
  reportProgress({ stage: "submitted" }, req);
  // Only ever poll OUR upstream with our key - never a URL the response named
  // on some other host.
  const pollUrl = typeof job.polling_url === "string" && job.polling_url.startsWith(`${OPENROUTER_VIDEOS_URL}/`) ? job.polling_url : `${OPENROUTER_VIDEOS_URL}/${encodeURIComponent(id)}`;

  let status = job.status || "pending", st = job, pollFailures = 0, c;
  // The run's time is spent: a parked job is collected by the same request
  // again (the clip may already be done); without a payer the 504 asks for a new one.
  const outOfTime = (what) => {
    if (!parkKey) return bad(`${what}${notChargedHere()} Send the request again to start a new clip.`, 504);
    return Object.assign(bad(`${what}${notChargedHere()} Send the same request again, paid from the same wallet, within ${Math.round(VIDEO_PARK_MS() / 60_000)} minutes to collect this clip.`, 504), { videoParked: true, parkNow: true });
  };
  try {
  while (status !== "completed") {
    if (status === "failed") {
      const why = typeof st?.error === "string" ? st.error : (st?.error?.message || "");
      const quoted = why ? `: ${redactSecrets(String(why)).slice(0, 160)}` : "";
      // The provider's content filter stopped the clip: the prompt is what
      // has to change, so the answer is a 422 the caller can branch on
      // (reason content_filtered), not a 502 that reads as our failure.
      if (videoFailureFiltered(st)) {
        throw withProviderRefusal(Object.assign(bad(`The provider returned no video and says its content filter may have stopped it${quoted}.${notChargedHere()} ${ANIMATE_TIERS.has(tier) ? "Change the prompt or the picture" : "Rephrase the prompt"} and try again.`, 422), { contentFiltered: true }), st?.error);
      }
      throw bad(`Video generation failed upstream${quoted}.${notChargedHere()}`, 502);
    }
    if (pollLeft() <= 0) throw outOfTime(`Video generation did not finish within ${Math.max(1, Math.round((pollEndsAt - started) / 1000))} s.`);
    await sleep(stepMs(videosPollWaitMs(Date.now() - started), pollLeft()));
    // A transient poll failure (5xx, 429, network, timeout, garbled body)
    // keeps polling until the deadline; a run of them, or any other status,
    // ends the request.
    let next = null, failure = null;
    try {
      if (pollLeft() < VIDEO_MIN_STEP_MS) { await sleep(Math.max(1, pollLeft())); continue; } // too little left for a poll: the deadline check answers
      const p = await openRouterGet(pollUrl, { timeoutMs: stepMs(20_000, pollLeft()) });
      if (!p.ok && !videoTransientStatus(p.status)) await throwUpstreamError(p);
      if (!p.ok) {
        await p.text().catch(() => "");
        failure = bad(`Upstream error while polling (HTTP ${p.status})`, p.status === 429 ? 503 : 502);
      } else {
        try { next = JSON.parse(await p.text()); } catch { failure = bad("Upstream returned non-JSON while polling", 502); }
      }
    } catch (e) {
      if (!videoTransientError(e)) throw e;
      failure = e;
    }
    if (failure) {
      if (++pollFailures >= VIDEOS_MAX_POLL_FAILURES) throw failure;
      continue;
    }
    pollFailures = 0;
    st = next;
    status = st?.status || status;
    if (status !== "completed" && status !== "failed") reportProgress({ stage: "generating" }, req);
  }
  reportProgress({ stage: "downloading" }, req);

  const contentUrl = `${OPENROUTER_VIDEOS_URL}/${encodeURIComponent(id)}/content?index=0`;
  for (let attempt = 0; ; attempt++) {
    const canRetry = attempt < VIDEOS_CONTENT_RETRIES && left() > videoContentBackoffMs(attempt) + VIDEO_MIN_STEP_MS;
    if (left() < VIDEO_MIN_STEP_MS) throw outOfTime("The finished clip could not be downloaded inside this payment's time.");
    try {
      c = await openRouterGet(contentUrl, { timeoutMs: stepMs(60_000, left()) });
    } catch (e) {
      if (canRetry && videoTransientError(e)) { await sleep(videoContentBackoffMs(attempt)); continue; }
      // Our own deadline ended the download: the clip is kept for the retry.
      if (videoTransientError(e) && left() < VIDEO_MIN_STEP_MS) throw outOfTime("The finished clip could not be downloaded inside this payment's time.");
      throw e;
    }
    if (c.ok) break;
    if (canRetry && videoTransientStatus(c.status)) { await c.text().catch(() => ""); await sleep(videoContentBackoffMs(attempt)); continue; }
    await throwUpstreamError(c);
  }
  } catch (e) {
    // Out of time: the job is parked for the same request again. Any other
    // end releases the id: a terminal poll or content error, the
    // poll-failure limit, or "failed".
    if (e?.parkNow) { delete e.parkNow; await parkVideoJob(parkKey, parkMember(served.model, id)); throw e; }
    if (parkKey && !e?.videoParked) void unparkVideoJob(parkKey, parkMember(served.model, id));
    throw e;
  }
  // A clip is held to VIDEO_CLIP_MAX_BYTES, the size a job record is made to
  // keep (src/job-result-ceiling.js), before the answer and so before any
  // settlement: a larger one is the upstream's fault and is not charged.
  const declared = Number(c.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > VIDEO_CLIP_MAX_BYTES) { await c.body?.cancel?.().catch(() => {}); throw clipTooLarge(); }
  const bytes = Buffer.from(await c.arrayBuffer());
  if (bytes.length > VIDEO_CLIP_MAX_BYTES) throw clipTooLarge();
  if (!bytes.length) throw bad("Upstream returned an empty clip - retry", 502);
  reportProgress({ stage: "encoding" }, req);
  const mediaType = (c.headers?.get?.("content-type") || "video/mp4").split(";")[0].trim() || "video/mp4";

  const rawUsage = st?.usage && typeof st.usage === "object" ? st.usage : null;
  const upstreamUsd = rawUsage && typeof rawUsage.cost === "number" ? rawUsage.cost : null;
  const worstCaseUsd = videoLinkWorstUsd(served, { seconds, audio, firstFrame });
  if (upstreamUsd != null && upstreamUsd > (worstCaseUsd ?? 0) + 1e-9) {
    console.warn(`[videos] ${body.model} billed above its bound on ${tier}`);
  }
  try {
    const { capturePostHogGatewayUsage } = await import("../posthog.js");
    capturePostHogGatewayUsage({ tier, model: body.model, priceUsd, upstreamUsd, serviceTier: "default" });
  } catch { /* telemetry must never fail a served response */ }

  return {
    created: Math.floor(Date.now() / 1000),
    model: body.model,
    data: [{ b64_json: bytes.toString("base64"), media_type: mediaType, duration_seconds: seconds, resolution, aspect_ratio, audio }],
    usage: { generation_seconds: Math.round((Date.now() - started) / 1000) },
    ...(aspectNote ? { aspect_note: aspectNote } : {}),
  };
}

// ---------------------------------------------------------------------------
const SHARED_TAGS = ["ai", "generation", "gateway", "openai-compatible"];
// The 402 listing leaves out the optional output options and the no-text
// option (src/tools/no-text-option.js); every other surface lists them.
const IMAGE_TIER_LISTING_OMITS = Object.freeze([...IMAGE_LISTING_OMITS, NO_TEXT_LISTING_OMIT]);
const imageInputSchema = {
  properties: {
    prompt: { type: "string", maxLength: IMAGE_MAX_PROMPT_CHARS, description: `Text description of the image to generate (up to ${IMAGE_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
    ...imageOutputOptionProperties(),
    ...noTextProperty(),
  },
  required: ["prompt"],
};
// The judge preview's 300x300 PNG (a red square on white): small enough to ride
// in the 402's discovery block, and above the provider's 256 px minimum.
const EDIT_EXAMPLE_IMAGE = `data:image/png;base64,${examplePngBase64()}`;
// `usage` is passed through only when the provider sends it; `{ usage: false }`
// leaves it out of an example whose 402 needs the room (src/payments.js fitChallenge).
const imageOutputExample = (model, { usage = true } = {}) => ({ created: 1750000000, model, servedBy: model, failover: false, data: [{ b64_json: "/9j/4AAQ…", media_type: "image/jpeg" }], ...(usage ? { usage: { prompt_tokens: 11, completion_tokens: 4096, total_tokens: 4107 } } : {}) });

// The two video routes' length and sound inputs, price and quote, one copy.
const usdLabel = (usd) => `$${usd.toFixed(4).replace(/0{1,2}$/, "")}`;
function videoOptionsSentence() {
  return `Set seconds (${VIDEOS_MIN_SECONDS} to ${VIDEOS_MAX_SECONDS}, default ${VIDEOS_DURATION_SECONDS}) and audio (default false); the price is per second, ${usdLabel(VIDEOS_SILENT_PER_SECOND_USD)} silent or ${usdLabel(VIDEOS_AUDIO_PER_SECOND_USD)} with sound, quoted in the 402 before you pay.`;
}
function videoOptionProperties() {
  return {
    seconds: { type: "integer", minimum: VIDEOS_MIN_SECONDS, maximum: VIDEOS_MAX_SECONDS, description: `Length of the clip in seconds, ${VIDEOS_MIN_SECONDS} to ${VIDEOS_MAX_SECONDS} (default ${VIDEOS_DURATION_SECONDS}); priced per second. Veo makes ${VIDEO_LINKS[0].durations.join(", ")}; another length comes from the second model alone, with no failover. "duration" is read the same way` },
    audio: { type: "boolean", description: `true for a clip with sound (speech, effects, music from the prompt), priced at the sound rate; false or unset for a silent clip. "generate_audio" is read the same way` },
  };
}
function videoQuoteFields() {
  return {
    // Priced per request from the body: the length and sound it asks for.
    quote: (body) => videoQuoteUsd(body),
    quoteBasis: (body) => { try { const { seconds, audio } = validateVideoOptions(body || {}); return { seconds, audio }; } catch { return { seconds: VIDEOS_DURATION_SECONDS, audio: false }; } },
    quoteMaxUsd: videoPriceUsd(VIDEOS_MAX_SECONDS, true),
    quoteFormula: `${usdLabel(VIDEOS_SILENT_PER_SECOND_USD)} per second silent or ${usdLabel(VIDEOS_AUDIO_PER_SECOND_USD)} per second with sound, ${VIDEOS_MIN_SECONDS} to ${VIDEOS_MAX_SECONDS} seconds`,
  };
}

export const IMAGES_FAST_TOOLS = [
  {
    route: `POST ${IMAGES_FAST_PATH}`,
    name: "Fast image generation (OpenAI-compatible, budget)",
    slug: "v1-images-fast", aliases: ["fast-image-generation", "budget-image-generation"],
    category: "llm",
    price: "$0.020",
    description:
      `Budget text-to-image over x402 on the OpenAI images wire (prompt in, inline base64 out) at $0.02 per picture, a quarter of the flagship /v1/images/generations price. Served by FLUX.2 Klein 4B (about 2 seconds per image, 1024x1024 JPEG) with FLUX 3 Image Klein, then Recraft V4.1 Flash (WebP), as the failover. The answer names the model that served it in servedBy and sets failover to true when a failover link drew it. Send failover:false to serve only FLUX.2 Klein 4B (the call fails when it cannot answer, so a series keeps one style), and format png or jpeg to choose the container: a JPEG is converted to PNG on our side at the same size, and the WebP link is skipped. ${IMAGE_UPSCALE_SENTENCE} n locked to 1, text-to-image only, size and quality fixed. Point any OpenAI SDK's images.generate() at base_url https://agent402.tools/v1 and call /images/fast.`,
    tags: ["image-generation", "images", "text-to-image", "generate", "generate-image", "create-image", "picture", "cheap", "flux", "budget", "fast", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "A minimalist line drawing of a lighthouse at dawn" },
      inputSchema: imageInputSchema,
      listingOmitsInputs: IMAGE_TIER_LISTING_OMITS,
      output: { example: imageOutputExample(IMAGE_TIERS["v1-images-fast"].chain[0].model) },
    },
    handler: (input, req) => imageTierHandler("v1-images-fast", input, req),
  },
  {
    route: `POST ${IMAGES_PRO_PATH}`,
    name: "Pro image generation (OpenAI-compatible)",
    slug: "v1-images-pro", aliases: ["pro-image-generation"],
    category: "llm",
    price: "$0.050",
    description:
      `Higher-fidelity text-to-image over x402 on the OpenAI images wire (prompt in, inline base64 out) at $0.05 per picture. Served by FLUX.2 Pro (about 9 seconds per image, 1024x1024 JPEG) with FLUX 3 Image Klein as the failover. The answer names the model that served it in servedBy and sets failover to true when a failover link drew it. When FLUX 3 Image Klein draws it, prepaid credits pay ${usdText(IMAGE_TIERS["v1-images-fast"].price)}, its own price; an x402 payment (exact, signed before the model is chosen) stays at the list price, and the answer's charge field says which. Send failover:false to serve only FLUX.2 Pro (the call fails when it cannot answer, so a series keeps one style), and format png for a PNG (FLUX.2 Pro makes it itself; the failover's JPEG is converted on our side at the same size). ${IMAGE_UPSCALE_SENTENCE} n locked to 1, text-to-image only, size and quality fixed. Point any OpenAI SDK's images.generate() at base_url https://agent402.tools/v1 and call /images/pro.`,
    tags: ["image-generation", "images", "text-to-image", "generate", "generate-image", "create-image", "picture", "flux", "pro", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "A photorealistic still life of a brass astrolabe on a walnut desk" },
      inputSchema: imageInputSchema,
      listingOmitsInputs: IMAGE_TIER_LISTING_OMITS,
      output: { example: imageOutputExample(IMAGE_TIERS["v1-images-pro"].chain[0].model) },
    },
    handler: (input, req) => imageTierHandler("v1-images-pro", input, req),
  },
  {
    route: `POST ${IMAGES_EDIT_PATH}`,
    name: "Image edit (OpenAI-compatible)",
    slug: "v1-images-edit", aliases: ["image-edit", "edit-image"],
    category: "llm",
    price: "$0.020",
    description:
      `Edit an image with a prompt (model-backed) over x402 on the OpenAI images.edit wire (reference images and a prompt in, inline base64 out) at $0.02 per picture. Send one to ${IMAGE_EDIT_MAX_REFS} PNG or JPEG reference images (${IMAGE_EDIT_MIN_SIDE} px a side or more, up to ${IMAGE_EDIT_MAX_REF_BYTES / 1048576} MB each) as https URLs, base64 or data: URLs in JSON, or one as a multipart "image" file. Send each picture at its original size, or its https URL: a shrunken copy comes back soft. The output is one JPEG of about one megapixel that follows the first reference's aspect ratio. Served by FLUX 3 Image Klein in about 10 seconds; the answer names it in servedBy. Send format png for a PNG, converted on our side at the same size. ${IMAGE_UPSCALE_SENTENCE} No mask: describe the change in the prompt. n locked to 1; a failed generation is not charged on x402. ${SETTLE_FIRST_SENTENCE} Point any OpenAI SDK's images.edit() at base_url https://agent402.tools/v1.`,
    tags: ["image-edit", "edit-image", "images", "image-to-image", "inpainting", "retouch", "photo-edit", "flux", "klein", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "Turn the red square into a ripe red apple with a soft shadow", image: EDIT_EXAMPLE_IMAGE },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: 4000, description: `What to change (up to ${IMAGE_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
          image: {
            oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1, maxItems: IMAGE_EDIT_MAX_REFS }],
            description: `One to ${IMAGE_EDIT_MAX_REFS} reference images, each an https URL, base64 or a data: URL (PNG or JPEG, at least ${IMAGE_EDIT_MIN_SIDE}x${IMAGE_EDIT_MIN_SIDE}, up to ${IMAGE_EDIT_MAX_REF_BYTES / 1048576} MB each). Send the original, not a shrunken copy: the edit keeps only the detail it is given.`,
          },
          ...imageOutputOptionProperties(),
          ...noTextProperty(),
        },
        required: ["prompt", "image"],
      },
      listingOmitsInputs: IMAGE_TIER_LISTING_OMITS,
      output: { example: imageOutputExample(IMAGE_TIERS["v1-images-edit"].chain[0].model) },
    },
    validateUpload: (req) => { validateImageTierRequest(editInputFromMultipart(req) || {}, "v1-images-edit"); },
    handler: (input, req) => imageTierHandler("v1-images-edit", editInputFromMultipart(req) || input, req),
  },
  {
    route: `POST ${IMAGES_EDIT_PRO_PATH}`,
    name: "Image edit pro (OpenAI-compatible)",
    slug: "v1-images-edit-pro", aliases: ["image-edit-pro", "edit-image-pro"],
    category: "llm",
    price: "$0.060",
    modelBacked: true,
    description:
      `Higher-fidelity image edit (model-backed) over x402 on the OpenAI images.edit wire at ${usdText(IMAGE_TIERS["v1-images-edit-pro"].price)} per picture, for a series that keeps one character or style: send the same reference pictures (a character sheet, earlier pages) with each prompt. One to ${IMAGE_EDIT_MAX_REFS} PNG or JPEG references (${IMAGE_EDIT_MIN_SIDE} px a side or more, up to ${IMAGE_EDIT_MAX_REF_BYTES / 1048576} MB each) as https URLs, base64 or data: URLs in JSON, or one as a multipart "image" file. Served by FLUX 3.1 Image at high quality and its ${EDIT_PRO_RESOLUTION} resolution setting, with no failover model, so every picture comes from the one model; the answer names it in servedBy. Output is one JPEG (format png for a PNG, made by the model) that follows the first reference's aspect ratio. ${IMAGE_UPSCALE_SENTENCE} No mask: describe the change in the prompt. n locked to 1; a failed generation is not charged on x402. ${SETTLE_FIRST_SENTENCE} Point any OpenAI SDK's images.edit() at base_url https://agent402.tools/v1/pro.`,
    tags: ["image-edit", "edit-image", "images", "image-to-image", "character-consistency", "multi-reference", "print", "flux", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "Turn the red square into a ripe red apple with a soft shadow", image: EDIT_EXAMPLE_IMAGE },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: 4000, description: `What to draw or change, naming what must stay the same as the references (up to ${IMAGE_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
          image: {
            oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, minItems: 1, maxItems: IMAGE_EDIT_MAX_REFS }],
            description: `One to ${IMAGE_EDIT_MAX_REFS} reference images, each an https URL, base64 or a data: URL (PNG or JPEG, at least ${IMAGE_EDIT_MIN_SIDE}x${IMAGE_EDIT_MIN_SIDE}, up to ${IMAGE_EDIT_MAX_REF_BYTES / 1048576} MB each). Send the same ones with every picture of a series.`,
          },
          ...imageOutputOptionProperties(),
          ...noTextProperty(),
        },
        required: ["prompt", "image"],
      },
      listingOmitsInputs: IMAGE_TIER_LISTING_OMITS,
      output: { example: imageOutputExample(IMAGE_TIERS["v1-images-edit-pro"].chain[0].model) },
    },
    validateUpload: (req) => { validateImageTierRequest(editInputFromMultipart(req) || {}, "v1-images-edit-pro"); },
    handler: (input, req) => imageTierHandler("v1-images-edit-pro", editInputFromMultipart(req) || input, req),
  },
  {
    route: `POST ${VIDEOS_PATH}`,
    name: "Video generation (4 to 10 second clip)",
    slug: "v1-videos",
    category: "llm",
    price: `$${VIDEOS_PRICE.toFixed(3)}`,
    ...videoQuoteFields(),
    // The default clip, quoted at the list price; the keep-alive buys it.
    fromInput: { prompt: "A paper boat drifting down a rain-soaked gutter, close up, cinematic", aspect_ratio: "16:9" },
    description:
      `Text-to-video over x402: one 720p MP4 clip (inline base64) of ${VIDEOS_MIN_SECONDS} to ${VIDEOS_MAX_SECONDS} seconds, silent or with sound, from Veo 3.1 Lite with Grok Imagine Video 1.5 Lite as the failover (a backup; \"model\" cannot name it). ${videoOptionsSentence()} aspect_ratio is 16:9 (default) or 9:16; 1:1, 4:3, 3:4, 3:2 and 2:3 come from the second model alone. The default clip at a fixed price is ${VIDEOS_CLIP_PATH}. The call returns when the clip is ready, up to 4 minutes. A failed or timed-out generation is not charged on x402 (a filtered one answers 422 with reason content_filtered); after a timeout, a wallet payer can resend it unchanged to collect the same clip.`,
    tags: ["video-generation", "video", "videos", "text-to-video", "generate", "generate-video", "create-video", "clip", "animation", "veo", "grok", "audio", "sound", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      // Short: the 402 listing carries it beside the input bounds and the
      // listing text inside the per-route budget (fromInput is the full one).
      input: { prompt: "A paper boat in the rain" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: VIDEOS_MAX_PROMPT_CHARS, description: `Text description of the clip (up to ${VIDEOS_MAX_PROMPT_CHARS.toLocaleString()} chars). With audio, describe the sound too: dialogue, effects, music` },
          aspect_ratio: { type: "string", enum: VIDEOS_ASPECT_RATIOS, description: "16:9 (default, 1280x720) or 9:16 (720x1280); 1:1, 4:3, 3:4, 3:2 and 2:3 are made by the second model alone" },
          ...videoOptionProperties(),
          ...noTextProperty("clip"),
        },
        required: ["prompt"],
      },
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      output: { example: { created: 1750000000, model: VIDEOS_MODEL, data: [{ b64_json: "AAAAIGZ0eXBpc29t…", media_type: "video/mp4", duration_seconds: 4, resolution: "720p", aspect_ratio: "16:9", audio: false }], usage: { generation_seconds: 40 } } },
    },
    handler: videosHandler,
  },
  {
    route: `POST ${ANIMATE_PATH}`,
    name: "Image to video (4 to 10 seconds)",
    slug: "image-animate", aliases: ["image-to-video", "animate-image"],
    category: "llm",
    price: `$${ANIMATE_PRICE.toFixed(3)}`,
    ...videoQuoteFields(),
    // The default clip, quoted at the list price; the keep-alive buys it.
    fromInput: { prompt: "The red square slowly rises and spins as the camera pushes in", image: EDIT_EXAMPLE_IMAGE },
    modelBacked: true,
    description:
      `Animate a still picture (model-backed) over x402: send a PNG or JPEG (https URL, base64 or data: URL; up to ${ANIMATE_MAX_IMAGE_BYTES / 1048576} MB, at least ${ANIMATE_MIN_SIDE} px a side) with a motion prompt and get one 720p MP4 (inline base64) that opens on it, from Veo 3.1 Lite with Grok Imagine Video 1.5 Lite as the failover (a backup; "model" cannot name it). ${videoOptionsSentence()} It keeps the picture's shape or the nearest one made (aspect_note). Fixed-price default clip: ${ANIMATE_CLIP_PATH}. A failed or timed-out generation is not charged on x402 (a filtered one answers 422 with reason content_filtered); after a timeout, a wallet payer can resend it unchanged to collect the same clip.`,
    tags: ["image-to-video", "animate", "animate-image", "photo-to-video", "video-generation", "video", "clip", "animation", "veo", "grok", "audio", "sound", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "The red square slowly rises and spins as the camera pushes in", image: EDIT_EXAMPLE_IMAGE },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: VIDEOS_MAX_PROMPT_CHARS, description: `The motion to add: what moves, how, and how the camera moves (up to ${VIDEOS_MAX_PROMPT_CHARS.toLocaleString()} chars). With audio, describe the sound too` },
          image: { type: "string", description: `The picture that opens the clip: an https URL (fastest from a chat app, and the original size), base64 or a data: URL. PNG or JPEG, up to ${ANIMATE_MAX_IMAGE_BYTES / 1048576} MB, ${ANIMATE_MIN_SIDE} to ${ANIMATE_MAX_SIDE.toLocaleString()} px a side` },
          aspect_ratio: { type: "string", enum: VIDEOS_ASPECT_RATIOS, description: "16:9 (1280x720) or 9:16 (720x1280); 1:1, 4:3, 3:4, 3:2 and 2:3 are made by the second model alone. Unset, the clip keeps the picture's shape, or takes the nearest one that can be made and says so in aspect_note" },
          ...videoOptionProperties(),
          ...noTextProperty("clip"),
        },
        required: ["prompt", "image"],
      },
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      output: { example: { created: 1750000000, model: VIDEOS_MODEL, data: [{ b64_json: "AAAAIGZ0eXBpc29t…", media_type: "video/mp4", duration_seconds: 4, resolution: "720p", aspect_ratio: "16:9", audio: false }], usage: { generation_seconds: 40 } } },
    },
    handler: animateHandler,
  },
  {
    route: `POST ${VIDEOS_CLIP_PATH}`,
    name: "Video clip (4 seconds, fixed price)",
    slug: "v1-videos-clip",
    category: "llm",
    price: `$${VIDEOS_CLIP_PRICE.toFixed(3)}`,
    modelBacked: true,
    description:
      `Text-to-video (model-backed) over x402 at a fixed price: one silent ${VIDEOS_DURATION_SECONDS}-second 720p clip (MP4, inline base64) for $${VIDEOS_CLIP_PRICE.toFixed(2)}, from Veo 3.1 Lite with Grok Imagine Video 1.5 Lite as the failover. aspect_ratio is 16:9 (default) or 9:16; 1:1, 4:3, 3:4, 3:2 and 2:3 come from the second model alone. For a longer clip or sound, priced per second, use ${VIDEOS_PATH}. The call returns when the clip is ready, up to 4 minutes. A failed or timed-out generation is not charged on x402 (a filtered one answers 422 with reason content_filtered); after a timeout, a wallet payer can resend it unchanged to collect the same clip.`,
    tags: ["video-generation", "video", "videos", "text-to-video", "generate", "generate-video", "create-video", "clip", "fixed-price", "veo", "grok", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "A paper boat drifting down a rain-soaked gutter, close up, cinematic", aspect_ratio: "16:9" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: VIDEOS_MAX_PROMPT_CHARS, description: `Text description of the clip (up to ${VIDEOS_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
          aspect_ratio: { type: "string", enum: VIDEOS_ASPECT_RATIOS, description: "16:9 (default, 1280x720) or 9:16 (720x1280); 1:1, 4:3, 3:4, 3:2 and 2:3 are made by the second model alone" },
          ...noTextProperty("clip"),
        },
        required: ["prompt"],
      },
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      output: { example: { created: 1750000000, model: VIDEOS_MODEL, data: [{ b64_json: "AAAAIGZ0eXBpc29t…", media_type: "video/mp4", duration_seconds: 4, resolution: "720p", aspect_ratio: "16:9", audio: false }], usage: { generation_seconds: 40 } } },
    },
    handler: (input, req) => videosHandler(defaultClipOnly(input, VIDEOS_PATH), req, { tier: "v1-videos-clip", path: VIDEOS_CLIP_PATH }),
  },
  {
    route: `POST ${VIDEOS_CLIP_LITE_PATH}`,
    name: "Video clip lite (4 seconds, 480p)",
    slug: "v1-videos-clip-lite",
    category: "llm",
    price: `$${VIDEOS_CLIP_LITE_PRICE.toFixed(3)}`,
    modelBacked: true,
    description:
      `Text to video (model-backed) over x402 at the lowest text-to-video price here: one silent ${VIDEOS_DURATION_SECONDS}-second ${VIDEOS_CLIP_LITE_RESOLUTION} clip (MP4, inline base64) for $${VIDEOS_CLIP_LITE_PRICE.toFixed(2)}, for drafts, previews and many clips at once. One model makes it, Grok Imagine Video 1.5 Lite, with no failover: if it fails, the call answers an error and no other model is tried. The answer names the model; a request cannot. aspect_ratio is 16:9 (default, 848x480), 9:16, 1:1, 4:3, 3:4, 3:2 or 2:3. For ${VIDEOS_RESOLUTION} with a failover model, use ${VIDEOS_CLIP_PATH}; for a longer clip or sound, ${VIDEOS_PATH}. The call returns when the clip is ready, usually in about 30 seconds and at most 4 minutes. A failed or timed-out generation is not charged on x402 (a filtered one answers 422 with reason content_filtered); after a timeout, a wallet payer can resend it unchanged to collect the same clip.`,
    tags: ["video-generation", "video", "videos", "text-to-video", "generate", "generate-video", "create-video", "clip", "cheap", "budget", "480p", "fixed-price", "grok", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "A paper boat drifting down a rain-soaked gutter, close up, cinematic", aspect_ratio: "16:9" },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: VIDEOS_MAX_PROMPT_CHARS, description: `Text description of the clip (up to ${VIDEOS_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
          aspect_ratio: { type: "string", enum: VIDEOS_ASPECT_RATIOS, description: "The clip's shape; 16:9 (848x480) when unset" },
          ...noTextProperty("clip"),
        },
        required: ["prompt"],
      },
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      output: { example: { created: 1750000000, model: VIDEOS_CLIP_LITE_LINK.model, data: [{ b64_json: "AAAAIGZ0eXBpc29t…", media_type: "video/mp4", duration_seconds: 4, resolution: VIDEOS_CLIP_LITE_RESOLUTION, aspect_ratio: "16:9", audio: false }], usage: { generation_seconds: 30 } } },
    },
    handler: clipLiteHandler,
  },
  {
    route: `POST ${ANIMATE_CLIP_PATH}`,
    name: "Image to video clip (4 seconds, fixed price)",
    slug: "image-animate-clip",
    category: "llm",
    price: `$${ANIMATE_CLIP_PRICE.toFixed(3)}`,
    modelBacked: true,
    description:
      `Animate a still picture (model-backed) over x402 at a fixed price: send a PNG or JPEG (an https URL, base64 or a data: URL; up to ${ANIMATE_MAX_IMAGE_BYTES / 1048576} MB, ${ANIMATE_MIN_SIDE} px a side or more) with a motion prompt, and get one silent ${VIDEOS_DURATION_SECONDS}-second 720p clip (MP4, inline base64) that opens on it, for $${ANIMATE_CLIP_PRICE.toFixed(2)}. It keeps the picture's shape or the nearest one made (aspect_note). For a longer clip or sound, priced per second, use ${ANIMATE_PATH}. Returns when the clip is ready, up to 4 minutes. A failed or timed-out generation is not charged on x402 (a filtered one answers 422 with reason content_filtered); after a timeout, a wallet payer can resend it unchanged to collect the same clip.`,
    tags: ["image-to-video", "animate", "animate-image", "photo-to-video", "video-generation", "video", "clip", "fixed-price", "veo", "grok", ...SHARED_TAGS],
    discovery: {
      bodyType: "json",
      input: { prompt: "The red square slowly rises and spins as the camera pushes in", image: EDIT_EXAMPLE_IMAGE },
      inputSchema: {
        properties: {
          prompt: { type: "string", maxLength: VIDEOS_MAX_PROMPT_CHARS, description: `The motion to add: what moves, how, and how the camera moves (up to ${VIDEOS_MAX_PROMPT_CHARS.toLocaleString()} chars)` },
          image: { type: "string", description: `The picture that opens the clip: an https URL (fastest from a chat app, and the original size), base64 or a data: URL. PNG or JPEG, up to ${ANIMATE_MAX_IMAGE_BYTES / 1048576} MB, ${ANIMATE_MIN_SIDE} to ${ANIMATE_MAX_SIDE.toLocaleString()} px a side` },
          aspect_ratio: { type: "string", enum: VIDEOS_ASPECT_RATIOS, description: "16:9 (1280x720) or 9:16 (720x1280); 1:1, 4:3, 3:4, 3:2 and 2:3 are made by the second model alone. Unset, the clip keeps the picture's shape, or takes the nearest one that can be made and says so in aspect_note" },
          ...noTextProperty("clip"),
        },
        required: ["prompt", "image"],
      },
      listingOmitsInputs: [NO_TEXT_LISTING_OMIT],
      output: { example: { created: 1750000000, model: VIDEOS_MODEL, data: [{ b64_json: "AAAAIGZ0eXBpc29t…", media_type: "video/mp4", duration_seconds: 4, resolution: "720p", aspect_ratio: "16:9", audio: false }], usage: { generation_seconds: 40 } } },
    },
    handler: (input, req) => animateHandler(defaultClipOnly(input, ANIMATE_PATH), req, { tier: "image-animate-clip", path: ANIMATE_CLIP_PATH }),
  },
];

/** Routes whose upstream job is parked and resumed across calls, so they are
 *  never settled first (src/settle-first-tools.js): a resend collects the
 *  job a timed-out call left running. */
export const PARKED_VIDEO_SLUGS = new Set(["v1-videos", "image-animate", "v1-videos-clip", "image-animate-clip", "v1-videos-clip-lite"]);
