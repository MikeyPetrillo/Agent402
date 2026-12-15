#!/usr/bin/env node
// The paid canary's MPP session leg (scripts/canary-session-leg.js), offline:
// skips with no session challenge or no key; pages, signing nothing, on a
// challenge naming another recipient, another escrow, another chain, a call
// or a deposit above its caps; the ok path opens, pays two calls, reads an
// exact statement and closes; an accepted voucher answered 402 or 5xx pages;
// a channel that did not open warns; an open channel is always closed.
// Every network call is a stub: nothing reaches a chain or production.
import "./lib/offline-stores.js";
import { Challenge, Receipt } from "mppx";
import {
  runSessionLeg, sessionChallengeOf, sessionChallengeRefusal, decimalToAtomic, canarySessionAccount, defaultSessionManager,
  SESSION_LEG_ESCROW, SESSION_LEG_PATH,
} from "./canary-session-leg.js";

let failed = 0;
const ok = (c, m) => { console.log(`${c ? "PASS" : "FAIL"}  ${m}`); if (!c) failed++; };

const PAYTO = "0x1111111111111111111111111111111111111111";
const OTHER = "0x3333333333333333333333333333333333333333";
const CH_ID = `0x${"ab".repeat(32)}`;
const T = "http://t";
const challenge = ({ recipient = PAYTO, escrow = SESSION_LEG_ESCROW, chainId = 4217, amount = "1000", suggestedDeposit = "1000000" } = {}) => Challenge.serialize(Challenge.from({
  secretKey: "k", realm: "t", method: "tempo", intent: "session",
  request: { amount, currency: "0x20c0000000000000000000000000000000000000", recipient, unitType: "request", suggestedDeposit, methodDetails: { chainId, escrowContract: escrow, operator: OTHER } },
}));
const EVM = 'Payment id="e", realm="t", method="evm", intent="charge", request="e30"';
const receipt = () => Receipt.serialize(Receipt.from({ method: "tempo", status: "success", timestamp: new Date().toISOString(), reference: CH_ID }));

// A site: the unpaid 402, the manifest, the statement.
const site = ({ www = `${EVM}, ${challenge()}`, spent = "0.002", payTo = PAYTO, statementStatus = 200, sessionsOn = false } = {}) => {
  const calls = [];
  const f = async (url) => {
    calls.push(String(url));
    if (String(url).endsWith("/.well-known/x402")) return Response.json({ payment: { x402: { payTo } } });
    if (String(url).endsWith("/api/gateway-status")) return Response.json(sessionsOn ? { mppSessions: { status: "ok" } } : {});
    if (String(url).includes("/api/mpp/session/")) return statementStatus === 200 ? Response.json({ channelId: CH_ID, spent }) : new Response("{}", { status: statementStatus });
    return new Response("{}", { status: 402, headers: { "www-authenticate": www } });
  };
  f.calls = calls;
  return f;
};
// A stub manager: answers each paid call in turn; tracks opens and closes.
const managerStub = ({ answers = [200, 200], openFails = false, receipts = true, closeThrows = false, raise = true } = {}) => {
  const m = {
    channelId: undefined, cumulative: 0n, closes: 0, paid: 0,
    async fetch() {
      if (openFails && !m.channelId) throw new Error("insufficient funds for the deposit");
      m.channelId = CH_ID;
      const status = answers[m.paid++] ?? 200;
      if (raise || m.paid === 1) m.cumulative += 1000n;
      return new Response("{}", { status, headers: status === 200 && receipts ? { "payment-receipt": receipt() } : {} });
    },
    async close() { m.closes++; if (closeThrows) throw new Error("close refused"); return { status: "success" }; },
  };
  return m;
};
const account = { address: OTHER };
const run = (o = {}) => {
  const mgr = o.mgr || managerStub();
  return runSessionLeg({ target: T, fetchImpl: o.fetchImpl || site(), accountOf: async () => (o.noKey ? null : account), managerOf: async () => mgr, env: o.env || {}, log: o.log || (() => {}), retryPauseMs: 0 }).then((out) => ({ out, mgr }));
};

