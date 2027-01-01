// The receipt log's public surfaces: the page, the list as JSON and the proof
// route (registered by src/server.js only while RECEIPT_LOG is on).
//
// What these show: per UTC day, the day, the day's root and where the daily
// job publishes it. Not how many receipts a day held: that number is not
// public (src/receipt-log.js PUBLISH_DAY_COUNT). A proof is answered only to
// a caller that presents the receipt itself, and holds only that receipt's
// place and the hashes beside its path. No surface lists receipts, payers,
// routes or prices, and none answers before a day is sealed, so nothing here
// moves as calls happen.
import express from "express";
import { ledgerShell, ledgerFooterCompact, esc } from "./ledger-chrome.js";
import { repoUrl } from "./repo-link.js";
import { isHostedService } from "./operator-identity.js";
import { RECEIPT_KEYS_PATH, RECEIPT_HEADER, verifyReceipt } from "./receipt-signing.js";
import { RECEIPT_STORE_DAYS } from "./receipt-store.js";
import { RECEIPT_LOG_PAGE_PATH, RECEIPT_LOG_LIST_PATH, RECEIPT_LOG_PROOF_PATH, RECEIPT_LOG_CHAIN, RECEIPT_LOG_DATA_BRANCH } from "./receipt-log-switch.js";
import { isLogDay, LEAF_TAG, DAY_TAG, COMMITMENT_PREFIX, RECEIPT_LOG_VERSION, TREE_DEPTH } from "./receipt-log-tree.js";
import { publicDays, publicDayOf, inclusionProof, PUBLISH_DAY_COUNT } from "./receipt-log.js";

/** The checking rules as the list states them (the same rules as src/receipt-log-tree.js). */
export const HASHING_RULES = Object.freeze({
  hash: "SHA-256",
  receiptHash: "SHA-256 of the receipt exactly as issued (the compact JWS, as ASCII bytes)",
  leaf: `SHA-256(0x00 || "${LEAF_TAG}" || 0x00 || day || receiptHash), day as ten ASCII bytes YYYY-MM-DD`,
  node: "SHA-256(0x01 || left || right)",
  proof: `a place (index) and exactly ${TREE_DEPTH} sibling hashes, bottom up. Start from the leaf; at step k (from 0) the sibling goes on the left when bit k of the index is 1, else on the right`,
  root: `SHA-256(0x03 || "${DAY_TAG}" || 0x00 || day || the hash after step ${TREE_DEPTH - 1})`,
  commitment: `${COMMITMENT_PREFIX}:<day>:<root as 64 hex characters>`,
  sameLength: `every day's tree has the same depth, and every proof the same length, whatever the day held`,
});

const branchUrl = (path = "receipt-log") => repoUrl(`tree/${RECEIPT_LOG_DATA_BRANCH}/${path}`);
/**
 * Is the repository these pages link the one this server's roots are copied to? Yes on the hosted service, and
 * on a server whose operator named its own (AGENT402_REPO_URL). Otherwise the link would open our repository,
 * which holds our roots and not this server's, so the pages name the branch and the path and link nothing.
 */
