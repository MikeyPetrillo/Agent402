// POST /api/credits/purchases, GET /api/credits/purchases/:id and
// GET /api/credits/purchases/setup: the HTTP shape of a credits top-up paid
// from a wallet (the engine is src/credits-purchase.js). A module of its own
// so every answer is tested through HTTP with a stub engine.
//
// WHERE THE KEY AND THE CREDENTIAL TRAVEL. A stock MPP client writes its
// payment credential into Authorization, so the key has its own header here:
//   X-Api-Key: a402_...            -> the credential comes in Authorization: Payment ...
//   Authorization: Bearer a402_... -> each challenge names header="Payment-Authorization"
//                                     and the credential comes in that header.
// A key in the URL is refused.
//
// THE ORDER OF CHECKS on the POST, all before any challenge and before any
// money moves: the switch (404), the wind-down (503), the body's size (413),
// the rate limiter, the key (401, through the failed-key bound), the
// Idempotency-Key and the body (400), a purchase already made under that
// Idempotency-Key (its state), the key's eligibility (409, 403), the
// sanctions lists (503), then 402 or the paid path.
//
// WHO PASSES THE RATE LIMITER UNCOUNTED. Only the paid retry of a purchase:
// a request whose credential answers a challenge this server issued FOR A
// PURCHASE, for the key and the Idempotency-Key the request itself presents,
// and then at most PAID_RETRY_PASSES times per challenge (a purchase already
// on record is answered from its row and needs none). A challenge issued for
// a paid call, or for another key or purchase, is counted like any request,
// and so is a request refused before its purchase is known: a key in the URL,
// no Idempotency-Key, a body this route does not take.
import { mppProblem, sendMppProblem } from "./mpp-problem.js";
import { limitedWithRetryAfter } from "./rate-limit.js";
import { redactSecrets } from "./tools/redact.js";
import { CREDITS_PURCHASE_PATH, CREDITS_PURCHASE_KEY_HEADER } from "./credits-sales.js";
import { isPurchaseId, parsePurchaseBody } from "./credits-purchase.js";
import { readCredential } from "./mpp-credential.js";
import { challengeKindOf, challengeMetaOf, CREDITS_PURCHASE_KIND } from "./challenge-kind.js";

export const IDEMPOTENCY_KEY_MAX = 256;
/** The request body is a pack name and a terms version: nothing larger is read. */
export const PURCHASE_BODY_MAX_BYTES = 4096;
/** How many requests one purchase challenge passes the rate limiter uncounted. */
export const PAID_RETRY_PASSES = 3;
const PASS_BOOK_MAX = 5000;
const KEY_SHAPE = /^a402_[A-Za-z0-9_-]{32,64}$/;
const PAYMENT_RE = /^payment\s+(\S.*)$/i;
const one = (v) => (Array.isArray(v) ? v[0] : v);
const verdictOf = (v) => (typeof v === "boolean" ? { limited: v } : v || { limited: false });

/** Where the request carries its key: { key, inAuthorization } or { key: null }. */
export function purchaseKeyOf(req) {
  const own = String(one(req.headers?.[CREDITS_PURCHASE_KEY_HEADER.toLowerCase()]) || "").trim();
  if (own) return { key: own, inAuthorization: false };
  const auth = String(one(req.headers?.authorization) || "");
  const m = /^Bearer\s+(a402_\S+)$/i.exec(auth.trim());
  return m ? { key: m[1], inAuthorization: true } : { key: null, inAuthorization: false };
}
/** The Payment credential, read from the header the key's position selects. Null when there is none. */
export function purchaseCredentialOf(req, inAuthorization) {
  const raw = String(one(req.headers?.[inAuthorization ? "payment-authorization" : "authorization"]) || "").trim();
  return PAYMENT_RE.test(raw) ? raw : null;
}

