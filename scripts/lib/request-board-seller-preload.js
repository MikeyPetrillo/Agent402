// Preload for scripts/test-request-board-router.js: every outbound request the
// server makes is recorded and answered here, so nothing leaves the machine.
//   - a host under `.example` resolves to a public address (the address guard
//     passes); its owner-proof file answers the digest BOARD_TEST_PROOFS names
//     for that host (a JSON object, host -> 64 hex), and any other path there
//     answers a 402 with an empty body: a seller that takes no payment and
//     delivers nothing;
//   - any other host that is not this machine answers 503.
// The parent reads the record over IPC: child.send({ outbound: "read", id }).
import { stubGuardResolver } from "./guard-resolver-stub.js";

const requests = [];
let proofs = {};
try { proofs = JSON.parse(process.env.BOARD_TEST_PROOFS || "{}"); } catch { proofs = {}; }
const local = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";
stubGuardResolver((host, family) => (/\.example$/.test(host) ? (family === 4 ? ["93.184.216.34"] : []) : undefined));
const real = globalThis.fetch;
globalThis.fetch = async function boardTestFetch(input, init = {}) {
  let u;
  try { u = new URL(typeof input === "string" ? input : input?.url ?? String(input)); } catch { return real.call(this, input, init); }
  if (local(u.hostname)) return real.call(this, input, init);
  requests.push({ host: u.hostname, path: u.pathname, method: String(init?.method || "GET").toUpperCase() });
  if (/\.example$/.test(u.hostname)) {
    if (u.pathname === "/.well-known/agent402-owner" && proofs[u.hostname]) return new Response(JSON.stringify({ reputationProof: proofs[u.hostname] }), { status: 200, headers: { "content-type": "application/json" } });
    return new Response("{}", { status: 402, headers: { "content-type": "application/json" } });
  }
  return new Response(JSON.stringify({ error: "offline" }), { status: 503, headers: { "content-type": "application/json" } });
};
if (typeof process.send === "function") {
  process.on("message", (m) => { if (m && typeof m === "object" && m.outbound === "read") process.send({ outbound: "record", id: m.id, requests: requests.slice() }); });
  process.channel?.unref?.();
}
