// The front door: the three lines an agent reads first on every machine
// surface (/llms.txt, /agents.md and the MCP server.describe answer; the
// unpaid 402 body carries the access line and the guide link only with
// FRONT_DOOR_402=on). One source, so every surface says the same thing: the
// call to make first and its price, how access works (the proof-of-work free
// tier first), and when to use the service and when not to. What happens when
// a call fails lives on /agents.md under its own heading, linked from line 3.
//
// Prices, routes and the free-tier count are READ FROM THE CATALOG at render
// time, never typed: a slug missing from the catalog renders "see
// /api/pricing" in place of a price. The first-call allowance clause renders
// only while firstCallAllowanceEnabled() is true, with its tools and price cap
// read from the allowance config and the catalog. The recovery lines state
// each rule only where it holds; scripts/test-front-door.js reads every
// surface in both switch states.
import { searchNotice } from "./demand-notices.js";
import { isHostedService, operatorIdentity } from "./operator-identity.js";
import { a2aEnabled, A2A_PATH, A2A_VERSION, A2A_TASK_MINUTES } from "./a2a-switch.js";
import { FLAGSHIP_MCP_NAMES, FLAGSHIP_SLUGS, AGENT402_MCP_VERSION, PLAIN_TOOL_NAMES_VALUE, plainToolName } from "./mcp-flagship.js";
import { IDEM_MAX_BODY_LABEL, KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE } from "./idempotency-limits.js";
import { PAYMENT_RETRY_VERBS_NOTE } from "./tool-error-fields.js";
import { JOB_PUSH_EXCEPTION } from "./tempo-push-debts.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";
import { RAILS_OR, liveRails } from "./rails.js";
import { mppOfferShortProse, mppMethodsSummary } from "./mpp-offers.js";
import { isComputePayable } from "./pow.js";
import { noSignupSentence, creditsSalesEnabled } from "./credits-sales.js";
import { trialSentence, creditsNoSdkSentence, CREDITS_BUYER_SENTENCE } from "./no-wallet-paths.js";
import { creditsPurchaseAgentSentence } from "./credits-purchase-copy.js";
import { cardPaySentence } from "./front-door-copy.js";
import { OWN_SURFACE_SOURCES } from "./sale-source.js";
import { TYPICAL_PRICE_RANGE } from "./typical-price-range.js";
import { firstCallAllowanceConfig, allowanceRouteRefusal } from "./first-call-allowance.js";
import { linkIdentityPerkEnabled } from "./link-identity.js";
import { connectorWires, connectorPayText } from "./connector-pay.js";
import { mppOfferGateSentence } from "./mpp-offer-gate.js";
import { returningWalletClause } from "./returning-wallet.js";
import { priceOrUnlisted } from "./unlisted-price.js";

/** The first call. A company's latest SEC filings: public-domain data any buyer
 *  may pass on, a flat price, answered by deterministic code, and the start
 *  of most company research chains. */
export const FRONT_DOOR_SLUG = "edgar-filings";
/** Its example input, as the query string the first call's URL carries. */
export const FRONT_DOOR_QUERY = "ticker=AAPL&form=10-K";
/** Named beside it: the filed financials, and the read for a URL already held. */
const ANSWER_SLUG = "edgar-company-facts";
const EXTRACT_SLUG = "extract";
const RENDER_SLUG = "render";

/** The agent-facing page that carries this block first. */
export const AGENTS_MD_PATH = "/agents.md";
/** Where the proof-of-work tools are listed. */
export const POW_LIST_PATH = "/api/pow";
/** The /agents.md heading the recovery lines live under. */
export const RECOVERY_HEADING = "When a call fails";

/** Copy that offers the first-call allowance. The copy guards read it: it
 *  must not match while FIRST_CALL_ALLOWANCE is off, and must match the
 *  front door while it is on. */
export const FIRST_CALL_FREE_COPY = /wallet'?s first (?:[\w-]+ ){0,3}call\b[^;\n]{0,240}\bis free\b|first-call allowance/i;

