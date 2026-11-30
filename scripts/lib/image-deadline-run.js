// The child process of scripts/test-image.js's deadline check: a process of
// its own, so the image pool has no warm real worker to hand the job to. It
// reads the PNG from stdin, runs one slow-loading job and one stuck job on the
// stand-in worker (./slow-load-image-worker.js) with a 150 ms deadline each,
// and prints both outcomes as one JSON line.
import { fileURLToPath } from "node:url";
import { runImageOffThread, __setImageWorkerForTest } from "../../src/tools/image-pool.js";

__setImageWorkerForTest(fileURLToPath(new URL("./slow-load-image-worker.js", import.meta.url)));
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
const png = Buffer.concat(chunks);
const run = async (params) => {
  const t0 = Date.now();
  try { return { out: await runImageOffThread({ op: "resize", buffer: png, params, timeoutMs: 150 }), ms: Date.now() - t0 }; } catch (e) { return { code: e.statusCode, msg: e.message, ms: Date.now() - t0 }; }
};
const [slow, stuck] = await Promise.all([run({ loadMs: 600 }), run({ hang: true })]);
console.log(JSON.stringify({ slow, stuck }));
process.exit(0);
