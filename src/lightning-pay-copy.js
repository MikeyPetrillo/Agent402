// What a buyer reads about paying over Lightning, for /how-to-pay and
// /llms-full.txt. Every sentence reads the switch of the wire it names
// (src/lightning-config.js), so a server with a wire off never offers it, and
// every figure is read from the same settings the rail reads: the price floor
// (lightningMinPriceUsd), the invoice's life (lightningInvoiceExpirySeconds),
// the refund claim's route and fields (src/lightning-refunds.js).
//
// The client snippets are the ones scripts/test-lightning-pay-copy.js runs
// against a booted server with the test wallet: change one here and that
// suite runs the change.
import { mppLightningEnabled, x402LnbtcEnabled, l402Enabled, lightningAnyEnabled, lightningMinPriceUsd, lightningInvoiceExpirySeconds } from "./lightning-config.js";
import { LNBTC_MAINNET } from "./x402-lnbtc.js";
import { capDropReport, MAX_ACCEPTS_PER_402 } from "./accepts-cap.js";
import { OFFER_PROOF } from "./lightning-refunds.js";
import { LIGHTNING_CHARGE_NOTE } from "./lightning-rail.js";

export const LIGHTNING_REFUND_CLAIM_PATH = "/api/lightning/refund-claim";
/** The GET route the snippets pay (priced at the floor; served by this server's own code). */
export const LIGHTNING_EXAMPLE_SLUG = "x402-trending";

/** A price as the pages print it: "$0.005", "$0.05", "$1.00". */
export function usdText(n) {
  const s = String(Number(Number(n).toFixed(6)));
  return `$${(s.split(".")[1] || "").length >= 2 ? s : Number(n).toFixed(2)}`;
}

/** " ..." while the 16-accept cap leaves the lnbtc entry out of some 402s
 *  (src/accepts-cap.js capDropReport), else "". */
export function lnbtcCapNote() {
  const r = capDropReport();
  const cut = r && [...r.byOrder, ...r.tail].some((x) => String(x.network).startsWith("lnbtc:"));
  return cut ? ` A 402 holds at most ${MAX_ACCEPTS_PER_402} \`accepts\` entries, and on routes whose list is already full this entry is left out; the other Lightning wires on the same 402 are not.` : "";
}

/** The wires that are on, in the order the pages list them. */
export function lightningWires() {
  return [
    ...(mppLightningEnabled() ? [{ key: "mpp", name: "MPP `lightning`" }] : []),
    ...(x402LnbtcEnabled() ? [{ key: "lnbtc", name: "x402 `exact` on `lnbtc`" }] : []),
    ...(l402Enabled() ? [{ key: "l402", name: "L402" }] : []),
  ];
}

const listAnd = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} and ${xs[1]}` : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const listOr = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} or ${xs[1]}` : `${xs.slice(0, -1).join(", ")} or ${xs.at(-1)}`);
const minutes = () => Math.round(lightningInvoiceExpirySeconds() / 60);

/** The facts every surface states, as plain text with `code` marks. Null while every wire is off. */
export function lightningFacts() {
  if (!lightningAnyEnabled()) return null;
  const wires = lightningWires();
  return {
    wires,
    floor: usdText(lightningMinPriceUsd()),
    minutes: minutes(),
    offer: `One 402 carries one BOLT11 invoice for the route's price in whole sats at the current BTC/USD rate, rounded up, payable for ${minutes()} minutes; each Lightning option on that 402 offers the same invoice. Your wallet pays it and learns the preimage, and the retry presents the preimage as the proof.`,
    where: `Lightning pays this server's own tools priced ${usdText(lightningMinPriceUsd())} or more. It is not offered on identity-bound routes, routes that buy from an outside seller, routes whose effect outlives the answer, long-running routes, routes metered by how much each request uses, or marketplace copies.`,
    missing: "When an invoice cannot be issued for a request, its 402 carries every other way to pay, unchanged.",
    final: "A Lightning payment is final before the tool runs: each invoice pays for one run, and a proof sent again is refused.",
    payer: "Lightning names no payer: the receipt names the payment hash and nothing else.",
    owed: `A run that answers 400 or more, or whose buyer left before its first byte, is recorded as owed under the payment hash, and its failure body says \`charged: true\`, \`refundOwed: true\`, the \`paymentHash\` and the \`refundClaim\` URL. An invoice paid and never presented, or presented after it expired, is owed the same way.`,
    claim: `Claim it with \`POST ${LIGHTNING_REFUND_CLAIM_PATH}\` and JSON \`{ preimage, offerProof, invoice }\`: \`offerProof\` is ${listOr(wires.map((w) => `${OFFER_PROOF[w.key]} (${w.name})`))}, so the preimage alone claims nothing; \`invoice\` is a BOLT11 invoice for exactly the sats paid (or no amount), on this server's network, payable for at least 24 hours. Refunds are paid in sats to that invoice. \`GET ${LIGHTNING_REFUND_CLAIM_PATH}?paymentHash=<hex>\` reads the refund's status.`,
  };
}

