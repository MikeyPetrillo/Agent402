// What Agent402 is, in one sentence, and the category line the home page sets
// as its h1. Every first-contact surface reads the sentence from here (the
// home hero, /llms.txt, the hosted MCP instructions, server description and
// server.describe), and the surfaces that cannot import it (the README, the
// stdio MCP package, the package READMEs and descriptions) carry it verbatim:
// scripts/test-positioning.js fails when any of them drifts.
//
// Two clauses follow switches where a surface reads them: the wires follow the
// MPP switch, so a server without MPP never offers it, and the signed-receipt
// clause follows receiptsServed() (src/receipt-signing.js), so a server with
// no signing key loaded never promises one (and says "paid calls" rather than
// "every paid call"). The published sentence is the one with both wires and
// the receipt clause, scoped to what is signed (src/receipt-signing.js): a
// settled paid 200 (no failed call, charged-first failures included, and no
// free or trial answer) on a direct route. A /ref/ copy is never signed
// (src/server.js receiptFieldsOf: a tool bought through a referral link is
// that network's sale). A streamed answer that can carry no receipt (neither
// an event stream nor sent with TE: trailers) is still signed: the receipt is
// kept for GET /api/receipt/<token> (src/receipt-store.js), and the
// answer's X-Agent402-Receipt-Url header names it.
//
// The catalog's size is a supporting line, never the lead: SUPPORT_LINE.

/** The home page h1: the category, in the words a stranger uses, and the
 *  wires it runs on (MPP follows the MPP switch, as in the lead sentence). */
export function categoryLine({ mpp = true } = {}) {
  return `Payments and trust for AI agents, over ${mpp ? "x402 and MPP" : "x402"}.`;
}

/** The published category line (both wires). */
export const CATEGORY_LINE = categoryLine();

/** The lead sentence, with the wires this server offers and, when it signs
 *  them, the receipt clause. */
export function leadSentence({ mpp = true, receipts = true } = {}) {
  const wires = mpp ? "x402 and MPP" : "x402";
  return receipts
    ? `Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402, across ${wires}, with signed receipts on successful direct calls.`
    : `Agent402 is the payment and trust layer for agentic commerce: agents find, pay for and verify paid calls to Agent402 across ${wires}.`;
}

/** The published lead sentence (both wires, receipts on). */
export const LEAD_SENTENCE = leadSentence();

/** The catalog, as a supporting line: evergreen count, never an exact one. */
export const SUPPORT_LINE = "500+ ready tools on the same rails.";

/** What Agent402 does for a person, before any payment word: the first line
 *  /start shows a newcomer (the home hero opens with FOR_YOU_SHORT) (scripts/test-home-page.js and
 *  scripts/test-start-page.js hold both to it). No wire, coin, chain or
 *  protocol name: those appear where someone pays or picks a rail. The tasks
 *  named are /recipes cards (src/recipes-page.js), so each is one a person
 *  can try from there. */
export const FOR_YOU_LINE = "Add Agent402 to your AI app, and it can research a topic, summarize a page, make an image and more for you. Many tools are free; the rest are paid per call.";
/** Where a newcomer starts: the /start section that walks the first call. */
export const NEW_HERE_HREF = "/start#new-here";
export const NEW_HERE_LABEL = "New here?";
/** The home hero's form of it, inside the hero's word budget
 *  (scripts/test-hub-page-words.js): /start carries the full line. */
export const FOR_YOU_SHORT = "Tools your AI app uses for you.";