function routeOf(catalog, slug) {
  for (const [key, def] of Object.entries(catalog || {})) {
    if (def && def.slug === slug) {
      const [method, path] = key.split(" ");
      return { method, path, price: typeof def.price === "string" ? def.price : null, modelBacked: def.modelBacked === true };
    }
  }
  return null;
}

const priceText = (r) => priceOrUnlisted(r);
const usdOfMicro = (micro) => `$${(micro / 1_000_000).toFixed(micro % 10_000 === 0 ? 2 : 6).replace(/(\.\d\d\d*?)0+$/, "$1")}`;
const orList = (xs) => (xs.length <= 1 ? xs.join("") : xs.length === 2 ? `${xs[0]} or ${xs[1]}` : `${xs.slice(0, -1).join(", ")} or ${xs[xs.length - 1]}`);

/** The /agents.md anchor of the recovery heading. */
export const RECOVERY_ANCHOR = `#${RECOVERY_HEADING.toLowerCase().replace(/\s+/g, "-")}`;

/** The one exception to "no receipt, nothing settled": a settle that times
 *  out, a disconnect during it, or a facilitator's pending answer whose
 *  receipt was not read in time (src/pending-settle.js), while the transfer
 *  still lands. Every surface that says no PAYMENT-RESPONSE means nothing
 *  settled carries it (scripts/test-front-door.js scans for the claim). */
/** The receipt that reads success:false and still does not mean "not
 *  charged, safe to retry": a settle chain that ended without showing whether
 *  the transfer was sent (settlement_unconfirmed, src/payments.js). The same
 *  payment sent again is answered from that stored answer before anything
 *  runs (src/idempotency.js), so it never reaches the settlement claim's
 *  duplicate_authorization refusal, whose receipt rightly asks for a new
 *  payment. A settle whose transfer the late-settlement book had already
 *  booked owed reads settled_refund_owed (src/settlement-claims.js): charged,
 *  owed back, not served. Every surface that says a success:false receipt was not charged
 *  carries it (scripts/test-copy-absolutes.js scans for the claim; the
 *  front door's recovery line is pinned by scripts/test-front-door.js); a
 *  markdown file carries its text word for word. */
export const UNCONFIRMED_RECEIPT_EXCEPTION = "Not so for a receipt whose errorReason is settlement_unconfirmed (a settle that ended without showing whether the transfer was sent): the transfer may still land, so do not sign a new authorization for that call before the expiry the answer names (authorizationValidBefore, lastValidRound or expirationLedger), or, when it names none, before the paying wallet shows whether the transfer landed, and follow the answer's retry (watch-transaction: watch the named transaction; check-wallet: check the paying wallet). A receipt whose errorReason is settled_refund_owed was charged: its transfer landed after an earlier attempt with the same payment and is booked as owed to the paying wallet, repaid after on-chain proof (refundStatusUrl shows where it stands), and a new authorization makes the call.";

export const LATE_SETTLE_EXCEPTION = "One exception, on the EVM chains: a transfer that lands after a timed-out settle, a disconnect during settle, or a settle the facilitator answered as pending whose receipt was not read in time, is booked as a refund owed and repaid after on-chain proof.";

/** What the paid tier settles in and over which wires, from the live config:
 *  the stablecoins named from the rails list (USDC alone only when every rail
 *  settles USDC), "x402 or MPP" only while an MPP method is on, and the Tempo
 *  clause only while Tempo is offered. */
export function paidWiresPhrase() {
  const rails = liveRails();
  const others = rails.filter((r) => r.asset !== "USDC");
  const coins = others.length
    ? `stablecoins (USDC, and ${others.map((r) => `${r.asset} on ${r.name}`).join(" and ")})`
    : "USDC";
  const mpp = mppMethodsSummary();
  if (!mpp.enabled) return `${coins} over x402`;
  return `${coins} over x402 or MPP${mpp.tempo ? " (Tempo settles in its own stablecoins)" : ""}`;
}

