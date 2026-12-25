// A credits top-up paid from a wallet: the engine (src/credits-purchase.js)
// and its HTTP shape (src/credits-purchase-route.js). Offline: real challenge
// mint and challenge check (src/mpp-tempo.js), a memory store, and stubs for
// the key's balance, the sender proof, the screen, the relay and the chain.
// What it holds: whole cents end to end, one purchase per Idempotency-Key, a
// challenge that pays only the purchase it was issued for, every refusal
// before money moves, credit only after the chain's proof, and exactly one
// outcome per transfer (credited, or owed back, or held).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import express from "express";
import { Challenge, Credential } from "mppx";

process.env.TEMPO_API_KEY = "test-tempo-key";
process.env.TEMPO_RECIPIENT_ADDRESS = "0x000000000000000000000000000000000000dEaD";
process.env.TEMPO_CURRENCY = "0x2000000000000000000000000000000000000000";
const SECRET = "purchase-test-secret", REALM = "test.local", BASE = "https://test.local";

const { mintTempoChallenge, tempoChallengeNotOurs, checkTempoCredentialBinding } = await import("../src/mpp-tempo.js");
const { checkStripeCredentialBinding } = await import("../src/mpp-stripe.js");
const P = await import("../src/credits-purchase.js");
const { creditsPurchaseHandlers, purchaseKeyOf, purchaseCredentialOf } = await import("../src/credits-purchase-route.js");
const { createReplayGuard } = await import("../src/replay-guard.js");
const { challengeMetaOf, challengeKindOf } = await import("../src/challenge-kind.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// ---- ids, cents, body ---------------------------------------------------------
const id1 = P.purchaseIdOf(SECRET, "key_1", "idem-1");
ok(P.isPurchaseId(id1) && id1 === P.purchaseIdOf(SECRET, "key_1", "idem-1"), "the same key and Idempotency-Key name the same purchase id");
ok(id1 !== P.purchaseIdOf(SECRET, "key_2", "idem-1") && id1 !== P.purchaseIdOf(SECRET, "key_1", "idem-2") && id1 !== P.purchaseIdOf("other", "key_1", "idem-1"), "another key, another Idempotency-Key or another secret names another id");
ok(P.purchaseIdOf(SECRET, "key_1", "") === null && P.purchaseIdOf("", "key_1", "x") === null, "no id without a secret or an Idempotency-Key");
ok(P.usdTextToCents("10") === 1000 && P.usdTextToCents("10.0") === 1000 && P.usdTextToCents("10.00") === 1000 && P.usdTextToCents("2.5") === 250, "a dollar figure is read to whole cents by pattern");
ok([10, "10.001", "1e1", "-5", " ", "0x10", "10,00", null, "010"].every((v) => P.usdTextToCents(v) === null), "a number, an exponent, a third decimal or a sign is not a dollar figure");
ok(P.centsToBaseUnits(1000) === 10_000_000n && P.centsToBaseUnits(200) === 2_000_000n && P.centsToBaseUnits(10.5) === null && P.centsToBaseUnits(0) === null, "cents become base units in integers: $10.00 is 10000000");
const PACKS = { "credits-2": { cents: 200 }, "credits-10": { cents: 1000 }, "credits-100": { cents: 10000 } };
const TERMS = "2026-12-22";
const body = (b) => P.parsePurchaseBody(b, { packs: PACKS, termsVersion: TERMS, termsUrl: `${BASE}/terms` });
ok(body({ pack: "credits-10", terms: TERMS }).cents === 1000 && body({ credit_amount_usd: "10.00", terms: TERMS }).packKey === "credits-10", "a pack id, or a figure equal to a pack's price, names the pack");
ok(body({ credit_amount_usd: "7.00", terms: TERMS }).body?.code === "amount_not_a_pack" && body({ credit_amount_usd: 10, terms: TERMS }).body?.code === "amount_not_a_pack", "a figure that is not a pack's price, or not a string, is a 400");
ok(body({ pack: "credits-999", terms: TERMS }).body?.code === "unknown_pack" && body({ pack: "__proto__", terms: TERMS }).body?.code === "unknown_pack" && body({ terms: TERMS }).body?.code === "pack_required" && body(null).http === 400, "an unknown pack, no pack or no body is a 400");
ok(body({ pack: "credits-10" }).body?.code === "terms_version" && body({ pack: "credits-10", terms: "2020-01-01" }).body?.termsVersion === TERMS, "the request must carry the current terms version; the 400 names it");

// ---- a harness: the engine over stubs -------------------------------------------
const ADDR = "0x1111111111111111111111111111111111111111", LISTED = "0x2222222222222222222222222222222222222222";
function harness(o = {}) {
  const h = { now: Date.now(), sent: [], owed: [], events: [], reserved: new Map(), credited: new Map(), balanceMicro: 5_000_000, landed: o.landed ?? true, screenVerdict: "clear", keyClosed: false, broadcastResult: { ok: true, receipt: "rcpt" }, payer: ADDR, proof: "proven", validateResult: null };
  h.store = P.createMemoryPurchaseStore();
  h.guard = createReplayGuard();
  h.credits = {
    eligibility: async () => ({ ok: true }),
    reserve: async (keyId, { id, cents }) => { if (h.reserveRefusal) return h.reserveRefusal; if (h.credited.has(id)) return { ok: true, credited: true }; h.reserved.set(id, cents); return { ok: true }; },
    release: async (keyId, id) => { h.reserved.delete(id); },
    paid: async (keyId, { id, cents }) => { if (h.paidThrows) throw new Error("store down"); if (h.keyClosed) { h.reserved.delete(id); return { ok: false, why: "refund_requested" }; } if (h.credited.has(id)) return { ok: true, dup: true, balanceMicro: h.balanceMicro }; h.credited.set(id, cents); h.reserved.delete(id); h.balanceMicro += cents * 10_000; return { ok: true, balanceMicro: h.balanceMicro }; },
  };
  h.engine = P.createCreditsPurchase({
    secretKey: SECRET, realm: REALM, baseUrl: BASE, store: h.store, credits: h.credits, packs: () => PACKS, termsVersion: () => TERMS, termsHash: () => "hash-of-terms",
    tokens: () => [process.env.TEMPO_CURRENCY], labelOf: () => "pathUSD", decimals: () => 6,
    mint: ({ amountBaseUnits, meta, description, credentialHeader, currencies }) => mintTempoChallenge({ priceUsd: Number(amountBaseUnits) / 1e6, amountBaseUnits, description, realm: REALM, secretKey: SECRET, timeoutSeconds: 300, meta, currencies, credentialHeader, pullOnly: true }),
    ours: (ch) => tempoChallengeNotOurs(ch, { secretKey: SECRET, realm: REALM }),
    prove: async () => (h.proof === "proven" ? { status: "proven", address: h.payer, addresses: [h.payer], envelope: "secp256k1" } : { status: h.proof }),
    screen: (addresses) => (h.screenVerdict === "unavailable" ? { verdict: "unavailable" } : (addresses.includes(LISTED) || h.screenVerdict === "listed") && addresses.length ? { verdict: "listed", address: addresses.includes(LISTED) ? LISTED : addresses[0], publishDate: "2026-12-20" } : { verdict: "clear", publishDate: "2026-12-20", fetchedAt: "2026-12-23T00:00:00.000Z" }),
    validate: async () => h.validateResult || { ok: true, validation: {} },
    broadcast: async (c) => { h.sent.push(c); return h.broadcastResult; },
    // The chain as the engine reads it: readable, and either showing the transfer final or showing no receipt
    // (its head at the harness clock). A chain that cannot be read is scripts/test-credits-purchase-chain.js.
    confirm: async (c) => { h.confirms = (h.confirms || 0) + 1; if (!h.landed) return { state: "absent", headTimeMs: h.now }; const ch = Credential.deserialize(c).challenge; return { txId: `0x${"cd".repeat(32)}`, amountAtomic: h.landedAmount ?? BigInt(ch.request.amount) }; },
    txHashOf: () => `0x${"cd".repeat(32)}`, validBeforeMs: () => h.now + 60_000, highS: () => false,
    replayGuard: h.guard, recordOwed: async (row) => { if (h.owedFails) return "failed"; h.owed.push(row); return "minted"; }, ledgerHolds: async () => Boolean(h.ledgerHolds),
    recordSanctions: async (ev) => { h.events.push(ev); }, pushTransfer: async (c) => { h.pushes = [...(h.pushes || []), c]; return h.pushTransfer || null; },
    confirmBoundMs: o.confirmBoundMs ?? 50, now: () => h.now, log: () => {},
  });
  h.offer = (keyId = "key_1", packKey = "credits-10", idem = "idem-1", extra = {}) => {
    const id = h.engine.idOf(keyId, idem);
    const q = h.engine.quote({ keyId, packKey, cents: PACKS[packKey].cents, id, ...extra });
    return { id, keyId, packKey, cents: PACKS[packKey].cents, header: q.header, body: q.body, challenge: Challenge.deserialize(q.header) };
  };
  h.cred = (offer, payload = { signature: `0x76${"ab".repeat(40)}`, type: "transaction" }) => Credential.serialize({ challenge: offer.challenge, payload });
  h.pay = (offer, credential = h.cred(offer), over = {}) => h.engine.pay({ keyId: offer.keyId, id: offer.id, packKey: offer.packKey, cents: offer.cents, credential, country: "US", ...over });
  return h;
}

// ---- the quote: one exact challenge, bound to the purchase ---------------------
{
  const h = harness();
  const o = h.offer();
  ok(o.challenge.method === "tempo" && o.challenge.intent === "charge" && o.challenge.request.amount === "10000000", "the 402 offers a tempo charge for exactly the pack's base units ($10.00 is 10000000)");
  ok(o.body.status === "awaiting_payment" && o.body.creditUsd === "10.00" && o.body.feeUsd === "0.00" && o.body.totalUsd === "10.00" && o.body.id === o.id && JSON.stringify(o.body.methods) === '["tempo"]', "the 402 body names the purchase, the credit, no fee, and the one method");
  ok(JSON.stringify(o.challenge.request.methodDetails?.supportedModes) === '["pull"]', "the challenge asks for a signed transaction only");
  const meta = challengeMetaOf(o.challenge);
  ok(meta.a402_kind === "credits-purchase" && meta.a402_key === "key_1" && meta.a402_pack === "credits-10" && meta.a402_cents === "1000" && meta.a402_id === o.id && meta.a402_terms === TERMS && typeof o.challenge.opaque === "string", "the challenge binds the kind, key, pack, cents, purchase id and terms version under its HMAC");
  const bearer = h.offer("key_1", "credits-10", "idem-b", { keyInAuthorization: true });
  ok(/header="Payment-Authorization"/.test(bearer.header) && !/header=/.test(o.header), "with the key in Authorization: Bearer, the challenge names Payment-Authorization as the credential's header");
  // Binding: this purchase only.
  const good = { ours: (ch) => tempoChallengeNotOurs(ch, { secretKey: SECRET, realm: REALM }), keyId: "key_1", packKey: "credits-10", cents: 1000, id: o.id, terms: TERMS, tokens: [process.env.TEMPO_CURRENCY] };
  ok(P.checkPurchaseBinding(h.cred(o), good).ok === true, "a credential for the purchase's own challenge binds");
  ok(/another key/.test(P.checkPurchaseBinding(h.cred(o), { ...good, keyId: "key_2" }).reason), "a challenge issued for another key is refused");
  ok(/another purchase/.test(P.checkPurchaseBinding(h.cred(o), { ...good, id: "cp_000000000000000000000000" }).reason), "a challenge issued under another Idempotency-Key is refused");
  ok(/another pack/.test(P.checkPurchaseBinding(h.cred(o), { ...good, packKey: "credits-100", cents: 10000 }).reason), "a challenge for a smaller pack never pays a larger one");
  ok(/earlier terms/.test(P.checkPurchaseBinding(h.cred(o), { ...good, terms: "2027-01-01" }).reason), "a challenge issued under an earlier terms version is refused");
  const forged = Credential.serialize({ challenge: Challenge.from({ realm: REALM, method: "tempo", intent: "charge", expires: new Date(Date.now() + 60_000), request: o.challenge.request, meta, secretKey: "not-our-secret" }), payload: { signature: "0x76ab", type: "transaction" } });
  ok(P.checkPurchaseBinding(forged, good).ok === false, "a challenge minted with another secret is refused");
  const push = h.cred(o, { hash: `0x${"ab".repeat(32)}`, type: "hash" });
  const pb = P.checkPurchaseBinding(push, good);
  ok(pb.ok === false && pb.push === true && /signed transaction/.test(pb.reason), "a transfer already sent is not taken on this route");
  ok(P.checkPurchaseBinding(h.cred(o), { ...good, highS: () => true }).ok === false, "a transaction signed in the high-s form is refused");
  ok(challengeKindOf(o.challenge) === "credits-purchase" && challengeKindOf({ opaque: "not-json" }) === null && challengeKindOf({ opaque: Buffer.from('["a402_kind"]').toString("base64url") }) === null && challengeKindOf(null) === null, "the kind is read from the challenge as a credential carries it, and never throws");
  // A catalog challenge (no purchase mark) never buys credits.
  const plain = Challenge.deserialize(mintTempoChallenge({ priceUsd: 10, description: "a call", realm: REALM, secretKey: SECRET }));
  ok(/not issued for a credits purchase/.test(P.checkPurchaseBinding(Credential.serialize({ challenge: plain, payload: { signature: "0x76ab", type: "transaction" } }), good).reason), "a challenge issued for a paid call never buys credits");
  // And the other way: the Tempo gate and the card gate refuse a purchase challenge.
  const gate = checkTempoCredentialBinding(h.cred(o), { secretKey: SECRET, realm: REALM, priceFor: () => ({ priceUsd: 0.01 }) }, { method: "GET", path: "/api/uuid" });
  ok(gate.ok === false && /issued for a credits purchase/.test(gate.reason), `the Tempo gate refuses a purchase challenge on a paid route (${gate.reason})`);
  const stripeSide = checkStripeCredentialBinding(h.cred(o), { secretKey: SECRET, realm: REALM, priceFor: () => ({ priceUsd: 0.01 }) }, { method: "GET", path: "/api/uuid" });
  ok(stripeSide.ok === false, "the card gate refuses it too");
  ok(mintTempoChallenge({ priceUsd: 10, amountBaseUnits: 10_000_000n, description: "x", realm: REALM, secretKey: SECRET, meta: { a402_kind: 5 } }) === null && mintTempoChallenge({ priceUsd: 10, amountBaseUnits: "1e7", description: "x", realm: REALM, secretKey: SECRET }) === null, "the mint refuses a non-string meta value and a non-integer amount");
}

// ---- the paid path: credited once ------------------------------------------------
{
  const h = harness();
  const o = h.offer();
  const cred = h.cred(o);
  const r = await h.pay(o, cred);
  ok(r.http === 200 && r.body.status === "credited" && r.body.creditedUsd === "10.00" && r.body.paidUsd === "10.00" && r.body.balanceUsd === "15.00" && r.body.reference === `0x${"cd".repeat(32)}`, "a paid request answers 200 with the credit, the price paid, the new balance and the transfer's hash");
  ok(r.headers?.["Payment-Receipt"] === "rcpt" && h.sent.length === 1 && h.credited.get(o.id) === 1000 && h.reserved.size === 0, "one broadcast, one credit, the reservation cleared");
  const row = await h.store.get(o.id);
  ok(row.state === "credited" && row.payer === ADDR && row.country === "US" && row.terms === TERMS && row.termsHash === "hash-of-terms" && row.screen1.verdict === "clear" && row.screen1.publishDate === "2026-12-20" && row.screen2.verdict === "clear" && row.token === process.env.TEMPO_CURRENCY.toLowerCase() && row.amountAtomic === "10000000" && !("credential" in row), "the record keeps the payer, country, terms version and hash, both screens and the list's date, and drops the credential at the end");
  const again = await h.pay(o, cred);
  ok(again.http === 200 && again.headers["X-Idempotent-Replay"] === "true" && again.body.status === "credited" && h.sent.length === 1 && h.balanceMicro === 15_000_000, "the same Idempotency-Key again returns the same answer, marked a replay, and sends nothing");
  const o2 = h.offer("key_1", "credits-100", "idem-1");
  ok((await h.pay(o2)).http === 409 && (await h.engine.replayAnswer(await h.store.get(o.id), { packKey: "credits-100" })).body.code === "idempotency_key_reused", "the same Idempotency-Key with another pack is a 409");
  // The same challenge under a new Idempotency-Key cannot pay again.
  const other = h.offer("key_1", "credits-10", "idem-2");
  const crossed = await h.pay(other, cred);
  ok(crossed.http === 402 && h.sent.length === 1, "a credential already used does not pay a second purchase");
  ok((await h.engine.status(o.id, "key_1")).status === "credited" && (await h.engine.status(o.id, "key_2")) === null && (await h.engine.status("nope", "key_1")) === null, "the status is read by the key that owns the purchase, and by no other");
}

// ---- refusals before money moves ---------------------------------------------------
{
  const h = harness();
  h.screenVerdict = "unavailable";
  const o = h.offer();
  let r = await h.pay(o);
  ok(r.http === 503 && r.headers["Retry-After"] === "60" && r.body.charged === false && h.sent.length === 0 && !(await h.store.get(o.id)), "while the sanctions lists cannot be screened against, the paid request is a 503 and nothing is sent");
  h.screenVerdict = "clear";
  r = await h.pay(o);
  ok(r.http === 200, "the same credential pays once the lists are back (the refusal released its claim)");

  const h2 = harness(); h2.payer = LISTED;
  const o2 = h2.offer();
  r = await h2.pay(o2);
  ok(r.http === 403 && r.problem.details.charged === false && h2.sent.length === 0 && !(await h2.store.get(o2.id)) && h2.reserved.size === 0, "a listed paying wallet is refused before anything is sent, with nothing reserved or recorded as a purchase");
  ok(h2.events.length === 1 && h2.events[0].kind === "screen-hit" && h2.events[0].address === LISTED && h2.events[0].listPublishDate === "2026-12-20" && h2.events[0].amountUsd === 10, "and the refusal is put on record as a rejected transaction, with the list's publication date");
  ok(!/sanction|listed|OFAC/i.test(JSON.stringify(r.problem)), "the refusal does not say why");

  const h3 = harness(); h3.proof = "unproven";
  r = await h3.pay(h3.offer());
  ok(r.http === 402 && r.challenge && r.problem.details.reason === "sender-unproven" && h3.sent.length === 0, "a paying wallet that cannot be proven is refused with a fresh challenge and nothing sent");
  h3.proof = "unavailable";
  r = await h3.pay(h3.offer("key_1", "credits-10", "idem-9"));
  ok(r.http === 503 && r.headers["Retry-After"] === "3" && h3.sent.length === 0, "a proof read that did not answer is a 503 to retry, never a guess");

  const h4 = harness(); h4.reserveRefusal = { ok: false, http: 409, code: "daily_purchase_limit", message: "The daily purchase limit is reached." };
  r = await h4.pay(h4.offer());
  ok(r.http === 409 && r.body.code === "daily_purchase_limit" && r.body.charged === false && h4.sent.length === 0 && !(await h4.store.get(h4.offer().id)), "a reservation the key refuses (cap, daily limit, closed) is a 409 with nothing sent; never a 429");

  const h5 = harness(); h5.validateResult = { ok: false, cls: "insufficient-balance", reason: "insufficient balance" };
  r = await h5.pay(h5.offer());
  ok(r.http === 402 && r.challenge && h5.sent.length === 0 && h5.reserved.size === 0, "a credential the relay does not validate is refused before the reservation");

  const h6 = harness();
  const o6 = h6.offer();
  r = await h6.pay(o6, h6.cred(o6, { hash: `0x${"ab".repeat(32)}`, type: "hash" }));
  ok(r.http === 402 && r.problem.details.reason === "push-not-accepted" && h6.pushes?.length === 1 && h6.sent.length === 0 && h6.credited.size === 0, "a transfer already sent credits nothing and is handed to the owed-back hook");

  const h7 = harness(); h7.guard = null;
  const g = { begin: async () => "unavailable", release: async () => {}, settle: async () => {} };
  const e7 = P.createCreditsPurchase({ secretKey: SECRET, realm: REALM, store: h7.store, credits: h7.credits, packs: () => PACKS, termsVersion: () => TERMS, tokens: () => null, mint: () => "x", ours: (ch) => tempoChallengeNotOurs(ch, { secretKey: SECRET, realm: REALM }), prove: async () => ({ status: "proven", address: ADDR }), screen: () => ({ verdict: "clear" }), validate: async () => ({ ok: true }), broadcast: async () => { h7.sent.push(1); return { ok: true }; }, confirm: async () => null, txHashOf: () => null, replayGuard: g, recordOwed: async () => "minted" });
  const o7 = h7.offer();
  r = await e7.pay({ keyId: o7.keyId, id: o7.id, packKey: o7.packKey, cents: o7.cents, credential: h7.cred(o7) });
  ok(r.http === 503 && r.body.code === "replay_store_unavailable" && h7.sent.length === 0, "without the shared store's claim nothing moves: a 503 with Retry-After");
}

// ---- not final yet: 202, then the sweep credits it once ------------------------------
{
  const h = harness({ landed: false });
  const o = h.offer();
  const cred = h.cred(o);
  let r = await h.pay(o, cred);
  ok(r.http === 202 && r.headers.Location === `/api/credits/purchases/${o.id}` && r.headers["Retry-After"] === "10" && r.body.status === "processing" && h.credited.size === 0, "a transfer the chain does not show final yet answers 202 with the status URL, and no credit");
  ok(h.reserved.get(o.id) === 1000 && (await h.store.get(o.id)).state === "settling" && (await h.store.get(o.id)).credential === cred, "the reservation and the record stand while it settles");
  r = await h.pay(o, cred);
  ok(r.http === 202 && h.sent.length === 1, "the same request again answers 202 and does not broadcast twice");
  ok((await h.engine.status(o.id, "key_1")).status === "processing", "GET reads processing");
  h.landed = true;
  ok((await h.engine.sweep()) === 1 && (await h.store.get(o.id)).state === "credited" && h.credited.get(o.id) === 1000, "once the chain shows it final, the sweep credits it");
  await h.engine.sweep(); await h.engine.resolve(o.id);
  ok(h.balanceMicro === 15_000_000 && h.owed.length === 0, "and only once, however often the row is read again");
  r = await h.pay(o, cred);
  ok(r.http === 200 && r.body.status === "credited", "the request then answers 200");
}

// ---- never landed: failed, uncharged, the id reusable ---------------------------------
{
  const h = harness({ landed: false });
  const o = h.offer();
  await h.pay(o);
  h.now += 60_000 + P.PURCHASE_LAND_MARGIN_MS + 1;
  await h.engine.sweep();
  const row = await h.store.get(o.id);
  ok(row.state === "failed" && row.charged === false && row.reason === "not_landed" && h.reserved.size === 0 && h.credited.size === 0 && h.owed.length === 0, "a transaction past its validity that never landed is failed, uncharged, its reservation released");
  ok((await h.engine.status(o.id, "key_1")).charged === false, "GET says nothing was charged");
  h.landed = true;
  const o2 = h.offer(); // the same Idempotency-Key, a fresh challenge
  const r = await h.pay(o2);
  ok(r.http === 200 && (await h.store.get(o.id)).state === "credited" && (await h.store.get(o.id)).reason === undefined, "the same Idempotency-Key can then pay with a fresh challenge");

  const hb = harness({ landed: false }); hb.broadcastResult = { ok: false, cls: "relay-unreachable", connectPhase: true };
  const ob = hb.offer();
  const rb = await hb.pay(ob);
  ok(rb.http === 402 && rb.challenge && rb.problem.details.charged === false && (await hb.store.get(ob.id)).state === "failed" && hb.reserved.size === 0, "a broadcast that never left is failed at once with a fresh challenge");
  const hc = harness({ landed: false }); hc.broadcastResult = { ok: false, cls: "relay-unavailable", relayStatus: 502 };
  const rc = await hc.pay(hc.offer());
  ok(rc.http === 202 && hc.reserved.size === 1, "a broadcast whose fate is unknown is never called failed: 202, the reservation kept");
}

// ---- one outcome: owed back when it cannot be credited --------------------------------
{
  const h = harness(); h.keyClosed = true;
  const o = h.offer();
  const r = await h.pay(o);
  const row = await h.store.get(o.id);
  ok(r.http === 409 && r.body.status === "refund_owed" && row.state === "refund_owed" && row.owedBooked === true && h.credited.size === 0, "a payment that arrived for a key since closed is not credited: it is owed back");
  ok(h.owed.length === 1 && h.owed[0].payer === ADDR && h.owed[0].tx === `0x${"cd".repeat(32)}` && h.owed[0].priceUsd === 10 && h.owed[0].wire === "mpp-tempo-credits" && h.owed[0].network === "tempo", "one owed row: to the proven paying address, for the price paid, under the purchase wire");
  h.keyClosed = false;
  await h.engine.sweep(); await h.engine.resolve(o.id);
  ok(h.credited.size === 0 && h.owed.length === 1 && (await h.store.get(o.id)).state === "refund_owed", "a purchase owed back is never credited later, and owed once");

  const h2 = harness(); h2.keyClosed = true; h2.owedFails = true;
  const o2 = h2.offer();
  await h2.pay(o2);
  ok((await h2.store.get(o2.id)).state === "refund_owed" && (await h2.store.get(o2.id)).owedBooked !== true && h2.owed.length === 0, "an owed row the ledger did not take leaves the purchase marked unbooked");
  h2.owedFails = false;
  await h2.engine.sweep();
  ok(h2.owed.length === 1 && (await h2.store.get(o2.id)).owedBooked === true, "and the sweep books it");
  ok((await h2.engine.operatorView()).open.refundOwedUnbooked === 0, "the operator view counts none unbooked after");

  const h3 = harness(); h3.landedAmount = 9_999_999n;
  const o3 = h3.offer();
  await h3.pay(o3);
  ok((await h3.store.get(o3.id)).state === "refund_owed" && (await h3.store.get(o3.id)).reason === "amount_mismatch" && h3.credited.size === 0, "a transfer that is not exactly the pack's amount is never credited");

  const h4 = harness(); h4.ledgerHolds = true;
  const o4 = h4.offer();
  await h4.pay(o4);
  ok((await h4.store.get(o4.id)).state === "refund_owed" && h4.credited.size === 0, "a transfer the refund ledger already holds as owed is never credited as well");

  const h5 = harness(); h5.paidThrows = true;
  const o5 = h5.offer();
  const r5 = await h5.pay(o5);
  ok(r5.http === 202 && (await h5.store.get(o5.id)).state === "settled" && h5.owed.length === 0, "a credit write that failed leaves the purchase settled (202), neither credited nor owed");
  h5.paidThrows = false;
  await h5.engine.sweep();
  ok((await h5.store.get(o5.id)).state === "credited" && h5.credited.get(o5.id) === 1000, "and the sweep credits it");
}

// ---- listed at the second screen: held, no credit, nothing owed -------------------------
{
  const h = harness({ landed: false });
  const o = h.offer();
  await h.pay(o);
  h.landed = true; h.screenVerdict = "listed";
  await h.engine.sweep();
  const row = await h.store.get(o.id);
  ok(row.state === "blocked" && h.credited.size === 0 && h.owed.length === 0 && h.reserved.size === 0, "a wallet found listed once its payment is final gets no credit and no owed row: the payment is held");
  ok(h.events.length === 1 && h.events[0].kind === "blocked-payment" && h.events[0].paymentRef === `0x${"cd".repeat(32)}` && h.events[0].amountUsd === 10, "one blocked-payment event, with the transfer and the amount");
  const v = await h.engine.status(o.id, "key_1");
  ok(v.status === "held" && !/sanction|listed|refund/i.test(JSON.stringify({ ...v, help: "" })), "the status says held, promises nothing and does not say why");
  h.screenVerdict = "clear";
  await h.engine.sweep(); await h.engine.resolve(o.id);
  ok((await h.store.get(o.id)).state === "blocked" && h.credited.size === 0, "a held payment is never credited later");
  const hu = harness({ landed: false });
  const ou = hu.offer();
  await hu.pay(ou);
  hu.landed = true; hu.screenVerdict = "unavailable";
  await hu.engine.sweep();
  ok((await hu.store.get(ou.id)).state === "settled" && hu.credited.size === 0, "while the lists cannot be read at the second screen, the purchase waits: no credit");
}

// ---- whether the request came from New York is kept only while the purchase is open --------
{
  const NY = { region: "US-NY" };
  const ends = {
    "never landed": [{ landed: false }, async (h) => { h.now += 60_000 + P.PURCHASE_LAND_MARGIN_MS + 1; await h.engine.sweep(); }, "failed"],
    "found listed": [{ landed: false }, async (h) => { h.landed = true; h.screenVerdict = "listed"; await h.engine.sweep(); }, "blocked"],
    "owed back": [{ landed: false }, async (h) => { h.landed = true; h.keyClosed = true; await h.engine.sweep(); }, "refund_owed"],
  };
  for (const [what, [set, end, state]] of Object.entries(ends)) {
    const h = harness(set), o = h.offer();
    await h.pay(o, h.cred(o), NY);
    const open = await h.store.get(o.id); const kept = open.state === "settling" && open.requestNewYork;
    await end(h);
    const row = await h.store.get(o.id);
    ok(kept === true && row.state === state && row.requestNewYork == null, `${what}: the record no longer says the request came from New York (${kept}, ${row.state}, ${row.requestNewYork})`);
  }
  const h = harness({ landed: false }); h.broadcastResult = { ok: false, cls: "relay-unreachable", connectPhase: true };
  const seen = [], move = h.store.move; h.store.move = async (id, ...a) => { seen.push((await h.store.get(id)).requestNewYork); return move(id, ...a); };
  const o = h.offer(); await h.pay(o, h.cred(o), NY);
  const row = await h.store.get(o.id);
  ok(seen[0] === true && row.state === "failed" && row.reason === "not_sent" && row.requestNewYork == null, `never sent: nor then (${seen[0]}, ${row.reason}, ${row.requestNewYork})`);
}

// ---- what the buyer is told of a transfer already sent ------------------------------------
{
  const h = harness(), o = h.offer(), hash = `0x${"cd".repeat(32)}`;
  await h.pay(o);
  const o2 = h.offer("key_1", "credits-10", "idem-2");
  const push = (offer, x) => Credential.serialize({ challenge: offer.challenge, payload: { type: "hash", hash: x } });
  const own = (await h.pay(o2, push(o, hash))).problem?.details;
  ok(own?.reason === "push-not-accepted" && /is the payment of the purchase this challenge was issued for/.test(own.note) && h.owed.length === 0, `a purchase's own transaction, sent as its hash, is named as that purchase's payment (${own?.note})`);
  const get = h.store.get; h.store.get = async (id) => { if (id !== o2.id) throw new Error("store down"); return get(id); };
  const unread = (await h.pay(o2, push(o2, `0x${"ef".repeat(32)}`))).problem?.details;
  h.store.get = get;
  ok(/^No transfer was recorded/.test(unread?.note || "") && h.owed.length === 0, `one that could not be looked up is never said to be recorded or repaid (${unread?.note})`);
}

// ---- two requests at once under one id: one broadcast -----------------------------------
{
  const h = harness();
  const o = h.offer();
  const cred = h.cred(o);
  const [a, b] = await Promise.all([h.pay(o, cred), h.pay(o, cred)]);
  const codes = [a.http, b.http].sort().join(",");
  ok(h.sent.length === 1 && h.credited.size === 1 && (codes === "200,409" || codes === "200,200" || codes === "200,402"), `two paid requests at once broadcast once and credit once (${codes})`);
}

// ---- the store's conditional writes -------------------------------------------------------
{
  const s = P.createMemoryPurchaseStore();
  ok((await s.insert("cp_a", { state: "settling" })) === true && (await s.insert("cp_a", { state: "settling" })) === false, "one insert per purchase id");
  ok((await s.move("cp_a", ["settled"], { state: "credited" })) === null && (await s.move("cp_a", ["settling"], { state: "settled" })).state === "settled", "a row moves only from the states named");
  ok((await s.move("cp_a", ["settled"], { state: "credited", credential: null })).credential === undefined && (await s.move("cp_a", ["settled"], { state: "refund_owed" })) === null, "once credited it cannot also become owed");
  ok(P.PURCHASE_RETENTION_YEARS === 10 && P.PURCHASE_COLLECTION === "credit_purchases" && P.WALLET_PREPAID_RAIL === "wallet-prepaid" && P.PURCHASE_OWED_WIRE === "mpp-tempo-credits", "the record is kept 10 years; the rail and the wire are the purchase's own");
}

// ---- the HTTP shape -------------------------------------------------------------------------
{
  const h = harness();
  const KEY = `a402_${"k".repeat(40)}`;
  let on = true, selling = true, limited = false, listsDown = null, badHeld = false;
  const limiterCalls = [];
  const credits = {
    walletTopup: { keyOf: async (k) => (k === KEY ? { status: "ok", keyId: "key_1" } : { status: "unknown" }), eligibility: async (keyId, { cents }) => (h.ineligible ? h.ineligible : { ok: true }) },
    badKeyHeld: async () => badHeld, noteBadKey: () => { h.badNoted = (h.badNoted || 0) + 1; }, badKeyRetryAfter: () => 30,
  };
  const handlers = creditsPurchaseHandlers({
    engine: h.engine, credits, selling: () => on && selling, served: () => on, rateLimited: (req) => { limiterCalls.push(req.path); return { limited, retryAfterSeconds: 7 }; },
    credentialVerifies: (text) => { try { return tempoChallengeNotOurs(Credential.deserialize(text).challenge, { secretKey: SECRET, realm: REALM }) == null; } catch { return false; } },
    packs: () => PACKS, termsVersion: () => TERMS, screenUnavailable: () => listsDown, baseUrl: BASE, warn: () => {},
  });
  const app = express();
  app.get("/api/credits/purchases/setup", handlers.setup);
  app.get("/api/credits/purchases/:id", handlers.get);
  app.post("/api/credits/purchases", express.json(), handlers.post);
  app.use((req, res) => res.status(404).json({ error: "Not found", fellThrough: true }));
  const server = await new Promise((resolve) => { const sv = app.listen(0, "127.0.0.1", () => resolve(sv)); });
  const B = `http://127.0.0.1:${server.address().port}`;
  const post = (headers = {}, b = { pack: "credits-10", terms: TERMS }, path = "/api/credits/purchases") => fetch(`${B}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(b) });
  const K = { "X-Api-Key": KEY, "Idempotency-Key": "http-1" };

  on = false;
  let j;
  let r = await post(K);
  ok(r.status === 404 && (await r.json()).fellThrough === true && (await fetch(`${B}/api/credits/purchases/setup`)).status === 404 && (await fetch(`${B}/api/credits/purchases/cp_${"0".repeat(24)}`, { headers: K })).status === 404, "switched off, every path of the route answers as an unknown one does");
  on = true; selling = false;
  r = await post(K);
  j = await r.json();
  const setupOff = await fetch(`${B}/api/credits/purchases/setup`);
  ok(r.status === 503 && j.code === "closed" && setupOff.status === 404, `while credits are not sold, the POST is a 503 and the how-to is gone (${r.status} ${j.code} ${setupOff.status})`);
  ok((await fetch(`${B}/api/credits/purchases/cp_${"0".repeat(24)}`, { headers: K })).status === 200, "but a purchase already made can still be read");
  selling = true;

  r = await post({ "Idempotency-Key": "http-1" });
  ok(r.status === 401 && !r.headers.get("www-authenticate") && h.badNoted === 1, `no key: 401 before any challenge, counted by the failed-key bound (${r.status}, noted ${h.badNoted})`);
  r = await post({ "X-Api-Key": `a402_${"z".repeat(40)}`, "Idempotency-Key": "http-1" });
  ok(r.status === 401 && (await r.json()).code === "unknown_key" && !r.headers.get("www-authenticate"), "an unknown key: 401, never a 402");
  badHeld = true;
  r = await post({ "X-Api-Key": `a402_${"z".repeat(40)}`, "Idempotency-Key": "http-1" });
  ok(r.status === 429 && r.headers.get("retry-after") === "30", "repeated bad keys meet the existing failed-key bound");
  badHeld = false;
  r = await post(K, undefined, `/api/credits/purchases?key=${KEY}`);
  ok(r.status === 400 && (await r.json()).code === "key_in_url", "a key in the URL is refused");
  r = await post({ "X-Api-Key": KEY });
  ok(r.status === 400 && (await r.json()).code === "idempotency_key_required", "no Idempotency-Key: 400");
  r = await post({ "X-Api-Key": KEY, "Idempotency-Key": "x".repeat(257) });
  ok(r.status === 400, "an Idempotency-Key over 256 characters: 400");
  r = await post(K, { pack: "credits-7", terms: TERMS });
  ok(r.status === 400 && (await r.json()).validPacks.includes("credits-10"), "an unknown pack: 400 naming the packs");
  h.ineligible = { ok: false, http: 403, code: "wallet_topup_not_offered", message: "This way of paying is not offered for this key. Top up by card.", cardTopup: `${BASE}/credits/account` };
  r = await post(K);
  j = await r.json();
  ok(r.status === 403 && j.code === "wallet_topup_not_offered" && j.charged === false && j.cardTopup && !r.headers.get("www-authenticate"), "an ineligible key is refused before any challenge, with where to top up by card");
  h.ineligible = null;
  listsDown = "evm list not loaded";
  r = await post(K);
  ok(r.status === 503 && r.headers.get("retry-after") === "60" && !r.headers.get("www-authenticate") && !/list/.test(JSON.stringify(await r.json())), "while the sanctions lists are not loaded: 503, no challenge, and no word of why");
  listsDown = null;

  r = await post(K);
  j = await r.json();
  const header = r.headers.get("www-authenticate");
  ok(r.status === 402 && r.headers.get("cache-control") === "no-store" && /^Payment /.test(header) && j.status === "awaiting_payment" && j.totalUsd === "10.00" && P.isPurchaseId(j.id), "an eligible key gets the 402: one challenge, the purchase named, no-store");
  const ch = Challenge.deserialize(header);
  const cred = Credential.serialize({ challenge: ch, payload: { signature: `0x76${"ab".repeat(40)}`, type: "transaction" } });
  limiterCalls.length = 0; limited = true;
  r = await post({ ...K, Authorization: cred });
  j = await r.json();
  ok(r.status === 200 && j.status === "credited" && j.balanceUsd === "15.00" && limiterCalls.length === 0, "the paid retry is credited and never meets the rate limiter");
  r = await post(K);
  ok(r.status === 429 && r.headers.get("retry-after") === "7", "an unpaid request does meet it");
  r = await post({ ...K, "Idempotency-Key": "http-2", Authorization: `Payment ${"A".repeat(60)}` });
  ok(r.status === 429, "a made-up credential does not get past it");
  limited = false;
  r = await fetch(`${B}/api/credits/purchases/${j.id}`, { headers: { "X-Api-Key": KEY } });
  ok(r.status === 200 && (await r.json()).status === "credited" && r.headers.get("cache-control") === "no-store", "GET reads the purchase for its key");
  r = await fetch(`${B}/api/credits/purchases/${j.id}`);
  ok(r.status === 401, "and asks for the key");
  r = await fetch(`${B}/api/credits/purchases/not-an-id`, { headers: { "X-Api-Key": KEY } });
  ok(r.status === 404 && (await r.json()).fellThrough === true, "a path that is not a purchase id is no path of the route");
  // THE ROUTE CLOSED: the state of a purchase that exists is still answered to its key, and nothing else is.
  {
    on = false;
    const noted = h.badNoted;
    const paidId = j.id;
    r = await fetch(`${B}/api/credits/purchases/${paidId}`, { headers: { "X-Api-Key": KEY } });
    const kept = await r.json();
    ok(r.status === 200 && kept.status === "credited" && kept.id === paidId && r.headers.get("cache-control") === "no-store", `closed, a purchase that exists is still read by the key that owns it (${r.status} ${kept.status})`);
    r = await fetch(`${B}/api/credits/purchases/${paidId}`, { headers: { Authorization: `Bearer ${KEY}` } });
    ok(r.status === 200 && (await r.json()).status === "credited", "with the key as a Bearer token too");
    const fell = async (path, init) => { const x = await fetch(`${B}${path}`, init); let b = null; try { b = await x.json(); } catch { b = null; } return x.status === 404 && b?.fellThrough === true; };
    ok(await fell(`/api/credits/purchases/${paidId}`), "closed, the same id with no key is an unknown path (never a 401)");
    ok(await fell(`/api/credits/purchases/${paidId}`, { headers: { "X-Api-Key": `a402_${"z".repeat(40)}` } }), "and so it is for a key that does not own it");
    ok(await fell(`/api/credits/purchases/cp_${"0".repeat(24)}`, { headers: { "X-Api-Key": KEY } }), "and for an id nothing was paid under, whatever the key");
    ok(await fell(`/api/credits/purchases/${paidId}?key=${KEY}`, { headers: { "X-Api-Key": KEY } }), "and for a key in the URL");
    ok(await fell("/api/credits/purchases/setup") && (await post(K)).status === 404, "the how-to and the POST stay unknown paths");
    ok(h.badNoted === noted, "none of it is counted against the caller as a bad key");
    on = true;
  }
  // The key in Authorization: Bearer, the credential in Payment-Authorization.
  const KB = { Authorization: `Bearer ${KEY}`, "Idempotency-Key": "http-3" };
  r = await post(KB);
  const hb = r.headers.get("www-authenticate");
  ok(r.status === 402 && /header="Payment-Authorization"/.test(hb), "with the key as a Bearer token, the challenge names the credential's header");
  const credB = Credential.serialize({ challenge: Challenge.deserialize(hb), payload: { signature: `0x76${"cd".repeat(40)}`, type: "transaction" } });
  r = await post({ ...KB, "Payment-Authorization": credB });
  ok(r.status === 200 && (await r.json()).status === "credited", "and the purchase is paid from that header");
  ok(purchaseKeyOf({ headers: { "x-api-key": KEY, authorization: cred } }).inAuthorization === false && purchaseCredentialOf({ headers: { authorization: `Bearer ${KEY}` } }, false) === null, "a Bearer key is never read as a credential");
  r = await fetch(`${B}/api/credits/purchases/setup`);
  const text = await r.text();
  ok(r.status === 200 && /text\/plain/.test(r.headers.get("content-type")) && /tempo request -X POST/.test(text) && /credits-10 {2}\$10\.00/.test(text) && /final/.test(text) && text.includes(TERMS), "the how-to is plain text: the command, the packs, the terms version, and that a wallet top-up is final");
  ok(!/\u2014|deposit|withdraw|wallet balance|your USDC|held for you|gift/i.test(text), "the how-to has no em dash and none of the words this product must not use");
  server.close();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
