// What Agent402 is, in one sentence (the payment-and-trust line), and the
// owner's three-sentence lead below it, which the home page, /start, /pricing
// and the tool pages read. The machine surfaces read the sentence from here
// (/llms.txt, the hosted MCP instructions, server description and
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
//
// The owner's three-sentence lead (LEAD_SENTENCES) is what a person reads
// first: what the AI can do with Agent402, that each answer is read when asked,
// and how a call is paid. The third sentence offers card only while credits are
// on sale (creditsSalesEnabled), and a surface names the connector sign-in only
// while that is on too (creditsConnectorOn): leadForSurface() returns the
// wording for the switches a surface passes, or this boot's. The home page sets
// LEAD_H1 as its h1 and LEAD_TITLE as its title; leadSentence() above stays the
// payment-and-trust line the machine surfaces carry.
import { creditsSalesEnabled, creditsConnectorOn } from "./credits-sales.js";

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

/** The lead's first sentence: what Agent402 lets an AI do. */
export const LEAD_WHAT = "Your AI can read about the world. Agent402 lets it act on it: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time.";
/** The lead's second sentence: live data is read when asked (scoped: a pure-CPU tool reads no source). */
export const LEAD_FRESH = "Live data is read from the source when you ask, with the time it was read, not a cached search snippet.";

/** The third sentence: how a call is paid. Card is named only while credits are
 *  on sale (`cards`); MPP only while it is offered (`mpp`). */
export function payLine({ cards = creditsSalesEnabled(), mpp = true } = {}) {
  const wires = mpp ? "x402 and MPP" : "x402";
  return cards ? `Pay per call by card, or from a wallet over ${wires}.` : `Pay per call from a wallet over ${wires}.`;
}
/** The published third sentence (card on sale, both wires). */
export const LEAD_PAY = payLine({ cards: true, mpp: true });
/** The third sentence when credits are not on sale. */
export const LEAD_PAY_WALLET = payLine({ cards: false, mpp: true });

/** The approved lead, in order, as published (card on sale, both wires). */
export const LEAD_SENTENCES = Object.freeze([LEAD_WHAT, LEAD_FRESH, LEAD_PAY]);

/** The home h1: the first sentence's opening, up to its colon. */
export const LEAD_H1 = LEAD_WHAT.slice(0, LEAD_WHAT.indexOf(":")) + ".";
/** The rest of the first sentence, after the h1, as its own sentence. */
export const LEAD_ACTIONS_LINE = (() => { const rest = LEAD_WHAT.slice(LEAD_WHAT.indexOf(":") + 1).trim(); return rest.charAt(0).toUpperCase() + rest.slice(1); })();
/** The home title (60 characters or fewer), from the same words. */
export const LEAD_TITLE = "Agent402: let your AI act on the world, one call at a time";

/** The actions the first sentence names, each with the tool page it links to
 *  (a phrase whose tool this boot does not list stays plain text). */
export const LEAD_ACTION_LINKS = Object.freeze([
  { phrase: "Open a live page", slug: "render" },
  { phrase: "today's rates", slug: "treasury-yield-curve" },
  { phrase: "market data", slug: "perp-funding" },
  { phrase: "decode a barcode", slug: "barcode-decode" },
  { phrase: "an image", slug: "v1-images-fast" },
  { phrase: "a voice clip", slug: "tts" },
]);

/** The connector sign-in, named only while creditsConnectorOn(). */
export const CONNECTOR_SIGN_IN_LINE = "Buy credits, then add the connector to your AI app and sign in with the same email.";

/** The two front-door labels a first screen shows (the card one only while credits are on sale). */
export const PAY_BY_CARD_DOOR = "Pay by card";
export const PAY_FROM_WALLET_DOOR = "Pay from a wallet";

/** Where a page's first screen ends, for scripts/test-front-door-card-path.js:
 *  everything inside <main> before this marker is the first screen. */
export const FOLD_MARKER = "<!--a402:fold-->";

/**
 * The lead for one surface, read from the switches that sell card and the
 * connector sign-in (this boot's, unless a caller passes them).
 * Returns { sentences, text, pay, card, connector, connectorLine }: `card` and
 * `connector` say what the wording offers, and `connectorLine` is "" unless the
 * sign-in is on.
 */
export function leadForSurface({ cards = creditsSalesEnabled(), connector = creditsConnectorOn(), mpp = true } = {}) {
  const card = Boolean(cards);
  const signIn = card && Boolean(connector);
  const pay = payLine({ cards: card, mpp });
  const sentences = [LEAD_WHAT, LEAD_FRESH, pay];
  return { sentences, text: sentences.join(" "), pay, card, connector: signIn, connectorLine: signIn ? CONNECTOR_SIGN_IN_LINE : "" };
}
