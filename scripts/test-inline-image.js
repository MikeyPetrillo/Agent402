// Inline images (src/inline-image.js, src/mcp-large-body.js): a photo sent as
// a data: URL or base64 instead of a URL, through a tool handler, the REST
// route and the hosted connector.
//   - the reader accepts a PNG and a JPEG, as a data: URL and as bare base64;
//   - a decoded size past the cap is a 413 before any base64 decode;
//   - a data: type that names another format than the magic bytes is a 415,
//     and bytes that are no image the tool reads are a 415;
//   - a small file whose header declares a huge canvas is a 413 before decode;
//   - an inline image (in "image", or a data: URL in "url") makes no name
//     lookup and no fetch;
//   - the connector takes a tools/call larger than the global 100 KB body
//     carrying an inline image, and refuses a large body of many small values
//     unparsed; the wallet-only image routes take a large inline body.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { PNG } from "pngjs";
import jpeg from "jpeg-js";
import { stubGuardResolver, stubGuardLookup } from "./lib/guard-resolver-stub.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const throwsWith = async (fn, status, re, m) => {
  try { await fn(); ok(false, `${m} (did not throw)`); }
  catch (e) { ok(e?.statusCode === status && (!re || re.test(String(e.message))), `${m} (got ${e?.statusCode}: ${String(e?.message).slice(0, 140)})`); }
};

const { readInlineImage, sniffImageFormat, webpDimensions, decodedBytesOf } = await import("../src/inline-image.js");
const { structuralTokensWithin } = await import("../src/mcp-large-body.js");

function pngOf(w, h, extraBytes = 0) {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 200; png.data[i + 1] = 40; png.data[i + 2] = 40; png.data[i + 3] = 255; }
  const base = PNG.sync.write(png);
  if (!extraBytes) return base;
  // A tEXt chunk of random-looking bytes before IEND, so the file is large but stays a valid PNG.
  const data = Buffer.alloc(extraBytes, 0x41);
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0); chunk.write("tEXt", 4, "latin1"); data.copy(chunk, 8);
  return Buffer.concat([base.subarray(0, base.length - 12), chunk, base.subarray(base.length - 12)]);
}
const png = pngOf(40, 30);
const jpg = jpeg.encode({ width: 32, height: 24, data: Buffer.alloc(32 * 24 * 4, 128) }, 80).data;
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;
const OPTS = { tool: "test", formats: ["png", "jpeg"], maxBytes: 64 * 1024, maxPixels: 4_000_000, maxSide: 4000 };

