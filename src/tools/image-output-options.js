// The two output options every image tier reads (src/tools/llm-images-fast-kit.js,
// and the flagship /v1/images/generations route in src/tools/llm-gateway-kit.js,
// which imports this module and not the kit, so neither import is a cycle):
//
//   failover: false  serve only the tier's first model. A buyer making a series
//                    (a book, a set of product shots) keeps one model's style:
//                    when the first model cannot answer, the call fails rather
//                    than drawing the picture on another model. Unset or true:
//                    the tier walks its chain as it always has.
//   format           "png" or "jpeg" ("jpg" reads as jpeg; OpenAI's
//                    `output_format` is read the same way for those two
//                    values). Unset: the tier answers in the container its
//                    model sends, exactly as before. Set: a link that makes the
//                    format itself is asked for it; any other answer is
//                    re-encoded on our side (src/tools/image-pool.js), and a
//                    link whose container that encoder cannot read is not used.
//
//   upscale          2, 3 or 4: the served picture is resampled on our side
//                    (bicubic, src/tools/image-ops.js op "upscale") to that
//                    many times its width and height, the long side stopping
//                    at 4096 px. Resampling adds pixels, not detail: for a
//                    print size it is the step after the model's own output.
//                    Unset: the model's own size, exactly as before.
//
// All three are read before anything is bought, so a bad value is the caller's 400
// and nothing is charged. None changes the price or what the upstream bills:
// the size the model draws stays the one each link's bound was measured at.
const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });

export const IMAGE_OUTPUT_FORMATS = Object.freeze(["png", "jpeg"]);
export const IMAGE_FORMAT_MEDIA_TYPES = Object.freeze({ png: "image/png", jpeg: "image/jpeg" });
const FORMAT_ALIASES = { png: "png", jpeg: "jpeg", jpg: "jpeg" };
// The JPEG quality a converted picture is written at: a print buyer asked for it.
export const CONVERTED_JPEG_QUALITY = 95;

function readFailover(input) {
  const v = input.failover;
  if (v === undefined || v === null) return true;
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  throw bad('"failover" must be true (the default: walk to the tier\'s failover model when the first cannot answer) or false (serve only the first model; the call fails if it cannot answer)');
}

function readOneFormat(v, field) {
  if (typeof v !== "string") throw bad(`"${field}" must be "png" or "jpeg"`);
  const f = FORMAT_ALIASES[v.trim().toLowerCase()];
  if (!f) throw bad(`"${field}" must be "png" or "jpeg" (got ${JSON.stringify(v.slice(0, 20))})`);
  return f;
}

function readFormat(input) {
  const own = input.format === undefined || input.format === null || input.format === "" ? null : readOneFormat(input.format, "format");
  // OpenAI's own field: read only for the two values it shares with `format`,
  // so a client that sends another value by habit is answered as before.
  const raw = input.output_format;
  const openai = typeof raw === "string" && FORMAT_ALIASES[raw.trim().toLowerCase()] ? FORMAT_ALIASES[raw.trim().toLowerCase()] : null;
  if (own && openai && own !== openai) throw bad('"format" and "output_format" name different formats; send one');
  return own || openai;
}

export const IMAGE_UPSCALE_FACTORS = Object.freeze([2, 3, 4]);
export const IMAGE_UPSCALE_MAX_SIDE = 4096;
function readUpscale(input) {
  const v = input.upscale;
  if (v === undefined || v === null || v === "" || v === 1 || v === "1" || v === false) return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*[234]\s*x?\s*$/i.test(v) ? parseInt(v, 10) : NaN;
  if (!IMAGE_UPSCALE_FACTORS.includes(n)) throw bad(`"upscale" must be ${IMAGE_UPSCALE_FACTORS.join(", ")} (times the width and height, resampled on our side, the long side at most ${IMAGE_UPSCALE_MAX_SIDE} px), or omitted`);
  return n;
}

/** `{ failover, format, upscale }` of a request body: failover a boolean (true
 *  unless the body says false), format "png", "jpeg" or null (unset), upscale
 *  2, 3, 4 or null (unset). */
export function imageOutputOptions(input) {
  if (input == null || typeof input !== "object") return { failover: true, format: null, upscale: null };
  return { failover: readFailover(input), format: readFormat(input), upscale: readUpscale(input) };
}

/** The two fields are optional and the image tiers' 402s have no room left
 *  for them beside the prompt's own description and bounds
 *  (scripts/test-bazaar-listing-parity.js): the 402 listing leaves them out
 *  (`listingOmitsInputs`, src/payments.js) and every other surface lists them. */
export const IMAGE_LISTING_OMITS = Object.freeze(["failover", "format", "upscale"]);

/** The two fields' input schema, one copy for every tier's listing. */
export function imageOutputOptionProperties() {
  return {
    failover: { type: "boolean", description: "Optional - false serves only the tier's first model and fails the call when it cannot answer, so a series keeps one style; default true walks to the failover model" },
    format: { type: "string", enum: [...IMAGE_OUTPUT_FORMATS], description: "Optional - png or jpeg; unset keeps the model's own format. A picture the model sends in another format is converted on our side at the same size" },
    upscale: { type: "integer", enum: [...IMAGE_UPSCALE_FACTORS], description: `Optional - 2, 3 or 4 times the width and height, resampled on our side (bicubic: more pixels, no new detail), the long side at most ${IMAGE_UPSCALE_MAX_SIDE} px; same price. Unset keeps the model's own size` },
  };
}

/** The listing sentence naming the upscale option, one copy for every tier. */
export const IMAGE_UPSCALE_SENTENCE = `Send upscale 2, 3 or 4 for a picture that many times wider and taller, resampled on our side at the same price (the long side at most ${IMAGE_UPSCALE_MAX_SIDE} px; bicubic resampling adds pixels, not detail).`;