// ---- Parsing and the refusal rule.
ok(sessionChallengeOf(`${EVM}, ${challenge()}`)?.intent === "session", "the session challenge is found after another scheme's");
ok(sessionChallengeOf(EVM) === null && sessionChallengeOf("") === null && sessionChallengeOf("garbage") === null, "no session challenge reads null");
ok(decimalToAtomic("0.002") === 2000n && decimalToAtomic("1") === 1_000_000n && decimalToAtomic("x") === null, "a statement's decimal amount reads in base units");
const good = sessionChallengeOf(challenge());
ok(sessionChallengeRefusal(good, { payTo: PAYTO }) === null, "a challenge to the published payTo, the canonical escrow and Tempo mainnet passes");
ok(/recipient/.test(sessionChallengeRefusal(good, { payTo: OTHER }) || ""), "another recipient is refused");
ok(/escrow/.test(sessionChallengeRefusal(sessionChallengeOf(challenge({ escrow: OTHER })), { payTo: PAYTO }) || ""), "another escrow is refused");
ok(/Tempo mainnet/.test(sessionChallengeRefusal(sessionChallengeOf(challenge({ chainId: 42431 })), { payTo: PAYTO }) || ""), "another chain is refused");
ok(/per call/.test(sessionChallengeRefusal(sessionChallengeOf(challenge({ amount: "20000" })), { payTo: PAYTO }) || ""), "a call above the leg's cap is refused");
ok(/deposit/.test(sessionChallengeRefusal(sessionChallengeOf(challenge({ suggestedDeposit: "5000000" })), { payTo: PAYTO }) || ""), "a deposit above the leg's cap is refused");

// ---- The key: never read from anything but its own variable, never a bad one.
ok(await canarySessionAccount({}) === null && await canarySessionAccount({ TEMPO_SESSION_CANARY_KEY: "0x12" }) === null, "no key or a malformed key skips");
const acct = await canarySessionAccount({ TEMPO_SESSION_CANARY_KEY: `0x${"11".repeat(32)}` });
ok(/^0x[0-9a-fA-F]{40}$/.test(acct?.address || ""), "a 32-byte key gives an account");
const stock = await defaultSessionManager({ account: acct, fetch: async () => new Response("{}") });
ok(typeof stock.fetch === "function" && typeof stock.close === "function" && stock.opened === false, "the stock mppx session manager builds with the escrow and chain pinned");

