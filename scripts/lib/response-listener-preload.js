// Test preload for scripts/test-response-listeners.js: records, per request
// path, the most "finish" and "close" listeners one ServerResponse held at
// once, and every MaxListenersExceededWarning the process emits, into the JSON
// file named by RESPONSE_LISTENER_REPORT (rewritten on every new high and every
// warning, so the test reads it while the server runs).
//
//   node --import ./scripts/lib/response-listener-preload.js src/server.js
import { ServerResponse } from "node:http";
import { writeFileSync } from "node:fs";

const OUT = process.env.RESPONSE_LISTENER_REPORT;
const report = { max: {}, warnings: [] };
const flush = () => { if (OUT) { try { writeFileSync(OUT, JSON.stringify(report)); } catch { /* the test reports a missing file */ } } };
const keyOf = (res) => `${res.req?.method || "?"} ${String(res.req?.originalUrl || res.req?.url || "?").split("?")[0]}`;

for (const m of ["on", "addListener", "prependListener"]) {
  const orig = ServerResponse.prototype[m];
  ServerResponse.prototype[m] = function countedListener(event, fn) {
    const out = orig.call(this, event, fn);
    if (event === "finish" || event === "close") {
      const n = this.listenerCount(event);
      const k = `${event} ${keyOf(this)}`;
      if (n > (report.max[k] || 0)) { report.max[k] = n; flush(); }
    }
    return out;
  };
}
process.on("warning", (w) => {
  if (w?.name !== "MaxListenersExceededWarning") return;
  report.warnings.push(String(w.message).slice(0, 200));
  flush();
});
flush();
