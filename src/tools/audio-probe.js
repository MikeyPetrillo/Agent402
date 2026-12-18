// The container probe behind the transcription tools (stt-kit.js
// probeContainer): what an uploaded or fetched audio file's headers declare,
// read by music-metadata. The parser walks every chunk, box or block a file
// lists, synchronously, so a crafted file of a few million empty headers holds
// whatever thread runs it for seconds. Two bounds:
//
//  1. A structural count on the serving thread, before the parser sees the
//     bytes: the RIFF / RF64 / BW64 chunk list (WAV), the IFF chunk list
//     (AIFF, AIFC), the FLAC metadata blocks and the ISO BMFF box tree (MP4,
//     M4A, MOV; container boxes are walked into) are counted by their headers
//     alone, at most CONTAINER_HEADERS_MAX, many times what a real recording
//     lists (fragmented MP4 included). A file past it is not parsed: the probe
//     answers null, as for a file whose headers declare nothing, and the
//     caller measures the audio by decoding it (ffmpeg, in a child process).
//  2. The parse itself runs off the serving thread, in a small pool of
//     long-lived workers (at most AUDIO_PROBE_WORKERS_MAX, started on first
//     use, music-metadata loaded once each, retired after AUDIO_PROBE_IDLE_MS
//     idle), each under a heap limit, with the restricted thread environment.
//     A probe has AUDIO_PROBE_DEADLINE_MS counted from the call, waiting
//     included: one that waits for a worker waits inside that deadline (no
//     count refuses it), and one whose parse is still running at the
//     deadline answers null and its worker is terminated; the next probe
//     starts a fresh one. Before that, the parse stops itself: the worker
//     is told to stop AUDIO_PROBE_STOP_MARGIN_MS (at most a quarter of the
//     deadline) before it, aborts the parse there (audio-probe-worker.js)
//     and answers null, and is kept; termination is the backstop for a
//     parse that does not stop. A worker that crashes or exits answers its probe
//     null the same way. The bytes reach the worker as a copy made in slices
//     of AUDIO_PROBE_COPY_SLICE between event-loop turns and then
//     transferred, so a 25 MB upload never holds the serving thread for one
//     long copy. A null probe refuses nobody: the file is measured by the
//     decode pool, which admits per caller (media-kit.js).
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { threadEnv } from "./child-env.js";

const PROBE_WORKER = fileURLToPath(new URL("./audio-probe-worker.js", import.meta.url));
export const CONTAINER_HEADERS_MAX = 65_536;
export const AUDIO_PROBE_DEADLINE_MS = 5_000;
export const AUDIO_PROBE_WORKERS_MAX = 2;
export const AUDIO_PROBE_IDLE_MS = 60_000;
export const AUDIO_PROBE_COPY_SLICE = 2 * 1024 * 1024;
export const AUDIO_PROBE_STOP_MARGIN_MS = 250;
const HEAP_MB = 256;

const ascii = (buf, at) => buf.toString("latin1", at, at + 4);

/** RIFF-style chunk list from `start` to `end`: 4-byte id, 4-byte size, data
 *  padded to an even length. Returns the header count, stopping past `max`. */
function countChunks(buf, start, end, max, bigEndian) {
  let n = 0;
  let at = start;
  while (at + 8 <= end) {
    if (++n > max) return n;
    const size = bigEndian ? buf.readUInt32BE(at + 4) : buf.readUInt32LE(at + 4);
    // RF64 / BW64 write 0xFFFFFFFF where ds64 holds the real size: the rest of the file.
    if (size === 0xffffffff) break;
    at += 8 + size + (size & 1);
  }
  return n;
}

