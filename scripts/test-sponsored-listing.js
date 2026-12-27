// Sponsored listings, offline (src/sponsored-listing.js, src/sponsored-switch.js,
// src/sponsored-listing-copy.js):
//   - the fee: each redemption draws the list price plus 50%, the fee rounded up
//     to the micro-dollar;
//   - a campaign is created only as a sponsored first call paid by card or
//     credits: every other offer (cash, credit, tokens, a discount) and every
//     other funding method (crypto, USDC, a wallet) is refused; advertiser
//     text is held to an allowlist; EU and UK advertisers need a verified VAT
//     ID; the screening record is required; an unsponsorable tool is refused;
//   - placement: off means null; on, one labeled row (sponsored: true, label
//     "Ad", the disclosure naming the sponsor) in its own array, never when the
//     tool is the organic top pick, on a weak answer, or below the weak floor,
//     and never once the budget, the daily cap, a pause or the end stops it;
//   - the redemption is the first-call allowance's own grant: the settle hook
//     skips it, the body says charged:false and the receipt header is dropped;
//     a served one draws list + fee from the budget, once per wallet per tool;
//     one that is not served gives every reservation back; the wallet, service
//     and advertiser caps; a wallet that called the tool, our own wallet, a
//     call already holding an allowance grant and a share request take none;
//   - no cash path: the module imports nothing that pays or refunds anyone;
//   - every copy function is empty (a page null) with the switch off.
//
//   node scripts/test-sponsored-listing.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { serverSource } from "./lib/server-source.js";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

delete process.env.SPONSORED_LISTINGS;
process.env.ANSWER_SHARE = "on";
const m = await import("../src/sponsored-listing.js");
const fca = await import("../src/first-call-allowance.js");
const copy = await import("../src/sponsored-listing-copy.js");
const { createJsonDocument } = await import("../src/json-document.js");

let pass = 0, fail = 0;
const ok = (c, msg) => { if (c) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };
const throwsWith = (fn, re) => { try { fn(); return false; } catch (e) { return e?.statusCode === 400 && re.test(String(e.message)); } };
const on = () => { process.env.SPONSORED_LISTINGS = "on"; };
const off = () => { delete process.env.SPONSORED_LISTINGS; };

// 1. The fee.
{
  const a = m.redemptionCharge(1000);
  ok(a.listMicro === 1000 && a.feeMicro === 500 && a.chargeMicro === 1500, "a $0.001 call draws $0.0015: list plus 50%");
  const b = m.redemptionCharge(1001);
  ok(b.feeMicro === 501 && b.chargeMicro === 1502, "an odd list rounds the fee up to the micro-dollar");
  ok(m.redemptionCharge(20_000).chargeMicro === 30_000 && m.FEE_BPS === 5000, "a $0.02 call draws $0.03 (FEE_BPS 5000)");
  ok(m.redemptionCharge(0).chargeMicro === 0, "control: no price, no charge");
}

// 2. Campaign validation.
const DEF = { route: "POST /api/hash", slug: "hash", price: "$0.002", name: "Hash", description: "Hash a string." };
const DEF2 = { route: "POST /api/uuid", slug: "uuid", price: "$0.001", name: "UUID", description: "Make a UUID." };
const DEFS = { hash: DEF, uuid: DEF2 };
const bySlug = (s) => DEFS[s] || null;
const refusal = () => null;
const good = (over = {}) => ({
  slug: "hash",
  sponsor: { name: "Example Weather Co", domain: "example-weather.test" },
  advertiser: { legalName: "Example Weather Co, Inc.", country: "US", legalNameVerifiedAt: "2026-12-09", legalNameSource: "business-registry" },
  screening: { sdnSearchedAt: "2026-12-09", sdnResult: "no-match", stripeScreened: true },
  funding: { method: "card", reference: "pi_3AbCdEfGh1234567" },
  budgetUsd: 10,
  ...over,
});
const parseRaw = (b) => m.parseCampaign(b, { catalogBySlug: bySlug, refusal });
// A campaign whose domain the operator's verify has read (the placement and claim cases).
const parse = (b) => ({ ...parseRaw(b), status: "active", domainVerifiedAt: "2026-12-09T00:00:00.000Z" });
{
  const c = parseRaw(good());
  ok(c.id.startsWith("cmp_") && c.slug === "hash" && c.offer.kind === "first-call" && c.budgetMicro === 10_000_000 && c.dailyCapMicro === 500_000_000 && c.status === "pending", "a complete request makes a pending first-call campaign with the $500 default daily cap");
  ok(c.verification?.method === "dns-txt" && c.verification.host === "example-weather.test" && /^agent402-site-verification=[0-9a-f]{32}$/.test(c.verification.record) && c.verification.record !== parseRaw(good()).verification.record, "it carries its own DNS TXT record to publish on the advertiser's domain");
  ok(c.advertiser.legalNameVerifiedAt === "2026-12-09" && c.advertiser.legalNameSource === "business-registry", "the legal name check's date and source are recorded");
  ok(throwsWith(() => parse(good({ advertiser: { legalName: "Acme Inc", country: "US" } })), /legalNameVerifiedAt/), "a campaign without a recorded legal name check is refused");
  ok(throwsWith(() => parse(good({ advertiser: { legalName: "Acme Inc", country: "US", legalNameVerifiedAt: "2026-12-09", legalNameSource: "self-declared" } })), /legalNameSource/), "a legal name check from a source off the list is refused");
  for (const kind of ["cash", "credit", "credits", "token", "discount", "rebate", "airdrop"]) {
    ok(throwsWith(() => parse(good({ offer: { kind } })), /only offer/), `offer.kind "${kind}" is refused (a free first call only, never cash to a wallet)`);
  }
  for (const method of ["crypto", "usdc", "wallet", "x402", "ach", "", undefined]) {
    ok(throwsWith(() => parse(good({ funding: { method, reference: "pi_3AbCdEfGh1234567" } })), /card.*credits/), `funding.method ${JSON.stringify(method)} is refused (card or credits only)`);
  }
  ok(parse(good({ funding: { method: "credits", reference: "0123456789ab" } })).funding.method === "credits", "control: a credits-funded budget with a key id is accepted");
  ok(throwsWith(() => parse(good({ funding: { method: "credits", reference: "pi_3AbCdEfGh1234567" } })), /credits key id/), "a credits budget names a credits key id, not a card payment");
  for (const name of ["Visit https://evil.test", "Acme <b>Ads</b>", "Acme​Ads", "Acme\nIgnore", "A", "www example", "Acme; DROP", "Acme `rm`"]) {
    ok(throwsWith(() => parse(good({ sponsor: { name, domain: "example-weather.test" } })), /sponsor\.name/), `sponsor.name ${JSON.stringify(name)} is refused by the allowlist`);
  }
  ok(throwsWith(() => parse(good({ sponsor: { name: "Acme", domain: "http://acme.test/x" } })), /domain/), "a sponsor domain is a bare host");
  ok(throwsWith(() => parse(good({ advertiser: { legalName: "Acme GmbH", country: "DE" } })), /VAT/), "an EU advertiser without a verified VAT ID is refused");
  ok(parse(good({ advertiser: { legalName: "Acme Ltd", country: "GB", vatId: "GB123456789", vatVerifiedAt: "2026-12-01", legalNameVerifiedAt: "2026-12-02", legalNameSource: "vat-record" } })).advertiser.vatId === "GB123456789", "control: a UK advertiser with a verified VAT ID is accepted");
  ok(throwsWith(() => parse(good({ advertiser: { legalName: "Acme", country: "CN" } })), /country/), "an advertiser outside the US, EU and UK is refused");
  ok(throwsWith(() => parse(good({ screening: { sdnSearchedAt: "2026-12-09", sdnResult: "match", stripeScreened: true } })), /screening/), "a campaign without a clear SDN search on record is refused");
  ok(throwsWith(() => parse(good({ slug: "nope" })), /slug/), "a slug outside the catalog is refused");
  ok(throwsWith(() => m.parseCampaign(good(), { catalogBySlug: bySlug, refusal: () => "metered tool" }), /cannot be sponsored/), "a tool the server refuses cannot be sponsored");
  ok(throwsWith(() => parse(good({ budgetUsd: 0 })), /budgetUsd/) && throwsWith(() => parse(good({ budgetUsd: "1e9" })), /budgetUsd/), "a budget is a dollar amount in range");
  ok(throwsWith(() => parse(good({ endsAt: "2001-01-01" })), /endsAt/), "an end time in the past is refused");
}