export const repoIsOurs = (baseUrl, env = process.env) => isHostedService(baseUrl, env) || Boolean(String(env.AGENT402_REPO_URL || "").trim());
/** The steps to check a receipt with no request to this server. One list for the page and the JSON. */
export function howToCheck({ baseUrl, env = process.env }) {
  const linked = repoIsOurs(baseUrl, env);
  return [
    `Save our public keys once: ${baseUrl}${RECEIPT_KEYS_PATH} (the command "agent402-receipt-verify pin" does this).`,
    `Keep the receipt: the ${RECEIPT_HEADER} value of the paid answer.`,
    `After the receipt's UTC day is over, ask for its proof once: POST ${baseUrl}${RECEIPT_LOG_PROOF_PATH} with { "receipt": "<the receipt>" }. Save the answer's "proof" beside the receipt. We keep what a proof is made from for ${RECEIPT_STORE_DAYS} days; a proof you saved checks for as long as the root is public.`,
    !linked ? "Read the day's root yourself, somewhere other than this server. Ask the operator where to read it." : `Read the day's root yourself, from either place it is published. From the repository: the file receipt-log/<year>/<day>.json on the ${RECEIPT_LOG_DATA_BRANCH} branch${linked ? ` (${branchUrl()})` : ""}; the commit history records when it was added. From ${RECEIPT_LOG_CHAIN.name}, for a day that has a file <day>.chain.json beside its entry: ask any ${RECEIPT_LOG_CHAIN.name} node for the transaction that file names (eth_getTransactionByHash), check that it is in a block and that it was sent by the address the file names, to that same address, and read its data as text. The text is ${COMMITMENT_PREFIX}:<day>:<root>.`,
    "Check both offline: agent402-receipt-verify check-inclusion <receipt> --proof proof.json --root <root> --keys agent402-receipt-keys.json. It checks our signature with the keys you saved, then that the proof leads from your receipt to that root. It sends nothing to us.",
    "If two different roots were ever published for one day, rely on the earlier one. The later one is a public sign that something changed.",
  ];
}

export const RECEIPT_LOG_COPY = Object.freeze({
  title: "Receipt log - Agent402",
  h1: "Receipt log",
  description: "One public fingerprint a day of the receipts this server logged, so you can check that yours was in it.",
  lead: "When a paid answer comes with a signed receipt, we add its hash to that UTC day's log. A daily job publishes one short value for the day, the root. A saved proof shows that your receipt was in the set behind that root. It does not show that the answer was right, or that no receipt was left out.",
  what: "The list shows, for each UTC day, the day and its root. It shows nothing about any one receipt, buyer or tool, and not how many receipts a day held. A root names no one. Once published, copies of it can stay public for good.",
  proof: "To get a proof, send the receipt itself. A proof holds the receipt's place in the day's tree and a fixed number of hashes. It names no other receipt and no buyer, and it is the same size whatever the day held.",
  save: `Save the proof when you get it. We keep the data a proof is made from for ${RECEIPT_STORE_DAYS} days and then delete it. A proof you saved can still be checked against the published root.`,
  late: "A receipt belongs to the UTC day it was issued. One that reaches the log after that day was closed is placed in the next open day, and its proof names that day. We do not add to a closed day.",
  where: `A daily job copies each closed day's root to the public repository, on the ${RECEIPT_LOG_DATA_BRANCH} branch, and it can also send it to ${RECEIPT_LOG_CHAIN.name} in one small transaction. The job can be late, and after a long outage a day may not appear there. Some days have no transaction on ${RECEIPT_LOG_CHAIN.name}. Until a root is published there, the one on this page is our word only.`,
  // A self-hosted server that names no repository (repoIsOurs false): its operator decides where a root goes, so
  // these two name no daily job of ours, no repository and no chain.
  leadElsewhere: "When a paid answer comes with a signed receipt, we add its hash to that UTC day's log. Each closed day's root is one short value for the day. A saved proof shows that your receipt was in the set behind that root. It does not show that the answer was right, or that no receipt was left out.",
  whereElsewhere: "This server's operator decides whether and where each closed day's root is published. Ask the operator where to read it. Until you can read a root somewhere other than this server, the one here is the operator's word only.",
  none: "No day is closed yet. The first root appears after the log's first full UTC day.",
  colDay: "Day (UTC)", ...(PUBLISH_DAY_COUNT ? { colCount: "Receipts" } : {}), colRoot: "Root", colWhere: "Published",
  whereRepo: "Repository entry",
  jsonLine: "The same list as JSON:",
  howHead: "How to check a receipt without us",
  rulesHead: "The exact checking rules",
  listHead: "Daily roots",
});
export const RECEIPT_LOG_ERRORS = Object.freeze({
  rateLimited: "Too many receipt log requests from this address. Please try again in a minute, or in an hour if you have sent many.",
  noReceipt: `Send { receipt } (the ${RECEIPT_HEADER} value of a paid answer of yours).`,
  notOurs: `That value is not a receipt this server signed, so it has no proof here. Please send the whole ${RECEIPT_HEADER} value, unchanged.`,
  notLogged: "This receipt is not in the log. It may have been signed before the log was turned on, or our server may have missed it, for example by stopping just after signing. The receipt and its signature are still valid, and you can check them without the log.",
  pending: "This receipt's proof is not ready yet. It is ready once its UTC day is over and closed. Please try again later.",
  expired: `We no longer keep proofs for this receipt's day: the data a proof is made from is deleted after ${RECEIPT_STORE_DAYS} days. The day's root is still public, and a proof you saved earlier still checks against it.`,
  saveIt: `Save this proof beside the receipt. We keep the data it is made from for ${RECEIPT_STORE_DAYS} days; a saved proof checks against the published root after that too.`,
  storeDown: "The receipt log did not answer; retry shortly.",
  badDay: "Send a UTC day written YYYY-MM-DD.",
  noDay: `No closed day with that date is in the log. GET ${RECEIPT_LOG_LIST_PATH} lists the days we have.`,
});