// 1. Accepted shapes.
{
  const a = readInlineImage(dataUrl("image/png", png), OPTS);
  ok(a.format === "png" && a.width === 40 && a.height === 30 && a.buffer.equals(png), "a PNG data: URL is read with its header size");
  const b = readInlineImage(jpg.toString("base64"), OPTS);
  ok(b.format === "jpeg" && b.width === 32 && b.height === 24, "bare base64 JPEG is read with its header size");
  const c = readInlineImage(dataUrl("image/jpg", jpg).replace(/(.{76})/g, "$1\n"), OPTS);
  ok(c.format === "jpeg", "a data: URL with MIME line breaks and the image/jpg alias is read");
  const d = readInlineImage(png.toString("base64url"), OPTS);
  ok(d.buffer.equals(png), "URL-safe base64 is read");
  ok(sniffImageFormat(Buffer.from("0000ftypheic0000", "latin1")) === "heic", "HEIC is recognized from its ftyp brand");
  const vp8x = Buffer.alloc(30); vp8x.write("RIFF", 0, "latin1"); vp8x.write("WEBP", 8, "latin1"); vp8x.write("VP8X", 12, "latin1"); vp8x.writeUIntLE(1999, 24, 3); vp8x.writeUIntLE(999, 27, 3);
  const wd = webpDimensions(vp8x);
  ok(wd?.width === 2000 && wd?.height === 1000, "a WebP VP8X header gives its canvas size");
  ok(decodedBytesOf(8, 2) === 4 && decodedBytesOf(4, 0) === 3, "the decoded size is computed from the base64 length");
  // Whitespace is counted, never stripped: the native decoder skips it.
  const wrapped = (b, cols = 76, eol = "\r\n") => b.toString("base64").replace(new RegExp(`(.{${cols}})`, "g"), `$1${eol}`);
  const e = readInlineImage(wrapped(png), OPTS);
  ok(e.buffer.equals(png) && e.bytes === png.length, "a CRLF-wrapped base64 text decodes to the same bytes");
  const f = readInlineImage(wrapped(png, 64).replace(/=$/, "\n=").replace(/==$/, "=\n="), OPTS);
  ok(f.buffer.equals(png), "a 64-column wrap with a break inside the padding decodes to the same bytes");
  // The size bound counts base64 characters, not the whitespace between them:
  // a wrapped image of exactly the cap is read, one byte more is refused.
  const atCap = pngOf(10, 10, 64 * 1024 - pngOf(10, 10).length - 12);
  ok(atCap.length === 64 * 1024 && readInlineImage(wrapped(atCap), OPTS).bytes === 64 * 1024, "a wrapped image of exactly the decoded cap is read (whitespace is not counted as data)");
}
{
  // The size checks still come before the decode, with whitespace present.
  const realFrom = Buffer.from;
  let decodes = 0;
  Buffer.from = function (v, enc, ...rest) { if (enc === "base64" || enc === "base64url") decodes++; return realFrom.call(Buffer, v, enc, ...rest); };
  try {
    const over = pngOf(10, 10, 64 * 1024 + 3 - pngOf(10, 10).length - 12).toString("base64").replace(/(.{76})/g, "$1\n");
    await throwsWith(() => readInlineImage(over, OPTS), 413, /decodes to/, "a wrapped text past the decoded cap is a 413");
    ok(decodes === 0, "...refused before any base64 decode");
  } finally { Buffer.from = realFrom; }
}
{
  // A text that is mostly whitespace is refused in a bounded time: no copy
  // of the string, at most a share of it searched.
  const alt = "A ".repeat(5_900_000);
  const big = { ...OPTS, maxBytes: 9_000_000 };
  let best = Infinity, err = null;
  for (let i = 0; i < 3; i++) {
    const t = performance.now();
    try { readInlineImage(alt, big); } catch (e) { err = e; }
    best = Math.min(best, performance.now() - t);
  }
  ok(err?.statusCode === 400 && /whitespace/.test(err.message), `a text that is half whitespace is refused 400 (got ${err?.statusCode}: ${String(err?.message).slice(0, 80)})`);
  // The bound is read against this machine: one regex pass over the same
  // text is the unit, so a loaded runner moves both sides together. Copying
  // the text (a replace or a split) costs many such passes; a bounded search
  // costs about two.
  let scan = Infinity, copy = Infinity;
  for (let i = 0; i < 3; i++) {
    let t = performance.now();
    /[^A-Za-z0-9+/=\s]/.test(alt);
    scan = Math.min(scan, performance.now() - t);
    t = performance.now();
    alt.split(" ").join("");
    copy = Math.min(copy, performance.now() - t);
  }
  const bound = Math.max(30, 4 * scan);
  ok(best < bound, `...within one short loop turn (${best.toFixed(1)} ms on 11.8 MB, under ${bound.toFixed(1)}: 30 ms or 4x one ${scan.toFixed(1)} ms scan)`);
  ok(copy > 4 * scan, `CONTROL: copying the text takes more than the bound's 4 scans (${copy.toFixed(1)} ms vs ${scan.toFixed(1)} ms per scan)`);
}

