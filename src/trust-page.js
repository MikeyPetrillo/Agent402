// /trust - how the hosted service handles data and incidents, one claim per
// line, each linked to the surface or the code that shows it.
//
// Every figure on this page is read from the module that runs it (backup
// hour, retention and staleness from src/backup.js, the cache window from
// src/idempotency-store.js, the HSTS header from src/security-headers.js),
// and scripts/test-trust-page.js pins every other statement to its source:
// each provider named here is named in the privacy policy and called from
// src/, the outside probe's schedule is the Worker's cron, the restore
// suites sit in a CI lane, and the alarm words are the ones the pagers read.
import { KEYED_REPLAY_WHO, KEYED_REPLAY_ELSE } from "./idempotency-limits.js";
import { siteOrgRef } from "./site-org.js";
import { noAccountsSentence } from "./credits-sales.js";
import { ledgerShell, ledgerFooterCompact, esc, breadcrumbTrail, HOME_CRUMB } from "./ledger-chrome.js";
import { repoUrl } from "./repo-link.js";
import { backupKeepDays, backupUtcHour, backupStaleHours, RETENTION_GRACE_DAYS } from "./backup.js";
import { IDEM_TTL_MS } from "./idempotency-store.js";
import { keptAnswerCopiesOn } from "./idempotency-durable.js";
import { ALWAYS_HEADERS } from "./security-headers.js";
import { gatewayOfferPublic } from "./gateway-nanopayments.js";
import { directUpstreamConfigured, directUpstreamName } from "./gateway-direct-upstream.js";
import { COMPANY_MAILBOXES } from "./company.js";
import { CONFORMANCE_PATH } from "./conformance-path.js";
import { REFUND_TERMS_PATH } from "./refund-terms-path.js";
import { TOOL_RELIABILITY_PATH, TOOL_RELIABILITY_WINDOW_HOURS, TOOL_RELIABILITY_MIN_SAMPLE, toolReliabilityEnabled } from "./tool-reliability.js";
import { receiptsServed, RECEIPT_HEADER, RECEIPT_KEYS_PATH, RECEIPT_VERIFY_PATH, RECEIPT_SSE_COMMENT, RECEIPT_URL_HEADER, RECEIPT_FETCH_PATH } from "./receipt-signing.js";
import { referralOffered } from "./referral-gate.js";
import { OP_SESSION_TTL_MS, opSessionIdleMs, durationWords } from "./operator-session-limits.js";
import { BREACH_NOTICE_SENTENCE } from "./breach-notice.js";
import { proseHtml } from "./prose-html.js";
import { cdnRumOn } from "./cdn-rum.js";
import { newsletterTrustRows } from "./newsletter-copy.js";
import { weeklyNoteTrustRows } from "./seller-weekly-note-legal.js";
import { pushAll } from "./spread-safe.js";
export { BREACH_NOTICE_SENTENCE };

/** The processors the server sends buyer data to, as the privacy policy names
 *  them. `gets` is what each receives; the guard checks every entry of
 *  `providers` against the rendered privacy policy and a call site in src/. */
