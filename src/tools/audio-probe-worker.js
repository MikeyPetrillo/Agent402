// Reads audio containers' headers with music-metadata, for audio-probe.js: a
// long-lived worker that answers one probe at a time. Each message carries a
// transferred copy of one file; the answer posts what its headers declare:
// the duration, whether the codec is lossy, whether a video track is present,
// the channel count, the sample rate, the number of audio tracks and the
// bytes of embedded pictures. `result` is null when the container declares no
// duration or cannot be read, or when the parse is stopped at its stop time.
//
// The stop: a message may carry `stopInMs`, the time the parse may take. It
// runs under an AbortSignal (music-metadata 13.6), aborted once that time has
// passed; the parse ends with its next read and the answer is null, so the
// worker answers before the caller's deadline and is kept. A buffer's reads
// settle as microtasks, so no timer could fire while the parse runs: the
// clock is read by a microtask that queues itself behind the parser's own,
// for as long as the parse lasts. The caller's deadline, which terminates
// the worker (audio-probe.js), stays the backstop for a parse that stops
// reading without finishing.
import { parentPort } from "node:worker_threads";
import { loadMusicMetadata } from "./lazy-deps.js";

// Loaded at start, so the first probe does not pay the import.
const loaded = loadMusicMetadata().catch(() => null);

// Ticks of the clock-reading microtask between two reads of the clock.
const STOP_CHECK_TICKS = 256;
/** The parse of `buf`, stopped once `stopInMs` have passed (none: no stop). */
function parseUntil(mm, buf, filename, stopInMs) {
  if (!Number.isFinite(stopInMs)) return mm.parseBuffer(buf, { path: filename }, { duration: true });
  const stopAt = performance.now() + Math.max(0, stopInMs);
  const ac = new AbortController();
  if (stopInMs <= 0) ac.abort(new Error("probe stop time reached"));
  let live = true, ticks = 0;
  const watch = () => {
    if (!live) return;
    if (++ticks % STOP_CHECK_TICKS === 0 && performance.now() >= stopAt) { ac.abort(new Error("probe stop time reached")); return; }
    queueMicrotask(watch);
  };
  queueMicrotask(watch);
  return mm.parseBuffer(buf, { path: filename }, { duration: true, signal: ac.signal }).finally(() => { live = false; });
}

async function probe(buf, filename, stopInMs) {
  const mm = await loaded;
  if (!mm) return null;
  const meta = await parseUntil(mm, buf, filename, stopInMs);
  const d = meta?.format?.duration;
  if (!(Number.isFinite(d) && d > 0)) return null;
  let pictureBytes = 0;
  for (const pic of meta?.common?.picture || []) pictureBytes += pic?.data?.length || 0;
  const channels = Number(meta?.format?.numberOfChannels);
  const sampleRate = Number(meta?.format?.sampleRate);
  // Audio tracks the container lists (TrackType audio is 2): a file with
  // more than one is converted to the first, the one that was measured.
  const tracks = Array.isArray(meta?.format?.trackInfo) ? meta.format.trackInfo : [];
  const audioTracks = tracks.filter((t) => t && (t.type === 2 || t.audio)).length;
  return {
    audioTracks,
    durationSec: d,
    lossy: meta?.format?.lossless === false,
    hasVideo: meta?.format?.hasVideo,
    channels: Number.isInteger(channels) ? channels : null,
    sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : null,
    pictureBytes,
  };
}

parentPort.on("message", async (msg) => {
  const id = msg?.id;
  let result = null;
  try {
    if (msg?.ab instanceof ArrayBuffer) result = await probe(Buffer.from(msg.ab), String(msg.filename || ""), typeof msg.stopInMs === "number" ? msg.stopInMs : undefined);
  } catch {
    result = null;
  }
  parentPort.postMessage({ id, result });
});