/** The plain-text how-to an agent reads (GET .../setup). */
export function purchaseSetupText({ baseUrl, packs, termsVersion, tokensPhrase }) {
  const first = Object.keys(packs)[0] || "credits-10";
  const list = Object.entries(packs).map(([id, p]) => `  ${id}  $${(p.cents / 100).toFixed(2)}`).join("\n");
  return [
    "Top up an Agent402 credits key from a wallet",
    "",
    "One request adds one pack to a credits key you already hold. The key was first bought by card at",
    `${baseUrl}/credits, for business use. The top-up is paid in ${tokensPhrase} on Tempo over MPP, with no fee.`,
    "A top-up paid from a wallet is final: it is spent on calls and is not refunded on request.",
    `Terms: ${baseUrl}/terms (send the current version, ${termsVersion}, in the body to accept it).`,
    "",
    "Packs:",
    list,
    "",
    "With the Tempo CLI:",
    `  tempo request -X POST --max-spend 10 \\`,
    `    -H "${CREDITS_PURCHASE_KEY_HEADER}: a402_..." -H "Idempotency-Key: <a new uuid per purchase>" \\`,
    `    --json '{"pack":"${first}","terms":"${termsVersion}"}' \\`,
    `    ${baseUrl}${CREDITS_PURCHASE_PATH}`,
    "",
    "A pack above $10 needs a higher --max-spend. Add --dry-run to see the challenge and the cost without paying.",
    "",
    "With any MPP client: POST the same JSON with the key in the X-Api-Key header. The 402 carries one",
    "tempo charge challenge per accepted stablecoin; pay one with a signed transaction and send the request",
    "again with the credential in Authorization: Payment. If your client must send the key as",
    "Authorization: Bearer, the challenge names Payment-Authorization as the credential's header.",
    "",
    "Answers: 200 with the new balance; 202 with a status URL while the payment is being confirmed",
    `(GET ${baseUrl}${CREDITS_PURCHASE_PATH}/<id> with the same key). Use a new Idempotency-Key for each purchase;`,
    "sending the same one again returns that purchase's answer.",
    "",
  ].join("\n");
}

/**
 * @param {object} deps
 * @param {object} deps.engine        src/credits-purchase.js createCreditsPurchase
 * @param {object} deps.credits       src/credits.js: walletTopup, badKeyHeld, noteBadKey, badKeyRetryAfter
 * @param {()=>boolean} deps.selling  the route sells now (the switch, sales on, every dependency set)
 * @param {()=>boolean} deps.served   the route's reads are served (also while winding down)
 * @param {(req)=>object|boolean} deps.rateLimited  the checkout limiter's check() for this caller
 * @param {(text)=>boolean} deps.credentialVerifies  the credential's challenge id verifies under this server's secret
 * @param {()=>object} deps.packs, {()=>string} deps.termsVersion
 * @param {()=>string|null} deps.screenUnavailable  why the sanctions lists cannot be screened against now, or null
 */