/** Everything outside the catalog that the rendered copy reads: the memo key. */
function switchKey() {
  const cfg = firstCallAllowanceConfig();
  const allowance = cfg.enabled ? `on:${cfg.maxMicro}:${[...cfg.slugs].join(",")}:${linkIdentityPerkEnabled() ? "link" : ""}` : "off";
  return `${allowance}|${paidWiresPhrase()}|${mppOfferShortProse()}|${connectorWires().phrase}|${mppOfferGateSentence()}|${returningWalletClause()}|${a2aEnabled() ? "a2a" : ""}`;
}

/** The free-tier count: catalog tools that take proof-of-work (src/free-tier.js
 *  minus WALLET_ONLY_SLUGS, through isComputePayable). */
export function powToolCount(catalog) {
  return new Set(Object.values(catalog || {}).filter((d) => d && d.slug && isComputePayable(d)).map((d) => d.slug)).size;
}

/** The first-call allowance as the front door states it, or null while the
 *  switch is off or no catalog route is eligible. */
export function firstCallAllowanceOffer(catalog) {
  const cfg = firstCallAllowanceConfig();
  if (!cfg.enabled) return null;
  const rank = (slug) => { const i = FLAGSHIP_SLUGS.indexOf(slug); return i < 0 ? FLAGSHIP_SLUGS.length : i; };
  const slugs = [...new Set(Object.values(catalog || {}).filter((def) => def && def.slug && allowanceRouteRefusal(def, cfg) === null).map((def) => def.slug))]
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const names = slugs.map((slug) => FLAGSHIP_MCP_NAMES[slug] || slug);
  if (!names.length) return null;
  return { tools: names, maxPrice: usdOfMicro(cfg.maxMicro) };
}

/** The block as data: what every surface renders. `code` wraps a route or a
 *  header name (backticks in markdown, plain in JSON); `link` renders the
 *  /agents.md pointer. */