/** The page for a buyer paying in sats (src/lightning-page.js), offered while any wire is on. */
export const LIGHTNING_PAGE_PATH = "/lightning";
export const lightningPageOffered = () => lightningAnyEnabled();

/** The wiki page every listing links. */
export const LIGHTNING_DOCS_PATH = "/docs/Lightning";
/** The route kinds the rail never offers Lightning on (lightningOfferRefusal
 *  in src/lightning-rail.js and the price read in server.js), as keys. */
export const LIGHTNING_NOT_OFFERED = Object.freeze(["identity-bound", "buys-from-outside-seller", "effect-outlives-answer", "spends-before-settlement", "long-running", "metered", "marketplace-copy", "under-floor"]);
/** Each kind in LIGHTNING_NOT_OFFERED as a buyer reads it (/lightning).
 *  `under-floor` is the floor itself, which the page states as a price.
 *  `spends-before-settlement` has no sentence of its own: every route it
 *  catches is long-running, buys from another seller or is keyed to the
 *  paying wallet (src/composite-spend-guard.js spendsBeforeSettlement and
 *  src/third-party-routes.js paysThirdParty), so those lines already name it
 *  (scripts/test-lightning-not-offered.js holds the list to the rail's reasons). */
export const LIGHTNING_NOT_OFFERED_PLAIN = Object.freeze({
  "identity-bound": "Tools keyed to the paying wallet, such as memory and your own usage record (a Lightning payment names no payer).",
  "buys-from-outside-seller": "Calls that buy from another seller for you.",
  "effect-outlives-answer": "Calls whose effect lasts after the answer, such as a memory write.",
  "spends-before-settlement": null,
  "long-running": "Long-running jobs, such as research reports and video.",
  "metered": "Calls metered by how much each request uses.",
  "marketplace-copy": "Copies of our tools sold through a marketplace.",
  "under-floor": null,
});
/** The route kinds Lightning is not offered on, as sentences, in list order. */
export function lightningNotOfferedPlain() {
  return LIGHTNING_NOT_OFFERED.map((k) => LIGHTNING_NOT_OFFERED_PLAIN[k]).filter(Boolean);
}
const plainWire = (w) => w.name.replace(/`/g, "");

/** Lightning beside the other ways to pay (/, /pricing, /api/rails). Null
 *  while every wire is off, so those surfaces answer as they did before it.
 *  `home` and `pricing` give each page's sentences as HTML, escaped, with
 *  the link to the wiki page. */
export function lightningListing(baseUrl = "") {
  const f = lightningFacts();
  if (!f) return null;
  const wiresText = listAnd(f.wires.map(plainWire));
  const esc = (t) => String(t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  // `attrs`: the page's own link attributes (its style), written by the page.
  const link = (attrs = "") => `<a href="${LIGHTNING_DOCS_PATH}"${attrs ? ` ${attrs}` : ""}>Lightning</a>`;
  return {
    api: { offered: true, wires: f.wires.map((w) => w.key), minPriceUsd: lightningMinPriceUsd(), notOffered: [...LIGHTNING_NOT_OFFERED], note: LIGHTNING_CHARGE_NOTE, docs: `${baseUrl}${LIGHTNING_DOCS_PATH}` },
    chipTitle: `Bitcoin over Lightning, in sats: ${wiresText}. ${f.where}`,
    home: (attrs) => `Bitcoin over ${link(attrs)}, in sats, pays most of our own tools priced ${esc(f.floor)} or more. ${esc(LIGHTNING_CHARGE_NOTE)}`,
    pricing: (attrs) => `Bitcoin pays in sats over ${link(attrs)} by ${esc(wiresText)}. ${esc(f.where)} ${esc(LIGHTNING_CHARGE_NOTE)}`,
  };
}

/** What each wire's 402 carries, what you send back, and what a 200 carries. */
export function lightningWireRows() {
  const rows = [];
  if (mppLightningEnabled()) rows.push({ key: "mpp", wire: "MPP lightning", offer: "`WWW-Authenticate: Payment` with `method=\"lightning\"`; its request holds `amount` (sats), `currency: \"sat\"` and `methodDetails` with the `invoice`, its `paymentHash` and the `network`.", send: "`Authorization: Payment`, a credential for that challenge with `payload: { preimage }`.", receipt: "`Payment-Receipt` with `method: \"lightning\"` and `reference`, the payment hash." });
  if (x402LnbtcEnabled()) rows.push({ key: "lnbtc", wire: "x402 lnbtc", offer: `An \`accepts\` entry: \`scheme: "exact"\`, \`network: "${LNBTC_MAINNET}"\`, \`amount\` in millisats, \`asset: "BTC"\`, \`payTo\` (the key that signed the invoice) and \`extra\` with the \`invoice\`, \`paymentFlow: "upfront"\`, the \`requestHash\` it is bound to and a \`refundToken\`. Offered on GET requests with no body only, bound to that URL.${lnbtcCapNote()}`, send: "`PAYMENT-SIGNATURE`: base64 JSON `{ x402Version: 2, accepted, payload: { preimage } }`.", receipt: "`PAYMENT-RESPONSE` with `success`, `transaction` (the payment hash) and `network`, and no `payer`." });
  if (l402Enabled()) rows.push({ key: "l402", wire: "L402", offer: "`WWW-Authenticate: L402 macaroon=\"...\", invoice=\"...\"`, first in the header.", send: "`Authorization: L402 <macaroon>:<preimage>`.", receipt: "No receipt header: the macaroon and the preimage are your record." });
  return rows;
}