// ISO BMFF boxes whose payload is a list of boxes (meta: after 4 bytes of version and flags).
const MP4_CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "udta", "edts", "dinf", "mvex", "moof", "traf", "mfra", "ilst", "tref", "sinf", "schi", "gmhd", "tapt", "clip", "matt", "meco", "strk", "strd"]);
function countBoxes(buf, start, end, max, depth, state) {
  let at = start;
  while (at + 8 <= end) {
    if (++state.n > max) return;
    let size = buf.readUInt32BE(at);
    const type = ascii(buf, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > end) return;
      const big = buf.readBigUInt64BE(at + 8);
      size = big > BigInt(end - at) ? end - at : Number(big);
      header = 16;
    } else if (size === 0) size = end - at;
    if (size < header) return;
    const boxEnd = Math.min(end, at + size);
    // An ilst item (any box directly under ilst) holds its data boxes.
    const inside = MP4_CONTAINERS.has(type) || state.parents[depth - 1] === "ilst" ? 0 : type === "meta" ? 4 : -1;
    if (inside >= 0 && depth < 16) {
      state.parents[depth] = type;
      countBoxes(buf, at + header + inside, boxEnd, max, depth + 1, state);
      if (state.n > max) return;
    }
    at += size;
  }
}

/** How many chunk, box or block headers the container in `buf` lists, read
 *  from the headers alone, and whether that is past `max`. `kind` is null for
 *  a format this does not walk (the worker's deadline bounds those). Pure;
 *  exported for tests. */
export function containerHeaderCount(buf, max = CONTAINER_HEADERS_MAX) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return { kind: null, headers: 0, over: false };
  const magic = ascii(buf, 0);
  let kind = null;
  let headers = 0;
  if ((magic === "RIFF" || magic === "RF64" || magic === "BW64") && ascii(buf, 8) === "WAVE") {
    kind = "riff";
    headers = countChunks(buf, 12, buf.length, max, false);
  } else if (magic === "FORM" && (ascii(buf, 8) === "AIFF" || ascii(buf, 8) === "AIFC")) {
    kind = "iff";
    headers = countChunks(buf, 12, buf.length, max, true);
  } else {
    let at = 0;
    // An ID3v2 tag ahead of FLAC: 10-byte header, syncsafe size.
    if (magic.startsWith("ID3") && buf.length >= 10) at = 10 + (((buf[6] & 0x7f) << 21) | ((buf[7] & 0x7f) << 14) | ((buf[8] & 0x7f) << 7) | (buf[9] & 0x7f));
    if (at + 4 <= buf.length && ascii(buf, at) === "fLaC") {
      kind = "flac";
      at += 4;
      while (at + 4 <= buf.length) {
        if (++headers > max) break;
        const last = buf[at] & 0x80;
        at += 4 + buf.readUIntBE(at + 1, 3);
        if (last) break;
      }
    } else if (ascii(buf, 4) === "ftyp") {
      kind = "mp4";
      const state = { n: 0, parents: [] };
      countBoxes(buf, 0, buf.length, max, 0, state);
      headers = state.n;
    }
  }
  return { kind, headers, over: headers > max };
}

let spawned = 0;
let parsed = 0;
const slots = [];
const waiting = [];
let deadlineMs = AUDIO_PROBE_DEADLINE_MS;
let nextId = 1;
/** Probe workers started, alive, parsing and probes waiting, and parses
 *  answered by a worker, for tests. */
export function audioProbeState() {
  return { spawned, live: slots.length, running: slots.filter((s) => s.job).length, waiting: waiting.length, parsed };
}
let selfStop = true;
/** Tests: another deadline (null restores the default). */
export function __setAudioProbeDeadlineForTest(ms) { deadlineMs = ms ?? AUDIO_PROBE_DEADLINE_MS; }
/** Tests: whether a worker is told to stop its parse before the deadline
 *  (off, only the deadline's termination ends a long parse). */
export function __setAudioProbeSelfStopForTest(on) { selfStop = on !== false; }

