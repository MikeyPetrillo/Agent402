// Preload for a server under test: the A2A endpoint's paid calls fail where the
// parent says. The server's own code runs; four seams are opened as it loads:
// the http-check handler, the endpoint's loopback, a finished task's write and
// the state database. The parent sets the faults over the IPC channel:
//   child.send({ faults: { handlerMs: 1900 } })  -> { faults: "set" }
// and is told each paid route's own answer as it arrives: { reply: { status, charged } }.
//   handlerMs / status   the tool takes that long, or answers that status
//   lost                 the route answered, and its reply never arrives
//   unreadable           the route's answer throws as it is read
//   slowReply            ms before the route's reply arrives
//   putThrows            a finished task's write throws
//   dbDown               the state database refuses everything, at once ("now"),
//                        from the tool's answer on, before a debit ("handler"),
//                        or from the paid route's reply on ("reply")
//   clockMs              the server's clock (Date.now) reads that much later
// Used by scripts/lib/a2a-money-paths.js with bootServer({ ipc: true }).
import { registerHooks } from "node:module";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tell = (m) => { try { process.send?.(m); } catch { /* the parent is gone */ } };
let f = {}, down = false;
const realNow = Date.now;
Date.now = () => realNow() + (f.clockMs || 0);
globalThis.__a2aFaults = {
  async handler(tool, input, req) {
    if (tool.slug !== "http-check") return tool.handler(input, req);
    if (f.handlerMs) await sleep(f.handlerMs);
    if (f.dbDown === "handler") down = true;
    if (f.status) throw Object.assign(new Error("the source is down"), { statusCode: f.status });
    return { url: input.url, title: `read ${input.url}`, content: "text" };
  },
  loopback: (real) => async (o) => {
    const r = await real(o);
    const paid = Boolean(o.paymentSignature || o.credentialHeader);
    if (!paid) return r;
    tell({ reply: { status: r.status, charged: r.json?.charged ?? null } });
    if (f.dbDown === "reply") down = true;
    if (f.slowReply) await sleep(f.slowReply);
    if (f.lost) throw new TypeError("fetch failed");
    if (f.unreadable) return { ...r, headers: { get() { throw new Error("unreadable"); } } };
    return r;
  },
  put(rec) { if (f.putThrows && !/WORKING|INPUT_REQUIRED/.test(rec.state)) throw new Error("write failed"); },
  db() { if (down) throw Object.assign(new Error("Connection terminated unexpectedly"), { code: "ECONNRESET" }); },
};
const SEAMS = {
  "/src/server.js": [
    ["const runHandler = () => withRunWindowCeiling(req, () => tool.handler(input, req));", "const runHandler = () => withRunWindowCeiling(req, () => globalThis.__a2aFaults.handler(tool, input, req));"],
    ["loopback: createMcpMppLoopback({ port: () => loopbackPort }),\n  onServed: mcpMountOpts.onServed, onPaidCutoff", "loopback: globalThis.__a2aFaults.loopback(createMcpMppLoopback({ port: () => loopbackPort })),\n  onServed: mcpMountOpts.onServed, onPaidCutoff"],
  ],
  "/src/a2a-store.js": [["  async function put(rec, { who = \"-\", paid = false } = {}) {\n", "  async function put(rec, { who = \"-\", paid = false } = {}) {\n    globalThis.__a2aFaults.put(rec);\n"]],
  "/src/state-db.js": [["export async function stateDb() {\n", "export async function stateDb() {\n  globalThis.__a2aFaults.db();\n"]],
};
registerHooks({
  load(url, context, next) {
    const out = next(url, context);
    const seam = Object.keys(SEAMS).find((p) => url.split("?")[0].endsWith(p));
    if (!seam || out.source == null) return out;
    let src = String(typeof out.source === "string" ? out.source : Buffer.from(out.source));
    for (const [from, to] of SEAMS[seam]) {
      if (src.split(from).length !== 2) throw new Error(`a2a-fault-preload: ${seam} no longer holds ${JSON.stringify(from.slice(0, 60))} once`);
      src = src.replace(from, () => to);
    }
    return { ...out, source: src };
  },
});
if (typeof process.send === "function") {
  process.on("message", (m) => { if (!m?.faults) return; f = m.faults; down = f.dbDown === "now"; process.send({ faults: "set" }); });
  process.channel?.unref?.();
}
