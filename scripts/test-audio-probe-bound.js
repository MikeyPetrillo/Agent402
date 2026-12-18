// The transcription tools' container probe (src/tools/audio-probe.js) never
// holds the serving thread on a crafted file. music-metadata walks every
// chunk, box or block a file lists, synchronously: a WAV of three million
// empty chunks held the event loop about two seconds, a crafted MP4 longer.
//   - A container listing more headers than CONTAINER_HEADERS_MAX (WAV, AIFF,
//     FLAC, MP4 top level and nested) is counted from its headers and never
//     handed to the parser (no worker is started); the probe answers null.
//   - The parse runs in a worker thread: the event loop stays responsive
//     during a probe, and a probe past its deadline answers null with the
//     worker ended.
//   - CONTROL: an ordinary WAV, AIFF, FLAC and MP4 are counted under the bound,
//     and an ordinary WAV probes to its length.
//   - The workers are long-lived: a warm probe starts no worker and answers in
//     a small fraction of a worker's start-up; twenty concurrent probes all
//     wait inside the deadline for a worker and none answers null; a parse
//     still running at its deadline answers null, its worker is terminated,
//     and the next probe is answered by a fresh one.
//
//   node scripts/test-audio-probe-bound.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { probeDurationSeconds } from "../src/tools/stt-kit.js";
import { oursMs, gapMeter, bound } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

function wav(junkChunks, seconds = 3) {
  const fmt = Buffer.alloc(24);
  fmt.write("fmt ", 0); fmt.writeUInt32LE(16, 4); fmt.writeUInt16LE(1, 8); fmt.writeUInt16LE(1, 10);
  fmt.writeUInt32LE(16000, 12); fmt.writeUInt32LE(32000, 16); fmt.writeUInt16LE(2, 20); fmt.writeUInt16LE(16, 22);
  const junk = Buffer.alloc(8 * junkChunks);
  for (let i = 0; i < junkChunks; i++) junk.write("junk", i * 8);
  const data = Buffer.alloc(8 + 32000 * seconds);
  data.write("data", 0); data.writeUInt32LE(32000 * seconds, 4);
  const body = Buffer.concat([Buffer.from("WAVE"), fmt, junk, data]);
  const h = Buffer.alloc(8); h.write("RIFF", 0); h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}
function aiff(junkChunks) {
  const comm = Buffer.alloc(26);
  comm.write("COMM", 0); comm.writeUInt32BE(18, 4); comm.writeUInt16BE(1, 8); comm.writeUInt32BE(16000, 10); comm.writeUInt16BE(16, 14);
  Buffer.from([0x40, 0x0c, 0xfa, 0, 0, 0, 0, 0, 0, 0]).copy(comm, 16);
  const junk = Buffer.alloc(8 * junkChunks);
  for (let i = 0; i < junkChunks; i++) junk.write("junk", i * 8);
  const body = Buffer.concat([Buffer.from("AIFF"), comm, junk]);
  const h = Buffer.alloc(8); h.write("FORM", 0); h.writeUInt32BE(body.length, 4);
  return Buffer.concat([h, body]);
}
function flac(padBlocks) {
  const si = Buffer.alloc(38);
  si[0] = padBlocks ? 0 : 0x80; si.writeUIntBE(34, 1, 3); si.writeUInt16BE(4096, 4); si.writeUInt16BE(4096, 6);
  si.writeBigUInt64BE((16000n << 44n) | (15n << 36n) | 16000n, 14);
  const pads = Buffer.alloc(4 * padBlocks);
  for (let i = 0; i < padBlocks; i++) pads[i * 4] = i === padBlocks - 1 ? 0x81 : 0x01;
  return Buffer.concat([Buffer.from("fLaC"), si, pads]);
}
const box = (type, payload = Buffer.alloc(0)) => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + payload.length, 0); h.write(type, 4); return Buffer.concat([h, payload]); };
const empties = (type, n) => { const b = Buffer.alloc(8 * n); for (let i = 0; i < n; i++) { b.writeUInt32BE(8, i * 8); b.write(type, i * 8 + 4, "latin1"); } return b; };
const ftyp = () => box("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42isom"));

