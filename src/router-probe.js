// The router's unpaid opening request to a POST seller it may buy from
// (src/server.js resolveExternalSeller), and which body it carries.
//
// `{}` first, as always. A seller that checks its input before it asks for
// payment answers that with a 400, 415 or 422 and never shows its 402, so it
// was passed over on every purchase: it alone is asked once more, with the
// example body it publishes itself (routerProbeExample in src/x402-index.js).
// Every other answer stands, so a seller `{}` reaches is asked exactly as
// before. Two requests at most, the second on the shorter timeout; the example
// is looked up only when it is needed.
//
// The caller's own input is never sent here: a POST seller receives it only
// from the payer, once chosen. Nothing read here is a price to pay either:
// payX402 sends the caller's real body, and checks and signs the 402 that
// answers it (test-router-probe-example).
import { boundedProbeExample } from "./probe-example.js";

export const OPENING_TIMEOUT_MS = 6000;
export const SECOND_OPENING_TIMEOUT_MS = 3000;
const REFUSES_INPUT = new Set([400, 415, 422]);

/** An example as a body to send (bounded again here), or null. */
export function openingExample(text) {
  if (typeof text !== "string") return null;
  try { const own = boundedProbeExample(JSON.parse(text)); return own && own !== "{}" ? own : null; } catch { return null; }
}

/**
 * @param {{ ask: (body: string, timeoutMs: number) => Promise<Response>, example?: () => (string|null|Promise<string|null>) }} ctx
 * @returns {Promise<Response>} the 402, or the last answer given
 */
export async function openAtSeller({ ask, example = () => null }) {
  const res = await ask("{}", OPENING_TIMEOUT_MS);
  if (!REFUSES_INPUT.has(Number(res?.status))) return res;
  let own = null;
  try { own = openingExample(await example()); } catch { /* none held */ }
  if (!own) return res;
  try { await res.body?.cancel(); } catch { /* already read or closed */ }
  return ask(own, SECOND_OPENING_TIMEOUT_MS);
}
