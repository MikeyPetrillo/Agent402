// HEIC decoding is off unless HEIC_DECODE=on (src/heic-switch.js). With it off:
//   - the switch reads off by default and on only for "on";
//   - a HEIC photo sent to every tool that decodes pixels (an image tool, a
//     proof-of-work image tool, image-ocr inline and as a data: URL,
//     barcode-decode, images-to-pdf) and to decodeHeic itself answers 415,
//     naming the formats the tool reads without HEIC and asking the caller to
//     convert it on their own device, and no decode thread starts and the
//     decoder module is never read;
//   - no tool description or input schema offers HEIC, except image-exif,
//     which reads EXIF from the boxes and decodes nothing;
//   - image-exif answers a HEIC photo's EXIF, an AV1-coded HEIF and a HEIF
//     with no declared size (200, as before HEIC decoding existed);
//   - the changelog's HEIC entry is not shown.
// scripts/test-image-heic.js covers the switch on.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

delete process.env.HEIC_DECODE;

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.error("FAIL -", m); } };
const refusal = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };

const { heicDecodeEnabled, withHeic } = await import("../src/heic-switch.js");
ok(heicDecodeEnabled({}) === false && heicDecodeEnabled({ HEIC_DECODE: "" }) === false, "off by default");
ok(heicDecodeEnabled({ HEIC_DECODE: "on" }) && heicDecodeEnabled({ HEIC_DECODE: " ON " }), "on for on (trimmed, any case)");
ok(!heicDecodeEnabled({ HEIC_DECODE: "true" }) && !heicDecodeEnabled({ HEIC_DECODE: "1" }), "off for any other value");
ok(!withHeic(["png", "jpeg"]).includes("heic"), "withHeic adds nothing while off");
{
  const { heicDecoderInstalled } = await import("../src/heic-switch.js");
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  ok(pkg.optionalDependencies?.["libheif-js"] && !pkg.dependencies?.["libheif-js"] && lock.packages["node_modules/libheif-js"]?.optional === true && lock.packages[""].optionalDependencies?.["libheif-js"], "the HEVC decoder package is an optional dependency (package.json and the lockfile)");
  ok(heicDecoderInstalled() === true, "this checkout has the decoder installed");
  ok(heicDecodeEnabled({ HEIC_DECODE: "on" }, { decoderInstalled: () => false }) === false, "HEIC_DECODE=on without the decoder installed reads off: nothing offers HEIC");
  ok(heicDecodeEnabled({ HEIC_DECODE: "on" }, { decoderInstalled: () => true }) === true, "(control) on with the decoder installed");
}

const heif = await import("../src/tools/image-heif.js");
const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url));
const PHOTO = fixture("sample-photo.heic");
const TEXT = fixture("sample-text.heic");
const QR = fixture("sample-qr.heic");
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;
// A decoder that would answer if it ran: every refusal below comes first.
const dir = mkdtempSync(join(tmpdir(), "heic-off-"));
const ran = join(dir, "ran-worker.js");
writeFileSync(ran, 'import { parentPort } from "node:worker_threads"; parentPort.postMessage({ error: "DECODER RAN", statusCode: 418 });\n');
heif.__setHeicWorkerForTest(ran);

const { IMAGE_TOOLS } = await import("../src/tools/image-kit.js");
const { OCR_TOOLS } = await import("../src/tools/ocr-kit.js");
const { BARCODE_TOOLS } = await import("../src/tools/barcode-kit.js");
const { PDF_TOOLS } = await import("../src/tools/pdf-kit.js");
const img = (slug) => IMAGE_TOOLS.find((t) => t.slug === slug);
const ocr = OCR_TOOLS.find((t) => t.slug === "image-ocr");
const barcode = BARCODE_TOOLS.find((t) => t.slug === "barcode-decode");
const pdf = PDF_TOOLS.find((t) => t.slug === "images-to-pdf");