// Loaded so that a tree without the module still runs every check (and fails them).
const probeModule = await import("../src/tools/audio-probe.js").catch((e) => { ok(false, `src/tools/audio-probe.js loads (${e.message})`); return {}; });
const {
  containerHeaderCount = () => ({ kind: null, headers: 0, over: false }),
  CONTAINER_HEADERS_MAX = 65_536,
  audioProbeState = () => ({ spawned: 0, running: 0, waiting: 0 }),
  AUDIO_PROBE_WORKERS_MAX = 2,
  __setAudioProbeDeadlineForTest = () => {},
  __setAudioProbeSelfStopForTest = () => {},
} = probeModule;
// A turn that held the loop is read when the meter's timer next runs.
const settled = () => new Promise((r) => setTimeout(r, 20));
const OVER = 3_000_000;

// 1. The structural count, format by format.
const crafted = {
  "WAV (RIFF chunks)": wav(OVER),
  "AIFF (IFF chunks)": aiff(OVER),
  "FLAC (metadata blocks)": flac(OVER),
  "MP4 (top-level boxes)": Buffer.concat([ftyp(), empties("free", OVER)]),
  "MP4 (boxes nested in moov)": Buffer.concat([ftyp(), box("moov", empties("udta", OVER))]),
  "M4A (ilst items in udta/meta)": Buffer.concat([ftyp(), box("moov", box("udta", box("meta", Buffer.concat([Buffer.alloc(4), box("ilst", empties("\xa9nam", OVER))]))))]),
};
for (const [name, buf] of Object.entries(crafted)) {
  const t0 = oursMs();
  const c = containerHeaderCount(buf);
  const ms = oursMs() - t0;
  ok(c.over && c.headers === CONTAINER_HEADERS_MAX + 1, `${name}: ${OVER} headers are counted past the bound and the walk stops there (${c.kind}, ${c.headers}, ${ms.toFixed(1)} ms)`);
}
const ordinary = {
  "WAV": wav(3),
  "AIFF": aiff(2),
  "FLAC": flac(3),
  // A fragmented M4A: one moof (mfhd, traf: tfhd, tfdt, trun) and one mdat per fragment.
  "fragmented M4A (900 fragments)": Buffer.concat([ftyp(), box("moov", Buffer.concat([box("mvhd", Buffer.alloc(100)), box("trak", box("mdia", box("minf", box("stbl", box("stsd", Buffer.alloc(16))))))])),
    ...Array.from({ length: 900 }, () => Buffer.concat([box("moof", Buffer.concat([box("mfhd", Buffer.alloc(8)), box("traf", Buffer.concat([box("tfhd", Buffer.alloc(8)), box("tfdt", Buffer.alloc(8)), box("trun", Buffer.alloc(64))]))])), box("mdat", Buffer.alloc(256))]))]),
};
for (const [name, buf] of Object.entries(ordinary)) {
  const c = containerHeaderCount(buf);
  ok(!c.over && c.kind !== null && c.headers > 0, `CONTROL ${name}: counted under the bound (${c.kind}, ${c.headers} headers)`);
}

// 2. A crafted WAV is refused before the parser: the event loop stays
//    responsive, the probe answers null, and no worker is started for it.
const lim = bound(50, 5);
{
  const before = audioProbeState().spawned;
  const meter = gapMeter(2);
  const d = await probeDurationSeconds(crafted["WAV (RIFF chunks)"], "audio.wav");
  await settled();
  const { worst } = meter.stop();
  ok(d === null, `a WAV listing ${OVER} chunks probes to null (got ${d})`);
  ok(worst < lim.ms, `the event loop stays responsive while it is probed (longest turn ${worst.toFixed(0)} ms; ${lim.note})`);
  ok(audioProbeState().spawned === before, "the parser never sees it: no probe worker was started");
}
{
  const before = audioProbeState().spawned;
  const meter = gapMeter(2);
  const d = await probeDurationSeconds(crafted["MP4 (top-level boxes)"], "audio.m4a");
  await settled();
  const { worst } = meter.stop();
  ok(d === null && worst < lim.ms && audioProbeState().spawned === before, `an MP4 listing ${OVER} boxes probes to null without a worker and without holding the loop (${worst.toFixed(0)} ms)`);
}

