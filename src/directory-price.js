// What a directory connector tool's call costs, for the two places that say
// it: the connector's listing (src/mcp-http.js) and its documentation page
// (src/claude-directory-page.js). One rule, so they never disagree.
import { offersUpto } from "./payments.js";
import { meterEnabled } from "./gateway-meter.js";

/** Whether a call is listed "up to" its price: a route that settles what the
 *  call used (the media meter's routes, such as audio.transcribe, debited by
 *  the audio's length) while the operator meters credits by use
 *  (GATEWAY_METERED_BILLING=on, meterEnabled). Otherwise a credits debit takes
 *  the listed price. A quoted price range is worded by its own floor. */
export function directoryChargedByUse(def) {
  const q = def?.quoteRange;
  return offersUpto(def) && meterEnabled() && !(q && Number(q.maxUsd) > Number(q.minUsd));
}
