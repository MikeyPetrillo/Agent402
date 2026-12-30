// Join clips: several MP4 clips into one video, with an optional voiceover
// and optional captions, in one paid call.
//
// INPUT. `clips`: 2 to MAX_CLIPS https URLs of H.264 MP4 clips (the clips our
// video routes make, or any clip inside the caps), each read through the
// fetch guard (robots, the address checks, CLIP_MAX_BYTES), all together at
// most TOTAL_MAX_BYTES and MAX_SECONDS long, every clip the same width and
// height. `voiceover` (optional): text spoken by the /api/tts-lite tier's
// handler, in process, which replaces the clips' sound. `captions`
// (optional): `cues` [{ start, end, text }] or, with a voiceover, the
// voiceover's own text spread over its length; `mode` "vtt" (a WebVTT
// sidecar in the answer), "soft" (also a subtitle track inside the MP4) or
// "burn" (drawn into the picture, offered only while VIDEO_JOIN_BURN=on).
//
// NO VIDEO DECODER ON THE COPY PATH. Joining is a stream copy: each clip is
// remuxed (demuxer named: mov) into an MP4 segment, and one mux writes the
// MP4 from the segments in order through the concat demuxer (an ffconcat list
// of relative names, its segments readable only as MP4). Every
// ffmpeg call names the demuxer it reads and passes the audio-only decoder
// list (media-kit AUDIO_DECODERS) before each -i, so a clip's video stream is
// copied as packets and never decoded (scripts/test-ffmpeg-novideo.js). The
// list only allows a further decoder for "burn", which must decode and encode
// the picture: H.264 (the joined stream) and PNG (the caption images this
// module draws), and only while its switch is on.
//
// BOUNDS. The clips are read BEFORE the join slot, inside one read budget per
// run (READ_BUDGET_MS for every clip together, so a host that drips its bytes
// is cut at that deadline: a floor of CLIP_MAX_BYTES / READ_BUDGET_MS on the
// rate), and the bytes runs read at once are held to READ_INFLIGHT_MAX_BYTES
// (a caller or client address already reading or waiting to read
// READS_PER_CALLER runs, under any key the request carries, is answered 503
// before anything is paid for; a run past the bytes waits for a read place
// in fair turns, src/caller-places.js, see "the reads" below). The slot then holds only the
// ffmpeg work: one join at a time per process, in fair turns across
// callers (src/caller-turns.js: a caller's next join stands behind the
// others', and at QUEUE_MAX waiting a caller that already holds a place is
// the one answered busy), each waiting at most QUEUE_WAIT_MS. Every ffmpeg run
// has a deadline that kills it; each clip's copy is held to its own length
// (-t) and to what is left of the answer cap (-fs), sized before it is joined
// and joined by ffmpeg, never read into memory; the final output is held to the
// answer cap with -fs and sized before it is read (answer-cap.js).
//
// PAYMENT. The clips are read and checked before the voiceover's model call,
// whose settle point (src/settle-first.js, inside the speech handler) is the
// one this route settles at when a run is armed; a join with no voiceover
// makes no paid upstream call. A failure before the answer is >= 400 and is
// not charged (x402 settles after the handler).
import { execFile } from "node:child_process";
import { mkdtemp, writeFile, rm, stat } from "node:fs/promises";
import { privateWriteAtomicAsync } from "../private-file.js";
import { createCallerTurns, TurnRefused } from "../caller-turns.js";
import { placeKeysOf, createCallerPlaces, withNetworkKeys, isUnsignedPlaceKey } from "../caller-places.js";
import { admissionCallerOf, reserveFetchedBytes, currentCallerLeftSignal, ANONYMOUS_CALLER, IN_PROCESS_CALLER } from "../dispatch-caller.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "./child-env.js";
import { AUDIO_DECODERS, probeStaged } from "./media-kit.js";
import { safeFetch } from "./fetch-guard.js";
import { assertRobotsAllow } from "./robots-gate.js";
import { ANSWER_CAPS, capText, readFileWithin } from "./answer-cap.js";
import { TTS_TOOLS, makeTtsHandler } from "./tts-kit.js";
import { withAiVoice, AI_VOICE_SENTENCE } from "../ai-voice.js";
import { aiMp4MetadataArgs } from "../ai-media-mark.js";
import { underBudgetAll, capOf, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";
import { assertBeforeCeiling, capByCeiling, ceilingPassed, ceilingCutError } from "../run-ceiling.js";
import { loadJimp } from "./lazy-deps.js";
import { SETTLE_FIRST_SENTENCE } from "../settle-first-copy.js";

import { innerTool } from "../inner-tool.js";
export const VIDEO_JOIN_SLUG = "video-join";
export const VIDEO_JOIN_PATH = "/api/video-join";
export const MIN_CLIPS = 2;
export const MAX_CLIPS = 8;
export const CLIP_MAX_BYTES = 12 * 1024 * 1024;
export const TOTAL_MAX_BYTES = 24 * 1024 * 1024;
export const MAX_SECONDS = 60;
export const BURN_MAX_SECONDS = 30;
export const MAX_CUES = 60;
export const CUE_MAX_CHARS = 160;
export const VOICE_TIER = "tts-lite";
const voiceDef = TTS_TOOLS.find((t) => t.slug === VOICE_TIER);
if (!voiceDef) throw new Error(`video-join-kit: ${VOICE_TIER} missing from TTS_TOOLS`);
/** The voiceover's cap: the speech tier's own. */
export const VOICE_MAX_CHARS = voiceDef.discovery.inputSchema.properties.text.maxLength;
export const ANSWER_MAX_BYTES = ANSWER_CAPS[VIDEO_JOIN_SLUG];
const RUN_TIMEOUT_MS = 60_000;
const QUEUE_MAX = 4;
const QUEUE_WAIT_MS = 20_000;
/** Every clip of one run is read within this, outside the join slot. */
export const READ_BUDGET_MS = 20_000;
let readBudgetMs = READ_BUDGET_MS;
export function __setReadBudgetForTest(ms) { readBudgetMs = ms > 0 ? ms : READ_BUDGET_MS; }
/** The clip bytes all runs may hold at once while reading: a run holds one
 *  clip in memory at a time (each is written to disk before the next). */
export const READ_INFLIGHT_MAX_BYTES = 8 * CLIP_MAX_BYTES;
/** Runs one caller may have reading clips at once, counted under EVERY key
 *  the request carries (its signed key and its client address, an IPv6 one
 *  as its /64: src/dispatch-caller.js callerKeysOf). So one address holds at
 *  most this many of the READ_INFLIGHT_MAX_BYTES / CLIP_MAX_BYTES places
 *  whatever payment keys it uses, and one key from several addresses is
 *  bounded too. */
export const READS_PER_CALLER = 2;
/** The decoders the burn path opens beyond the audio list: the joined H.264
 *  stream and the caption images drawn here. Never on the copy path. */
export const BURN_DECODERS = "h264,png";

// PRICE: the join's own work plus the voiceover tier's flat price, read from
// its kit, so the voiceover's worst case sits inside the margin share that
// tier is already held to.
const JOIN_WORK_USD = 0.02;
const usdOf = (p) => Number(String(p).replace(/[^0-9.]/g, "")) || 0;
export const VIDEO_JOIN_PRICE_USD = Math.round((JOIN_WORK_USD + usdOf(voiceDef.price)) * 1e6) / 1e6;

export function burnEnabled(env = process.env) { return String(env.VIDEO_JOIN_BURN ?? "").trim().toLowerCase() === "on"; }

function bad(message, statusCode = 400, extra = {}) {
  return Object.assign(new Error(message), { statusCode, ...extra });
}

// ---- the slot -----------------------------------------------------------------
const busy = () => bad("Video joins are busy; retry shortly. Nothing was run.", 503, { retryAfter: 10 });
const JOIN_LANE = "join";
const joinRoom = createCallerTurns({ maxRunning: 1, maxWaiters: QUEUE_MAX, maxWaitersOf: () => QUEUE_MAX, hardWaiters: 2 * QUEUE_MAX, hardWaitersOf: () => 2 * QUEUE_MAX });
async function acquire(who) {
  try { return await joinRoom.acquire(JOIN_LANE, who, { waitMs: QUEUE_WAIT_MS }); }
  catch (e) { if (e instanceof TurnRefused) throw busy(); throw e; }
}
export const __joinPoolForTest = () => { const st = joinRoom.state(JOIN_LANE); return { running: st.busy ? 1 : 0, waiting: st.waiting, reading: readsInFlight.size, readWaiting: readWaiters.length, readBytes: readBytesHeld }; };

// ---- the reads: outside the slot, bounded in time, bytes and per caller ------------
// READ_PLACES runs read at once (READ_INFLIGHT_MAX_BYTES, one clip each). A run
// past them waits for a place (READ_WAIT_MS at most, then 503) in a line held
// to READ_QUEUE_MAX by caller-places' rule (src/caller-places.js `admit`): at
// that bound a caller that already holds a place (reading or waiting) is the
// one answered busy, and a caller holding nothing is queued over it up to
// READ_QUEUE_HARD_MAX, where it takes the newest place of the party holding
// the most. A place that frees goes to the waiter with the fewest places under
// any of its keys, first come among equals. A client address is counted under
// its own key and also its wider networks (withNetworkKeys: an IPv6 /64's /56
// and /48, an IPv4 address's /24), so the addresses of one delegation are one
// party for that order and for whose place is taken; they are not refused for
// it. When nobody holds more than one place, a newcomer at the hard bound
// takes the newest waiting place of a caller that signs nothing
// (`unsignedYield`, caller-places rule 3), so addresses on as many networks
// cannot hold the whole line; and among waiters holding as many places, a
// caller with a signed key is granted first.
export const READ_PLACES = Math.floor(READ_INFLIGHT_MAX_BYTES / CLIP_MAX_BYTES);
export const READ_QUEUE_MAX = READ_PLACES;
export const READ_QUEUE_HARD_MAX = 2 * READ_PLACES;
/** How long a run waits for a read place: one whole read of the run ahead and its checks. */
export const READ_WAIT_MS = READ_BUDGET_MS + 5_000;
let readWaitMs = READ_WAIT_MS;
export function __setReadWaitForTest(ms) { readWaitMs = ms > 0 ? ms : READ_WAIT_MS; }
let readBytesHeld = 0;
const readsInFlight = new Map(); // a reservation -> { bytes, keys, who }
const readWaiters = []; // { who, keys, bytes, grant, evict }
const readPlaces = createCallerPlaces();
const sharedKey = (k) => k === ANONYMOUS_CALLER || k === IN_PROCESS_CALLER;
function grantReads() {
  while (readWaiters.length) {
    // Fewest places first; among equals a signed caller, then first come.
    let at = -1, least = Infinity;
    for (let i = 0; i < readWaiters.length; i++) {
      if (readBytesHeld + readWaiters[i].bytes > READ_INFLIGHT_MAX_BYTES) continue;
      const n = 2 * readPlaces.most(readWaiters[i].who) + (isUnsignedPlaceKey(placeKeysOf(readWaiters[i].who)[0]) ? 1 : 0);
      if (n < least) { least = n; at = i; }
    }
    if (at < 0) return;
    readWaiters.splice(at, 1)[0].grant();
  }
}
function startRead(r) {
  readsInFlight.set(r, r);
  readBytesHeld += r.bytes;
  return () => {
    if (!readsInFlight.delete(r)) return;
    readBytesHeld -= r.bytes;
    readPlaces.free(r.who);
    grantReads();
  };
}
async function reserveReads(caller, bytes) {
  const keys = placeKeysOf(caller).filter((k) => !sharedKey(k));
  // READS_PER_CALLER runs per key, reading or waiting, under the request's own keys.
  for (const k of keys) {
    let n = 0;
    for (const r of readsInFlight.values()) if (r.keys.includes(k)) n++;
    for (const w of readWaiters) if (w.keys.includes(k)) n++;
    if (n >= READS_PER_CALLER) throw busy();
  }
  const who = withNetworkKeys(caller);
  const r = { bytes, keys, who };
  if (!readWaiters.length && readBytesHeld + bytes <= READ_INFLIGHT_MAX_BYTES) { readPlaces.hold(who); return startRead(r); }
  const fitsBelow = (max) => (taken = []) => readWaiters.length - taken.length < max;
  const fits = fitsBelow(READ_QUEUE_MAX);
  if (!fits()) {
    const admitted = readPlaces.admit(readWaiters, who, { fits, fitsHard: fitsBelow(READ_QUEUE_HARD_MAX), unsignedYield: true });
    if (admitted.refused) throw busy();
    for (const i of admitted.taken.sort((a, b) => b - a)) readWaiters.splice(i, 1)[0].evict();
  }
  readPlaces.hold(who);
  const signal = currentCallerLeftSignal();
  return new Promise((resolve, reject) => {
    let timer = null;
    const leave = () => { clearTimeout(timer); signal?.removeEventListener?.("abort", gone); };
    const drop = (err) => { const i = readWaiters.indexOf(waiter); if (i !== -1) readWaiters.splice(i, 1); leave(); readPlaces.free(who); reject(err); };
    const gone = () => drop(bad("The caller left before a read place came free. Nothing was run.", 499));
    const waiter = {
      who, keys, bytes,
      grant: () => { leave(); resolve(startRead(r)); },
      evict: () => { leave(); readPlaces.free(who); reject(busy()); },
    };
    timer = setTimeout(() => drop(busy()), capOf(readWaitMs));
    timer.unref?.();
    readWaiters.push(waiter);
    if (signal?.aborted) gone();
    else signal?.addEventListener?.("abort", gone, { once: true });
  });
}
/** `p`, or a 422 once `ms` has passed (the clip's host was too slow). */
function withinRead(p, ms, i) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(bad(`"clips[${i}]" did not arrive within ${readBudgetMs / 1000} s for all clips together; serve the clips from a faster host`, 422)), Math.max(0, ms)); })]).finally(() => clearTimeout(timer));
}

