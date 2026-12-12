// Transcription answers as SubRip subtitles: `format: "srt"` adds `srt`, cut
// from the word timestamps the speaker-label path already returns.
//   - the cue builder: times, breaks (pause, sentence end, speaker change,
//     two lines of 42, seven seconds), no overlap, the no-timing fallback;
//   - through the real handlers (URL and multipart wires): one upstream call
//     on the word-timestamp path, the settle point reached once before it,
//     the answer the diarize answer plus `srt`, the price and the published
//     example as they were;
//   - without the option nothing changes: the default path, no `srt`.
// Offline: fetch is a stub; no vendor is called.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { maxOf } from "./lib/spread-safe.js";
import { oursMs } from "./lib/ours-clock.js";

process.env.OPENAI_API_KEY = "sk-test-not-real";
process.env.OPENROUTER_API_KEY = "or-test-not-real";

const { wordsToCues, wordsToSrt, cuesToSrt, srtTime, SRT_LINE_CHARS, SRT_MAX_LINES, SRT_MAX_CUE_SECONDS, SRT_GAP_SECONDS } = await import("../src/tools/srt-cues.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- 1. the cue builder ---------------------------------------------------------
ok(srtTime(0) === "00:00:00,000" && srtTime(1.5) === "00:00:01,500" && srtTime(3661.0421) === "01:01:01,042" && srtTime(59.9996) === "00:01:00,000" && srtTime(-2) === "00:00:00,000" && srtTime(null) === "00:00:00,000", "an SRT time is HH:MM:SS,mmm, rounded to the millisecond, never negative");
const w = (word, start, end, speaker = null) => ({ word, start, end, speaker });
const SRT_BLOCK = /^(\d+)\n(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})\n([^\n]+(?:\n[^\n]+)*)$/;
const parse = (srt) => srt.trimEnd().split("\n\n").map((b) => { const m = SRT_BLOCK.exec(b); return m ? { n: Number(m[1]), start: m[2], end: m[3], text: m[4] } : null; });
const secs = (t) => { const [h, m, s] = t.replace(",", ".").split(":").map(Number); return h * 3600 + m * 60 + s; };
{
  const words = [w("Hi,", 0.1, 0.4, 0), w("this", 0.5, 0.7, 0), w("is", 0.7, 0.8, 0), w("a", 0.8, 0.9, 0), w("test.", 0.9, 1.4, 0), w("Can", 1.6, 1.8, 0), w("you", 1.8, 2.0, 0), w("hear", 2.0, 2.3, 0), w("me?", 2.3, 2.7, 0), w("Yes,", 3.0, 3.3, 1), w("loud", 3.3, 3.6, 1), w("and", 3.6, 3.7, 1), w("clear.", 3.7, 4.2, 1)];
  const srt = wordsToSrt(words);
  ok(srt === "1\n00:00:00,100 --> 00:00:01,400\n[speaker 0] Hi, this is a test.\n\n2\n00:00:01,600 --> 00:00:02,700\n[speaker 0] Can you hear me?\n\n3\n00:00:03,000 --> 00:00:04,200\n[speaker 1] Yes, loud and clear.\n",
    `two speakers, three sentences: one cue a sentence, each opening with its speaker (${JSON.stringify(srt)})`);
  const one = wordsToSrt(words.map((x) => ({ ...x, speaker: 0 })));
  ok(!/speaker/.test(one) && parse(one).length === 3, "one speaker: no speaker label");
  ok(parse(srt).every((c, i) => c && c.n === i + 1), "the document parses as numbered SRT blocks");
}
{
  // A pause, with no punctuation at all.
  const cues = wordsToCues([w("alpha", 0, 0.5), w("beta", 0.6, 1.0), w("gamma", 1.0 + SRT_GAP_SECONDS + 0.1, 3.2), w("delta", 3.2, 3.6)]);
  ok(cues.length === 2 && cues[0].text === "alpha beta" && cues[1].text === "gamma delta" && cues[1].start === 1.0 + SRT_GAP_SECONDS + 0.1, "a pause longer than the gap starts a new cue");
  const tight = wordsToCues([w("alpha", 0, 0.5), w("beta", 0.6, 1.0), w("gamma", 1.0 + SRT_GAP_SECONDS - 0.1, 3.0)]);
  ok(tight.length === 1, "a shorter pause does not");
}
{
  // Long unpunctuated speech: two lines of 42 at most, seven seconds at most.
  const many = Array.from({ length: 120 }, (_, i) => w(`word${i}`, i * 0.3, i * 0.3 + 0.25));
  const cues = wordsToCues(many);
  const lines = cues.flatMap((c) => c.text.split("\n"));
  ok(cues.length > 5 && cues.every((c) => c.text.split("\n").length <= SRT_MAX_LINES) && lines.every((l) => l.length <= SRT_LINE_CHARS), `no cue passes ${SRT_MAX_LINES} lines of ${SRT_LINE_CHARS} characters (${cues.length} cues, longest line ${maxOf(lines.map((l) => l.length))})`);
  ok(cues.every((c) => c.end - c.start <= SRT_MAX_CUE_SECONDS + 1e-9), "no cue runs past the cue limit");
  ok(cues.map((c) => c.text.replace(/\n/g, " ")).join(" ") === many.map((x) => x.word).join(" "), "every word is in exactly one cue, in order");
  const slow = wordsToCues(Array.from({ length: 12 }, (_, i) => w(`w${i}`, i * 1.2, i * 1.2 + 1.0)));
  ok(slow.length >= 2 && slow.every((c) => c.end - c.start <= SRT_MAX_CUE_SECONDS + 1e-9), "slow speech breaks on time before it breaks on length");
}
{
  // Times that overlap, run backwards or are missing never reach the file.
  const messy = [w("one", 1.0, 2.0, 0), w("two.", 1.5, 1.2, 0), w("three", null, null, 1), w("four.", 0.5, 0.9, 1), w(" ", 5, 6, 1), w("five", 9, null, 0), w("", 10, 11, 0)];
  const cues = wordsToCues(messy);
  let okOrder = true;
  for (let i = 0; i < cues.length; i++) { if (!(cues[i].end > cues[i].start)) okOrder = false; if (i && cues[i].start < cues[i - 1].end) okOrder = false; }
  ok(cues.length >= 3 && okOrder, `cue times never overlap and every cue has a length (${cues.map((c) => `${c.start}-${c.end}`).join(" ")})`);
  ok(cues.map((c) => c.text.replace(/\[speaker \d\] /g, "").replace(/\n/g, " ")).join(" ") === "one two. three four. five", "blank words are dropped and nothing else is");
  const parsed = parse(cuesToSrt(cues));
  ok(parsed.every(Boolean) && parsed.every((c, i) => secs(c.end) > secs(c.start) - 1e-9 && (!i || secs(c.start) >= secs(parsed[i - 1].end) - 1e-9)), "the written times keep that order");
}
{
  ok(wordsToSrt([w("Hello", 0, 0.4), w(",", 0.4, 0.4), w("world", 0.5, 0.9), w("!", 0.9, 0.9)]) === "1\n00:00:00,000 --> 00:00:00,900\nHello, world!\n", "punctuation sent as its own word joins the word before it");
  ok(wordsToSrt([], { duration: 4, text: "" }) === "" && wordsToSrt(null) === "" && wordsToSrt([w("  ", 0, 1)]) === "", "silence is an empty document");
  ok(wordsToSrt([], { duration: 12.6, text: "No word times came back." }) === "1\n00:00:00,000 --> 00:00:12,600\nNo word times came back.\n", "a transcript with no word times is one cue over the clip");
  ok(wordsToSrt([w("no", null, null), w("times", null, null)], { duration: null }) === "1\n00:00:00,000 --> 00:00:01,000\nno times\n", "...and one second when the duration is unknown too");
  ok(!/\n\n\n|\r/.test(wordsToSrt([w("a\n\nb", 0, 1), w("c\r\nd.", 1, 2)])) && parse(wordsToSrt([w("a\n\nb", 0, 1), w("c\r\nd.", 1, 2)])).every(Boolean), "a line break inside a word never makes a blank line in a cue");
  const big = Array.from({ length: 60_000 }, (_, i) => w(i % 9 ? "word" : "word.", i * 0.2, i * 0.2 + 0.15, i % 400 < 200 ? 0 : 1));
  const t0 = oursMs(); const out = wordsToSrt(big); const ms = oursMs() - t0;
  ok(out.length > 100_000 && ms < 2000, `bounded on a three-hour word list (${ms.toFixed(0)} ms)`);
}