const PAY_INVOICE_NOTE = `// payInvoice(bolt11) is your Lightning wallet: it pays the invoice and
// returns the payment's preimage, 64 lowercase hex characters.`;

/** One minimal client per wire that is on: { key, label, code }. */
export function lightningSnippets(baseUrl) {
  const url = `${baseUrl}/api/${LIGHTNING_EXAMPLE_SLUG}`;
  const out = [];
  if (mppLightningEnabled()) out.push({ key: "mpp", label: "MPP lightning (mppx)", code: `import { Challenge, Credential } from "mppx";
${PAY_INVOICE_NOTE}

const url = "${url}";
const quote = await fetch(url); // 402
const challenge = Challenge.deserializeList(quote.headers.get("www-authenticate"))
  .find((c) => c.method === "lightning");
const preimage = await payInvoice(challenge.request.methodDetails.invoice);
const res = await fetch(url, {
  headers: { Authorization: Credential.serialize(Credential.from({ challenge, payload: { preimage } })) },
});
console.log(res.status, res.headers.get("payment-receipt"));
// a refund claim's offerProof: challenge.id` });
  if (x402LnbtcEnabled()) out.push({ key: "lnbtc", label: "x402 exact on lnbtc (a GET with no body)", code: `${PAY_INVOICE_NOTE}

const url = "${url}";
const quote = await fetch(url); // 402
const required = JSON.parse(Buffer.from(quote.headers.get("payment-required"), "base64").toString());
const accepted = required.accepts.find((a) => a.network.startsWith("lnbtc:"));
const preimage = await payInvoice(accepted.extra.invoice);
const payment = Buffer.from(JSON.stringify({ x402Version: 2, accepted, payload: { preimage } })).toString("base64");
const res = await fetch(url, { headers: { "PAYMENT-SIGNATURE": payment } });
console.log(res.status, res.headers.get("payment-response"));
// a refund claim's offerProof: accepted.extra.refundToken` });
  if (l402Enabled()) out.push({ key: "l402", label: "L402", code: `${PAY_INVOICE_NOTE}

const url = "${url}";
const quote = await fetch(url); // 402
const [, macaroon, invoice] = /L402 macaroon="([^"]+)", invoice="([^"]+)"/.exec(quote.headers.get("www-authenticate"));
const preimage = await payInvoice(invoice);
const res = await fetch(url, { headers: { Authorization: \`L402 \${macaroon}:\${preimage}\` } });
console.log(res.status);
// a refund claim's offerProof: the macaroon` });
  return out;
}

/** The refund claim, as a curl pair. */
export function lightningClaimSnippet(baseUrl) {
  return `curl -X POST ${baseUrl}${LIGHTNING_REFUND_CLAIM_PATH} \\
  -H 'Content-Type: application/json' \\
  -d '{"preimage":"<64 hex>","offerProof":"<from your 402>","invoice":"<BOLT11 for the sats>"}'
# {"claimed":true,"paymentHash":"...","sats":...,"refund":"owed","note":"Refunds are paid in sats to this invoice."}

curl "${baseUrl}${LIGHTNING_REFUND_CLAIM_PATH}?paymentHash=<hex>"
# {"paymentHash":"...","refund":"owed","claimed":true}`;
}

/** The /llms-full.txt paragraph (with its leading blank line); "" while every wire is off. */
export function lightningLlmsLine(baseUrl) {
  const f = lightningFacts();
  if (!f) return "";
  const rows = lightningWireRows().map((r) => `${r.wire}: the 402 carries ${r.offer.replace(/^An /, "an ").replace(/\.$/, "")}; send ${r.send.replace(/\.$/, "")}; a 200 carries ${r.receipt.replace(/^No receipt header: /, "no receipt header (").replace(/record\.$/, "record)").replace(/\.$/, "")}.`).join(" ");
  return `\n\n**Lightning (bitcoin in sats, paid before the run).** This server also takes bitcoin, in sats, over ${listAnd(f.wires.map((w) => w.name))}. ${f.where} ${f.offer} ${f.final} ${f.payer} ${rows} ${f.missing} ${f.owed} ${f.claim} Clients for each wire: ${baseUrl}/how-to-pay#lightning.`;
}