// 3. sponsorableRefusal reads the money rules.
{
  ok(m.sponsorableRefusal({ slug: "x", price: "$0.01", quote: () => 1 }) === "metered tool", "a metered tool is not sponsorable");
  ok(m.sponsorableRefusal({ slug: "memory-write", category: "memory", price: "$0.01" }) !== null, "an identity-bound tool is not sponsorable");
  ok(m.sponsorableRefusal({ slug: "tts", price: "$0.01" }, { compute: true }) === "a taxable digital work", "a taxable digital work is not sponsorable");
  ok(m.sponsorableRefusal({ slug: "hash", price: "$0.002" }, { settleFirst: new Set(["hash"]), compute: true }) === "a settle-first tool", "a settle-first tool is not sponsorable");
  ok(/data terms/.test(m.sponsorableRefusal({ slug: "zz", price: "$0.01" }) || ""), "a tool whose terms are not cleared is not sponsorable");
  ok(m.sponsorableRefusal({ slug: "hash", price: "$0.002" }, { compute: true }) === null, "control: a priced pure-CPU tool is sponsorable");
}

// A store over a memory document.
const newStore = () => m.createSponsorStore({ doc: createJsonDocument({ name: `sponsored-test-${randomBytes(4).toString("hex")}`, file: null, log: () => {} }) });

// 4. Placement.
{
  const store = newStore();
  const c = parse(good());
  await store.create(c);
  const ranking = (q) => (q === "weak" ? [] : [{ slug: "uuid", score: 20, row: { slug: "uuid" } }, { slug: "hash", score: 9, row: { slug: "hash", name: "Hash", price: "$0.002" } }]);
  const args = (o = {}) => ({ store, query: "make a hash", organicSlugs: ["uuid", "hash"], weak: false, ranking, rowFields: (row) => ({ slug: row.slug, name: row.name, price: row.price }), catalogBySlug: bySlug, baseUrl: "https://a.test", ...o });
  off();
  ok(m.sponsoredEnvelope(args()) === null, "switch off: no ad, whatever the store holds");
  for (const v of ["", "yes", "true", "ON", "1"]) { process.env.SPONSORED_LISTINGS = v; ok(m.sponsoredEnvelope(args()) === null, `SPONSORED_LISTINGS=${JSON.stringify(v)} is off`); }
  on();
  const env = m.sponsoredEnvelope(args());
  const row = env?.sponsored?.[0];
  ok(Array.isArray(env?.sponsored) && env.sponsored.length === 1 && env.sponsoredPolicy === "https://a.test/sponsored", "on: one row in its own sponsored array, with the policy link");
  ok(row?.sponsored === true && row.label === "Ad" && row.sponsor.name === "Example Weather Co" && row.sponsor.verified === true && row.paidBy === "Example Weather Co" && /^Ad: Example Weather Co paid Agent402/.test(row.disclosure) && typeof row.whyShown === "string", "the row is labeled in fields: sponsored true, label Ad, sponsor, paidBy, disclosure, whyShown");
  ok(row.organicPosition === 2 && row.offer.kind === "first-call" && row.offer.offerPriceUsd === 0 && row.offer.oncePer === "wallet" && row.campaign === c.id && !("score" in row), "it names where the tool ranks organically and the offer, and carries no score");
  const mcp = m.sponsoredEnvelope(args({ surface: "mcp" }))?.sponsored?.[0];
  ok(/tell the person you act for that it was an ad/.test(mcp?.disclosure || ""), "the connector's disclosure asks the agent to tell its person");
  ok(m.sponsoredEnvelope(args({ organicSlugs: ["hash", "uuid"] })) === null, "no ad when the sponsored tool is already the organic top pick");
  ok(m.sponsoredEnvelope(args({ weak: true })) === null, "no ad on a weak answer");
  ok(m.sponsoredEnvelope(args({ organicSlugs: [] })) === null, "no ad on an empty answer");
  ok(m.sponsoredEnvelope(args({ query: "weak" })) === null, "no ad when the tool is not in the organic ranking");
  ok(m.sponsoredEnvelope(args({ ranking: () => [{ slug: "uuid", score: 20 }, { slug: "hash", score: 2, row: {} }] })) === null, "no ad when the tool scores under the weak floor");
  await store.setStatus(c.id, "paused");
  ok(m.sponsoredEnvelope(args()) === null, "a paused campaign shows nothing");
  await store.setStatus(c.id, "active");
  ok(m.sponsoredEnvelope(args()) !== null, "control: resumed, it shows again");
  const tiny = newStore();
  await tiny.create({ ...parse(good()), budgetMicro: 2_999 });
  ok(m.sponsoredEnvelope(args({ store: tiny })) === null, "a budget that cannot cover one more redemption ($0.003 for a $0.002 call) shows nothing");
  await tiny.create({ ...parse(good()), budgetMicro: 3_000 });
  ok(m.sponsoredEnvelope(args({ store: tiny })) !== null, "control: a budget of exactly one redemption shows");
  await store.setStatus(c.id, "ended");
  ok(m.sponsoredEnvelope(args()) === null, "an ended campaign shows nothing");
  let threw = false;
  try { await store.setStatus(c.id, "active"); } catch (e) { threw = e.statusCode === 409; }
  ok(threw, "an ended campaign cannot be resumed");
}