const CSS = `
.rl-wrap{max-width:1180px;margin:0 auto;padding:var(--sp-8) var(--sp-6)}
.rl-body p,.rl-body li{font-size:var(--fs-base);line-height:1.55;color:var(--muted)}
.rl-body p{margin:0 0 var(--sp-3h)}
.rl-body ol,.rl-body ul{margin:0 0 var(--sp-4h);padding:0 0 0 var(--sp-5)}
.rl-body li{margin-bottom:var(--sp-2);overflow-wrap:anywhere}
.rl-body h1{font-family:var(--font-body);font-weight:800;font-size:var(--fs-3xl);letter-spacing:-.02em;margin:0 0 var(--sp-4h);color:var(--ink)}
.rl-body h2{font-family:var(--font-body);font-weight:700;font-size:var(--fs-xl);letter-spacing:-.01em;margin:var(--sp-7) 0 var(--sp-3h);color:var(--ink)}
.rl-body a{color:var(--accent);text-decoration:none}
.rl-body a:hover{text-decoration:underline}
.rl-table{width:100%;border-collapse:collapse;margin:var(--sp-3h) 0 var(--sp-5);font-family:var(--font-mono);font-size:var(--fs-sm)}
.rl-table th{text-align:left;font-size:var(--fs-2xs);letter-spacing:.1em;text-transform:uppercase;color:var(--faint);font-weight:600;padding:var(--sp-1) var(--sp-2) var(--sp-1) 0;border-bottom:1px solid var(--hairline)}
.rl-table td{padding:var(--sp-2) var(--sp-2) var(--sp-2) 0;border-bottom:1px solid var(--hairline);color:var(--muted);vertical-align:top;overflow-wrap:anywhere}
.rl-scroll{overflow-x:auto}
`;

const ROOT_HEX = /^[0-9a-f]{64}$/i;
/** True for a row the page may draw: a real UTC day (isLogDay) with a root of 64 hex characters. */
export const isShownDay = (d) => Boolean(d) && isLogDay(d.day) && typeof d.root === "string" && ROOT_HEX.test(d.root);

