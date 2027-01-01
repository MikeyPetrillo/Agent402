// Native MPP stripe/charge gate (src/mpp-stripe.js) — offline, injected
// validate/settle stubs. Proves the settlement-ordering invariant precisely:
// the handler runs BEFORE settle, a failed handler never charges the card, a
// settle failure after a successful handler answers 402 (never a 200 with a
// broken receipt), the binding check gates before any Stripe call, and the
// challenge is offered ONLY on routes >= the $0.50 card minimum.
//
// The wire shape (decimal amount -> cents, paymentMethodTypes, networkId in
// methodDetails) is the shape `npx mppx validate --yes` accepted end to end
// against Stripe sandbox on 2026-08-20 (Payment [stripe] successful). This
// file proves OUR gate logic; the live sandbox run proved the Stripe API leg.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY || "sk_test_fakekey";
process.env.STRIPE_PROFILE_ID = process.env.STRIPE_PROFILE_ID || "profile_test_fake";
process.env.BASE_URL = "https://agent402.tools";

import express from "express";
import { createHmac } from "node:crypto";
import Stripe from "stripe";
import { Challenge, Credential, Method, Store } from "mppx";
import { stripe as stripeMethods } from "mppx/server";
import {
  stripeEnabled, mintStripeChallenge, checkStripeCredentialBinding,
  createStripeGate, createStripeChallengeAppender, validateStripeCredential, checkGrantedToken, NON_CARD_SPT_TYPES, nonCardTokenType,
  settleStripeCredential, unconfirmedCaptureDebt, STRIPE_UNCONFIRMED_TEXT,
  STRIPE_CAPTURE_TIMEOUT_MS, STRIPE_RESEND_TIMEOUT_MS, scrubStripeErrorText,
} from "../src/mpp-stripe.js";
import { createReplayGuard } from "../src/replay-guard.js";
import { fullAnswerMiddleware } from "../src/full-answer.js";
import { rawGet } from "./lib/raw-get.js";
import { __setTestClient } from "../src/shared-limit.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { console.error("FAIL:", m); process.exit(1); } };
const REALM = "agent402.tools";
const PROFILE = process.env.STRIPE_PROFILE_ID;
// The gate/binding default to the Stripe-derived signing secret; mirror it.
const SECRET = createHmac("sha256", process.env.STRIPE_SECRET_KEY).update("mpp-challenge-signing").digest("base64");
const priceFor = (m, p) => p === "/paid" ? { priceUsd: 0.50, identityBound: false } : p === "/premium" ? { priceUsd: 5.00, identityBound: false } : p === "/id" ? { priceUsd: 1.00, identityBound: true } : p === "/cheap" ? { priceUsd: 0.001, identityBound: false } : p === "/third" ? { priceUsd: 0.50, identityBound: false, paysThirdParty: true } : p === "/long" ? { priceUsd: 5.00, identityBound: false, longRunning: true } : null;

// A stripe method purely for building test challenges (no API call in mint).
const testMethod = stripeMethods.spt({ client: new Stripe("sk_test_fakekey"), networkId: PROFILE, paymentMethodTypes: ["card"], livemode: false, store: Store.memory() });