export function trustSubprocessors() {
  const rows = [
    { category: "Hosting and object storage", name: "Railway", providers: ["Railway"], gets: "Everything the service stores, the nightly backups and any copy of a large kept answer (each encrypted before upload)" },
    { category: "Network edge", name: "Cloudflare", providers: ["Cloudflare"], gets: "Every request to the site and its answer, with the caller's IP address and request headers, on the way to and from our server" },
    { category: "Card payments", name: "Stripe", providers: ["Stripe"], gets: "Card details on its hosted checkout, the email entered there; when the optional Stripe ledger mirror is on, settled on-chain payments (wallet address, transaction id, amount) for bookkeeping, with no email or card data" },
    { category: "Transactional email", name: "ZeptoMail, with Resend as a fallback", providers: ["ZeptoMail", "Resend"], gets: "The address and the message: report links, monitor reports, alerts" },
    { category: "AI models", name: "OpenAI, and model operators via OpenRouter", providers: ["OpenAI", "OpenRouter"], gets: "Prompts and inputs to the /v1 endpoints, model-backed tools and report synthesis" },
    // The same switch that prints the privacy policy's Third parties item.
    ...(directUpstreamConfigured() ? [directInferenceRow(directUpstreamName())] : []),
    { category: "Web search and data", name: "Brave Search API, the X API", providers: ["Brave Search API", "X API"], gets: "The query, URL, handle or post id a search tool is given" },
    // Not a tool of its own: the search behind report products and /v1 web searches (the web plugin's engine).
    { category: "Report and model web search", name: "Exa, through OpenRouter", providers: ["Exa", "OpenRouter"], gets: "The search queries a report product or a /v1 call that searches the web makes" },
    { category: "Tool routing", name: "TypeSafe", providers: ["TypeSafe"], gets: "The task text given to route and decide, what you send to judge, /v1/decisions and loop-gate, and demand board text" },
    { category: "Payment verification", name: "Coinbase CDP and per-chain facilitators, Tempo's relay", providers: ["Coinbase CDP", "Tempo's relay"], gets: "The signed payment, to verify and settle it" },
    { category: "Sanctions screening", name: "Tempo's transfer data feed", providers: ["Tempo's transfer data feed"], gets: "A paying wallet address, to read its recent inbound transfers" },
    { category: "Site analytics", name: "Google Analytics (advertising features off), PostHog", providers: ["Google Analytics", "PostHog"], gets: "Page visits and browser details, relayed to PostHog by our server without your IP address. PostHog also receives the server's service events: tool name, HTTP status, price, settlement chain, a keyed hash of the paying wallet (never the address), the first word of the caller's User-Agent, a keyed hash of one declared input field and our error message" },
  ];
  // The page-speed beacon (src/cdn-rum.js): a row exactly while a valid site
  // token turns it on, the predicate the pages' loader and /privacy read. It
  // measures visits to our own site, where we are the controller, so /dpa
  // does not list it (controllerOnly, src/dpa.js dpaSubprocessors).
  if (cdnRumOn()) rows.push({ category: "Page-speed measurement", name: "Cloudflare Web Analytics", providers: ["Cloudflare Web Analytics"], controllerOnly: true, gets: "For a visitor outside the EU, the EEA, the UK and Switzerland: the page opened, the page that linked to it, the country, device type, browser and operating system, and the page's load and performance timings, collected without cookies" });
  pushAll(rows, newsletterTrustRows());
  pushAll(rows, weeklyNoteTrustRows());
  if (gatewayOfferPublic()) rows.push({ category: "Batched payments", name: "Circle Gateway", providers: ["Circle Gateway"], gets: "A batched payment, verified and settled off chain" });
  return rows;
}

/** The direct inference provider's row, worded as the privacy policy's
 *  Third parties item: named when DIRECT_UPSTREAM_NAME is set. */
function directInferenceRow(name) {
  return { category: "AI models (direct)", name: name || "A direct inference provider", providers: [name || "direct inference provider"], gets: "The messages and generation settings of a chat call to a listed model on the /v1 chat endpoints, served instead of OpenRouter, with zero data retention requested" };
}

/** True when every configured live store (the state database, Redis) is named
 *  by a host on the hosting platform's private network (`*.railway.internal`),
 *  which has no public route. The page says so only while this holds. */
export function storesOnPrivateNetwork(env = process.env) {
  const urls = [env.STATE_DATABASE_URL, env.REDIS_URL].map((u) => String(u || "").trim()).filter(Boolean);
  if (!urls.length) return false;
  return urls.every((u) => { try { return /\.railway\.internal$/i.test(new URL(u).hostname); } catch { return false; } });
}

/** Where a balance read or a payment check on an EVM chain or Solana goes:
 *  recipients of a wallet address or a transaction id, not processors of a
 *  customer's data, so they sit under the table and not in it. */
export const CHAIN_NODE_SENTENCE = "To read a paying wallet's balance or to confirm a payment, the server sends the wallet address or the transaction id to a node of that chain: public RPC nodes (PublicNode among them) and, where a key is configured, Alchemy.";

const HSTS = (ALWAYS_HEADERS.find(([k]) => k === "Strict-Transport-Security") || [])[1] || "";
/** The HSTS max-age in whole years, read from the header every answer carries. */
export function hstsYears() {
  const m = /max-age=(\d+)/.exec(HSTS);
  return m ? Math.floor(Number(m[1]) / (365 * 86400)) : 0;
}
const NUM = ["zero", "one", "two", "three", "four", "five", "six", "seven"];
const words = (n) => NUM[n] || String(n);
const hh = (h) => `${String(h).padStart(2, "0")}:00 UTC`;

