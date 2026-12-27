// Why a paywall probe did not read a 402, in a fixed vocabulary
// (src/x402-index.js paywallWithReason gives every verdict other than a 402
// one of these codes as `reason`; the two probe_* codes are the no-verdict
// readings, never a failure). A module of its own, with no imports, so the
// seller glossary (src/seller-status-words.js) reads the same sentences the
// index serves without loading the index.
export const PAYWALL_REASONS = Object.freeze({
  answered_free: "the paid route answered 2xx to an unpaid request, so it is not paywalled",
  auth_required: "the paid route answered 401 or 403: it asks for an account credential, not a payment",
  redirected: "the paid route answered a redirect instead of a 402",
  client_error: "the paid route answered a 4xx other than 402",
  server_error: "the paid route answered a 5xx",
  probe_malformed: "our unpaid probe was not a well-formed request for this route; no verdict",
  probe_incomplete: "our unpaid probe did not complete; no verdict",
});
