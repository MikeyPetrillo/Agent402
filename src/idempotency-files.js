// A paid answer that is not JSON (a picture, a PDF, a sound), and the word
// that a call was paid for when its answer cannot be sent again
// (src/idempotency.js).
//
// A repeat of a keyed call used to find JSON answers only, so a file whose
// connection was cut ran again, and on a credits key was charged again. Now:
//
//   - the FILE is kept like any answer, for the replay window and under the
//     same bound: inline in the shared store when it is small, else by
//     reference in a private file on this server (src/idempotency-large.js);
//   - a NOTE is written beside every charged answer that is not simply inline
//     JSON: that the call was charged, whether the whole answer went out, and
//     the debt booked for it if there is one. A repeat that finds the note and
//     no answer (a stream, one past the bound, one this replica does not hold)
//     is told so with a 409 and runs nothing.
//
// Both live under keys of their own: a build without this module, sharing the
// store during a deploy, serves whatever it finds under an answer's key as
// that answer's JSON.
import { isLargeBody } from "./idempotency-large.js";
import { IDEM_INLINE_MAX_BYTES } from "./idempotency-limits.js";
import { answerHeaderNamesOf } from "./answer-headers.js";
import { sendFileBytes } from "./job-read-budget.js";

export const FILE_SUFFIX = ":bytes";
export const NOTE_SUFFIX = ":taken";
const FILE = "__a402File";
const NOTE = "__a402Taken";
const HEADER_MAX = 16_000;
/** IDEM_KEEP_FILES=off keeps no file: a repeat is then told the call was charged. */
export const keepingFiles = () => String(process.env.IDEM_KEEP_FILES || "").trim().toLowerCase() !== "off";

export const fileOf = (hit) => (hit && typeof hit === "object" && hit[FILE] === 1 ? hit : null);
export const noteOf = (hit) => (hit && typeof hit === "object" && hit[NOTE] === 1 ? hit : null);

/** The headers that are part of a file's answer: the ones its handler set. */
function headersOf(req, res, also) {
  const out = { ...(also || {}) };
  for (const h of [...answerHeaderNamesOf(req), "content-disposition"]) {
    const v = res.getHeader(h);
    if (typeof v === "string" && v && v.length <= HEADER_MAX) out[h] = v;
  }
  return out;
}
/** Keep `bytes` for `key`. Resolves whether they are kept. */
export async function keepFile(store, key, { req, res, bytes, headers = null, maxBytes }) {
  if (!keepingFiles() || !Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes) return false;
  const shell = { [FILE]: 1, type: String(res.getHeader("Content-Type") || "application/octet-stream"), headers: headersOf(req, res, headers) };
  const around = Buffer.byteLength(JSON.stringify(shell), "utf8") + 16, asText = Math.ceil(bytes.length / 3) * 4;
  try {
    if (asText + around <= IDEM_INLINE_MAX_BYTES) return (await store.set(key + FILE_SUFFIX, { ...shell, b64: bytes.toString("base64") }, asText + around)) !== false;
    if (typeof store.largeAnswers !== "function") return false;
    return (await store.set(key + FILE_SUFFIX, { ...shell, bytes: null }, bytes.length + around, { text: bytes, part: ["bytes"], byReference: true })) === true;
  } catch { return false; }
}
/** Send a kept file again, as it was sent. */
export function sendKeptFile(res, file) {
  for (const [h, v] of Object.entries(file.headers || {})) if (typeof v === "string") res.setHeader(h, v);
  res.setHeader("Content-Type", file.type);
  if (typeof file.b64 === "string") return res.send(Buffer.from(file.b64, "base64"));
  if (!isLargeBody(file.bytes)) throw new Error("a kept file has no bytes");
  res.setHeader("Content-Length", String(file.bytes.bytes));
  return file.bytes.file ? sendFileBytes(res, file.bytes.file, file.bytes.bytes, file.bytes.pace) : res.end(file.bytes.data);
}
/** What a kept file says of itself, for the checks a replay passes. */
export const fileFieldsOf = (file) => {
  const model = Object.entries(file.headers || {}).find(([h]) => h.toLowerCase() === "x-agent402-model")?.[1];
  return model ? { model } : {};
};

export const noteFor = (fields) => ({ [NOTE]: 1, at: Date.now(), ...fields });
export const putNote = (store, key, note) => Promise.resolve(store.set(key + NOTE_SUFFIX, note, Buffer.byteLength(JSON.stringify(note), "utf8"))).then((r) => r !== false, () => false);

/** The 409 for a call that was paid for and whose answer is not held here.
 *  `contact`: where to write. `fresh`: this copy carries a payment of its own. */
export function notKeptAnswer(note, { contact = null, fresh = false } = {}) {
  const write = contact ? ` write to ${contact} with the time of the call and this Idempotency-Key` : " write to the operator with the time of the call and this Idempotency-Key";
  const owed = Boolean(note.charged);
  const what = note.streamed ? "Its answer was a stream, and a stream is not kept." : "Its answer is not held here, so it cannot be sent again.";
  return {
    error: "answer_not_kept", reason: "consumed", charged: true, chargedAgain: false, refundOwed: owed,
    hint: `This call already ran and was charged once under this Idempotency-Key. ${what} This copy ran nothing and nothing more was charged${fresh ? "; the payment it carries was not taken" : ""}. ${owed
      ? `The charge is owed back to you and is repaid by hand: to ask about it,${write}.`
      : `If the answer did not reach you,${write}.`} To buy the answer again, send the call with a new Idempotency-Key: that is a new charge.`,
  };
}
