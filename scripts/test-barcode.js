// Round-trip tests for barcode-decode: generate a QR with the qrcode dep, encode
// it as PNG and JPEG, and confirm the decoder reads it back. Also checks the
// not-found path and input validation. Pure functions, no server needed.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs } from "./lib/ours-clock.js";
import QR from "qrcode";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import zlib from "node:zlib";
import { BARCODE_TOOLS } from "../src/tools/barcode-kit.js";

const handler = BARCODE_TOOLS[0].handler;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const PAYLOAD = "https://agent402.tools/x402";
const pngBuf = await QR.toBuffer(PAYLOAD, { type: "png", margin: 2, width: 300 });

// PNG path
let r = await handler({ image: pngBuf.toString("base64") });
ok(r.found && r.text === PAYLOAD, `decode QR from PNG base64 (got ${JSON.stringify(r.text)}, ${r.decoder})`);

// data: URL prefix
r = await handler({ image: "data:image/png;base64," + pngBuf.toString("base64") });
ok(r.found && r.text === PAYLOAD, `decode QR from data: URL`);

// JPEG path (re-encode the PNG pixels as JPEG, high quality so the QR survives)
const png = PNG.sync.read(pngBuf);
const jpgBuf = jpeg.encode({ data: Buffer.from(png.data), width: png.width, height: png.height }, 92).data;
r = await handler({ image: jpgBuf.toString("base64") });
ok(r.found && r.text === PAYLOAD, `decode QR from JPEG base64 (got ${JSON.stringify(r.text)}, ${r.decoder})`);

// not-found: a blank white PNG
const blank = new PNG({ width: 64, height: 64 });
blank.data.fill(255);
r = await handler({ image: PNG.sync.write(blank).toString("base64") });
ok(r.found === false && r.text === null, `blank image returns found:false`);

// An image that holds no code is answered not found, never a short number read
// out of its texture (zxing's Micro QR reader does that on these), and a scan
// prints nothing.
{
  const { decodeBarcodeBuffer } = await import("../src/tools/barcode-kit.js");
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const warn = console.warn; let warned = 0, read = [];
  console.warn = () => { warned++; };
  try {
    for (let n = 0; n < 40; n++) {
      const p = new PNG({ width: 160, height: 120 }), block = 1 + (n % 6);
      const cells = Array.from({ length: 161 * 121 }, () => (rnd() < 0.5 ? 0 : 255));
      for (let y = 0; y < 120; y++) for (let x = 0; x < 160; x++) p.data.fill(n % 2 ? cells[(x / block) | 0] : cells[((y / block) | 0) * 160 + ((x / block) | 0)], (y * 160 + x) * 4, (y * 160 + x) * 4 + 3), p.data[(y * 160 + x) * 4 + 3] = 255;
      const got = await decodeBarcodeBuffer(PNG.sync.write(p));
      if (got.found) read.push(`${got.format} ${got.text}`);
    }
  } finally { console.warn = warn; }
  ok(read.length === 0, `40 images of random cells hold no code (read: ${read.join(", ") || "none"})`);
  ok(warned === 0, `a scan that finds nothing prints nothing (${warned} warnings)`);
}

// A 1D code (EAN-13) and a UPC-A keep their own format names.
{
  const L = ["0001101", "0011001", "0010011", "0111101", "0100011", "0110001", "0101111", "0111011", "0110111", "0001011"];
  const R = L.map((s) => s.replace(/./g, (c) => String(1 - c))), G = R.map((s) => [...s].reverse().join(""));
  const parity = { 0: "LLLLLL", 5: "LGGLLG" };
  const bars = (d) => "101" + [...d.slice(1, 7)].map((c, i) => (parity[d[0]][i] === "L" ? L : G)[c]).join("") + "01010" + [...d.slice(7)].map((c) => R[c]).join("") + "101";
  for (const [digits, format, text] of [["5901234123457", "EAN_13", "5901234123457"], ["0036000291452", "UPC_A", "036000291452"]]) {
    const b = bars(digits), p = new PNG({ width: b.length * 3 + 80, height: 160 });
    p.data.fill(255);
    for (let y = 40; y < 120; y++) for (let x = 0; x < b.length * 3; x++) if (b[(x / 3) | 0] === "1") p.data.fill(0, (y * p.width + x + 40) * 4, (y * p.width + x + 40) * 4 + 3);
    r = await handler({ image: PNG.sync.write(p).toString("base64") });
    ok(r.found && r.format === format && r.text === text, `decode ${format} (got ${r.format} ${r.text})`);
  }
}

