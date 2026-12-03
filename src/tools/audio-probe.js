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
//  2. The parse itself runs in a worker thread of its own, under a heap limit
//     and AUDIO_PROBE_DEADLINE_MS counted from the call (waiting included);
//     past it the worker is terminated and the probe answers null the same way.
//     At most AUDIO_PROBE_WORKERS_MAX parse at once and AUDIO_PROBE_WAIT_MAX
//     wait; a probe that finds the line full answers null at once. A null probe
//     refuses nobody: the file is measured by the decode pool, which admits
//     per caller (media-kit.js).
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { threadEnv } from "./child-env.js";

const PROBE_WORKER = fileURLToPath(new URL("./audio-probe-worker.js", import.meta.url));
export const CONTAINER_HEADERS_MAX = 65_536;
export const AUDIO_PROBE_DEADLINE_MS = 5_000;
export const AUDIO_PROBE_WORKERS_MAX = 2;
export const AUDIO_PROBE_WAIT_MAX = 16;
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
let running = 0;
const waiting = [];
let deadlineMs = AUDIO_PROBE_DEADLINE_MS;
/** Probe workers started, running and waiting, for tests. */
export function audioProbeState() { return { spawned, running, waiting: waiting.length }; }
/** Tests: another deadline (null restores the default). */
export function __setAudioProbeDeadlineForTest(ms) { deadlineMs = ms ?? AUDIO_PROBE_DEADLINE_MS; }

function release() {
  const next = waiting.shift();
  if (next) next.go(); else running--;
}

/** The container's declared facts (see audio-probe-worker.js), or null when
 *  the headers declare nothing, list more than any recording does, or the
 *  parse does not finish in time. Never throws. */
export async function probeAudioContainer(buf, filename) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return null;
  if (containerHeaderCount(buf).over) return null;
  const endAt = Date.now() + deadlineMs;
  if (running >= AUDIO_PROBE_WORKERS_MAX) {
    if (waiting.length >= AUDIO_PROBE_WAIT_MAX) return null;
    const turn = await new Promise((resolve) => {
      const entry = { go: () => { clearTimeout(timer); resolve(true); } };
      const timer = setTimeout(() => { const i = waiting.indexOf(entry); if (i >= 0) waiting.splice(i, 1); resolve(false); }, Math.max(0, endAt - Date.now()));
      waiting.push(entry);
    });
    if (!turn) return null;
  } else running++;
  try {
    return await runProbe(buf, filename, Math.max(1, endAt - Date.now()));
  } finally {
    release();
  }
}

function runProbe(buf, filename, ms) {
  return new Promise((resolve) => {
    let worker;
    try {
      spawned++;
      worker = new Worker(PROBE_WORKER, {
        env: threadEnv([]),
        workerData: { buf, filename: String(filename || "") },
        resourceLimits: { maxOldGenerationSizeMb: HEAP_MB, maxYoungGenerationSizeMb: 32 },
      });
    } catch {
      resolve(null);
      return;
    }
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(v);
    };
    const timer = setTimeout(() => finish(null), ms);
    worker.on("message", (msg) => finish(msg && typeof msg === "object" ? msg.result ?? null : null));
    worker.on("error", () => finish(null));
    worker.on("exit", () => finish(null));
  });
}