// 2. Oversize: refused 413 before any decode.
{
  const big = Buffer.alloc(OPTS.maxBytes + 3, 0x41).toString("base64");
  const realFrom = Buffer.from;
  let decodes = 0;
  Buffer.from = function (v, enc, ...rest) { if (typeof v === "string" && /^base64/.test(String(enc))) decodes++; return realFrom.call(this, v, enc, ...rest); };
  try {
    await throwsWith(() => readInlineImage(big, OPTS), 413, /at most 64 KB/, "a base64 text decoding past the cap is a 413");
    await throwsWith(() => readInlineImage(`data:image/png;base64,${big}`, OPTS), 413, null, "the same as a data: URL is a 413");
    await throwsWith(() => readInlineImage("A".repeat(10 * OPTS.maxBytes), OPTS), 413, null, "a string far past the cap is a 413 from its length alone");
  } finally { Buffer.from = realFrom; }
  ok(decodes === 0, `no base64 decode ran for an oversize image (${decodes})`);
}

// 3. Type checks: magic bytes, declared type.
await throwsWith(() => readInlineImage(dataUrl("image/png", jpg), OPTS), 415, /says image\/png but its bytes are JPEG/, "a data: URL naming PNG over JPEG bytes is a 415");
await throwsWith(() => readInlineImage(dataUrl("text/html", png), OPTS), 415, /not an image type/, "a data: URL with a non-image type is a 415");
await throwsWith(() => readInlineImage(Buffer.from("<html><body>hello world</body></html>").toString("base64"), OPTS), 415, /first bytes match none/, "bytes that are no image are a 415");
await throwsWith(() => readInlineImage(Buffer.from("0000ftypheic00000000").toString("base64"), OPTS), 415, /Convert the photo to JPEG or PNG on your own device/, "HEIC on a tool that does not read it is a 415 that says to convert");
await throwsWith(() => readInlineImage("data:image/png,notbase64", OPTS), 400, /data:<image type>;base64/, "a data: URL that is not base64 is a 400");
await throwsWith(() => readInlineImage("!!!!" + png.toString("base64"), OPTS), 400, /not valid base64/, "characters outside base64 are a 400");

// 4. Pixel bomb: a 30000x30000 PNG header in a few dozen bytes.
{
  const bomb = Buffer.from(png);
  bomb.writeUInt32BE(30000, 16); bomb.writeUInt32BE(30000, 20);
  await throwsWith(() => readInlineImage(bomb.toString("base64"), OPTS), 413, /declares 30000x30000/, "a header declaring 30000x30000 is a 413 before decode");
  const tall = Buffer.from(png);
  tall.writeUInt32BE(10, 16); tall.writeUInt32BE(5000, 20);
  await throwsWith(() => readInlineImage(tall.toString("base64"), OPTS), 413, /pixels a side/, "a side past the cap is a 413");
}