// ---- mint ----
ok(stripeEnabled(), "stripeEnabled true with both env vars");
ok(typeof mintStripeChallenge({ priceUsd: 0.50, realm: REALM }) === "string", "mint: $0.50 route yields a challenge");
ok(mintStripeChallenge({ priceUsd: 0.25, realm: REALM }) === null, "mint: below the $0.50 card minimum mints nothing");
// The amount on the wire: the request takes decimal dollars ("0.50") and
// mppx's transform stores cents, so a $0.50 route's challenge carries "50".
// Passing cents to the request (or dropping the decimal string) would carry
// "5000": a 100x charge.
{
  const wire = (p) => Challenge.deserialize(mintStripeChallenge({ priceUsd: p, realm: REALM })).request;
  const half = wire(0.50), five = wire(5.00), odd = wire(1.23);
  ok(half.amount === "50" && five.amount === "500" && odd.amount === "123", `mint: the challenge carries the price in cents ($0.50 -> ${half.amount}, $5.00 -> ${five.amount}, $1.23 -> ${odd.amount})`);
  ok(half.currency === "usd" && half.methodDetails?.networkId === PROFILE && JSON.stringify(half.methodDetails?.paymentMethodTypes) === '["card"]', "mint: currency usd, our profile and card in methodDetails");
  // Our own minted challenge, paid back, binds on its route at 50 cents.
  const minted = Credential.serialize({ challenge: Challenge.deserialize(mintStripeChallenge({ priceUsd: 0.50, realm: REALM })), payload: { type: "spt", spt: "spt_test_mint" } });
  const mb = checkStripeCredentialBinding(minted, { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/paid" });
  ok(mb.ok === true && mb.amountCents === 50, `mint: a credential over our own minted $0.50 challenge binds on the $0.50 route at 50 cents (${mb.reason || mb.amountCents})`);
}

function credFor({ priceUsd = 0.50, realm = REALM, secretKey = SECRET, networkId = PROFILE, spt = "spt_test_123", meta } = {}) {
  const challenge = Challenge.fromMethod(testMethod, {
    realm, expires: new Date(Date.now() + 60_000),
    request: { amount: priceUsd.toFixed(2), currency: "usd", decimals: 2, networkId, paymentMethodTypes: ["card"] },
    secretKey, ...(meta ? { meta } : {}),
  });
  return Credential.serialize({ challenge, payload: { type: "spt", spt } });
}

// ---- binding ----
{
  const on = (meta) => checkStripeCredentialBinding(credFor({ meta }), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/paid" });
  const kind = on({ a402_kind: "credits-purchase" });
  ok(kind.ok === false && /issued for a credits purchase/.test(kind.reason) && on({ note: "x" }).ok === true, `binding: a card challenge issued for a credits purchase buys no call; other metadata changes nothing (${kind.reason})`);
}
ok(checkStripeCredentialBinding(credFor(), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/paid" }).ok === true, "binding: our own $0.50 challenge on the $0.50 route binds");
ok(/HMAC-verify/.test(checkStripeCredentialBinding(credFor({ secretKey: "wrongsecret" }), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/paid" }).reason), "binding: a challenge signed with another secret is refused");
ok(/networkId/.test(checkStripeCredentialBinding(credFor({ networkId: "profile_test_other" }), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/paid" }).reason), "binding: a challenge for a different Stripe profile is refused");
ok(/below this route's price/.test(checkStripeCredentialBinding(credFor({ priceUsd: 0.50 }), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/premium" }).reason), "binding: a $0.50 challenge does not buy the $5.00 route");
ok(/identity bound/.test(checkStripeCredentialBinding(credFor({ priceUsd: 1.00 }), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/id" }).reason), "binding: an identity-bound route refuses stripe credentials");
ok(/wallet payment only/.test(checkStripeCredentialBinding(credFor(), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/third" }).reason || ""), "binding: a route that buys from an outside seller refuses a card");
ok(/card minimum/.test(checkStripeCredentialBinding(credFor(), { secretKey: SECRET, realm: REALM, priceFor, method: "POST", path: "/cheap" }).reason), "binding: a sub-$0.50 route is not stripe-offered");

// ---- gate end to end (injected validate/settle) ----
const listen = (app) => new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r({ s, url: `http://127.0.0.1:${s.address().port}` })); });
const GATE = { secretKey: SECRET, realm: REALM, priceFor, checkToken: async () => ({ ok: true }) };

// A) valid credential + 200 handler -> settled, receipt attached, ordering.
{
  const order = [];
  const app = express();
  app.use(createStripeGate({ ...GATE,
    validate: async () => { order.push("validate"); return { ok: true, validation: {} }; },
    settle: async () => { order.push("settle"); return { ok: true, receipt: { method: "stripe", status: "success", reference: "pi_test_123", timestamp: new Date().toISOString() } }; },
  }));
  app.post("/paid", (req, res) => { order.push("handler"); res.status(200).json({ result: "ok" }); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  const body = await res.json();
  ok(res.status === 200 && body.result === "ok", "gate A: valid credential + 200 handler -> served");
  ok(order.join(",") === "validate,handler,settle", `gate A: strict order validate->handler->settle (got ${order.join(",")})`);
  ok(!!res.headers.get("payment-receipt"), "gate A: Payment-Receipt attached");
  s.close();
}
// A2) a GET with If-None-Match: * behind the full-answer seam (the order the
// server mounts them in, src/full-answer.js): the card is charged once and the
// answer is the full 200. The same request without the seam is the control:
// Express answers it 304 with no body.
for (const seam of [true, false]) {
  let settles = 0;
  const app = express();
  if (seam) app.use(fullAnswerMiddleware((path) => path === "/paid"));
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: {} }),
    settle: async () => { settles++; return { ok: true, receipt: { method: "stripe", status: "success", reference: "pi_test_inm", timestamp: new Date().toISOString() } }; } }));
  app.get("/paid", (req, res) => res.status(200).json({ result: "ok" }));
  const { s, url } = await listen(app);
  const res = await rawGet(`${url}/paid`, { Authorization: credFor(), "If-None-Match": "*" });
  const text = res.body;
  if (seam) ok(res.status === 200 && JSON.parse(text).result === "ok" && settles === 1 && !!res.headers["payment-receipt"], `gate A2: with the full-answer seam a conditional GET is a full 200, charged once (status ${res.status}, settles ${settles})`);
  else ok(res.status === 304 && text === "", `gate A2 control: without the seam the same request is an empty 304 (status ${res.status})`);
  s.close();
}
// A3) a card credential with a buyer's upstream key (src/upstream-key.js),
// through the real gate's own marks (set before the handler): refused 400 by
// the key gate, the handler never runs with the key and the card is never
// charged. The same credential without the header is the control.
{
  process.env.UPSTREAM_KEY = "on"; // the feature's switch (off by default)
  process.env.UPSTREAM_KEY_TEST_FIXTURE = "1"; // the test fixture's provider and tool (no served tool takes a key)
  const uk = await import("../src/upstream-key.js");
  const def = { slug: uk.UPSTREAM_KEY_FIXTURE_SLUG, price: "$0.50" };
  uk.configureUpstreamKeys({ catalog: { a: def, b: { slug: "hash", price: "$0.001" } } });
  const KEY = "fxk_" + "k".repeat(36);
  let settles = 0, handled = 0, sawKey = null, applied = null;
  const app = express();
  app.use(uk.upstreamKeyIntake());
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: {} }),
    settle: async () => { settles++; return { ok: true, receipt: { method: "stripe", status: "success", reference: "pi_test_uk", timestamp: new Date().toISOString() } }; } }));
  app.use(uk.upstreamKeyGate(() => def));
  app.post("/paid", (req, res) => { handled++; sawKey = uk.upstreamKeyFor(req, uk.UPSTREAM_KEY_FIXTURE_SLUG); applied = uk.upstreamKeyApplies(req, def); res.status(200).json({ result: "ok" }); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor({ spt: "spt_test_uk1" }), "X-Agent402-Upstream-Key": KEY } });
  const body = await res.json();
  ok(res.status === 400 && body.reason === "upstream_key_rail_unsupported" && body.charged === false && handled === 0 && settles === 0 && !res.headers.get("payment-receipt"), `gate A3: a card credential with an upstream key is refused 400, nothing run, card never charged (status ${res.status}, handled ${handled}, settles ${settles})`);
  const control = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor({ spt: "spt_test_uk2" }) } });
  ok(control.status === 200 && handled === 1 && settles === 1 && sawKey === null && applied === false, `gate A3 control: the same credential without the header is served at the list price and charged once (status ${control.status}, settles ${settles})`);
  s.close();
}
// B) handler fails -> card NEVER charged.
{
  let settleCalled = false;
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true }), settle: async () => { settleCalled = true; return { ok: true, receipt: {} }; } }));
  app.post("/paid", (req, res) => res.status(500).json({ error: "boom" }));
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(res.status === 500 && settleCalled === false, "gate B: a failed handler is NEVER settled (card not charged)");
  s.close();
}
// B2) a gateway cache hit (an answer someone already paid for) -> card NEVER charged.
{
  let settleCalled = false;
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true }), settle: async () => { settleCalled = true; return { ok: true, receipt: {} }; } }));
  app.post("/paid", (req, res) => { req.gatewayCacheHit = true; res.setHeader("X-Cache", "hit"); res.status(200).json({ cached: true }); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  const body = await res.json().catch(() => ({}));
  ok(res.status === 200 && body.cached === true && settleCalled === false, "gate B2: a gateway cache hit is delivered and the card is NEVER charged");
  s.close();
}
// C) settle fails after a 200 -> 402, handler body discarded.
{
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true }), settle: async () => ({ ok: false, error: "card_declined", reason: "your card was declined" }) }));
  app.post("/paid", (req, res) => res.status(200).json({ result: "secret" }));
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  const body = await res.json();
  ok(res.status === 402 && body.result === undefined, "gate C: settle failure after a 200 -> 402, handler body discarded");
  ok(body.type === "https://paymentauth.org/problems/verification-failed", "gate C: RFC 9457 verification-failed problem");
  s.close();
}
// D) invalid credential -> falls through to the next middleware's own 402.
{
  const app = express();
  let downstream = false;
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: false, error: "expired", reason: "expired" }) }));
  app.post("/paid", (req, res) => { downstream = true; res.status(402).json({ fell: "through" }); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(res.status === 402 && downstream === true, "gate D: a validate-rejected credential falls through untouched");
  s.close();
}
// E) appender adds a stripe challenge to a >= $0.50 route's 402, not a cheap one.
{
  const app = express();
  app.use(createStripeChallengeAppender({ ...GATE }));
  app.post("/paid", (req, res) => res.status(402).json({}));
  app.post("/cheap", (req, res) => res.status(402).json({}));
  const { s, url } = await listen(app);
  const r1 = await fetch(`${url}/paid`, { method: "POST" });
  const r2 = await fetch(`${url}/cheap`, { method: "POST" });
  ok(/method="stripe"/.test(r1.headers.get("www-authenticate") || ""), "gate E: $0.50 route's 402 carries a stripe/charge challenge");
  ok(!/method="stripe"/.test(r2.headers.get("www-authenticate") || ""), "gate E: sub-$0.50 route's 402 does NOT carry a stripe challenge");
  s.close();
}

// F) client gone before the handler's answer could be sent. The route mimics
// the dispatcher: it reserves a hang-up forgiveness ticket when the handler
// starts. WITH a granted ticket the card is NOT captured
// (src/hangup-settlement.js), the credential stays spent, and the hang-up hook
// sees an undelivered end with no settlement on it. WITHOUT one (the budget is
// spent) the card IS captured and the hook sees the settled charge server.js
// books as owed. A connected control is captured once.
{
  const { createHangupSettlementHook, clientGoneBeforeFirstByte } = await import("../src/hangup-settlement.js");
  const { reserveHangupForgiveness, settleHangupTicket, hangupForgiven, _resetHangupForgiveness } = await import("../src/hangup-forgiveness.js");
  _resetHangupForgiveness();
  // A card charge is at least $0.50, above the default per-key budget ($0.25),
  // so by default a Stripe hang-up is never forgiven: it is captured and
  // booked as owed. The gate's forgiven branch is exercised under a wider
  // budget set for this case only.
  const savedKeyBudget = process.env.HANGUP_FORGIVE_KEY_USD;
  delete process.env.HANGUP_FORGIVE_KEY_USD;
  const byDefault = {}; reserveHangupForgiveness(byDefault, { keys: ["ip:stripe-default"], priceUsd: 0.5 });
  ok(!hangupForgiven(byDefault) && byDefault.__a402HangupTicket.reason === "over per-key budget", `gate F: under the default budget a $0.50 card charge takes no forgiveness ticket (${byDefault.__a402HangupTicket.reason})`);
  _resetHangupForgiveness();
  process.env.HANGUP_FORGIVE_KEY_USD = "1";
  const replay = new Map();
  const replayGuard = { begin: async (k) => (replay.has(k) ? replay.get(k) : (replay.set(k, "inflight"), "ok")), settle: async (k) => { replay.set(k, "consumed"); }, release: async (k) => { replay.delete(k); } };
  let captures = 0, handlerRuns = 0;
  const undelivered = [];
  const app = express();
  app.use(createHangupSettlementHook({ onUndelivered: (req, res, kind) => undelivered.push({ kind, stripeSettled: req.stripeSettled === true, status: res.statusCode, receipt: res.getHeader("Payment-Receipt") || null }) }));
  app.use(createStripeGate({ ...GATE, replayGuard, validate: async () => ({ ok: true, validation: {} }), settle: async () => { captures++; return { ok: true, receipt: { method: "stripe", status: "success", reference: `pi_test_gone_${captures}`, timestamp: new Date().toISOString() } }; } }));
  app.post("/paid", (req, res) => {
    handlerRuns++;
    if (req.headers["x-grant"] === "1") reserveHangupForgiveness(req, { keys: ["ip:stripe-f"], priceUsd: 0.5 });
    res.once("close", () => settleHangupTicket(req, { abandoned: clientGoneBeforeFirstByte(req) }));
    setTimeout(() => res.status(200).json({ late: true }), 400);
  });
  const { s, url } = await listen(app);
  const cred = credFor();
  const warned = [];
  const w0 = console.warn; console.warn = (...a) => { warned.push(a.join(" ")); };
  try {
    await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: cred, "x-grant": "1" }, signal: AbortSignal.timeout(100) }).catch(() => null);
    await new Promise((r) => setTimeout(r, 700));
  } finally { console.warn = w0; }
  ok(captures === 0, `gate F: with a forgiveness ticket, a buyer gone before the handler answered is NOT captured (captures ${captures})`);
  ok(undelivered.length === 1 && undelivered[0].kind === "end" && !undelivered[0].stripeSettled && undelivered[0].receipt === null && undelivered[0].status === 499, `gate F: the hang-up hook sees the undelivered end once, with no settlement on it (${JSON.stringify(undelivered)})`);
  ok(warned.some((w) => /\[mpp-stripe\] client gone before the handler's answer could be sent[^\n]*not captured, not charged/.test(w)), "gate F: the gate says it did not capture");
  const again = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: cred } });
  ok(again.status !== 200 && handlerRuns === 1 && captures === 0, `gate F: the same credential is still spent and cannot run the handler again (status ${again.status}, handler runs ${handlerRuns})`);
  await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() }, signal: AbortSignal.timeout(100) }).catch(() => null);
  await new Promise((r) => setTimeout(r, 700));
  ok(captures === 1 && undelivered.length === 2 && undelivered[1].stripeSettled && !!undelivered[1].receipt, `gate F: WITHOUT a ticket the hang-up is captured and the hook sees the settled charge (captures ${captures}, ${JSON.stringify(undelivered[1])})`);
  const served = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor(), "x-grant": "1" } });
  ok(served.status === 200 && captures === 2 && undelivered.length === 2, "gate F: a connected buyer is captured once; the hook stays quiet");
  s.close();
  _resetHangupForgiveness();
  if (savedKeyBudget === undefined) delete process.env.HANGUP_FORGIVE_KEY_USD; else process.env.HANGUP_FORGIVE_KEY_USD = savedKeyBudget;
}

