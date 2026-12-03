// The aggregator's own list of speech models and the voices each serves, read
// so the speech routes judge a link by the source and not only by the
// hand-written voice tables (SPEECH_MODELS, the named models, the /api/tts
// backups).
//
// What a fresh list changes, and nothing else:
//   - a link whose model the list no longer carries is left out of a walk
//     (it would cost a failed round trip per call);
//   - a link whose voice for this call the list no longer names is left out;
//   - a native voice the list names for a model is accepted for that model
//     though the table has not caught up.
// A walk is never emptied by it: when every link would be left out, the walk
// is the one the tables give.
//
// FAILS OPEN to the tables: before the first good read, once the last good
// read is older than MAX_AGE_MS, on an implausibly small list, on a body over
// MAX_BYTES, and per model when its voice list is absent or malformed. Our
// own egress being down never changes what a call is sent.
//
// BOUNDED: one read in flight, a timeout, a byte cap on the body, and a cap on
// the models and voices kept (only what a route can send is kept). The read
// is public (no key, no caller data) and happens on a timer, never on a
// request. Read in production only, where the routes serve with a key
// (speechListWanted); OPENROUTER_SPEECH_MODELS_URL points it at a stub (tests).
import { OPENROUTER_ATTRIBUTION } from "./openrouter-attribution.js";

const listUrl = () => process.env.OPENROUTER_SPEECH_MODELS_URL || "https://openrouter.ai/api/v1/audio/speech/models";
export const SPEECH_LIST_MIN_ENTRIES = 5;
export const SPEECH_LIST_REFRESH_MS = 60 * 60_000;
export const SPEECH_LIST_MAX_AGE_MS = 6 * 60 * 60_000;
export const SPEECH_LIST_MAX_BYTES = 2 * 1024 * 1024;
export const SPEECH_LIST_MAX_MODELS = 500;
export const SPEECH_LIST_MAX_VOICES = 2_000;
const MAX_ID_CHARS = 200;
const TIMEOUT_MS = 15_000;
// The failure monitor skips a fetch carrying this key (src/tool-failure-monitor.js).
const NO_OUTCOME = Symbol.for("agent402.noOutcome");

let state = null; // { models: Map<id, Set<string>|null>, at }
let inflight = null;
let timer = null;

/** Whether this process reads the list: a stub URL, or production with a key. */
export function speechListWanted(env = process.env) {
  if (env.OPENROUTER_SPEECH_MODELS_URL) return true;
  if (!env.OPENROUTER_API_KEY || env.X402_SYNC_ON_START === "false") return false;
  return env.NODE_ENV === "production" || env.RAILWAY_ENVIRONMENT_NAME === "production" || env.RAILWAY_ENVIRONMENT === "production";
}

/** The body as text, read under the byte cap; throws past it. */
async function boundedText(res) {
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > SPEECH_LIST_MAX_BYTES) throw new Error("body over the byte cap");
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = String(await res.text());
    if (Buffer.byteLength(text) > SPEECH_LIST_MAX_BYTES) throw new Error("body over the byte cap");
    return text;
  }
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SPEECH_LIST_MAX_BYTES) { try { await reader.cancel(); } catch { /* already closed */ } throw new Error("body over the byte cap"); }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A model row's voice ids as a Set, or null when the row does not state a
 *  usable list (absent, not an enum, too long, or a non-string entry). */
function voicesOf(row) {
  const speech = (Array.isArray(row?.output_modalities) ? row.output_modalities : []).find((m) => m?.type === "speech");
  const v = speech?.supported_parameters?.voice;
  if (v?.type !== "enum" || !Array.isArray(v.values) || !v.values.length || v.values.length > SPEECH_LIST_MAX_VOICES) return null;
  if (!v.values.every((x) => typeof x === "string" && x.length > 0 && x.length <= MAX_ID_CHARS)) return null;
  return new Set(v.values);
}

/** One read of the live list. `keep(id)` says which models' voices to hold
 *  (default: all). Answers true (read), false (unreadable; the last good read stays). */
export async function refreshSpeechList({ fetchImpl = globalThis.fetch, now = Date.now(), keep = () => true } = {}) {
  try {
    const res = await fetchImpl(listUrl(), { headers: { ...OPENROUTER_ATTRIBUTION, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS), [NO_OUTCOME]: true });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = JSON.parse(await boundedText(res));
    const rows = Array.isArray(j?.data) ? j.data : [];
    if (rows.length < SPEECH_LIST_MIN_ENTRIES || rows.length > SPEECH_LIST_MAX_MODELS) throw new Error(`implausible list (${rows.length} entries)`);
    const models = new Map();
    for (const row of rows) {
      const id = typeof row?.id === "string" ? row.id.toLowerCase() : "";
      if (!id || id.length > MAX_ID_CHARS) continue;
      models.set(id, keep(id) ? voicesOf(row) : null);
    }
    if (models.size < SPEECH_LIST_MIN_ENTRIES) throw new Error(`implausible list (${models.size} ids)`);
    state = { models, at: now };
    return true;
  } catch (e) {
    console.warn(`[speech-list] live speech model list unreadable (${String(e?.message || e).slice(0, 120)}); the speech routes use their own voice tables until a read succeeds`);
    return false;
  }
}

/** Refresh every SPEECH_LIST_REFRESH_MS, unref'd. Idempotent. */
export function startSpeechListRefresh(opts = {}) {
  if (timer) return;
  const readOnce = () => {
    if (!inflight) inflight = refreshSpeechList(opts).finally(() => { inflight = null; });
    return inflight;
  };
  readOnce().catch(() => {});
  timer = setInterval(() => { readOnce().catch(() => {}); }, SPEECH_LIST_REFRESH_MS);
  timer.unref?.();
}

const fresh = (now) => !!state && now - state.at < SPEECH_LIST_MAX_AGE_MS;

/** What the fresh list says of a model: null with no fresh list (the tables
 *  decide), else { listed, voices } where `voices` is a Set or null (the
 *  list names no usable voice list for it: the tables decide its voices). */
export function liveSpeechModel(id, now = Date.now()) {
  if (!fresh(now)) return null;
  const key = String(id || "").toLowerCase();
  return state.models.has(key) ? { listed: true, voices: state.models.get(key) } : { listed: false, voices: null };
}

/** True only when the fresh list names `voice` for `id`. */
export function liveSpeechHasVoice(id, voice, now = Date.now()) {
  return liveSpeechModel(id, now)?.voices?.has(voice) === true;
}

/** False only when the fresh list says this link cannot speak this call: the
 *  model is gone from it, or it names voices for the model and not this one. */
export function liveSpeechAllows(id, voice, now = Date.now()) {
  const live = liveSpeechModel(id, now);
  if (!live) return true;
  if (!live.listed) return false;
  return !live.voices || live.voices.has(voice);
}

/** The links of a walk the fresh list allows, in order; the walk as given
 *  when it would leave none. `links` are { model, voice } objects. */
export function guardSpeechLinks(links, now = Date.now()) {
  const kept = links.filter((l) => liveSpeechAllows(l.model, l.voice, now));
  return kept.length ? kept : links;
}

/** Test seam: `models` is { id: [voices] | null } or null to clear. */
export function _setSpeechListForTest(models, at = Date.now()) {
  state = models ? { models: new Map(Object.entries(models).map(([k, v]) => [k.toLowerCase(), v ? new Set(v) : null])), at } : null;
}
