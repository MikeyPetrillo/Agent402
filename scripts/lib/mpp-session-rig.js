// The rig the MPP session suites share: a fake Tempo chain
// (scripts/lib/fake-tempo-escrow.js), a stock mppx session client paying
// through it, and a small paid app built on the real gate and challenge
// appender (src/mpp-sessions.js). The suite that imports this sets the
// environment first.
import express from "express";
import { createClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { tempo as tempoChain } from "viem/chains";
import { Challenge, Credential } from "mppx";
import { Session } from "mppx/tempo";
import { tempo as tempoClient } from "mppx/client";
import { createFakeTempo } from "./fake-tempo-escrow.js";

export const TREASURY = "0x1111111111111111111111111111111111111111";
export const SECRET = "session-suite-secret";
export const PRICES = { "/api/ok": 0.01, "/api/fail": 0.01, "/api/slow": 0.01, "/api/slowfail": 0.01, "/api/echo": 0.01, "/api/cheap": 0.001, "/api/dear": 0.05, "/api/identity": 0.01, "/api/big": 0.01, "/api/stored": 0.01, "/api/partial": 0.01, "/api/redirect": 0.01, "/api/notmod": 0.01 };

/** The environment a session suite runs under; `extra` overrides. */
export function sessionEnv(extra = {}) {
  const operatorKey = generatePrivateKey();
  return {
    operatorKey,
    env: {
      MPP_SECRET_KEY: SECRET,
      TEMPO_SESSION_OPERATOR_KEY: operatorKey,
      TEMPO_RECIPIENT_ADDRESS: TREASURY,
      TEMPO_CURRENCY: "usdc",
      ...extra,
    },
  };
}

/** A viem client factory over `chain` for an account. */
export const clientOn = (chain) => (account) => createClient({ account, chain: tempoChain, transport: chain.transport() });

/** A stock mppx session buyer on `chain`. `pay(url, init)` requests, reads the
 *  402's session challenge, and sends the credential the mppx client makes. */
export function makeBuyer(chain, { maxDeposit = "1" } = {}) {
  const account = privateKeyToAccount(generatePrivateKey());
  const method = tempoClient.session({ account, getClient: async () => clientOn(chain)(account), maxDeposit });
  const sessionChallengeOf = (res) => {
    let list = [];
    try { list = Challenge.deserializeList(res.headers.get("www-authenticate") || ""); } catch { list = []; }
    return list.find((c) => c.method === "tempo" && c.intent === "session") || null;
  };
  async function credentialFor(url, init = {}, context = {}) {
    const first = await fetch(url, init);
    if (first.status !== 402) return { first, credential: null, challenge: null };
    const challenge = sessionChallengeOf(first);
    if (!challenge) return { first, credential: null, challenge: null };
    const credential = await method.createCredential({ challenge, context });
    return { first, credential, challenge };
  }
  const send = (url, credential, init = {}) => fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: credential } });
  async function pay(url, init = {}) {
    const { first, credential, challenge } = await credentialFor(url, init);
    if (!credential) return { res: first, credential: null, challenge };
    const res = await send(url, credential, init);
    return { res, credential, challenge, payload: Credential.deserialize(credential).payload };
  }
  return { account, method, pay, send, credentialFor, sessionChallengeOf };
}

/**
 * A paid app on the real session gate. Routes: GET /api/ok (200), /api/fail
 * (500), /api/redirect (302), /api/notmod (304), /api/slow (200 after `slowMs`), /api/partial (a 200 that ends `slowMs` after its first bytes), /api/slowfail (500 after `slowMs`), /api/cheap, /api/dear, POST /api/echo,
 * /api/identity (not session eligible). `hangup` stands in for the server's
 * hang-up recorder. An unpaid request is answered 402
 * with a stand-in challenge for another rail, so a suite can see which offers
 * a 402 carries.
 */
