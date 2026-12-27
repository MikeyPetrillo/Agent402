// Two ways to a first answer that need no x402 client, in the words every
// surface that explains payment uses: the free trial on a proof-of-work tool,
// and a prepaid credits key.
//
// THE TRIAL. `?trial=1` on a proof-of-work tool's URL runs the call with no
// payment and no puzzle (src/server.js, the gate beside the proof-of-work
// one). It exists only on those tools: the gate sits where a route's
// proof-of-work slug is known, so a tool that reaches the network, a key or a
// model never takes it. Two counts, both read here: per caller and tool, and
// per caller across tools; a call the tool fails gives its count back. The
// figures are the gate's own, so a page cannot state one the gate does not
// hold. Never named on a /ref route (CLAUDE.md).
//
// THE CREDITS KEY. One header pays, with nothing to sign. The key is bought
// by card in a browser, and the page needs JavaScript, so an agent cannot buy
// one itself: each surface says so beside the header. A surface offers it
// only while credits are on sale (creditsSalesEnabled, read by the caller).
export const TRIAL_PER_TOOL_HOUR = Math.max(1, Number(process.env.TRIAL_PER_TOOL_PER_HOUR) || 1);
export const TRIAL_IP_MIN = Math.max(1, Number(process.env.TRIAL_PER_IP_PER_MIN) || 3);
export const TRIAL_IP_HOUR = Math.max(1, Number(process.env.TRIAL_PER_IP_PER_HOUR) || 10);
/** The X-Trial-Limits header's value (the 402 body names the trial's URL alone). */
export const TRIAL_LIMITS_LABEL = `${TRIAL_PER_TOOL_HOUR} per tool per hour, ${TRIAL_IP_HOUR} per hour per client`;
/** What a caller appends to a proof-of-work tool's URL. */
export const TRIAL_QUERY = "?trial=1";

const calls = (n) => `${n.toLocaleString("en-US")} call${n === 1 ? "" : "s"}`;
/** The limits in a sentence's words: "1 call per tool an hour and 10 calls an hour from one address". */
export const TRIAL_LIMITS_WORDS = `${calls(TRIAL_PER_TOOL_HOUR)} per tool an hour and ${calls(TRIAL_IP_HOUR)} an hour from one address`;
/** The trial in one sentence. `code` wraps a literal for the surface (markdown ticks, an HTML <code>). */
export function trialSentence({ code = (s) => s } = {}) {
  return `For a first look, a proof-of-work tool also runs with no payment and no puzzle when its URL carries ${code(TRIAL_QUERY)}: ${TRIAL_LIMITS_WORDS}. Its 402 names that URL in ${code("X-Trial-Available")} and in ${code("payment.noWallet.trial")} while a trial is left.`;
}

/** The header a prepaid credits key is sent in. */
export const CREDITS_HEADER = "Authorization: Bearer a402_<key>";
/** Who buys a credits key, and how. */
export const CREDITS_BUYER_SENTENCE = "A person buys the key by card in a browser (the page needs JavaScript), so an agent with no person present cannot buy one itself: it asks its operator to buy credits and provide the key.";
/** The same, in the few words a 402 body has room for, with where: a person
 *  reading the 402 in a terminal needs the address, an agent whom to ask. */
export const creditsBuyerNote = (origin) => `A person buys it by card at ${String(origin || "").replace(/\/$/, "")}/credits; an agent, ask your operator.`;
/** The no-SDK path in one sentence. */
export function creditsNoSdkSentence({ code = (s) => s } = {}) {
  return `With no x402 client and nothing to sign, a prepaid credits key pays in one header: ${code(CREDITS_HEADER)}.`;
}