// ---- test seams ------------------------------------------------------------------
let execImpl = execFile;
export function __setExecFileForTest(fn) { execImpl = fn || execFile; }
let readClip = defaultReadClip;
export function __setClipReaderForTest(fn) { readClip = fn || defaultReadClip; }
let speak = innerTool(voiceDef, makeTtsHandler(VOICE_TIER));
export function __setSpeakForTest(fn) { speak = fn || innerTool(voiceDef, makeTtsHandler(VOICE_TIER)); }

/** The line of ffmpeg's stderr that names why a run failed: the first one
 *  that is not the decoder list refusing a video decoder (expected on every
 *  copy run) or a repeat count, with its "[muxer @ 0x...]" prefix dropped.
 *  The last line alone is often a bare summary ("Error initializing output
 *  stream 0:0 -- ") that hides the cause printed before it. */
export function ffmpegCause(stderr) {
  const lines = String(stderr || "").split("\n").map((l) => l.trim()).filter(Boolean)
    .filter((l) => !/not on whitelist|^Last message repeated/.test(l));
  return (lines[0] || "").replace(/^\[[^\]]{1,40} @ 0x[0-9a-f]{1,16}\]\s*/i, "");
}

function runFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    assertBeforeCeiling();
    execImpl("ffmpeg", args, { timeout: capByCeiling(RUN_TIMEOUT_MS), maxBuffer: 4 * 1024 * 1024, env: childEnv() }, (err, stdout, stderr) => {
      if (!err) return resolve({ stdout, stderr });
      if (err.code === "ENOENT") return reject(bad("ffmpeg is not installed on this server; the video tools are unavailable here", 503));
      if (err.killed && ceilingPassed()) return reject(ceilingCutError());
      if (err.killed || err.signal) return reject(bad(`The ${label} did not finish within ${RUN_TIMEOUT_MS / 1000} s; send fewer or shorter clips.`, 422));
      reject(bad(`The ${label} could not be written from these clips (${ffmpegCause(stderr).slice(0, 160) || "ffmpeg failed"}).`, 422));
    });
  });
}

