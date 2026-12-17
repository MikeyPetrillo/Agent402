// Which paid routes can run past the hosted connector's blocking wait, and how
// each one is kept from settling an answer the connector already dropped.
//
// The connector waits PAID_LOOPBACK_TIMEOUT_MS (src/mcp-paid-wait.js) for a
// blocking paid call. A route still running then is cut off from the
// connector, but its run goes on: x402 settles a final 200 after the handler,
// so the buyer can be charged for an answer nobody receives. A route that holds
// a hang-up ticket is forgiven that charge while the ticket budget lasts; a
// route whose effect outlives the answer (src/lasting-effect-slugs.js) never
// takes one. Every such route is therefore one of:
//
//   - a LONG CALL (isLongConnectorCall): its run budget is past the wait, so the
//     connector never runs it blocking (an MCP task, a credits job, or the HTTP
//     route with Prefer: respond-async);
//   - WINDOW BOUND: its handler ends every wait that can pass the connector's
//     wait by the run's presented window (the connector's deadline rides on the
//     replay, src/mcp-loopback.js MCP_DEADLINE_HEADER, and is presented through
//     presentRunWindow; the handler reads it through evmCredentialBudgetMs,
//     evmCredentialSettleableMs or the run's ceiling, ceilingLeftMs), so the call
//     ends uncharged instead (WINDOW_BOUND names the module that reads it);
//   - SHORT: its own run limit (RUN_LIMIT_SECONDS, from the module named beside
//     it) is inside the wait.
//
// scripts/test-connector-run-limits.js holds every lasting-effect route and
// every route with a run budget past the wait to one of the three, and checks
// each named module still reads the window. A new route that can run longer
// joins one of the lists in the same change.
import { PAID_LOOPBACK_TIMEOUT_MS } from "./mcp-paid-wait.js";

/** Routes whose handler ends its long waits by the run's presented window,
 *  each with the module that reads it. */
export const WINDOW_BOUND = Object.freeze({
  "route-execute": "src/tools/route-execute.js",
  "route-execute-plus": "src/tools/route-execute.js",
  "route-execute-mid": "src/tools/route-execute.js",
  "route-execute-max": "src/tools/route-execute.js",
  "route-execute-pro": "src/tools/route-execute.js",
  "seller-payability": "src/tools/seller-payability-kit.js",
  "flight-search": "src/tools/flights-kit.js",
  "flight-status": "src/tools/flights-kit.js",
  "browser-session": "src/tools/browser-session-kit.js",
  "attest": "src/tools/attest-kit.js",
  "v1-images-fast": "src/tools/llm-images-fast-kit.js",
  "v1-images-pro": "src/tools/llm-images-fast-kit.js",
  "v1-images-edit": "src/tools/llm-images-fast-kit.js",
  "v1-images-edit-pro": "src/tools/llm-images-fast-kit.js",
  // Budgeted handlers (underBudget): every upstream read ends by the run's
  // ceiling, which the dispatcher sets from the presented window.
  "tts": "src/tools/tts-kit.js",
  "tts-hd": "src/tools/tts-kit.js",
  "dub": "src/tools/dub-kit.js",
  // A decision's depth budget (at most 26 s) plus the service call's margin,
  // shortened to the run's ceiling.
  "decide": "src/tools/decide-kit.js",
});

/** Own run limits (seconds) of the routes that are neither long calls nor
 *  window bound (every lasting-effect route, and each route another table
 *  names a run past the wait for), each inside the connector's wait. */
export const RUN_LIMIT_SECONDS = Object.freeze({
  // The crawler's own totals (src/tools/crawl-kit.js CONFIG.CRAWL_TOTAL_MS 25 s, MAP_TOTAL_MS 15 s).
  "site-crawl": 25, "site-map": 15,

  // The memory family: one write or read of the memory store, bounded by the store's own timeouts.
  "memory-write": 10, "memory-incr": 10, "memory-cas": 10, "memory-grant": 10, "memory-revoke": 10, "memory-remember": 10, "memory-forget": 10,
  // A feedback record (src/tools/feedback-kit.js).
  "feedback": 10,
  // A registration kept in a state document (src/tools/price-webhook-kit.js, src/tools/coin-alert-kit.js).
  "price-webhook": 10, "coin-alert": 10,
  // One policy-finder run (src/tools/policy-finder-kit.js RUN.TOTAL_MS 18 s) plus the write.
  "policy-alert": 25,
  // A form inbox registration (src/tools/form-inbox-kit.js).
  "form-inbox": 10,
  // One faucet request (src/tools/cdp-kit.js CDP_READ_MS 15 s).
  "testnet-fund": 20,
});

/** The connector's blocking wait in seconds. */
export const CONNECTOR_WAIT_SECONDS = PAID_LOOPBACK_TIMEOUT_MS / 1000;