// ---- The leg.
{
  const { out, mgr } = await run({ fetchImpl: site({ www: EVM }) });
  ok(out.kind === "skip" && mgr.paid === 0, "no session challenge: the leg skips and pays nothing");
}
{
  const { out, mgr } = await run({ fetchImpl: site({ www: EVM, sessionsOn: true }) });
  ok(out.kind === "warn" && /carries no tempo\/session challenge/.test(out.detail) && mgr.paid === 0, "sessions on but no offer on the leg's route: warns, pays nothing");
}
{
  const { SESSION_LEG_PATH } = await import("./canary-session-leg.js");
  const { MPP_SESSION_POLLING_SLUGS: list } = await import("../src/mpp-session-slugs.js").catch(() => ({}));
  const slug = SESSION_LEG_PATH.split("?")[0].replace(/^\/api\//, "");
  ok(!Array.isArray(list) || list.includes(slug), `the leg's route (${slug}) is on the session polling list`);
}
{
  const { out, mgr } = await run({ noKey: true });
  ok(out.kind === "skip" && mgr.paid === 0, "no canary key: the leg skips and pays nothing");
}
{
  const { out, mgr } = await run({ fetchImpl: site({ payTo: OTHER }) });
  ok(out.kind === "page" && /recipient/.test(out.detail) && mgr.paid === 0, "a challenge to an address other than the published payTo pages and signs nothing");
}
{
  const { out, mgr } = await run({ fetchImpl: site({ payTo: OTHER }), env: { CANARY_TEMPO_PAYTO: PAYTO } });
  ok(out.kind === "ok" && mgr.paid === 2, "CANARY_TEMPO_PAYTO names the Tempo receiving address over the manifest's");
}
{
  const { out, mgr } = await run({ fetchImpl: site({ www: `${EVM}, ${challenge({ escrow: OTHER })}` }) });
  ok(out.kind === "page" && mgr.paid === 0, "another escrow pages and signs nothing");
}
{
  const { out, mgr } = await run({ fetchImpl: site({ www: challenge({ amount: "50000" }) }) });
  ok(out.kind === "page" && mgr.paid === 0, "a call above the cap pages and signs nothing");
}
{
  const f = site();
  const { out, mgr } = await run({ fetchImpl: f });
  ok(out.kind === "ok" && mgr.paid === 2 && mgr.closes === 1, `the ok path pays two calls and closes once (${out.detail})`);
  ok(f.calls[0] === `${T}${SESSION_LEG_PATH}` && f.calls.some((u) => u === `${T}/api/mpp/session/${CH_ID}`), "it reads the route's 402 and the channel's statement");
}
{
  const { out, mgr } = await run({ mgr: managerStub({ answers: [402] }) });
  ok(out.kind === "page" && /402/.test(out.detail) && mgr.closes === 1, "an accepted voucher answered 402 pages, and the channel is closed");
}
{
  const { out, mgr } = await run({ mgr: managerStub({ answers: [200, 503] }) });
  ok(out.kind === "page" && /503/.test(out.detail) && mgr.closes === 1, "the second voucher answered 5xx pages, and the channel is closed");
}
{
  const { out, mgr } = await run({ mgr: managerStub({ openFails: true }) });
  ok(out.kind === "warn" && mgr.closes === 0, "a channel that did not open warns (funding), never pages");
}
{
  const { out } = await run({ mgr: managerStub({ receipts: false }) });
  ok(out.kind === "page" && /Payment-Receipt/.test(out.detail), "a 200 with no receipt pages");
}
{
  const { out } = await run({ mgr: managerStub({ raise: false }) });
  ok(out.kind === "page" && /cumulative/.test(out.detail), "a second call that does not raise the cumulative voucher pages");
}
{
  const { out } = await run({ fetchImpl: site({ spent: "0.003" }) });
  ok(out.kind === "page" && /statement/.test(out.detail), "a statement that does not read exactly two calls spent pages");
}
{
  const { out } = await run({ fetchImpl: site({ statementStatus: 404 }) });
  ok(out.kind === "page" && /statement/.test(out.detail), "an unreadable statement for an open channel pages");
}
{
  const { out, mgr } = await run({ mgr: managerStub({ closeThrows: true }) });
  ok(out.kind === "page" && /close/.test(out.detail) && mgr.closes === 1, "a refused cooperative close pages");
}

// ---- Transport resets (run 49254885918): the unpaid reads retry once; a paid
// call never does.
const reset = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
const flaky = (inner, { match, times = 1, err = reset } = {}) => {
  let left = times;
  const f = async (url) => {
    if (match(String(url)) && left > 0) { left--; throw err(); }
    return inner(url);
  };
  f.calls = inner.calls;
  return f;
};
for (const [what, match] of [["unpaid 402 read", (u) => u.endsWith(SESSION_LEG_PATH)], ["manifest read", (u) => u.endsWith("/.well-known/x402")], ["statement read", (u) => u.includes("/api/mpp/session/")]]) {
  const lines = [];
  const inner = site();
  const { out } = await run({ fetchImpl: flaky(inner, { match }), log: (l) => lines.push(l) });
  ok(out.kind === "ok" && lines.length === 1 && lines[0].includes(what) && /ECONNRESET/.test(lines[0]), `a reset on the ${what} is retried once, logged, and the leg passes`);
}
{
  const inner = site();
  let threw = null;
  try { await run({ fetchImpl: flaky(inner, { match: (u) => u.endsWith(SESSION_LEG_PATH), times: 2 }) }); } catch (e) { threw = e; }
  ok(threw && /fetch failed/.test(threw.message) && inner.calls.filter((u) => u.endsWith(SESSION_LEG_PATH)).length === 0, "control: a second reset on the same read is not retried again (the error reaches the caller)");
}
{
  const inner = site();
  const dns = () => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND t"), { code: "ENOTFOUND" }) });
  let threw = null;
  try { await run({ fetchImpl: flaky(inner, { match: (u) => u.endsWith(SESSION_LEG_PATH), err: dns }) }); } catch (e) { threw = e; }
  ok(threw && inner.calls.length === 0, "control: an error that is not a connection reset is never retried");
}
{
  const mgr = managerStub();
  const inner = mgr.fetch;
  mgr.fetch = async (...a) => { if (mgr.paid === 1) { mgr.paid++; throw reset(); } return inner.apply(mgr, a); };
  const { out } = await run({ mgr });
  ok(out.kind === "warn" && /second voucher/.test(out.detail) && /reset/.test(out.detail) && mgr.paid === 2 && mgr.closes === 1, "a reset on the second paid call warns in the leg's words, is not retried, and the channel is closed");
}

console.log(failed ? `\n${failed} failed` : "\nall passed");
process.exit(failed ? 1 : 0);
