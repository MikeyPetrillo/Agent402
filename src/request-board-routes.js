// The request board's routes (src/request-board.js): the public page and feed,
// the poster's post, read and delete, a seller's answer and offer, and the
// operator's weekly summary. Mounted only while REQUEST_BOARD is on.
//
// WHO MAY POST. Posting is free and needs proof of an earlier payment here,
// read from records the server already keeps, never from a field the caller
// fills in:
//   - a credits key, `Authorization: Bearer a402_...`, that is no starter
//     balance and has paid for a call (src/credits.js keyHasSpent); or, on the
//     credits connector, the signed-in key (keyPaidBefore);
//   - an EVM wallet that signs this route's own proof (the layout of the spend
//     statement's, src/spend-statement.js, under this route's own headers and
//     message, single use) and has a paid sale on the books (the sales
//     ledger's payerHasPaidSale, the first-call allowance's own test).
// The poster is then known only by a keyed digest (posterDigest).
//
// WHO MAY ANSWER. A caller that proves it runs a listed seller's origin with
// the owner proof the seller pages already take (src/seller-owner-proof.js),
// for a seller whose listing is verified, naming one of that seller's own
// listed tools. The proof is checked before anything about the request is
// answered, and an answer returns nothing about the poster.
//
// EVERY ANSWER here is free and none takes or holds a payment. A store that
// does not answer is a 503 with Retry-After and nothing written.
import { boardToolListing, BOARD_DATA_LEAD } from "./request-board-mcp.js";
import { createHash } from "node:crypto";
import { recoverMessageAddress } from "viem";
import { createLimiter, limitedWithRetryAfter, retryAfterSecondsOf, wideNetworkKey } from "./rate-limit.js";
import { OWNER_PROOF_HEADER, OWNER_PROOF_HOW } from "./seller-owner-proof.js";
import {
  requestBoardOn, requestBoardBuyOn, requestBoardOffersOn,
  BOARD_PAGE_PATH, BOARD_FEED_PATH, BOARD_REQUESTS_PATH, BOARD_MINE_PATH, BOARD_OFFERS_PATH, BOARD_WEEKLY_PATH,
  BOARD_TOKEN_HEADER, BOARD_WALLET_HEADER, BOARD_PROOF_HEADER, BOARD_CACHE_SECONDS,
} from "./request-board-switch.js";
import { bad, isBoardToken, topicLabel } from "./request-board-rules.js";
import { ERRORS, FIELD_TEXT, HOW_TO_POST_CARD, HOW_TO_POST_WALLET, HOW_TO_READ, HOW_TO_ANSWER, MINE_EMPTY_NOTE, ANSWERS_FIELD_NOTE, MCP_NEEDS_PROOF, NO_HELD_MONEY, REMOVED_NOTE, AD_SELLER_REF, AD_SELLER_NOTE } from "./request-board-copy.js";
import { requestBoardPage } from "./request-board-page.js";
import { addSellerProvided } from "./listing-text.js";

export const BOARD_PROOF_SKEW_SECONDS = 120;
/** What a signed wallet proof may be for. A proof signed for one is refused for any other. */
export const BOARD_PROOF_ACTIONS = Object.freeze(["post", "read", "delete"]);
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const PROOF = /^(\d{9,11})\.(0x[0-9a-fA-F]{130})$/;
const headerOf = (req, name) => { try { const v = req?.headers?.[name]; return typeof v === "string" ? v : Array.isArray(v) ? v[0] : null; } catch { return null; } };

/** The text a wallet signs (EIP-191) to post, read or delete on the board. */
export function boardProofMessage({ host, wallet, time, action = "post", id = null }) {
  // The action and, for a delete, the request are part of what is signed: a signature made to read is no post, and one made for a request deletes no other.
  return `Agent402 request board\nhost: ${String(host).toLowerCase()}\nwallet: ${String(wallet).toLowerCase()}\naction: ${BOARD_PROOF_ACTIONS.includes(action) ? action : "none"}\nrequest: ${typeof id === "string" && /^[ro][0-9a-f]{16}$/.test(id) ? id : "-"}\ntime: ${time}`;
}
/** The proof header's parts ({ time, signature }), or null. Header reader timed by scripts/test-redos-request-headers.js. */
export function boardProofShape(raw) {
  if (typeof raw !== "string" || raw.length > 200) return null;
  const m = PROOF.exec(raw.trim());
  return m ? { time: m[1], signature: m[2] } : null;
}