// G) the shared replay store configured and not answering: a long-running
// route is refused 503 with Retry-After before its handler runs and nothing is
// captured; a fast route keeps the per-process claim and is served.
{
  const broken = { get: async () => { throw new Error("simulated outage"); }, set: async () => { throw new Error("simulated outage"); }, del: async () => { throw new Error("simulated outage"); }, expire: async () => { throw new Error("simulated outage"); } };
  let captures = 0, runs = 0;
  const app = express();
  app.use(createStripeGate({ ...GATE, replayGuard: createReplayGuard(), validate: async () => ({ ok: true, validation: {} }), settle: async () => { captures++; return { ok: true, receipt: { method: "stripe", status: "success", reference: `pi_test_outage_${captures}`, timestamp: new Date().toISOString() } }; } }));
  app.post("/long", (req, res) => { runs++; res.json({ ok: true }); });
  app.post("/paid", (req, res) => { runs++; res.json({ ok: true }); });
  const { s, url } = await listen(app);
  const e0 = console.error;
  const quiet = async (fn) => { console.error = () => {}; try { return await fn(); } finally { console.error = e0; } };
  __setTestClient(broken);
  try {
    const r = await quiet(() => fetch(`${url}/long`, { method: "POST", headers: { Authorization: credFor({ priceUsd: 5.00 }) } }));
    const b = await r.json().catch(() => ({}));
    ok(r.status === 503 && b.reason === "replay-store-unavailable" && r.headers.get("retry-after") === "5" && /Retry in about 5 seconds\./.test(b.error || "") && runs === 0 && captures === 0, `gate G: a long-running route is refused while the shared store is out, before its handler, nothing captured (${r.status}, runs ${runs}, captures ${captures})`);
    // A lone container inside its deploy overlap window (an old container
    // may still serve) refuses a fast route too; past the window it serves it
    // on the per-process claim (src/replay-topology.js).
    const overlap = process.env.DEPLOY_OVERLAP_SECONDS;
    process.env.DEPLOY_OVERLAP_SECONDS = "3600";
    const w = await quiet(() => fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } }));
    const wb = await w.json().catch(() => ({}));
    ok(w.status === 503 && wb.reason === "replay-store-unavailable" && runs === 0 && captures === 0, `gate G: inside the overlap window a fast route is refused too, nothing captured (${w.status}, runs ${runs}, captures ${captures})`);
    process.env.DEPLOY_OVERLAP_SECONDS = "0";
    const f = await quiet(() => fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } }));
    ok(f.status === 200 && runs === 1 && captures === 1, `gate G: past the window a fast route keeps the per-process claim and is served and captured (${f.status}, runs ${runs}, captures ${captures})`);
    if (overlap === undefined) delete process.env.DEPLOY_OVERLAP_SECONDS; else process.env.DEPLOY_OVERLAP_SECONDS = overlap;
  } finally { __setTestClient(null); s.close(); }
}

