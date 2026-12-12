// Join video clips (src/tools/video-join-kit.js), offline, with real ffmpeg:
//   - the published example (two fixture clips, WebVTT captions) answers with
//     an MP4 of their joined length, and no video decoder opens on the copy
//     path (the whitelist refuses h264 in ffmpeg's own words);
//   - soft captions are a mov_text track; a voiceover replaces the sound and
//     the answer carries the AI-generated voice mark; voiceover text spread
//     into cues; burned-in captions only with VIDEO_JOIN_BURN=on;
//   - refusals before any paid work: too few or too many clips, an http URL,
//     a body that is not MP4, different picture sizes, video that is not
//     H.264, a run past the length cap, burn while off, cue and voiceover caps;
//   - settle first: an armed run reads and checks its clips, then settles,
//     then calls the speech upstream, once; a clip refused before that point
//     settles nothing;
//   - the MP4 mux takes the picture size from MP4 segments through the concat
//     demuxer, never from an MPEG-TS input (ffmpeg 5.1, the image's, writes no
//     MP4 from MPEG-TS with the video decoder refused: "dimensions not set");
//     clips from different encoders, frame rates and AAC layouts join;
//   - an ffmpeg failure names its cause, not the bare last line;
//   - the slot: one join at a time, a bounded queue, 503 past it;
//   - price: the work plus the voiceover tier's price, read from its kit.
//
//   node scripts/test-video-join.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { isHost } from "./lib/url-host.js";
import { waitUntil } from "./lib/wait-until.js";

delete process.env.VIDEO_JOIN_BURN;
const K = await import("../src/tools/video-join-kit.js");
const { AI_MP4_COMMENT } = await import("../src/ai-media-mark.js");
const { TTS_TOOLS } = await import("../src/tools/tts-kit.js");
const { AUDIO_DECODERS } = await import("../src/tools/media-kit.js");
const { runAsRouteCall } = await import("../src/not-charged.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const caught = async (fn) => { try { await runAsRouteCall(fn); return null; } catch (e) { return e; } };
const FIX = (name) => readFileSync(new URL(`../assets/fixtures/${name}`, import.meta.url));
const tool = K.VIDEO_JOIN_TOOLS[0];

let haveFfmpeg = true;
try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); } catch { haveFfmpeg = false; }
if (!haveFfmpeg) {
  if (process.env.CI) ok(false, "ffmpeg is installed on this CI runner");
  else console.log("SKIP - real-ffmpeg checks (ffmpeg not installed here; CI and production have it)");
}

// ---- price and listing ----
{
  const lite = TTS_TOOLS.find((t) => t.slug === "tts-lite");
  const liteUsd = Number(lite.price.slice(1));
  ok(K.VIDEO_JOIN_PRICE_USD > liteUsd && tool.price === `$${K.VIDEO_JOIN_PRICE_USD.toFixed(3)}`, `the price is the join's work plus the voiceover tier's price (${tool.price})`);
  ok(tool.modelBacked === true && /model-backed/.test(tool.description) && tool.description.includes("AI-generated voice"), "listed model-backed, and says only the voiceover is");
  ok(!/burn/.test(tool.description) && !tool.discovery.inputSchema.properties.captions.properties.mode.enum.includes("burn"), "burn is not offered in the listing while its switch is off");
  ok(K.VOICE_MAX_CHARS === lite.discovery.inputSchema.properties.text.maxLength, "the voiceover cap is the speech tier's own");
  const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
  ok(WALLET_ONLY_SLUGS.has("video-join"), "wallet-only (it reads caller URLs)");
  const { settleFirstSlugs } = await import("../src/settle-first-tools.js");
  ok(settleFirstSlugs([]).has("video-join"), "on the settle-first list (its voiceover settles at the speech tier's settle point)");
}

// ---- input refusals (no I/O) ----
{
  const two = ["https://a.test/1.mp4", "https://a.test/2.mp4"];
  const cases = [
    [{ clips: ["https://a.test/1.mp4"] }, '"clips" must be a list'],
    [{ clips: Array(9).fill("https://a.test/1.mp4") }, '"clips" must be a list'],
    [{ clips: ["http://a.test/1.mp4", "https://a.test/2.mp4"] }, '"clips[0]" must be an https URL'],
    [{ clips: two, voiceover: { text: "x".repeat(K.VOICE_MAX_CHARS + 1) } }, "the most is"],
    [{ clips: two, captions: { mode: "vtt" } }, 'needs "cues", or a "voiceover"'],
    [{ clips: two, captions: { mode: "burn", cues: [{ start: 0, end: 1, text: "a" }] } }, "is not offered on this server"],
    [{ clips: two, captions: { cues: [{ start: 2, end: 1, text: "a" }] } }, "needs a start and an end"],
    [{ clips: two, captions: { cues: Array(K.MAX_CUES + 1).fill({ start: 0, end: 1, text: "a" }) } }, "must be a list of 1 to"],
  ];
  for (const [input, frag] of cases) {
    let e = null;
    try { K.validateJoinInput(input); } catch (x) { e = x; }
    ok(e?.statusCode === 400 && String(e.message).includes(frag), `400 before any read: ${frag} (${e?.message?.slice(0, 80)})`);
  }
  const v = K.validateJoinInput({ clips: two, captions: { cues: [{ start: 0, end: 1, text: "a\u0000b\nc <i>d</i>" }] } });
  ok(v.captions.mode === "vtt" && v.captions.cues[0].text === "a b c <i>d</i>" && K.buildVtt(v.captions.cues).includes("a b c &lt;i&gt;d&lt;/i&gt;"), "cue text is one plain line, escaped in the WebVTT");
  const cues = K.spreadCues("One. Two words here! And a third sentence?", 6);
  ok(cues.length === 3 && cues[0].start === 0 && Math.abs(cues[2].end - 6) < 0.01 && cues.every((c, i) => i === 0 || c.start === cues[i - 1].end), "voiceover text spreads into one cue a sentence over its length");
}

