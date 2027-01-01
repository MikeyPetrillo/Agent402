// The Idempotency-Key replay cache's per-answer ceilings. Read by the cache
// itself (src/idempotency.js, src/idempotency-large.js) and by the pages that
// state the bound (src/pages.js, src/how-to-pay.js, src/guides.js, src/seo.js,
// src/front-door.js and the pages that import the words below), so a page cannot promise a replay the cache refuses.
//
// An answer up to IDEM_INLINE_MAX_BYTES is held in memory and in Redis (every
// container reads it); a larger one, up to IDEM_MAX_BODY_BYTES, is kept by
// reference in a private file on the serving container's disk
// (src/idempotency-large.js) and, only where a bucket of its own is
// configured, as an encrypted copy there that another container reads back
// (src/idempotency-durable.js). IDEM_MAX_BODY_BYTES is sized at or above the
// largest JSON answer a route can produce (a 4096-pixel image or a video clip
// as base64); scripts/test-idempotency-large.js holds each route's maximum to it.
export const IDEM_INLINE_MAX_BYTES = 1024 * 1024;
export const IDEM_MAX_BODY_BYTES = 96 * 1024 * 1024;

/** "96 MB" for the prose. */
export const IDEM_MAX_BODY_LABEL = `${IDEM_MAX_BODY_BYTES / (1024 * 1024)} MB`;

/** Who gets the first answer back when a call is repeated with the same
 *  Idempotency-Key, route and body (src/idempotency.js, THE SAME CALL UNDER A
 *  FRESH PAYMENT). One wording for every page: plain text, no markup. */
export const KEYED_REPLAY_WHO = "with the same credits key, the same signed payment or the same proof-of-work solve, or from the same wallet over x402 exact on Base or another EVM chain, even when the wallet signs again";
/** The same rule in the few words a tool page has room for: the buyers who
 *  always get the replay, and where each rail's own rule is stated.
 *  `credits`: whether credits pay the route. */
export const keyedReplayShort = (pow = true, credits = true) => (credits ? `credits key${pow ? ", signed payment or proof-of-work solve" : " or signed payment"}` : `signed payment${pow ? " or proof-of-work solve" : ""}`);
export const KEYED_REPLAY_RULES_LABEL = "new-payment rule";
export const KEYED_REPLAY_RULES_PATH = "/guides/buying-at-volume#retries-without-paying-twice";
export const KEYED_REPLAY_ELSE = "On other rails, and with a contract wallet or a Permit2 payment, a new payment is a new charge: resend the exact same signed payment. To buy a fresh answer to the same input, send a new key. A tool call to the hosted connector does not read this header: put a key of its own in that call's _meta[\"org.agent402/idempotency-key\"].";

/** What a wallet-paid 200 says when its answer is kept under the payment
 *  itself (no Idempotency-Key and no payment identifier came with it): the
 *  header src/idempotency.js sets on that answer and on its replay, and the
 *  one sentence the pages and the OpenAPI document say about it. These three values are the only places it lives. */
export const KEPT_ANSWER_HEADER = "X-Agent402-Kept-Answer";
export const KEPT_ANSWER_VALUE = "same-payment";
export const KEPT_ANSWER_SENTENCE = "The JSON answer to a call paid with a signed EVM payment may be kept for up to 10 minutes. The details of a settled payment may be public on its network, and anyone who sends the same payment again with the same input can get the kept answer. If the call was sent with an Idempotency-Key, sending the payment again without that key does not get the kept answer.";
