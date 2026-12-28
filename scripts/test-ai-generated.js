// The machine-readable AI-generated mark (src/ai-generated.js; EU AI Act
// Art. 50(2)): every model-backed tool's answer carries it.
//   - unit: a JSON answer gets `aiGenerated: true`, a byte answer the
//     `X-AI-Generated: true` header beside its own, a generated PNG, JPEG,
//     WebP or MP3 the IPTC source type inside the file (src/ai-media-mark.js), a /v1
//     wire answer and a stream writer keep their body; marking twice adds once;
//   - the class, on a booted server: every catalog row marked modelBacked is
//     marked aiGenerated (its handler wrapped, its JSON example carrying the
//     field), and no deterministic tool is;
//   - the send path: server.js sets the header on every success form (cache
//     hit, bytes, stream, JSON) through markAiAnswer, as an answer header.
// The header and field on a real paid answer are read in
// scripts/test-settlement-event.js (a paid image-gen-premium call).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const G = await import("../src/ai-generated.js");
{
  // Served reports: a model-written card or monitor report carries the header and the field.
  const { CODE_WRITTEN_REPORT_KINDS } = await import("../src/report-disclosure.js");
  const hdrs = {}; const res = { setHeader: (k, v) => { hdrs[k] = v; } };
  const out = G.withReportAiMark(res, { status: "done", kind: "dossier", report: "text" });
  ok(out.aiGenerated === true && hdrs["X-AI-Generated"] === "true", "a model-written report served at /api/r or /api/m carries aiGenerated and X-AI-Generated");
  const h2 = {}; const pending = { status: "pending" };
  ok(G.withReportAiMark({ setHeader: (k, v) => { h2[k] = v; } }, pending) === pending && !h2["X-AI-Generated"], "a pending report is answered as it is");
  const codeKind = (CODE_WRITTEN_REPORT_KINDS || [])[0];
  if (codeKind) { const h3 = {}; const c = { status: "done", kind: codeKind, report: "x" }; ok(G.withReportAiMark({ setHeader: (k, v) => { h3[k] = v; } }, c) === c && !h3["X-AI-Generated"], `a report our code wrote (${codeKind}) is not marked`); }
  const server = serverSource();
  ok(/json\(withReportAiMark\(res, await _humanCheckout\.fulfill\(/.test(server) && /res\.json\(v \? withReportAiMark\(res, v\)/.test(server), "both report routes send their body through withReportAiMark");
  ok(/\.json\(withReportAiMark\(res, r\)\);\n\}\);\napp\.get\("\/api\/reports\/sample\/:product"/.test(server) && /\.json\(withReportAiMark\(res, j\)\);\n\}\);\n\/\/ \/markets/.test(server), "the shared report and the sample report routes send their body through withReportAiMark");
  {
    const { sampleJson, SAMPLE_PRODUCTS } = await import("../src/sample-reports.js");
    const { reportIsModelWritten } = await import("../src/report-disclosure.js");
    const modelSample = SAMPLE_PRODUCTS.find((p) => reportIsModelWritten(sampleJson(p)?.kind));
    const h4 = {};
    const marked = modelSample ? G.withReportAiMark({ setHeader: (k, v) => { h4[k] = v; } }, sampleJson(modelSample)) : null;
    ok(modelSample && marked.aiGenerated === true && h4["X-AI-Generated"] === "true", `a model-written sample report (${modelSample}) is marked by the same call`);
  }
}
const { AI_VOICE_HEADER } = await import("../src/ai-voice.js");
ok(G.AI_GENERATED_HEADER === AI_VOICE_HEADER && G.AI_GENERATED_HEADER === "X-AI-Generated", "one header name for every model-backed answer, the one speech already sends");
{
  ok(G.withAiGenerated({ text: "x" }).aiGenerated === true, "a JSON answer gets aiGenerated: true");
  const bytes = Buffer.from([1, 2, 3, 4]);
  const b = G.withAiGenerated({ __binary: bytes, contentType: "image/png", headers: { "X-Other": "1" } });
  ok(b.headers["X-AI-Generated"] === "true" && b.headers["X-Other"] === "1" && b.__binary === bytes && !("aiGenerated" in b), "a byte answer gets the header beside its own, the same bytes untouched");
  // The mark inside the file (src/ai-media-mark.js): a real PNG, JPEG, WebP
  // and MP3 come back with the IPTC source type written in and still decode;
  // a file with content credentials or XMP of its own is passed through.
  {
    const M = await import("../src/ai-media-mark.js");
    const { Jimp } = await import("jimp");
    const img = new Jimp({ width: 4, height: 3, color: 0x3366ccff });
    const png = await img.getBuffer("image/png");
    const jpg = await img.getBuffer("image/jpeg");
    const has = (buf) => buf.includes(Buffer.from(M.DIGITAL_SOURCE_TYPE, "latin1"));
    const pb = G.withAiGenerated({ __binary: png, contentType: "image/png" }).__binary;
    ok(has(pb) && pb.length > png.length && (await Jimp.read(pb)).bitmap.width === 4, "a generated PNG carries the IPTC source type in an XMP chunk and still decodes");
    ok(M.markMediaBytes(pb) === pb, "a PNG already marked (its own XMP) is not marked twice");
    const jb = G.withAiGenerated({ __binary: jpg, contentType: "image/jpeg" }).__binary;
    ok(has(jb) && (await Jimp.read(jb)).bitmap.height === 3 && M.markMediaBytes(jb) === jb, "a generated JPEG carries it in an APP1 XMP segment, still decodes, and is marked once");
    const webp = Buffer.from("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==", "base64");
    const wb = M.markMediaBytes(webp);
    ok(has(wb) && wb.toString("latin1", 12, 16) === "VP8X" && (wb[20] & 0x04) && wb.readUInt32LE(4) === wb.length - 8 && wb.includes(Buffer.from("VP8L")), "a simple WebP gets a VP8X header with the XMP flag, its frame kept, and a consistent RIFF size");
    const mp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]);
    const mb = M.markMediaBytes(mp3, { contentType: "audio/mpeg" });
    ok(mb.toString("latin1", 0, 3) === "ID3" && mb.includes(Buffer.from("TXXX")) && has(mb) && mb.subarray(mb.length - mp3.length).equals(mp3), "an MP3 with no tag gets an ID3 tag naming the source type, the audio untouched");
    ok(M.markMediaBytes(mb, { contentType: "audio/mpeg" }) === mb, "an MP3 with a tag of its own is left as it is");
    // Raw PCM (the speech wire's response_format pcm) can start 0xFF 0xFx: never tagged.
    const pcm = Buffer.concat([Buffer.from([0xff, 0xff, 0xff, 0xfb]), Buffer.alloc(400, 7)]);
    for (const ct of ["audio/pcm", "audio/L16", "application/octet-stream", "", "audio/wav"]) ok(M.markMediaBytes(pcm, { contentType: ct }) === pcm, `PCM starting FF FF under ${ct || "no type"} is returned byte-identical`);
    ok(M.markMediaBytes(mp3, { contentType: "audio/pcm" }) === mp3 && M.markMediaBytes(mp3) === mp3, "MPEG-looking bytes declared audio/pcm, or with no declared type, are never tagged");
    ok(M.markMediaBytes(pcm, { contentType: "audio/mpeg" }) === pcm, "bytes declared audio/mpeg that are no valid MPEG frame are left as they are");
    const pcmAnswer = G.withAiGenerated({ __binary: pcm, contentType: "audio/pcm" });
    ok(pcmAnswer.__binary === pcm && pcmAnswer.headers["X-AI-Generated"] === "true", "a PCM byte answer keeps its bytes and still gets the header");
    const c2pa = Buffer.concat([jpg.subarray(0, 2), Buffer.from([0xff, 0xeb, 0x00, 0x06, 0x4a, 0x50, 0x00, 0x00]), jpg.subarray(2)]);
    ok(M.markMediaBytes(c2pa) === c2pa, "a JPEG with content credentials (APP11 JUMBF) is passed through untouched");
    const b64 = png.toString("base64");
    const wire = G.withAiGenerated({ created: 1, data: [{ b64_json: b64 }] }, { wire: true });
    ok(has(Buffer.from(wire.data[0].b64_json, "base64")) && !("aiGenerated" in wire), "an image on the images wire (data[].b64_json) carries the mark in the file; the wire body keeps its shape");
    const tool = G.withAiGenerated({ image: b64, model: "m" });
    ok(has(Buffer.from(tool.image, "base64")) && tool.aiGenerated === true, "an image tool's base64 image carries the mark in the file");
    ok(M.markMediaBytes(Buffer.from("not media at all")).toString() === "not media at all" && M.markMediaBase64("short") === "short", "anything else is returned as it is");
    // A long base64 image whose head already carries XMP or credentials is
    // left as it is from its head alone (the image tiers mark a re-encoded
    // picture before encoding it): the same answer as decoding the whole
    // text, and no decode of the rest. Every other long text is decoded whole.
    {
      const fullPass = (t) => { const bytes = Buffer.from(t, "base64"); const out = M.markMediaBytes(bytes); return out === bytes ? t : out.toString("base64"); };
      const fill = (n, seed) => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = ((i + seed) * 2654435761) >>> 24; return b; };
      const { crc32 } = await import("node:zlib");
      const pngChunk = (type, data) => { const h = Buffer.alloc(8); h.writeUInt32BE(data.length); h.write(type, 4, "latin1"); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([h.subarray(4), data])) >>> 0); return Buffer.concat([h, data, c]); };
      const bigPng = Buffer.concat([png.subarray(0, 33), pngChunk("IDAT", fill(300_000, 1)), png.subarray(png.length - 12)]);
      const bigJpg = Buffer.concat([jpg.subarray(0, jpg.length - 2), fill(300_000, 2).map((x) => (x === 0xff ? 0xfe : x)), jpg.subarray(jpg.length - 2)]);
      const cases = {
        "an unmarked PNG": bigPng, "a marked PNG": M.markMediaBytes(bigPng), "an unmarked JPEG": bigJpg, "a marked JPEG": M.markMediaBytes(bigJpg),
        "a JPEG with credentials": Buffer.concat([bigJpg.subarray(0, 2), Buffer.from([0xff, 0xeb, 0x00, 0x06, 0x4a, 0x50, 0x00, 0x00]), bigJpg.subarray(2)]),
        "a PNG whose first chunk runs past its end": Buffer.concat([png.subarray(0, 33), pngChunk("IDAT", fill(300_000, 3)).subarray(0, 200_000)]),
      };
      for (const [name, file] of Object.entries(cases)) {
        for (const t of [file.toString("base64"), file.toString("base64").replace(/(.{76})/g, "$1\n")]) ok(M.markMediaBase64(t) === fullPass(t), `${name} (${t.includes("\n") ? "wrapped" : "one line"}): the head-first pass answers what a whole decode does`);
      }
      const realFrom = Buffer.from;
      let longest = 0;
      Buffer.from = function (v, ...rest) { if (typeof v === "string") longest = Math.max(longest, v.length); return realFrom.call(this, v, ...rest); };
      let kept, marked;
      try { const t = cases["a marked PNG"].toString("base64"); kept = M.markMediaBase64(t) === t; const j = cases["a marked JPEG"].toString("base64"); kept &&= M.markMediaBase64(j) === j; } finally { Buffer.from = realFrom; }
      const headOnly = longest;
      longest = 0;
      Buffer.from = function (v, ...rest) { if (typeof v === "string") longest = Math.max(longest, v.length); return realFrom.call(this, v, ...rest); };
      try { const t = cases["an unmarked PNG"].toString("base64"); marked = M.markMediaBase64(t) !== t; } finally { Buffer.from = realFrom; }
      ok(kept && headOnly > 0 && headOnly <= 65_536, `a marked 400 KB PNG or JPEG is left as it is with only its head decoded (longest text decoded: ${headOnly} chars)`);
      ok(marked && longest > 400_000, `control: an unmarked one is decoded whole and marked (${longest} chars)`);
    }
  }
  const chat = { id: "c", object: "chat.completion", choices: [] };
  ok(G.withAiGenerated(chat, { wire: true }) === chat, "a /v1 wire answer keeps the provider's body as it is (header only)");
  const sse = { __sse: () => {} };
  ok(G.withAiGenerated(sse) === sse && G.withAiGenerated(null) === null && Array.isArray(G.withAiGenerated([1])), "a stream writer, null and a list pass through");
  ok(G.isWireRoute("POST /v1/chat/completions") && !G.isWireRoute("POST /api/answer"), "a provider wire route is a wire route; an /api route is not");
  {
    // The provider wires keep their body; a /v1 report product is our own
    // JSON and carries the field like any other answer.
    const wires = ["POST /v1/chat/completions", "POST /v1/pro/chat/completions", "POST /v1/metered/messages", "POST /v1/responses", "POST /v1/nano/gemini", "POST /v1/embeddings", "POST /v1/rerank", "POST /v1/images/generations", "POST /v1/images/fast", "POST /v1/pro/images/edits", "POST /v1/audio/speech", "POST /v1/pro/audio/transcriptions", "POST /v1/videos/generations", "POST /v1/videos/clip", "POST /v1/videos/clip-lite", "POST /v1/judge", "POST /v1/judge/long-context", "POST /v1/decisions"];
    const reports = ["POST /v1/contractor-report", "POST /v1/research", "POST /v1/research/pro", "POST /v1/dossier/max", "POST /v1/fund", "POST /v1/domain-audit/pro", "POST /v1/recall-report", "POST /v1/insider-report", "POST /v1/token-risk", "POST /v1/token-brief", "POST /v1/ticker-pack", "POST /v1/filing-report", "POST /v1/linkedin-article"];
    ok(wires.every((r) => G.isWireRoute(r)), `every provider wire route is a wire route (${wires.filter((r) => !G.isWireRoute(r)).join(", ") || "all"})`);
    ok(reports.every((r) => !G.isWireRoute(r)), `no report product route is a wire route (${reports.filter((r) => G.isWireRoute(r)).join(", ") || "none"})`);
    const rep = { slug: "zr", route: "POST /v1/contractor-report", modelBacked: true, handler: async () => ({ report: "r", tables: [], meta: {} }), discovery: { output: { example: { report: "r" } } } };
    const wireDef = { slug: "zw", route: "POST /v1/chat/completions", modelBacked: true, handler: async () => ({ id: "c", object: "chat.completion", choices: [] }), discovery: { output: { example: { id: "c", object: "chat.completion", choices: [] } } } };
    G.markAiGenerated([rep, wireDef]);
    const repOut = await rep.handler({});
    const wireOut = await wireDef.handler({});
    ok(repOut.aiGenerated === true && rep.discovery.output.example.aiGenerated === true, "a /v1 report product's answer and example carry aiGenerated");
    ok(JSON.stringify(wireOut) === JSON.stringify({ id: "c", object: "chat.completion", choices: [] }) && !("aiGenerated" in wireDef.discovery.output.example), "control: a provider wire's answer and example are byte-identical (header only)");
  }
  const def = { slug: "zz", route: "POST /api/zz", modelBacked: true, handler: async () => ({ a: 1 }), discovery: { output: { example: { a: 1 } } } };
  def.handler.__budget = 5;
  G.markAiGenerated([def]);
  ok((await def.handler({})).aiGenerated === true && def.discovery.output.example.aiGenerated === true && def.handler.__budget === 5, "a marked handler's answers and example carry it; the handler keeps its own marks");
  const h = def.handler; G.markAiGenerated([def]);
  ok(def.handler === h, "marking twice wraps once");
  const plain = { slug: "pp", route: "POST /api/pp", handler: async () => ({ a: 1 }) };
  G.markAiGenerated([plain]);
  ok(!("aiGenerated" in (await plain.handler({}))), "a deterministic tool is not marked");
}
{
  const src = serverSource();
  const packs = src.indexOf("for (const slug of modelBackedPackSlugs(");
  const mark = src.indexOf("markAiGenerated(ALL_KIT);");
  ok(packs > 0 && mark > packs, "server.js marks the catalog after the model-backed packs are known");
  ok(/function markAiAnswer\(req, res, tool\) \{\n  if \(tool\?\.modelBacked === true\) setAnswerHeader\(req, res, AI_GENERATED_HEADER, "true"\);/.test(src), "the header is an answer header (a refused payment sends none of it)");
  const hit = src.indexOf('res.setHeader("X-Cache", "hit");\n          markAiAnswer(req, res, tool);');
  // The send mark comes before the bytes, the stream and the JSON: between it
  // and the binary branch only header-recording lines run, nothing that answers.
  const sendAt = src.search(/markAiAnswer\(req, res, tool\);\n {6}(?! )/);
  const binAt = sendAt > 0 ? src.indexOf("if (result && result.__binary) {", sendAt) : -1;
  const between = sendAt > 0 && binAt > 0 ? src.slice(sendAt, binAt) : "";
  const send = between && !/\breturn\b|res\.(?:json|send|end|write)\(/.test(between.replace(/^\s*\/\/.*$/gm, "")) && between.length < 1500 ? sendAt : -1;
  ok(hit > 0 && send > 0, "every success form of the route binder sets it: a cache hit, and before bytes, a stream and JSON");
}
{
  const srv = await bootServer({ stores: "ai-generated", env: { FREE_MODE: "true", NODE_ENV: "test", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", TEMPO_API_KEY: "", MPP_SECRET_KEY: "", OPENROUTER_API_KEY: "sk-or-test-never-used", OPENAI_API_KEY: "sk-test-never-used", CONTRACTOR_REPORT: "on" } });
  try {
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const rows = (pricing.tools || pricing.endpoints || []).filter((r) => r && typeof r === "object");
    const mb = rows.filter((r) => r.modelBacked === true);
    ok(mb.length >= 20, `the catalog lists model-backed tools (${mb.length})`);
    const unmarked = mb.filter((r) => r.aiGenerated !== true).map((r) => r.slug);
    ok(unmarked.length === 0, `every model-backed row is marked aiGenerated (unmarked: ${unmarked.slice(0, 12).join(", ") || "none"})`);
    const stray = rows.filter((r) => r.modelBacked !== true && r.aiGenerated === true).map((r) => r.slug);
    ok(stray.length === 0, `no deterministic tool is marked (${stray.join(", ") || "none"})`);
    // Every model-backed /v1 route is one side or the other: a provider wire
    // (header only) or a report product (the field too). A new /v1 route that
    // is neither fails here until it is named.
    const { REPORT_TIERS } = await import("../src/report-tiers.js");
    const v1 = mb.filter((r) => String(r.path || "").startsWith("/v1/"));
    const unnamed = v1.filter((r) => !G.isWireRoute(`${r.method} ${r.path}`) && !Object.hasOwn(REPORT_TIERS, r.slug)).map((r) => `${r.slug} ${r.path}`);
    const both = v1.filter((r) => G.isWireRoute(`${r.method} ${r.path}`) && Object.hasOwn(REPORT_TIERS, r.slug)).map((r) => r.slug);
    ok(v1.length >= 30 && unnamed.length === 0 && both.length === 0, `every model-backed /v1 route is a provider wire or a report product (${v1.length} routes; unnamed: ${unnamed.join(", ") || "none"}; both: ${both.join(", ") || "none"})`);
    const reportRows = v1.filter((r) => Object.hasOwn(REPORT_TIERS, r.slug));
    const oa = await (await fetch(`${srv.url}/openapi-full.json`)).json();
    const propsOf = (r) => oa.paths?.[r.path]?.[String(r.method).toLowerCase()]?.responses?.["200"]?.content?.["application/json"]?.schema?.properties || null;
    const reportNoField = reportRows.filter((r) => !propsOf(r)?.aiGenerated).map((r) => r.slug);
    ok(reportRows.length >= 10 && reportNoField.length === 0, `every listed report product's published answer carries aiGenerated (${reportRows.length} reports; without it: ${reportNoField.join(", ") || "none"})`);
    const wireRows = v1.filter((r) => G.isWireRoute(`${r.method} ${r.path}`) && propsOf(r));
    const wireField = wireRows.filter((r) => propsOf(r).aiGenerated).map((r) => r.slug);
    ok(wireRows.length >= 5 && wireField.length === 0, `control: no provider wire's published answer carries it (${wireRows.length} wires read; with it: ${wireField.join(", ") || "none"})`);
  } finally { await srv.stop(); }
}

console.log(`\ntest-ai-generated: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
