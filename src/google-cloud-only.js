// Calls on a personal-use credits balance reach Google's Gemini models only
// through Google Cloud (src/credits.js buyerUseOf; the gate runs the request
// inside this scope, so every credits-paid path has it: a key sent by the
// buyer, an app connected at /mcp/credits, a job replayed to ourselves).
//
// Inside the scope every Gemini request names Google Cloud as its only
// provider, and one Google Cloud does not serve is refused, uncharged. It is
// never sent to another provider. Outside the scope every function here
// changes nothing.
import { AsyncLocalStorage } from "node:async_hooks";

export const GOOGLE_CLOUD_PROVIDER = "google-vertex";
const GEMINI_ID = /^~?(?:google\/)?gemini-/i;
const scope = new AsyncLocalStorage();

export const runGoogleCloudOnly = (fn) => scope.run(true, fn);
/** True inside the scope: named to a service that calls models for us. */
export const googleCloudScope = () => scope.getStore() === true;
/** True when `model` is a Gemini model and this call may use Google Cloud only. */
export const googleCloudOnly = (model) => scope.getStore() === true && GEMINI_ID.test(String(model || ""));

/** `body` as it may be sent: a Gemini request held to Google Cloud, any other as it is. */
export function heldToGoogleCloud(body) {
  if (!googleCloudOnly(body?.model)) return body;
  const { order: _order, ignore: _ignore, only, ...rest } = body.provider || {};
  const own = (Array.isArray(only) ? only : []).filter((p) => String(p).split("/")[0] === GOOGLE_CLOUD_PROVIDER);
  return { ...body, provider: { ...rest, only: own.length ? own : [GOOGLE_CLOUD_PROVIDER] } };
}

/** The refusal of a Gemini call Google Cloud cannot serve. 503: a chain that
 *  has another company's model moves on to it; else the buyer reads this. */
export function googleCloudRefusal(model) {
  return Object.assign(new Error(`${String(model).slice(0, 80)} is not available for this request on personal-use credits, which reach Gemini models only through Google Cloud. Choose another model.`), { statusCode: 503, googleCloudOnly: true });
}
/** Throws for a Gemini model Google Cloud does not serve at all. */
export function refuseOffGoogleCloud(model) {
  if (googleCloudOnly(model)) throw googleCloudRefusal(model);
}