// ---- input ----------------------------------------------------------------------
const num = (v) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
/** Caption text as one line of plain text: no control characters, bounded. */
export function cueText(raw) {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim().slice(0, CUE_MAX_CHARS);
}
/** The checked request: { clips, voiceover, captions }. Throws a 400 naming the field. */
export function validateJoinInput(input) {
  const clips = input?.clips;
  if (!Array.isArray(clips) || clips.length < MIN_CLIPS || clips.length > MAX_CLIPS) throw bad(`"clips" must be a list of ${MIN_CLIPS} to ${MAX_CLIPS} https URLs of MP4 clips`);
  const urls = clips.map((c, i) => {
    const raw = typeof c === "string" ? c : c && typeof c === "object" && typeof c.url === "string" ? c.url : null;
    let u = null;
    try { u = raw ? new URL(raw.trim()) : null; } catch { u = null; }
    if (!u || u.protocol !== "https:") throw bad(`"clips[${i}]" must be an https URL of an MP4 clip`);
    return u.href;
  });
  let voiceover = null;
  if (input.voiceover !== undefined && input.voiceover !== null && input.voiceover !== "") {
    const v = typeof input.voiceover === "string" ? { text: input.voiceover } : input.voiceover;
    if (!v || typeof v !== "object" || typeof v.text !== "string" || !v.text.trim()) throw bad('"voiceover" must be { "text": "...", "voice"?: "..." } or the text itself');
    const text = v.text.trim();
    if (text.length > VOICE_MAX_CHARS) throw bad(`"voiceover.text" is ${text.length} characters; the most is ${VOICE_MAX_CHARS}`);
    if (v.voice !== undefined && typeof v.voice !== "string") throw bad('"voiceover.voice" must be a voice name');
    voiceover = { text, voice: v.voice ? v.voice.trim().toLowerCase() : "alloy" };
  }
  let captions = null;
  if (input.captions !== undefined && input.captions !== null) {
    const c = input.captions;
    if (typeof c !== "object" || Array.isArray(c)) throw bad('"captions" must be { "mode": "vtt" | "soft" | "burn", "cues"?: [{ "start", "end", "text" }] }');
    const mode = c.mode === undefined ? "vtt" : c.mode;
    if (!["vtt", "soft", "burn"].includes(mode)) throw bad('"captions.mode" must be "vtt", "soft" or "burn"');
    if (mode === "burn" && !burnEnabled()) throw bad('"captions.mode": "burn" is not offered on this server; use "soft" (a subtitle track inside the MP4) or "vtt" (a WebVTT file in the answer)');
    let cues = null;
    if (c.cues !== undefined) {
      if (!Array.isArray(c.cues) || c.cues.length === 0 || c.cues.length > MAX_CUES) throw bad(`"captions.cues" must be a list of 1 to ${MAX_CUES} cues`);
      cues = c.cues.map((q, i) => {
        const start = num(q?.start), end = num(q?.end), text = cueText(q?.text);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end > MAX_SECONDS) throw bad(`"captions.cues[${i}]" needs a start and an end in seconds, 0 <= start < end <= ${MAX_SECONDS}`);
        if (!text) throw bad(`"captions.cues[${i}].text" is empty`);
        return { start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, text };
      });
    } else if (!voiceover) throw bad('"captions" needs "cues", or a "voiceover" whose text becomes the captions');
    captions = { mode, cues };
  }
  return { clips: urls, voiceover, captions };
}