/** The page. `days` is publicDays(); a row that is not a real day with a 64 hex root is left out. */
export function receiptLogPage({ baseUrl, days, env = process.env }) {
  const c = RECEIPT_LOG_COPY, linked = repoIsOurs(baseUrl, env);
  const where = (d) => d.published.map((p) => (linked ? `<a href="${esc(repoUrl(`blob/${p.branch}/${p.path}`))}" rel="noopener">${esc(c.whereRepo)}</a>` : esc(c.whereRepo))).join("<br>");
  const countHead = PUBLISH_DAY_COUNT ? `<th>${esc(c.colCount)}</th>` : "";
  // Only a row whose day is a real UTC day and whose root is 64 hex characters is drawn, so no other text can reach the table whatever the store holds.
  days = (Array.isArray(days) ? days : []).filter(isShownDay);
  const rows = days.map((d) => `<tr><td>${esc(d.day)}</td>${PUBLISH_DAY_COUNT ? `<td>${esc(String(d.count))}</td>` : ""}<td>${esc(d.root)}</td><td>${where(d)}</td></tr>`).join("");
  const body = `<div class="rl-wrap"><section class="rl-body">
<h1>${esc(c.h1)}</h1>
<p>${esc(linked ? c.lead : c.leadElsewhere)}</p>
<p>${esc(c.what)}</p>
<h2>${esc(c.listHead)}</h2>
${days.length ? `<div class="rl-scroll"><table class="rl-table"><thead><tr><th>${esc(c.colDay)}</th>${countHead}<th>${esc(c.colRoot)}</th><th>${esc(c.colWhere)}</th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p>${esc(c.none)}</p>`}
<p>${esc(linked ? c.where : c.whereElsewhere)}</p>
<p>${esc(c.jsonLine)} <a href="${RECEIPT_LOG_LIST_PATH}">${RECEIPT_LOG_LIST_PATH}</a></p>
<h2>${esc(c.howHead)}</h2>
<ol>${howToCheck({ baseUrl, env }).map((s) => `<li>${esc(s)}</li>`).join("")}</ol>
<p>${esc(c.proof)}</p>
<p>${esc(c.save)}</p>
<p>${esc(c.late)}</p>
<h2>${esc(c.rulesHead)}</h2>
<ul>${Object.entries(HASHING_RULES).map(([k, v]) => `<li>${esc(k)}: ${esc(v)}</li>`).join("")}</ul>
</section></div>
${ledgerFooterCompact()}`;
  return ledgerShell({ title: c.title, description: c.description, canonical: `${baseUrl}${RECEIPT_LOG_PAGE_PATH}`, baseUrl, activePath: RECEIPT_LOG_PAGE_PATH, extraCss: CSS, body });
}

/** The list document. */
export function receiptLogDocument({ baseUrl, days, limit, env = process.env }) {
  return {
    document: "agent402-receipt-log",
    version: RECEIPT_LOG_VERSION,
    hashing: HASHING_RULES,
    keys: `${baseUrl}${RECEIPT_KEYS_PATH}`,
    proof: `${baseUrl}${RECEIPT_LOG_PROOF_PATH}`,
    proofsKeptDays: RECEIPT_STORE_DAYS,
    repository: { ...(repoIsOurs(baseUrl, env) ? { url: branchUrl() } : {}), branch: RECEIPT_LOG_DATA_BRANCH, path: "receipt-log/<year>/<day>.json" },
    onchain: { chain: RECEIPT_LOG_CHAIN.name, network: RECEIPT_LOG_CHAIN.network, record: "receipt-log/<year>/<day>.chain.json, on the same branch, for a day whose root was also sent on the chain", data: "the commitment as UTF-8 text, in a zero-value transaction from the sending address to itself" },
    howToCheck: howToCheck({ baseUrl, env }),
    days,
    ...(days.length === limit ? { next: `${baseUrl}${RECEIPT_LOG_LIST_PATH}?before=${days.at(-1).day}` } : {}),
  };
}

/**
 * Register the routes. `deps`: { baseUrl, limiter(name, opts), clientIp(req) }.
 * The proof route checks the signature first, so a value that is not one of
 * our receipts costs one signature check and no store read, and each caller
 * gets a small number of proofs a minute. A proof reads stored rows and
 * builds nothing (src/receipt-log.js).
 */