export function creditsPurchaseHandlers({ engine, credits, selling, served = selling, rateLimited, credentialVerifies, packs, termsVersion, screenUnavailable, baseUrl, countryOf = () => null, regionOf = () => null, isOwnKey = () => false, whoOf = () => null, closedText = "Prepaid credits are no longer sold.", tokensPhrase = () => "stablecoins", warn = console.warn }) {
  const notFound = (res) => res.status(404).json({ error: "Not found" });
  // The challenge of a credential that pays a purchase: issued here (the
  // server's own secret verifies it) and marked as a purchase's. Null for
  // anything else, a challenge for a paid call included.
  const purchaseChallengeOf = (text) => {
    try {
      if (credentialVerifies(text) !== true) return null;
      const ch = readCredential(text)?.challenge;
      return challengeKindOf(ch) === CREDITS_PURCHASE_KIND ? ch : null;
    } catch { return null; }
  };
  // Passes used per challenge id, in this process (a challenge lives minutes).
  const passes = new Map();
  const takePass = (challengeId) => {
    const used = passes.get(challengeId) || 0;
    if (used >= PAID_RETRY_PASSES) return false;
    if (!passes.has(challengeId) && passes.size >= PASS_BOOK_MAX) passes.delete(passes.keys().next().value);
    passes.set(challengeId, used + 1);
    return true;
  };
  const bodyTooLarge = (req) => {
    const declared = Number(one(req.headers?.["content-length"]));
    if (Number.isFinite(declared) && declared > PURCHASE_BODY_MAX_BYTES) return true;
    try { return req.body != null && Buffer.byteLength(JSON.stringify(req.body)) > PURCHASE_BODY_MAX_BYTES; } catch { return true; }
  };
  const badKey = async (req, res, malformed) => {
    const busy = await credits.badKeyHeld(req.ip); credits.noteBadKey(req.ip);
    if (busy) { res.set("Retry-After", String(credits.badKeyRetryAfter(req.ip))); return res.status(429).json({ error: "Too many requests with a credits key from this client. Try again later.", reason: "rate_limited" }); }
    return res.status(401).json({ error: malformed ? `Send your credits key as ${CREDITS_PURCHASE_KEY_HEADER}: a402_... (or Authorization: Bearer a402_...).` : "Unknown credits key.", code: malformed ? "key_required" : "unknown_key" });
  };
  const keyInUrl = (req) => Object.keys(req.query || {}).some((k) => /^(key|api[-_]?key|x-api-key|credits[-_]?key)$/i.test(k)) || /a402_[A-Za-z0-9_-]{20,}/.test(String(req.originalUrl || req.url || ""));
  const send = (res, out) => {
    for (const [k, v] of Object.entries(out.headers || {})) res.set(k, String(v));
    if (out.challenge) res.set("WWW-Authenticate", out.challenge);
    if (out.problem) return sendMppProblem(res, mppProblem(out.problem.kind, out.problem.detail, { status: out.problem.status || out.http, details: out.problem.details }));
    return res.status(out.http).json(out.body);
  };
  /** The key a request presents, resolved: sends the refusal itself and answers null when there is none. */
  async function authed(req, res) {
    if (keyInUrl(req)) { res.status(400).json({ error: `A credits key is never sent in a URL. Send it as ${CREDITS_PURCHASE_KEY_HEADER}: a402_...`, code: "key_in_url" }); return null; }
    const { key, inAuthorization } = purchaseKeyOf(req);
    if (!key || !KEY_SHAPE.test(key)) { await badKey(req, res, true); return null; }
    const k = await credits.walletTopup.keyOf(key);
    if (k.status !== "ok") { await badKey(req, res, k.status === "malformed"); return null; }
    return { keyId: k.keyId, inAuthorization };
  }

  async function post(req, res, next) {
    if (!served()) return next ? next() : notFound(res);
    res.set("Cache-Control", "no-store");
    if (!selling()) return res.status(503).json({ error: closedText, code: "closed" });
    try {
      if (bodyTooLarge(req)) return res.status(413).json({ error: `The request body is at most ${PURCHASE_BODY_MAX_BYTES} bytes: a pack and a terms version.`, code: "body_too_large", charged: false });
      const where = purchaseKeyOf(req);
      const credential = purchaseCredentialOf(req, where.inAuthorization);
      // The limiter counts every request but the paid retry of a purchase (see
      // the header). A made-up credential, or one for a paid call, is counted
      // here; one for a purchase is judged below, once the key is known.
      const paying = credential ? purchaseChallengeOf(credential) : null;
      const limited = () => !req.__checkoutRateChecked && limitedWithRetryAfter(res, verdictOf(rateLimited(req)));
      const slowDown = () => res.status(429).json({ error: "Too many requests, please slow down." });
      // A key in the URL is refused before the key is read, so it is counted here too.
      if ((!paying || keyInUrl(req)) && limited()) return slowDown();
      const who = await authed(req, res);
      if (!who) return undefined;
      const idem = one(req.headers["idempotency-key"]);
      const badIdem = typeof idem !== "string" || !idem.trim() || idem.length > IDEMPOTENCY_KEY_MAX;
      const terms = termsVersion();
      const parsed = badIdem ? null : parsePurchaseBody(req.body, { packs: packs(), termsVersion: terms, termsUrl: `${baseUrl}/terms` });
      // Refused below with the credential unread: counted like any other request.
      if (paying && !parsed?.ok && limited()) return slowDown();
      if (badIdem) return res.status(400).json({ error: `Send an Idempotency-Key header (at most ${IDEMPOTENCY_KEY_MAX} characters), new for each purchase.`, code: "idempotency_key_required" });
      if (!parsed.ok) return res.status(parsed.http).json(parsed.body);
      const { packKey, cents } = parsed;
      const id = engine.idOf(who.keyId, idem.trim());
      // A purchase challenge passes uncounted only for its own key and
      // purchase, a bounded number of times; otherwise it is counted now.
      const meta = paying ? challengeMetaOf(paying) || {} : null;
      const own = Boolean(meta && meta.a402_key === who.keyId && meta.a402_id === id);
      if (paying && !own && limited()) return slowDown();
      const again = engine.replayAnswer(await engine.rowOf(id), { packKey });
      if (again) return send(res, again);
      if (own && !takePass(paying.id) && limited()) return slowDown();
      const eligible = await credits.walletTopup.eligibility(who.keyId, { cents, id });
      if (!eligible.ok) {
        const { ok: _ok, http, message, ...rest } = eligible;
        return res.status(http).json({ error: message, ...rest, charged: false });
      }
      if (screenUnavailable()) { res.set("Retry-After", "60"); return res.status(503).json({ error: "This route is briefly unavailable. No payment was sent; try again shortly.", code: "screen_unavailable", charged: false }); }
      if (!credential) {
        const offer = engine.quote({ keyId: who.keyId, packKey, cents, id, keyInAuthorization: who.inAuthorization });
        if (!offer) return res.status(503).json({ error: "This route is briefly unavailable. No payment was sent; try again shortly.", code: "method_unavailable", charged: false });
        return res.status(402).set("WWW-Authenticate", offer.header).json(offer.body);
      }
      const out = await engine.pay({ keyId: who.keyId, id, packKey, cents, credential, country: countryOf(req), region: regionOf(req), who: whoOf(req), own: isOwnKey(who.keyId), keyInAuthorization: who.inAuthorization });
      return send(res, out);
    } catch (e) {
      warn("[credits-purchase] request failed:", redactSecrets(String(e?.message || e)).slice(0, 200));
      // What happened to a payment in flight is on the purchase's status URL.
      return res.status(503).set("Retry-After", "5").json({ error: "Could not complete the request right now. If a payment was sent, its state is at the purchase's status URL; send the same request again with the same Idempotency-Key.", code: "unavailable" });
    }
  }

  /**
   * THE ROUTE CLOSED: only the state of a purchase that exists is still
   * answered, to the key that owns it, so a buyer whose payment was on its
   * way when the route closed can read what became of it. Everything else
   * (no key, another key, an id nothing was paid under, a store that does
   * not answer) passes on unread, exactly as an unknown path does: nothing
   * is counted against the caller and nothing says the route exists.
   */
  async function getKept(req, res, next) {
    const pass = () => (next ? next() : notFound(res));
    try {
      const id = String(req.params?.id || "");
      if (!isPurchaseId(id) || keyInUrl(req)) return pass();
      const { key } = purchaseKeyOf(req);
      if (!key || !KEY_SHAPE.test(key)) return pass();
      if (!(await engine.rowOf(id))) return pass();
      const k = await credits.walletTopup.keyOf(key);
      if (k.status !== "ok") return pass();
      const body = await engine.status(id, k.keyId);
      if (!body) return pass();
      res.set("Cache-Control", "no-store");
      return res.json(body);
    } catch { return pass(); }
  }

  async function get(req, res, next) {
    if (!served()) return getKept(req, res, next);
    // Anything that is not a purchase id (the how-to's own path while it is
    // not served, a typo) is no path of this route: it passes on, unread.
    const id = String(req.params?.id || "");
    if (!isPurchaseId(id)) return next ? next() : notFound(res);
    res.set("Cache-Control", "no-store");
    try {
      const who = await authed(req, res);
      if (!who) return undefined;
      // A row another key owns is answered like an id nothing was paid under.
      const body = await engine.status(id, who.keyId);
      return res.json(body || { id, status: "awaiting_payment", statusUrl: `${CREDITS_PURCHASE_PATH}/${id}` });
    } catch (e) {
      warn("[credits-purchase] status failed:", redactSecrets(String(e?.message || e)).slice(0, 200));
      return res.status(503).set("Retry-After", "5").json({ error: "Could not read the purchase right now. Retry shortly.", code: "unavailable" });
    }
  }

  function setup(req, res, next) {
    if (!selling()) return next ? next() : notFound(res);
    res.set("Cache-Control", "no-store").type("text/plain").send(purchaseSetupText({ baseUrl, packs: packs(), termsVersion: termsVersion(), tokensPhrase: tokensPhrase() }));
  }

  return { post, get, setup };
}