// validation
try { await handler({}); ok(false, "missing image should throw"); } catch (e) { ok(e.statusCode === 400, "missing image throws 400"); }
try { await handler({ image: "not!!base64!!@@" }); ok(true, "garbage input handled without crash"); } catch (e) { ok(e.statusCode === 400, "garbage input throws 400"); }

// Size bounds and the event loop. A small PNG can declare a huge canvas; the
// cap must be read from the header (refused before any decode), and an image
// inside the cap must be decoded and scanned off the main thread. The loop is
// sampled every 5 ms while each call runs; the bound is far above a healthy
// sample and far below an inline decode of these images.
function crc32(b) { let c, crc = 0xffffffff; for (let n = 0; n < b.length; n++) { c = (crc ^ b[n]) & 0xff; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crc = (crc >>> 8) ^ c; } return (crc ^ 0xffffffff) >>> 0; }
function chunk(t, d) { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]); }
function blankPng(w, h, bitDepth) {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = bitDepth;
  const rowBytes = Math.ceil((w * bitDepth) / 8) + 1;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", zlib.deflateSync(Buffer.alloc(rowBytes * h), { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}
async function withLoopLag(fn) {
  let last = performance.now(), lastOurs = oursMs(), worst = 0;
  const iv = setInterval(() => { const n = performance.now(), c = oursMs(); worst = Math.max(worst, Math.min(n - last, c - lastOurs)); last = n; lastOurs = c; }, 5);
  await new Promise((r) => setTimeout(r, 20));
  let out;
  try { out = { value: await fn() }; } catch (e) { out = { error: e }; }
  await new Promise((r) => setTimeout(r, 20));
  clearInterval(iv);
  return { ...out, lagMs: Math.round(worst) };
}
// Loop gaps below are read on the ours clock (scripts/lib/ours-clock.js): the
// smaller of a gap's wall length and the time the thread had a core inside
// it. A host busy with other suites deschedules the thread mid-turn, and that
// wait is not a hold by this code.
const LAG_BOUND_MS = 150;
const bomb = blankPng(16000, 16000, 1);
let m = await withLoopLag(() => handler({ image: bomb.toString("base64") }));
ok(m.error?.statusCode === 400 && /too large/.test(m.error.message), `1-bit 16000x16000 PNG refused 400 from its header (${m.error?.message})`);
ok(m.lagMs < LAG_BOUND_MS, `oversized PNG holds the loop under ${LAG_BOUND_MS} ms (worst ${m.lagMs} ms)`);
m = await withLoopLag(() => handler({ image: blankPng(4096, 4096, 8).toString("base64") }));
ok(m.value?.found === false, `4096x4096 blank PNG is decoded and scanned (found ${m.value?.found}, ${m.error?.message || "no error"})`);
ok(m.lagMs < LAG_BOUND_MS, `4096x4096 decode and scan hold the loop under ${LAG_BOUND_MS} ms (worst ${m.lagMs} ms)`);
// A PNG whose header cannot be read is refused before decoding.
const noIhdr = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IDAT", zlib.deflateSync(Buffer.alloc(64)))]);
try { await handler({ image: noIhdr.toString("base64") }); ok(false, "unreadable PNG header should throw"); }
catch (e) { ok(e.statusCode === 400 && /unreadable header/.test(e.message), `unreadable PNG header refused 400 (${e.message})`); }

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
