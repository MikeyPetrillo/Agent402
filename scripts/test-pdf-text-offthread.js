// PDF text extraction (pdfToText: the pdf tool, pdf-to-markdown and
// pdf-summarize) runs pdf.js in a worker thread of its own, never on the
// server's event loop. Offline: the fetch is stubbed (example.com, its
// robots.txt absent) and the address guard's lookups answer in process.
//   - CONTROL: an ordinary PDF answers exactly what the in-process parse
//     answered (same fields, same order, same text), and a file that is not a
//     PDF is refused 422 with pdf.js's own reason, as before;
//   - a small PDF whose content stream makes pdf.js lay out millions of text
//     runs (seconds of synchronous work) holds this thread under a bound while
//     it is parsed, and answers a 422 that names the deadline within the
//     deadline, with its worker slot returned;
//   - while that document holds one worker, an ordinary PDF is still answered;
//   - the workers are long-lived: ordinary documents in a row reuse one
//     worker, and the worker a deadline terminated is replaced by a fresh one;
//   - text extraction has an admission budget of its own: a burst of 40
//     ordinary documents is answered in full, none refused;
//   - decoded streams are held to the transforms' cap (PDF_DECODE_CAP_BYTES,
//     one module both workers wrap): a 256 KB PDF whose content stream
//     inflates to 256 MiB is refused 422 before the buffer passes the cap
//     (it was read whole, outside the worker's heap limit), while a content
//     stream of real text that inflates to 16 MiB is still read.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/guard-dns-offline.js"; // the guard's name lookups answer here, not from the machine's resolver (see the file)
import zlib from "node:zlib";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { PDFParse } from "pdf-parse";
import { gapMeter, OURS_READING } from "./lib/ours-clock.js";
import { waitUntil } from "./lib/wait-until.js";
import { pdfToText } from "../src/tools/pdf.js";
import * as offthread from "../src/tools/pdf-offthread.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// One page whose content stream is `mib` MiB of `fill` bytes (or of `unit`
// repeated), Flate-compressed in 1 MiB pieces, so the test never holds the
// decoded stream itself.
async function inflatingPdf(mib, unit = Buffer.from(" ")) {
  const piece = Buffer.alloc(1024 * 1024);
  for (let o = 0; o < piece.length; o += unit.length) unit.copy(piece, o);
  const def = zlib.createDeflate({ level: 9 });
  const out = [];
  def.on("data", (d) => out.push(d));
  const ended = new Promise((r) => def.on("end", r));
  for (let i = 0; i < mib; i++) if (!def.write(piece)) await new Promise((r) => def.once("drain", r));
  def.end();
  await ended;
  const comp = Buffer.concat(out);
  const parts = [], offs = [];
  let len = 0;
  const add = (x) => { const b = Buffer.isBuffer(x) ? x : Buffer.from(x); parts.push(b); len += b.length; };
  const obj = (i, body) => { offs[i] = len; add(`${i} 0 obj\n`); for (const b of [].concat(body)) add(b); add("\nendobj\n"); };
  add("%PDF-1.7\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>");
  obj(4, [`<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`, comp, "\nendstream"]);
  obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const xref = len;
  add(`xref\n0 6\n0000000000 65535 f \n${[1, 2, 3, 4, 5].map((i) => `${String(offs[i]).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

// One page whose Flate content stream shows one character `runs` times: a few
// tens of KB on the wire, seconds of pdf.js text layout.
function spinPdf(runs) {
  const op = Buffer.from("BT /F1 1 Tf 0 0 Td (a) Tj ET\n");
  const raw = Buffer.alloc(op.length * runs);
  for (let i = 0; i < runs; i++) op.copy(raw, i * op.length);
  const comp = zlib.deflateSync(raw, { level: 9 });
  const parts = [], offs = [];
  let len = 0;
  const add = (s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(s); parts.push(b); len += b.length; };
  const obj = (i, body) => { offs[i] = len; add(`${i} 0 obj\n`); for (const b of [].concat(body)) add(b); add("\nendobj\n"); };
  add("%PDF-1.4\n");
  obj(1, "<< /Type /Catalog /Pages 2 0 R >>");
  obj(2, "<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
  obj(3, "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>");
  obj(4, [`<< /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`, comp, "\nendstream"]);
  obj(5, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const xref = len;
  add(`xref\n0 6\n0000000000 65535 f \n${[1, 2, 3, 4, 5].map((i) => `${String(offs[i]).padStart(10, "0")} 00000 n \n`).join("")}`);
  add(`trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(parts);
}

const doc = await PDFDocument.create();
doc.setTitle("Quarterly Notes");
doc.setAuthor("Fixture Writer");
doc.setCreationDate(new Date("2020-01-02T03:04:05Z"));
const font = await doc.embedFont(StandardFonts.Helvetica);
doc.addPage([300, 300]).drawText("Hello from page one", { x: 10, y: 200, font, size: 12 });
doc.addPage([300, 300]).drawText("And a second page here", { x: 10, y: 200, font, size: 12 });
const NORMAL = Buffer.from(await doc.save());
const SPIN = spinPdf(2_000_000);

// 256 MiB of spaces (the finding's bomb, at a quarter of its size) and 16 MiB
// of text-showing operators, about 30 KB of text.
const BOMB = await inflatingPdf(256);
const SHOW = "BT /F1 12 Tf 10 10 Td (word) Tj ET\n";
const TALL = await inflatingPdf(16, Buffer.from(SHOW + " ".repeat(4096 - SHOW.length)));

const FILES = { "/doc.pdf": NORMAL, "/spin.pdf": SPIN, "/not.pdf": Buffer.from("this is not a pdf"), "/bomb.pdf": BOMB, "/tall.pdf": TALL };
globalThis.fetch = async (url) => {
  const body = FILES[new URL(String(url)).pathname];
  if (!body) return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } });
  return new Response(body, { status: 200, headers: { "content-type": "application/pdf", "content-length": String(body.length) } });
};

// The answer the in-process parse gave (the code before the worker), from the same bytes.
async function inProcess(buffer, url) {
  const parser = new PDFParse({ data: Buffer.from(buffer) });
  try {
    const textResult = await parser.getText();
    let info = {};
    try { info = (await parser.getInfo())?.info ?? {}; } catch {}
    const text = (textResult.text || "").trim();
    return {
      url,
      pages: textResult.total ?? textResult.pages?.length ?? null,
      info: { title: info.Title || null, author: info.Author || null, creationDate: info.CreationDate || null },
      wordCount: text.split(/\s+/).filter(Boolean).length,
      text,
      truncated: false,
      untrustedContent: true,
    };
  } finally { await parser.destroy().catch(() => {}); }
}

// ---- CONTROL: an ordinary PDF answers byte-for-byte as before ----------------
{
  const gotObj = await pdfToText("https://example.com/doc.pdf");
  // The url is the fetch's final URL (the stub's Response names none).
  const want = JSON.stringify(await inProcess(NORMAL, gotObj.url));
  const got = JSON.stringify(gotObj);
  ok(got === want, `an ordinary PDF answers exactly the in-process parse (${got.slice(0, 160)})`);
  ok(/Hello from page one/.test(got) && /"pages":2/.test(got) && /"title":"Quarterly Notes"/.test(got), "control: the text, page count and title are read");
  let err = null;
  try { await pdfToText("https://example.com/not.pdf"); } catch (e) { err = e; }
  ok(err?.statusCode === 422 && /^Could not parse PDF: /.test(err.message), `a file that is not a PDF is refused 422 with pdf.js's reason (${err?.statusCode} ${err?.message})`);
}

// ---- the document's text is marked untrusted on both readers ------------------
// pdf (pdfToText) and pdf-to-markdown answer a caller's PDF: each answer carries
// untrustedContent: true (src/tools/provenance.js), the field extract and
// render carry, and pdf-to-markdown keeps the fields its answer contract names.
{
  const { DEMAND_TOOLS } = await import("../src/tools/demand-kit.js");
  const p2m = DEMAND_TOOLS.find((t) => t.slug === "pdf-to-markdown");
  const viaText = await pdfToText("https://example.com/doc.pdf");
  const viaMd = await p2m.handler({ url: "https://example.com/doc.pdf" });
  ok(viaText.untrustedContent === true, "pdf: the answer is marked untrustedContent");
  ok(viaMd.untrustedContent === true && viaMd.pages === 2 && /Hello from page one/.test(viaMd.markdown), `pdf-to-markdown: the answer is marked untrustedContent and keeps pages and markdown (${Object.keys(viaMd).join(",")})`);
  ok(p2m.discovery.output.example.untrustedContent === true && /untrustedContent/.test(p2m.description), "pdf-to-markdown: its example and description name the marker");
}

// ---- decoded streams are held to the cap the transforms use ------------------
{
  const shared = await import("../src/tools/pdf-decode-cap.js");
  ok(offthread.PDF_DECODE_CAP_BYTES === shared.PDF_DECODE_CAP_BYTES && shared.PDF_DECODE_CAP_BYTES === 128 * 1024 * 1024, "one decoded-stream cap for both pools (128 MiB)");
  let missing = null;
  try { shared.capDecodeStreams({}); } catch (e) { missing = e; }
  ok(/^PDF decode cap: /.test(missing?.message || ""), "a library without DecodeStream.ensureBuffer is refused, never left uncapped (the worker answers 500)");
  const base = process.memoryUsage().rss;
  let peak = base;
  const sampler = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 10);
  const t0 = performance.now();
  let err = null, answer = null;
  try { answer = await pdfToText("https://example.com/bomb.pdf"); } catch (e) { err = e; }
  clearInterval(sampler);
  peak = Math.max(peak, process.memoryUsage().rss);
  const riseMb = (peak - base) / 1048576;
  ok(!answer && err?.statusCode === 422 && err.message === "Could not parse PDF: PDF streams decode past 128 MB",
    `a ${Math.round(BOMB.length / 1024)} KB PDF whose content stream inflates to 256 MiB is refused 422 (${err ? `${err.statusCode} ${err.message}` : `answered ${answer?.wordCount} words`}, ${Math.round(performance.now() - t0)} ms)`);
  ok(riseMb < 300, `the refusal took the process up ${riseMb.toFixed(0)} MB at most (bound 300)`);
  const tall = await pdfToText("https://example.com/tall.pdf");
  const shown = tall.text.match(/word/g)?.length ?? 0;
  ok(tall.pages === 1 && shown === 4096, `control: a 16 MiB content stream of text is still read whole (${shown} of 4096 shown words)`);
  const after = await pdfToText("https://example.com/doc.pdf");
  ok(/Hello from page one/.test(after.text), "control: the worker that refused it reads the next ordinary document (the count starts again per job)");
}

// ---- a PDF that makes pdf.js spin never holds the event loop ------------------
const DEADLINE_MS = 1500;
offthread.__setPdfTextTimeoutForTest?.(DEADLINE_MS);
{
  const meter = gapMeter(2);
  const t0 = performance.now();
  let err = null, answer = null;
  let settled = false;
  const spin = pdfToText("https://example.com/spin.pdf").then((r) => { answer = r; }, (e) => { err = e; }).finally(() => { settled = true; });
  // Once its parse holds a worker, an ordinary document is sent and answered meanwhile.
  const running = () => (offthread.pdfTextPoolState ? offthread.pdfTextPoolState().running : offthread.pdfPoolState().running);
  await waitUntil(() => settled || running() === 1, { deadlineMs: 10_000 });
  const inSlot = !settled && running() === 1;
  const beside = await pdfToText("https://example.com/doc.pdf").then((r) => ({ at: performance.now() - t0, r }), (e) => ({ at: performance.now() - t0, e }));
  await spin;
  const took = performance.now() - t0;
  // One more timer turn, so a hold that ended just now is read by the meter.
  await new Promise((r) => setTimeout(r, 20));
  const { worst } = meter.stop();
  ok(inSlot, `the spinning PDF's parse holds a text worker while it runs (${inSlot})`);
  ok(worst < 150, `the spinning PDF (${SPIN.length} bytes) held this thread at most ${worst.toFixed(1)} ms (bound 150, read as ${OURS_READING})`);
  ok(!answer && err?.statusCode === 422 && /^Could not parse PDF: PDF text extraction timed out \(1\.5 s\)$/.test(err?.message || ""), `it is refused 422 at the deadline (${err ? `${err.statusCode} ${err.message}` : "answered"})`);
  ok(took < DEADLINE_MS + 3000, `the refusal came within the deadline and the worker's start (${Math.round(took)} ms)`);
  ok(beside.r && /Hello from page one/.test(beside.r.text) && beside.at < DEADLINE_MS, `an ordinary PDF sent beside it is answered before the deadline (${Math.round(beside.at)} ms, ${beside.e ? beside.e.message : "200"})`);
  const state = offthread.pdfTextPoolState?.();
  ok(state?.running === 0 && state?.waiting === 0 && state?.callers === 0, `the worker slots and places are returned (${JSON.stringify(state)})`);
}
offthread.__setPdfTextTimeoutForTest?.(null);

// ---- long-lived workers: reused across calls, replaced after a deadline ------
{
  const before = offthread.pdfTextPoolState?.();
  for (let i = 0; i < 5; i++) await pdfToText("https://example.com/doc.pdf");
  const after = offthread.pdfTextPoolState?.();
  ok(before && after && after.spawned - before.spawned <= 1 && after.live >= 1, `five documents in a row start at most one worker (the one the deadline ended): ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
  const t0 = performance.now();
  await pdfToText("https://example.com/doc.pdf");
  const warm = performance.now() - t0;
  ok(warm < 40, `a warm worker answers an ordinary document without a worker start (${warm.toFixed(1)} ms)`);
}

// ---- its own admission budget: a burst is queued, never refused ---------------
{
  const N = 40;
  const out = await Promise.all(Array.from({ length: N }, () => pdfToText("https://example.com/doc.pdf").then((r) => /Hello from page one/.test(r.text), (e) => `${e.statusCode} ${e.message}`)));
  const refusedAny = out.filter((x) => x !== true);
  ok(refusedAny.length === 0, `${N} ordinary documents at once are all answered (${refusedAny.length} not: ${refusedAny[0] || "none"})`);
  const state = offthread.pdfTextPoolState?.();
  const live = state?.live ?? 0;
  ok(state && live <= offthread.PDF_TEXT_WORKERS_MAX && state.waiting === 0 && state.callers === 0, `at most ${offthread.PDF_TEXT_WORKERS_MAX} workers, every place returned (${JSON.stringify(state)})`);
  const transforms = offthread.pdfPoolState();
  ok(transforms.running === 0 && transforms.waiting === 0, `text extraction takes nothing from the transforms' pool (${JSON.stringify(transforms)})`);
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
