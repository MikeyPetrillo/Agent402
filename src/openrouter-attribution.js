// App attribution for every OpenRouter request we make. OpenRouter files a
// call under the app named in X-Title; a request without these headers still
// works but lands in the activity export (and the logs page) with no app
// name, where no margin review can place it. Its own module so the decide
// service can send it without loading the model gateway.
// scripts/test-openrouter-attribution.js checks every call site in src/ and
// services/.
// A server that runs this code for itself sends its own address and name, so
// its calls are never filed under the hosted app.
import { operatorIdentity } from "./operator-identity.js";

const HOSTED = "Agent402.Tools x402 gateway";
/** The app address and name for this server; the hosted one when BASE_URL is unset (the decide service). */
export function attributionFor(env = process.env) {
  const base = String(env.BASE_URL || "").trim();
  const who = base ? operatorIdentity(base, env) : null;
  if (!who || who.hosted) return { url: "https://agent402.tools", title: HOSTED };
  let u = null;
  try { u = new URL(base); } catch { /* a bad address names nobody */ }
  // A header value holds plain ASCII only.
  const name = String(who.siteName || "").replace(/[^\x20-\x7e]/g, "").trim().slice(0, 80);
  return { url: u ? u.origin : "http://localhost", title: name || u?.host || "self-hosted x402 server" };
}
const app = attributionFor();
export const OPENROUTER_ATTRIBUTION = Object.freeze({
  "HTTP-Referer": app.url,
  "X-Title": app.title,
  "X-OpenRouter-Title": app.title,
  "X-OpenRouter-Categories": "personal-agent,api",
});
