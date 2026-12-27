// The agent-facing front door's lead: what the service lets an AI do, that
// each answer is read from its source when asked, and how a call is paid. The
// first two sentences are the owner's lead, word for word; the third follows
// the switch that sells credits (creditsSalesEnabled), so a server that sells
// none never offers a card. The machine surfaces read it from here: /llms.txt
// and /llms-full.txt, /openapi.json's info.description, and the hosted MCP
// connector's server.describe and payment.info (scripts/test-front-door.js and
// scripts/test-llms-txt.js).
//
// How a client with no wallet pays by card (cardPaySentence) names the
// connector sign-in first while it is on (creditsConnectorOn: credits on sale
// AND the sign-in switch), the card checkout while only credits are on sale,
// and nothing while credits are off: the wallet wording then stands alone.
import { LEAD_WHAT, LEAD_FRESH } from "./positioning.js";
import { creditsSalesEnabled, creditsConnectorOn, CREDITS_CONNECTOR_PATH, creditsPayShort } from "./credits-sales.js";
import { creditsUrlFrom } from "./sale-source.js";
import { CREDITS_HEADER } from "./no-wallet-paths.js";

/** Sentence 1: what Agent402 lets an AI do. */
// The approved lead lives in src/positioning.js; this module re-exports it.
export const LEAD_ACT = LEAD_WHAT;
/** Sentence 2: how an answer is read. */
export { LEAD_FRESH };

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
 *  sale. The connector sign-in comes first whenever it is on. The /credits
 *  checkout's forms name its methods as creditsPayShort does (crypto only
 *  while CREDITS_CRYPTO is on) and tag the link with `source`, the surface
 *  that names it (src/sale-source.js: a listed name, else no tag). */
export function cardPaySentence(baseUrl, { card = creditsSalesEnabled(), connector = creditsConnectorOn(), short = false, source = null } = {}) {
  const b = String(baseUrl || "").replace(/\/$/, "");
  if (!card) return "";
  const credits = creditsUrlFrom(b, source);
  const by = creditsPayShort();
  // The short index's form: where, and nothing else.
  // The short form names the page a person can open: the connector address is
  // for an app, and anything else that opens it gets a sign-in challenge, not
  // a page. /credits is where an email signs in, buys and reads its balance.
  // No source tag here: /llms.txt has no room for one (scripts/test-front-door.js).
  // Both forms end with the header the key is sent in, so an agent reading
  // the index alone knows how the key pays (CREDITS_HEADER, src/no-wallet-paths.js).
  if (short) return connector ? `By card: sign in at ${b}/credits, send ${CREDITS_HEADER}.` : `By ${by}: prepaid credits at ${credits}, send ${CREDITS_HEADER}.`;
  if (connector) return `No wallet? Pay by card: add ${b}${CREDITS_CONNECTOR_PATH} as the connector and sign in with your email; paid calls spend prepaid credits bought by card, under a daily cap you set.`;
  return `No wallet? Pay by ${by}: buy prepaid credits at ${credits} and send the key as Authorization: Bearer a402_<key>.`;
}

/** The tools the agent-facing capability lines feature, in groups, in
 *  order: the weather (the headline: current conditions and the many-site risk
 *  brief), a live page, live market data, a barcode, an image, a voice clip, a
 *  thumbnail and a seller check. A slug the catalog does not list is left out
 *  where it is rendered, and a group with none is dropped. company-financials
 *  and image-ocr stay in the catalog and are not featured here
 *  (scripts/test-llms-txt.js, scripts/test-front-door.js). */
export const FEATURED_TOOLS = [
  ["the weather", ["weather-current", "weather-risk-brief"]],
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
