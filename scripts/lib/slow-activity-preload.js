// Test-only preload: the chain activity read is answered here, slowly, so a
// booted server holds each ?seller= view build open as long as a test needs.
// Every POST to an *.g.alchemy.com host (the keyed activity lane, reached with
// a stub ALCHEMY_API_KEY) answers an empty JSON-RPC result after
// SLOW_ACTIVITY_MS (default 1500); any other non-loopback fetch is refused as
// "fetch failed", so the boot stays offline and spends nothing. Each answered
// read prints one "[slow-activity] read" line.
//
// With no SLOW_ACTIVITY_STUB=1 this preload refuses to load.
//   node --import ./scripts/lib/slow-activity-preload.js src/server.js
// Used by scripts/test-chain-seller-view-memo.js.
if (process.env.SLOW_ACTIVITY_STUB !== "1") throw new Error("slow-activity-preload: SLOW_ACTIVITY_STUB is not 1");
const realFetch = globalThis.fetch;
const DELAY_MS = Number(process.env.SLOW_ACTIVITY_MS) || 1500;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
globalThis.fetch = async (input, init) => {
  const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
  if (LOOPBACK.has(url.hostname)) return realFetch(input, init);
  if (url.hostname.endsWith(".g.alchemy.com")) {
    let id = 1;
    try { id = JSON.parse(String(init?.body || "{}")).id ?? 1; } catch { /* default id */ }
    await new Promise((r) => setTimeout(r, DELAY_MS));
    process.stderr.write("[slow-activity] read\n");
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: { transfers: [] } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  throw new TypeError("fetch failed");
};