// ---- clips ------------------------------------------------------------------------
async function defaultReadClip(url, maxBytes, { timeoutMs } = {}) {
  await assertRobotsAllow(url);
  const { buffer } = await safeFetch(url, { binary: true, maxBytes, ...(timeoutMs > 0 ? { timeoutMs } : {}) });
  return buffer;
}
const isMp4 = (b) => Buffer.isBuffer(b) && b.length >= 12 && b.subarray(4, 8).toString("latin1") === "ftyp";
/** One clip's container summary from its headers (no video decoder opens). */
async function probeClip(path, bytes, i) {
  let s;
  try { s = await probeStaged(["-codec_whitelist", AUDIO_DECODERS, "-protocol_whitelist", "file", "-f", "mov", "-i", path], bytes); }
  catch (e) { if (e?.statusCode === 503) throw e; throw bad(`"clips[${i}]" is not a readable MP4 clip`, 422); }
  const v = (s.streams || []).find((x) => x.type === "video");
  if (!v) throw bad(`"clips[${i}]" has no video stream`, 422);
  if (v.codec !== "h264") throw bad(`"clips[${i}]" is ${v.codec} video; clips must be H.264 MP4 (the format the video routes make)`, 422);
  if (!(v.width > 0 && v.height > 0)) throw bad(`"clips[${i}]" does not state its picture size`, 422);
  if (!(s.durationSec > 0)) throw bad(`"clips[${i}]" does not state its length`, 422);
  const a = (s.streams || []).find((x) => x.type === "audio" && x.codec === "aac");
  return { seconds: s.durationSec, width: v.width, height: v.height, aac: Boolean(a), audioRate: a?.sampleRate ?? null, audioChannels: a?.channels ?? null };
}