/**
 * Who a request proves it is, for the board. `credits()`: the credits store or
 * null; `hasPaidSale(wallet)`: the sales ledger's read; `proofStore`: the
 * shared counter store a spent proof is kept in; `host`: this server's host name.
 */
export function createBoardIdentity({ board, credits = () => null, hasPaidSale = () => false, proofStore = null, host = null, now = () => Date.now() }) {
  const seen = new Map(); // signed content -> expiry ms
  async function spend(content, expiresAt, t) {
    for (const [k, exp] of seen) { if (exp > t) break; seen.delete(k); }
    while (seen.size >= 20_000) seen.delete(seen.keys().next().value);
    if (seen.has(content)) return false;
    seen.set(content, expiresAt);
    if (!proofStore || typeof proofStore.counterAdd !== "function") return true;
    let r = null;
    try { r = await proofStore.counterAdd("board-proof", createHash("sha256").update(content).digest("hex").slice(0, 40), 1, Math.max(1_000, expiresAt - t + 1_000), { now: t }); } catch { r = null; }
    // The shared store did not answer: whether another server saw this proof is unknown.
    if (!r?.ok) { seen.delete(content); return "unknown"; }
    return !(Number(r.value) > 1);
  }
  async function walletOf(req, { action = "post", id = null } = {}) {
    const hint = (headerOf(req, BOARD_WALLET_HEADER) || "").trim();
    const shape = boardProofShape(headerOf(req, BOARD_PROOF_HEADER));
    if (!hint && !shape) return null;
    if (!ADDR.test(hint) || !shape || !host) throw bad(ERRORS.walletProof, 401);
    const t = now(), time = Number(shape.time);
    if (!(Math.abs(t / 1000 - time) <= BOARD_PROOF_SKEW_SECONDS)) throw bad(ERRORS.walletProofTime, 401);
    const wallet = hint.toLowerCase();
    let signer = null;
    try { signer = await recoverMessageAddress({ message: boardProofMessage({ host, wallet, time: shape.time, action, id }), signature: shape.signature }); } catch { signer = null; }
    if (typeof signer !== "string" || signer.toLowerCase() !== wallet) throw bad(ERRORS.walletProofBad, 401);
    const fresh = await spend(`${wallet}|${host}|${action}|${id || "-"}|${time}`, (time + BOARD_PROOF_SKEW_SECONDS) * 1000, t);
    if (fresh === false) throw bad(ERRORS.walletProofUsed, 401);
    // A post or a delete changes what is stored, so it waits for the store that says the proof is new. A read changes nothing.
    if (fresh === "unknown" && action !== "read") throw bad(ERRORS.proofStoreDown, 503, { retryAfter: 30 });
    return wallet;
  }
  /**
   * The poster digest a request proves, or null when it proves none.
   * `mustHavePaid`: also hold the account to an earlier payment (a post);
   * a read or a delete of one's own request needs only the proof.
   */
  async function posterOf(req, { mustHavePaid = false, action = "post", id = null } = {}) {
    const auth = String(headerOf(req, "authorization") || "");
    if (/^Bearer a402_/.test(auth)) {
      const store = credits();
      if (!store) throw bad(ERRORS.needProof, 401);
      const bal = await store.balance(auth.slice(7).trim());
      if (!bal || !bal.keyId || bal.revoked) throw bad(ERRORS.keyUnknown, 401, { badKey: true });
      if (mustHavePaid) {
        if (bal.starter) throw bad(ERRORS.keyStarter, 403);
        if (bal.disabled || (await store.keyHasSpent(bal.keyId)) !== true) throw bad(ERRORS.keyNotPaid, 403);
      }
      return board.poster("credits", bal.keyId);
    }
    const wallet = await walletOf(req, { action, id });
    if (!wallet) return null;
    if (mustHavePaid) {
      let paid = false;
      try { paid = Boolean(await hasPaidSale(wallet)); } catch { throw bad(ERRORS.storeDown, 503, { retryAfter: 30 }); }
      if (!paid) throw bad(ERRORS.walletNotPaid, 403);
    }
    return board.poster("wallet", wallet);
  }
  /** The signed-in credits connector's key id as a poster, held to an earlier payment. */
  async function posterOfKeyId(keyId, { mustHavePaid = false } = {}) {
    if (typeof keyId !== "string" || !keyId) return null;
    if (mustHavePaid) {
      const store = credits();
      if (!store || (await store.keyPaidBefore(keyId)) !== true) throw bad(ERRORS.keyNotPaid, 403);
    }
    return board.poster("credits", keyId);
  }
  /** The poster a credits key sent beside a seller's owner proof names, or null. Read only to keep a seller's own purchases out of its count; never refuses. */
  async function keyPosterOf(req) {
    try {
      const auth = String(headerOf(req, "authorization") || "");
      if (!/^Bearer a402_/.test(auth)) return null;
      const bal = await credits()?.balance(auth.slice(7).trim());
      return bal?.keyId ? board.poster("credits", bal.keyId) : null;
    } catch { return null; }
  }
  return { posterOf, posterOfKeyId, keyPosterOf };
}