// ---- 2. through the handlers ----------------------------------------------------
const AUDIO_URL = "http://93.184.216.34/audio.wav";
function makeWav(seconds) {
  const sr = 8000, n = Math.round(sr * seconds), b = Buffer.alloc(44 + n, 0x80);
  b.write("RIFF", 0); b.writeUInt32LE(36 + n, 4); b.write("WAVE", 8); b.write("fmt ", 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write("data", 36); b.writeUInt32LE(n, 40);
  return b;
}
const WORDS = [
  { word: "Hi,", start: 0.2, end: 0.5, speaker: 0 }, { word: "can", start: 0.6, end: 0.8, speaker: 0 }, { word: "you", start: 0.8, end: 0.9, speaker: 0 }, { word: "hear", start: 0.9, end: 1.2, speaker: 0 }, { word: "me?", start: 1.2, end: 1.6, speaker: 0 },
  { word: "Yes,", start: 2.1, end: 2.4, speaker: 1 }, { word: "loud", start: 2.4, end: 2.7, speaker: 1 }, { word: "and", start: 2.7, end: 2.8, speaker: 1 }, { word: "clear.", start: 2.8, end: 3.3, speaker: 1 },
];
const TEXT = "Hi, can you hear me? Yes, loud and clear.";
const upstream = [];
globalThis.fetch = async (url, init) => {
  if (String(url).startsWith(AUDIO_URL)) return new Response(makeWav(4), { status: 200, headers: { "content-type": "audio/wav" } });
  if (!(init?.body instanceof FormData)) throw new Error(`unexpected fetch in an offline suite: ${url}`);
  const f = init.body;
  upstream.push({ url: String(url), model: f.get("model"), response_format: f.get("response_format"), diarize: f.get("diarize"), granularity: f.get("timestamp_granularities[]"), format: f.get("format") });
  const timed = f.get("response_format") === "verbose_json";
  return new Response(JSON.stringify(timed ? { text: TEXT, language: "en", duration: 4, words: WORDS, language_confidence: 0.98 } : { text: TEXT }), { status: 200, headers: { "content-type": "application/json" } });
};
const { STT_TOOLS, STT_LONG_TOOL, __setMeasureForTest, STT_TIERS } = await import("../src/tools/stt-kit.js");
__setMeasureForTest(async (b) => ({ seconds: (b.length - 44) / 8000 }));
const bySlug = Object.fromEntries([...STT_TOOLS, STT_LONG_TOOL].map((t) => [t.slug, t]));
const EXPECT_SRT = "1\n00:00:00,200 --> 00:00:01,600\n[speaker 0] Hi, can you hear me?\n\n2\n00:00:02,100 --> 00:00:03,300\n[speaker 1] Yes, loud and clear.\n";

for (const slug of ["transcribe", "transcribe-pro", "transcribe-long"]) {
  const tool = bySlug[slug];
  upstream.length = 0;
  const plain = await tool.handler({ url: AUDIO_URL }, { headers: {} });
  ok(upstream.length === 1 && upstream[0].response_format === "json" && !("srt" in plain) && !("words" in plain) && plain.text === TEXT, `${slug}: without the option the default path answers as before, no srt`);
  const asJson = await tool.handler({ url: AUDIO_URL, format: "json" }, { headers: {} });
  ok(JSON.stringify(asJson) === JSON.stringify(plain), `${slug}: format "json" is the default answer`);
  upstream.length = 0;
  const a = await tool.handler({ url: AUDIO_URL, format: "srt" }, { headers: {} });
  ok(upstream.length === 1 && upstream[0].response_format === "verbose_json" && upstream[0].diarize === "true" && upstream[0].granularity === "word" && upstream[0].model === STT_TIERS[slug].diarizeModel,
    `${slug}: format "srt" is one upstream call on the word-timestamp path (${JSON.stringify(upstream[0])})`);
  ok(upstream[0].format === null, `${slug}: the option itself is not sent upstream`);
  ok(a.srt === EXPECT_SRT, `${slug}: the answer carries the subtitles (${JSON.stringify(a.srt)})`);
  upstream.length = 0;
  const d = await tool.handler({ url: AUDIO_URL, diarize: true }, { headers: {} });
  const { srt: _srt, ...rest } = a;
  ok(JSON.stringify(rest) === JSON.stringify(d) && a.words.length === WORDS.length && a.speakers === 2, `${slug}: beside srt it is the diarize answer, field for field`);
  const both = await tool.handler({ url: AUDIO_URL, diarize: true, format: "SRT" }, { headers: {} });
  ok(both.srt === EXPECT_SRT, `${slug}: with diarize:true as well (and the value in capitals) the same subtitles`);
  let err = null;
  upstream.length = 0;
  try { await tool.handler({ url: AUDIO_URL, format: "vtt" }, { headers: {} }); } catch (e) { err = e; }
  ok(err?.statusCode === 400 && /"format" must be "json" or "srt"/.test(err.message) && upstream.length === 0, `${slug}: any other format is a 400 before any upstream call`);
  err = null;
  try { await tool.handler({ url: AUDIO_URL, format: { toString: 1 } }, { headers: {} }); } catch (e) { err = e; }
  ok(err?.statusCode === 400, `${slug}: a format that is not text is a 400`);
}

// The multipart wire takes it as a form field.
{
  const boundary = "----srtTestBoundary";
  const part = (name, value) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`);
  const filePart = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.wav"\r\nContent-Type: audio/wav\r\n\r\n`), makeWav(4), Buffer.from("\r\n")]);
  const body = (fields) => Buffer.concat([filePart, ...Object.entries(fields).map(([k, v]) => part(k, v)), Buffer.from(`--${boundary}--\r\n`)]);
  const req = (fields) => ({ headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body: body(fields) });
  for (const slug of ["v1-audio-transcriptions", "v1-audio-transcriptions-pro"]) {
    upstream.length = 0;
    const plain = await bySlug[slug].handler({}, req({}));
    ok(upstream[0]?.response_format === "json" && !("srt" in plain), `${slug}: no field, the default answer`);
    upstream.length = 0;
    const a = await bySlug[slug].handler({}, req({ format: "srt" }));
    ok(upstream.length === 1 && upstream[0].response_format === "verbose_json" && a.srt === EXPECT_SRT && a.speakers === 2, `${slug}: a format field of srt adds the subtitles to the JSON answer`);
    upstream.length = 0;
    const rf = await bySlug[slug].handler({}, req({ response_format: "srt" }));
    ok(upstream[0]?.response_format === "json" && !("srt" in rf), `${slug}: the upstream's own response_format field is not this option (answer unchanged)`);
    let err = null;
    try { await bySlug[slug].handler({}, req({ format: "ass" })); } catch (e) { err = e; }
    ok(err?.statusCode === 400, `${slug}: another format is a 400`);
  }
}