function retire(slot) {
  const i = slots.indexOf(slot);
  if (i >= 0) slots.splice(i, 1);
  clearTimeout(slot.idleTimer);
  slot.worker.terminate().catch(() => {});
}
function goIdle(slot) {
  // unref: an idle probe worker never holds the process open.
  slot.worker.unref();
  clearTimeout(slot.idleTimer);
  slot.idleTimer = setTimeout(() => retire(slot), AUDIO_PROBE_IDLE_MS);
  slot.idleTimer.unref();
}
function finishJob(slot, value) {
  const job = slot.job;
  if (!job) return;
  slot.job = null;
  job.done(value);
}
function spawnSlot() {
  spawned++;
  const worker = new Worker(PROBE_WORKER, {
    env: threadEnv([]),
    resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 32 },
  });
  const slot = { worker, job: null, idleTimer: null };
  worker.on("message", (msg) => {
    if (!slot.job || !msg || msg.id !== slot.job.id) return;
    parsed++;
    finishJob(slot, msg.result && typeof msg.result === "object" ? msg.result : null);
    goIdle(slot);
    pump();
  });
  const die = () => { retire(slot); finishJob(slot, null); pump(); };
  worker.on("error", die);
  worker.on("exit", die);
  worker.unref();
  slots.push(slot);
  return slot;
}

/** A free worker, or a new one while the pool has room; null when every
 *  worker is parsing. */
function freeSlot() {
  const idle = slots.find((s) => !s.job);
  if (idle) return idle;
  if (slots.length >= AUDIO_PROBE_WORKERS_MAX) return null;
  try { return spawnSlot(); } catch { return null; }
}

function pump() {
  while (waiting.length) {
    const slot = freeSlot();
    if (!slot) return;
    waiting.shift().start(slot);
  }
}

/** A copy of `buf` in an ArrayBuffer of its own, made in slices between
 *  event-loop turns, ready to transfer; null when `endAt` passes first. */
async function copyForTransfer(buf, endAt) {
  const ab = new ArrayBuffer(buf.length);
  const view = new Uint8Array(ab);
  for (let at = 0; at < buf.length; at += AUDIO_PROBE_COPY_SLICE) {
    if (at > 0) {
      await new Promise((r) => setImmediate(r));
      if (Date.now() >= endAt) return null;
    }
    view.set(buf.subarray(at, Math.min(buf.length, at + AUDIO_PROBE_COPY_SLICE)), at);
  }
  return ab;
}

/** The container's declared facts (see audio-probe-worker.js), or null when
 *  the headers declare nothing, list more than any recording does, or the
 *  parse does not finish in time. Never throws. */
export async function probeAudioContainer(buf, filename) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  if (containerHeaderCount(buf).over) return null;
  const endAt = Date.now() + deadlineMs;
  return new Promise((resolve) => {
    let slot = null;
    let settled = false;
    const job = { id: nextId++, done: (v) => { if (settled) return; settled = true; clearTimeout(timer); resolve(v); } };
    // A worker is held while its probe's bytes are copied, so at most
    // AUDIO_PROBE_WORKERS_MAX copies exist at once whatever waits.
    const entry = {
      async start(s) {
        slot = s;
        clearTimeout(s.idleTimer);
        s.worker.ref();
        s.job = job;
        let ab = null;
        try { ab = await copyForTransfer(buf, endAt); } catch { ab = null; }
        if (s.job !== job) return;
        if (!ab) { s.job = null; job.done(null); goIdle(s); pump(); return; }
        try {
          const stopInMs = selfStop ? Math.max(0, endAt - Date.now() - Math.min(AUDIO_PROBE_STOP_MARGIN_MS, deadlineMs / 4)) : undefined;
          s.worker.postMessage({ id: job.id, ab, filename: String(filename || ""), stopInMs }, [ab]);
          job.posted = true;
        } catch {
          retire(s);
          finishJob(s, null);
          pump();
        }
      },
    };
    // Past the deadline: a waiting probe leaves the line; a running parse
    // ends with its worker, and the next probe gets a fresh one.
    const timer = setTimeout(() => {
      const i = waiting.indexOf(entry);
      if (i >= 0) waiting.splice(i, 1);
      // A worker still copying for this probe has parsed nothing: it is kept.
      if (slot && slot.job === job) {
        slot.job = null;
        if (job.posted) retire(slot); else goIdle(slot);
        pump();
      }
      job.done(null);
    }, Math.max(1, endAt - Date.now()));
    const free = waiting.length ? null : freeSlot();
    if (free) entry.start(free); else waiting.push(entry);
  });
}
