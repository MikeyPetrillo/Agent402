// Reads one audio container's headers with music-metadata, for audio-probe.js,
// and posts what they declare: the duration, whether the codec is lossy,
// whether a video track is present, the channel count, the sample rate, the
// number of audio tracks and the bytes of embedded pictures. `result` is null
// when the container declares no duration or cannot be read.
import { parentPort, workerData } from "node:worker_threads";
import { loadMusicMetadata } from "./lazy-deps.js";

const { buf, filename } = workerData;
let result = null;
try {
  const { parseBuffer } = await loadMusicMetadata();
  const meta = await parseBuffer(buf, { path: filename }, { duration: true });
  const d = meta?.format?.duration;
  if (Number.isFinite(d) && d > 0) {
    let pictureBytes = 0;
    for (const pic of meta?.common?.picture || []) pictureBytes += pic?.data?.length || 0;
    const channels = Number(meta?.format?.numberOfChannels);
    const sampleRate = Number(meta?.format?.sampleRate);
    // Audio tracks the container lists (TrackType audio is 2): a file with
    // more than one is converted to the first, the one that was measured.
    const tracks = Array.isArray(meta?.format?.trackInfo) ? meta.format.trackInfo : [];
    const audioTracks = tracks.filter((t) => t && (t.type === 2 || t.audio)).length;
    result = {
      audioTracks,
      durationSec: d,
      lossy: meta?.format?.lossless === false,
      hasVideo: meta?.format?.hasVideo,
      channels: Number.isInteger(channels) ? channels : null,
      sampleRate: Number.isFinite(sampleRate) && sampleRate > 0 ? sampleRate : null,
      pictureBytes,
    };
  }
} catch {
  result = null;
}
parentPort.postMessage({ result });
