// /learn and /learn/<slug> - one explainer per core term. The /glossary
// defines each term in a paragraph; these pages explain it properly, with the
// headers this server actually sends. The example responses were captured
// from a local boot of this server (Base USDC entry kept, the payTo address
// replaced with a placeholder); the live 402 lists one accepts entry per
// accepted chain. Each entry's `summary` is reused verbatim by /llms-full.txt.
import { KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE, KEYED_REPLAY_RULES_PATH } from "./idempotency-limits.js";
import { getWalletHtml } from "./get-a-wallet.js";
import { siteOrgRef, mppOffered } from "./site-org.js";
import { GUIDE_SITE, GUIDE_SITE_NAME, GUIDE_EXPLAINERS, guideLink, guideText } from "./ask402-links.js";
import { creditsSalesEnabled, creditsPayShort } from "./credits-sales.js";
import { LATE_SETTLE_EXCEPTION, UNCONFIRMED_RECEIPT_EXCEPTION } from "./front-door.js";
import { connectorWires, connectorPayText, connectorLongCallText, X402_MCP_PAYMENT_KEY, X402_MCP_RECEIPT_KEY } from "./connector-pay.js";
import { mppOfferGateSentenceIfOffered } from "./mpp-offers.js";
import { articleDates } from "./page-dates.js";
import { firstFit } from "./seo-meta.js";
import { AGENT402_MCP_VERSION } from "./mcp-flagship.js";
// Copy that names a prepaid key as a way in reads the switch that sells it:
// while sales are off, a key is something a buyer already holds.
const PREPAID = creditsSalesEnabled() ? "a prepaid key" : "a prepaid key bought earlier";
import { ledgerShell, ledgerFooterCompact, esc, codeBlock, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { SETTLE_FIRST_SENTENCE } from "./settle-first-copy.js";

const BASE_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const DECODED_OFFER = `{
  "x402Version": 2,
  "error": "Payment required",
  "resource": {
    "url": "https://agent402.tools/api/hash",
    "mimeType": "application/json",
    "serviceName": "Hash"
  },
  "accepts": [
    {
      "scheme": "exact",
      "network": "eip155:8453",
      "amount": "1000",
      "asset": "${BASE_USDC}",
      "payTo": "0xPAYTO...",
      "maxTimeoutSeconds": 300,
      "extra": { "name": "USD Coin", "version": "2" }
    }
  ]
}`;

const RAW_402 = `$ curl -i -X POST https://agent402.tools/api/hash \\
    -H 'Content-Type: application/json' -d '{"text":"hello world"}'

HTTP/1.1 402 Payment Required
Content-Type: application/json; charset=utf-8
PAYMENT-REQUIRED: eyJ4NDAyVmVyc2lvbiI6MiwiZXJyb3IiOiJQYXltZW50IHJlcXVpcmVkIi...
WWW-Authenticate: Payment id="Hq2dT0mB...", realm="agent402.tools", method="tempo",
  intent="charge", request="eyJhbW91bnQiOiIxMDAwIi...", expires="2026-09-24T12:41:07.520Z",
  Payment id="8w5V62E3...", realm="agent402.tools", method="evm",
  intent="charge", request="eyJhbW91bnQiOiIxMDAwIi...", expires="2026-09-24T12:41:07.520Z",
  opaque="eyJ4NDAyIjoie1wibWF4VGltZW91dFNl..."
  (one challenge per currency and chain: each Tempo token this server takes, then USDC on Base and Celo)
X-Pow-Challenge: https://agent402.tools/api/pow/challenge?slug=hash

{"altPayment":{"protocol":"proof-of-work", ...},"x402Version":2,"error":"Payment required","resource":{...},"accepts":[...],"extensions":{...}}`;

const MPP_REQUEST = `// base64url-decoded "request" parameter of the evm challenge above
{
  "amount": "1000",
  "currency": "${BASE_USDC}",
  "methodDetails": { "chainId": 8453, "credentialTypes": ["authorization"], "decimals": 6 },
  "recipient": "0xPAYTO..."
}`;

const X402_CLIENT = `import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

const res = await payFetch("https://agent402.tools/api/hash", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hello world" }),
});
console.log(res.status, await res.json());   // 200, and a PAYMENT-RESPONSE header`;

const MPP_CLIENT = `import { Fetch, evm, tempo } from "mppx/client";
import { privateKeyToAccount } from "viem/accounts";

const account = privateKeyToAccount(process.env.AGENT_KEY);
const mppFetch = Fetch.from({ methods: [tempo.charge({ account }), evm.charge({ account, currencies: [evm.assets.base.USDC, evm.assets.celo.USDC] })] });

const res = await mppFetch("https://agent402.tools/api/hash", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ text: "hello world" }),
});
console.log(res.headers.get("payment-receipt"));   // the receipt, naming the settlement transaction`;

const CLIENT_CAPS = `import { Agent402 } from "agent402-client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { x402Client } from "@x402/core/client";
import { registerExactEvmScheme } from "@x402/evm/exact/client";
import { privateKeyToAccount } from "viem/accounts";

const client = new x402Client();
client.setSpendControls?.(false);   // the caps below bound spend instead
registerExactEvmScheme(client, { signer: privateKeyToAccount(process.env.AGENT_KEY) });
const payFetch = wrapFetchWithPayment(fetch, client);

// Free pure-CPU tools pay with proof-of-work; paid tools are paid through the
// x402Client you pass, and the caps are checked on what it signs.
const agent = new Agent402({ fetch: payFetch, x402Client: client, maxPerCallUsd: 0.05, dailyLimitUsd: 2 });

const page = await agent.call("extract", { url: "https://example.com" });`;

const MCP_ASK = `// tools/call on https://agent402.tools/mcp for a paid tool, no credential yet
{
  "content": [{ "type": "text", "text": "This tool needs payment ..." }],
  "isError": true,
  "_meta": {
    "org.paymentauth/payment-required": {
      "httpStatus": 402,
      "challenges": [{ "id": "...", "method": "evm", "intent": "charge", "request": { "amount": "...", ... } }]
    }
  }
}

// the retry carries the credential in params._meta["org.paymentauth/credential"];
// the paid result carries _meta["org.paymentauth/receipt"]`;

// The x402 MCP transport's first ask, as the connector answers it.
const MCP_X402_ASK = `// tools/call on https://agent402.tools/mcp for a paid tool, no payment yet
{
  "content": [
    { "type": "text", "text": "{\\"x402Version\\":2,\\"accepts\\":[ ... ]}" },
    { "type": "text", "text": "This tool needs payment ..." }
  ],
  "isError": true
}

// the first text block, parsed: the x402 PaymentRequired
{
  "x402Version": 2,
  "resource": { "url": "...", "description": "..." },
  "accepts": [{ "scheme": "exact", "network": "eip155:8453", "amount": "...", "asset": "0x...", "payTo": "0x..." }]
}

// the retry carries the signed payment in params._meta["x402/payment"];
// the paid result carries the settle receipt in _meta["x402/payment-response"]`;

// The wires the hosted connector takes in the call on this boot.
const CONNECTOR = connectorWires();
const CONNECTOR_PAYMENT = CONNECTOR.x402 && CONNECTOR.mpp ? "an x402 payment or an MPP credential" : CONNECTOR.x402 ? "an x402 payment" : CONNECTOR.mpp ? "an MPP credential" : "a payment";

const PRICING_ENTRY = `$ curl -s https://agent402.tools/api/find?q=hash+some+text
# each match carries route, price, input schema and a ready example

$ curl -s -o /dev/null -w '%{http_code}\\n' -X POST https://agent402.tools/api/hash \\
    -H 'Content-Type: application/json' -d '{"text":"hello world"}'
402   # the quote: amount "1000" = $0.001 in USDC (6 decimals), nothing charged yet`;

const P = (s) => `<p>${s}</p>`;
const C = (s) => `<code>${esc(s)}</code>`;

export const LEARN = [
  {
    slug: "x402",
    term: "x402",
    alt: ["x402 protocol", "HTTP 402 payments"],
    glossary: "x402",
    title: "x402 on Agent402: the headers, the offer and the receipt",
    guide: ["x402", "x402", "What is x402?"],
    description: "x402 on Agent402, header by header: the price in PAYMENT-REQUIRED, the signed stablecoin authorization on the retry, and the receipt on the answer.",
    summary: "x402 is an open protocol that makes HTTP 402 Payment Required a working payment flow: the server puts machine-readable payment terms in a PAYMENT-REQUIRED header, the client retries with a signed stablecoin authorization in PAYMENT-SIGNATURE, a facilitator verifies and settles it on chain, and the answer carries a PAYMENT-RESPONSE receipt.",
    sections: [
      ["The short version", [
        P(`x402 is an open protocol for paying for an HTTP request with the request itself. There is no account to open and no API key to issue: the server states a price, the client pays it, and the same URL answers. It is built for software that has to buy things without a human in the loop, which makes it a natural fit for AI agents paying for tools and data.`),
        P(`It uses three headers. ${C("PAYMENT-REQUIRED")} on a 402 response carries the offer. ${C("PAYMENT-SIGNATURE")} on the retry carries the payment. ${C("PAYMENT-RESPONSE")} on the successful answer carries the receipt, including the on-chain transaction.`),
      ]],
      ["How one payment works", [
        `<ol><li>The client calls a paid URL with no payment attached.</li><li>The server answers ${C("402 Payment Required")} with a ${C("PAYMENT-REQUIRED")} header: base64 JSON listing each accepted way to pay (scheme, network, asset, amount, recipient, validity window).</li><li>The client picks one entry and signs an authorization for exactly that amount to exactly that recipient. On EVM chains this is an EIP-3009 ${C("transferWithAuthorization")}, so the payer needs USDC but no gas.</li><li>The client repeats the request with the signed authorization in ${C("PAYMENT-SIGNATURE")}.</li><li>The server has a facilitator verify the signature, runs the request, and settles the transfer on chain.</li><li>The answer comes back with ${C("PAYMENT-RESPONSE")} naming the settlement transaction.</li></ol>`,
      ]],
      ["The offer this server sends", [
        P(`Here is the decoded ${C("PAYMENT-REQUIRED")} header from a request to ${C("POST /api/hash")}, trimmed to the Base entry. The live response lists one entry per chain this server accepts. ${C('"amount": "1000"')} is in the asset's smallest unit: USDC has 6 decimals, so this is $0.001.`),
        { code: DECODED_OFFER },
        P(`The header carries the offer, and this server also copies the same object into the JSON body, after its own fields. Another server's 402 with an empty body can still be a complete offer, because the terms are in the header.`),
      ]],
      ["Paying from code", [
        P(`A stock x402 client wraps ${C("fetch")}: it reads the 402, signs one of the offered entries and retries, so the calling code sees an ordinary 200.`),
        { code: X402_CLIENT },
      ]],
      ["What happens when a call fails", [
        P(`On this server the tool runs before settlement, and settlement completes only for a successful response. An error, a timeout or an upstream failure cancels the payment, so nothing moves. You can check it from the response you hold: no ${C("PAYMENT-RESPONSE")} header means you were not charged on x402. ${LATE_SETTLE_EXCEPTION} Send an ${C("Idempotency-Key")} header, and a retry within 10 minutes with the same key and the same payer brings the first answer back: see <a href="${KEYED_REPLAY_RULES_PATH}">the retry rules</a>.`),
      ]],
    ],
    links: [["/what-is-x402", "x402 and MPP on Agent402"], ["/x402-test", "Test your x402 client against a real 402"], ["/guides/x402-in-5-minutes", "x402 in 5 minutes"], ["/integrations/client", "agent402-client"], ["/tools/hash", "hash, the tool in the example"]],
  },
  {
    slug: "http-402",
    term: "HTTP 402 Payment Required",
    alt: ["402 status code", "402 Payment Required"],
    glossary: "http-402",
    title: "HTTP 402 Payment Required: what the status code means",
    description: "HTTP 402 Payment Required was reserved for future use for decades. Today it is the price quote in pay-per-request APIs. What a 402 means, what this server puts in one, and how to tell whether you were charged.",
    metaDescription: "HTTP 402 Payment Required is the price quote behind AI agent payments: what a 402 means, how x402 and MPP use it, and how to tell whether you were charged.",
    summary: "HTTP 402 Payment Required is the status code a server returns when a resource exists but costs money. Long reserved for future use, it is now the price quote in x402 and MPP: the 402 carries the payment terms in its headers, and the payment rides on the retry.",
    sections: [
      ["A status code that waited", [
        P(`The current HTTP specification (RFC 9110) says only that ${C("402 Payment Required")} is reserved for future use.`),
        P(`Pay-per-request protocols give it a job. A 402 now means "this resource is here, and this is what it costs". x402 puts the offer in a ${C("PAYMENT-REQUIRED")} header; MPP uses the standard ${C("WWW-Authenticate")} header with a scheme named ${C("Payment")}.`),
      ]],
      ["How an AI agent pays a 402", [
        // Read at render time: the card sentence prints only while credits are on sale, "or MPP" only while MPP is offered.
        () => { const link = (href, t) => `<a href="${href}">${t}</a>`, over = `over ${link("/learn/x402", "x402")}${mppOffered() ? ` or ${link("/learn/mpp", "MPP")}` : ""}`, puzzle = `For the pure-CPU tools it can solve the ${link("/guides/proof-of-work-free-tier", "proof-of-work puzzle")} the 402 points to and pay nothing.`;
          return P(creditsSalesEnabled()
            ? `An agent has more than one way to pay here. With a ${link("/credits", "prepaid credits key")}, bought by ${creditsPayShort()}, it sends the key with the request and gets the answer in one request, with no 402 in between. With a wallet, it signs the price the 402 names, ${over}, and sends the request again. ${puzzle}`
            : `With a wallet, an agent signs the price the 402 names, ${over}, and sends the request again. ${puzzle}`); },
      ]],
      ["What a 402 from this server contains", [
        P(`Every paid route answers an unpaid request with a 402 carrying both offers, plus a free path where one exists:`),
        { code: RAW_402 },
        `<ul><li>${C("PAYMENT-REQUIRED")}: the x402 offer, base64 JSON with one entry per accepted chain.</li><li>${C("WWW-Authenticate: Payment")}: the MPP challenges for the same price, one per method and currency (Tempo first, then Base and Celo).</li><li>${C("X-Pow-Challenge")}: on tools that accept proof-of-work, where to get a puzzle.</li></ul>`,
        P(`Reading a 402 is free: no payment is taken until a request carries a signed payment that matches one of its offers.`),
        // Read at render time: which clients get the x402 offer alone
        // (src/mpp-offer-gate.js), when MPP is offered at all.
        () => { const s = mppOfferGateSentenceIfOffered({ code: C }); return s ? P(s) : ""; },
      ]],
      ["Was I charged?", [
        P(`On this server settlement runs after the tool, and only for a successful response, so the answer to a wallet payment tells you: a 200 with a ${C("PAYMENT-RESPONSE")} header (x402) or a ${C("Payment-Receipt")} header (MPP) was paid; a failed call is answered with no receipt header, or with an x402 receipt that reads ${C("success: false")}, and is not charged. ${SETTLE_FIRST_SENTENCE ? `A call paid before it ran answers ${C("charged: true")}.` : ""} ${SETTLE_FIRST_SENTENCE} ${LATE_SETTLE_EXCEPTION} ${UNCONFIRMED_RECEIPT_EXCEPTION} A Tempo push payment is sent before the call runs, so one that is not served is recorded as a refund owed and the 402 says so (${C("refundOwed")}). A refused payment comes back as another 402; when the refusal is about the credential, the body says why.`),
      ]],
    ],
    // Read at render time: the card page is linked only while credits are on sale.
    get links() { return [["/x402-test", "See why a payment was refused"], ["/learn/x402", "x402"], ["/learn/mpp", "MPP"], ["/integrations/tollbooth", "Answer 402s on your own site"], ["/tools", "Every priced route"], ["/guides/x402-in-5-minutes", "x402 in 5 minutes"], ...(creditsSalesEnabled() ? [["/pay-per-call-api", "Pay per call by card"]] : [])]; },
  },
  {
    slug: "mpp",
    term: "MPP (Machine Payments Protocol)",
    alt: ["Machine Payments Protocol", "Payment HTTP authentication scheme"],
    glossary: "mpp",
    title: "MPP challenges and credentials: the Payment auth scheme by header",
    guide: ["mpp", "MPP", "What is MPP?"],
    description: "MPP on Agent402, header by header: WWW-Authenticate: Payment, Authorization: Payment and Payment-Receipt, with a real challenge and how to pay it.",
    summary: "MPP (the Machine Payments Protocol) carries pay-per-request payments through HTTP's standard authentication headers: a 402 challenges with WWW-Authenticate: Payment, the client answers with an Authorization: Payment credential, and the settled response returns a Payment-Receipt naming the settlement. Its evm method settles USDC by EIP-3009; its tempo method settles natively on Tempo.",
    sections: [
      ["Payment as an HTTP auth scheme", [
        P(`The web already has a way for a server to say "you need to present something before I answer": the ${C("WWW-Authenticate")} and ${C("Authorization")} headers defined in RFC 9110, the mechanism behind login prompts. MPP adds a scheme to it called ${C("Payment")}. A server challenges with ${C("WWW-Authenticate: Payment")}, the client answers with ${C("Authorization: Payment")}, and a successful answer carries a signed ${C("Payment-Receipt")}.`),
        P(`MPP and x402 express the same idea in different headers. A server can speak both on one route at one price, and every route a wallet pays on this server does.`),
      ]],
      ["Anatomy of a challenge", [
        P(`This is the challenge this server sends for ${C("POST /api/hash")}:`),
        { code: `WWW-Authenticate: Payment id="8w5V62E37kA2OiliORKf6BFEX56u4_eomTkyMpYJDeY",
  realm="agent402.tools", method="evm", intent="charge",
  request="eyJhbW91bnQiOiIxMDAwIi...", expires="2026-09-24T12:41:07.520Z",
  opaque="eyJ4NDAyIjoie1wibWF4VGltZW91dFNl..."` },
        `<ul><li>${C("method")}: how the payment settles. ${C("evm")} is an EIP-3009 USDC authorization; ${C("tempo")} is a native transfer on the Tempo chain.</li><li>${C("intent")}: ${C("charge")} is a one-off payment for this request.</li><li>${C("request")}: base64url JSON with the amount, currency, recipient and chain.</li><li>${C("id")}: a signed binding, so the server can check it minted this challenge.</li><li>${C("expires")}: after this time the challenge is no longer accepted.</li></ul>`,
        { code: MPP_REQUEST },
      ]],
      ["Paying it", [
        P(`The ${C("mppx")} client wraps ${C("fetch")} and pays whichever method it has configured. With both methods listed it can pay on Tempo or on an EVM chain from the same key.`),
        { code: MPP_CLIENT },
      ]],
      ["When a credential is refused", [
        P(`A refused credential is answered with a 402, fresh challenges and an ${C("application/problem+json")} body in the RFC 9457 shape: a ${C("type")} URL naming the reason (for example verification-failed or payment-insufficient), a title and a ${C("detail")} sentence. No payment is claimed, and the client can retry with the new challenge.`),
      ]],
    ],
    links: [["/what-is-mpp", "MPP on Agent402"], ["/guides/x402-and-mpp", "x402 and MPP on one route"], ["/mpp-marketplace", "Sellers on the MPP wire"], ["/integrations/client", "agent402-client over MPP"], ["/learn/mcp-payments", "MPP over MCP"]],
  },
  {
    slug: "agent-payments",
    metaDescription: "How an AI agent pays for a tool or an API on its own: read the price from a 402, pay from its own wallet, keep the receipt and stay inside spend limits.",
    term: "Agent payments",
    alt: ["agentic payments", "machine payments", "AI agent payments"],
    glossary: "agentic-payments",
    title: "Agent payments: how AI agents pay for APIs",
    description: `How an AI agent pays for a tool or an API on its own: read a price from a 402, pay from its own wallet or ${PREPAID}, keep a receipt, and stay inside spend limits set before anything is signed.`,
    summary: `Agent payments are how software agents buy tools and data on their own: the agent reads a price from an HTTP 402, pays per request from its own wallet (x402 or MPP) or ${PREPAID}, receives a receipt, and stays inside spend limits its operator set in advance.`,
    sections: [
      ["Why accounts do not work for agents", [
        P(`Most paid APIs assume a person: someone signs up, verifies an email, enters a card and copies an API key into a config file. An agent working through a task cannot do any of that, and giving it a long-lived key to every service it might need is both impractical and risky. What an agent can hold is a wallet with a small balance${creditsSalesEnabled() ? ", or a prepaid key its operator bought for it" : ""}.`),
        P(`Agent payments replace the account with the payment. The price is stated in the response, the agent pays for that one request, and the payer address on the settled payment is the only identity involved.`),
      ]],
      ["The pieces", [
        `<ul><li><strong>A price the agent can read.</strong> An HTTP 402 with machine-readable terms (x402's ${C("PAYMENT-REQUIRED")}, MPP's ${C("WWW-Authenticate: Payment")}), plus catalogs such as <code>/api/pricing</code> and <code>/openapi.json</code> that list prices up front.</li><li><strong>A way to pay.</strong> A stablecoin authorization signed by the agent's own key, a prepaid credits key sent as a Bearer token, or, for pure-CPU tools here, a short proof-of-work puzzle.</li><li><strong>A receipt.</strong> A header on the answer that names the settlement, so spend can be reconciled call by call.</li><li><strong>Limits.</strong> Per-call and daily ceilings enforced by the client before it signs anything.</li></ul>`,
      ]],
      ["Limits belong in the client", [
        P(`An agent that can pay can overspend, so the checks that matter run before a payment is signed. The buyer SDK, the MCP server and the AgentKit and elizaOS integrations here take a per-call ceiling and a daily or per-session ceiling and refuse a 402 that asks for more; the buyer SDK also reserves the price of a call before sending it, so concurrent calls cannot overshoot.`),
        { code: CLIENT_CAPS },
      ]],
      ["No wallet yet", [
        P(`Two paths need no wallet. Pure-CPU tools on this server accept a proof-of-work solve instead of money, a fraction of a second of CPU. ${creditsSalesEnabled() ? "For most of the rest, a prepaid card-credits key works on any paid tool except the wallet-scoped ones (memory, usage) and the routes that buy from an outside seller: the price is held before the call and debited only on a successful response." : "Finished reports and monitors can be bought by card at /reports. Everything else is paid from a wallet, which takes a few minutes to create (see Create an agent wallet)."}`),
      ]],
    ],
    links: [["/agentic-finance", "Agentic Finance"], ["/guides/create-agent-wallet", "Create an agent wallet"], ["/integrations", "Framework integrations"], ["/tools/route-execute", "route-execute: buy from another seller in one call"]],
  },
  {
    slug: "pay-per-call-api",
    term: "Pay-per-call API",
    alt: ["pay-per-request API", "per-call pricing", "usage-based API pricing"],
    glossary: "pay-per-call",
    title: "Pay-per-call APIs: pricing each request on its own",
    description: "A pay-per-call API prices each request separately and takes payment with the request, instead of a subscription or a quota behind an API key. How it works, what gets charged, and how retries and failures are handled.",
    summary: `A pay-per-call API prices every request on its own and takes payment with the request, rather than through a subscription, a quota or an API key. The price is quoted in an HTTP 402 before anything is paid, and on x402 a failed call is not charged. ${SETTLE_FIRST_SENTENCE}`,
    sections: [
      ["One request, one price", [
        P(`A pay-per-call API charges for each request individually. There is no plan to pick and no monthly minimum: the caller pays the stated price for the call it makes, and a caller who makes one request pays for one request. Prices on this server start at $0.001 per call.`),
        P(`That shape suits callers whose usage is irregular or unpredictable, which describes most agents. It also suits sellers, because a stranger can buy a single call with no onboarding.`),
      ]],
      ["The price comes first", [
        P(`Every priced route answers an unpaid request with a 402 carrying its price, so a caller always knows the cost before paying. Catalogs list the same prices ahead of time: <code>/api/pricing</code> and <code>/openapi.json</code> on this server, and ${C("/api/find")} returns the price with each match.`),
        { code: PRICING_ENTRY },
        P(`Some routes price a request by its size rather than a flat fee. The metered model routes quote each request from its body, and a buyer paying through a Permit2 allowance settles actual usage plus the per-request fixed part the quote carries (${PREPAID} is debited actual usage), under that quote.`),
      ]],
      ["What is charged, and what is not", [
        `<ul><li>A successful answer is charged once, and carries a receipt.</li><li>A failed call (an error, a timeout, an upstream outage) is not charged on x402, because settlement runs after the tool and only on success; a Tempo transfer sent before the call is recorded as owed and repaid after on-chain proof. ${SETTLE_FIRST_SENTENCE}</li><li>A retry within 10 minutes with the same ${C("Idempotency-Key")} and input replays the first answer instead of paying again ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE}</li><li>Reading the 402 quote is free.</li></ul>`,
      ]],
      ["Paying at volume", [
        P(`Signing and settling every request on chain is the right shape for occasional calls and the wrong one for thousands. ${creditsSalesEnabled() ? "Two options avoid it: a prepaid credits key (one card purchase, then a Bearer header on each call, debited per success) or, with a wallet on Base, a one-time Permit2 approval so metered calls settle actual usage plus the per-request fixed part the quote carries. Both keep the per-request price; only the settlement changes." : "With a wallet on Base, a one-time Permit2 approval lets metered calls settle actual usage plus the per-request fixed part the quote carries, under the quoted ceiling; the per-request price stays the same, only the settlement changes. A prepaid credits key bought earlier also avoids per-call signing (new keys are not on sale)."}`),
      ]],
    ],
    links: [["/pricing", "How this server prices"], ["/api/pricing", "Machine-readable prices"], ["/tools", "Our tools"], ["/integrations/client", "agent402-client"], ["/integrations/tollbooth", "Sell your own API per call"]],
  },
  {
    slug: "mcp-payments",
    metaDescription: "How paid tools work over the Model Context Protocol: a local MCP server that pays underneath, or a hosted connector that takes payment in the call.",
    term: "MCP payments",
    alt: ["paid MCP tools", "MCP tool payments"],
    glossary: "mcp",
    title: "MCP payments: how an MCP client pays for a tool call",
    description: "How paid tools work over the Model Context Protocol: a local MCP server that pays underneath with a wallet or credits key, or a hosted connector that asks for payment in the tool result and accepts the payment on the retry.",
    summary: `MCP payments let an assistant pay for a tool call made over the Model Context Protocol, either through a local MCP server that signs payments underneath (a wallet, or ${PREPAID}) or through a hosted connector that asks for payment in the tool result and accepts ${CONNECTOR_PAYMENT} in _meta on the retry.`,
    sections: [
      ["Two places payment can happen", [
        P(`The Model Context Protocol lets an assistant discover and call tools. It does not itself say how a tool gets paid for, so there are two practical patterns, and this server supports both.`),
        `<ol><li><strong>A local MCP server pays underneath.</strong> The assistant talks to a stdio server on your machine (${C(`npx -y agent402-mcp@${AGENT402_MCP_VERSION}`)}). When a tool call hits a 402, that server pays it with the key you configured and returns the result. The assistant never sees the payment.</li><li><strong>A hosted connector asks, and the client pays.</strong> The assistant talks to a remote MCP endpoint (${C("https://agent402.tools/mcp")}). A wallet-only tool answers with the payment offer attached, and a client that speaks ${CONNECTOR.phrase || "x402 or MPP, where the instance takes one in the call,"} pays and repeats the call.</li></ol>`,
      ]],
      ["The local server", [
        P(`Configure one of three things: ${C("AGENT_KEY")} (an EVM key holding USDC, signing x402 payments), ${C("AGENT402_CREDITS_KEY")} (${creditsSalesEnabled() ? "a prepaid card-credits key" : "a prepaid card-credits key bought earlier"}, sent as a Bearer token and debited only on success), or nothing. With only a credits key, or with nothing, the pure-CPU tools run free through proof-of-work. ${C("AGENT402_MAX_PER_CALL")} and ${C("AGENT402_BUDGET")} are checked before any payment is signed.`),
        { code: `{
  "mcpServers": {
    "agent402": {
      "command": "npx",
      "args": ["-y", "agent402-mcp@${AGENT402_MCP_VERSION}"],
      "env": { "AGENT_KEY": "0xYOUR_FUNDED_KEY", "AGENT402_MAX_PER_CALL": "0.05" }
    }
  }
}` },
        P(`<strong>Use a new wallet holding only a few dollars of USDC. Never your main wallet.</strong> ${getWalletHtml({ code: C })}`),
      ]],
      ["The hosted connector", [
        P(`On the hosted connector the pure-CPU tools run free (rate-limited). A paid tool called without payment returns a readable tool result, so a host that pays neither wire still shows the user something useful.${CONNECTOR.names.length ? "" : ` ${connectorPayText({ code: C })}`}`),
        ...(CONNECTOR.x402 ? [
          P(`<strong>Over x402.</strong> That first result is an error result whose first text block is the x402 PaymentRequired as JSON. An x402 MCP client signs one of its accepts and calls again with the payment in ${C(X402_MCP_PAYMENT_KEY)}; the paid result carries the settle receipt in ${C(X402_MCP_RECEIPT_KEY)}. A free tool at its rate limit answers with its x402 offer too, so a call that pays is served past the limit.${connectorLongCallText({ code: C })}`),
          { code: MCP_X402_ASK },
        ] : []),
        ...(CONNECTOR.mpp ? [
          P(`<strong>Over MPP.</strong> The same result carries the MPP challenges in ${C('_meta["org.paymentauth/payment-required"]')}. An MCP client wrapped with mppx's ${C("McpClient.wrap()")} reads the challenges, pays, and retries with the credential in ${C('_meta["org.paymentauth/credential"]')}; the result comes back with ${C('_meta["org.paymentauth/receipt"]')}. A credential that is refused is JSON-RPC error ${C("-32043")}.${CONNECTOR.x402 ? " A call that carries both is settled over MPP." : ""}`),
          { code: MCP_ASK },
        ] : []),
        P(`Behind the connector the call is replayed against the same paid HTTP route an HTTP client would use, so the price, the settlement rules and the receipt are identical either way.`),
      ]],
    ],
    links: [["/integrations/mcp", "agent402-mcp"], ["/guides/agent-hosts", "Config blocks for every MCP host"], ["/learn/mpp", "MPP"], ["/docs#add", "Add to Claude"], ["/tools/search", "search, a flagship MCP tool"]],
  },
];

export const learnSlugs = () => LEARN.map((l) => l.slug);
export const learnBySlug = (slug) => LEARN.find((l) => l.slug === slug) || null;
/** glossary id -> learn slug, read by /glossary to link each term to its page. */
export const LEARN_BY_GLOSSARY_ID = Object.fromEntries(LEARN.map((l) => [l.glossary, l.slug]));

const LEARN_CSS = `
.lp-body{max-width:var(--measure)}
.lp-body p,.lp-body li{font-size:var(--fs-lg);line-height:1.7;color:var(--muted)}
.lp-body p{margin:0 0 var(--sp-4)}
.lp-body ul,.lp-body ol{padding-left:var(--sp-5);margin:0 0 var(--sp-4h)}
.lp-body li{margin:0 0 var(--sp-2)}
.lp-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-2xl);letter-spacing:-.02em;margin:var(--sp-7) 0 var(--sp-3h);color:var(--ink)}
.lp-body code{font-family:var(--font-mono);font-size:var(--fs-code-inline);color:var(--ink)}
.lp-body strong{color:var(--ink)}
.lp-links a{color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent)}p.lp-links a{white-space:nowrap}
`;

function renderBlock(b) {
  if (typeof b === "function") return renderBlock(b());
  if (typeof b === "string") return b;
  if (b && b.code) return codeBlock(`<code>${esc(b.code)}</code>`, { html: true, style: "margin:0 0 var(--sp-4h)" });
  return "";
}

export function learnPage(baseUrl, slug) {
  const l = learnBySlug(slug);
  if (!l) return null;
  const canonical = `${baseUrl}/learn/${l.slug}`;
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Learn", "/learn"], [l.term, `/learn/${l.slug}`]]);
  const termLd = {
    "@context": "https://schema.org",
    "@type": "DefinedTerm",
    "@id": `${canonical}#term`,
    name: l.term,
    alternateName: l.alt,
    description: l.summary,
    url: canonical,
    inDefinedTermSet: { "@type": "DefinedTermSet", "@id": `${baseUrl}/glossary#set`, name: "Agentic Finance (AIFI) glossary", url: `${baseUrl}/glossary` },
  };
  const articleLd = {
    "@context": "https://schema.org",
    "@type": "Article",
    headline: l.title,
    description: l.description,
    url: canonical,
    about: { "@id": `${canonical}#term` },
    author: siteOrgRef(baseUrl),
    publisher: siteOrgRef(baseUrl),
  };
  const sections = l.sections.map(([h, blocks]) => `<h2>${esc(h)}</h2>\n${blocks.map(renderBlock).join("\n")}`).join("\n");
  const others = LEARN.filter((x) => x.slug !== l.slug).map((x) => `<a href="/learn/${x.slug}">${esc(x.term)}</a>`).join(" &middot; ");
  const body = `
  <article class="ml-col ml-col-1000">
    ${crumbs.nav}
    <h1 class="ml-h1-display" style="max-width:var(--measure);">${esc(l.term)}</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--ink);margin:0 0 var(--sp-2);max-width:var(--measure);">${esc(l.summary)}</p>
    ${l.guide && guideText("shown") ? `<p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0 0 var(--sp-2);max-width:var(--measure);">For an explainer on ${esc(l.guide[1])}, read ${guideLink(GUIDE_EXPLAINERS[l.guide[0]], esc(l.guide[2]))} on ${GUIDE_SITE_NAME}.</p>` : ""}
    <div class="lp-body">
${sections}
      <h2>Related</h2>
      <ul class="lp-links">${l.links.map(([href, label]) => `<li><a href="${esc(href)}">${esc(label)}</a></li>`).join("")}<li><a href="/glossary#${esc(l.glossary)}">Glossary entry</a></li></ul>
      <p class="lp-links" style="font-size:var(--fs-md);">More explainers: ${others}</p>
    </div>
  </article>
  ${ledgerFooterCompact()}`;
  return ledgerShell({ title: l.title, description: firstFit([l.metaDescription, l.description]) || l.description, canonical, baseUrl, activePath: "/agentic-finance", extraCss: LEARN_CSS, jsonLd: [crumbs.ld, termLd, articleLd], body, article: articleDates(`/learn/${l.slug}`) });
}

export function learnIndex(baseUrl) {
  const canonical = `${baseUrl}/learn`;
  const title = "Learn: how AI agents pay for APIs over x402 and MPP";
  const description = "Explainers for the protocols behind pay-per-request APIs for AI agents: x402, HTTP 402, MPP, agent payments, pay-per-call pricing and MCP payments.";
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Learn", "/learn"]]);
  const listLd = {
    "@context": "https://schema.org",
    "@type": "ItemList",
    name: "Learn",
    itemListElement: LEARN.map((l, i) => ({ "@type": "ListItem", position: i + 1, url: `${baseUrl}/learn/${l.slug}`, name: l.term })),
  };
  const cards = LEARN.map((l) => `<a href="/learn/${l.slug}" class="ml-card">
      <h2 style="font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);margin:0 0 var(--sp-2);">${esc(l.term)}</h2>
      <p style="font-size:var(--fs-base);line-height:1.6;color:var(--muted);margin:0;">${esc(l.summary)}</p>
    </a>`).join("\n");
  const body = `
  <section style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-8);">
    ${crumbs.nav}
    <h1 class="ml-h1-display">How agents pay for APIs</h1>
    <p style="font-size:var(--fs-lg);line-height:1.6;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-6);">Six explainers, each with a working example. For one-paragraph definitions of every term, see the <a href="/glossary" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">glossary</a>; to wire payments into a framework, see <a href="/integrations" style="color:var(--ink);text-decoration:none;border-bottom:1px solid var(--accent);">integrations</a>.${guideText(` For an explainer on x402 and MPP, read ${guideLink(GUIDE_SITE, GUIDE_SITE_NAME)}.`)}</p>
    <div class="lr-cards ml-grid ml-grid-2">
${cards}
    </div>
  </section>
  ${ledgerFooterCompact()}`;
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/agentic-finance", jsonLd: [crumbs.ld, listLd], body });
}