// 3. CONTROL: an ordinary WAV probes to its length, in a worker.
{
  const before = audioProbeState().parsed;
  const meter = gapMeter(2);
  const d = await probeDurationSeconds(wav(3, 60), "audio.wav");
  await settled();
  const { worst } = meter.stop();
  ok(Math.abs(d - 60) < 0.01, `CONTROL: an ordinary 60 s WAV probes to ${d} s`);
  ok(audioProbeState().parsed === before + 1, "CONTROL: its headers were read in a probe worker");
  ok(worst < lim.ms, `CONTROL: the event loop stays responsive while it is probed (${worst.toFixed(0)} ms)`);
}

// 4. A probe past its deadline gives way: null, and the worker is ended.
// An MP3 of 300,000 frames, each followed by one stray byte, which the parser
// resyncs past frame by frame (hundreds of ms; back-to-back frames of one
// bitrate are read in tens of ms since music-metadata 13).
const slowMp3 = () => { const frame = Buffer.alloc(73); frame[0] = 0xff; frame[1] = 0xe3; frame[2] = 0x18; frame[3] = 0xc4; return Buffer.concat(Array.from({ length: 300_000 }, () => frame)); };
__setAudioProbeDeadlineForTest(1);
{
  const d = await probeDurationSeconds(slowMp3(), "audio.mp3");
  ok(d === null, `a probe past its deadline answers null (got ${d})`);
  ok(audioProbeState().running === 0 && audioProbeState().waiting === 0, "its worker slot is free again");
}
__setAudioProbeDeadlineForTest(null);
{
  const d = await probeDurationSeconds(wav(3, 2), "audio.wav");
  ok(Math.abs(d - 2) < 0.01, `CONTROL: with the deadline restored a probe reads ${d} s`);
}
// 5. Concurrent probes past the workers share them and every one is answered.
{
  const ds = await Promise.all(Array.from({ length: 6 }, (_, i) => probeDurationSeconds(wav(1, i + 1), "audio.wav")));
  ok(ds.every((d, i) => Math.abs(d - (i + 1)) < 0.01), `six concurrent probes are each answered with their own length (${ds.join(", ")})`);
}

// 6. Warm probes reuse a worker: none is started, and each answers in a
//    small fraction of a worker's start-up (about 40-50 ms per probe when every
//    probe started its own).
{
  await probeDurationSeconds(wav(1, 1), "audio.wav");
  const before = audioProbeState().spawned;
  const ts = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    const d = await probeDurationSeconds(wav(1, 3), "audio.wav");
    ts.push(performance.now() - t0);
    if (Math.abs(d - 3) >= 0.01) ts.push(Infinity);
  }
  ts.sort((a, b) => a - b);
  const median = ts[Math.floor(ts.length / 2)];
  ok(audioProbeState().spawned === before, `ten warm probes start no worker (${audioProbeState().spawned - before} started)`);
  ok(median < 15, `a warm probe answers well under a worker's start-up (median ${median.toFixed(1)} ms, bound 15 ms)`);
}

// 7. Twenty concurrent probes wait inside the deadline for a worker: every one
//    is answered with its own length, none null, by at most the pool's workers.
{
  const t0 = performance.now();
  const ds = await Promise.all(Array.from({ length: 20 }, (_, i) => probeDurationSeconds(wav(1, i + 1), "audio.wav")));
  const ms = performance.now() - t0;
  const nulls = ds.filter((d) => d == null).length;
  ok(nulls === 0 && ds.every((d, i) => Math.abs(d - (i + 1)) < 0.01), `twenty concurrent probes are all answered (${nulls} null, ${ms.toFixed(0)} ms)`);
  ok(audioProbeState().live <= AUDIO_PROBE_WORKERS_MAX && audioProbeState().waiting === 0, `the pool held at most ${AUDIO_PROBE_WORKERS_MAX} workers (${audioProbeState().live} alive)`);
}