// H) one payment token, many challenges: the token is claimed before the
// handler. Ten credentials at once that carry one token run ONE handler and
// make ONE capture; the claim lasts only while a run is in flight, so after
// a capture the token pays again under a fresh challenge, while the captured
// credential itself is refused as a replay; a run that fails (or whose
// capture fails) releases the token, and the same token then runs once; two
// tokens run independently. The real validate reads the token.
{
  let seq = 0;
  const tokenCred = (spt) => {
    const challenge = Challenge.fromMethod(testMethod, {
      realm: REALM, expires: new Date(Date.now() + 60_000 + (seq++)),
      request: { amount: "0.50", currency: "usd", decimals: 2, networkId: PROFILE, paymentMethodTypes: ["card"] },
      secretKey: SECRET,
    });
    return Credential.serialize({ challenge, payload: { spt } });
  };
  const runs = new Map(), captures = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  let failNext = 0, declineNext = 0;
  const app = express();
  app.use(createStripeGate({ ...GATE, replayGuard: createReplayGuard(),
    settle: async (auth) => {
      const spt = Credential.deserialize(auth).payload.spt;
      await new Promise((r) => setTimeout(r, 50));
      if (declineNext > 0) { declineNext--; return { ok: false, error: "declined", reason: "declined" }; }
      bump(captures, spt);
      return { ok: true, receipt: { method: "stripe", status: "success", reference: `pi_${spt}_${captures.get(spt)}`, timestamp: new Date().toISOString() } };
    } }));
  app.post("/paid", (req, res) => {
    const spt = Credential.deserialize(req.headers.authorization).payload.spt;
    bump(runs, spt);
    if (failNext > 0) { failNext--; return res.status(502).json({ error: "upstream failed" }); }
    setTimeout(() => res.status(200).json({ ok: true }), 150);
  });
  const { s, url } = await listen(app);
  const post = (auth) => fetch(`${url}/paid`, { method: "POST", headers: { Authorization: auth } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const w0 = console.warn; console.warn = () => {};
  try {
    const tenCreds = Array.from({ length: 10 }, () => tokenCred("spt_burst"));
    const ten = await Promise.all(tenCreds.map(post));
    const ok200 = ten.filter((r) => r.status === 200).length;
    const refused = ten.filter((r) => r.status === 402 && r.body?.details?.reason === "token-inflight" && r.body?.details?.charged === false).length;
    ok(runs.get("spt_burst") === 1 && captures.get("spt_burst") === 1 && ok200 === 1 && refused === 9, `gate H: ten credentials at once carrying one token ran ONE handler and made ONE capture; nine refused 402 before the handler, uncharged (runs ${runs.get("spt_burst")}, captures ${captures.get("spt_burst")}, ${ok200} x 200, ${refused} refused)`);
    const sb = () => `runs ${runs.get("spt_burst")}, captures ${captures.get("spt_burst")}`;
    const after = await post(tokenCred("spt_burst"));
    ok(after.status === 200 && runs.get("spt_burst") === 2 && captures.get("spt_burst") === 2, `gate H: after the capture the same token pays again under a fresh challenge, run and captured once (${after.status}, ${sb()})`);
    const winner = tenCreds[ten.findIndex((r) => r.status === 200)];
    const replayed = await post(winner);
    ok(replayed.status === 402 && /already used or is in flight/.test(replayed.body?.detail || "") && runs.get("spt_burst") === 2 && captures.get("spt_burst") === 2, `gate H: the captured credential sent again is refused as a replay before the handler, not charged (${replayed.status}, ${sb()})`);
    // A credential refused for its token left its own challenge unclaimed:
    // sent again once the token is free, it runs and is captured once.
    const loser = tenCreds[ten.findIndex((r) => r.body?.details?.reason === "token-inflight")];
    const again = await post(loser);
    ok(again.status === 200 && runs.get("spt_burst") === 3 && captures.get("spt_burst") === 3, `gate H: a credential refused for its token kept its challenge unclaimed and pays once the token is free (${again.status}, ${again.body?.details?.reason || String(again.body?.detail || "").slice(0, 60)}, ${sb()})`);

    failNext = 1;
    const failedCred = tokenCred("spt_retry");
    const f1 = await post(failedCred);
    ok(f1.status === 502 && runs.get("spt_retry") === 1 && !captures.get("spt_retry"), `gate H: a failed run is not captured (${f1.status})`);
    const f2 = await post(failedCred);
    ok(f2.status === 200 && runs.get("spt_retry") === 2 && captures.get("spt_retry") === 1, `gate H: after a failed run the same token (and credential) runs once more and is captured once (${f2.status}, runs ${runs.get("spt_retry")}, captures ${captures.get("spt_retry")})`);

    declineNext = 1;
    const declinedCred = tokenCred("spt_decline");
    const d1 = await post(declinedCred);
    const d2 = await post(tokenCred("spt_decline"));
    ok(d1.status === 402 && d2.status === 200 && runs.get("spt_decline") === 2 && captures.get("spt_decline") === 1, `gate H: a capture that fails releases the token; the next credential with it runs and is captured (${d1.status}, ${d2.status})`);
    // The credential whose capture failed stays spent: sent again it is
    // refused before the handler, so the handler never reruns unpaid.
    const d3 = await post(declinedCred);
    ok(d3.status === 402 && /already used or is in flight/.test(d3.body?.detail || "") && runs.get("spt_decline") === 2 && captures.get("spt_decline") === 1, `gate H: the credential whose capture failed, sent again, is refused before the handler, nothing captured (${d3.status}, runs ${runs.get("spt_decline")}, captures ${captures.get("spt_decline")})`);
    ok(/Nothing was charged/.test(d1.body?.detail || ""), `gate H: the failed capture tells the buyer nothing was charged (${String(d1.body?.detail || "").slice(0, 120)})`);

    const two = await Promise.all([post(tokenCred("spt_a")), post(tokenCred("spt_b"))]);
    ok(two.every((r) => r.status === 200) && runs.get("spt_a") === 1 && runs.get("spt_b") === 1 && captures.get("spt_a") === 1 && captures.get("spt_b") === 1, `gate H: two tokens at once run independently (${two.map((r) => r.status)})`);
  } finally { console.warn = w0; s.close(); }
}

// H2) the token claim spans the capture, and a hang-up frees it.
//   - A slow capture: one request runs, and nine more carrying the same token
//     arrive while its capture is still under way: still one run and one
//     capture, the nine refused before the handler.
//   - A buyer gone before the answer, holding a forgiveness ticket: nothing is
//     captured, and the same token under a fresh challenge then runs and is
//     captured once.
{
  const { createHangupSettlementHook, clientGoneBeforeFirstByte } = await import("../src/hangup-settlement.js");
  const { reserveHangupForgiveness, settleHangupTicket, _resetHangupForgiveness } = await import("../src/hangup-forgiveness.js");
  const savedKeyBudget = process.env.HANGUP_FORGIVE_KEY_USD;
  _resetHangupForgiveness();
  process.env.HANGUP_FORGIVE_KEY_USD = "1";
  let seq = 0;
  const tokenCred = (spt) => Credential.serialize({ challenge: Challenge.fromMethod(testMethod, { realm: REALM, expires: new Date(Date.now() + 60_000 + (seq++)), request: { amount: "0.50", currency: "usd", decimals: 2, networkId: PROFILE, paymentMethodTypes: ["card"] }, secretKey: SECRET }), payload: { spt } });
  const runs = new Map(), captures = new Map();
  const bump = (m, k) => m.set(k, (m.get(k) || 0) + 1);
  let captureMs = 0, capturing = 0;
  const app = express();
  app.use(createHangupSettlementHook({ onUndelivered: () => {} }));
  app.use(createStripeGate({ ...GATE, replayGuard: createReplayGuard(),
    settle: async (auth) => {
      const spt = Credential.deserialize(auth).payload.spt;
      capturing++;
      await new Promise((r) => setTimeout(r, captureMs));
      capturing--;
      bump(captures, spt);
      return { ok: true, receipt: { method: "stripe", status: "success", reference: `pi_${spt}_${captures.get(spt)}`, timestamp: new Date().toISOString() } };
    } }));
  app.post("/paid", (req, res) => {
    const spt = Credential.deserialize(req.headers.authorization).payload.spt;
    bump(runs, spt);
    if (req.headers["x-grant"] === "1") reserveHangupForgiveness(req, { keys: ["ip:stripe-h2"], priceUsd: 0.5 });
    res.once("close", () => settleHangupTicket(req, { abandoned: clientGoneBeforeFirstByte(req) }));
    setTimeout(() => res.status(200).json({ ok: true }), req.headers["x-slow"] === "1" ? 400 : 20);
  });
  const { s, url } = await listen(app);
  const post = (auth, headers = {}, signal) => fetch(`${url}/paid`, { method: "POST", headers: { Authorization: auth, ...headers }, signal }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
  const w0 = console.warn; console.warn = () => {};
  try {
    captureMs = 600;
    const first = post(tokenCred("spt_slow"));
    await waitUntil(() => capturing !== 0, { stepMs: 10 });
    const midCapture = capturing === 1;
    const nine = await Promise.all(Array.from({ length: 9 }, () => post(tokenCred("spt_slow"))));
    const one = await first;
    captureMs = 0;
    const refused = nine.filter((r) => r.status === 402 && r.body?.details?.reason === "token-inflight").length;
    ok(midCapture && one.status === 200 && runs.get("spt_slow") === 1 && captures.get("spt_slow") === 1 && refused === 9, `gate H2: nine requests with the token arriving during a slow capture: still ONE run and ONE capture, nine refused before the handler (runs ${runs.get("spt_slow")}, captures ${captures.get("spt_slow")}, ${refused} refused)`);

    await post(tokenCred("spt_gone"), { "x-grant": "1", "x-slow": "1" }, AbortSignal.timeout(100)).catch(() => null);
    await new Promise((r) => setTimeout(r, 700));
    ok(runs.get("spt_gone") === 1 && !captures.get("spt_gone"), `gate H2: a buyer gone before the answer, with a forgiveness ticket, is not captured (runs ${runs.get("spt_gone")}, captures ${captures.get("spt_gone") || 0})`);
    const after = await post(tokenCred("spt_gone"));
    ok(after.status === 200 && runs.get("spt_gone") === 2 && captures.get("spt_gone") === 1, `gate H2: after the hang-up the same token under a fresh challenge runs and is captured once (${after.status}, ${after.body?.details?.reason || "-"}, runs ${runs.get("spt_gone")}, captures ${captures.get("spt_gone") || 0})`);
  } finally {
    console.warn = w0; s.close(); _resetHangupForgiveness();
    if (savedKeyBudget === undefined) delete process.env.HANGUP_FORGIVE_KEY_USD; else process.env.HANGUP_FORGIVE_KEY_USD = savedKeyBudget;
  }
}

// ---- J) the REAL capture against a stub Stripe: what each failure class does ----
// The gate tests above inject `settle`; here settleStripeCredential itself runs
// (mppx's stripe method over a stub client), so the classes are read from what
// Stripe did, not from a stubbed verdict:
//   - a decline (Stripe answered 402): definitive, "Nothing was charged";
//   - no answer after Stripe made the charge: the second send under the same
//     idempotency key reads it back, and the buyer is served and the sale stands;
//   - no answer and nothing made: the second send makes the charge once;
//   - no answer twice, or a 500 (Stripe repeats a stored 500 for the key): the
//     outcome is not known, the buyer is told so and the charge is booked.
{
  const tmp = await import("node:fs").then((fs) => fs.mkdtempSync(`${process.env.TMPDIR || "/tmp"}/a402-stripe-unconfirmed-`.replace("//", "/")));
  process.env.REFUND_DB_DIR = tmp;
  const { recordRefundOwed, refundAlarmStatus, listRefunds } = await import("../src/refund-ledger.js");
  const stripeErr = (message, type, statusCode) => Object.assign(new Error(message), { type, ...(statusCode ? { statusCode } : {}) });
  const noAnswer = () => stripeErr("Request aborted due to timeout being reached (80000ms)", "StripeConnectionError");
  // A Stripe that keeps its idempotency record: `plan(spt)` says, per send
  // number for a key, whether the request reaches Stripe and whether the
  // answer comes back.
  function stubStripe(plan) {
    const intents = new Map(); // idempotency key -> the PaymentIntent Stripe made
    const sends = [];
    let seq = 0;
    return {
      sends, intents,
      paymentIntents: { create: async (params, options) => {
        const key = options?.idempotencyKey;
        const n = sends.filter((x) => x.key === key).length + 1;
        sends.push({ key, params: JSON.stringify(params), options });
        const step = plan(params.shared_payment_granted_token, n) || {};
        if (step.error && !step.arrives) throw step.error;
        const had = intents.get(key);
        const pi = had || { id: `pi_stub_${++seq}`, status: step.status || "succeeded" };
        if (!had) intents.set(key, pi);
        if (step.error) throw step.error; // it arrived, the answer was lost
        return { ...pi, lastResponse: { headers: had ? { "idempotent-replayed": "true" } : {} } };
      } },
    };
  }
  const plans = {
    spt_decline: () => ({ error: stripeErr("Your card was declined.", "StripeCardError", 402) }),
    spt_lost_answer: (n) => (n === 1 ? { arrives: true, error: noAnswer() } : {}),
    spt_never_arrived: (n) => (n === 1 ? { error: noAnswer() } : {}),
    spt_silent: () => ({ error: noAnswer() }),
    spt_500: () => ({ error: stripeErr("An unknown error occurred", "StripeAPIError", 500) }),
    spt_processing: () => ({ status: "processing" }),
    // The first send never arrives; the SECOND send's PaymentIntent is not succeeded.
    spt_second_processing: (n) => (n === 1 ? { error: noAnswer() } : { status: "processing" }),
    spt_second_requires_capture: (n) => (n === 1 ? { error: noAnswer() } : { status: "requires_capture" }),
    spt_second_requires_action: (n) => (n === 1 ? { error: noAnswer() } : { status: "requires_action" }),
    spt_ok: () => ({}),
  };
  const stripe = stubStripe((spt, n) => plans[spt]?.(n));
  let seq = 0;
  const tokenCred = (spt) => Credential.serialize({ challenge: Challenge.fromMethod(testMethod, { realm: REALM, expires: new Date(Date.now() + 60_000 + (seq++)), request: { amount: "0.50", currency: "usd", decimals: 2, networkId: PROFILE, paymentMethodTypes: ["card"] }, secretKey: SECRET }), payload: { type: "spt", spt } });
  const runs = new Map(), booked = [], finals = [];
  const app = express();
  app.use((req, res, next) => { res.on("finish", () => finals.push({ spt: (() => { try { return Credential.deserialize(req.headers.authorization).payload.spt; } catch { return null; } })(), status: res.statusCode, settled: req.stripeSettled === true })); next(); });
  app.use(createStripeGate({ ...GATE, replayGuard: createReplayGuard(),
    validate: async (auth) => ({ ok: true, validation: { spt: Credential.deserialize(auth).payload.spt } }),
    settle: (auth) => settleStripeCredential(auth, { client: stripe, resendTimeoutMs: 500 }),
    // What the server does with it (src/server.js onUnconfirmed): the row
    // builder is shared, the ledger is the real one.
    onUnconfirmed: (req, res, info) => { booked.push({ ...info, status: res.statusCode, headersSent: res.headersSent }); recordRefundOwed(unconfirmedCaptureDebt({ slug: "stub-route", priceUsd: 0.5, httpStatus: res.statusCode, requestId: `req-${booked.length}-abcdef`, ...info })); },
  }));
  app.post("/paid", (req, res) => { const spt = Credential.deserialize(req.headers.authorization).payload.spt; runs.set(spt, (runs.get(spt) || 0) + 1); res.status(200).json({ answer: spt }); });
  const { s, url } = await listen(app);
  const post = (auth) => fetch(`${url}/paid`, { method: "POST", headers: { Authorization: auth } }).then(async (r) => ({ status: r.status, receipt: r.headers.get("payment-receipt"), body: await r.json().catch(() => null) }));
  const sendsFor = (spt) => stripe.sends.filter((x) => x.key.endsWith(`_${spt}`));
  const w0 = console.warn, e0 = console.error, l0 = console.log; console.warn = () => {}; console.error = (...a) => { if (!/^\[mpp-stripe\]/.test(String(a[0]))) e0(...a); }; console.log = (...a) => { if (!/^\[mpp-stripe\]/.test(String(a[0]))) l0(...a); };
  try {
    // control: a clean capture is one send, served, with a receipt.
    const c = await post(tokenCred("spt_ok"));
    ok(c.status === 200 && !!c.receipt && sendsFor("spt_ok").length === 1 && sendsFor("spt_ok")[0].options.maxNetworkRetries === 0, `gate J: control: a clean capture is ONE send with no SDK retry, served with a receipt (${c.status}, sends ${sendsFor("spt_ok").length})`);

    // (i) a decline is definitive.
    const dc = tokenCred("spt_decline");
    const d = await post(dc);
    ok(d.status === 402 && /Nothing was charged/.test(d.body?.detail || "") && d.body?.details?.reason !== "capture-unconfirmed", `gate J(i): a decline answers 402 and says nothing was charged (${String(d.body?.detail).slice(0, 140)})`);
    ok(sendsFor("spt_decline").length === 1 && booked.length === 0 && stripe.intents.size === 1, `gate J(i): a decline is not sent again and books nothing (sends ${sendsFor("spt_decline").length}, booked ${booked.length})`);
    const d2 = await post(dc);
    ok(d2.status === 402 && /already used or is in flight/.test(d2.body?.detail || "") && runs.get("spt_decline") === 1, "gate J(i): the declined credential stays spent: sent again it is refused before the handler");

    // (ii) no answer after Stripe made the charge: read back, served, the sale stands.
    const la = await post(tokenCred("spt_lost_answer"));
    const laSends = sendsFor("spt_lost_answer");
    ok(la.status === 200 && la.body?.answer === "spt_lost_answer" && runs.get("spt_lost_answer") === 1, `gate J(ii): a capture whose answer was lost after Stripe charged is served the buffered answer (${la.status}, ${String(la.body?.detail || "").slice(0, 100)})`);
    ok(laSends.length === 2 && laSends[0].key === laSends[1].key && laSends[0].params === laSends[1].params && /^mpp_/.test(laSends[0].key), `gate J(ii): the second send repeats the same parameters under the same idempotency key (sends ${laSends.length})`);
    const laPi = [...stripe.intents.entries()].find(([k]) => k.endsWith("_spt_lost_answer"))?.[1]?.id;
    const laRef = la.receipt ? JSON.parse(Buffer.from(la.receipt, "base64url").toString("utf8")).reference : null;
    ok(!!laPi && laRef === laPi && finals.find((f) => f.spt === "spt_lost_answer")?.settled === true && booked.length === 0, `gate J(ii): the receipt names the one PaymentIntent Stripe made, the request is marked settled for the sale, nothing is booked as owed (${laRef} vs ${laPi})`);

    // (iii-a) no answer and nothing made: the second send makes the charge, once.
    const na = await post(tokenCred("spt_never_arrived"));
    ok(na.status === 200 && !!na.receipt && sendsFor("spt_never_arrived").length === 2 && [...stripe.intents.keys()].filter((k) => k.endsWith("_spt_never_arrived")).length === 1 && booked.length === 0, `gate J(iii): a send that never reached Stripe is sent once more, charged once and served (${na.status}, sends ${sendsFor("spt_never_arrived").length})`);

    // (iii-b) no answer twice, nothing made: not known.
    const sc = tokenCred("spt_silent");
    const si = await post(sc);
    ok(si.status === 402 && si.body?.detail === STRIPE_UNCONFIRMED_TEXT && !/nothing was charged/i.test(si.body?.detail || "") && si.body?.details?.reason === "capture-unconfirmed" && si.body?.details?.charged === "unconfirmed", `gate J(iii): no answer from Stripe on either send answers 402 without claiming nothing was charged (${String(si.body?.detail).slice(0, 140)})`);
    ok(/not confirmed/.test(STRIPE_UNCONFIRMED_TEXT) && /recorded/.test(STRIPE_UNCONFIRMED_TEXT) && /refunded/.test(STRIPE_UNCONFIRMED_TEXT) && /fresh challenge/.test(STRIPE_UNCONFIRMED_TEXT), "gate J(iii): the text says the charge is not confirmed, that it is recorded, and what happens next");
    const siChallenge = Credential.deserialize(sc).challenge.id;
    ok(sendsFor("spt_silent").length === 2 && booked.length === 1 && booked[0].reference === null && booked[0].challengeId === siChallenge && booked[0].status === 402 && booked[0].headersSent === true && !si.receipt, `gate J(iii): it is booked once, after the 402 was written, keyed to the challenge (booked ${booked.length}, sends ${sendsFor("spt_silent").length})`);
    ok(finals.find((f) => f.spt === "spt_silent")?.settled === false, "gate J(iii): an unconfirmed capture is never marked settled (no sale is booked)");
    const si2 = await post(sc);
    ok(si2.status === 402 && /already used or is in flight/.test(si2.body?.detail || "") && runs.get("spt_silent") === 1 && sendsFor("spt_silent").length === 2 && booked.length === 1, "gate J(iii): the unconfirmed credential stays spent: sent again it is refused before the handler, not sent to Stripe, not booked twice");

    // (iv) a 500, repeated from Stripe's record on the second send: not known.
    const f5 = await post(tokenCred("spt_500"));
    ok(f5.status === 402 && f5.body?.detail === STRIPE_UNCONFIRMED_TEXT && sendsFor("spt_500").length === 2 && booked.length === 2, `gate J(iv): a 500 from Stripe is not read as a decline: 402 with the unconfirmed text, booked (${f5.status}, booked ${booked.length})`);

    // a PaymentIntent Stripe is still processing: not known, and named.
    const pr = await post(tokenCred("spt_processing"));
    ok(pr.status === 402 && pr.body?.detail === STRIPE_UNCONFIRMED_TEXT && booked.length === 3 && /^pi_stub_/.test(booked[2].reference || "") && sendsFor("spt_processing").length === 1, `gate J: a PaymentIntent still processing is unconfirmed and booked under its id (${booked[2]?.reference})`);

    // A second send that returns a PaymentIntent is served ONLY when it succeeded.
    for (const [spt, n] of [["spt_second_processing", 4], ["spt_second_requires_capture", 5]]) {
      const r = await post(tokenCred(spt));
      ok(r.status === 402 && r.body?.detail === STRIPE_UNCONFIRMED_TEXT && !r.receipt && r.body?.answer === undefined && sendsFor(spt).length === 2 && booked.length === n && /^pi_stub_/.test(booked[n - 1]?.reference || "") && finals.find((f) => f.spt === spt)?.settled === false, `gate J: a second send whose PaymentIntent is ${spt.replace("spt_second_", "")} is not served: unconfirmed 402, booked under its id, never marked settled (${r.status}, booked ${booked.length})`);
    }
    {
      const r = await post(tokenCred("spt_second_requires_action"));
      ok(r.status === 402 && /Nothing was charged/.test(r.body?.detail || "") && r.body?.details?.reason !== "capture-unconfirmed" && !r.receipt && r.body?.answer === undefined && sendsFor("spt_second_requires_action").length === 2 && booked.length === 5 && finals.find((f) => f.spt === "spt_second_requires_action")?.settled === false, `gate J: a second send whose PaymentIntent requires action is definitive: not served, nothing charged, no row (${r.status}, booked ${booked.length})`);
    }

    // the ledger: each unconfirmed capture is a card debt the owed word reads.
    const rows = listRefunds({ status: "owed" }).filter((r) => r.slug === "stub-route");
    ok(rows.length === 5 && rows.every((r) => r.network === "stripe" && r.wire === "mpp-stripe" && r.httpStatus === 402 && r.priceUsd === 0.5 && /unconfirmed/.test(r.note || "")), `gate J: five unconfirmed captures are five owed card rows in the refund ledger (${rows.length})`);
    ok(rows.some((r) => r.evidence === booked[2].reference) && rows.some((r) => (r.note || "").includes(`mpp_challenge_id=${siChallenge}`)), "gate J: a row is keyed on the PaymentIntent when Stripe named one, and its note names the challenge id otherwise");
    ok(refundAlarmStatus({ noticeMinutes: 0 }).status === "owed", "gate J: the refund alarm (the refundsOwed word) reads owed");
  } finally { console.warn = w0; console.error = e0; console.log = l0; s.close(); }

  // settleStripeCredential's verdicts read directly.
  const direct = async (plan) => settleStripeCredential(tokenCred("spt_direct"), { client: stubStripe(plan), resendTimeoutMs: 200 });
  const expired = await settleStripeCredential(Credential.serialize({ challenge: Challenge.fromMethod(testMethod, { realm: REALM, expires: new Date(Date.now() - 1000), request: { amount: "0.50", currency: "usd", decimals: 2, networkId: PROFILE, paymentMethodTypes: ["card"] }, secretKey: SECRET }), payload: { type: "spt", spt: "spt_direct" } }), { client: stubStripe(() => ({})) });
  ok(expired.ok === false && expired.unconfirmed !== true, "settle: a credential refused before anything is sent to Stripe is definitive");
  const invalid = await direct(() => ({ error: stripeErr("No such token", "StripeInvalidRequestError", 400) }));
  ok(invalid.ok === false && invalid.unconfirmed !== true, "settle: a 400 request error from Stripe is definitive");
  const busy = await direct(() => ({ error: stripeErr("idempotency key in use", "StripeIdempotencyError", 409) }));
  ok(busy.ok === false && busy.unconfirmed === true, "settle: a 409 (the key is still being processed) is not an answer about the charge");
  const odd = await direct(() => ({ error: new TypeError("socket hang up") }));
  ok(odd.ok === false && odd.unconfirmed === true, "settle: an unclassified failure is unconfirmed, never a decline");
  const lateDecline = await direct((spt, n) => (n === 1 ? { error: noAnswer() } : { error: stripeErr("Your card was declined.", "StripeCardError", 402) }));
  ok(lateDecline.ok === false && lateDecline.unconfirmed !== true, "settle: a decline read on the second send is definitive");
  const action = await direct(() => ({ status: "requires_action" }));
  ok(action.ok === false && action.unconfirmed !== true, "settle: a PaymentIntent that requires action took no money: definitive");
  // A first send answered from Stripe's record belongs to an earlier request
  // with this credential: never served a second time, and, because what the
  // earlier request took is not known here, not confirmed: named by its
  // PaymentIntent, so the row it books is read back (section K).
  {
    const st = stubStripe(() => ({}));
    const cred = tokenCred("spt_twice");
    const one = await settleStripeCredential(cred, { client: st });
    const two = await settleStripeCredential(cred, { client: st });
    const piId = [...st.intents.values()][0]?.id;
    ok(one.ok === true && two.ok === false && two.unconfirmed === true && two.replayed === true && two.reference === piId && st.sends.length === 2 && st.intents.size === 1, `settle: a credential captured by an earlier request is not served again and is unconfirmed under that PaymentIntent, never "nothing charged" (${JSON.stringify({ ok: two.ok, unconfirmed: two.unconfirmed, reference: two.reference })})`);
    // A replayed PaymentIntent that took no money stays definitive.
    const st2 = stubStripe(() => ({ status: "canceled" }));
    const cred2 = tokenCred("spt_twice_canceled");
    await settleStripeCredential(cred2, { client: st2 });
    const again = await settleStripeCredential(cred2, { client: st2 });
    ok(again.ok === false && again.unconfirmed !== true, "settle: a replayed PaymentIntent that took no money is definitive");
  }
  // mppx keeps its own record of charges in the method it is given, and refuses
  // a credential it has seen with nothing sent: each capture gets a new method.
  {
    const { readFileSync } = await import("node:fs");
    ok(/Method\.broadcastCredential\(\[methodOver\(client \|\| captureClient\(\)\)\], canonicalCredential\(authorizationHeader\) \|\| authorizationHeader\)/.test(readFileSync(new URL("../src/mpp-stripe.js", import.meta.url), "utf8")), "settle: every capture goes through a method of its own, so Stripe's record alone says what an earlier request took");
  }
  // The capture's own bounds: the first send waits STRIPE_CAPTURE_TIMEOUT_MS
  // (not the SDK's 80 s), the second STRIPE_RESEND_TIMEOUT_MS; together they
  // hold the buffered answer at most 30 s.
  {
    const st = stubStripe((spt, n) => (n === 1 ? { error: noAnswer() } : {}));
    const r = await settleStripeCredential(tokenCred("spt_bounds"), { client: st });
    ok(r.ok === true && st.sends.length === 2 && st.sends[0].options.timeout === STRIPE_CAPTURE_TIMEOUT_MS && st.sends[1].options.timeout === STRIPE_RESEND_TIMEOUT_MS && st.sends[0].options.maxNetworkRetries === 0, `settle: the first send carries its own timeout (${st.sends[0].options.timeout}) and the second its own (${st.sends[1].options.timeout})`);
    ok(STRIPE_CAPTURE_TIMEOUT_MS + STRIPE_RESEND_TIMEOUT_MS <= 30_000, `settle: a capture holds the answer at most 30 s (${STRIPE_CAPTURE_TIMEOUT_MS + STRIPE_RESEND_TIMEOUT_MS} ms)`);
  }
  // Stripe's error text on a 409 names the idempotency key, which carries the
  // payment token: neither reaches the operator log.
  {
    const cred = tokenCred("spt_secretish_token");
    const chId = Credential.deserialize(cred).challenge.id;
    const key = `mpp_${chId}_spt_secretish_token`;
    const conflict = await settleStripeCredential(cred, { client: stubStripe(() => ({ error: stripeErr(`Keys for idempotent requests can only be used with the same parameters they were first used with. Try using a key other than '${key}' if you meant to execute a different request.`, "StripeIdempotencyError", 409) })), resendTimeoutMs: 200 });
    ok(conflict.unconfirmed === true && !conflict.error.includes("spt_secretish_token") && !conflict.error.includes(key) && /idempotency key/.test(conflict.error) && /same parameters/.test(conflict.error), `settle: a 409's text keeps its words and drops the key and the token (${conflict.error.slice(0, 160)})`);
    ok(scrubStripeErrorText("x spt_abc123 y mpp_q-w_spt_abc123 z") === "x [payment token] y [idempotency key] z", "settle: the scrub replaces a bare token and a whole key");
  }
  // At the gate: the same credential presented again after its claim was lost
  // (another container, an expired claim) runs, and its capture is answered
  // from the earlier request's record: the buyer is told the charge is not
  // confirmed and the PaymentIntent is booked for review.
  {
    const st = stubStripe(() => ({}));
    const bookedR = [];
    const mk = () => {
      const app = express();
      app.use(createStripeGate({ ...GATE, replayGuard: createReplayGuard(),
        validate: async (auth) => ({ ok: true, validation: { spt: Credential.deserialize(auth).payload.spt } }),
        settle: (auth) => settleStripeCredential(auth, { client: st, resendTimeoutMs: 200 }),
        onUnconfirmed: (req, res, info) => { bookedR.push(info); },
      }));
      app.post("/paid", (req, res) => res.status(200).json({ answer: "served" }));
      return app;
    };
    const one = await listen(mk()), two = await listen(mk());
    const cred = tokenCred("spt_lost_claim");
    const e0 = console.error, w0 = console.warn, l0 = console.log; console.error = () => {}; console.warn = () => {}; console.log = () => {};
    let first, second;
    try {
      first = await fetch(`${one.url}/paid`, { method: "POST", headers: { Authorization: cred } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
      second = await fetch(`${two.url}/paid`, { method: "POST", headers: { Authorization: cred } }).then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));
    } finally { console.error = e0; console.warn = w0; console.log = l0; one.s.close(); two.s.close(); }
    {
      const piId = [...st.intents.values()][0]?.id;
      ok(first.status === 200 && second.status === 402 && second.body?.detail === STRIPE_UNCONFIRMED_TEXT && second.body?.details?.charged === "unconfirmed" && second.body?.answer === undefined, `gate: a capture answered from an earlier request's record says the charge is not confirmed, never that nothing was charged, and serves nothing (${second.status}, ${String(second.body?.detail).slice(0, 80)})`);
      ok(bookedR.length === 1 && bookedR[0].reference === piId, `gate: it is booked for review under that PaymentIntent (${bookedR[0]?.reference} vs ${piId})`);
    }
  }
}

// ---- K) the read-back of unconfirmed card rows (src/stripe-unconfirmed-readback.js) ----
// A stub Stripe answers retrieve and search; the rows are real refund-ledger
// rows booked by unconfirmedCaptureDebt.
{
  const { createUnconfirmedCardReadback, isUnconfirmedCardRow, UNCONFIRMED_READBACK_LEASE, UNCONFIRMED_READBACK_MAX_PER_PASS } = await import("../src/stripe-unconfirmed-readback.js");
  const { recordRefundOwed, listRefunds, markRefundVoid, renoteOwedRefund, refundByEvidence } = await import("../src/refund-ledger.js");
  const book = (o) => recordRefundOwed(unconfirmedCaptureDebt({ slug: "readback-route", priceUsd: 0.5, requestId: `rb-${o.tag}-123456`, reference: o.reference || null, challengeId: o.challengeId || null }));
  const pis = new Map([
    ["pi_rb_charged", { id: "pi_rb_charged", status: "succeeded" }],
    ["pi_rb_served", { id: "pi_rb_served", status: "succeeded" }],
    ["pi_rb_canceled", { id: "pi_rb_canceled", status: "canceled" }],
    ["pi_rb_failed", { id: "pi_rb_failed", status: "requires_payment_method" }],
    ["pi_rb_processing", { id: "pi_rb_processing", status: "processing" }],
    ["pi_rb_capture", { id: "pi_rb_capture", status: "requires_capture" }],
    ["pi_rb_bychallenge", { id: "pi_rb_bychallenge", status: "succeeded", metadata: { mpp_challenge_id: "chRBfound" } }],
  ]);
  const calls = [];
  const client = { paymentIntents: {
    retrieve: async (id, params, options) => { calls.push({ op: "retrieve", id, options }); if (id === "pi_rb_down") throw new Error("socket hang up"); const pi = pis.get(id); if (!pi) throw Object.assign(new Error("No such payment_intent"), { statusCode: 404 }); return pi; },
    search: async ({ query }, options) => { calls.push({ op: "search", query, options }); const id = /'([^']*)'$/.exec(query)?.[1]; return { data: [...pis.values()].filter((p) => p.metadata?.mpp_challenge_id === id) }; },
  } };
  for (const ref of ["pi_rb_charged", "pi_rb_served", "pi_rb_canceled", "pi_rb_failed", "pi_rb_processing", "pi_rb_capture", "pi_rb_down"]) book({ tag: ref, reference: ref, challengeId: "chX" });
  book({ tag: "bych", challengeId: "chRBfound" });
  book({ tag: "absent", challengeId: "chRBabsent" });
  const ours = () => listRefunds({ status: "all", limit: 1000 }).filter((r) => r.slug === "readback-route");
  const NOW = Date.now();
  const rb = (clock, extra = {}) => createUnconfirmedCardReadback({ client, now: () => clock, log: () => {},
    listOwed: () => listRefunds({ status: "owed", limit: 1000 }).filter((r) => r.slug === "readback-route"),
    voidRow: (row, note) => markRefundVoid(row.id, note),
    renoteRow: (row, from, to) => renoteOwedRefund(row.evidence, from, to),
    saleStands: async (pi) => pi === "pi_rb_served", ...extra });
  ok(ours().length === 9 && ours().every(isUnconfirmedCardRow), `readback: nine unconfirmed card rows are booked (${ours().length})`);
  // A row younger than the minimum age is not read yet.
  const young = await rb(NOW).pass();
  ok(young.checked === 0 && calls.length === 0, `readback: a row just booked is not read before Stripe can finish (${young.checked})`);
  // Ten minutes on: each row is read once; the absent challenge is still young for "nothing was made".
  const p1 = await rb(NOW + 10 * 60_000).pass();
  const by = (ev) => refundByEvidence(ev);
  ok(p1.checked === 9 && calls.every((c) => c.options?.timeout > 0 && c.options.maxNetworkRetries === 0) && !calls.some((c) => /create|cancel|capture|refund/.test(c.op)), `readback: every row is read once, each read bounded, read-only on Stripe (${p1.checked}, ${calls.map((c) => c.op).join(",")})`);
  ok(by("pi_rb_charged").status === "owed" && /confirmed charged/.test(by("pi_rb_charged").note) && !isUnconfirmedCardRow(by("pi_rb_charged")), `readback: succeeded with no sale stays owed for the refund, noted as confirmed charged (${by("pi_rb_charged").note})`);
  ok(by("pi_rb_served").status === "void" && /booked as a sale/.test(by("pi_rb_served").note), "readback: succeeded and booked as a sale under that PaymentIntent (the earlier request was served) is voided");
  ok(by("pi_rb_canceled").status === "void" && by("pi_rb_failed").status === "void", "readback: canceled and failed PaymentIntents are voided");
  ok(by("pi_rb_processing").status === "owed" && isUnconfirmedCardRow(by("pi_rb_processing")) && by("pi_rb_capture").status === "owed" && isUnconfirmedCardRow(by("pi_rb_capture")) && by("pi_rb_down").status === "owed" && isUnconfirmedCardRow(by("pi_rb_down")), "readback: processing, requires_capture and a failed read stay unconfirmed for the next pass");
  const bych = ours().find((r) => r.evidence.includes("|rb-bych-"));
  ok(bych && bych.status === "owed" && /pi_rb_bychallenge/.test(bych.note), `readback: a row keyed on the request is found by its challenge id and confirmed under the PaymentIntent it names (${bych?.note})`);
  const absent = ours().find((r) => r.evidence.includes("|rb-absent-"));
  ok(absent.status === "owed" && isUnconfirmedCardRow(absent), "readback: a challenge no PaymentIntent carries is not voided inside the first hour");
  ok(p1.voided === 3 && p1.charged === 2 && p1.failed === 1 && p1.unknown === 3, `readback: the pass counts what it did (${JSON.stringify(p1)})`);
  // Past the hour, nothing found means nothing was made.
  const p2 = await rb(NOW + 2 * 60 * 60_000).pass();
  ok(ours().find((r) => r.evidence.includes("|rb-absent-")).status === "void" && /mpp_challenge_id=chRBabsent/.test(ours().find((r) => r.evidence.includes("|rb-absent-")).note) && p2.checked === 4, `readback: past the hour, a challenge no PaymentIntent carries is voided; only the four still unknown are read again (${p2.checked})`);
  // Bounded per pass, and the rows read longest ago go first.
  for (let i = 0; i < UNCONFIRMED_READBACK_MAX_PER_PASS + 5; i++) { pis.set(`pi_rb_many_${i}`, { id: `pi_rb_many_${i}`, status: "processing" }); book({ tag: `many${i}`, reference: `pi_rb_many_${i}`, challengeId: "chX" }); }
  const r3 = rb(NOW + 3 * 60 * 60_000);
  const a3 = await r3.pass(), b3 = await r3.pass();
  ok(a3.checked === UNCONFIRMED_READBACK_MAX_PER_PASS && b3.checked === UNCONFIRMED_READBACK_MAX_PER_PASS, `readback: a pass reads at most ${UNCONFIRMED_READBACK_MAX_PER_PASS} rows (${a3.checked}, ${b3.checked})`);
  const readTwice = [...r3._lastReadAt.keys()].length, dueRows = ours().filter(isUnconfirmedCardRow).length;
  ok(dueRows > UNCONFIRMED_READBACK_MAX_PER_PASS && readTwice === dueRows, `readback: the second pass reads first the rows the first did not (${readTwice} of ${dueRows} read across two passes)`);
  // The server starts it under its lease, with the ledger's own guarded changes.
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  const mod = readFileSync(new URL("../src/stripe-unconfirmed-readback.js", import.meta.url), "utf8");
  ok(/startUnconfirmedCardReadback\(createUnconfirmedCardReadback\(/.test(server) && /markRefundVoid\(row\.id, note\)/.test(server) && /renoteOwedRefund\(row\.evidence, from, to\)/.test(server) && /leased\(UNCONFIRMED_READBACK_LEASE/.test(mod) && UNCONFIRMED_READBACK_LEASE === "stripe-unconfirmed-readback", "readback: the server starts the pass, leased, over the ledger's guarded void and renote");
}


// ---- wiring pin: server.js MUST bypass the x402 paywall for a validated
// stripe request, exactly like req.tempoSettling. Without it a real card
// payment is 402'd by the paywall and never served (the gate here runs with
// no paywall in front, so it cannot catch this — hence a source scan). Caught
// by the 2026-08-20 security review. ----
{
  const { readFileSync } = await import("node:fs");
  const src = serverSource();
  // Own-property checks since 2026-09-24 (a polluted prototype made every request look settled).
  ok(/ownTrue\(req, "tempoSettling"\)\s*\|\|\s*ownTrue\(req, "stripeSettling"\)/.test(src), "wiring: server.js bypasses the x402 paywall for an own req.stripeSettling (like req.tempoSettling)");
}

// ---- the REAL pre-handler validate, unstubbed (2026-08-26 live finding) ----
// mppx's stripe/charge method has no non-mutating `validate`: its only step is
// `verify`, which creates the PaymentIntent. The gate used to call
// Method.validateCredential, which throws for such methods, so EVERY card
// credential was refused before the handler - unseen here because the gate
// tests inject validate stubs. Pin the vendor fact and the fixed behaviour.
{
  let vendorThrew = "";
  try { await Method.validateCredential([testMethod], credFor({ spt: "spt_live_abc" })); } catch (e) { vendorThrew = String(e?.message || e); }
  ok(/non-mutating credential validation/.test(vendorThrew), "vendor: mppx Method.validateCredential refuses stripe/charge (no validate step) - the gate must not call it");
  const good = await validateStripeCredential(credFor({ spt: "spt_live_abc" }));
  ok(good.ok === true && good.validation?.spt === "spt_live_abc", "validate: a well-formed unexpired credential carrying an SPT passes WITHOUT touching Stripe");
  const expiredCh = Challenge.fromMethod(testMethod, { realm: REALM, expires: new Date(Date.now() - 1000), request: { amount: "0.50", currency: "usd", decimals: 2, networkId: PROFILE, paymentMethodTypes: ["card"] }, secretKey: SECRET });
  const expired = await validateStripeCredential(Credential.serialize({ challenge: expiredCh, payload: { spt: "spt_live_abc" } }));
  ok(expired.ok === false && /expired/i.test(expired.error), "validate: an expired challenge is refused");
  const noSpt = await validateStripeCredential(credFor({ spt: "" }));
  ok(noSpt.ok === false && /Shared Payment Token/.test(noSpt.reason), "validate: a credential without an SPT id is refused");
  const junk = await validateStripeCredential("Payment not-a-credential");
  ok(junk.ok === false, "validate: an undecodable credential is refused, never thrown");
}

// ---- the payment token is checked with Stripe BEFORE the handler runs ----
// A string that merely looks like a token used to run the paid handler (and
// spend upstream) before the capture failed.
{
  let paidAs = null, settleCalled = false;
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: { spt: "spt_fake" } }), checkToken: async () => ({ ok: false, reason: "Stripe does not know this payment token" }), settle: async () => { settleCalled = true; return { ok: true, receipt: {} }; } }));
  // Stands in for the paywall after the gate: it serves only a request the gate accepted as card-paid.
  app.post("/paid", (req, res) => { paidAs = req.mppStripeCredential === true || req.stripeSettling === true; res.status(paidAs ? 200 : 402).json({}); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(paidAs === false && !settleCalled && res.status === 402, `token check: an unknown token is never accepted as card payment (status ${res.status}, accepted ${paidAs})`);
  s.close();
}
{
  let handlerRan = false;
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: { spt: "spt_x" } }), checkToken: async () => ({ ok: false, unavailable: true, reason: "Stripe could not be reached" }) }));
  app.post("/paid", (req, res) => { handlerRan = true; res.status(200).json({ result: "ok" }); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(!handlerRan && res.status >= 400, `token check: no answer from Stripe fails closed (status ${res.status})`);
  s.close();
}
{
  const NOW = Date.parse("2026-10-19T12:00:00Z");
  const tokenRes = (body, status = 200) => async (url, init) => { seen.url = url; seen.init = init; return new Response(JSON.stringify(body), { status }); };
  const seen = {};
  const good = { id: "spt_1", deactivated_at: null, deactivated_reason: null, usage_limits: { currency: "usd", expires_at: NOW / 1000 + 3600, max_amount: 1000 }, usage_details: { amount_captured: { value: 200, currency: "usd" } } };
  let r = await checkGrantedToken("spt_1", 500, { fetchImpl: tokenRes(good), secretKey: "sk_test_x", now: NOW });
  ok(r.ok === true, "token check: an active token with room under its limit passes");
  ok(/\/v1\/shared_payment\/granted_tokens\/spt_1$/.test(seen.url) && /^Bearer /.test(seen.init.headers.Authorization) && /preview/.test(seen.init.headers["Stripe-Version"]), "token check: reads the granted token with the preview API version");
  r = await checkGrantedToken("spt_1", 900, { fetchImpl: tokenRes(good), secretKey: "sk_test_x", now: NOW });
  ok(r.ok === false && /remaining limit/.test(r.reason), "token check: a price above the remaining limit is refused");
  r = await checkGrantedToken("spt_1", 100, { fetchImpl: tokenRes({ ...good, deactivated_reason: "revoked", deactivated_at: 1 }), secretKey: "sk_test_x", now: NOW });
  ok(r.ok === false && /no longer active/.test(r.reason), "token check: a revoked token is refused");
  r = await checkGrantedToken("spt_1", 100, { fetchImpl: tokenRes({ ...good, usage_limits: { ...good.usage_limits, expires_at: NOW / 1000 - 1 } }), secretKey: "sk_test_x", now: NOW });
  ok(r.ok === false && /expired/.test(r.reason), "token check: an expired token is refused");
  r = await checkGrantedToken("spt_nope", 100, { fetchImpl: tokenRes({ error: {} }, 404), secretKey: "sk_test_x", now: NOW });
  ok(r.ok === false && !r.unavailable, "token check: a token Stripe does not know is refused");
  r = await checkGrantedToken("spt_1", 100, { fetchImpl: async () => { throw new TypeError("fetch failed"); }, secretKey: "sk_test_x", now: NOW });
  ok(r.ok === false && r.unavailable === true, "token check: a network failure fails closed and says so");
  r = await checkGrantedToken("spt_1", 100, { fetchImpl: tokenRes(good), secretKey: "", now: NOW });
  ok(r.ok === false, "token check: with no secret key nothing passes");
}

// ---- a token not backed by a card is refused before the handler ----
// Stripe names what backs a granted token in payment_method_details.type
// (card, link, or a buy now, pay later type). The named list refuses the pay later types;
// a card token, a card in a wallet, a `link` token, and a token that names no
// type or a type not on the list are answered exactly as before (the controls).
{
  const NOW = Date.parse("2026-10-19T12:00:00Z");
  const base = { id: "spt_1", deactivated_at: null, deactivated_reason: null, usage_limits: { currency: "usd", expires_at: NOW / 1000 + 3600, max_amount: 1000 }, usage_details: { amount_captured: { value: 0, currency: "usd" } } };
  const withPm = (pm) => ({ ...base, payment_method_details: pm });
  const read = (body) => checkGrantedToken("spt_1", 500, { fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }), secretKey: "sk_test_x", now: NOW });
  const PAY_LATER = ["affirm", "afterpay_clearpay", "alma", "billie", "klarna", "kriya", "mondu", "scalapay", "sequra", "sunbit", "zip"];
  ok(NON_CARD_SPT_TYPES.size === PAY_LATER.length && PAY_LATER.every((t) => NON_CARD_SPT_TYPES.has(t)) && !NON_CARD_SPT_TYPES.has("link") && !NON_CARD_SPT_TYPES.has("card"), "non-card list: exactly Stripe's buy now, pay later types (link and card are not on it)");
  // Stripe's reference for the granted token lists payment_method_details.type
  // as exactly affirm, card, klarna and link: the two pay later types are
  // refused, card and link are accepted (link pays with saved Link details,
  // a card or an Instant Bank Payments account, confirmed with no redirect).
  const DOCUMENTED_SPT_TYPES = { affirm: "refused", card: "accepted", klarna: "refused", link: "accepted" };
  for (const [type, verdict] of Object.entries(DOCUMENTED_SPT_TYPES)) {
    ok((nonCardTokenType({ payment_method_details: { type } }) !== null) === (verdict === "refused"), `documented type ${type} is ${verdict}`);
  }
  for (const type of [...PAY_LATER, "Klarna", "AFTERPAY_CLEARPAY"]) {
    const r = await read(withPm({ type, [type.toLowerCase()]: {} }));
    ok(r.ok === false && !r.unavailable && r.notCard === type.toLowerCase() && /not backed by a card/.test(r.reason) && /Nothing was charged/.test(r.reason), `non-card: a ${type} token is refused with a clear reason`);
  }
  // Controls: each answered exactly as the same token without the field.
  const plain = await read(base);
  ok(plain.ok === true, "control: a token with no payment_method_details passes as before");
  const controls = [
    ["a card", { type: "card", card: { brand: "visa", funding: "credit", wallet: null } }],
    ["a prepaid card", { type: "card", card: { brand: "visa", funding: "prepaid", wallet: null } }],
    ["a card in an Apple Pay wallet", { type: "card", card: { brand: "visa", wallet: { type: "apple_pay", apple_pay: {} } } }],
    ["a card in a Google Pay wallet", { type: "card", card: { brand: "mastercard", wallet: { type: "google_pay", google_pay: {} } } }],
    ["a Link card", { type: "card", card: { brand: "visa", wallet: { type: "link", link: {} } } }],
    ["a link token", { type: "link", link: { email: null } }],
    ["a Link token in capitals", { type: "Link", link: {} }],
    ["a type not on the list", { type: "some_future_type" }],
    ["a null type", { type: null }],
    ["a non-string type", { type: { toString: () => "klarna" } }],
  ];
  for (const [label, pm] of controls) {
    const r = await read(withPm(pm));
    ok(JSON.stringify(r) === JSON.stringify(plain), `control: ${label} is answered exactly as before`);
  }
  const nullPm = await read({ ...base, payment_method_details: null });
  ok(JSON.stringify(nullPm) === JSON.stringify(plain), "control: a null payment_method_details is answered exactly as before");
  // The other checks still run on a card token: a card token over its limit is refused for the limit.
  const over = await checkGrantedToken("spt_1", 2000, { fetchImpl: async () => new Response(JSON.stringify(withPm({ type: "card", card: {} })), { status: 200 }), secretKey: "sk_test_x", now: NOW });
  ok(over.ok === false && /remaining limit/.test(over.reason) && !over.notCard, "control: a card token over its limit is refused for the limit, as before");
  ok(nonCardTokenType(null) === null && nonCardTokenType({}) === null && nonCardTokenType({ payment_method_details: { type: " klarna " } }) === "klarna", "nonCardTokenType: reads only a named string type");

  // Through the gate: the handler never runs, nothing is captured, and the
  // 402 names the reason and says nothing was charged.
  let handlerRan = false, settleCalled = false;
  const app = express();
  app.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: { spt: "spt_k" } }),
    checkToken: (spt, cents) => checkGrantedToken(spt, cents, { fetchImpl: async () => new Response(JSON.stringify(withPm({ type: "klarna", klarna: {} })), { status: 200 }), secretKey: "sk_test_x", now: NOW }),
    settle: async () => { settleCalled = true; return { ok: true, receipt: {} }; } }));
  app.post("/paid", (req, res) => { if (req.mppStripeCredential === true || req.stripeSettling === true) { handlerRan = true; return res.status(200).json({ result: "ok" }); } res.status(402).send("{}"); });
  const { s, url } = await listen(app);
  const res = await fetch(`${url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  const body = await res.json().catch(() => ({}));
  ok(res.status === 402 && !handlerRan && !settleCalled, `gate: a Klarna token never runs the handler and is never captured (status ${res.status})`);
  ok(/not backed by a card \(klarna\)/.test(body.detail || "") && body.details?.reason === "token-not-card" && body.details?.charged === false && body.details?.paymentMethodType === "klarna", "gate: the 402 says the token is not card-backed and nothing was charged");
  s.close();
  // Control through the gate: a card token runs the handler and is captured, as before.
  let ran2 = false, settled2 = false;
  const app2 = express();
  app2.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: { spt: "spt_c" } }),
    checkToken: (spt, cents) => checkGrantedToken(spt, cents, { fetchImpl: async () => new Response(JSON.stringify(withPm({ type: "card", card: { brand: "visa", wallet: { type: "link", link: {} } } })), { status: 200 }), secretKey: "sk_test_x", now: NOW }),
    settle: async () => { settled2 = true; return { ok: true, receipt: { method: "stripe", status: "success", reference: "pi_1", timestamp: new Date().toISOString() } }; } }));
  app2.post("/paid", (req, res) => { if (req.mppStripeCredential === true) { ran2 = true; return res.status(200).json({ result: "ok" }); } res.status(402).send("{}"); });
  const l2 = await listen(app2);
  const res2 = await fetch(`${l2.url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(res2.status === 200 && ran2 && settled2, `gate control: a Link card token runs the handler and is captured as before (status ${res2.status})`);
  l2.s.close();
  // Control through the gate: a token whose type reads `link` runs and is captured, as before.
  let ran3 = false, settled3 = false;
  const app3 = express();
  app3.use(createStripeGate({ ...GATE, validate: async () => ({ ok: true, validation: { spt: "spt_l" } }),
    checkToken: (spt, cents) => checkGrantedToken(spt, cents, { fetchImpl: async () => new Response(JSON.stringify(withPm({ type: "link", link: {} })), { status: 200 }), secretKey: "sk_test_x", now: NOW }),
    settle: async () => { settled3 = true; return { ok: true, receipt: { method: "stripe", status: "success", reference: "pi_2", timestamp: new Date().toISOString() } }; } }));
  app3.post("/paid", (req, res) => { if (req.mppStripeCredential === true) { ran3 = true; return res.status(200).json({ result: "ok" }); } res.status(402).send("{}"); });
  const l3 = await listen(app3);
  const res3 = await fetch(`${l3.url}/paid`, { method: "POST", headers: { Authorization: credFor() } });
  ok(res3.status === 200 && ran3 && settled3, `gate control: a link token runs the handler and is captured as before (status ${res3.status})`);
  l3.s.close();
}

// The server's own priceFor for the card gate marks a long-running route, so
// gate G's refusal applies on the real server (the closure is not exported;
// read from source like the other server wiring checks).
{
  const { readFileSync } = await import("node:fs");
  const server = serverSource();
  const at = server.indexOf("const stripeGate = createStripeGate({");
  const block = at >= 0 ? server.slice(at, server.indexOf("});", at)) : "";
  ok(/priceFor:/.test(block) && /longRunning: isLongRunningSlug\(def\.slug\)/.test(block), "server: the card gate's priceFor marks long-running routes");
  // An unconfirmed capture is booked in the refund ledger by the server, from
  // the shared row builder, only once the answer is a refusal.
  const gateCall = at >= 0 ? server.slice(at, server.indexOf("if (stripeGate) {", at)) : "";
  ok(/onUnconfirmed:/.test(gateCall) && /recordRefundOwed\(unconfirmedCaptureDebt\(/.test(gateCall) && /res\.statusCode < 400\) return/.test(gateCall), "server: the card gate books an unconfirmed capture in the refund ledger");
}

console.log(`\n${pass} passed, 0 failed`);
process.exit(0);
