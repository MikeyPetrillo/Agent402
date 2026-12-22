// Preload (node --import): prints one ROUTEQ line per route query the server
// starts, through x402-index's own offload hook, then lets the real query run.
// Read by scripts/test-find-scope-wish-reads.js.
import { _setRouterOffload } from "../../src/x402-index.js";
_setRouterOffload(async (args, opts) => {
  const row = { q: String(args?.query || "").slice(0, 80), onBusy: typeof opts?.onBusy === "function", signal: !!opts?.signal };
  process.stdout.write(`ROUTEQ ${JSON.stringify(row)}\n`);
  return null;
});
