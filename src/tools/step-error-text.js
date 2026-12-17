// The text of a failed step's error inside an answer that is delivered (a
// skill pack's steps, a decide run's attempts): such an answer never crosses
// the route's own error boundary, so the same scrub is applied here. Secrets
// are taken out of every message; a fault of the server (a 5xx) is then
// answered as a tool's own route answers it (faultAnswerText: a fixed text
// when the message holds internal detail); a 4xx is the caller's to fix and
// keeps its words. The charge sentence is taken out: the run may be charged.
import { withoutChargeClaim } from "../not-charged.js";
import { redactSecrets, faultAnswerText } from "./redact.js";

export function stepErrorText(message, statusCode) {
  const text = String(redactSecrets(String(withoutChargeClaim(message) ?? "")));
  return Number(statusCode) >= 500 ? faultAnswerText(text) : text;
}
