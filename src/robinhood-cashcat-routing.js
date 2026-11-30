// A CASHCAT payment on Robinhood Chain is verified and settled by our own
// relayer only (src/robinhood-relayer.js, its Permit2 path): the Robinhood
// routing facilitator client is wrapped so a requirement naming CASHCAT never
// reaches the listed facilitator, and every other payment (USDG) passes
// through unchanged. Installed only while the CASHCAT accept is on
// (src/cashcat-accept.js), after every other wrapper of that client, so it is
// the first to see the call.

import { isCashcatRequirement } from "./cashcat-accept.js";

const WRAPPED = Symbol.for("agent402.cashcatRouting");

/** Route CASHCAT verify and settle on `client` to `relayer`. Returns client. */
export function withCashcatRouting(client, relayer) {
  if (!client || !relayer || client[WRAPPED]) return client;
  const verify = typeof client.verify === "function" ? client.verify.bind(client) : null;
  const settle = typeof client.settle === "function" ? client.settle.bind(client) : null;
  if (verify) client.verify = (payload, requirements, ...rest) => (isCashcatRequirement(requirements) ? relayer.verify(payload, requirements) : verify(payload, requirements, ...rest));
  if (settle) client.settle = (payload, requirements, ...rest) => (isCashcatRequirement(requirements) ? relayer.settle(payload, requirements) : settle(payload, requirements, ...rest));
  client[WRAPPED] = true;
  return client;
}

/** The answer a settler other than our relayer gives a CASHCAT payment:
 *  nothing sent, nothing read. */
export const CASHCAT_OWN_RELAYER_ONLY = "cashcat_own_relayer_only";
function refusingClient(client) {
  const refusal = (requirements) => ({ success: false, errorReason: CASHCAT_OWN_RELAYER_ONLY, errorMessage: "CASHCAT payments are settled by our own relayer only", transaction: "", network: requirements?.network, nothingSent: true });
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "settle") return (payload, requirements, ...rest) => (isCashcatRequirement(requirements) ? refusal(requirements) : target.settle(payload, requirements, ...rest));
      if (prop === "verify") return (payload, requirements, ...rest) => (isCashcatRequirement(requirements) ? { isValid: false, invalidReason: CASHCAT_OWN_RELAYER_ONLY } : target.verify(payload, requirements, ...rest));
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
/**
 * A Robinhood settle fallback list in which only our own relayer (`own: true`)
 * may take a CASHCAT payment: every other entry (a listed fallback, a
 * multi-network facilitator) answers it nothing-sent without being asked, so
 * a CASHCAT payload never leaves this server for any settler but ours.
 */
export function guardCashcatFallbacks(list) {
  return (list || []).map((e) => (e && !e.own && e.client ? { ...e, client: refusingClient(e.client) } : e));
}