// 5. Redemption: the allowance's own grant, closed by this module.
const NET = "eip155:8453";
const RUN = randomBytes(6).toString("hex");
let n = 0;
const wallet = () => "0x" + RUN + (++n).toString(16).padStart(28, "0");
function payment(from) {
  const accepted = { scheme: "exact", network: NET, amount: "2000", asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", payTo: "0x000000000000000000000000000000000000dead", maxTimeoutSeconds: 60 };
  const payload = { x402Version: 2, accepted, payload: { signature: "0x" + "11".repeat(65), authorization: { from, to: accepted.payTo, value: "2000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + randomBytes(32).toString("hex") } } };
  return { payload, header: Buffer.from(JSON.stringify(payload)).toString("base64"), accepted };
}
// Each call comes from its own client address (the per-address cap is its
// own case below), unless the caller names one.
let addrN = 0;
const addr = () => `198.18.${(++addrN >> 8) & 255}.${addrN & 255}`;
function fakeCall(pay, body = {}, ip = addr()) {
  const headers = { "payment-signature": pay.header };
  const res = {
    statusCode: 200, sent: null, hdrs: {},
    setHeader(k, v) { this.hdrs[String(k).toLowerCase()] = v; return this; },
    getHeader(k) { return this.hdrs[String(k).toLowerCase()]; },
    json(b) { this.sent = b; return this; },
  };
  const req = { headers, header: (k) => headers[String(k).toLowerCase()], body, method: "POST", path: "/api/hash", ip, res };
  return { req, res };
}
const ctxOf = (pay) => ({ paymentPayload: pay.payload, requirements: pay.accepted });
{
  on();
  const store = newStore();
  const c = await store.create({ ...parse(good()), budgetMicro: 4_500 }); // three $0.0015 redemptions of a $0.001... here $0.003 each: one and a half
  const claim = (req, res, o = {}) => m.claimSponsoredFirstCall(req, res, DEF, { store, calledBefore: () => false, readBalance: async () => 10n ** 12n, ...o });
  // A served call.
  const w1 = wallet();
  const p1 = payment(w1); const a1 = fakeCall(p1, { input: "x" });
  const g = await claim(a1.req, a1.res);
  ok(g?.granted === true && g.kind === "sponsored", "a new wallet's paid call to the sponsored tool is held as a sponsored first call");
  a1.res.json({ hash: "abc" });
  ok(a1.res.sent?.sponsoredOffer?.charged === false && a1.res.sent.sponsoredOffer.label === "Ad" && a1.res.sent.sponsoredOffer.campaign === c.id && a1.res.sent.hash === "abc", "its body keeps the tool's answer and says charged:false, labeled Ad");
  const d = fca.allowanceSettleDecision(ctxOf(p1));
  ok(d?.skip === true && d.result.transaction === "" && d.result.success === true, "the allowance's settle hook skips it: nothing is settled, no transaction");
  ok(a1.res.getHeader("x-agent402-offer") === "sponsored-first-call" && a1.res.getHeader("x-agent402-allowance") === "first-call", "the answer carries the offer header beside the allowance header");
  a1.res.setHeader("PAYMENT-RESPONSE", "x");
  ok(a1.res.getHeader("payment-response") === undefined, "no receipt header on a served sponsored call");
  ok(await fca.finishFirstCallAllowance(a1.req) === false, "the allowance's own finish leaves a sponsored grant to this module");
  await m.finishSponsoredFirstCall(a1.req, { store });
  const after = store.snapshot().campaigns[c.id];
  ok(after.committedMicro === 3_000 && after.heldMicro === 0 && after.redemptions === 1, `the served redemption draws list + 50% from the budget (${after.committedMicro} micro-dollars for a $0.002 call)`);
  const hist = Object.values(after.history)[0];
  ok(hist?.redemptions === 1 && hist.listMicro === 2_000 && hist.feeMicro === 1_000 && hist.chargeMicro === 3_000, "the day's history splits the charge into list and fee");
  ok(fca._allowanceClaimsHeld() === 0, "the payment holds nothing once closed");
  // Once per wallet per tool, on a budget that could pay for many more.
  const big = newStore();
  await big.create(parse(good()));
  const bigClaim = (req, res) => m.claimSponsoredFirstCall(req, res, DEF, { store: big, calledBefore: () => false, readBalance: async () => 10n ** 12n });
  const wb = wallet();
  const b1 = fakeCall(payment(wb), { input: "x" });
  await bigClaim(b1.req, b1.res); b1.res.json({ ok: 1 }); fca.allowanceSettleDecision(ctxOf({ payload: JSON.parse(Buffer.from(b1.req.headers["payment-signature"], "base64")), accepted: JSON.parse(Buffer.from(b1.req.headers["payment-signature"], "base64")).accepted }));
  await m.finishSponsoredFirstCall(b1.req, { store: big });
  const b2 = fakeCall(payment(wb), { input: "y" });
  ok(big.snapshot().campaigns[Object.keys(big.snapshot().campaigns)[0]].redemptions === 1 && await bigClaim(b2.req, b2.res) === null, "the same wallet never redeems twice on the tool, with budget to spare");
  const b3 = fakeCall(payment(wallet()), { input: "x" });
  ok((await bigClaim(b3.req, b3.res))?.granted === true, "control: another new wallet still redeems on that budget");
  await m.finishSponsoredFirstCall(b3.req, { store: big });
  const a1b = fakeCall(payment(w1), { input: "y" });
  ok(await claim(a1b.req, a1b.res) === null, "the same wallet never redeems twice on the tool");
  // The budget left ($0.0015) cannot cover another: the call is paid as usual.
  const a2 = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(a2.req, a2.res) === null && fca.allowanceSettleDecision(ctxOf(payment(wallet()))) === undefined, "a budget that cannot cover one more redemption grants nothing; the call settles as usual");
}
{
  on();
  const store = newStore();
  const c = await store.create(parse(good()));
  const claim = (req, res, o = {}) => m.claimSponsoredFirstCall(req, res, DEF, { store, calledBefore: () => false, readBalance: async () => 10n ** 12n, ...o });
  // Not served: everything given back.
  const pf = payment(wallet()); const f = fakeCall(pf, { input: "x" });
  await claim(f.req, f.res);
  ok(store.snapshot().campaigns[c.id].heldMicro === 3_000, "a claim reserves list + fee");
  // The day the claim was counted under: its release gives back that day's counters.
  const claimDays = Object.values(store.snapshot().holds).map((h) => h.day);
  f.res.statusCode = 502;
  ok(fca.allowanceSettleDecision(ctxOf(pf)) === undefined, "a failed call is not skipped (a 4xx/5xx is never settled anyway)");
  await m.finishSponsoredFirstCall(f.req, { store });
  const s1 = store.snapshot();
  ok(s1.campaigns[c.id].heldMicro === 0 && s1.campaigns[c.id].committedMicro === 0 && Object.keys(s1.holds).length === 0 && claimDays.length === 1 && s1.days[claimDays[0]]?.service === 0, "a call that is not served gives the reservation and the counters back");
  const again = fakeCall(payment(pf.payload.payload.authorization.from), { input: "x" });
  ok((await claim(again.req, again.res))?.granted === true, "control: that wallet can still redeem after a failed call");
  await m.finishSponsoredFirstCall(again.req, { store });
  // Who takes none.
  const t = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(t.req, t.res, { calledBefore: () => true }) === null, "a wallet that called the tool before takes none (new users only)");
  const t2 = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(t2.req, t2.res, { calledBefore: () => { throw new Error("ledger"); } }) === null, "an unreadable ledger reads as called before");
  const t3 = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(t3.req, t3.res, { readBalance: async () => 1n }) === null && store.snapshot().campaigns[c.id].heldMicro === 0, "a wallet that cannot cover the call takes none, and the claim is given back");
  const t4 = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(t4.req, t4.res, { synthetic: true }) === null, "our own traffic takes none");
  const t5 = fakeCall(payment(wallet()), { input: "x", share: true });
  ok(await claim(t5.req, t5.res) === null, "a call asking for a share link takes none");
  const t6 = fakeCall(payment(wallet()), { input: "x" });
  Object.defineProperty(t6.req, "__a402Allowance", { value: { granted: true, state: "claimed" }, writable: true, configurable: true });
  ok(await claim(t6.req, t6.res) === null, "a call holding a first-call allowance grant takes no second free grant");
  const t7 = fakeCall(payment(wallet()), { input: "x" });
  t7.req.headers["payment-signature"] = undefined;
  ok(await claim(t7.req, t7.res) === null, "a call with no plain x402 EVM payment takes none");
  const excluded = wallet();
  const ex = newStore();
  await ex.create(parse(good({ excludedWallets: [excluded] })));
  const t8 = fakeCall(payment(excluded), { input: "x" });
  ok(await m.claimSponsoredFirstCall(t8.req, t8.res, DEF, { store: ex, calledBefore: () => false, readBalance: async () => 10n ** 12n }) === null, "the sponsor's own declared wallet takes none");
  off();
  const t9 = fakeCall(payment(wallet()), { input: "x" });
  ok(await claim(t9.req, t9.res) === null, "switch off: no call is claimed");
  on();
}
// Caps: a wallet's 20 a day across offers, the service's 500 a day, the advertiser's daily cap.
{
  on();
  const store = newStore();
  const now = Date.parse("2026-12-10T12:00:00Z");
  const w = wallet();
  const slugs = [];
  for (let i = 0; i < 21; i++) {
    const slug = `tool-${i}`;
    slugs.push(slug);
    await store.create({ ...parse(good()), slug, id: `cmp_${String(i).padStart(12, "0")}` });
  }
  let granted = 0;
  for (const slug of slugs) { const r = await store.claim({ slug, payer: w, address: addr(), listMicro: 1_000, now }); if (r.hold) granted++; }
  ok(granted === m.WALLET_DAILY_MAX, `one wallet takes at most ${m.WALLET_DAILY_MAX} sponsored first calls a day across offers (${granted})`);
  const r21 = await store.claim({ slug: "tool-20", payer: w, address: addr(), listMicro: 1_000, now: now + 86_400_000 });
  ok(Boolean(r21.hold), "control: the next UTC day it takes one again");
  const svc = newStore();
  await svc.create({ ...parse(good()), slug: "s" });
  await svc.create({ ...parse(good()), slug: "s", id: "cmp_aaaaaaaaaaaa" });
  // Seed the day at the service cap through the store's own claims.
  for (let i = 0; i < m.SERVICE_DAILY_MAX; i++) await svc.claim({ slug: i % 2 ? "s" : "s", payer: `0x${String(i).padStart(40, "0")}`, address: addr(), listMicro: 1, now });
  const over = await svc.claim({ slug: "s", payer: wallet(), address: addr(), listMicro: 1, now });
  ok(over.reason === "service cap", `the service grants at most ${m.SERVICE_DAILY_MAX} sponsored first calls a day`);
  const adv = newStore();
  await adv.create({ ...parse(good({ dailyCapUsd: 0.005 + 1 })), dailyCapMicro: 4_500 }); // 1.5 redemptions of $0.003
  const ra = await adv.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now });
  const rb = await adv.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now });
  ok(Boolean(ra.hold) && rb.reason === "no campaign", "an advertiser spends at most its daily cap; past it the call is paid as usual");
  const rc = await adv.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now: now + 86_400_000 });
  ok(Boolean(rc.hold), "control: its cap opens again the next UTC day");
  // A stale hold (a process that died) is given back by the next claim.
  const st = newStore();
  const sc = await st.create(parse(good()));
  const h = await st.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now });
  ok(st.snapshot().campaigns[sc.id].heldMicro === 3_000, "a claim holds its charge");
  await st.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now: now + m.CLAIM_TTL_MS + 1 });
  ok(!Object.hasOwn(st.snapshot().holds, h.hold.id), "a claim older than the claim window is given back by the next claim");
}