/** The `boardAnswers` field of a search answer for the poster a read token (or a poster digest) names; null with neither, or when the board cannot be read. An unknown token reads the same as one with no answer yet. */
export function boardAnswersField(board, { token = null, poster = null } = {}) {
  if (!poster && !isBoardToken(token)) return null;
  let rows = null;
  try { rows = board.mineSync({ token, poster }); } catch { rows = null; }
  if (rows === null) return null;
  const answered = rows.filter((r) => r.answers.length);
  let gone = [];
  try { gone = board.removedSync({ token, poster }) || []; } catch { gone = []; }
  return { boardAnswers: { note: ANSWERS_FIELD_NOTE, openRequests: rows.length, requests: answered.map((r) => ({ id: r.id, topic: r.topic, topicLabel: topicLabel(r.topic), answers: r.answers })), ...(gone.length ? { removed: gone, removedNote: REMOVED_NOTE } : {}) } };
}

const howFields = () => ({
  post: { method: "POST", path: BOARD_REQUESTS_PATH, fields: { topic: FIELD_TEXT.topic, has: FIELD_TEXT.has, wants: FIELD_TEXT.wants, maxUsd: FIELD_TEXT.maxUsd, description: FIELD_TEXT.description }, withCreditsKey: HOW_TO_POST_CARD, withWallet: HOW_TO_POST_WALLET },
  read: HOW_TO_READ,
  answer: { method: "POST", path: `${BOARD_REQUESTS_PATH}/<id>/answers`, fields: { seller: FIELD_TEXT.seller, tool: FIELD_TEXT.tool }, how: HOW_TO_ANSWER, ownerProof: OWNER_PROOF_HOW },
});

/**
 * Mount the board. Returns what the search surfaces and the connector read:
 * { findField(req), mcp }. Does nothing and returns null with the switch off.
 *
 * @param {import("express").Express} app
 * @param {object} d
 * @param {ReturnType<import("./request-board.js").createRequestBoard>} d.board
 * @param {object} d.ownerProof          createOwnerProof()
 * @param {(raw:string)=>string|null} d.sellerKeyOf   a seller the index holds, by host or origin
 * @param {(req, res, html, topic)=>void} d.sendPage  the page's sender (its cache headers and its ad place)
 * @param {(topic:string|null, req)=>object|null} [d.adFor]  the labeled ad of the feed, from the seller ads system, or null
 */