// ---- 3. settle-first ordering, price, schema and example ---------------------------
{
  // The settle point is reached once, before the one upstream request, on the
  // srt path as on the others: the kit's own source order, and the run.
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/tools/stt-kit.js", import.meta.url), "utf8");
  const scribe = src.slice(src.indexOf("async function callScribe("), src.indexOf("function recordSttSpend("));
  ok(scribe.indexOf("await settleBeforeUpstream()") > 0 && scribe.indexOf("await settleBeforeUpstream()") < scribe.indexOf("await fetch(OPENROUTER_STT_URL"), "the word-timestamp path settles before its upstream request");
  ok(!/settleBeforeUpstream|fetch\(/.test(readFileSync(new URL("../src/tools/srt-cues.js", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "")), "the cue builder makes no request and touches no settle point");
  const withSrt = src.slice(src.indexOf("function withSrt("), src.indexOf("function withSrt(") + 400);
  ok(/out\.srt = wordsToSrt\(out\.words/.test(withSrt) && !/await|fetch/.test(withSrt), "srt is added to the served answer from its own words, with no further call");
  const PRICES = { transcribe: "$0.020", "transcribe-pro": "$0.100", "transcribe-long": "$0.200", "v1-audio-transcriptions": "$0.020", "v1-audio-transcriptions-pro": "$0.100" };
  for (const [slug, price] of Object.entries(PRICES)) {
    const t = bySlug[slug];
    ok(t.price === price, `${slug}: the price is unchanged (${t.price})`);
    const p = t.discovery.inputSchema.properties.format;
    ok(p && p.type === "string" && /srt/.test(p.description) && /scribe-v2/.test(p.description), `${slug}: the input schema documents format, and the model that serves it`);
    ok(!("format" in t.discovery.input) && !("srt" in t.discovery.output.example) && !("words" in t.discovery.output.example), `${slug}: the published example is unchanged (no format in, no srt out)`);
    ok(t.discovery.output.optional?.srt?.type === "string" && t.discovery.output.optional.trimmedToCapSeconds, `${slug}: the output documents srt as an optional field`);
    ok(/format/.test(t.description) && /srt/i.test(t.description), `${slug}: the description names the option`);
  }
  ok(JSON.stringify(bySlug.transcribe.discovery.inputSchema.properties.format.enum) === '["json","srt"]', "the JSON routes list the two values");
  // OpenAPI and the flagship schemas carry it.
  const { openapiSpec } = await import("../src/pages.js");
  const spec = openapiSpec("https://agent402.tools", Object.fromEntries(STT_TOOLS.map((t) => [t.route, t])));
  const op = spec.paths?.["/api/transcribe"]?.post;
  const reqSchema = op?.requestBody?.content?.["application/json"]?.schema;
  const resSchema = op?.responses?.["200"]?.content?.["application/json"]?.schema;
  ok(reqSchema?.properties?.format?.enum?.join() === "json,srt", `/openapi.json documents format on /api/transcribe (${JSON.stringify(reqSchema?.properties?.format)?.slice(0, 80)})`);
  ok(resSchema?.properties?.srt?.type === "string" && !(resSchema.required || []).includes("srt"), "/openapi.json lists srt as an optional answer field");
  const mop = spec.paths?.["/v1/audio/transcriptions"]?.post;
  ok(mop?.requestBody?.content?.["multipart/form-data"]?.schema?.properties?.format?.type === "string", "/openapi.json documents the format form field on the multipart wire");
  ok(JSON.stringify(op?.requestBody?.content?.["application/json"]?.example ?? op?.requestBody?.content?.["application/json"]?.examples ?? {}).includes("sample-speech.wav") && !/"format"/.test(JSON.stringify(op?.requestBody?.content?.["application/json"]?.example ?? op?.requestBody?.content?.["application/json"]?.examples ?? {})), "the request example in /openapi.json is the published one");
  const { FLAGSHIP_OUTPUT_SCHEMAS } = await import("../src/mcp-flagship.js");
  const pkg = await import("../mcp/output-schemas.js");
  ok(FLAGSHIP_OUTPUT_SCHEMAS?.transcribe?.properties?.srt?.type === "string" && pkg.FLAGSHIP_OUTPUT_SCHEMAS?.transcribe?.properties?.srt?.type === "string", "the connector's and the package's audio.transcribe output schemas list srt");
}

// Every page that offers format "srt" says it cannot be combined with a named
// model (the handler refuses the pair with a 400).
{
  const { readFileSync } = await import("node:fs");
  const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  for (const f of ["wiki/STT.md", "wiki/Content-Pipeline.md", "src/guides.js", "src/speech-page.js"]) {
    const t = read(f);
    const at = t.search(/format: ?\\?`?"srt"|"format": "srt"|format:\s*"srt"/);
    const near = at >= 0 ? t.slice(at, at + 700) : "";
    ok(at >= 0 && /cannot be combined\s+with/.test(near) && /model/.test(near.slice(near.search(/cannot be combined\s+with/))), `${f} states format "srt" cannot be combined with a named model`);
  }
  const stt = read("src/tools/stt-kit.js");
  ok(/not with `model`/.test(stt) && /"model" and format:"srt" cannot be combined/.test(stt), "the input schema and the refusal say the same");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