// 5a. The per-address cap: fresh wallets from one client address (an IPv6 /64
// is one address) share one daily count, claimed in the same update as every
// other cap; a refused claim leaves the call paid exactly as before.
{
  on();
  const now = Date.parse("2026-12-10T12:00:00Z");
  const MAX = m.addressDailyMax();
  ok(MAX === m.ADDRESS_DAILY_MAX && MAX >= 1 && MAX < 20, `the per-address count defaults to ${m.ADDRESS_DAILY_MAX} a day`);
  ok(m.addressDailyMax({ SPONSORED_ADDRESS_DAILY_MAX: "5" }) === 5 && m.addressDailyMax({ SPONSORED_ADDRESS_DAILY_MAX: "0" }) === MAX && m.addressDailyMax({ SPONSORED_ADDRESS_DAILY_MAX: "two" }) === MAX && m.addressDailyMax({ SPONSORED_ADDRESS_DAILY_MAX: "1.5" }) === MAX, "SPONSORED_ADDRESS_DAILY_MAX sets it; zero, a fraction or text reads as the default");
  // The store: 60 fresh wallets from one IPv4 address, then from 60 addresses rotated inside one IPv6 /64.
  const st = newStore();
  await st.create(parse(good()));
  let one = 0; const reasons = new Set();
  for (let i = 0; i < 60; i++) { const r = await st.claim({ slug: "hash", payer: wallet(), address: "203.0.113.77", listMicro: 2_000, now }); if (r.hold) one++; else reasons.add(r.reason); }
  ok(one === MAX && [...reasons].join() === "address cap", `ATTACK: 60 fresh wallets from one IPv4 address take ${one} sponsored calls (the per-address ${MAX}); the rest read "address cap"`);
  let v6 = 0;
  for (let i = 0; i < 60; i++) { const r = await st.claim({ slug: "hash", payer: wallet(), address: `2001:db8:77:1:${((i * 4099) & 0xffff).toString(16)}:${i.toString(16)}::${(i + 1).toString(16)}`, listMicro: 2_000, now }); if (r.hold) v6++; }
  ok(v6 === MAX, `ATTACK: 60 fresh wallets rotating addresses inside one IPv6 /64 take ${v6} (one count for the /64)`);
  const other64 = await st.claim({ slug: "hash", payer: wallet(), address: "2001:db8:77:2::1", listMicro: 2_000, now });
  ok(Boolean(other64.hold), "CONTROL: another /64 has its own count");
  const mapped = await st.claim({ slug: "hash", payer: wallet(), address: "::ffff:203.0.113.77", listMicro: 2_000, now });
  ok(mapped.reason === "address cap", "an IPv4-mapped spelling of the capped address is the same address");
  const nextIp = await st.claim({ slug: "hash", payer: wallet(), address: "203.0.113.78", listMicro: 2_000, now });
  ok(Boolean(nextIp.hold), "CONTROL: the next IPv4 address has its own count (IPv4 is counted as given)");
  const tomorrow = await st.claim({ slug: "hash", payer: wallet(), address: "203.0.113.77", listMicro: 2_000, now: now + 86_400_000 });
  ok(Boolean(tomorrow.hold), "CONTROL: the next UTC day the address takes one again");
  ok(!JSON.stringify(st.snapshot()).includes("203.0.113.77") && !JSON.stringify(st.snapshot()).includes("2001:db8:77"), "the document keeps a digest of the address, never the address");
  ok((await st.claim({ slug: "hash", payer: wallet(), listMicro: 2_000, now })).reason === "no client address" && (await st.claim({ slug: "hash", payer: wallet(), address: " ", listMicro: 2_000, now })).reason === "no client address", "a claim with no client address takes none");
  // Many different addresses: each served.
  const many = newStore();
  await many.create(parse(good()));
  let spread = 0;
  for (let i = 0; i < 60; i++) { const r = await many.claim({ slug: "hash", payer: wallet(), address: addr(), listMicro: 2_000, now }); if (r.hold) spread++; }
  ok(spread === 60, `CONTROL: 60 fresh wallets from 60 different addresses are each served (${spread})`);
  // A claim given back returns its place in the address's count.
  const rel = newStore();
  await rel.create(parse(good()));
  const held = [];
  for (let i = 0; i < MAX; i++) held.push(await rel.claim({ slug: "hash", payer: wallet(), address: "198.51.100.9", listMicro: 2_000, now }));
  ok((await rel.claim({ slug: "hash", payer: wallet(), address: "198.51.100.9", listMicro: 2_000, now })).reason === "address cap", "the address is at its count");
  await rel.release(held[0].hold);
  ok(Boolean((await rel.claim({ slug: "hash", payer: wallet(), address: "198.51.100.9", listMicro: 2_000, now })).hold), "a claim given back (a call not served) returns the address's place");
  // The daily prune drops old day rows (the address digests with them).
  const pr = newStore();
  await pr.create(parse(good()));
  await pr.claim({ slug: "hash", payer: wallet(), address: "198.51.100.10", listMicro: 2_000, now });
  await pr.pruneCampaigns(now + 3 * 86_400_000);
  ok(Object.keys(pr.snapshot().days).length === 0, "the daily prune deletes day counters older than yesterday, with no claim to prune them");
  // Through the claim on a paid request: 60 wallets, one address.
  const live = newStore();
  await live.create(parse(good()));
  const claim = (c) => m.claimSponsoredFirstCall(c.req, c.res, DEF, { store: live, calledBefore: () => false, readBalance: async () => 10n ** 12n });
  let granted = 0, paidAsUsual = 0;
  for (let i = 0; i < 60; i++) {
    const p = payment(wallet());
    const c = fakeCall(p, { input: "x" }, "192.0.2.44");
    const g = await claim(c);
    c.res.json({ hash: "abc" });
    if (g?.granted) { granted++; fca.allowanceSettleDecision(ctxOf(p)); await m.finishSponsoredFirstCall(c.req, { store: live }); continue; }
    // Refused: nothing is attached, the settle hook leaves the payment to settle, the body is the tool's own.
    if (fca.allowanceSettleDecision(ctxOf(p)) === undefined && c.res.sent?.sponsoredOffer === undefined && c.res.sent?.hash === "abc" && c.res.getHeader("x-agent402-offer") === undefined) paidAsUsual++;
  }
  ok(granted === MAX && paidAsUsual === 60 - MAX, `ATTACK through the paid route: 60 wallets from one address get ${granted} sponsored calls; the other ${paidAsUsual} are paid as usual (settled, no offer field or header)`);
  const v6live = newStore();
  await v6live.create(parse(good()));
  let g64 = 0;
  for (let i = 0; i < 20; i++) { const c = fakeCall(payment(wallet()), { input: "x" }, `2001:db8:99:5::${(i + 1).toString(16)}`); if ((await m.claimSponsoredFirstCall(c.req, c.res, DEF, { store: v6live, calledBefore: () => false, readBalance: async () => 10n ** 12n }))?.granted) g64++; }
  const c64b = fakeCall(payment(wallet()), { input: "x" }, "2001:db8:99:6::1");
  ok(g64 === MAX && (await m.claimSponsoredFirstCall(c64b.req, c64b.res, DEF, { store: v6live, calledBefore: () => false, readBalance: async () => 10n ** 12n }))?.granted === true, `ATTACK: 20 wallets rotating inside one /64 get ${g64}; CONTROL: a wallet from another /64 is still served`);
  const noIp = fakeCall(payment(wallet()), { input: "x" }, undefined);
  delete noIp.req.ip;
  ok(await m.claimSponsoredFirstCall(noIp.req, noIp.res, DEF, { store: v6live, calledBefore: () => false, readBalance: async () => 10n ** 12n }) === null, "a request whose client address cannot be read takes none (paid as usual)");
  ok(/caps:\s*\{[^}]*addressPerDay: addressDailyMax\(\)/.test(readFileSync(new URL("../src/sponsored-listing.js", import.meta.url), "utf8")), "the operator report states the per-address count");
}