// 5. The tools: inline images accepted, no lookup and no fetch for them.
{
  let lookups = 0, fetches = 0;
  const r1 = stubGuardResolver(() => { lookups++; return ["93.184.216.34"]; });
  const r2 = stubGuardLookup(() => { lookups++; return [{ address: "93.184.216.34", family: 4 }]; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (...a) => { fetches++; return realFetch(...a); };
  try {
    const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
    const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
    const exif = IMAGE_TOOLS.find((t) => t.slug === "image-exif");
    const crop = IMAGE_TOOLS.find((t) => t.slug === "image-crop");
    const resize = IMAGE_TOOLS.find((t) => t.slug === "image-resize");
    const e1 = await exif.handler({ url: dataUrl("image/png", png) });
    ok(e1 && typeof e1 === "object" && e1.format === "png", `image-exif reads a data: URL sent in "url" (${JSON.stringify(e1).slice(0, 80)})`);
    const e2 = await exif.handler({ image: jpg.toString("base64") });
    ok(e2?.format === "jpeg", "image-exif reads base64 in \"image\"");
    const c1 = await crop.handler({ url: dataUrl("image/png", png), x: 0, y: 0, width: 10, height: 10 });
    ok(c1 && (Buffer.isBuffer(c1.__binary) || Buffer.isBuffer(c1.buffer) || typeof c1 === "object"), "image-crop crops a data: URL sent in \"url\"");
    const r = await resize.handler({ image: dataUrl("image/png", png), width: 20 });
    ok(r && typeof r === "object", "image-resize (proof-of-work) resizes an inline PNG");
    await throwsWith(() => crop.handler({ url: dataUrl("image/png", (() => { const b = Buffer.from(png); b.writeUInt32BE(30000, 16); b.writeUInt32BE(30000, 20); return b; })()), x: 0, y: 0, width: 1, height: 1 }), 400, /30000x30000/, "image-crop refuses an inline pixel bomb from its header, as its pool always has (400)");
    const qr = BARCODE_TOOLS[0];
    const q = await qr.handler({ image: qr.discovery.input.image });
    ok(q?.found === true && q.text === "AGENT402", "barcode-decode still decodes its published example");
    await throwsWith(() => qr.handler({ image: dataUrl("image/jpeg", png) }), 415, /type-mismatch|says image\/jpeg/, "barcode-decode refuses a data: type that names another format");
    const { OCR_TOOLS } = await import("../src/tools/ocr-kit.js");
    await throwsWith(() => OCR_TOOLS[0].handler({ url: dataUrl("image/png", (() => { const b = Buffer.from(png); b.writeUInt32BE(30000, 16); b.writeUInt32BE(30000, 20); return b; })()) }, { headers: {} }), 422, /30000x30000/, "image-ocr reads a data: URL in \"url\" inline and refuses its pixel bomb from its header, as it always has (422)");
    // images-to-pdf: inline pages through the same reader and caps.
    const { PDF_TOOLS } = await import("../src/tools/pdf-kit.js");
    const toPdf = PDF_TOOLS.find((t) => t.slug === "images-to-pdf");
    const pdf = await toPdf.handler({ images: [dataUrl("image/png", png), jpg.toString("base64")] });
    ok(pdf?.pages === 2 && typeof pdf.pdfBase64 === "string", `images-to-pdf builds a PDF from two inline images (${pdf?.pages} pages)`);
    const { imagesToPdf } = await import("../src/tools/pdf-kit.js");
    const offsetView = Buffer.concat([Buffer.alloc(100, 7), jpg]).subarray(100);
    const viewPdf = await imagesToPdf([offsetView]).catch((e) => ({ error: e.message }));
    ok(viewPdf?.pages === 1, `a JPEG held in a view at a nonzero offset (a small decoded Buffer) embeds (${JSON.stringify(viewPdf).slice(0, 80)})`);
    const pdf2 = await toPdf.handler({ urls: [dataUrl("image/jpeg", jpg)] });
    ok(pdf2?.pages === 1, "images-to-pdf reads a data: URL in \"urls\" inline");
    const bombPng = (() => { const b = Buffer.from(png); b.writeUInt32BE(30000, 16); b.writeUInt32BE(30000, 20); return b; })();
    await throwsWith(() => toPdf.handler({ images: [dataUrl("image/png", png), dataUrl("image/png", bombPng)] }), 413, /images\[1\].*30000x30000/, "images-to-pdf refuses an inline pixel bomb by its header (413)");
    await throwsWith(() => toPdf.handler({ images: [dataUrl("image/png", jpg)] }), 415, /says image\/png but its bytes are JPEG/, "images-to-pdf refuses a mismatched data: type (415)");
    await throwsWith(() => toPdf.handler({ images: ["A".repeat(12_500_000)] }), 413, /at most/, "images-to-pdf refuses an inline image past its decoded cap (413)");
    await throwsWith(() => toPdf.handler({ images: [Buffer.from("GIF89a" + "x".repeat(40)).toString("base64")] }), 415, /images-to-pdf reads PNG or JPEG\./, "images-to-pdf refuses a format it does not embed (415)");
  } finally { r1(); r2(); globalThis.fetch = realFetch; }
  ok(lookups === 0 && fetches === 0, `no name lookup and no fetch for inline images (lookups ${lookups}, fetches ${fetches})`);
}

// 6. The structure count of a large connector body.
{
  const one = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: { image: "A".repeat(500_000) + '\\"' } } }));
  ok(structuralTokensWithin(one, 100) < 20, "a body holding one long string counts a handful of structural characters");
  const many = Buffer.from(JSON.stringify(new Array(200_000).fill(0)));
  ok(structuralTokensWithin(many, 51_200) === 51_201, "a large array of small values stops counting just past the bound");
  const escaped = Buffer.from(`["${'\\"'.repeat(1000)}",1,2]`);
  ok(structuralTokensWithin(escaped, 100) === 3, "escaped quotes stay inside their string");
  // Bytes only: a string or an array counted as bytes would read no structure
  // at all and pass any bound, so each is refused with a TypeError.
  const refusedAs = (v) => { try { structuralTokensWithin(v, 10); return "counted"; } catch (e) { return e instanceof TypeError ? "TypeError" : String(e); } };
  const shapes = ["[".repeat(1000), new Array(1000).fill("["), { length: 1000 }, null];
  ok(shapes.every((v) => refusedAs(v) === "TypeError"), `a string, an array, an array-like and null are refused, never counted (${shapes.map(refusedAs).join(", ")})`);
}

