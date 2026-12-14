// A stand-in HTML worker for scripts/test-html-pool.js: it stands in for a
// fresh worker on a busy host whose module loads take longer than the job's
// time limit (its real loads, held to at least loadMs from the job's input),
// then runs the real operation. It says "started" only after the load, as src/tools/html-worker.js
// does, so the pool must count the time limit from that message.
import { parentPort } from "node:worker_threads";
import { runOp, loadHtmlOps } from "../../src/tools/html-worker-ops.js";

parentPort.on("message", async (job) => {
  await Promise.all([loadHtmlOps(), new Promise((r) => setTimeout(r, Number(job.payload?.input?.loadMs) || 0))]);
  parentPort.postMessage({ id: job.id, started: true });
  try {
    const { loadMs, ...input } = job.payload.input;
    parentPort.postMessage({ id: job.id, result: await runOp(job.op, { ...job.payload, input }) });
  } catch (e) {
    parentPort.postMessage({ id: job.id, error: String(e?.message || e), statusCode: e?.statusCode || 500 });
  }
});