if (haveFfmpeg) {
  const dir = mkdtempSync(join(tmpdir(), "a402-vj-"));
  const make = (name, args) => { const p = join(dir, name); execFileSync("ffmpeg", ["-hide_banner", "-v", "error", "-y", ...args, p]); return readFileSync(p); };
  const clipsByUrl = new Map([
    ["https://agent402.tools/fixtures/sample-clip-a.mp4", FIX("sample-clip-a.mp4")],
    ["https://agent402.tools/fixtures/sample-clip-b.mp4", FIX("sample-clip-b.mp4")],
    ["https://x.test/wide.mp4", make("wide.mp4", ["-f", "lavfi", "-i", "testsrc=size=640x360:rate=24:duration=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an"])],
    ["https://x.test/mpeg4.mp4", make("m4.mp4", ["-f", "lavfi", "-i", "testsrc=size=320x180:rate=24:duration=1", "-c:v", "mpeg4", "-an"])],
    ["https://x.test/long.mp4", make("long.mp4", ["-f", "lavfi", "-i", "testsrc=size=320x180:rate=4:duration=35", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-an"])],
    ["https://x.test/page.html", Buffer.from("<html><body>not a clip</body></html>")],
  ]);
  const reads = [];
  K.__setClipReaderForTest(async (url, max) => { reads.push(url); const b = clipsByUrl.get(url); if (!b) throw Object.assign(new Error("no such clip"), { statusCode: 400 }); if (b.length > max) throw Object.assign(new Error("too large"), { statusCode: 413 }); return b; });
  // Every ffmpeg run's arguments and stderr, for the decoder checks.
  const runs = [];
  // A run that reads a concat list keeps the list's text (the list is gone after the call).
  const listOf = (args) => { const at = args.indexOf("concat"); return at === -1 ? null : readFileSync(args[args.indexOf("-i", at) + 1], "utf8"); };
  K.__setExecFileForTest((bin, args, opts, cb) => { const list = listOf(args); execFile(bin, args, opts, (e, so, se) => { runs.push({ bin, args, list, stderr: String(se) }); cb(e, so, se); }); });
  const voiceMp3 = make("voice.mp3", ["-f", "lavfi", "-i", "sine=f=330:duration=3", "-c:a", "libmp3lame"]);
  const spoken = [];
  K.__setSpeakForTest(async (i) => { spoken.push(i); return { model: "hexgrad/kokoro-82m", voice: "af_alloy", format: "mp3", audio: voiceMp3.toString("base64"), chars: i.text.length }; });
  const streamsOf = (b64) => {
    const p = join(dir, `o${Math.random().toString(36).slice(2)}.mp4`);
    writeFileSync(p, Buffer.from(b64, "base64"));
    let err = "";
    try { execFileSync("ffmpeg", ["-hide_banner", "-i", p], { stdio: ["ignore", "ignore", "pipe"] }); } catch (e) { err = String(e.stderr); }
    return err;
  };

  // ---- the published example ----
  runs.length = 0;
  const ex = await runAsRouteCall(() => tool.handler(tool.discovery.input));
  const info = streamsOf(ex.video);
  ok(ex.contentType === "video/mp4" && ex.clips === 2 && Math.abs(ex.durationSeconds - 4) < 0.1 && ex.width === 320 && ex.height === 180 && ex.audio === "none", `the published example answers a 4 s 320x180 MP4 (${ex.durationSeconds} s, ${ex.bytes} bytes)`);
  ok(/Duration: 00:00:0[34]\.\d+/.test(info) && /Video: h264/.test(info) && !/Audio:/.test(info), "the MP4 holds the H.264 picture and no sound");
  ok(ex.captions?.mode === "vtt" && ex.captions.cues === 2 && ex.captions.vtt.startsWith("WEBVTT") && ex.captions.vtt.includes("00:00:02.000 --> 00:00:04.000\nSecond clip"), "the WebVTT sidecar is in the answer");
  ok(Object.keys(ex).every((k) => Object.hasOwn(tool.discovery.output.example, k) || k === "video"), "the answer has the published example's fields");
  ok(runs.length > 0 && runs.every((r) => { const a = r.args; return a.reduce((good, x, i) => good && (x !== "-i" || a.lastIndexOf("-codec_whitelist", i) > a.lastIndexOf("-i", i - 1)), true); }), "every ffmpeg and ffprobe run passes a decoder list before each input");
  ok(runs.every((r) => { const lists = r.args.flatMap((x, i) => (x === "-codec_whitelist" ? [r.args[i + 1]] : [])); return lists.every((l) => l === AUDIO_DECODERS || l === "webvtt"); }), "the copy path's lists are the audio decoders (and our own WebVTT)");
  ok(runs.some((r) => /Codec \(h264\) not on whitelist/.test(r.stderr)) && runs.every((r) => !/-c:v.?libx264/.test(r.args.join(" "))), "no video decoder opened: ffmpeg refused h264 itself, and nothing re-encoded the picture");
  ok(reads.join(",") === tool.discovery.input.clips.join(","), "the clips were read in order");
  // The MP4 mux learns the picture size from a container that states it. An
  // MPEG-TS input with the H.264 decoder refused states none on the
  // production image's ffmpeg (5.1): the run ends "dimensions not set", the
  // example answered 422 there and the route could not be bought. Read off the
  // runs' arguments, so it holds on any ffmpeg this suite runs on.
  const inputsOf = (a) => a.flatMap((x, i) => (x === "-i" ? [a.lastIndexOf("-f", i) >= 0 ? a[a.lastIndexOf("-f", i) + 1] : null] : []));
  const muxRuns = runs.filter((r) => r.bin === "ffmpeg" && r.args.includes("-movflags"));
  ok(muxRuns.length === 1 && inputsOf(muxRuns[0].args)[0] === "concat" && muxRuns[0].args.includes("-format_whitelist") && muxRuns[0].args[muxRuns[0].args.indexOf("-format_whitelist") + 1] === "concat,mov", `the MP4 mux reads the joined segments through the concat demuxer, its inputs readable only as MP4 (${muxRuns.map((r) => inputsOf(r.args).join("+")).join(", ")})`);
  ok(muxRuns[0]?.list === "ffconcat version 1.0\nfile s0.mp4\nduration 2\nfile s1.mp4\nduration 2\n" && muxRuns[0].args[muxRuns[0].args.indexOf("-safe") + 1] === "1" && muxRuns[0].args.indexOf("-format_whitelist") < muxRuns[0].args.indexOf("-i"), `the list names each MP4 segment by relative name with its length, safe mode on (${JSON.stringify(muxRuns[0]?.list)})`);
  ok(runs.filter((r) => r.bin === "ffmpeg" && inputsOf(r.args)[0] === "mov").every((r) => r.args.at(-1).endsWith(".mp4") && r.args.indexOf("0:v:0") < r.args.indexOf("-c:v")), "each clip is copied into an MP4 segment of its own, the picture mapped first");
  ok(runs.every((r) => !inputsOf(r.args).includes("mpegts")) && runs.filter((r) => r.args.includes("-video_track_timescale")).every((r) => inputsOf(r.args)[0] === "mov" && r.args.at(-2) === "mp4"), "no run reads MPEG-TS: each clip is copied to an MP4 segment on one timescale");
  ok(K.ffmpegCause("[h264 @ 0x7c5d010380] Codec (h264) not on whitelist 'aac'\n    Last message repeated 1 times\n[mp4 @ 0xb195f0626160] dimensions not set\nCould not write header for output file #0 (incorrect codec parameters ?): Invalid argument\nError initializing output stream 0:0 -- \n") === "dimensions not set", "a failed run names its cause (the first line past the decoder refusals), not the bare last line");
  ok(K.ffmpegCause("") === "" && K.ffmpegCause("only line") === "only line", "control: an empty stderr names nothing; a single line is itself");

  // ---- clips from different encoders, frame rates and AAC layouts ----
  {
    clipsByUrl.set("https://x.test/base25.mp4", make("base25.mp4", ["-f", "lavfi", "-i", "testsrc=size=320x180:rate=25:duration=2", "-f", "lavfi", "-i", "sine=f=440:duration=2:sample_rate=44100", "-c:v", "libx264", "-profile:v", "baseline", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "1", "-shortest"]));
    clipsByUrl.set("https://x.test/high30.mp4", make("high30.mp4", ["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=1.5", "-f", "lavfi", "-i", "sine=f=660:duration=1.5:sample_rate=48000", "-c:v", "libx264", "-profile:v", "high", "-pix_fmt", "yuv420p", "-x264-params", "keyint=10", "-c:a", "aac", "-ac", "2", "-shortest"]));
    const mixed = await runAsRouteCall(() => tool.handler({ clips: ["https://x.test/base25.mp4", "https://x.test/high30.mp4"] }));
    const p = join(dir, "mixed.mp4");
    writeFileSync(p, Buffer.from(mixed.video, "base64"));
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format=duration:stream=codec_type,nb_frames", "-of", "json", p], { encoding: "utf8" }));
    const v = probe.streams.find((x) => x.codec_type === "video");
    let decodeErrors = "";
    try { decodeErrors = execFileSync("ffmpeg", ["-v", "error", "-i", p, "-f", "null", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { decodeErrors = String(e.stderr || e.message); }
    ok(mixed.audio === "clips" && Math.abs(Number(probe.format.duration) - 3.5) < 0.2 && Number(v?.nb_frames) === 95 && probe.streams.some((x) => x.codec_type === "audio"), `a 25 fps baseline clip and a 30 fps high-profile clip with different AAC layouts join into 3.5 s, 95 frames, with sound (${probe.format.duration} s, ${v?.nb_frames} frames, audio ${mixed.audio})`);
    ok(decodeErrors.trim() === "", `the mixed join decodes with no error (${decodeErrors.trim().slice(0, 120)})`);
  }

  // ---- soft captions and a voiceover ----
  const soft = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips, voiceover: { text: "Hello there. This is the second line.", voice: "nova" }, captions: { mode: "soft" } }));
  const si = streamsOf(soft.video);
  ok(soft.audio === "voiceover" && soft.voiceover?.model === "hexgrad/kokoro-82m" && soft.aiGeneratedVoice === true && spoken.at(-1)?.format === "mp3" && spoken.at(-1)?.voice === "nova", "a voiceover is spoken by the speech tier and the answer carries the AI-generated voice mark");
  ok(/Audio: aac/.test(si) && /Subtitle: mov_text/.test(si) && /Video: h264/.test(si), "the MP4 carries the voiceover as AAC and the captions as a subtitle track");
  ok(soft.captions.cues === 2 && /Hello there\./.test(soft.captions.vtt), "without cues the voiceover's text becomes the captions");
  // The file itself carries the AI-generated mark, read back from its metadata.
  const tagsOf = (b64) => {
    const p = join(dir, `t${Math.random().toString(36).slice(2)}.mp4`);
    writeFileSync(p, Buffer.from(b64, "base64"));
    return JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_entries", "format_tags", "-of", "json", p], { encoding: "utf8" })).format?.tags || {};
  };
  const softTags = tagsOf(soft.video);
  ok(softTags.comment === AI_MP4_COMMENT && /compositeWithTrainedAlgorithmicMedia/.test(softTags.comment), `a join with a voiceover carries the AI-generated mark in the MP4's own metadata (${JSON.stringify(softTags)})`);
  ok(!tagsOf(ex.video).comment, "control: a join with no voiceover carries no AI mark");

  // ---- refusals after the read, before any paid work ----
  spoken.length = 0;
  for (const [clips, status, frag] of [
    [["https://agent402.tools/fixtures/sample-clip-a.mp4", "https://x.test/wide.mp4"], 422, "same picture size"],
    [["https://agent402.tools/fixtures/sample-clip-a.mp4", "https://x.test/mpeg4.mp4"], 422, "must be H.264"],
    [["https://agent402.tools/fixtures/sample-clip-a.mp4", "https://x.test/page.html"], 422, "did not serve an MP4"],
    [["https://x.test/long.mp4", "https://x.test/long.mp4"], 422, "the most is 60 s"],
  ]) {
    const e = await caught(() => tool.handler({ clips, voiceover: "Never spoken." }));
    ok(e?.statusCode === status && String(e.message).includes(frag), `${status} ${frag} (${String(e?.message).slice(0, 90)})`);
  }
  ok(spoken.length === 0, "none of those reached the voiceover's model call");

  // ---- burn, with its switch on ----
  process.env.VIDEO_JOIN_BURN = "on";
  runs.length = 0;
  const burned = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips, captions: { mode: "burn", cues: [{ start: 0, end: 2, text: "Burned in" }] } }));
  const bi = streamsOf(burned.video);
  const burnedVoice = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips, voiceover: "A spoken line.", captions: { mode: "burn" } }));
  ok(tagsOf(burnedVoice.video).comment === AI_MP4_COMMENT, "a burned-in join with a voiceover carries the mark too");
  ok(burned.captions?.mode === "burn" && /Video: h264/.test(bi) && !/Subtitle/.test(bi) && Math.abs(burned.durationSeconds - 4) < 0.1, "burn draws the captions into the picture (no subtitle track)");
  const burnRun = runs.find((r) => r.args.includes("-filter_complex"));
  ok(burnRun && burnRun.args[burnRun.args.indexOf("-codec_whitelist") + 1] === K.BURN_DECODERS && burnRun.args.includes("libx264"), "only the burn run opens the H.264 decoder (its own list) and re-encodes");
  const longBurn = await caught(() => tool.handler({ clips: ["https://x.test/long.mp4", "https://agent402.tools/fixtures/sample-clip-a.mp4"], captions: { mode: "burn", cues: [{ start: 0, end: 1, text: "x" }] } }));
  ok(longBurn?.statusCode === 422 && /with burned-in captions/.test(longBurn.message), "burn holds a shorter length cap");
  delete process.env.VIDEO_JOIN_BURN;

  // ---- the slot: one at a time, a bounded queue (the ffmpeg work holds it, not the reads) ----
  {
    let release;
    const gate = new Promise((r) => { release = r; });
    let held = false;
    K.__setExecFileForTest((bin, args, opts, cb) => {
      if (!held && args.includes("-video_track_timescale")) { held = true; gate.then(() => execFile(bin, args, opts, cb)); return; }
      execFile(bin, args, opts, cb);
    });
    K.__setClipReaderForTest(async (url) => clipsByUrl.get(url));
    const input = { clips: tool.discovery.input.clips };
    const first = runAsRouteCall(() => tool.handler(input)).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    const queued = Array.from({ length: 4 }, () => runAsRouteCall(() => tool.handler(input)).catch((e) => e));
    await waitUntil(() => K.__joinPoolForTest().waiting >= 4, { stepMs: 25 });
    const pool = K.__joinPoolForTest();
    const over = await caught(() => tool.handler(input));
    ok(pool.running === 1 && pool.waiting === 4 && over?.statusCode === 503 && over.retryAfter === 10, `one join runs, four wait, the next is a 503 with Retry-After (${JSON.stringify(pool)})`);
    release();
    const done = await Promise.all([first, ...queued]);
    ok(done.every((d) => d?.contentType === "video/mp4") && K.__joinPoolForTest().running === 0 && K.__joinPoolForTest().readBytes === 0, "the waiting joins run in turn and the slot and the read budget are free after");
    K.__setExecFileForTest(null);
  }

  // ---- a clip host that drips: cut at the run's read budget, never holding the slot ----
  {
    K.__setReadBudgetForTest(400);
    let dripping = 0;
    K.__setClipReaderForTest(async (url) => {
      if (isHost(url, "drip.test")) { dripping++; return new Promise(() => {}); } // never ends: a host that drips forever
      return clipsByUrl.get(url);
    });
    const t0 = Date.now();
    const slow = caught(() => tool.handler({ clips: ["https://drip.test/a.mp4", "https://drip.test/b.mp4"] }));
    await new Promise((r) => setTimeout(r, 50));
    const during = K.__joinPoolForTest();
    const other = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips })).catch((e) => e);
    const e = await slow;
    const took = Date.now() - t0;
    ok(during.running === 0 && dripping === 1, `while a host drips, the join slot is not held: the read is outside it (${JSON.stringify(during)})`);
    ok(other?.contentType === "video/mp4", `another caller's join runs while the slow host drips (${other?.statusCode || "200"})`);
    ok(e?.statusCode === 422 && /did not arrive within/.test(e.message) && took < 3_000, `the dripping run is cut at its read budget and answered 422 (${e?.statusCode}, ${took} ms)`);
    ok(K.READ_BUDGET_MS === 20_000 && K.__joinPoolForTest().readBytes === 0, "the read budget is 20 s for all clips of a run, and the bytes it held are given back");
    K.__setReadBudgetForTest(null);
    // Per caller: one caller cannot take every read place.
    const { runAsCallerOf } = await import("../src/dispatch-caller.js");
    let open;
    const wait = new Promise((r) => { open = r; });
    K.__setClipReaderForTest(async (url) => { await wait; return clipsByUrl.get(url); });
    const asCaller = (ip, fn) => runAsCallerOf({ ip, headers: {}, cdnUnproven: false }, fn);
    const mine = Array.from({ length: K.READS_PER_CALLER }, () => asCaller("198.51.100.7", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x));
    await new Promise((r) => setTimeout(r, 20));
    const extra = await asCaller("198.51.100.7", () => caught(() => tool.handler({ clips: tool.discovery.input.clips })));
    const newcomer = asCaller("203.0.113.9", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x);
    await new Promise((r) => setTimeout(r, 20));
    ok(extra?.statusCode === 503 && K.__joinPoolForTest().reading === K.READS_PER_CALLER + 1, `a caller already reading ${K.READS_PER_CALLER} runs is answered busy; another caller still reads (${extra?.statusCode}, ${K.__joinPoolForTest().reading} reading)`);
    open();
    const fin = await Promise.all([...mine, newcomer]);
    ok(fin.every((d) => d?.contentType === "video/mp4"), "the held runs and the newcomer all finish");
    // Per address, whatever keys it carries: one address with four credits keys
    // holds READS_PER_CALLER read places, not the pool; two other addresses
    // (control) are both served; one key from a second address is still one caller.
    let open2;
    const wait2 = new Promise((r) => { open2 = r; });
    K.__setClipReaderForTest(async (url) => { await wait2; return clipsByUrl.get(url); });
    const keyed = (ip, key, fn) => runAsCallerOf({ ip, headers: {}, cdnUnproven: false, creditsKeyId: key }, fn);
    const held = [], refused = [];
    for (let k = 0; k < 4; k++) for (let j = 0; j < 2; j++) {
      const p = keyed("203.0.113.7", `k${k}aaaaaaaaaaa`, () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x);
      held.push(p);
    }
    await new Promise((r) => setTimeout(r, 20));
    const afterFlood = K.__joinPoolForTest().reading;
    const sameKeyOtherIp = await keyed("192.0.2.44", "k0aaaaaaaaaaa", () => caught(() => tool.handler({ clips: tool.discovery.input.clips })));
    const v1 = keyed("198.51.100.9", "victimkey0001", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x);
    const v2 = keyed("198.51.100.10", "victimkey0002", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x);
    await new Promise((r) => setTimeout(r, 20));
    const during2 = K.__joinPoolForTest().reading;
    open2();
    const flood = await Promise.all(held);
    const [r1, r2] = await Promise.all([v1, v2]);
    for (const f of flood) if (f?.statusCode === 503) refused.push(f);
    ok(afterFlood === K.READS_PER_CALLER && refused.length === 8 - K.READS_PER_CALLER, `one address with four caller keys holds ${K.READS_PER_CALLER} read places, not the pool (${afterFlood} reading, ${refused.length} answered busy)`);
    ok(sameKeyOtherIp?.statusCode === 503, `one key already reading ${K.READS_PER_CALLER} runs is answered busy from another address too (${sameKeyOtherIp?.statusCode})`);
    ok(during2 === K.READS_PER_CALLER + 2 && r1?.contentType === "video/mp4" && r2?.contentType === "video/mp4", `control: two other addresses are both served while that address reads (${during2} reading; ${r1?.statusCode || "200"}, ${r2?.statusCode || "200"})`);

    // Fair read places (src/caller-places.js). Four /64s of one /56 with no
    // signed key hold every read place, each run on a host that holds its
    // bytes and then serves no MP4 (422, never charged). A newcomer is not
    // answered busy: it waits, and the place that frees goes to it before a
    // run of that /56 that was waiting longer.
    const gates = [], starts = [];
    K.__setClipReaderForTest(async (url) => {
      starts.push(url);
      if (isHost(url, "hold.test")) { await new Promise((r) => gates.push(r)); return Buffer.from("not an mp4"); }
      return clipsByUrl.get(url);
    });
    const plain = (ip, fn) => runAsCallerOf({ ip, headers: {}, cdnUnproven: false }, fn);
    const HOLD = ["https://hold.test/a.mp4", "https://hold.test/b.mp4"];
    const pool56 = [];
    for (let i = 0; i < 4; i++) for (let j = 0; j < 2; j++) pool56.push(plain(`2001:db8:4400:ab0${i}::1`, () => caught(() => tool.handler({ clips: HOLD }))));
    await waitUntil(() => gates.length === K.READ_PLACES, { stepMs: 10 });
    const fifth = plain("2001:db8:4400:ab04::1", () => caught(() => tool.handler({ clips: HOLD })));
    await waitUntil(() => K.__joinPoolForTest().readWaiting === 1, { stepMs: 10 });
    const held56 = K.__joinPoolForTest();
    let victimDone = false;
    const victim = keyed("198.51.100.9", "victimkey0001", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x).finally(() => { victimDone = true; });
    await waitUntil(() => victimDone || K.__joinPoolForTest().readWaiting === 2, { stepMs: 10 });
    const queued = K.__joinPoolForTest().readWaiting;
    const startsBefore = starts.length, doneEarly = victimDone;
    gates.shift()(); // one run of the /56 ends (422): its place frees
    const v = await victim;
    ok(held56.reading === K.READ_PLACES && !doneEarly && queued === 2, `four /64s of one /56 hold every read place; a newcomer waits for one instead of a 503 (${held56.reading} reading, ${queued} waiting, newcomer answered early: ${doneEarly})`);
    ok(v?.contentType === "video/mp4" && !isHost(starts[startsBefore], "hold.test"), `the place that frees goes to the newcomer before the /56's earlier waiting run (${v?.statusCode || "200"}; next read ${starts[startsBefore]})`);
    const pump = setInterval(() => { while (gates.length) gates.shift()(); }, 5);
    const ends56 = await Promise.all([...pool56, fifth]);
    clearInterval(pump);
    ok(ends56.every((e) => e?.statusCode === 422) && K.__joinPoolForTest().reading === 0 && K.__joinPoolForTest().readWaiting === 0 && K.__joinPoolForTest().readBytes === 0, `the /56's runs each end 422 (its waiting run read in turn), and every place is free after (${[...new Set(ends56.map((e) => e?.statusCode))]})`);

    // At the line's bound a caller already holding a place is the one answered
    // busy; a caller holding nothing is still queued over it.
    const fill = [];
    for (let i = 0; i < K.READ_PLACES; i++) fill.push(plain(`192.0.2.${10 + i}`, () => caught(() => tool.handler({ clips: HOLD }))));
    await waitUntil(() => gates.length === K.READ_PLACES, { stepMs: 10 });
    for (let i = 0; i < K.READ_QUEUE_MAX; i++) fill.push(plain(`198.18.0.${10 + i}`, () => caught(() => tool.handler({ clips: HOLD }))));
    await waitUntil(() => K.__joinPoolForTest().readWaiting === K.READ_QUEUE_MAX, { stepMs: 10 });
    const holderAgain = await plain("192.0.2.10", () => caught(() => tool.handler({ clips: HOLD })));
    fill.push(plain("198.18.1.1", () => caught(() => tool.handler({ clips: HOLD }))));
    await waitUntil(() => K.__joinPoolForTest().readWaiting === K.READ_QUEUE_MAX + 1, { stepMs: 10 });
    const overBound = K.__joinPoolForTest().readWaiting;
    const pump2 = setInterval(() => { while (gates.length) gates.shift()(); }, 5);
    await Promise.all(fill);
    clearInterval(pump2);
    ok(holderAgain?.statusCode === 503 && overBound === K.READ_QUEUE_MAX + 1, `at the line's bound a caller holding a place is answered busy (${holderAgain?.statusCode}) and a newcomer is queued over it (${overBound} waiting)`);

    // Snare 2.28.0 (02b): one /48 spread over 24 of its /56s (each holding one
    // place, no signed key) fills every read place and the whole line to its
    // hard bound. Its /56s are one party under their /48 (withNetworkKeys), so
    // a newcomer takes that party's newest waiting place and is read next.
    // Snare 2.28.0 final (MEDIUM): 24 IPv4 addresses, one per /24, no signed
    // key, each holding one place, no longer hold the line: a newcomer takes
    // the newest waiting place of a caller that signs nothing (caller-places
    // rule 3) and, signed, is read next. Control: 24 callers with signed keys
    // holding one place each still refuse the newcomer at the hard bound.
    const floodLine = async (ipOf, { victimKey = "victimkey0030", victimIp = "198.51.100.30", runOf = null } = {}) => {
      const runs = [];
      for (let i = 0; i < K.READ_PLACES + K.READ_QUEUE_HARD_MAX; i++) runs.push(runOf ? runOf(i) : plain(ipOf(i), () => caught(() => tool.handler({ clips: HOLD }))));
      await waitUntil(() => gates.length === K.READ_PLACES && K.__joinPoolForTest().readWaiting === K.READ_QUEUE_HARD_MAX, { stepMs: 10 });
      let done = false;
      const victimRun = () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }));
      const vic = (victimKey ? keyed(victimIp, victimKey, victimRun) : plain(victimIp, victimRun)).catch((x) => x).finally(() => { done = true; });
      await waitUntil(() => done || runs.length && K.__joinPoolForTest().readWaiting === K.READ_QUEUE_HARD_MAX, { stepMs: 10 });
      await new Promise((r) => setTimeout(r, 30));
      const early = done;
      gates.shift()(); // one held read ends (422): its place frees
      const next = await Promise.race([vic, new Promise((r) => setTimeout(() => r("pending"), 3000))]);
      const pumpF = setInterval(() => { while (gates.length) gates.shift()(); }, 5);
      const ends = await Promise.all(runs);
      const victim48 = next === "pending" ? await vic : next;
      clearInterval(pumpF);
      return { early, victim: victim48, ends, servedNext: next !== "pending" };
    };
    const in48 = await floodLine((i) => `2001:db8:4400:${(i << 8).toString(16)}::1`);
    ok(!in48.early && in48.victim?.contentType === "video/mp4" && in48.ends.filter((e) => e?.statusCode === 503).length === 1 && in48.ends.every((e) => e?.statusCode === 422 || e?.statusCode === 503),
      `one /48 over 24 of its /56s holds every place and the line: a newcomer takes its newest waiting place and is served (${in48.victim?.statusCode || "200"}; /48 runs ${JSON.stringify([...new Set(in48.ends.map((e) => e?.statusCode))])})`);
    const spread = await floodLine((i) => `198.18.${20 + i}.1`);
    ok(!spread.early && spread.servedNext && spread.victim?.contentType === "video/mp4" && spread.ends.filter((e) => e?.statusCode === 503).length === 1 && spread.ends.every((e) => e?.statusCode === 422 || e?.statusCode === 503),
      `24 IPv4 addresses on 24 /24s with no signed key no longer hold the line: a signed newcomer takes the newest unsigned place and is read next (${spread.victim?.statusCode || "200"}, read next: ${spread.servedNext}; runs ${JSON.stringify([...new Set(spread.ends.map((e) => e?.statusCode))])})`);
    const spreadV6 = await floodLine((i) => `198.18.${20 + i}.1`, { victimKey: null, victimIp: "2001:db8:77:1::5" });
    ok(!spreadV6.early && spreadV6.ends.filter((e) => e?.statusCode === 503).length === 1,
      `an unsigned newcomer (IPv6) is queued in the newest unsigned place, not answered busy at once (${spreadV6.victim?.statusCode || "200"}; answered early: ${spreadV6.early})`);
    const signedLine = await floodLine(null, { runOf: (i) => keyed(`198.18.${20 + i}.1`, `linekey${String(i).padStart(6, "0")}`, () => caught(() => tool.handler({ clips: HOLD }))) });
    ok(signedLine.early && signedLine.victim?.statusCode === 503 && signedLine.ends.every((e) => e?.statusCode === 422),
      `control: 24 callers with signed keys holding one place each keep their places; the newcomer is refused at the hard bound (${signedLine.victim?.statusCode || "200"})`);
    ok(K.__joinPoolForTest().reading === 0 && K.__joinPoolForTest().readWaiting === 0 && K.__joinPoolForTest().readBytes === 0, "every read place is free after the floods");

    // Control: one caller on an idle pool reads at once, never queued, served as before.
    let openCtl;
    const ctlGate = new Promise((r) => { openCtl = r; });
    K.__setClipReaderForTest(async (url) => { await ctlGate; return clipsByUrl.get(url); });
    const ctl = plain("192.0.2.200", () => runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips }))).catch((x) => x);
    await waitUntil(() => K.__joinPoolForTest().reading === 1, { stepMs: 10 });
    const ctlPool = K.__joinPoolForTest();
    openCtl();
    const ctlRes = await ctl;
    ok(ctlPool.reading === 1 && ctlPool.readWaiting === 0 && ctlRes?.contentType === "video/mp4", `control: one caller on an idle pool reads at once and is served (${JSON.stringify(ctlPool)}, ${ctlRes?.statusCode || "200"})`);
    K.__setClipReaderForTest(async (url) => clipsByUrl.get(url));
  }

  // ---- a clip whose samples repeat one large frame: the copy is held to the answer cap ----
  {
    const { repeatFrameClip } = await import("./lib/mp4-repeat-frame-clip.js");
    const { readdirSync, statSync } = await import("node:fs");
    const bomb = repeatFrameClip(FIX("sample-clip-a.mp4"), { samples: 170, nalBytes: 11_400_000 });
    K.__setClipReaderForTest(async () => bomb);
    const rss0 = process.memoryUsage().rss;
    let peak = rss0, disk = 0;
    const iv = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage().rss);
      try { for (const d of readdirSync(tmpdir()).filter((x) => x.startsWith("a402-join-"))) { let n = 0; for (const f of readdirSync(join(tmpdir(), d))) { try { n += statSync(join(tmpdir(), d, f)).size; } catch { /* gone */ } } disk = Math.max(disk, n); } } catch { /* none */ }
    }, 25);
    const t0 = Date.now();
    const e = await caught(() => tool.handler({ clips: ["https://x.test/bomb-a.mp4", "https://x.test/bomb-b.mp4"] }));
    clearInterval(iv);
    const cap = K.ANSWER_MAX_BYTES;
    ok(e?.statusCode === 413 && /answer limit/.test(e.message), `a ${(2 * bomb.length / 1e6).toFixed(1)} MB pair whose samples repeat one frame is refused 413 (${e?.statusCode} ${String(e?.message).slice(0, 80)}, ${Date.now() - t0} ms)`);
    ok(disk < K.TOTAL_MAX_BYTES + 2 * cap, `the copy never wrote past the answer cap on disk (peak ${(disk / 1e6).toFixed(0)} MB)`);
    ok(peak - rss0 < 400e6, `the segments are never read whole (RSS +${((peak - rss0) / 1e6).toFixed(0)} MB)`);
    K.__setClipReaderForTest(async (url) => clipsByUrl.get(url));
  }

  // ---- settle first: clips checked, then settle, then the speech upstream ----
  {
    const order = [];
    K.__setClipReaderForTest(async (url) => { order.push("read"); return clipsByUrl.get(url); });
    K.__setSpeakForTest(null); // the real speech tier handler
    const sf = await import("../src/settle-first.js");
    const prevKey = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = "sk-test-video-join-settle";
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      if (/audio\/speech/.test(String(url))) { order.push("upstream"); return new Response(voiceMp3, { status: 200, headers: { "content-type": "audio/mpeg" } }); }
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const armed = {};
    sf.armSettleFirst(armed, { reason: "never-settled", run: async () => { order.push("settle"); } });
    sf.setSettleFirstAmbient(() => armed);
    let out = null, refused = null;
    try {
      out = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips, voiceover: "Settle first." }));
      order.push("|");
      refused = await caught(() => tool.handler({ clips: ["https://agent402.tools/fixtures/sample-clip-a.mp4", "https://x.test/wide.mp4"], voiceover: "Never." }));
    } finally {
      sf.setSettleFirstAmbient(null);
      sf.disarmSettleFirst(armed);
      globalThis.fetch = realFetch;
      if (prevKey === undefined) delete process.env.OPENROUTER_API_KEY; else process.env.OPENROUTER_API_KEY = prevKey;
    }
    const firstRun = order.slice(0, order.indexOf("|"));
    ok(out?.audio === "voiceover" && firstRun.join(">") === "read>read>settle>upstream", `an armed run reads its clips, settles once, then calls the speech upstream (${firstRun.join(" > ")})`);
    ok(refused?.statusCode === 422 && !order.slice(order.indexOf("|")).includes("settle"), "a clip refused before the settle point settles nothing");
  }
  K.__setClipReaderForTest(null);
  K.__setExecFileForTest(null);
  K.__setSpeakForTest(null);
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\ntest-video-join: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