// 8. A 25 MB upload reaches the worker without one long copy on this thread.
{
  const big = wav(1, 780);
  await probeDurationSeconds(big, "audio.wav");
  const meter = gapMeter(2);
  const d = await probeDurationSeconds(big, "audio.wav");
  await settled();
  const { worst } = meter.stop();
  ok(Math.abs(d - 780) < 0.01 && worst < lim.ms, `a ${(big.length / 1048576).toFixed(0)} MB WAV probes to ${d} s without holding the loop (${worst.toFixed(1)} ms)`);
}

// 9. A parse still running near its deadline (an MP3 of 300,000 frames the
//    parser scans one by one, hundreds of milliseconds) stops itself: the
//    worker aborts it (AbortSignal) a margin before the deadline and answers
//    null, and is kept. The backstop, with that stop turned off: the parse
//    still running at the deadline answers null there, its worker is
//    terminated, and the next probe is answered by a fresh worker.
{
  const slow = slowMp3();
  await probeDurationSeconds(wav(1, 1), "audio.wav");
  const liveBefore = audioProbeState().live, spawnedBefore = audioProbeState().spawned, parsedBefore = audioProbeState().parsed;
  // 400 ms: the stop falls 100 ms before it (a quarter), room for a loaded runner's reply.
  __setAudioProbeDeadlineForTest(400);
  let t0 = performance.now();
  let d = await probeDurationSeconds(slow, "audio.mp3");
  let ms = performance.now() - t0;
  const stopped = audioProbeState();
  ok(d === null && ms < 400, `a parse past its stop time stops itself and answers null before the deadline (${ms.toFixed(0)} ms, got ${d})`);
  ok(stopped.parsed === parsedBefore + 1 && stopped.live === liveBefore && stopped.spawned === spawnedBefore && stopped.running === 0, `its worker answered and is kept (${liveBefore} alive before, ${stopped.live} after, ${stopped.spawned - spawnedBefore} started)`);
  const after = await probeDurationSeconds(wav(1, 3), "audio.wav");
  ok(Math.abs(after - 3) < 0.01 && audioProbeState().spawned === spawnedBefore, `the kept worker answers the next probe (${after} s, no worker started)`);

  __setAudioProbeSelfStopForTest(false);
  __setAudioProbeDeadlineForTest(150);
  const liveBefore2 = audioProbeState().live;
  t0 = performance.now();
  d = await probeDurationSeconds(slow, "audio.mp3");
  ms = performance.now() - t0;
  __setAudioProbeSelfStopForTest(true);
  __setAudioProbeDeadlineForTest(null);
  ok(d === null && ms >= 140 && ms < 1_000, `backstop: a parse not stopped answers null at the deadline (${ms.toFixed(0)} ms, got ${d})`);
  const afterKill = audioProbeState();
  ok(liveBefore2 >= 1 && afterKill.live === liveBefore2 - 1 && afterKill.running === 0, `backstop: its worker is terminated and leaves the pool (${liveBefore2} alive before, ${afterKill.live} after)`);
  // Two at once take every worker the pool holds, so one is a fresh start.
  const pair = await Promise.all([probeDurationSeconds(wav(1, 4), "audio.wav"), probeDurationSeconds(wav(1, 5), "audio.wav")]);
  const refilled = audioProbeState();
  ok(Math.abs(pair[0] - 4) < 0.01 && Math.abs(pair[1] - 5) < 0.01, `the next probes are answered (${pair.join(", ")} s)`);
  ok(refilled.spawned > afterKill.spawned && refilled.live <= AUDIO_PROBE_WORKERS_MAX, `a fresh worker replaced the ended one (${refilled.spawned - afterKill.spawned} started, ${refilled.live} alive)`);
  // CONTROL: with the default deadline the same file is read to its length.
  const full = await probeDurationSeconds(slow, "audio.mp3");
  ok(Number.isFinite(full) && full > 0, `CONTROL: with the default deadline the slow MP3 is read (${full} s)`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
