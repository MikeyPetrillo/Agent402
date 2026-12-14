// Worker that runs HTML parsing (jsdom, Readability, turndown) in an isolated
// thread, so a page that is slow to parse can never occupy the server's event
// loop. Long-lived: the pool in ./html-pool.js keeps the jsdom import warm and
// terminates this thread outright when a job overruns its time limit.
import { parentPort } from "node:worker_threads";
import { runOp, loadHtmlOps } from "./html-worker-ops.js";

// This thread has no listener to protect, so jsdom and the tools' handlers load
// at start and the first job finds them warm.
const loaded = loadHtmlOps();

parentPort.on("message", async (job) => {
  let reply;
  try {
    // Every module a job runs is loaded: the job's own time limit starts now
    // (html-pool.js). Nothing the caller sent is read before this message.
    await loaded;
    parentPort.postMessage({ id: job.id, started: true });
    reply = { id: job.id, result: await runOp(job.op, job.payload) };
  } catch (e) {
    // statusCode rides back so a 400 stays a 400. An error without one is a
    // defect in here, not bad input, so it is a 500 and never billed.
    // `threw` names a built-in error thrown with no status, so a caller of a
    // pure-CPU tool can tell a field that would not coerce from a fault here
    // (src/caller-input-errors.js).
    reply = { id: job.id, error: String(e?.message || e), statusCode: e?.statusCode || 500, ...(e?.statusCode ? {} : { threw: e?.name }) };
  }
  try { parentPort.postMessage(reply); }
  catch (e) { parentPort.postMessage({ id: job.id, error: `HTML result could not be returned: ${e.message}`, statusCode: 500 }); }
});
