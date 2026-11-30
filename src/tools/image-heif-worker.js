// One HEIC decode in a thread of its own (image-heif.js starts it, one per
// image, and terminates it when the image is answered or its deadline passes).
// The decoder is libheif with libde265 compiled to WebAssembly (libheif-js,
// LGPL-3.0): its memory is the module's own linear memory, so a fault in the
// decoder stays inside this instance, and each image gets a fresh instance, so
// nothing one caller's image left in that memory reaches another caller's.
//
// Two bounds the thread's heap limit does not give: linear memory lives outside
// the JavaScript heap, so its growth is held here to `memoryCapBytes` (a grow
// past it fails, the decoder's allocation fails, and the image is refused), and
// the main thread's deadline ends the thread whatever the decoder is doing.
//
// The answer is PNG (lossless, so text in a photo reads as it did), written at
// a fast deflate level, or JPEG where the tool embeds the picture as it is
// (images-to-pdf): the next tool decodes it again under its own caps.
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { PNG } from "pngjs";
import jpeg from "jpeg-js";

// Outside a worker thread (a script that imports every tool module) there is
// no caller to answer: the import fails here, before the console is touched,
// the way the other worker modules' imports fail.
if (!parentPort) throw new Error("image-heif-worker.js runs only as a worker thread");

const require = createRequire(import.meta.url);
// The decoder's glue writes progress and failures to the console; an image's
// failure is answered below in our own words, and nothing of it is logged.
for (const k of ["log", "warn", "error", "info", "debug"]) console[k] = () => {};

function fail(message, statusCode = 422) {
  parentPort.postMessage({ error: message, statusCode });
}

async function run() {
  const { module, buffer, memoryCapBytes, maxPixels, output = "png" } = workerData;
  let capped = false;
  const factory = require("libheif-js/libheif-wasm/libheif.js");
  const libheif = factory({
    instantiateWasm(imports, receive) {
      const instance = new WebAssembly.Instance(module, imports);
      const memory = Object.values(instance.exports).find((v) => v instanceof WebAssembly.Memory);
      if (!memory) throw new Error("decoder memory not found");
      const grow = memory.grow.bind(memory);
      memory.grow = (pages) => {
        if (memory.buffer.byteLength + pages * 65536 > memoryCapBytes) { capped = true; throw new RangeError("memory cap"); }
        return grow(pages);
      };
      receive(instance, module);
      return instance.exports;
    },
  });
  parentPort.postMessage({ started: true });
  const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  const handles = new libheif.HeifDecoder().decode(bytes);
  const primary = handles.find((h) => h.is_primary()) || null;
  if (!primary) return fail(capped ? "HEIC image needs more memory to decode than this tool allows" : "HEIC file has no image libheif can read (damaged or not HEVC-coded)");
  const width = primary.get_width();
  const height = primary.get_height();
  if (!(width > 0 && height > 0) || width * height > maxPixels) return fail(`HEIC image is ${width}x${height} pixels once decoded, past this tool's pixel cap`, 413);
  const t0 = performance.now();
  const img = await libheif.heif_js_decode_image2(primary.handle, libheif.heif_colorspace.heif_colorspace_RGB, libheif.heif_chroma.heif_chroma_interleaved_RGBA);
  if (!img || img.code) return fail(capped ? "HEIC image needs more memory to decode than this tool allows" : "HEIC image could not be decoded (damaged or truncated)");
  const plane = (img.channels || []).find((c) => c.id === libheif.heif_channel.heif_channel_interleaved);
  if (!plane || plane.width !== width || plane.height !== height || !(plane.stride >= width * 4)) return fail("HEIC image could not be decoded (its planes do not match its size)");
  // The decoded plane is a view of the decoder's memory: a tightly packed one
  // is encoded from there, with no copy (nothing calls the decoder again, so
  // that memory does not move); a padded one is packed into a buffer first.
  const png = { width, height, data: null };
  if (plane.stride === width * 4) png.data = Buffer.from(plane.data.buffer, plane.data.byteOffset, width * height * 4);
  else {
    png.data = Buffer.allocUnsafe(width * height * 4);
    for (let y = 0; y < height; y++) png.data.set(plane.data.subarray(y * plane.stride, y * plane.stride + width * 4), y * width * 4);
  }
  const t1 = performance.now();
  const out = output === "jpeg"
    ? jpeg.encode({ data: png.data, width, height }, 90).data
    : PNG.sync.write(png, { deflateLevel: 1, filterType: 1 });
  // The encoded image is moved to the main thread, not copied, when it owns
  // its whole buffer.
  const whole = out.byteOffset === 0 && out.byteLength === out.buffer.byteLength && !(out.buffer instanceof SharedArrayBuffer);
  parentPort.postMessage({ result: { image: out, contentType: output === "jpeg" ? "image/jpeg" : "image/png", width, height, decodeMs: Math.round(t1 - t0), encodeMs: Math.round(performance.now() - t1) } }, whole ? [out.buffer] : []);
}

run().catch((e) => fail(e?.message === "memory cap" ? "HEIC image needs more memory to decode than this tool allows" : "HEIC image could not be decoded (damaged or truncated)"));