// 5b. Every rail: where the offer is honored, how nothing is taken, and the
// rails it is refused on, each named in the offer with its reason.
{
  on();
  const waiver = await import("../src/charge-waiver.js");
  const SOL = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
  const nonEvm = (who) => async () => who;
  const svmPayment = (tx) => {
    const accepted = { scheme: "exact", network: SOL, amount: "2000", asset: "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", payTo: "So11111111111111111111111111111111111111112", maxTimeoutSeconds: 60 };
    const payload = { x402Version: 2, accepted, payload: { transaction: tx } };
    return { payload, header: Buffer.from(JSON.stringify(payload)).toString("base64"), accepted };
  };
  const plainReq = (extra) => { const r = fakeCall({ header: "" }, { input: "x" }); delete r.req.headers["payment-signature"]; Object.assign(r.req, extra); return r; };
  const railOf = (req, o) => m.sponsoredRailOf(req, o);
  const evm = fakeCall(payment(wallet()), { input: "x" });
  ok((await railOf(evm.req)).rail === "x402-evm-exact", "an x402 EVM exact payment is honored");
  const sol = fakeCall(svmPayment("AQID"), { input: "x" });
  const solRail = await railOf(sol.req, { nonEvmPayer: nonEvm("svm:Fq3aBcDeF") });
  ok(solRail.rail === "x402-solana-exact" && solRail.payer === "svm:Fq3aBcDeF" && /^solana:/.test(solRail.paymentKey), "a Solana exact payment is honored, its signer kept case-exact, keyed by its signed transaction");
  const credits = plainReq({ creditsSettled: true, creditsKeyId: "0123456789ab" });
  ok(JSON.stringify(await railOf(credits.req)) === JSON.stringify({ rail: "credits", payer: "0123456789ab", waive: true }), "a credits call is honored by releasing its hold (waive)");
  const pull = plainReq({ mppTempoCredential: true, tempoSettling: true, mppTempoPull: { sender: "0xAbCdEf0000000000000000000000000000000001" } });
  const pullRail = await railOf(pull.req);
  ok(pullRail.rail === "mpp-tempo-charge" && pullRail.waive === true && pullRail.payer === "0xabcdef0000000000000000000000000000000001", "a Tempo pull credential is honored by never broadcasting it (waive)");
  const refusedCases = [
    ["card", plainReq({ mppStripeCredential: true, stripeSettling: true })],
    ["mpp-tempo-push", plainReq({ mppTempoCredential: true, tempoSettling: true, mppTempoPushHash: "0x" + "ab".repeat(32) })],
    ["mpp-tempo-session", plainReq({ mppTempoCredential: true, tempoSettling: true, tempoSettled: true })],
    ["lightning", plainReq({ lightningSettled: true })],
  ];
  const upto = (() => { const p = payment(wallet()); p.payload.accepted.scheme = "upto"; p.payload.payload.permit2Authorization = {}; return fakeCall({ header: Buffer.from(JSON.stringify(p.payload)).toString("base64") }, { input: "x" }); })();
  refusedCases.push(["x402-upto, permit2 or batched", upto]);
  const named = new Set(m.OFFER_REFUSED_RAILS.map((r) => r.rail));
  for (const [rail, c] of refusedCases) {
    const r = await railOf(c.req);
    ok(r.why === rail && named.has(rail) && m.OFFER_REFUSED_RAILS.find((x) => x.rail === rail).reason.length > 20, `${rail}: refused, and named in the offer's notHonoredOn with its reason`);
  }
  ok(m.OFFER_RAILS.join(",") === "x402-evm-exact,x402-solana-exact,x402-stellar-exact,x402-algorand-exact,mpp-tempo-charge,credits", "the offer's rails list exactly the rails a sponsored first call is honored on");
  // A Solana sponsored call: the allowance's settle hook skips it by its own key.
  const store = newStore();
  await store.create(parse(good()));
  const claimOn = (c, o = {}) => m.claimSponsoredFirstCall(c.req, c.res, DEF, { store, calledBefore: () => false, readBalance: async () => { throw new Error("no EVM balance read off EVM"); }, ...o });
  const solPay = svmPayment("AQIDBA");
  const solCall = fakeCall(solPay, { input: "x" });
  const sg = await claimOn(solCall, { nonEvmPayer: nonEvm("svm:Fq3aBcDeF") });
  ok(sg?.granted === true && sg.rail === "x402-solana-exact", "a new Solana signer's call is held as a sponsored first call");
  solCall.res.json({ ok: 1 });
  ok(fca.allowanceSettleDecision({ paymentPayload: svmPayment("BBBB").payload, requirements: solPay.accepted }) === undefined, "control: another Solana payment is not skipped");
  const sd = fca.allowanceSettleDecision({ paymentPayload: solPay.payload, requirements: solPay.accepted });
  ok(sd?.skip === true && sd.result.transaction === "" && solCall.res.sent?.sponsoredOffer?.charged === false, "the Solana payment's settle is skipped: nothing is taken from the buyer");
  await m.finishSponsoredFirstCall(solCall.req, { store });
  ok(await store.redeemed("hash", "svm:Fq3aBcDeF") && !(await store.redeemed("hash", "svm:fq3abcdef")), "the Solana signer is held once, never case-folded");
  // A Solana sponsored call found by the request when its key reads differently.
  const solCall2 = fakeCall(svmPayment("CCCC"), { input: "x" });
  await claimOn(solCall2, { nonEvmPayer: nonEvm("svm:Other1") });
  solCall2.res.json({ ok: 1 });
  ok(fca.allowanceSettleDecision({ paymentPayload: { x402Version: 2, accepted: solPay.accepted, payload: { transaction: "DIFFERENT" } }, requirements: solPay.accepted, transportContext: { request: { adapter: { req: solCall2.req } } } })?.skip === true, "a sponsored call is skipped through its request when its payment's key reads differently");
  await m.finishSponsoredFirstCall(solCall2.req, { store });
  // Credits: waived, served, budget drawn.
  const cr = plainReq({ creditsSettled: true, creditsKeyId: "0a0b0c0d0e0f" });
  const cg = await claimOn(cr);
  ok(cg?.granted === true && cg.waive === true, "a credits call is held as a waived sponsored first call");
  cr.res.json({ ok: 1 });
  ok(waiver.chargeWaived(cr.req) === true && fca.allowanceServed(cr.req) && cr.res.getHeader("x-agent402-offer") === "sponsored-first-call" && cr.res.sent?.sponsoredOffer?.rail === "credits", "on a 200 the credits hold is waived: served, offer header, body names the rail");
  const before = store.snapshot().campaigns[Object.keys(store.snapshot().campaigns)[0]].committedMicro;
  await m.finishSponsoredFirstCall(cr.req, { store });
  ok(store.snapshot().campaigns[Object.keys(store.snapshot().campaigns)[0]].committedMicro === before + 3_000, "the waived credits call draws list + fee from the sponsor's budget");
  const crf = plainReq({ creditsSettled: true, creditsKeyId: "0a0b0c0d0e10" });
  await claimOn(crf);
  crf.res.statusCode = 500;
  ok(waiver.chargeWaived(crf.req) === false && !fca.allowanceServed(crf.req), "control: a failed credits call is not waived (the rail releases it as a failure)");
  await m.finishSponsoredFirstCall(crf.req, { store });
  ok(waiver.chargeWaived(plainReq({ creditsSettled: true, creditsKeyId: "0a0b0c0d0e11" }).req) === false, "control: a call holding no sponsored grant is never waived");
  // The close heard BEFORE the credits gate decides: it decides the waiver by
  // the same rule, so the gate's later read still takes nothing.
  const early = plainReq({ creditsSettled: true, creditsKeyId: "0a0b0c0d0e12" });
  await claimOn(early);
  early.res.json({ ok: 1 });
  const committed = () => store.snapshot().campaigns[Object.keys(store.snapshot().campaigns)[0]].committedMicro;
  const b2 = committed();
  await m.finishSponsoredFirstCall(early.req, { store });
  ok(waiver.chargeWaived(early.req) === true && fca.allowanceServed(early.req) && committed() === b2 + 3_000, "a credits 200 whose sponsored close runs first is still waived for the gate, and the budget is drawn");
  const earlyFail = plainReq({ creditsSettled: true, creditsKeyId: "0a0b0c0d0e13" });
  await claimOn(earlyFail);
  earlyFail.res.statusCode = 502;
  const b3 = committed();
  await m.finishSponsoredFirstCall(earlyFail.req, { store });
  ok(waiver.chargeWaived(earlyFail.req) === false && !fca.allowanceServed(earlyFail.req) && committed() === b3, "control: a failed credits call whose close runs first is released, never served");
  // Tempo pull: waived the same way.
  const tp = plainReq({ mppTempoCredential: true, tempoSettling: true, mppTempoPull: { sender: "0x00000000000000000000000000000000000000c1" } });
  await claimOn(tp);
  tp.res.json({ ok: 1 });
  ok(waiver.chargeWaived(tp.req) === true, "a Tempo pull call is waived on its 200");
  await m.finishSponsoredFirstCall(tp.req, { store });
  // A refused rail grants nothing: the call is paid as usual.
  ok(await claimOn(plainReq({ mppStripeCredential: true, stripeSettling: true })) === null && await claimOn(plainReq({ mppTempoCredential: true, tempoSettling: true, mppTempoPushHash: "0x" + "cd".repeat(32) })) === null, "a card or Tempo push call takes no sponsored grant");
  // The rails ask the waiver where they would charge.
  const tempoSrc = readFileSync(new URL("../src/mpp-tempo.js", import.meta.url), "utf8");
  const creditsSrc = readFileSync(new URL("../src/credits.js", import.meta.url), "utf8");
  const waivedAt = tempoSrc.search(/if \(!taken && \(req\.gatewayCacheHit === true \|\| chargeWaived\(req\)\)\) \{\s*restore\(\);\s*replay\(\);\s*releaseReplay\(\);\s*return;/);
  ok(waivedAt > 0 && tempoSrc.indexOf("const out = taken || await settlePull();") > waivedAt, "the Tempo gate asks the waiver before it broadcasts, and on a waiver releases the credential unused");
  // A Tempo run can also be paid at its settle point, before the run: each of
  // the two planners of that settlement plans none for a call that holds a grant, and the
  // dispatcher claims the grant before it asks for the plan. So the gate's
  // `taken` is never set on a waived call. One other line asks only whether
  // there is such a settlement (the batch guard's note of the buyer).
  const serverSrc = serverSource();
  const GRANT = 'if (allowanceOf(req)?.state === "claimed" || allowanceServed(req)) return null;';
  const PLANNERS = ["async function settleFirstPlanFor(", "async function tempoSettleAtDispatch("];
  const reads = (t) => t.replaceAll(/Boolean\(req\.mppTempoSettleFirst\)/g, "").match(/req\.mppTempoSettleFirst/g)?.length || 0;
  const bodies = PLANNERS.map((f) => { const at = serverSrc.indexOf(f); return at < 0 ? "" : serverSrc.slice(at, serverSrc.indexOf("\n}\n", at)); });
  ok(bodies.every((b) => b.indexOf(GRANT) > 0 && b.indexOf("req.mppTempoSettleFirst") > b.indexOf(GRANT) && reads(b) === 1) && reads(serverSrc) === PLANNERS.length, "a call holding a sponsored grant is never planned to settle before its run, by either planner");
  // The waiver is one plain alternative of the return (more may follow it,
  // each on its own line), never negated or and-ed away.
  ok(/function servedWithoutRun\(req, res\) \{[\s\S]{0,400}\|\| chargeWaived\(req\)\s*(?:;|\/\/|\|\|)/.test(creditsSrc), "the credits gate reads a waiver as a call that takes nothing (its hold released)");
  // The offer row names the rails and the refusals.
  const env = m.sponsoredEnvelope({ store, query: "make a hash", organicSlugs: ["uuid", "hash"], ranking: () => [{ slug: "uuid", score: 20 }, { slug: "hash", score: 9, row: { slug: "hash" } }], rowFields: () => ({}), catalogBySlug: bySlug });
  ok(JSON.stringify(env?.sponsored?.[0]?.offer?.rails) === JSON.stringify(m.OFFER_RAILS) && env.sponsored[0].offer.notHonoredOn.length === m.OFFER_REFUSED_RAILS.length, "the ad's offer lists the rails it is honored on and the ones it is not, with reasons");
}

// 5c. Impressions live in the shared store, so a deploy or another replica reads them.
{
  on();
  const hashes = new Map();
  const fakeRedis = { hIncrBy: async (k, f, n) => { const h = hashes.get(k) || {}; h[f] = String((Number(h[f]) || 0) + n); hashes.set(k, h); }, expire: async () => true, hGetAll: async (k) => ({ ...(hashes.get(k) || {}) }) };
  const redis = async () => fakeRedis;
  const store = newStore();
  const c = await store.create(parse(good()));
  const args = { store, query: "make a hash", organicSlugs: ["uuid", "hash"], ranking: () => [{ slug: "uuid", score: 20 }, { slug: "hash", score: 9, row: { slug: "hash" } }], rowFields: () => ({}), catalogBySlug: bySlug, impressionRedis: redis };
  m.sponsoredEnvelope(args); m.sponsoredEnvelope(args); m.sponsoredEnvelope({ ...args, count: false });
  await new Promise((r) => setTimeout(r, 20));
  m._resetSponsoredPlacement(); // a new process: its own counts are gone
  const shared = await m.impressionsOf(c.id, { redis });
  const today = new Date().toISOString().slice(0, 10);
  ok(shared.shared === true && shared.days[today] === 2, `impressions are counted in the shared store and survive a restart (${shared.days[today]}; our own search not counted)`);
  const rep = await m.sponsoredReport(store, { redis });
  const row = rep.campaigns.find((x) => x.id === c.id);
  ok(row.impressionsToday === 2 && row.impressionsShared === true && row.history.some((h) => h.day === today && h.impressions === 2), "the operator report reads the shared count, by day");
  m.sponsoredEnvelope({ ...args, impressionRedis: async () => null });
  const local = await m.impressionsOf(c.id, { redis: async () => null });
  ok(local.shared === false && local.days[today] === 1, "control: with no shared store the report says the count is this process's");
}

// 6. No cash path: the module reaches nothing that pays, refunds or credits anyone.
{
  const src = readFileSync(new URL("../src/sponsored-listing.js", import.meta.url), "utf8");
  const imports = [...src.matchAll(/^import [^;]*? from "([^"]+)";/gm)].map((x) => x[1]);
  const allowed = new Set(["./rate-limit.js", "./payer.js", "./payment-header.js", "./charge-waiver.js", "./shared-limit.js", "./shared-limits.js", "node:crypto", "./json-document.js", "./state-db.js", "./first-call-allowance.js", "./hangup-forgiveness.js", "./composite-spend-guard.js", "./slow-routes.js", "./async-jobs.js", "./inflight-cover.js", "./loop-deadline.js", "./handler-input.js", "./nc-sales-tax.js", "./resale-terms.js", "./price-usd.js", "./sponsored-switch.js"]);
  const extra = imports.filter((i) => !allowed.has(i));
  ok(imports.length > 5 && extra.length === 0, `the module imports only the stores, the grant and the read-only rules (no buyer, refund, credits or transfer module)${extra.length ? `: ${extra.join(", ")}` : ""}`);
  const code = src.replace(/^\s*\/\/.*$/gm, "").replace(/`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""');
  ok(!/\b(?:sendTransaction|transfer|refund\w*|creditBalance|topUp|payout)\s*\(/i.test(code), "its code calls no transfer, refund, credit or payout function");
  ok(m.FUNDING_METHODS.join(",") === "card,credits" && m.OFFER_KIND === "first-call", "card and credits are the only funding methods, a first call the only offer");
}

// 6b. The per (tool, wallet) redemption record is kept REDEMPTION_KEEP_MONTHS,
// then deleted by the store refresh job's daily prune.
{
  on();
  const store = newStore();
  await store.create(parse(good()));
  const t0 = Date.now();
  const got = await store.claim({ slug: "hash", payer: "0x00000000000000000000000000000000000000c1", address: addr(), listMicro: 2000, now: t0 });
  ok(Boolean(got?.hold), "a redemption is claimed for the retention case");
  await store.commit(got.hold, t0);
  const month = 31 * 86_400_000;
  ok(await store.pruneRedemptions(t0 + 12 * month) === 0 && await store.redeemed("hash", "0x00000000000000000000000000000000000000c1"), "control: a record younger than the keep stays and still bars a second offer");
  ok(await store.pruneRedemptions(t0 + (m.REDEMPTION_KEEP_MONTHS + 1) * month) === 1 && !(await store.redeemed("hash", "0x00000000000000000000000000000000000000c1")), "a record older than the keep is deleted");
  const seen = [];
  const recStore = m.createSponsorStore({ doc: createJsonDocument({ name: `sponsored-test-${randomBytes(4).toString("hex")}`, file: null, log: () => {} }), marks: { get: async () => null, put: async () => true, prune: async (cutoff) => { seen.push(cutoff); return 3; } } });
  ok(await recStore.pruneRedemptions(Date.UTC(2027, 5, 15)) === 3 && seen[0] === new Date(Date.UTC(2026, 4, 15)).toISOString(), "the database records are pruned at the cutoff REDEMPTION_KEEP_MONTHS before now");
  ok(m.REDEMPTION_KEEP_MONTHS === 13 && new RegExp(`for ${m.REDEMPTION_KEEP_MONTHS} months`).test(copy.sponsoredPrivacyItem()), "/privacy states the keep the code applies");
  const server = serverSource();
  const job = /setInterval\(contained\("sponsored-refresh"[\s\S]*?\}\), 60_000\)/.exec(server)?.[0] || "";
  ok(/pruneRedemptions\(\)/.test(job), "the server's sponsored refresh job runs the prune");
  off();
}

// 7. Copy reads the switch.
{
  off();
  ok(copy.sponsoredToolSentence() === "" && copy.sponsoredLlmsParagraph("https://a.test") === "" && copy.sponsoredTermsItem() === "" && copy.sponsoredPrivacyItem() === "" && copy.sponsoredPolicyPage("https://a.test") === null && copy.advertisingTermsPage("https://a.test") === null, "switch off: every copy function is empty and both pages are null");
  ok(copy.withSponsoredDate("x last updated 2026-01-01.") === "x last updated 2026-01-01.", "switch off: a legal page keeps its own date");
  on();
  ok(/sponsored: false/.test(copy.sponsoredToolSentence()) && /sponsored=off/.test(copy.sponsoredLlmsParagraph("https://a.test")) && /advertising-terms/.test(copy.sponsoredTermsItem()) && /never displace the best match/.test(copy.sponsoredTermsItem()) && /wallet address/.test(copy.sponsoredPrivacyItem()), "switch on: the tool sentence, the llms paragraph, the /terms ranking item and the /privacy item");
  const page = copy.sponsoredPolicyPage("https://a.test");
  ok(/Ads in tool search/.test(page) && /id="offers"/.test(page) && /sponsored=off/.test(page) && !/—/.test(page), "switch on: /sponsored explains labels, offers and the opt-out, with no em dash");
  const terms = copy.advertisingTermsPage("https://a.test");
  ok(/We do not accept crypto payments/.test(terms) && /never pay money or tokens to a buyer/.test(terms) && !/—/.test(terms), "switch on: /advertising-terms states card or credits only and no payment to buyers");
  ok(copy.withSponsoredDate("x last updated 2026-01-01.", { today: "2026-12-31" }) === `x last updated ${copy.SPONSORED_TERMS_DATE}.`, "switch on: a legal page prints the later of its date and the sponsored text's");
  off();
}

// 8. The advertising terms hold in code: a verified domain before a campaign
// shows, a credits budget taken at create and given back at its end, a card
// budget's unspent part owed in the refund ledger, no renewal, and an
// advertiser's records kept ADVERTISER_RECORD_KEEP_YEARS after the end.
{
  const budget = await import("../src/sponsored-budget.js");
  const dom = await import("../src/sponsored-domain.js");
  on();
  // A pending campaign shows nowhere and is claimed by no call.
  const store = newStore();
  const pend = await store.create(parseRaw(good()));
  const ranking = () => [{ slug: "uuid", score: 20, row: { slug: "uuid" } }, { slug: "hash", score: 9, row: { slug: "hash", name: "Hash", price: "$0.002" } }];
  const env = () => m.sponsoredEnvelope({ store, query: "hash a string", organicSlugs: ["uuid", "hash"], ranking, rowFields: (r) => r, catalogBySlug: bySlug, count: false });
  ok(env() === null && (await store.claim({ slug: "hash", payer: "0x00000000000000000000000000000000000000d1", address: addr(), listMicro: 2000 })).reason === "no campaign", "a campaign whose domain is not verified shows nowhere and takes no claim");
  let refused = false;
  try { await store.setStatus(pend.id, "active"); } catch (e) { refused = e.statusCode === 409; }
  ok(refused, "a resume cannot start a campaign whose domain is not verified");
  const v = await store.verifyDomain(pend.id);
  ok(v.status === "active" && typeof v.domainVerifiedAt === "string" && env()?.sponsored?.[0]?.sponsor?.verified === true, "control: once the domain's record is read the campaign starts and shows, marked verified");
  // The DNS check: the campaign's record, joined from its strings, and nothing else.
  const rec = pend.verification.record;
  ok(await dom.domainPublishesRecord("a.test", rec, { resolveTxt: async () => [["v=spf1 -all"], [rec.slice(0, 20), rec.slice(20)]] }), "a domain whose TXT records hold the campaign's record is verified");
  ok(!(await dom.domainPublishesRecord("a.test", rec, { resolveTxt: async () => [["v=spf1 -all"], [`${rec}x`]] })) && !(await dom.domainPublishesRecord("a.test", rec, { resolveTxt: async () => { throw new Error("ENOTFOUND"); } })) && !(await dom.domainPublishesRecord("a.test", rec, { resolveTxt: () => new Promise(() => {}), timeoutMs: 20 })), "a near miss, a failed lookup and a lookup that never answers verify nothing");
  const server = serverSource();
  const verifyRoute = /app\.post\("\/__operator\/sponsored\/verify"[\s\S]*?\n\}\);/.exec(server)?.[0] || "";
  ok(/domainPublishesRecord\(c\.verification\?\.host, c\.verification\?\.record\)/.test(verifyRoute) && verifyRoute.indexOf("domainPublishesRecord") < verifyRoute.indexOf("verifyDomain("), "the operator's verify reads the record before it starts the campaign");

  // Credits: taken at create, the unspent part given back at the end, once.
  const calls = [];
  const credits = {
    balance: 20_000_000, funds: {},
    async fundCampaign(keyId, { campaign, usd }) { calls.push(["fund", keyId, usd]); const mi = Math.round(usd * 1e6); if (this.funds[campaign]) return { alreadyFunded: true, amountUsd: usd }; if (this.balance < mi) return { refused: "that key's balance is under the budget" }; this.balance -= mi; this.funds[campaign] = { m: mi }; return { amountUsd: usd }; },
    async returnCampaignFunds(keyId, { campaign, usd }) { calls.push(["return", keyId, usd]); const f = this.funds[campaign]; if (!f) return { refused: "that key did not fund this campaign" }; if (f.r != null) return { alreadyReturned: true }; f.r = Math.round(usd * 1e6); this.balance += f.r; return { amountUsd: usd }; },
  };
  const cc = parse(good({ funding: { method: "credits", reference: "0123456789ab" }, budgetUsd: 10 }));
  ok((await budget.fundCampaignBudget(cc, { credits })).funded === true && credits.balance === 10_000_000, "a credits budget is taken off its key at create");
  ok((await budget.fundCampaignBudget(parse(good()), { credits })).funded === false && calls.length === 1, "control: a card budget takes nothing from any key");
  let r409 = null;
  try { await budget.fundCampaignBudget(parse(good({ funding: { method: "credits", reference: "0123456789ab" }, budgetUsd: 50 })), { credits }); } catch (e) { r409 = e.statusCode; }
  let r503 = null;
  try { await budget.fundCampaignBudget(cc, { credits: null }); } catch (e) { r503 = e.statusCode; }
  ok(r409 === 409 && r503 === 503, "a key that cannot pay the budget refuses the campaign (409); with credits off a credits budget is refused (503)");
  const owed = [];
  const recordOwed = async (row) => { owed.push(row); return "minted"; };
  const s2 = newStore();
  await s2.create(cc);
  const got = await s2.claim({ slug: "hash", payer: "0x00000000000000000000000000000000000000d2", address: addr(), listMicro: 2000 });
  ok((await budget.closeCampaignBudget(s2.snapshot().campaigns[cc.id], { credits, recordOwed })) === null, "a running campaign's budget is not closed");
  const ended = await s2.end(cc.id);
  ok(ended.status === "ended" && (await budget.closeCampaignBudget(ended, { credits, recordOwed })) === null, "with a call in flight an ended campaign's budget waits");
  await s2.commit(got.hold);
  const done = s2.snapshot().campaigns[cc.id];
  const close = await budget.closeCampaignBudget(done, { credits, recordOwed });
  ok(close?.state === "returned" && close.usd === 9.997 && credits.balance === 19_997_000 && owed.length === 0, `the unspent budget goes back to the credits key it came from (${JSON.stringify(close)})`);
  await s2.noteBudgetClose(cc.id, close);
  ok((await budget.closeCampaignBudget(s2.snapshot().campaigns[cc.id], { credits, recordOwed })) === null && (await s2.end(cc.id)).budgetClose?.state === "returned", "a second end or close moves nothing");
  // Card: the unspent part is owed in the refund ledger with its 30-day due date.
  const card = parse(good({ budgetUsd: 4 }));
  const s3 = newStore();
  await s3.create(card);
  const endedCard = await s3.end(card.id, Date.UTC(2027, 0, 1));
  const cardClose = await budget.closeCampaignBudget(endedCard, { credits, recordOwed });
  const row = owed[0];
  ok(cardClose?.state === "owed" && cardClose.usd === 4 && cardClose.dueBy === "2027-01-31T00:00:00.000Z" && budget.CARD_REFUND_DAYS === 30, `a card budget's unspent part is booked owed, due ${budget.CARD_REFUND_DAYS} days after the end (${JSON.stringify(cardClose)})`);
  ok(row && row.network === "card" && row.priceUsd === 4 && row.tx === `sponsored:${card.id}` && row.payer === null && /pi_3AbCdEfGh1234567/.test(row.note), "the owed row is the refund ledger's: network card, the campaign's evidence, the payment it goes back to");
  let ledgerDown = null;
  try { await budget.closeCampaignBudget(endedCard, { credits, recordOwed: async () => "failed" }); } catch (e) { ledgerDown = e.statusCode; }
  ok(ledgerDown === 503, "a ledger that does not take the row fails the close, so the next close tries again");
  // A credits key that cannot take it back is owed the same way.
  const refusing = { returnCampaignFunds: async () => ({ refused: "that key cannot take the budget back (refunded)" }) };
  const s4 = newStore();
  const ck = parse(good({ funding: { method: "credits", reference: "fedcba987654" }, budgetUsd: 3 }));
  await s4.create(ck);
  const ckClose = await budget.closeCampaignBudget(await s4.end(ck.id), { credits: refusing, recordOwed });
  ok(ckClose?.state === "owed" && owed[1]?.network === "credits" && owed[1]?.payer === "fedcba987654", "a credits key that cannot take the budget back has it booked owed to that key");
  ok(/closeCampaignBudget\(c, \{ credits: _credits, recordOwed: recordRefundOwedVerdict \}\)/.test(server) && /fundCampaignBudget\(c, \{ credits: _credits \}\)[\s\S]{0,200}sponsorStoreOf\(\)\.create\(c\)/.test(server), "the server takes the credits budget before it stores the campaign and closes budgets through the refund ledger");

  // Retention: an advertiser's records are deleted ADVERTISER_RECORD_KEEP_YEARS after the end.
  const s5 = newStore();
  const old = await s5.create(parse(good()));
  await s5.end(old.id, Date.UTC(2027, 0, 1));
  const live = await s5.create(parse(good()));
  const year = 365.25 * 86_400_000;
  ok(m.ADVERTISER_RECORD_KEEP_YEARS === 7 && (await s5.pruneCampaigns(Date.UTC(2027, 0, 1) + 6.9 * year)) === 0, "control: an ended campaign younger than the keep is kept");
  ok((await s5.pruneCampaigns(Date.UTC(2027, 0, 1) + 7.1 * year)) === 1 && !s5.snapshot().campaigns[old.id] && s5.snapshot().campaigns[live.id], "an ended campaign past the keep is deleted with its advertiser's records; a running one stays");
  const job = /setInterval\(contained\("sponsored-refresh"[\s\S]*?\}\), 60_000\)/.exec(server)?.[0] || "";
  ok(/pruneCampaigns\(\)/.test(job) && /contained\("sponsored-records-prune", \(\) => \{ sponsorStoreOf\(\)\.pruneCampaigns\(\)/.test(server), "the daily job prunes advertiser records, and so does a daily job with the switch off");
  ok(/as tax and accounting records, for seven years after its campaign ends; then they are deleted/.test(copy.sponsoredPrivacyItem()), "/privacy states the keep the code applies to advertiser records");

  // The terms say what the code does.
  const terms = copy.advertisingTermsPage("https://a.test");
  ok(!/renewal/i.test(terms) && !/verified website domain and a verified legal name/.test(terms), "the terms promise no renewal screen and no verification the code does not make");
  ok(/publishing a DNS record we give you/.test(terms) && /against a business registry or your VAT record/.test(terms) && /taken from that balance when the campaign is set up/.test(terms) && new RegExp(`refunded to the card that paid it within ${budget.CARD_REFUND_DAYS} days`).test(terms), "the terms state the DNS check, the name check, the credits debit at create and the card refund window");
  off();
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