export function frontDoor(catalog, baseUrl, { code = (s) => s, link = (text) => text } = {}) {
  const tempoOn = !!mppMethodsSummary().tempo;
  const first = routeOf(catalog, FRONT_DOOR_SLUG) || { method: "GET", path: `/api/${FRONT_DOOR_SLUG}`, price: null };
  const answer = routeOf(catalog, ANSWER_SLUG);
  const extract = routeOf(catalog, EXTRACT_SLUG);
  const render = routeOf(catalog, RENDER_SLUG);
  const mcpName = FLAGSHIP_MCP_NAMES[FRONT_DOOR_SLUG] || FRONT_DOOR_SLUG;
  const firstUrl = `${baseUrl}${first.path}?${FRONT_DOOR_QUERY}`;
  const answerClause = answer
    ? ` For the filed financials, ${FLAGSHIP_MCP_NAMES[ANSWER_SLUG] || ANSWER_SLUG} (${code(`${answer.method} ${answer.path}`)}, ${priceText(answer)}${answer.modelBacked ? ", model-backed" : ""}).`
    : "";
  const readClause = extract
    ? `read it with ${code(`${extract.method} ${extract.path}`)}${render ? `, or ${FLAGSHIP_MCP_NAMES[RENDER_SLUG]} for JavaScript pages` : ""}`
    : "read it directly";
  const allowance = firstCallAllowanceOffer(catalog);
  const allowanceClause = allowance
    ? `; a wallet's first EVM x402 call to ${orList(allowance.tools)} (at or under ${allowance.maxPrice}) is free while the daily allowance lasts${linkIdentityPerkEnabled() ? `, with a separate per-address count for a call that carries a Link agent attestation token (${code("Authorization: PrivateToken")})` : ""}`
    : "";
  return {
    firstCall: {
      text: `${mcpName}: ${code(`${first.method} ${firstUrl}`)}, ${priceText(first)} per call: a company's latest SEC filings as JSON (form, filing date, accession number, document URL).${answerClause}`,
      mcpName,
      slug: FRONT_DOOR_SLUG,
      method: first.method,
      route: first.path,
      url: firstUrl,
      price: first.price,
    },
    access: `${noSignupSentence("No account, no API key.")} ${powToolCount(catalog)} pure-CPU tools run free with proof-of-work and no wallet (listed at ${code(`GET ${POW_LIST_PATH}`)}); the rest are paid per call in ${paidWiresPhrase()}, quoted in the 402 before you pay${allowanceClause}${returningWalletClause() ? `; ${returningWalletClause().replace(/`([^`]+)`/g, (_m, h) => code(h))}` : ""}.`,
    use: `You need live web results, a cited answer (model-backed), current public data newer than your training (SEC filings, economic series, market and chain data), or what your sandbox lacks (a headless browser, OCR, PDF and media, image understanding (model-backed)); not when you already hold the URL (${readClause}) or it is a local computation you can run. When a call fails: ${link(AGENTS_MD_PATH)}.`,
    allowance,
    recovery: [
      `On x402 a call the tool fails is not charged: settlement runs after the tool and only for a response under 400, and no ${code("PAYMENT-RESPONSE")} header means nothing settled. ${SETTLE_FIRST_SENTENCE} ${LATE_SETTLE_EXCEPTION} ${UNCONFIRMED_RECEIPT_EXCEPTION}${tempoOn ? " On MPP a Tempo push payment is sent before the call, so a failure there is booked as a refund owed." : ""}`,
      `On an EVM x402 payment, re-send the same request with the same signed payment inside the replay window for the first answer (${code("X-Replayed-Answer: 1")}) with no second settlement; if the first send carried an ${code("Idempotency-Key")}, send that same key with it, or the answer is not returned, and a file is kept only for a call that carried one; only then sign a new payment, which is a new charge. Not on identity-bound routes or routes with a lasting effect, which keep an answer only under an ${code("Idempotency-Key")} sent with the first request, nor on streamed calls${allowance ? ", nor for a free first call (a re-send of its payment inside the replay window is refused and not charged)" : ""}.`,
      `Send an ${code("Idempotency-Key")}: the same key, route and body within 10 minutes returns the first 200 answer (up to ${IDEM_MAX_BODY_LABEL}) without a second charge ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE}`,
      `On a slow route, send the paid call with ${code("Prefer: respond-async")} for a 202 and a job link, then poll ${code("GET /api/jobs/{id}")} (free); payment settles only on the delivered answer${JOB_PUSH_EXCEPTION}.`,
      PAYMENT_RETRY_VERBS_NOTE,
    ],
    guide: `${baseUrl}${AGENTS_MD_PATH}`,
  };
}

/** Markdown: the three lines that lead /llms.txt and /agents.md. The failure
 *  link points at the recovery heading: on /agents.md itself (`self`) as a
 *  fragment, elsewhere as /agents.md plus the fragment. */
export function frontDoorMarkdown(catalog, baseUrl, { self = false } = {}) {
  const href = self ? RECOVERY_ANCHOR : `${baseUrl}${AGENTS_MD_PATH}${RECOVERY_ANCHOR}`;
  const d = frontDoor(catalog, baseUrl, { code: (s) => `\`${s}\``, link: (text) => `[${text}](${href})` });
  return `## Start here

- **First call:** ${d.firstCall.text}
- **Access:** ${d.access}
- **Use when:** ${d.use}`;
}

/** Markdown: the recovery lines, under their own heading on /agents.md. */
export function recoveryMarkdown(catalog, baseUrl) {
  const d = frontDoor(catalog, baseUrl, { code: (s) => `\`${s}\`` });
  return `## ${RECOVERY_HEADING}

- **If a call fails:** ${d.recovery[0]}
- **If an answer is lost:** ${d.recovery[1]}
- **To retry:** ${d.recovery[2]}
- **If a call is slow:** ${d.recovery[3]}
- **If a payment is refused:** ${d.recovery[4]}`;
}

/** JSON: the MCP server.describe answer, and the source of the unpaid 402
 *  body's part (frontDoor402Json, added only with FRONT_DOOR_402=on). Built
 *  once per catalog, base URL, route count and switch state. */
