// A credits top-up paid from a wallet, on the key's side (src/credits.js
// walletTopup) and around it: which keys the route serves, the reservation a
// purchase holds while its payment settles, the daily limit with the paying
// wallet counted across keys, credit once per purchase id, and that credit
// bought from a wallet is final (a refund request leaves it on the key). Also
// the three-state sanctions screen, the re-screen after a list refresh, the
// switch (off by default, and off means every surface reads as before), and
// the books (a pack is a prepayment, never a paid call).
// Offline, file backend, a Stripe stub.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

delete process.env.CREDITS_MPP_PURCHASE;
const { createCredits, hashKey, CREDIT_PACKS, WALLET_PAY_RAIL } = await import("../src/credits.js");
const S = await import("../src/credits-sales.js");
const { createPurchaseScreen, rescreenWalletFundedKeys, PURCHASE_LIST_MAX_AGE_MS } = await import("../src/credits-purchase-screen.js");
const COPY = await import("../src/credits-purchase-copy.js");
const { SANCTIONS_EVENT_KINDS } = await import("../src/sanctions-events.js");
const { isPaidRail, isCountedRail } = await import("../src/paid-rails.js");
const { saleSourceOf, WALLET_PACK_RAIL, MPP_WIRES } = await import("../src/revenue-sources.js");
const { WALLET_PREPAID_RAIL, WALLET_PREPAID_WIRE } = await import("../src/credits-purchase.js");
const { tempoConfigured } = await import("../src/mpp-tempo.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = join(tmpdir(), `test-credits-purchase-key-${process.pid}`);
rmSync(DIR, { recursive: true, force: true });

// ---- a Stripe stub ------------------------------------------------------------
const sessions = {}, charges = {}, made = {};
let seq = 0;
const TERMS = S.CREDITS_PURCHASE_TERMS_DATE;
const paid = (id, pack, pi, email, { state = "CA", postal = "94105", country = "US", use = "business", terms = TERMS } = {}) => {
  sessions[id] = { id, mode: "payment", payment_status: "paid", payment_intent: pi, customer_details: { email, address: country ? { country, state, postal_code: postal } : null }, metadata: { credits_pack: pack, terms }, custom_fields: [{ key: "use", dropdown: { value: use } }, { key: "terms", dropdown: { value: "agreed" } }] };
  charges[pi] = { amount: CREDIT_PACKS[pack].cents, amount_refunded: 0 };
};
const stripe = {
  checkout: { sessions: { retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } },
  paymentIntents: { retrieve: async (pi) => { const c = charges[pi]; return { id: pi, latest_charge: c ? { amount: c.amount, amount_refunded: c.amount_refunded, payment_method_details: { card: { fingerprint: `fp_${pi}` } } } : null }; } },
  refunds: {
    create: async (a) => { const r = { id: `re_${++seq}`, amount: a.amount, status: "succeeded", payment_intent: a.payment_intent, metadata: a.metadata || {} }; made[r.id] = r; charges[a.payment_intent].amount_refunded += a.amount; return { ...r }; },
    retrieve: async (id) => ({ ...made[id] }),
    list: async ({ payment_intent }) => ({ data: Object.values(made).filter((r) => r.payment_intent === payment_intent).map((r) => ({ ...r })) }),
  },
};
const loads = [];
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, log: () => {}, onLoad: (l) => loads.push(l) });
const W = cr.walletTopup;
const recOf = (key) => JSON.parse(readFileSync(join(DIR, `k_${hashKey(key)}.json`), "utf8"));
const WALLET_A = "0x1111111111111111111111111111111111111111", WALLET_B = "0x3333333333333333333333333333333333333333";
const TX = (n) => `0x${String(n).padStart(2, "0").repeat(32)}`;