export function trustPage(baseUrl) {
  const canonical = `${baseUrl}/trust`;
  const title = "Trust at Agent402";
  const description = "How to verify a paid call end to end, and how the hosted service handles buyer data, backups, incidents, refunds and security reports.";
  const keep = backupKeepDays(), hour = backupUtcHour(), stale = backupStaleHours();
  const cacheMin = Math.round(IDEM_TTL_MS / 60000);
  // While a copy of a large kept answer is made in object storage (the store's
  // own predicate, src/idempotency-durable.js): the stores row and the
  // encryption sentence about that copy print only then, so a self-host or a
  // server with no bucket names no store it does not have.
  const copies = keptAnswerCopiesOn();
  const years = hstsYears();
  const link = (href, label) => `<a href="${esc(href)}" style="color:var(--ink);">${label}</a>`;
  const code = (t) => `<code style="font-family:var(--font-mono);font-size:var(--fs-code-inline);">${esc(t)}</code>`;
  const table = (heads, rows) => `<div style="overflow-x:auto;margin:0 0 var(--sp-3h);max-width:var(--measure);"><table class="tr-table">
<thead><tr>${heads.map((h) => `<th scope="col">${esc(h)}</th>`).join("")}</tr></thead>
<tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
  const subs = trustSubprocessors();
  const step = (t) => `<li style="margin:0 0 var(--sp-2);padding-left:var(--sp-1);">${t}</li>`;
  const SECTIONS = [
    {
      id: "verify",
      h: "Verify a paid call",
      p: [
        `Verify what an agent paid for and received, one call end to end, from public records and with no account:`,
        `<div><ol style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3h);padding-left:var(--sp-5);">${[
          step(`Before paying, the 402 names the price, the network, the asset and the ${code("payTo")} address; ${link("/.well-known/x402", code("/.well-known/x402"))} lists the same addresses.`),
          step(`A settled x402 answer carries ${code("PAYMENT-RESPONSE")}: base64 JSON whose ${code("success")}, ${code("transaction")}, ${code("network")} and ${code("payer")} fields name the settlement. An MPP answer carries ${code("Payment-Receipt")}, whose ${code("reference")} names the payment.`),
          step(`Look up ${code("transaction")} on that network's block explorer: a stablecoin transfer from ${code("payer")} to the ${code("payTo")} the 402 named. A batched payment names its batch transfer instead.`),
          step(`Hash the exact bytes you received with sha256. To keep that digest beside the payment on chain, send the transaction to ${code("POST /api/attest")} from the paying EVM wallet; ${code("POST /api/receipts")} returns that wallet's settled calls with each transaction and response digest.`),
          step(`Open ${link(CONFORMANCE_PATH, code(CONFORMANCE_PATH))}, find the row whose ${code("id")} names the rail and network you paid on, and read its ${code("receipt")}, ${code("settleAfterAnswer")} and ${code("refundOnChargedFailure")} cells. ${receiptsServed() ? `Where its ${code("signedReceipt")} cell reads true, the answer also carries ${code(RECEIPT_HEADER)}: a compact JWS this server signs over the route, the request, the sha256 of the answer, the price, the rail, the payer, the address paid and the settlement, sent only after the payment settled. A streamed answer ends with a ${code(`: ${RECEIPT_SSE_COMMENT} <receipt>`)} server-sent comment line, which event-stream parsers skip, over every byte streamed before it (and an ${code(RECEIPT_HEADER)} trailer when you send ${code("TE: trailers")}); any streamed answer's head names ${code(RECEIPT_URL_HEADER)}, where ${code(`GET ${RECEIPT_FETCH_PATH}/<token>`)}, with the token that header names, answers the same receipt once it finished; a prepaid credits call's receipt names the key's id and its debit; a card-bought report's receipt is on its page and in its email; a monitor subscription gets one for each paid period, the first and every renewal, by card or over MPP, signed once the payment is final and shown with its period statement on the subscription's confirmation page or status link and in its monitor emails. Check it against the keys at ${link(RECEIPT_KEYS_PATH, code(RECEIPT_KEYS_PATH))}, or send it to ${code(`POST ${RECEIPT_VERIFY_PATH}`)} (free).${referralOffered() ? " A tool bought through a referral link carries no signed receipt from this server; the payment's transaction on chain is its record." : ""}` : `${code("signedReceipt")} reads false on every paid rail: the receipt is the settlement's own record, with no signature added by this server.`}`),
        ].join("")}</ol></div>`,
        `A re-send with the same ${code("Idempotency-Key")}, route and body within ${cacheMin} minutes replays the served answer (except a stream) without a second charge ${KEYED_REPLAY_WHO}. ${KEYED_REPLAY_ELSE} For an outside x402 seller the router buys from, ${code("/api/index?seller=<host>")} shows its crawl history, the live probe of its paywall and the router's verdict on paying it.`,
      ],
      links: [[CONFORMANCE_PATH, "Conformance JSON"], ["/proof", "Receipts"], ["/api/reliability", "Reliability"]],
    },
    {
      h: "Subprocessors",
      p: [
        `These providers receive buyer data, each only for the purpose listed. The privacy policy describes each in full.`,
        table(["Category", "Provider", "What it receives"], subs.map((s) => [esc(s.category), esc(s.name), proseHtml(s.gets, esc)])),
        `A tool that fetches a URL or reads a public data source sends that site what the lookup needs. When route-and-execute or a decision buys from an outside seller to resell its answer, that seller receives the request it needs to answer, sent and paid for by us.`,
        CHAIN_NODE_SENTENCE,
      ],
      links: [["/privacy", "Privacy policy"]],
    },
    {
      h: "What we store, and where",
      p: [
        table(["Store", "What it holds", "Kept"], [
          ["State database (Postgres)", "The sales and refund ledgers, card-purchase records, monitor and alert subscriptions, wallet-keyed memory, async job and task results", `Per record class, as the ${link("/privacy", "privacy policy")} lists`],
          ["Redis", "Shared rate-limit and free-trial counters, the cached answer to an identical retry, and a money record whose database write has not landed yet", `Counters for their window (one hour, or 24 hours for the free trial's daily allowance); cached answers up to ${cacheMin} minutes; a money record until its database write commits`],
          ["Backups (separate object storage)", "A nightly copy of the state database", `${keep} days`],
          ["Database disk snapshots (hosting provider)", "A daily snapshot of the state database's disk, taken and kept by the hosting provider", "Each deleted within a week"],
          ...(copies ? [["Kept-answer copies (object storage)", "An encrypted copy of a paid answer over 1 MB while it is kept for a repeat; the key to each copy is kept in Redis, not with the copy", "As long as the answer is kept; a copy left behind is deleted within minutes, or by the storage's retention rule within two days"]] : []),
          ["Operational logs", "Request paths and status codes", "The hosting platform's log retention"],
        ]),
        `Operator surfaces answer only to the operator's token, and a browser operator session ends after ${durationWords(opSessionIdleMs())} without a request and after ${durationWords(OP_SESSION_TTL_MS)} at most. The addresses and credentials of the database and Redis are settings on the host, never in the repository.${storesOnPrivateNetwork() ? " The server reaches the live database and Redis over the hosting platform's private network." : ""}`,
        `${noAccountsSentence("No accounts and no passwords.")} Tool inputs are processed in memory and not stored, except where the privacy policy says otherwise.`,
      ],
      links: [["/privacy", "Retention"], [repoUrl("blob/main/src/ledger-journal-redis.js"), "Journal code"]],
    },
    {
      h: "Encryption",
      p: [
        `In transit: every answer carries ${code(`Strict-Transport-Security: ${HSTS}`)}, so a browser that has seen it reaches agent402.tools over HTTPS only, for ${words(years)} years.`,
        `At rest: each nightly backup object is encrypted on our server with AES-256-GCM before upload, so the storage holds ciphertext. In production the ${code("backup")} word on ${link("/api/gateway-status", "/api/gateway-status")} reads ${code("unencrypted")} if the key is missing, and that pages. A prepaid credits key is stored only as a hash. Links we email (confirmations, unsubscribes, monitor management) are HMAC-signed with dedicated secrets and verified in constant time.`,
        ...(copies ? [`A copy of a large kept answer is encrypted the same way before upload, under a key made for that one copy.`] : []),
      ],
      links: [[repoUrl("blob/main/src/security-headers.js"), "Headers code"], [repoUrl("blob/main/src/backup.js"), "Backup code"]],
    },
    {
      h: "Backups and restore tests",
      p: [
        `The server copies every table of the state database to separate object storage once a night, in one consistent snapshot, starting at ${hh(hour)}, and each copy is deleted by the storage's retention rule after ${keep} days. The ${code("backup")} word reads ${code("stale")} when no run has succeeded in ${stale} hours, ${code("failed")} or ${code("held")} when a run did not finish, and ${code("not-expiring")} when a copy is still stored more than ${RETENTION_GRACE_DAYS} days past those ${keep} days; both outside observers page on each word. The hosting provider also takes a daily snapshot of the database's disk and deletes each within a week.`,
        `Every change runs the restore tests before it merges: one decrypts and restores every object shape the nightly run writes, another restores state tables into a fresh Postgres schema and checks they come back equal.`,
      ],
      links: [["/api/gateway-status", "Backup word"], [repoUrl("blob/main/scripts/state-restore.js"), "Restore script"]],
    },
    {
      h: "Incidents and status",
      p: [
        `${link("/status", "/status")} shows only what two observers outside production saw: a scheduled heartbeat and an outside probe that runs every five minutes. A day with no observation shows as no data. Service alarms are public words on ${link("/api/gateway-status", "/api/gateway-status")}, and the observers page the operator on the ones that need a person, one issue per alarm.`,
        `A paid call that was charged but failed is recorded as a debt in the refund ledger and repaid only after the charge is proven on chain. Once a debt has waited past a short grace period, the ${code("refundsOwed")} word reads ${code("owed")} and pages until it is repaid. A card report that fails to generate is refunded to the card.`,
        `${BREACH_NOTICE_SENTENCE} We write to the email a buyer gave us (a card purchase, a monitor or an alert); a buyer who pays from a wallet gives us no contact address. The notice a business customer receives is set out in the ${link("/dpa", "data processing addendum")}.`,
        ...(toolReliabilityEnabled() ? [`${link(TOOL_RELIABILITY_PATH, code(TOOL_RELIABILITY_PATH))} lists every tool with its success rate and median and 95th percentile latency over the last ${words(Math.round(TOOL_RELIABILITY_WINDOW_HOURS / 24))} days, each marked measured or not enough data. A tool with fewer than ${TOOL_RELIABILITY_MIN_SAMPLE} calls in the window reads not enough data, with no figure; an input the caller got wrong is not counted against the tool.`] : []),
      ],
      links: [["/status", "Status"], ["/api/gateway-status", "Alarm words"], ...(toolReliabilityEnabled() ? [[TOOL_RELIABILITY_PATH, "Per-tool reliability"]] : [])],
    },
    {
      h: "Payment conformance",
      p: [
        `${link(CONFORMANCE_PATH, code(CONFORMANCE_PATH))} lists each payment rail this server accepts and, for each, whether it settles after a successful answer, honors an idempotency key and the x402 payment-identifier, guards against a replayed credential, repays a charged failure and how, forgives a hang-up, screens the payer and returns a receipt. Each cell is computed at request time from the serving code and its switches, and the document carries the refund terms as data, in the words of the ${link("/terms", "terms")}.`,
        `${link(REFUND_TERMS_PATH, code(REFUND_TERMS_PATH))} states, per rail, whether an error answer is charged, whether a hang-up is forgiven and how a charged failure is repaid, with the rules of the refund ledger, prepaid credits and card reports, read from the same switches. Every first-contact 402 links it.`,
        `While a sanctions list is loaded, every rail that carries a payer address screens it against the OFAC SDN list before the paid route runs: the signed payer on an EVM chain, the signers on Solana, Stellar and Algorand, the paying wallet on Tempo. While no list is loaded, Tempo direct settlement is not offered and every other screen fails open: those payments are served unscreened, as is an EVM payment whose payer the screen cannot read. The ${code("sanctionsScreen")} word on ${link("/api/gateway-status", code("/api/gateway-status"))} reads ${code("missing")} while no list is loaded, and each row's ${code("sanctionsScreening")} cell says which case holds right now and names the ${code("identifier")} it reads. A payer that is not listed is never refused by the screen. A card payment and a prepaid credits key carry no payer address, so their cells say there is none.`,
      ],
      links: [[CONFORMANCE_PATH, "Conformance JSON"], [REFUND_TERMS_PATH, "Refund terms JSON"], [repoUrl("blob/main/src/conformance.js"), "Conformance code"]],
    },
    {
      h: "Security reports",
      p: [
        `Report a vulnerability through a private advisory on GitHub or by email to ${link(`mailto:${COMPANY_MAILBOXES.security}`, esc(COMPANY_MAILBOXES.security))}. We acknowledge within two business days, fix through the same CI pipeline every change goes through, and note the fix in the ${link("/changelog", "changelog")} once it has shipped. Every heartbeat checks for reports waiting in triage and raises an alert past a set limit.`,
      ],
      links: [["/security", "Security"], [repoUrl("security/advisories/new"), "Private advisory"], ["/.well-known/security.txt", "security.txt"]],
    },
  ];
  const crumbs = breadcrumbTrail(baseUrl, [HOME_CRUMB, ["Trust", "/trust"]]);
  const body = `
<header style="border-bottom:1px solid var(--hairline);">
  <div style="max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6) var(--sp-7);">
    ${crumbs.nav}
    <h1 class="ml-h1-display" style="max-width:var(--measure);">Trust at Agent402.</h1>
    <p style="font-size:var(--fs-lg);line-height:1.55;color:var(--muted);max-width:var(--measure);margin:0;">How to verify a paid call end to end, and how the hosted service handles data and incidents. Each statement links to the page, the live surface or the code that shows it.</p>
  </div>
</header>
${SECTIONS.map((s) => `
<section${s.id ? ` id="${esc(s.id)}"` : ""} style="max-width:1180px;margin:0 auto;padding:var(--sp-7) var(--sp-6) 0;scroll-margin-top:90px;">
  <div style="display:grid;grid-template-columns:260px minmax(0,1fr);gap:var(--sp-6);padding-bottom:var(--sp-7);border-bottom:1px solid var(--hairline);" class="tr-2col">
    <h2 style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--accent);font-weight:700;margin:var(--sp-1) 0 0;">${esc(s.h)}</h2>
    <div>
      ${s.p.map((p) => p.startsWith("<div") ? p : `<p style="font-size:var(--fs-lg);line-height:1.65;color:var(--muted);max-width:var(--measure);margin:0 0 var(--sp-3h);">${p}</p>`).join("")}
      <div class="tr-links ml-taprow" style="display:flex;gap:var(--sp-4h);flex-wrap:wrap;">${s.links.map(([href, label]) => `<a href="${esc(href)}" style="font-family:var(--font-mono);font-size:var(--fs-sm);color:var(--ink);text-decoration:none;border-bottom:1px solid var(--ink);padding-bottom:var(--sp-0h);">${esc(label)} →</a>`).join("")}</div>
    </div>
  </div>
</section>`).join("")}
${ledgerFooterCompact()}`;
  const extraCss = `@media (max-width:900px){.tr-2col{grid-template-columns:minmax(0,1fr)!important}}
.tr-table{border-collapse:collapse;width:100%;font-size:var(--fs-md);line-height:1.4}
.tr-table th{font-family:var(--font-mono);font-size:var(--fs-2xs);text-transform:uppercase;letter-spacing:.12em;color:var(--faint);font-weight:500;text-align:left;padding:var(--sp-2) var(--sp-3) var(--sp-2) 0;border-bottom:1px solid var(--hairline)}
.tr-table td{color:var(--muted);vertical-align:top;padding:var(--sp-2) var(--sp-3) var(--sp-2) 0;border-bottom:1px solid var(--hairline)}
.tr-table td:first-child{color:var(--ink)}`;
  const jsonLd = [
    crumbs.ld,
    { "@type": "WebPage", "@id": canonical, name: title, description, publisher: siteOrgRef(baseUrl) },
  ];
  return ledgerShell({ title, description, canonical, baseUrl, activePath: "/trust", extraCss, jsonLd, body });
}
