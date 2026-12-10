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
//   - the slot: one join at a time, a bounded queue, 503 past it;
//   - price: the work plus the voiceover tier's price, read from its kit.
//
//   node scripts/test-video-join.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { execFileSync, execFile } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

delete process.env.VIDEO_JOIN_BURN;
const K = await import("../src/tools/video-join-kit.js");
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
  K.__setExecFileForTest((bin, args, opts, cb) => execFile(bin, args, opts, (e, so, se) => { runs.push({ bin, args, stderr: String(se) }); cb(e, so, se); }));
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

  // ---- soft captions and a voiceover ----
  const soft = await runAsRouteCall(() => tool.handler({ clips: tool.discovery.input.clips, voiceover: { text: "Hello there. This is the second line.", voice: "nova" }, captions: { mode: "soft" } }));
  const si = streamsOf(soft.video);
  ok(soft.audio === "voiceover" && soft.voiceover?.model === "hexgrad/kokoro-82m" && soft.aiGeneratedVoice === true && spoken.at(-1)?.format === "mp3" && spoken.at(-1)?.voice === "nova", "a voiceover is spoken by the speech tier and the answer carries the AI-generated voice mark");
  ok(/Audio: aac/.test(si) && /Subtitle: mov_text/.test(si) && /Video: h264/.test(si), "the MP4 carries the voiceover as AAC and the captions as a subtitle track");
  ok(soft.captions.cues === 2 && /Hello there\./.test(soft.captions.vtt), "without cues the voiceover's text becomes the captions");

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
  ok(burned.captions?.mode === "burn" && /Video: h264/.test(bi) && !/Subtitle/.test(bi) && Math.abs(burned.durationSeconds - 4) < 0.1, "burn draws the captions into the picture (no subtitle track)");
  const burnRun = runs.find((r) => r.args.includes("-filter_complex"));
  ok(burnRun && burnRun.args[burnRun.args.indexOf("-codec_whitelist") + 1] === K.BURN_DECODERS && burnRun.args.includes("libx264"), "only the burn run opens the H.264 decoder (its own list) and re-encodes");
  const longBurn = await caught(() => tool.handler({ clips: ["https://x.test/long.mp4", "https://agent402.tools/fixtures/sample-clip-a.mp4"], captions: { mode: "burn", cues: [{ start: 0, end: 1, text: "x" }] } }));
  ok(longBurn?.statusCode === 422 && /with burned-in captions/.test(longBurn.message), "burn holds a shorter length cap");
  delete process.env.VIDEO_JOIN_BURN;

  // ---- the slot: one at a time, a bounded queue ----
  {
    let release;
    const gate = new Promise((r) => { release = r; });
    K.__setClipReaderForTest(async (url) => { await gate; return clipsByUrl.get(url); });
    const input = { clips: tool.discovery.input.clips };
    const first = runAsRouteCall(() => tool.handler(input)).catch((e) => e);
    await new Promise((r) => setTimeout(r, 20));
    const queued = Array.from({ length: 4 }, () => runAsRouteCall(() => tool.handler(input)).catch((e) => e));
    await new Promise((r) => setTimeout(r, 20));
    const pool = K.__joinPoolForTest();
    const over = await caught(() => tool.handler(input));
    ok(pool.running === 1 && pool.waiting === 4 && over?.statusCode === 503 && over.retryAfter === 10, `one join runs, four wait, the next is a 503 with Retry-After (${JSON.stringify(pool)})`);
    release();
    const done = await Promise.all([first, ...queued]);
    ok(done.every((d) => d?.contentType === "video/mp4") && K.__joinPoolForTest().running === 0, "the waiting joins run in turn and the slot is free after");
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