export function mountRequestBoard(app, { board, env = process.env, baseUrl, clientIp = (req) => req.ip || "?", credits = () => null, hasPaidSale = () => false, proofStore = null, ownerProof, sellerKeyOf, sendPage, adFor = () => null, operatorAuthed = () => false, operatorNotFound = (_q, res) => res.status(404).end(), badKey = null, badKeyHeld = null, badKeyRetryAfter = null, jsonBody = null, now = () => Date.now() } = {}) {
  // The operator's weekly summary is registered either way, so the operator route list holds it; it is a 404 unless REQUEST_BOARD_OFFERS is on.
  app.get(BOARD_WEEKLY_PATH, async (req, res) => {
    if (!operatorAuthed(req) || !requestBoardOffersOn(env)) return operatorNotFound(req, res);
    res.set("Cache-Control", "private, no-store");
    try { return res.json(await board.weekly()); } catch (e) { return res.status(Number(e?.statusCode) || 503).set("Retry-After", "30").json({ error: ERRORS.storeDown }); }
  });
  if (!requestBoardOn(env)) return null;
  let host = null;
  try { host = new URL(baseUrl).hostname.toLowerCase(); } catch { host = null; }
  const identity = createBoardIdentity({ board, credits, hasPaidSale, proofStore, host, now });
  const postLimiter = createLimiter("board-post", { perMin: 3, perHour: 20 });
  const readLimiter = createLimiter("board-read", { perMin: 30, perHour: 600 });
  const sellerLimiter = createLimiter("board-seller", { perMin: 6, perHour: 60 });
  const parse = jsonBody ? [jsonBody] : [];
  const noStore = (res) => res.set("Cache-Control", "private, no-store").set("X-Robots-Tag", "noindex, nofollow").vary(`Authorization, ${BOARD_TOKEN_HEADER}, ${BOARD_WALLET_HEADER}, ${BOARD_PROOF_HEADER}`);
  const limited = (req, res, limiter) => { if (!limitedWithRetryAfter(res, limiter.check(clientIp(req)))) return false; res.status(429).json({ error: ERRORS.rate, retryAfterSeconds: Number(res.getHeader("Retry-After")) || 60, charged: false }); return true; };
  /**
   * ONE count of wrong credits keys for every way in: the HTTP routes, the
   * connector's tools and the A2A endpoint all read a key through this, under
   * the caller's address, into the credits store's own count (the one its other
   * routes use). A caller that count holds is refused before any key is looked
   * up, so the board is no quieter place to guess keys than the rest.
   */
  async function keyed(ip, headers, read) {
    const sendsKey = /^Bearer a402_/.test(String(headers?.authorization || ""));
    if (sendsKey && badKeyHeld) {
      let held = false;
      try { held = Boolean(await badKeyHeld(ip)); } catch { held = false; }
      if (held) { let wait = 60; try { wait = Number(badKeyRetryAfter?.(ip)) || 60; } catch { wait = 60; } throw bad(ERRORS.keyBusy, 429, { retryAfter: wait }); }
    }
    try { return await read(); } catch (e) {
      if (e?.badKey && badKey) { try { await badKey(ip); } catch { /* counted when it can be */ } }
      throw e;
    }
  }
  const posterFrom = (req, opts) => keyed(clientIp(req), req.headers, () => identity.posterOf(req, opts));
  /** The poster's requests and, when any was removed from a full topic, that list with its note. */
  async function mineAnswer(who) {
    const requests = await board.mine(who);
    const gone = await board.removed(who);
    return { requests, ...(requests.length ? {} : { note: MINE_EMPTY_NOTE }), ...(gone.length ? { removed: gone, removedNote: REMOVED_NOTE } : {}) };
  }
  async function fail(req, res, e) {
    const status = Number(e?.statusCode) >= 400 && Number(e?.statusCode) < 600 ? Number(e.statusCode) : 500;
    if (e?.retryAfter) res.set("Retry-After", String(e.retryAfter));
    return res.status(status).json({ error: status === 500 ? ERRORS.storeDown : String(e.message), ...(e?.nextSlotAt ? { nextSlotAt: e.nextSlotAt } : {}), charged: false, ...(status === 401 ? { how: howFields().post } : {}) });
  }

  // ---- public, read only ------------------------------------------------------
  const publicCache = (res) => res.set("Cache-Control", `public, max-age=${BOARD_CACHE_SECONDS}`).vary(BOARD_TOKEN_HEADER);
  /**
   * The placed ad as the feed carries it. The seller ads system names the
   * advertiser in plain fields (its host, the address it sells at); here every
   * part the seller controls sits inside `sellerProvided`, marked untrusted,
   * as a seller's answer does (untrustedAddress), and the plain fields hold
   * only what is ours: the label, the disclosure (which points at that field
   * for the host), our own link, the price we read and when. Built from named
   * fields, so a field the ads system adds later is not passed through unseen.
   */
  const boardAdRow = (row) => {
    const host = String(row?.sponsor?.domain || ""), named = (t) => (host ? String(t || "").split(host).join(AD_SELLER_REF) : String(t || ""));
    const e = row?.endpoint || {};
    // The seller's words are the ads system's own envelope, built again by the one builder (addSellerProvided), so every
    // value in it was read by its rule; the host and the address we probed are added beside them, under the same mark.
    const provided = { ...(addSellerProvided(row.sellerProvided, {}) || {}), untrusted: true, note: AD_SELLER_NOTE, host, method: e.method, url: e.url, ...(Array.isArray(e.networks) ? { networks: e.networks } : {}) };
    return {
      sponsored: true, label: row.label,
      ...(row.freePlacement ? { freePlacement: true } : {}),
      disclosure: named(row.disclosure), whyShown: named(row.whyShown), outsideService: true,
      link: row.link, campaign: row.campaign,
      price: e.price, priceUsd: e.priceUsd, priceReadAt: e.priceReadAt,
      sellerProvided: provided,
    };
  };
  const adFields = (feed, req) => {
    if (!requestBoardBuyOn(env)) return {};
    let ad = null;
    try { ad = adFor(feed?.mostWanted?.topics?.[0]?.topicLabel || null, req); } catch { ad = null; }
    return ad ? { ...ad, ...(Array.isArray(ad.sponsored) ? { sponsored: ad.sponsored.map(boardAdRow) } : {}) } : {};
  };
  app.get(BOARD_FEED_PATH, async (req, res) => {
    if (limited(req, res, readLimiter)) return;
    await board.fresh();
    const feed = await board.feedSliced();
    if (!feed) return res.status(503).set("Retry-After", "30").set("Cache-Control", "no-store").json({ error: ERRORS.storeDown, charged: false });
    const ads = adFields(feed, req);
    // A feed that carries an ad is kept by no shared cache, as the pages that carry one are.
    if (Object.keys(ads).length) res.set("Cache-Control", "private, no-cache"); else publicCache(res);
    return res.json({ ...feed, ...ads, how: howFields() });
  });
  app.get(BOARD_PAGE_PATH, async (req, res) => {
    await board.fresh();
    const feed = await board.feedSliced();
    const html = requestBoardPage(baseUrl, feed, { buy: requestBoardBuyOn(env), offers: requestBoardOffersOn(env), ready: board.ready() });
    if (!feed) return res.status(503).set("Retry-After", "30").set("Cache-Control", "no-store").type("html").send(html);
    return sendPage(req, res, html, requestBoardBuyOn(env) ? feed.mostWanted?.topics?.[0]?.topicLabel || null : undefined);
  });

  // ---- the poster ---------------------------------------------------------------
  app.post(BOARD_REQUESTS_PATH, ...parse, async (req, res) => {
    noStore(res);
    if (limited(req, res, postLimiter)) return;
    try {
      if (!board.ready()) throw bad(ERRORS.noSecret, 503, { retryAfter: 300 });
      const poster = await posterFrom(req, { mustHavePaid: true, action: "post" });
      if (!poster) throw bad(ERRORS.needProof, 401);
      // How the poster proved itself is kept with the request (credits or wallet): credits do not pay for an outside seller's tool, so such a request is shown no router call for one.
      const out = await board.post({ poster, network: board.network(wideNetworkKey(clientIp(req))), input: req.body, paysWith: /^Bearer a402_/.test(String(headerOf(req, "authorization") || "")) ? "credits" : "wallet" });
      return res.status(201).json({ ...out, charged: false, read: HOW_TO_READ });
    } catch (e) { return fail(req, res, e); }
  });
  app.get(BOARD_MINE_PATH, async (req, res) => {
    noStore(res);
    if (limited(req, res, readLimiter)) return;
    try {
      const token = headerOf(req, BOARD_TOKEN_HEADER);
      const poster = isBoardToken(token) ? null : await posterFrom(req, { action: "read" });
      if (!poster && !isBoardToken(token)) throw bad(ERRORS.needProof, 401);
      return res.json({ ...(await mineAnswer({ poster, token })), charged: false });
    } catch (e) { return fail(req, res, e); }
  });
  app.delete(`${BOARD_REQUESTS_PATH}/:id`, async (req, res) => {
    noStore(res);
    if (limited(req, res, postLimiter)) return;
    try {
      const token = headerOf(req, BOARD_TOKEN_HEADER);
      const poster = isBoardToken(token) ? null : await posterFrom(req, { action: "delete", id: String(req.params.id || "") });
      if (!poster && !isBoardToken(token)) throw bad(ERRORS.needProof, 401);
      return res.json({ ...(await board.remove({ id: String(req.params.id || ""), poster, token })), charged: false });
    } catch (e) { return fail(req, res, e); }
  });

  // ---- a seller -------------------------------------------------------------------
  /** The listed seller a request names and proves it runs, or a refusal. Nothing about a request is read before this passes. */
  async function provenSeller(req, raw) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name || name.length > 512) throw bad(ERRORS.sellerUnknown, 404);
    const key = sellerKeyOf(name);
    if (!key) throw bad(ERRORS.sellerUnknown, 404);
    const v = await ownerProof.verify(key, headerOf(req, OWNER_PROOF_HEADER) || "", { caller: req.ip || "?" });
    if (v.ok) return key;
    if (v.reason === "busy" || v.reason === "caller-busy") throw bad(ERRORS.ownerBusy, v.reason === "busy" ? 503 : 429, { retryAfter: 5 });
    throw Object.assign(bad(ERRORS.ownerProof, 403), { how: OWNER_PROOF_HOW });
  }
  /** Where this owner proof came from, as the count's own-purchase check keeps it (src/request-board.js noteProofPlace): digests only. */
  const shownFrom = async (req) => ({ network: board.network(wideNetworkKey(clientIp(req))), poster: await identity.keyPosterOf(req) });
  const sellerFail = (req, res, e) => (e?.how ? res.status(403).json({ error: String(e.message), how: e.how, charged: false }) : fail(req, res, e));
  app.post(`${BOARD_REQUESTS_PATH}/:id/answers`, ...parse, async (req, res) => {
    noStore(res).vary(OWNER_PROOF_HEADER);
    if (limited(req, res, sellerLimiter)) return;
    try {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw bad(ERRORS.body);
      const sellerKey = await provenSeller(req, req.body.seller);
      return res.status(201).json({ ...(await board.answer({ sellerKey, requestId: String(req.params.id || ""), input: req.body, shownFrom: await shownFrom(req) })), charged: false });
    } catch (e) { return sellerFail(req, res, e); }
  });
  app.post(BOARD_OFFERS_PATH, ...parse, async (req, res) => {
    noStore(res).vary(OWNER_PROOF_HEADER);
    if (!requestBoardOffersOn(env)) return res.status(404).json({ error: ERRORS.offersOff });
    if (limited(req, res, sellerLimiter)) return;
    try {
      if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) throw bad(ERRORS.body);
      const sellerKey = await provenSeller(req, req.body.seller);
      return res.status(201).json({ ...(await board.offer({ sellerKey, input: req.body, shownFrom: await shownFrom(req) })), charged: false });
    } catch (e) { return sellerFail(req, res, e); }
  });
  app.delete(`${BOARD_OFFERS_PATH}/:id`, async (req, res) => {
    noStore(res).vary(OWNER_PROOF_HEADER);
    if (!requestBoardOffersOn(env)) return res.status(404).json({ error: ERRORS.offersOff });
    if (limited(req, res, sellerLimiter)) return;
    try {
      const sellerKey = await provenSeller(req, req.query?.seller);
      return res.json({ ...(await board.removeOffer({ sellerKey, id: String(req.params.id || "") })), charged: false });
    } catch (e) { return sellerFail(req, res, e); }
  });

  // ---- what the search surfaces and the connector read -----------------------------
  const mcp = {
    /** board.post on the connector: under a sign-in the signed-in key posts; else the request's own key or wallet proof headers. */
    async post(args, { grant = null, ip = "?", headers = {} } = {}) {
      { const rl = postLimiter.check(ip); if (rl.limited) throw bad(ERRORS.rate, 429, { retryAfter: retryAfterSecondsOf(rl.retryAfterSeconds) }); }
      if (!board.ready()) throw bad(ERRORS.noSecret, 503);
      const poster = grant?.keyId ? await identity.posterOfKeyId(grant.keyId, { mustHavePaid: true }) : await keyed(ip, headers, () => identity.posterOf({ headers }, { mustHavePaid: true, action: "post" }));
      if (!poster) throw bad(MCP_NEEDS_PROOF, 401);
      return { ...(await board.post({ poster, network: board.network(wideNetworkKey(ip)), input: args, paysWith: grant?.keyId || /^Bearer a402_/.test(String(headers?.authorization || "")) ? "credits" : "wallet" })), charged: false, read: HOW_TO_READ };
    },
    /** board.mine on the connector: the signed-in key's requests, else the ones a read token names. */
    async mine(args, { grant = null, ip = "?", headers = null } = {}) {
      { const rl = readLimiter.check(ip); if (rl.limited) throw bad(ERRORS.rate, 429, { retryAfter: retryAfterSecondsOf(rl.retryAfterSeconds) }); }
      const token = isBoardToken(args?.boardToken) ? args.boardToken : null;
      // Under a sign-in the signed-in key reads; else a read token; else (A2A) the request's own credits key.
      const poster = grant?.keyId ? await identity.posterOfKeyId(grant.keyId) : !token && headers && /^Bearer a402_/.test(String(headers.authorization || "")) ? await keyed(ip, headers, () => identity.posterOf({ headers }, { action: "read" })) : null;
      if (!poster && !token) throw bad(MCP_NEEDS_PROOF, 401);
      return { ...(await mineAnswer({ poster, token })), ...(requestBoardBuyOn(env) ? { noHeldMoney: NO_HELD_MONEY } : {}), charged: false };
    },
    /** The `boardAnswers` field of a connector search: the signed-in key's, else a read token's. */
    field({ grant = null, token = null } = {}) {
      const poster = grant?.keyId ? board.poster("credits", grant.keyId) : null;
      return boardAnswersField(board, { poster, token });
    },
  };
  return {
    mcp,
    /**
     * The board's block of /api/pricing, read by the npm MCP server (mcp/index.js):
     * that package cannot see this server's switch, so it lists board.post and
     * board.mine only while this block is served, with the tool text given here.
     */
    pricing: () => ({
      page: BOARD_PAGE_PATH, feed: BOARD_FEED_PATH, post: BOARD_REQUESTS_PATH, mine: BOARD_MINE_PATH,
      buy: requestBoardBuyOn(env), offers: requestBoardOffersOn(env),
      headers: { token: BOARD_TOKEN_HEADER, wallet: BOARD_WALLET_HEADER, proof: BOARD_PROOF_HEADER },
      walletProof: { wallets: "EVM only; with any other wallet use a credits key", actions: BOARD_PROOF_ACTIONS, seconds: BOARD_PROOF_SKEW_SECONDS, how: HOW_TO_POST_WALLET },
      lead: BOARD_DATA_LEAD, tools: boardToolListing(),
    }),
    /** A request's network as the board keeps it: a keyed digest. */
    networkOf: (req) => { try { return board.network(wideNetworkKey(clientIp(req))); } catch { return null; } },
    /** The `boardAnswers` field of an HTTP search answer, for a request that sends its read token; null otherwise. */
    findField: (req) => boardAnswersField(board, { token: headerOf(req, BOARD_TOKEN_HEADER) }),
  };
}
