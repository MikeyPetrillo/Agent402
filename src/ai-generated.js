// The machine-readable AI-generated mark (EU AI Act Art. 50(2): output of a
// system that generates synthetic audio, image, video or text is marked in a
// machine-readable, detectable way). Every model-backed tool's answer carries
// it, in one form per answer shape:
//   - the response header `X-AI-Generated: true`, on every answer of a
//     model-backed route (JSON, bytes and streams alike; server.js
//     markAiAnswer, recorded as an answer header so a refused payment sends
//     none of it). It is the same header the speech tools already send on
//     audio (src/ai-voice.js AI_VOICE_HEADER), so a reader checks one name;
//   - the field `aiGenerated: true` on a JSON object answer, except on the
//     `/v1` wire routes (WIRE_PATH below), whose body is a provider's
//     published format (chat completions, Messages, Responses, Gemini,
//     embeddings, rerank, images, audio, video, the judgment wires) and
//     carries the header only. Every other `/v1` route answers our own JSON
//     (the report products: report, tables, meta) and carries the field like
//     any other answer;
//   - a byte answer (an image, audio, video) also gets the header in its own
//     headers;
//   - the generated file itself carries the mark where its format has a
//     place for it (src/ai-media-mark.js: XMP in PNG, JPEG and WebP, an ID3
//     tag on MP3, and the comment atom of an MP4 we mux with a synthetic
//     voiceover, written by ffmpeg as it writes the file, AI_MP4_COMMENT), on a byte answer and on an image inside a JSON answer
//     (`data[].b64_json`, `image`): the mark adds metadata and never
//     re-encodes the image or audio data, and a file that already carries
//     content credentials (C2PA) an upstream embedded, or XMP of its own, is
//     passed through untouched. A picture the image tiers re-encode on our
//     side before the mark (the `format` conversion and the `upscale`
//     resample, src/tools/llm-images-fast-kit.js) is a new file: an
//     upstream's content credentials are not carried into it, it carries our
//     mark, and the answer says `reencoded: true`.
// scripts/test-ai-generated.js holds every model-backed tool to it.
import { AI_VOICE_HEADER } from "./ai-voice.js";
import { markMediaBytes, markMediaBase64 } from "./ai-media-mark.js";
import { keepAnswerCharges } from "./answer-charges.js";
import { reportIsModelWritten } from "./report-disclosure.js";

export const AI_GENERATED_HEADER = AI_VOICE_HEADER; // "X-AI-Generated"
export const AI_GENERATED_FIELD = "aiGenerated";

const isPlain = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** The `/v1` paths whose body is a provider's published wire format, named
 *  one by one (a tier segment first where the gateway has tiers): the chat,
 *  Messages, Responses and Gemini wires, embeddings, rerank, the images,
 *  audio and video wires, the model list and the judgment wires (/v1/judge
 *  is the Jev wire, /v1/decisions OpenAI's). A `/v1` path not named here is
 *  our own JSON. scripts/test-ai-generated.js holds every model-backed `/v1`
 *  route in the catalog to one side: a wire here or a report product. */
export const WIRE_PATH = /^\/v1\/(?:(?:nano|auto|pro|premium|metered|grounded)\/)?(?:chat\/completions|messages|responses|gemini|embeddings|rerank|models|judge|judge\/long-context|decisions|images\/[a-z-]+|audio\/[a-z-]+|videos\/[a-z-]+)$/;
/** A route whose JSON body is a provider's wire format: header only. */
export function isWireRoute(route) {
  const m = /^(?:(?:GET|POST|PUT|DELETE|PATCH)\s+)?(\/\S*)$/.exec(String(route || "").trim());
  return Boolean(m && WIRE_PATH.test(m[1]));
}

/** `answer` with the mark: the field on a JSON object (not on a wire route),
 *  the header on a byte answer; anything else (a stream writer, a list, a
 *  non-object) unchanged. Never touches the bytes. */
export function withAiGenerated(answer, { wire = false } = {}) {
  if (!isPlain(answer) || typeof answer.__sse === "function") return answer;
  if (answer.__binary) return keepAnswerCharges(answer, { ...answer, __binary: markMediaBytes(answer.__binary, { contentType: answer.contentType ?? "" }), headers: { ...(isPlain(answer.headers) ? answer.headers : {}), [AI_GENERATED_HEADER]: "true" } });
  const marked = withMarkedMedia(answer);
  if (wire || Object.hasOwn(marked, AI_GENERATED_FIELD)) return marked;
  return keepAnswerCharges(answer, { ...marked, [AI_GENERATED_FIELD]: true });
}

/** A JSON answer whose generated images ride as base64 (the images wire's
 *  `data[].b64_json`, an image tool's `image`), each with the mark written
 *  into the file. Anything else is returned as it is. */
export function withMarkedMedia(answer) {
  let out = answer;
  if (typeof answer.image === "string") {
    const m = markMediaBase64(answer.image);
    if (m !== answer.image) out = { ...out, image: m };
  }
  if (Array.isArray(answer.data) && answer.data.some((d) => isPlain(d) && typeof d.b64_json === "string")) {
    let changed = false;
    const data = answer.data.map((d) => {
      if (!isPlain(d) || typeof d.b64_json !== "string") return d;
      const m = markMediaBase64(d.b64_json);
      if (m === d.b64_json) return d;
      changed = true;
      return { ...d, b64_json: m };
    });
    if (changed) out = { ...out, data };
  }
  return keepAnswerCharges(answer, out);
}

/** Mark every tool in `defs` that is model-backed: its handler's answers and
 *  its published JSON example. Idempotent per tool. */
export function markAiGenerated(defs) {
  for (const def of defs || []) {
    if (!def || def.modelBacked !== true || def.aiGenerated === true) continue;
    def.aiGenerated = true;
    const wire = isWireRoute(def.route);
    const ex = def.discovery?.output?.example;
    if (!wire && isPlain(ex) && !ex.__binary && (!def.mimeType || /json/i.test(def.mimeType))) def.discovery.output.example = withAiGenerated(ex);
    const inner = def.handler;
    if (typeof inner === "function") {
      const wrapped = async function aiGenerated(...args) { return withAiGenerated(await inner.apply(this, args), { wire }); };
      // Keep the marks other modules set on the handler (a budget, a ceiling).
      for (const k of Object.keys(inner)) wrapped[k] = inner[k];
      Object.defineProperty(wrapped, "toString", { value: () => String(inner) });
      def.handler = wrapped;
    }
  }
  return defs;
}

/** A served report a model wrote (a card report at /api/r/:sessionId, a
 *  monitor report at /api/m/:reportId) carries the mark like any model-backed
 *  answer: the header on `res` and the field on the body. A report our own
 *  code wrote, a pending or missing one, is returned as it is. */
export function withReportAiMark(res, body) {
  if (!isPlain(body) || body.status !== "done" || typeof body.report === "undefined" || !reportIsModelWritten(body.kind)) return body;
  try { res?.setHeader?.(AI_GENERATED_HEADER, "true"); } catch { /* headers already sent */ }
  return Object.hasOwn(body, AI_GENERATED_FIELD) ? body : { ...body, [AI_GENERATED_FIELD]: true };
}