const jsonMemo = new WeakMap();
export function frontDoorJson(catalog, baseUrl) {
  return memoized(jsonMemo, catalog, baseUrl, () => buildFrontDoorJson(catalog, baseUrl));
}
/** One memo per catalog object, rebuilt when the base URL, the route count or
 *  any switch the copy reads (switchKey) changes. */
function memoized(memo, catalog, baseUrl, build) {
  const size = Object.keys(catalog || {}).length;
  const key = switchKey();
  const hit = catalog && typeof catalog === "object" ? memo.get(catalog) : null;
  if (hit && hit.baseUrl === baseUrl && hit.size === size && hit.key === key) return hit.value;
  const value = build();
  if (catalog && typeof catalog === "object") memo.set(catalog, { baseUrl, size, key, value });
  return value;
}
function buildFrontDoorJson(catalog, baseUrl) {
  const d = frontDoor(catalog, baseUrl);
  return {
    firstCall: d.firstCall.text,
    access: d.access,
    use: d.use,
    guide: d.guide,
  };
}

/** /agents.md: the front door first, then what to do when a call fails, how
 *  to connect, how to pay and where the rest of the catalog is. Rails, MPP
 *  methods, the free-tier count and the price band are read from their own
 *  sources. */
const agentsMemo = new WeakMap();
export function agentsMd(baseUrl, catalog) {
  return memoized(agentsMemo, catalog, baseUrl, () => buildAgentsMd(baseUrl, catalog));
}
function buildAgentsMd(baseUrl, catalog) {
  const powCount = powToolCount(catalog);
  const mpp = mppOfferShortProse();
  const offers = mpp
    ? "both offers (x402 \`PAYMENT-REQUIRED\` and MPP \`WWW-Authenticate: Payment\`)"
    : "the x402 offer (\`PAYMENT-REQUIRED\`)";
  return `# Agent402.Tools for agents

500+ tools an agent calls and pays for per request. Base URL: ${baseUrl}

${frontDoorMarkdown(catalog, baseUrl, { self: true })}

${recoveryMarkdown(catalog, baseUrl)}

## Connect

- **Plain HTTP:** call any route. An unpaid call answers HTTP 402 with the price and ${offers}${mpp && mppOfferGateSentence() ? " (some clients get the x402 offer alone; see Pay)" : ""}; pay it and send the call again${creditsSalesEnabled() ? ": with a credits key bought by card (one header, see Pay), or with the payment your wallet signs" : " with the payment your wallet signs"}.
- **MCP, hosted (streamable HTTP, nothing to install):** \`${baseUrl}/mcp\`. The proof-of-work tools run free there with no wallet. ${connectorPayText({ code: (s) => `\`${s}\`` })} If your app refuses a dot in a tool name, use \`${baseUrl}/mcp?tool_names=${PLAIN_TOOL_NAMES_VALUE}\` as the address (in quotes in a terminal): it lists the same tools with underscores (\`${plainToolName("catalog.search")}\` for \`catalog.search\`), and either spelling runs.
- **MCP over stdio:** \`npx -y agent402-mcp@${AGENT402_MCP_VERSION}\`. For paid tools set ${creditsSalesEnabled() ? "\`AGENT402_CREDITS_KEY\` to a credits key bought by card, or " : ""}\`AGENT_KEY\` to a new wallet holding a few dollars of USDC, never your main wallet.
${a2aEnabled() ? `- **A2A (agent to agent), version ${A2A_VERSION}:** \`POST ${baseUrl}${A2A_PATH}\`, JSON-RPC, with the header \`A2A-Version: ${A2A_VERSION}\`; the card is at \`${baseUrl}/.well-known/agent-card.json\`. Send \`SendMessage\` with a text part saying what you need to get matching tools, or a data part \`{"tool": "<slug>", "input": {...}}\` to run one: the result is the task's artifact, kept ${A2A_TASK_MINUTES} minutes. The proof-of-work tools run free there with no wallet; a priced tool answers with its price first${creditsSalesEnabled() ? ", and a credits key bought by card pays with one header" : ""}.${creditsSalesEnabled() ? " Paying from a credits key, use a unique messageId of 16+ characters, or an Idempotency-Key. A shorter id sent again is a new paid call." : ""} [/docs/A2A](${baseUrl}/docs/A2A)
` : ""}- **Buyer SDK:** \`npm install agent402-client\` resolves a task to a tool and calls it: proof-of-work is solved for you on the free tools, and paid tools use the payment-aware fetch you pass in.

## Pay

${creditsSalesEnabled() ? `- **By card (a credits key):** a prepaid key is bought at ${baseUrl}/credits. ${creditsNoSdkSentence({ code: (x) => `\`${x}\`` })} ${CREDITS_BUYER_SENTENCE}${creditsPurchaseAgentSentence(baseUrl) ? ` ${creditsPurchaseAgentSentence(baseUrl)}` : ""}\n` : ""}- **x402 (from a wallet):** ${RAILS_OR}. Gas is sponsored on the EVM chains, so a wallet needs only the stablecoin.${mpp ? `\n- **MPP:** ${mpp}, on the same 402.${mppOfferGateSentence() ? ` ${mppOfferGateSentence()}` : ""}` : ""}
- **Proof-of-work:** ${powCount} pure-CPU tools take a sha256 puzzle instead of payment. Get one at \`GET ${baseUrl}/api/pow/challenge?slug=hash\` and send the solution as \`X-Pow-Solution\`. ${trialSentence({ code: (x) => `\`${x}\`` })}
- **Prices:** most tools ${TYPICAL_PRICE_RANGE.text} per call; every price is in \`${baseUrl}/api/pricing\` and quoted in the 402 before you pay.
- **From a script:** [/docs/scripts](${baseUrl}/docs/scripts) has runnable curl, Python and Node examples, and what each error looks like.

## Find more

- \`GET ${baseUrl}/api/find?q=<task>\`: the best-matching tools for a task, with route, price, input and output schema and a ready example. ${searchNotice()}
- [/llms.txt](${baseUrl}/llms.txt) and [/llms-full.txt](${baseUrl}/llms-full.txt): the full index, every route with its price.
- [/openapi.json](${baseUrl}/openapi.json): every route's input schema and price; [/openapi-full.json](${baseUrl}/openapi-full.json) adds every output schema and sample answer.
- [/.well-known/x402](${baseUrl}/.well-known/x402): the x402 discovery document.
- [/status](${baseUrl}/status): live health, measured from outside production.

${isHostedService(baseUrl) ? "Maintained by Havok Holdings LLC." : `${operatorIdentity(baseUrl).sentence} It runs the open source Agent402 software.`}
`;
}