// ---- the switch: off by default, and what it needs -------------------------------
ok(S.creditsApiPurchaseSwitch({}) === false && S.creditsApiPurchaseSwitch({ CREDITS_MPP_PURCHASE: "true" }) === false && S.creditsApiPurchaseSwitch({ CREDITS_MPP_PURCHASE: "1" }) === false && S.creditsApiPurchaseSwitch({ CREDITS_MPP_PURCHASE: "on" }) === true, "CREDITS_MPP_PURCHASE is off unless it is exactly on");
const FULL = { CREDITS_MPP_PURCHASE: "on", MPP_SECRET_KEY: "s", STATE_DATABASE_URL: "postgres://x", DATABASE_URL: "postgres://x", REDIS_URL: "redis://x", TEMPO_API_KEY: "k", TEMPO_RECIPIENT_ADDRESS: WALLET_B };
const miss = (env) => S.creditsApiPurchaseMissing(env).join("|");
ok(/MPP_SECRET_KEY/.test(miss({ ...FULL, MPP_SECRET_KEY: "" })) && /shared store/.test(miss({ ...FULL, REDIS_URL: "" })) && /shared store/.test(miss({ ...FULL, SHARED_LIMITS: "off" })) && /Tempo method/.test(miss({ ...FULL, TEMPO_API_KEY: "", TEMPO_RELAY: "" })) && /state database/.test(miss({ CREDITS_MPP_PURCHASE: "on", MPP_SECRET_KEY: "s", REDIS_URL: "redis://x", TEMPO_API_KEY: "k", TEMPO_RECIPIENT_ADDRESS: WALLET_B })), "on, the route still stays closed without the secret, the state database, the shared store or the Tempo method");
ok(S.creditsApiPurchaseOn({}) === false && S.creditsApiPurchaseOn({ ...FULL, MPP_SECRET_KEY: "" }) === false, "and it does not sell while anything is missing");
{
  // The Tempo half of the check is the Tempo method's own.
  const keep = { k: process.env.TEMPO_API_KEY, r: process.env.TEMPO_RECIPIENT_ADDRESS, w: process.env.WALLET_ADDRESS, o: process.env.TEMPO_RELAY };
  const same = [];
  for (const env of [{}, { TEMPO_API_KEY: "k" }, { TEMPO_API_KEY: "k", TEMPO_RECIPIENT_ADDRESS: WALLET_B }, { TEMPO_RELAY: "off", WALLET_ADDRESS: WALLET_B }, { TEMPO_RELAY: "off" }]) {
    for (const n of ["TEMPO_API_KEY", "TEMPO_RECIPIENT_ADDRESS", "WALLET_ADDRESS", "TEMPO_RELAY"]) { if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n]; }
    same.push(tempoConfigured() === !/Tempo method/.test(miss({ ...FULL, TEMPO_API_KEY: "", TEMPO_RECIPIENT_ADDRESS: "", ...env })));
  }
  for (const [n, v] of [["TEMPO_API_KEY", keep.k], ["TEMPO_RECIPIENT_ADDRESS", keep.r], ["WALLET_ADDRESS", keep.w], ["TEMPO_RELAY", keep.o]]) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  ok(same.every(Boolean), `the route's Tempo check agrees with the Tempo method's own (${same.join(",")})`);
}
// Off: the copy is empty, and the terms version is what it was.
ok(COPY.creditsPurchaseTermsParagraph() === "" && COPY.creditsPurchasePrivacySentence() === "", "switched off, the terms paragraph and the privacy sentence are empty");
ok(S.withCreditsPurchaseDate("<p>last updated 2026-01-01.</p>") === "<p>last updated 2026-01-01.</p>", "switched off, a page's date is left as it was");
{
  const { termsPage } = await import("../src/terms.js");
  const { privacyPage } = await import("../src/privacy.js");
  const t = termsPage("https://agent402.tools"), p = privacyPage("https://agent402.tools");
  ok(!/wallet-top-ups|Topping up a key from a wallet/.test(t) && !/top-up paid from a wallet/.test(p), "switched off, /terms and /privacy say nothing of it");
}
// On, with everything it needs: the paragraph and the sentence appear, on the pages too.
{
  const keep = {};
  const on = { ...FULL, CREDITS_SALES: "on" };
  for (const [n, v] of Object.entries(on)) { keep[n] = process.env[n]; process.env[n] = v; }
  const sells = S.creditsApiPurchaseOn();
  const para = COPY.creditsPurchaseTermsParagraph(), line = COPY.creditsPurchasePrivacySentence();
  const { termsPage } = await import("../src/terms.js");
  const { privacyPage } = await import("../src/privacy.js");
  const t = termsPage("https://agent402.tools"), p = privacyPage("https://agent402.tools");
  for (const [n, v] of Object.entries(keep)) { if (v === undefined) delete process.env[n]; else process.env[n] = v; }
  ok(sells === true && S.creditsApiPurchaseOn() === false, "with the switch on and everything set the route sells (and the test put the switch back)");
  ok(/id="wallet-top-ups"/.test(para) && /holder's authority/.test(para) && /is final/.test(para) && /New York/.test(para) && /personal-use key/.test(para) && /daily\s+purchase limit of \$/.test(para) && /10 years/.test(para) && /no fee/.test(para) && /POST \/api\/credits\/purchases/.test(para), "the terms paragraph states the authority sentence, that the top-up is final, the four repayment cases, the daily limit, New York, and the 10 years");
  ok(!/\u2014|deposit|withdraw|wallet balance|your USDC|held for you|gift|OUSD/i.test(para + line) && /10 years/.test(line) && /sanctions check/.test(line) && /the country the request came from, whether it came from New York,/.test(line), "neither text has an em dash or a word this product must not use; the privacy sentence names what is kept and for how long");
  ok(t.includes(para) && p.includes(line.trim().slice(0, 60)), "/terms carries the paragraph and /privacy the sentence while the route sells");
}
// The words themselves.
{
  const text = [COPY.AGENT_AUTHORITY_SENTENCE, COPY.WALLET_TOPUP_FINAL_SENTENCE, COPY.WALLET_TOPUP_REPAY_SENTENCE, S.walletFinalStays(10)].join(" ");
  ok(!/\u2014|deposit|withdraw|wallet balance|your USDC|held for you|gift|OUSD/i.test(text), "the public sentences have no em dash and none of the words this product must not use");
  ok(/holder's authority/.test(COPY.AGENT_AUTHORITY_SENTENCE) && /final/.test(COPY.WALLET_TOPUP_FINAL_SENTENCE) && /by hand to the wallet address that sent/.test(COPY.WALLET_TOPUP_REPAY_SENTENCE) && /same stablecoin/.test(COPY.WALLET_TOPUP_REPAY_SENTENCE) && /not for more than was paid/.test(COPY.WALLET_TOPUP_REPAY_SENTENCE), "they say who the request speaks for, that the top-up is final, and how the four cases are repaid");
  ok(S.CREDITS_PURCHASE_RETENTION_YEARS === 10, "the record is kept 10 years");
}

// ---- which keys the route serves ------------------------------------------------------
paid("cs_ca", "credits-20", "pi_ca", "ca@x.com");
const CA = await cr.claim("cs_ca");
ok(typeof CA.key === "string" && recOf(CA.key).consent?.terms === TERMS && recOf(CA.key).billing?.state === "CA", "setup: a business key billed in California, on the terms version that covers a wallet top-up");
ok((await W.keyOf(CA.key)).keyId === CA.keyId && (await W.keyOf(`a402_${"q".repeat(43)}`)).status === "unknown" && (await W.keyOf("nope")).status === "malformed", "a key resolves to its id; an unknown or malformed one does not");
ok((await W.eligibility(CA.keyId, { cents: 1000, id: "cp_e1", wallet: WALLET_A })).ok === true, "that key is eligible");
paid("cs_ny", "credits-20", "pi_ny", "ny@x.com", { state: "NY", postal: "10001" });
const NY = await cr.claim("cs_ny");
let e = await W.eligibility(NY.keyId, { cents: 1000, id: "cp_e2" });
ok(e.ok === false && e.http === 403 && e.code === "wallet_topup_not_offered" && /credits\/account/.test(e.cardTopup || ""), "a key billed in New York is refused on this route, with where to top up by card");
paid("cs_nowhere", "credits-20", "pi_nw", "nw@x.com", { country: null });
const NW = await cr.claim("cs_nowhere");
e = await W.eligibility(NW.keyId, { cents: 1000, id: "cp_e3" });
ok(e.ok === false && e.http === 403 && e.code === "billing_location_unknown", "a key with no billing location on record is refused (the safer reading)");
paid("cs_old", "credits-20", "pi_old", "old@x.com", { terms: "2026-01-01" });
const OLD = await cr.claim("cs_old");
e = await W.eligibility(OLD.keyId, { cents: 1000, id: "cp_e4" });
ok(e.ok === false && e.http === 403 && e.code === "terms_not_accepted", "a key whose holder accepted only an earlier terms version is refused until a later one is accepted");
paid("cs_de", "credits-20", "pi_de", "de@x.com", { country: "DE", state: null, postal: "10115" });
const DE = await cr.claim("cs_de");
ok((await W.eligibility(DE.keyId, { cents: 1000, id: "cp_e5" })).ok === true, "a business key billed outside the US, with its country on record, is eligible");
e = await W.eligibility("no-such-key", { cents: 1000, id: "cp_e6" });
ok(e.ok === false && e.http === 401, "an unknown key id is a 401");
{
  const capUsd = S.creditsBalanceMaxCents() / 100;
  e = await W.eligibility(CA.keyId, { cents: S.creditsBalanceMaxCents(), id: "cp_e7" });
  ok(e.ok === false && e.http === 409 && e.code === "balance_cap" && e.capUsd === capUsd && typeof e.roomUsd === "number", `a pack that would pass the balance cap of $${capUsd} is a 409 naming the room left`);
}

// ---- reserve, credit once, release ---------------------------------------------------------
let r = await W.reserve(CA.keyId, { id: "cp_a", cents: 1000, wallet: WALLET_A });
ok(r.ok === true && recOf(CA.key).pendingLoads.cp_a.micro === 10_000_000 && recOf(CA.key).pendingLoads.cp_a.walletDigest === W.digestOf(WALLET_A) && !JSON.stringify(recOf(CA.key)).includes(WALLET_A.slice(2)), "a reservation is held on the key, with a digest of the wallet and never its address");
ok((await W.reserve(CA.keyId, { id: "cp_a", cents: 1000, wallet: WALLET_A })).ok === true && Object.keys(recOf(CA.key).pendingLoads).length === 1, "the same purchase id reserves once");
ok(recOf(CA.key).balanceMicro === 20_000_000, "a reservation is not credit");
ok((await cr.requestRefund(CA.key)).status === "in_flight", "a refund request waits while a purchase is settling");
const before = loads.length;
r = await W.paid(CA.keyId, { id: "cp_a", cents: 1000, pack: "credits-10", tx: TX(11), token: "pathUSD", wallet: WALLET_A, terms: TERMS, termsHash: "h" });
let rec = recOf(CA.key);
const pay = rec.payments.find((p) => p.session === "cp_a");
ok(r.ok === true && rec.balanceMicro === 30_000_000 && !rec.pendingLoads?.cp_a && pay.rail === WALLET_PAY_RAIL && pay.tx === TX(11) && pay.cents === 1000 && pay.payerDigest === W.digestOf(WALLET_A) && pay.terms === TERMS && pay.termsHash === "h", "the paid purchase adds the pack once, clears the reservation and records the transfer, the wallet's digest and the terms accepted");
ok(loads.length === before + 1 && loads.at(-1).wallet?.tx === TX(11) && loads.at(-1).priceUsd === 10 && loads.at(-1).paymentIntent === null && loads.at(-1).keyId === CA.keyId, "one sale row is asked for, marked as paid from a wallet");
r = await W.paid(CA.keyId, { id: "cp_a", cents: 1000, pack: "credits-10", tx: TX(11), token: "pathUSD", wallet: WALLET_A, terms: TERMS });
ok(r.ok === true && r.dup === true && recOf(CA.key).balanceMicro === 30_000_000 && loads.length === before + 1, "the same purchase id again credits nothing and books nothing");
await W.reserve(CA.keyId, { id: "cp_b", cents: 200, wallet: WALLET_A });
await W.release(CA.keyId, "cp_b");
ok(!recOf(CA.key).pendingLoads?.cp_b && recOf(CA.key).balanceMicro === 30_000_000, "a released reservation leaves nothing behind");

// ---- the daily limit counts the paying wallet across keys -------------------------------------
{
  const keepMax = process.env.CREDITS_DAILY_MAX_USD;
  // Today so far: CA bought $20 by card and $10 from wallet A; DE bought $20 by card.
  process.env.CREDITS_DAILY_MAX_USD = "45";
  r = await W.reserve(DE.keyId, { id: "cp_d1", cents: 1000, wallet: WALLET_B });
  ok(r.ok === true, "another wallet's first purchase on another key is within the limit ($20 by card + $10)");
  await W.release(DE.keyId, "cp_d1");
  r = await W.reserve(DE.keyId, { id: "cp_d2", cents: 2000, wallet: WALLET_A });
  ok(r.ok === false && r.http === 409 && r.code === "daily_purchase_limit" && !recOf(DE.key).pendingLoads?.cp_d2, "the same wallet paying on a second key is counted with what it paid on the first: over the limit, a 409, the reservation gone");
  ok(r.http !== 429, "the limit is never a 429");
  r = await W.reserve(DE.keyId, { id: "cp_d3", cents: 1000, wallet: WALLET_A });
  ok(r.ok === true, "under the limit the same wallet is served ($20 + $10 on its other key + $10)");
  r = await W.reserve(CA.keyId, { id: "cp_d4", cents: 1000, wallet: WALLET_A });
  ok(r.ok === false && r.code === "daily_purchase_limit", "and a reservation still settling counts against the next purchase");
  await W.release(DE.keyId, "cp_d3");
  if (keepMax === undefined) delete process.env.CREDITS_DAILY_MAX_USD; else process.env.CREDITS_DAILY_MAX_USD = keepMax;
  looseCreditsChecks();
}

// ---- credit bought from a wallet is final --------------------------------------------------------
{
  const plan = cr._internals.refundPlan(recOf(CA.key));
  ok(plan.cents === 2000 && plan.stayCents === 1000 && plan.parts.every((p) => p.pi === "pi_ca"), `a refund plans the card payment only; the wallet's $10 stays (${JSON.stringify(plan)})`);
  const out = await cr.requestRefund(CA.key);
  rec = recOf(CA.key);
  ok(["refunded", "pending"].includes(out.status) && out.finalUsd === 10 && rec.balanceMicro === 10_000_000 && rec.disabled !== true && rec.refundRequest.partial === true && charges.pi_ca.amount_refunded === 2000, `a refund request on a mixed key refunds the card's $20 and leaves the wallet's $10 on the key, which keeps working (${JSON.stringify(out)} ${JSON.stringify({ b: recOf(CA.key).balanceMicro, d: recOf(CA.key).disabled, rr: recOf(CA.key).refundRequest, ch: charges.pi_ca })})`);
  ok(Object.values(made).every((x) => x.payment_intent === "pi_ca") && Object.values(made).reduce((a, x) => a + x.amount, 0) === 2000, "nothing is refunded for the wallet's part, by any route");
  const text = S.keyRefundAnswer(out);
  ok(/\$20\.00 was refunded to the payment method that paid/.test(text.body.message) && /\$10\.00 of this key's balance was bought from a wallet and is final/.test(text.body.message) && !/to the card\b/.test(text.body.message), "the answer says what was refunded and that the wallet's part is final");
  const again = await cr.requestRefund(CA.key);
  ok(again.status === "wallet_final" && again.finalUsd === 10 && recOf(CA.key).balanceMicro === 10_000_000 && charges.pi_ca.amount_refunded === 2000 && S.keyRefundAnswer(again).http === 200 && /Nothing was refunded/.test(S.keyRefundAnswer(again).body.message), "asked again, nothing more is refunded: the balance left is final");
  // The key still tops up after a partial refund is done.
  ok((await W.eligibility(CA.keyId, { cents: 200, id: "cp_after" })).ok === true, "the key can still be topped up");
}

// ---- the three-state screen ------------------------------------------------------------------------
{
  let t = Date.parse("2026-12-23T12:00:00Z");
  const ages = { evm: { fetchedAt: t - 3600_000, publishDate: "2026-12-20" }, full: { fetchedAt: new Date(t - 7200_000).toISOString(), publishDate: "2026-12-20" } };
  const listed = new Set(["0x2222222222222222222222222222222222222222"]);
  const full = new Set(["0x4444444444444444444444444444444444444444"]);
  const sc = createPurchaseScreen({
    evmScreen: (l) => (l.some((a) => listed.has(a)) ? { ok: false, reason: "listed" } : { ok: true }),
    fullListed: (a) => (full.has(a) ? { ok: false, reason: "listed" } : { ok: true }),
    evmAge: () => ages.evm, fullAge: () => ages.full, blockedAmong: (l) => l.find((a) => a === "0x5555555555555555555555555555555555555555") || null, now: () => t,
  });
  ok(sc.screen([WALLET_A]).verdict === "clear" && sc.screen([WALLET_A]).publishDate === "2026-12-20" && typeof sc.screen([WALLET_A]).fetchedAt === "string", "clear: both lists held and fresh, the address on neither; the list's date and fetch time come back");
  ok(sc.screen([WALLET_A, "0x2222222222222222222222222222222222222222"]).verdict === "listed" && sc.screen(["0x4444444444444444444444444444444444444444".toUpperCase().replace("0X", "0x")]).verdict === "listed", "listed: on either list, in any letter case");
  ok(sc.screen(["0x5555555555555555555555555555555555555555"]).verdict === "blocked", "blocked: on this server's own blocklist");
  ok(sc.screen([]).verdict === "clear" && sc.listsUnavailable() === null, "an empty set asks only whether the lists can be read");
  ages.evm = { fetchedAt: null, publishDate: null };
  ok(sc.screen([WALLET_A]).verdict === "unavailable" && /not loaded/.test(sc.listsUnavailable()), "unavailable: a list not loaded");
  ages.evm = { fetchedAt: t - PURCHASE_LIST_MAX_AGE_MS - 1, publishDate: "2026-12-20" };
  ok(sc.screen([WALLET_A]).verdict === "unavailable" && PURCHASE_LIST_MAX_AGE_MS === 24 * 3600_000, "unavailable: a list older than 24 hours");
  ages.evm = { fetchedAt: t - 1000, publishDate: "2026-12-20" }; ages.full = { fetchedAt: "not a date" };
  ok(sc.screen([WALLET_A]).verdict === "unavailable", "unavailable: a fetch time that cannot be read");
  const real = createPurchaseScreen();
  ok(real.screen([WALLET_A]).verdict === "unavailable", "with no list loaded in this process, the real screen is unavailable, never clear");

  // The re-screen after a list refresh.
  ok(SANCTIONS_EVENT_KINDS["blocked-credit"] === "blocked" && SANCTIONS_EVENT_KINDS["blocked-payment"] === "blocked" && SANCTIONS_EVENT_KINDS["screen-hit"] === "rejected", "the events are filed as blocked property and as a rejected transaction");
  ages.evm = { fetchedAt: t - 1000, publishDate: "2026-12-22" }; ages.full = { fetchedAt: t - 1000, publishDate: "2026-12-22" };
  const funded = await W.fundedKeys();
  const mine = funded.find((k) => k.keyId === CA.keyId);
  ok(mine && mine.unspentCents === 1000, `the keys a wallet's payments still fund are listed with the unspent part (${JSON.stringify(mine)})`);
  const events = [], marks = [];
  const rows = [{ id: "cp_a", keyId: CA.keyId, payer: WALLET_A, payers: [WALLET_A], tx: TX(11), tokenLabel: "pathUSD" }];
  let out = await rescreenWalletFundedKeys({ rows: async () => rows, screen: (a) => sc.screen(a), fundedKeys: () => W.fundedKeys(), freeze: (k) => W.freezeListed(k), recordSanctions: async (ev) => events.push(ev), mark: async (id, patch) => marks.push([id, patch]) });
  ok(out.hits === 0 && events.length === 0 && recOf(CA.key).disabled !== true, "a clear wallet changes nothing");
  listed.add(WALLET_A);
  out = await rescreenWalletFundedKeys({ rows: async () => rows, screen: (a) => sc.screen(a), fundedKeys: () => W.fundedKeys(), freeze: (k) => W.freezeListed(k), recordSanctions: async (ev) => events.push(ev), mark: async (id, patch) => marks.push([id, patch]) });
  rec = recOf(CA.key);
  ok(out.hits === 1 && rec.disabled === true && rec.disabledReason === "wallet-listed" && rec.balanceMicro === 10_000_000, "a wallet listed later freezes the key it paid into; the balance is held, not moved");
  ok(events.length === 1 && events[0].kind === "blocked-credit" && events[0].amountUsd === 10 && events[0].address === WALLET_A && events[0].listPublishDate === "2026-12-22" && events[0].dueFrom === Date.parse("2026-12-22") && marks[0][0] === "cp_a", "one blocked-credit event: the unspent credit, the wallet, and the list's publication date as the day the report runs from");
  ok((await cr.requestRefund(CA.key)).status === "blocked" && charges.pi_ca.amount_refunded === 2000, "a refund request on the frozen key is answered blocked; nothing is sent");
  ok((await W.eligibility(CA.keyId, { cents: 200, id: "cp_z" })).ok === false, "and the key cannot be topped up");
  ages.evm = { fetchedAt: null };
  out = await rescreenWalletFundedKeys({ rows: async () => rows, screen: (a) => sc.screen(a), fundedKeys: () => W.fundedKeys(), freeze: () => { throw new Error("no"); }, recordSanctions: async () => {} });
  ok(out.screened === 0 && out.skipped, "with the lists unavailable the re-screen does nothing");
}

// ---- the books: a pack is a prepayment --------------------------------------------------------------
ok(WALLET_PREPAID_RAIL === WALLET_PACK_RAIL && !isPaidRail(WALLET_PREPAID_RAIL) && !isCountedRail(WALLET_PREPAID_RAIL), "the wallet pack rail is not a paying rail: a pack is never counted as a paid call");
ok(!MPP_WIRES.includes(WALLET_PREPAID_WIRE) && WALLET_PREPAID_WIRE !== "mpp-tempo", "its wire is its own, so a reader of calls paid on Tempo never counts a pack");
ok(JSON.stringify(saleSourceOf({ rail: WALLET_PREPAID_RAIL, network: "tempo", wire: WALLET_PREPAID_WIRE })) === JSON.stringify({ source: "credits", part: "packs" }) && saleSourceOf({ rail: "credits" }).part === "spent", "it reads as a pack sold, shown and never added; the call it pays for is counted when spent");

rmSync(DIR, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
