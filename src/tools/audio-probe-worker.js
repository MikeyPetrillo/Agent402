// Reads audio containers' headers with music-metadata, for audio-probe.js: a
// long-lived worker that answers one probe at a time. Each message carries a
// transferred copy of one file; the answer posts what its headers declare:
// the duration, whether the codec is lossy, whether a video track is present,
// the channel count, the sample rate, the number of audio tracks and the
// bytes of embedded pictures. `result` is null when the container declares no
// duration or cannot be read.
import { parentPort } from "node:worker_threads";
import { loadMusicMetadata } from "./lazy-deps.js";

// Loaded at start, so the first probe does not pay the import.
const loaded = loadMusicMetadata().catch(() => null);

async function probe(buf, filename) {
  const mm = await loaded;
  if (!mm) return null;
  const meta = await mm.parseBuffer(buf, { path: filename }, { duration: true });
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
    if (msg?.ab instanceof ArrayBuffer) result = await probe(Buffer.from(msg.ab), String(msg.filename || ""));
  } catch {
    result = null;
  }
  parentPort.postMessage({ id, result });
});