// ---- captions ----------------------------------------------------------------------
const stamp = (t) => {
  const ms = Math.max(0, Math.round(t * 1000));
  const h = Math.floor(ms / 3_600_000), m = Math.floor((ms % 3_600_000) / 60_000), s = Math.floor((ms % 60_000) / 1000), r = ms % 1000;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(r).padStart(3, "0")}`;
};
const vttEscape = (t) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** A WebVTT document for the cues (cue text escaped, one line each). */
export function buildVtt(cues) {
  return "WEBVTT\n\n" + cues.map((c, i) => `${i + 1}\n${stamp(c.start)} --> ${stamp(c.end)}\n${vttEscape(c.text)}\n`).join("\n");
}
/** The voiceover's text as cues over `seconds`: one cue a sentence (long ones
 *  cut at CUE_MAX_CHARS on a word), each timed by its share of the characters. */
export function spreadCues(text, seconds) {
  const parts = [];
  for (const sentence of String(text).match(/[^.!?]+[.!?]*/g) || []) {
    let rest = cueText(sentence);
    while (rest.length > CUE_MAX_CHARS) {
      const cut = rest.lastIndexOf(" ", CUE_MAX_CHARS);
      const at = cut > 20 ? cut : CUE_MAX_CHARS;
      parts.push(rest.slice(0, at).trim());
      rest = rest.slice(at).trim();
    }
    if (rest) parts.push(rest);
  }
  const kept = parts.slice(0, MAX_CUES);
  const total = kept.reduce((n, p) => n + p.length, 0) || 1;
  let at = 0;
  return kept.map((p) => {
    const start = at;
    at += (p.length / total) * seconds;
    return { start: Math.round(start * 1000) / 1000, end: Math.round(at * 1000) / 1000, text: p };
  });
}

// One caption drawn as a PNG strip as wide as the picture (burn only).
async function captionPng(text, width) {
  // The image tools' Jimp class (image-codecs.js); the font reader and the
  // package's own bitmap fonts come from jimp itself (nothing is decoded).
  const { Jimp } = await loadJimp();
  const { loadFont, HorizontalAlign, measureTextHeight } = await import("jimp");
  const fonts = await import("jimp/fonts");
  const font = await loadFont(width >= 960 ? fonts.SANS_32_WHITE : fonts.SANS_16_WHITE);
  const pad = Math.max(6, Math.round(width / 80));
  const textW = width - 2 * pad;
  const h = Math.min(400, measureTextHeight(font, text, textW) + 2 * pad);
  const img = new Jimp({ width, height: h, color: 0x00000099 });
  img.print({ font, x: pad, y: pad, text: { text, alignmentX: HorizontalAlign.CENTER }, maxWidth: textW });
  return img.getBuffer("image/png");
}

// ---- the join ------------------------------------------------------------------------
/** The joined MP4 and what went into it. `input` is checked by validateJoinInput. */
export async function joinClips(input) {
  const req = validateJoinInput(input);
  const who = admissionCallerOf(null);
  const readBytes = CLIP_MAX_BYTES;
  reserveFetchedBytes(readBytes); // the large-body gate's budget, held until the answer ends
  const unreserve = await reserveReads(who, readBytes);
  let dir = null, turn = null;
  try {
    dir = await mkdtemp(join(tmpdir(), "a402-join-"));
    // 1. Read and check every clip before anything is paid for upstream,
    //    outside the slot and inside one read budget for the run.
    const clips = [];
    let total = 0;
    const readBy = Date.now() + readBudgetMs;
    for (let i = 0; i < req.clips.length; i++) {
      const left = TOTAL_MAX_BYTES - total;
      const ms = readBy - Date.now();
      if (ms <= 0) throw bad(`"clips[${i}]" did not arrive within ${readBudgetMs / 1000} s for all clips together; serve the clips from a faster host`, 422);
      let buf;
      try { buf = await withinRead(readClip(req.clips[i], Math.min(CLIP_MAX_BYTES, left), { timeoutMs: ms }), ms, i); }
      catch (e) {
        if (e?.statusCode === 413 || /too large|exceeds|max/i.test(String(e?.message))) throw bad(`"clips[${i}]" is larger than ${capText(Math.min(CLIP_MAX_BYTES, left))} (each clip ${capText(CLIP_MAX_BYTES)}, all together ${capText(TOTAL_MAX_BYTES)})`, 413);
        throw e;
      }
      if (!isMp4(buf)) throw bad(`"clips[${i}]" did not serve an MP4 file; send a direct link to the clip`, 422);
      total += buf.length;
      const size = buf.length;
      const path = join(dir, `c${i}.mp4`);
      await writeFile(path, buf);
      buf = null;
      const info = await probeClip(path, size, i);
      clips.push({ path, ...info });
    }
    const [first] = clips;
    const other = clips.findIndex((c) => c.width !== first.width || c.height !== first.height);
    if (other > 0) throw bad(`"clips[${other}]" is ${clips[other].width}x${clips[other].height} and "clips[0]" is ${first.width}x${first.height}; every clip must have the same picture size (make them with the same aspect_ratio)`, 422);
    const seconds = Math.round(clips.reduce((n, c) => n + c.seconds, 0) * 1000) / 1000;
    const burn = req.captions?.mode === "burn";
    const limit = burn ? BURN_MAX_SECONDS : MAX_SECONDS;
    if (seconds > limit) throw bad(`The clips run ${seconds} s together; the most is ${limit} s${burn ? " with burned-in captions" : ""}`, 422);
    unreserve(); // the clips are on disk: their bytes are no longer held

    // The slot: only the work below holds it.
    turn = await acquire(who);

    // 2. The voiceover: the speech tier's handler (its settle point comes first there).
    let voice = null;
    if (req.voiceover) {
      let spoken;
      try { spoken = await speak({ text: req.voiceover.text, voice: req.voiceover.voice, format: "mp3" }); }
      catch (e) { const code = Number(e?.statusCode) || 502; throw bad(`The voiceover could not be spoken: ${String(e?.message || e).slice(0, 200)}`, code >= 400 ? code : 502); }
      const audio = Buffer.from(String(spoken?.audio || ""), "base64");
      if (audio.length < 16) throw bad("The voiceover came back empty", 502);
      const path = join(dir, "voice.mp3");
      await writeFile(path, audio);
      let voiceSeconds = null;
      try { voiceSeconds = (await probeStaged(["-codec_whitelist", AUDIO_DECODERS, "-protocol_whitelist", "file", "-f", "mp3", "-i", path], audio.length))?.durationSec ?? null; } catch { voiceSeconds = null; }
      voice = { path, model: spoken.model || null, voice: spoken.voice || req.voiceover.voice, chars: spoken.chars ?? req.voiceover.text.length, seconds: voiceSeconds };
    }

    // 3. Each clip as an MP4 segment, video copied as packets on one 90 kHz
    // timescale, then the segments in order through ffmpeg's concat demuxer.
    // The demuxer takes the picture size from the first segment's own header,
    // so the mux never needs a video decoder to learn it: an MPEG-TS
    // intermediate does (ffmpeg 5.1, the image's, writes no MP4 from it with
    // the decoder refused: "dimensions not set"). Its auto_convert puts each
    // segment's own SPS and PPS in band, so clips from different encoders
    // join. Clip sound is copied when every clip has the same AAC layout (the
    // demuxer needs one time base per stream), else encoded once to one.
    const keepClipAudio = !voice && clips.every((c) => c.aac);
    const sameAudio = keepClipAudio && clips.every((c) => c.audioRate === first.audioRate && c.audioChannels === first.audioChannels);
    const segAudio = !keepClipAudio ? ["-an"] : sameAudio ? ["-map", "0:a:0", "-c:a", "copy"] : ["-map", "0:a:0", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-b:a", "128k"];
    const joined = join(dir, "joined.ffconcat");
    const list = ["ffconcat version 1.0"];
    let joinedBytes = 0;
    const tooLarge = () => bad(`The joined video would be larger than the ${capText(ANSWER_MAX_BYTES)} answer limit; send fewer or shorter clips`, 413);
    for (let i = 0; i < clips.length; i++) {
      const name = `s${i}.mp4`;
      const seg = join(dir, name);
      // Each copy is held to its clip's own length and to what is left of the
      // answer cap: a clip whose samples repeat one large frame stops there.
      const room = ANSWER_MAX_BYTES - joinedBytes;
      await runFfmpeg(["-hide_banner", "-nostdin", "-v", "error", "-codec_whitelist", AUDIO_DECODERS, "-protocol_whitelist", "file", "-f", "mov", "-i", clips[i].path,
        "-map", "0:v:0", ...segAudio, "-sn", "-dn", "-map_metadata", "-1",
        "-c:v", "copy", "-video_track_timescale", "90000",
        "-t", String(clips[i].seconds), "-fs", String(room + 1), "-f", "mp4", seg], "join");
      const segBytes = (await stat(seg)).size;
      if (segBytes > room) throw tooLarge();
      joinedBytes += segBytes;
      list.push(`file ${name}`, `duration ${clips[i].seconds}`);
    }
    await privateWriteAtomicAsync(joined, list.join("\n") + "\n");
    // The joined input of the mux below: the concat demuxer (relative names
    // only, -safe 1) over the segments, which may only be read as MP4
    // (format_whitelist; the decoder and protocol lists reach each segment too).

    // 4. Captions.
    let cues = req.captions?.cues || null;
    if (req.captions && !cues) cues = spreadCues(req.voiceover.text, Math.min(seconds, voice?.seconds || seconds));
    if (cues) cues = cues.filter((c) => c.start < seconds).map((c) => ({ ...c, end: Math.min(c.end, seconds) }));
    const vtt = cues && cues.length ? buildVtt(cues) : null;

    // 5. The one mux.
    const out = join(dir, "out.mp4");
    const tail = ["-t", String(seconds), "-movflags", "+faststart", "-fs", String(ANSWER_MAX_BYTES + 1), "-f", "mp4", out];
    const audioArgs = voice ? ["-map", "1:a:0", "-c:a", "aac", "-b:a", "128k"] : keepClipAudio ? ["-map", "0:a:0", "-c:a", "copy"] : ["-an"];
    const voiceIn = voice ? ["-codec_whitelist", AUDIO_DECODERS, "-protocol_whitelist", "file", "-f", "mp3", "-i", voice.path] : [];
    // A voiceover is synthetic speech: the file itself says so (src/ai-generated.js).
    const aiMark = voice ? aiMp4MetadataArgs() : [];
    if (burn && vtt) {
      const pngs = [];
      for (let i = 0; i < cues.length; i++) {
        const p = join(dir, `q${i}.png`);
        await writeFile(p, await captionPng(cues[i].text, first.width));
        pngs.push(p);
      }
      const base = voice ? 2 : 1;
      let graph = "", last = "0:v";
      cues.forEach((c, i) => {
        const outLabel = i === cues.length - 1 ? "v" : `v${i}`;
        graph += `${graph ? ";" : ""}[${last}][${base + i}:v]overlay=x=(W-w)/2:y=H-h-H/20:enable='between(t,${c.start},${c.end})'[${outLabel}]`;
        last = outLabel;
      });
      await runFfmpeg(["-hide_banner", "-nostdin", "-v", "error", "-codec_whitelist", BURN_DECODERS, "-format_whitelist", "concat,mov", "-protocol_whitelist", "file", "-f", "concat", "-safe", "1", "-i", joined, ...voiceIn,
        ...pngs.flatMap((p) => ["-codec_whitelist", "png", "-protocol_whitelist", "file", "-f", "png_pipe", "-i", p]),
        "-filter_complex", graph, "-map", "[v]", ...audioArgs, "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-pix_fmt", "yuv420p", "-threads", "2", "-sn", "-dn", "-map_metadata", "-1", ...aiMark, ...tail], "join");
    } else {
      const soft = req.captions?.mode === "soft" && vtt;
      let subIn = [];
      if (soft) { const p = join(dir, "c.vtt"); await writeFile(p, vtt); subIn = ["-codec_whitelist", "webvtt", "-protocol_whitelist", "file", "-f", "webvtt", "-i", p]; }
      const subIndex = voice ? 2 : 1;
      await runFfmpeg(["-hide_banner", "-nostdin", "-v", "error", "-codec_whitelist", AUDIO_DECODERS, "-format_whitelist", "concat,mov", "-protocol_whitelist", "file", "-f", "concat", "-safe", "1", "-i", joined, ...voiceIn, ...subIn,
        "-map", "0:v:0", "-c:v", "copy", ...audioArgs, ...(soft ? ["-map", `${subIndex}:s:0`, "-c:s", "mov_text"] : ["-sn"]), "-dn", "-map_metadata", "-1", ...aiMark, ...tail], "join");
    }
    const bytes = await readFileWithin(out, ANSWER_MAX_BYTES, "The joined video", { hint: "send fewer or shorter clips" });
    const answer = {
      contentType: "video/mp4",
      video: bytes.toString("base64"),
      bytes: bytes.length,
      durationSeconds: seconds,
      width: first.width,
      height: first.height,
      clips: clips.length,
      audio: voice ? "voiceover" : keepClipAudio ? "clips" : "none",
      ...(voice ? { voiceover: { model: voice.model, voice: voice.voice, chars: voice.chars } } : {}),
      ...(req.captions ? { captions: { mode: req.captions.mode, cues: cues ? cues.length : 0, ...(vtt ? { vtt } : {}) } } : {}),
    };
    return voice ? withAiVoice(answer) : answer;
  } finally {
    unreserve();
    turn?.release();
    if (dir) rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- the catalog entry -------------------------------------------------------------
const priceLabel = `$${VIDEO_JOIN_PRICE_USD.toFixed(3)}`;
const EXAMPLE_CLIPS = ["https://agent402.tools/fixtures/sample-clip-a.mp4", "https://agent402.tools/fixtures/sample-clip-b.mp4"];
const captionModes = () => (burnEnabled() ? '"vtt" (a WebVTT file in the answer), "soft" (also a subtitle track in the MP4) or "burn" (drawn into the picture, up to ' + BURN_MAX_SECONDS + " s of video)" : '"vtt" (a WebVTT file in the answer) or "soft" (also a subtitle track in the MP4)');
export const VIDEO_JOIN_TOOLS = [
  {
    route: `POST ${VIDEO_JOIN_PATH}`,
    name: "Join video clips",
    slug: "video-join",
    aliases: ["join-clips", "concat-video", "video-concat"],
    category: "web",
    price: priceLabel,
    modelBacked: true,
    description:
      `Join ${MIN_CLIPS} to ${MAX_CLIPS} H.264 MP4 clips (https URLs, such as the clips the video routes make) into one MP4, in order, with an optional voiceover and optional captions. The clips are joined without re-encoding, so the picture is unchanged; every clip must have the same picture size, each up to ${capText(CLIP_MAX_BYTES)} and ${capText(TOTAL_MAX_BYTES)} together, ${MAX_SECONDS} s at most in all. voiceover: text up to ${VOICE_MAX_CHARS} characters, spoken by the /api/tts-lite voice (model-backed; ${AI_VOICE_SENTENCE}), which replaces the clips' sound. captions: your own cues, or the voiceover's text spread over its length, as ${captionModes()}. Returns the MP4 as base64 with its length and size, up to ${capText(ANSWER_MAX_BYTES)} (a larger result answers 413). Joining alone is deterministic ffmpeg work; only the voiceover is model-backed. On x402 the payment settles only when the joined video is answered. ${SETTLE_FIRST_SENTENCE}`,
    tags: ["video", "ffmpeg", "concat", "merge-clips", "voiceover", "captions", "subtitles", "webvtt"],
    discovery: {
      bodyType: "json",
      input: { clips: EXAMPLE_CLIPS, captions: { mode: "vtt", cues: [{ start: 0, end: 2, text: "First clip" }, { start: 2, end: 4, text: "Second clip" }] } },
      inputSchema: {
        properties: {
          clips: { type: "array", items: { type: "string" }, minItems: MIN_CLIPS, maxItems: MAX_CLIPS, description: `${MIN_CLIPS} to ${MAX_CLIPS} https URLs of H.264 MP4 clips with the same picture size, joined in order (each up to ${capText(CLIP_MAX_BYTES)}, ${capText(TOTAL_MAX_BYTES)} and ${MAX_SECONDS} s together)` },
          voiceover: { type: "object", description: `Optional: { "text": up to ${VOICE_MAX_CHARS} characters, "voice": alloy, ash, ballad, coral, echo, fable, nova, onyx, sage or shimmer }. Replaces the clips' sound. AI-generated voice.`, properties: { text: { type: "string", maxLength: VOICE_MAX_CHARS }, voice: { type: "string" } }, required: ["text"] },
          captions: { type: "object", description: `Optional: { "mode": ${burnEnabled() ? '"vtt", "soft" or "burn"' : '"vtt" or "soft"'}, "cues": up to ${MAX_CUES} of { "start", "end" (seconds), "text" } }. Without cues, the voiceover's text is spread over its length.`, properties: { mode: { type: "string", enum: burnEnabled() ? ["vtt", "soft", "burn"] : ["vtt", "soft"] }, cues: { type: "array", maxItems: MAX_CUES, items: { type: "object", properties: { start: { type: "number" }, end: { type: "number" }, text: { type: "string", maxLength: CUE_MAX_CHARS } }, required: ["start", "end", "text"] } } } },
        },
        required: ["clips"],
      },
      output: {
        example: {
          contentType: "video/mp4", video: "<base64-encoded MP4>", bytes: 61234, durationSeconds: 4, width: 320, height: 180, clips: 2, audio: "none",
          captions: { mode: "vtt", cues: 2, vtt: "WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\nFirst clip\n\n2\n00:00:02.000 --> 00:00:04.000\nSecond clip\n" },
        },
      },
    },
    handler: (input) => joinClips(input),
  },
];
// The whole run under one budget (src/upstream-deadline.js), as the speech tools are.
underBudgetAll(VIDEO_JOIN_TOOLS, PAYMENT_WINDOW_BUDGET_MS);