export function registerReceiptLogRoutes(app, { baseUrl, limiter: createRateLimiter, clientIp }) {
  const e = RECEIPT_LOG_ERRORS;
  // Named as the server's own maker (src/rate-limit.js), which is what `limiter` is: the limiter registry reads these two by that name (scripts/test-limiter-identity.js).
  const readLimiter = createRateLimiter("receipt-log-read", { perMin: 60, perHour: 1200 });
  const proofLimiter = createRateLimiter("receipt-log-proof", { perMin: 10, perHour: 200 });
  const limited = (l, req, res) => {
    if (!l.check(clientIp(req)).limited) return false;
    res.set("Retry-After", "60").status(429).json({ error: e.rateLimited, retryAfterSeconds: 60 });
    return true;
  };
  const LIST_LIMIT = 90;
  // One read of the newest days serves every caller for a minute.
  let cached = { at: 0, days: null };
  const newest = async () => {
    if (!cached.days || Date.now() - cached.at > 60_000) cached = { at: Date.now(), days: await publicDays({ limit: LIST_LIMIT }) };
    return cached.days;
  };
  app.get(RECEIPT_LOG_PAGE_PATH, async (req, res) => {
    if (limited(readLimiter, req, res)) return undefined;
    try { return res.set("Cache-Control", "public, max-age=300").type("html").send(receiptLogPage({ baseUrl, days: await newest() })); }
    catch { return res.status(503).set("Retry-After", "5").json({ error: e.storeDown, retryAfterSeconds: 5 }); }
  });
  app.get(RECEIPT_LOG_LIST_PATH, async (req, res) => {
    if (limited(readLimiter, req, res)) return undefined;
    const before = typeof req.query.before === "string" ? req.query.before : null;
    if (before !== null && !isLogDay(before)) return res.status(400).json({ error: e.badDay, field: "before" });
    try {
      const days = before ? await publicDays({ limit: LIST_LIMIT, before }) : await newest();
      return res.set("Cache-Control", "public, max-age=300").json(receiptLogDocument({ baseUrl, days, limit: LIST_LIMIT }));
    } catch { return res.status(503).set("Retry-After", "5").json({ error: e.storeDown, retryAfterSeconds: 5 }); }
  });
  app.post(RECEIPT_LOG_PROOF_PATH, express.json({ limit: "16kb" }), async (req, res) => {
    res.set("Cache-Control", "no-store");
    if (limited(proofLimiter, req, res)) return undefined;
    const receipt = req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body.receipt : null;
    if (typeof receipt !== "string" || !receipt) return res.status(400).json({ error: e.noReceipt, field: "receipt" });
    const jws = receipt.trim();
    const verdict = verifyReceipt(jws);
    // A receipt under a retired key keeps its proof: only the signature and the key id are asked for here.
    if (!verdict.valid && verdict.reason !== "key_not_valid_at_issue") return res.status(400).json({ error: e.notOurs, reason: verdict.reason });
    let r;
    try { r = await inclusionProof(jws); }
    catch { return res.status(503).set("Retry-After", "5").json({ error: e.storeDown, retryAfterSeconds: 5 }); }
    if (r.status === "not_logged") return res.status(404).json({ included: false, status: "not_logged", error: e.notLogged });
    if (r.status === "expired") return res.status(410).json({ included: false, status: "expired", day: r.day, error: e.expired, list: `${baseUrl}${RECEIPT_LOG_LIST_PATH}` });
    if (r.status === "pending") return res.status(200).json({ included: false, status: "pending", detail: e.pending, ...(r.sealsAfter ? { readyAfter: r.sealsAfter } : {}) });
    const day = await publicDayOf(r.day).catch(() => null);
    return res.json({ included: true, status: "included", day: r.day, root: r.root, proof: r.proof, save: e.saveIt, proofsKeptDays: RECEIPT_STORE_DAYS, published: day?.published ?? [], list: `${baseUrl}${RECEIPT_LOG_LIST_PATH}` });
  });
  app.get(`${RECEIPT_LOG_LIST_PATH}/:day`, async (req, res) => {
    if (limited(readLimiter, req, res)) return undefined;
    const day = String(req.params.day || "");
    if (!isLogDay(day)) return res.status(400).json({ error: e.badDay, field: "day" });
    try {
      const d = await publicDayOf(day);
      if (!d) return res.status(404).json({ error: e.noDay });
      return res.set("Cache-Control", "public, max-age=300").json(d);
    } catch { return res.status(503).set("Retry-After", "5").json({ error: e.storeDown, retryAfterSeconds: 5 }); }
  });
}
