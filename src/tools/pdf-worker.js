// Runs one PDF transform (pdf-ops.js) per thread, for pdf-offthread.js. Before
// the transform runs, pdf-lib's DecodeStream buffer growth is capped by the
// decoded-stream cap both PDF pools share (pdf-decode-cap.js): every stream
// filter pdf-lib decodes grows its output through one method, so one check
// there bounds the decoded bytes whatever the filter chain or object type.
import { parentPort, workerData } from "node:worker_threads";
import { createRequire } from "node:module";
import { PDF_OPS, bad } from "./pdf-ops.js";
import { capDecodeStreams, decodeCapMessage } from "./pdf-decode-cap.js";

const { op, buffers, args, decodeCapBytes } = workerData;
const require = createRequire(import.meta.url);
// pdf-lib has no "exports" map, so `import("pdf-lib")` (lazy-deps.js) loads its
// CJS build: this require returns the same module instance it uses.
const DecodeStream = require("pdf-lib/cjs/core/streams/DecodeStream.js").default;
const decoded = capDecodeStreams(DecodeStream.prototype);
decoded.reset(decodeCapBytes);

const fn = PDF_OPS[op];
try {
  if (!fn) throw bad(`unknown PDF operation: ${op}`, 500);
  // Structured clone delivers Uint8Array views; pdf-lib and the magic-byte
  // checks want Buffers. pdf-lib's JPEG reader reads the view's whole
  // ArrayBuffer from its start, so a view into a shared pool (a small Buffer
  // decoded from base64 or copied) is copied to a buffer of its own first.
  const bufs = buffers.map((b) => (b.byteOffset === 0 && b.byteLength === b.buffer.byteLength
    ? Buffer.from(b.buffer, 0, b.byteLength)
    : Buffer.from(new Uint8Array(b).buffer)));
  const result = op === "merge" || op === "imagesToPdf" ? await fn(bufs, ...args) : await fn(bufs[0], ...args);
  // pdf-lib's parser can swallow an error thrown while decoding an object it
  // treats as invalid, so the cap is checked again once the transform returns.
  if (decoded.hit) throw bad(decodeCapMessage(decodeCapBytes), 422);
  parentPort.postMessage({ result });
} catch (e) {
  if (decoded.hit) parentPort.postMessage({ error: decodeCapMessage(decodeCapBytes), statusCode: 422 });
  else parentPort.postMessage({ error: e.message, statusCode: e.statusCode || 500 });
}