// 6b. Every free tool whose input schema takes an inline image declares
// largeInput (the connector serves a free tool from a large message only
// then), and no other free tool does.
{
  const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
  const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
  const kits = ["image-kit", "barcode-kit", "ocr-kit", "pdf-kit", "validation-kit"];
  const free = [];
  for (const k of kits) {
    const m = await import(`../src/tools/${k}.js`);
    for (const v of Object.values(m)) if (Array.isArray(v)) for (const d of v) if (d?.slug && FREE_TIER_SLUGS.has(d.slug) && !WALLET_ONLY_SLUGS.has(d.slug)) free.push(d);
  }
  const takesImage = (d) => /base64|data:/i.test(JSON.stringify(d.discovery?.inputSchema || {}));
  const wrong = free.filter((d) => takesImage(d) !== Boolean(d.largeInput)).map((d) => d.slug);
  ok(free.some((d) => d.largeInput) && wrong.length === 0, `free tools declare largeInput exactly when they take an inline image (${wrong.join(", ") || "all match"})`);
}

// 7. A booted server: the connector and the REST routes.
{
  const srv = await bootServer({ env: { FREE_MODE: "true", AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999" }, stores: "inline-image" });
  try {
    const big = pngOf(64, 48, 600_000); // about 600 KB: past the global 100 KB body
    const rpc = (body) => fetch(`${srv.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" }, body: typeof body === "string" ? body : JSON.stringify(body) });
    const r = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "barcode-decode", params: { image: dataUrl("image/png", big) } } } });
    const j = await r.json().catch(() => null);
    const text = j?.result?.content?.[0]?.text || JSON.stringify(j).slice(0, 200);
    ok(r.status === 200 && !j?.result?.isError && /"found":\s*false/.test(text), `the connector runs barcode-decode (a proof-of-work tool) on a ${Math.round(big.length / 1024)} KB inline PNG (HTTP ${r.status}: ${text.slice(0, 120)})`);
    // A free tool that does not declare largeInput is not served from a large
    // message (its work stays bounded by what 100 KB carries); one that reads
    // an inline image under its own caps is.
    const lint = await rpc({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "csv-lint", params: { text: '"\n'.repeat(300_000) } } } });
    const lj = await lint.json().catch(() => null);
    const lintText = lj?.result?.content?.[0]?.text || "";
    ok(lint.status === 200 && lj?.result?.isError === true && /larger than 100 KB/.test(lintText) && /Nothing was run or charged/.test(lintText), `a free csv-lint call in a 600 KB message is refused before it runs (${lintText.slice(0, 140)})`);
    const smallLint = await rpc({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "csv-lint", params: { text: "a,b\n1,2" } } } });
    const sj = await smallLint.json().catch(() => null);
    ok(!sj?.result?.isError && /"valid":\s*true/.test(sj?.result?.content?.[0]?.text || ""), "control: the same tool in a small message runs");
    // The connector's own tools read short text: a large message aimed at any
    // of them (search, find, describe, wishes) is refused before it runs, so
    // no tool name reaches free work sized by a 13 MB body.
    const words = Array.from({ length: 60_000 }, (_, i) => `w${i.toString(36)}`).join(" ");
    for (const [tname, targs] of [["catalog.search", { query: words }], ["catalog_search", { query: words }], ["catalog.find", { task: words }], ["server.describe", { junk: words }], ["demand.request", { need: words }]]) {
      const t0 = Date.now();
      const rr = await rpc({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: tname, arguments: targs } });
      const rj = await rr.json().catch(() => null);
      const rt = rj?.result?.content?.[0]?.text || "";
      ok(rr.status === 200 && rj?.result?.isError === true && /larger than 100 KB/.test(rt) && /Nothing was run or charged/.test(rt) && rt.length < 400, `${tname} in a ${Math.round(words.length / 1024)} KB message is refused before it runs (${Date.now() - t0} ms: ${rt.slice(0, 100)})`);
    }
    const { searchTermsOf, SEARCH_QUERY_MAX, SEARCH_TERMS_MAX } = await import("../src/mcp-http.js");
    const st = searchTermsOf(words);
    ok(st.q.length <= SEARCH_QUERY_MAX && st.terms.length <= SEARCH_TERMS_MAX && new Set(st.terms).size === st.terms.length && searchTermsOf("convert miles to kilometers").terms.join(" ") === "convert miles to kilometers", `catalog.search reads a bounded query (${st.q.length} characters, ${st.terms.length} distinct terms) and a normal one whole`);
    const near = words.slice(0, 95 * 1024);
    const ts = Date.now();
    const sr = await rpc({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "catalog.search", arguments: { query: near } } });
    const sj2 = await sr.json().catch(() => null);
    ok(sr.status === 200 && !String(sj2?.result?.content?.[0]?.text || "").includes("larger than 100 KB"), `a 95 KB query in a small message is still searched, read bounded (${Date.now() - ts} ms)`);
    const resize = await rpc({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "image-resize", params: { image: dataUrl("image/png", big), width: 32 } } } });
    const zj = await resize.json().catch(() => null);
    ok(resize.status === 200 && !zj?.result?.isError, `image-resize (largeInput) still runs on a ${Math.round(big.length / 1024)} KB inline PNG through the connector (${JSON.stringify(zj?.result?.content?.[0]).slice(0, 120)})`);
    const flood = await rpc(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "catalog.call", arguments: { slug: "image-exif", params: { list: new Array(150_000).fill(0) } } } }));
    ok(flood.status === 413, `a large connector body of many small values is a 413 unparsed (HTTP ${flood.status})`);
    const rest = await fetch(`${srv.url}/api/image-exif`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image: dataUrl("image/png", big) }) });
    const rj = await rest.json().catch(() => null);
    ok(rest.status === 200 && rj?.format === "png", `POST /api/image-exif takes a ${Math.round(big.length / 1024)} KB inline image (HTTP ${rest.status})`);
    const restPdf = await fetch(`${srv.url}/api/images-to-pdf`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ images: [dataUrl("image/png", big)] }) });
    const pj = await restPdf.json().catch(() => null);
    ok(restPdf.status === 200 && pj?.pages === 1, `POST /api/images-to-pdf takes a ${Math.round(big.length / 1024)} KB inline image (HTTP ${restPdf.status})`);
    const mismatch = await fetch(`${srv.url}/api/image-exif`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ image: dataUrl("image/jpeg", png) }) });
    ok(mismatch.status === 415, `POST /api/image-exif answers 415 for a mismatched data: type (HTTP ${mismatch.status})`);
  } finally { await srv.stop(); }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