/** One sentence for an origin-level description (the OpenAPI info and the
 *  x402 discovery document): what the first call gets for its price. */
export function frontDoorOneLine(catalog) {
  const first = routeOf(catalog, FRONT_DOOR_SLUG) || { method: "GET", path: `/api/${FRONT_DOOR_SLUG}`, price: null };
  return `First call: ${first.method} ${first.path}?${FRONT_DOOR_QUERY} returns a company's latest SEC filings as JSON (form, filing date, accession number, document URL) for ${priceText(first)} a call, with no account and no API key; the first request answers HTTP 402 with the price, and ${AGENTS_MD_PATH} has the recovery contract.`;
}

/** The unpaid 402 body's part of the block: the access line, the one that
 *  bears on paying for the call already chosen, the card path while credits
 *  are on sale (the /credits checkout, its link tagged as the 402's: a client
 *  reading a 402 is on HTTP, so the connector sign-in is not its path), plus
 *  the link to /agents.md (the whole block and the recovery lines). The 402
 *  body's own fields have a byte budget (scripts/test-bazaar-contracts.js), so
 *  the first-call and use lines stay on the discovery surfaces. */
export function frontDoor402Json(catalog, baseUrl) {
  const { access, guide } = frontDoorJson(catalog, baseUrl);
  const card = cardPaySentence(baseUrl, { connector: false, source: OWN_SURFACE_SOURCES.paymentRequired });
  return { access, ...(card ? { card } : {}), guide };
}