const cases = [
  ["image-crop (inline)", () => img("image-crop").handler({ image: PHOTO.toString("base64"), width: 10, height: 10 })],
  ["image-crop (data: URL in url)", () => img("image-crop").handler({ url: dataUrl("image/heic", PHOTO), width: 10, height: 10 })],
  ["image-resize (proof of work)", () => img("image-resize").handler({ image: PHOTO.toString("base64"), width: 60 })],
  ["image-ocr (inline)", () => ocr.handler({ image: dataUrl("image/heic", TEXT) }, { headers: {} })],
  ["image-ocr (data: URL in url)", () => ocr.handler({ url: dataUrl("image/heif", TEXT) }, { headers: {} })],
  ["barcode-decode", () => barcode.handler({ image: dataUrl("image/heic", QR) })],
  ["images-to-pdf", () => pdf.handler({ images: [PHOTO.toString("base64")] })],
  ["decodeHeic", () => heif.decodeHeic(PHOTO, { maxPixels: 40e6 })],
];
for (const [label, fn] of cases) {
  const e = await refusal(fn);
  const msg = String(e?.message || "");
  ok(e?.statusCode === 415, `${label}: a HEIC photo is a 415 (got ${e?.statusCode}: ${msg.slice(0, 160)})`);
  ok(/on your own device/.test(msg) && /JPEG or PNG/.test(msg) && !/we convert|server converts/i.test(msg), `${label}: the refusal asks the caller to convert it on their own device`);
  if (label !== "decodeHeic") ok(/reads [A-Z]/.test(msg) && !/reads[^.]*HEIC/.test(msg), `${label}: the refusal names the formats the tool reads, without HEIC (${msg.slice(0, 120)})`);
}
const state = heif.heicPoolState();
ok(state.started === 0 && state.live === 0, `no decode thread started (${state.started})`);
ok(state.moduleLoaded === false, "the decoder module was never read");

// Listings: no description or schema offers HEIC, image-exif aside.
const decoding = [...IMAGE_TOOLS.filter((t) => t.slug !== "image-exif"), ...OCR_TOOLS, ...BARCODE_TOOLS, pdf];
const offering = decoding.filter((t) => /HEIC/i.test(JSON.stringify({ d: t.description, s: t.discovery?.inputSchema })));
ok(offering.length === 0, `no decoding tool's description or schema names HEIC${offering.length ? `: ${offering.map((t) => t.slug).join(", ")}` : ""}`);
ok(decoding.length >= 8, `the scan reads the decoding tools (${decoding.length})`);

// image-exif reads metadata and decodes nothing: it answers as it did before.
{
  const exif = img("image-exif");
  const e = await exif.handler({ image: PHOTO.toString("base64") });
  ok(e.format === "heic" && e.hasExif && e.exif.Make === "Agent402", `image-exif reads a HEIC photo's EXIF with decoding off (${e.format}, ${e.exif?.Make})`);
  const swap = (buf, from, to) => { const b = Buffer.from(buf); let at = 0; while ((at = b.indexOf(from, at, "latin1")) >= 0) { b.write(to, at, "latin1"); at += 4; } return b; };
  const av1 = swap(PHOTO, "hvc1", "av01");
  ok(heif.heifLayout(av1).primaryType === "av01", "control: the built file's primary image is AV1-coded");
  const ra = await exif.handler({ image: dataUrl("image/heif", av1) }).catch((x) => x);
  ok(!(ra instanceof Error) && typeof ra.hasExif === "boolean", `image-exif answers an AV1-coded HEIF sent inline (${ra instanceof Error ? ra.statusCode : 200})`);
  const noSize = swap(PHOTO, "ispe", "free");
  const rn = await exif.handler({ image: noSize.toString("base64") }).catch((x) => x);
  ok(!(rn instanceof Error) && rn.width === null, `image-exif answers a HEIF with no declared size (${rn instanceof Error ? rn.statusCode : `200, width ${rn.width}`})`);
  ok(heif.heicPoolState().started === 0, "image-exif started no decode thread");
}

// The changelog's HEIC entry is not shown: not on the page, not in the feed.
{
  const m = await import("../src/changelog.js");
  const entry = m.CHANGELOG_ENTRIES.find((e) => e.title === "HEIC photos");
  ok(entry && entry.shownWhen === heicDecodeEnabled, "the HEIC changelog entry is shown only while the switch reads on");
  const page = m.changelogPage("https://example.test");
  const feed = m.changelogRss("https://example.test");
  ok(!/HEIC/.test(page) && !/HEIC/.test(feed), "neither the changelog page nor its feed names HEIC");
}

heif.__setHeicWorkerForTest(null);
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
