// The agent-facing front door's lead: what the service lets an AI do, that
// each answer is read from its source when asked, and how a call is paid. The
// first two sentences are the owner's lead, word for word; the third follows
// the switch that sells credits (creditsSalesEnabled), so a server that sells
// none never offers a card. The machine surfaces read it from here: /llms.txt
// and /llms-full.txt, /openapi.json's info.description, and the hosted MCP
// connector's server.describe and payment.info (scripts/test-front-door-copy.js).
//
// How a client with no wallet pays by card (cardPaySentence) names the
// connector sign-in first while it is on (creditsConnectorOn: credits on sale
// AND the sign-in switch), the card checkout while only credits are on sale,
// and nothing while credits are off: the wallet wording then stands alone.
import { creditsSalesEnabled, creditsConnectorOn, CREDITS_CONNECTOR_PATH } from "./credits-sales.js";

/** Sentence 1: what Agent402 lets an AI do. */
export const LEAD_ACT = "Your AI can read about the world. Agent402 lets it act on it: open a live page, pull today's rates and market data, decode a barcode, or make an image or a voice clip, one call at a time.";
/** Sentence 2: how an answer is read. */
export const LEAD_FRESH = "Every answer is read from the source when you ask, with the time it was read, not a cached search snippet.";

/** Sentence 3: how a call is paid. The card only while credits are on sale;
 *  the wires follow the MPP switch where a surface reads it. */
export function payLine({ card = creditsSalesEnabled(), mpp = true } = {}) {
  const wires = mpp ? "x402 and MPP" : "x402";
  return card ? `Pay per call by card, or from a wallet over ${wires}.` : `Pay per call from a wallet over ${wires}.`;
}

/** The three sentences, as one paragraph. */
export function frontDoorLead({ card = creditsSalesEnabled(), mpp = true } = {}) {
  return `${LEAD_ACT} ${LEAD_FRESH} ${payLine({ card, mpp })}`;
}

/** How a client with no wallet pays by card, or "" while credits are not on
 *  sale. The connector sign-in comes first whenever it is on. */
export function cardPaySentence(baseUrl, { card = creditsSalesEnabled(), connector = creditsConnectorOn(), short = false } = {}) {
  const b = String(baseUrl || "").replace(/\/$/, "");
  if (!card) return "";
  // The short index's form: where, and nothing else.
  if (short) return connector ? `By card: sign in at ${b}${CREDITS_CONNECTOR_PATH}.` : `By card: prepaid credits at ${b}/credits.`;
  if (connector) return `No wallet? Pay by card: add ${b}${CREDITS_CONNECTOR_PATH} as the connector and sign in with your email; paid calls spend prepaid credits bought by card, under a daily cap you set.`;
  return `No wallet? Pay by card: buy prepaid credits at ${b}/credits and send the key as Authorization: Bearer a402_<key>.`;
}

/** The tools the agent-facing capability lines feature, in groups, in
 *  order: a live page, live market data, a barcode, an image, a voice clip, a
 *  thumbnail and a seller check. A slug the catalog does not list is left out
 *  where it is rendered, and a group with none is dropped. company-financials
 *  and image-ocr stay in the catalog and are not featured here
 *  (scripts/test-front-door-copy.js). */
export const FEATURED_TOOLS = [
  ["a live page", ["render", "extract", "fetch-json"]],
  ["market data", ["perp-funding", "perp-basis", "treasury-yield-curve"]],
  ["barcodes", ["barcode-decode"]],
  ["images", ["v1-images-fast"]],
  ["voice", ["tts", "dub"]],
  ["thumbnails", ["image-thumbnail"]],
  ["seller checks", ["seller-payability"]],
];
/** Kept in the catalog, never featured on an agent-facing list. */
export const NOT_FEATURED = ["company-financials", "image-ocr"];