export async function makeApp(sessions, { slowMs = 150, onCharged = () => {}, onCreditRefused = () => {}, preValidate = null, hangup = null, hangupAt = "close", shared = null, probe = null } = {}) {
  const app = express();
  app.use(express.json());
  const realm = "localhost";
  const priceFor = (method, path) => {
    if (method !== (path === "/api/echo" ? "POST" : "GET")) return null; // one method per tool, as on the server
    const priceUsd = PRICES[path];
    return priceUsd ? { priceUsd, slug: path.slice(5), description: path, sessionEligible: path !== "/api/identity" } : null;
  };
  const appender = sessions.createMppSessionChallengeAppender({ realm, secretKey: SECRET, priceFor });
  if (appender) app.use(appender);
  const served = [];
  let base = "";
  const hangups = [];
  // Every session call whose buyer left before the first byte, counted when
  // the server sees the close (with a verdict or without one), so a suite
  // waits for the close itself rather than a fixed pause.
  const earlyCloses = [];
  const decide = (req) => {
    const verdict = hangup(req);
    if (verdict) hangups.push({ req, decision: sessions.mppSessionHungUp(req, verdict), again: () => sessions.mppSessionHungUp(req, verdict) });
  };
  // `hangupAt: "end"`: the recorder as the server mounts it (before every
  // gate, src/hangup-settlement.js): a close before the first byte is noted,
  // and the decision is asked for only when the route ends its answer, which
  // may be long after the close (and after a sweep).
  if (hangupAt === "end") {
    app.use((req, res, next) => {
      let closedEarly = false;
      res.once("close", () => {
        if (res.writableFinished || res.headersSent) return;
        closedEarly = true;
        req.__a402ClientGoneAt = Date.now();
        if (sessions.mppSessionCallOf(req)) earlyCloses.push(req);
      });
      const realEnd = res.end;
      res.end = function rigHangupAwareEnd(...args) {
        if (closedEarly && sessions.mppSessionCallOf(req) && typeof hangup === "function") decide(req);
        return realEnd.apply(this, args);
      };
      next();
    });
  }
  const gate = sessions.createMppSessionGate({ realm, secretKey: SECRET, baseUrl: "http://localhost", priceFor, preValidate, onCharged, onCreditRefused, log: () => {}, shared });
  if (gate) app.use(gate);
  // `probe(req, res)` runs after the gate on every request (a suite reads the
  // gate's own verdicts there, e.g. mppSessionCallKept at the answer's end).
  if (typeof probe === "function") app.use((req, res, next) => { probe(req, res); next(); });
  // The server's hang-up recorder, in small: a session call whose buyer left
  // before the first byte is decided with what `hangup()` answers (a
  // forgiveness ticket's verdict); null leaves it undecided, as a process
  // that stopped would. By default it is asked at the close itself.
  if (hangupAt !== "end") {
    app.use((req, res, next) => {
      res.on("close", () => {
        if (res.headersSent || !sessions.mppSessionCallOf(req)) return;
        earlyCloses.push(req);
        if (typeof hangup !== "function") return;
        decide(req);
      });
      next();
    });
  }
  app.use((req, res, next) => {
    if (!PRICES[req.path] || req.tempoSettled) return next();
    res.status(402).setHeader("WWW-Authenticate", 'Payment id="other", realm="localhost", method="other", intent="charge", request="e30"');
    // A route whose x402 offer already fills most of a 402's header budget.
    if (req.path === "/api/big") res.setHeader("PAYMENT-REQUIRED", "A".repeat(13_700));
    res.json({ error: "payment required" });
  });
  const ok = (req, res) => { served.push(req.path); res.json({ ok: true, path: req.path }); };
  app.get("/api/ok", ok);
  app.get("/api/cheap", ok);
  app.get("/api/dear", ok);
  app.get("/api/identity", ok);
  // An answer the idempotency store served again (it sets this header).
  // A success that is not a 200: a redirect and a not-modified answer.
  app.get("/api/redirect", (req, res) => { served.push(req.path); res.redirect(302, "/api/ok"); });
  app.get("/api/notmod", (req, res) => { served.push(req.path); res.status(304).end(); });
  app.get("/api/stored", (req, res) => { served.push(req.path); res.setHeader("X-Idempotent-Replay", "true"); res.json({ ok: true, stored: true }); });
  app.post("/api/echo", (req, res) => { served.push(req.path); res.json({ echo: req.body }); });
  app.get("/api/fail", (req, res) => { served.push(req.path); res.status(500).json({ error: "boom" }); });
  // `slowEnds`: each /api/slow route that has ended its answer (sent or not).
  const slowEnds = [];
  app.get("/api/slow", (req, res) => { served.push(req.path); setTimeout(() => { res.json({ ok: true }); slowEnds.push(req); }, slowMs); });
  // A 200 whose headers and first bytes go out at once and whose end comes
  // `slowMs` later: a buyer can leave mid-answer.
  app.get("/api/partial", (req, res) => { served.push(req.path); res.status(200).setHeader("Content-Type", "text/plain"); res.write("part one\n"); setTimeout(() => { if (!res.destroyed) res.end("part two\n"); }, slowMs); });
  app.get("/api/slowfail", (req, res) => { served.push(req.path); setTimeout(() => res.status(500).json({ error: "boom" }), slowMs); });
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  return { base, served, hangups, earlyCloses, slowEnds, hangupAt, mounted: { appender: Boolean(appender), gate: Boolean(gate) }, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

export { createFakeTempo };
