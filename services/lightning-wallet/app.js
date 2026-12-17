// The wallet service's HTTP surface: the Lightning wallet's four operations
// for the main server, over Railway private networking, nothing else.
//
//   GET  /health                 public: { status, wallet } (one word each, no secret)
//   GET  /v1/status              { wallet, network }
//   POST /v1/invoices            { amountSats, memo?, descriptionHash?, expirySeconds? } -> invoice
//   GET  /v1/invoices/<id>       { status }
//   POST /v1/payments            { invoice, maxFeeSats, idempotencyKey, amountSats? } -> send result
//   GET  /v1/balance             { available, incoming }
//
// Every /v1 request is signed (auth.js: HMAC over method, path, timestamp,
// nonce and body; a nonce is spent once inside the replay window), and every
// /v1 answer is signed back, bound to the request's nonce. No CORS header is
// ever sent and OPTIONS is refused, so no browser can call it. Bodies are
// bounded (MAX_BODY_BYTES) and JSON only. An error says a fixed word, never a
// seed, key, preimage or the SDK's own text.
//
// Sends (POST /v1/payments) are refunds a person runs on the main server.
// This service holds its own ceilings on top of the refund run's caps: at
// most payMaxSats per send and payDayMaxSats in any 24 hours (each sized by
// its environment variable, server.js).
import { verifyRequest, answerSignature, createNonceBook, REPLAY_WINDOW_MS } from "./auth.js";
import { walletErrorClass } from "./spark-adapter.js";

export const MAX_BODY_BYTES = 8 * 1024;
const HASH_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const HRP_PREFIX = { mainnet: "lnbc", signet: "lntbs", regtest: "lnbcrt" };
const DAY_MS = 24 * 3600_000;

/** The sats a BOLT11 invoice's human-readable part names, null for none, NaN when unreadable or not this network. */
export function invoiceSats(invoice, network) {
  const s = String(invoice || "").toLowerCase();
  const sep = s.lastIndexOf("1");
  if (sep < 4) return NaN;
  const hrp = s.slice(0, sep);
  const prefix = HRP_PREFIX[network];
  if (!prefix || !hrp.startsWith(prefix)) return NaN;
  const rest = hrp.slice(prefix.length);
  // lnbc and lnbcrt share a prefix: on mainnet the amount part never starts with "rt".
  if (network === "mainnet" && rest.startsWith("rt")) return NaN;
  if (rest === "") return null;
  const m = /^(\d{1,18})([munp]?)$/.exec(rest);
  if (!m) return NaN;
  const n = BigInt(m[1]);
  const msat = { "": n * 100_000_000_000n, m: n * 100_000_000n, u: n * 100_000n, n: n * 100n, p: n / 10n }[m[2]];
  if (m[2] === "p" && n % 10n !== 0n) return NaN;
  if (msat % 1000n !== 0n) return NaN;
  const sats = msat / 1000n;
  return sats > BigInt(Number.MAX_SAFE_INTEGER) ? NaN : Number(sats);
}

const HALT_OFF = new Set(["", "0", "false", "no", "off"]);
/** SIGNING_HALTED as the main server reads it (src/signing-halt.js): anything but an off value halts. */
export function signingHalted(env = process.env) { return !HALT_OFF.has(String(env.SIGNING_HALTED ?? "").trim().toLowerCase()); }

const intIn = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;

export function createWalletService({ secret, walletOf, walletState = () => "ok", network, payMaxSats = 5_000, payDayMaxSats = 20_000, now = () => Date.now(), windowMs = REPLAY_WINDOW_MS, log = console.warn } = {}) {
  if (typeof secret !== "string" || secret.length < 32) throw new Error("the shared secret must be at least 32 characters");
  const nonces = createNonceBook({ windowMs });
  const sent = []; // { at, sats } for the 24-hour ceiling
  const sentToday = (t) => { while (sent.length && t - sent[0].at >= DAY_MS) sent.shift(); return sent.reduce((n, x) => n + x.sats, 0); };
  const counts = { requests: 0, refused: 0, sends: 0, sendsRefused: 0 };

  const base = (res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
  };
  const plain = (res, status, obj) => {
    base(res);
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
    res.end(body);
  };
  const signed = (res, nonce, status, obj) => {
    base(res);
    const body = JSON.stringify(obj);
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), "X-Wallet-Signature": answerSignature(secret, { status, nonce, body }) });
    res.end(body);
  };

  async function readBody(req) {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null;
    const chunks = [];
    let n = 0;
    for await (const c of req) {
      n += c.length;
      if (n > MAX_BODY_BYTES) return null;
      chunks.push(c);
    }
    return Buffer.concat(chunks);
  }

  async function route(method, path, body) {
    const wallet = await walletOf();
    if (method === "GET" && path === "/v1/status") return [200, { wallet: walletState(), network }];
    if (!wallet) return [503, { error: "wallet_unavailable", wallet: walletState() }];
    if (method === "POST" && path === "/v1/invoices") {
      const { amountSats, memo, descriptionHash, expirySeconds = 600 } = body || {};
      if (!intIn(amountSats, 1, 10_000_000)) return [400, { error: "amountSats" }];
      if (memo !== undefined && (typeof memo !== "string" || memo.length > 120)) return [400, { error: "memo" }];
      if (descriptionHash !== undefined && descriptionHash !== null && !HASH_RE.test(String(descriptionHash))) return [400, { error: "descriptionHash" }];
      if (!intIn(expirySeconds, 60, 3600)) return [400, { error: "expirySeconds" }];
      return [200, await wallet.createInvoice({ amountSats, memo, descriptionHash: descriptionHash || null, expirySeconds })];
    }
    const inv = /^\/v1\/invoices\/([^/]+)$/.exec(path);
    if (method === "GET" && inv) {
      const id = decodeURIComponent(inv[1]);
      if (!ID_RE.test(id)) return [400, { error: "id" }];
      return [200, { status: await wallet.invoiceStatus(id) }];
    }
    if (method === "GET" && path === "/v1/balance") {
      const b = await wallet.balanceSats();
      return [200, { available: Number(b?.available) || 0, incoming: Number(b?.incoming) || 0 }];
    }
    if (method === "POST" && path === "/v1/payments") {
      const { invoice, maxFeeSats = 0, idempotencyKey, amountSats } = body || {};
      if (typeof invoice !== "string" || invoice.length > 2048) return [400, { error: "invoice" }];
      if (!intIn(maxFeeSats, 0, 1000)) return [400, { error: "maxFeeSats" }];
      if (typeof idempotencyKey !== "string" || !/^[\x21-\x7e]{1,200}$/.test(idempotencyKey)) return [400, { error: "idempotencyKey" }];
      if (amountSats !== undefined && !intIn(amountSats, 1, 10_000_000)) return [400, { error: "amountSats" }];
      const named = invoiceSats(invoice, network);
      if (Number.isNaN(named)) return [400, { error: "invoice" }];
      if (named === null && amountSats === undefined) return [400, { error: "amountSats" }];
      if (named !== null && amountSats !== undefined && named !== amountSats) return [400, { error: "amountSats" }];
      // The emergency stop, read from this service's own environment at call
      // time (the main server does not ask while its own is set). "failed" is
      // the answer that says nothing was sent.
      if (signingHalted()) { counts.sendsRefused++; return [200, { status: "failed" }]; }
      const sats = (named ?? amountSats) + maxFeeSats;
      const t = now();
      if (sats > payMaxSats) { counts.sendsRefused++; return [403, { error: "over_send_ceiling" }]; }
      if (sentToday(t) + sats > payDayMaxSats) { counts.sendsRefused++; return [403, { error: "over_day_ceiling" }]; }
      sent.push({ at: t, sats });
      const r = await wallet.payInvoice({ invoice, maxFeeSats, idempotencyKey, ...(named === null ? { amountSats } : {}) });
      if (r?.status === "failed") { const i = sent.findIndex((x) => x.at === t && x.sats === sats); if (i >= 0) sent.splice(i, 1); }
      counts.sends++;
      const out = { status: ["paid", "pending", "failed"].includes(r?.status) ? r.status : "pending" };
      if (typeof r?.preimage === "string" && HASH_RE.test(r.preimage)) out.preimage = r.preimage;
      if (Number.isFinite(r?.feeSats)) out.feeSats = r.feeSats;
      if (r?.id) out.id = String(r.id).slice(0, 128);
      return [200, out];
    }
    return [404, { error: "not_found" }];
  }

  const handler = async function walletService(req, res) {
    counts.requests++;
    try {
      const url = new URL(req.url, "http://wallet.internal");
      const path = url.pathname;
      if (req.method === "GET" && path === "/health") return plain(res, 200, { status: "ok", wallet: walletState() });
      if (!["GET", "POST"].includes(req.method)) { counts.refused++; req.resume(); return plain(res, 405, { error: "method_not_allowed" }); }
      const raw = await readBody(req);
      if (raw === null) { counts.refused++; plain(res, 413, { error: "body_too_large" }); req.destroy?.(); return; }
      const fullPath = `${path}${url.search}`;
      const why = verifyRequest(secret, { method: req.method, path: fullPath, headers: req.headers, body: raw, now: now(), nonces, windowMs });
      if (why) { counts.refused++; return plain(res, 401, { error: "unauthorized", reason: why }); }
      const nonce = String(req.headers["x-wallet-nonce"]);
      let body = null;
      if (req.method === "POST") {
        if (!/^application\/json\b/i.test(String(req.headers["content-type"] || ""))) return signed(res, nonce, 415, { error: "json_only" });
        try { body = JSON.parse(raw.toString("utf8") || "null"); } catch { return signed(res, nonce, 400, { error: "invalid_json" }); }
        if (!body || typeof body !== "object" || Array.isArray(body)) return signed(res, nonce, 400, { error: "invalid_json" });
      } else if (raw.length) return signed(res, nonce, 400, { error: "unexpected_body" });
      let status, out;
      try { [status, out] = await route(req.method, path, body); }
      catch (e) { log(`[lightning-wallet] ${req.method} ${path.replace(/\/v1\/invoices\/.*/, "/v1/invoices/:id")} failed (${walletErrorClass(e)})`); [status, out] = [502, { error: "wallet_error", class: walletErrorClass(e) }]; }
      return signed(res, nonce, status, out);
    } catch (e) {
      try { if (!res.headersSent) plain(res, 500, { error: "internal" }); } catch { /* the socket is gone */ }
      log(`[lightning-wallet] request failed (${walletErrorClass(e)})`);
    }
  };
  handler.counts = () => ({ ...counts, noncesHeld: nonces.size() });
  return handler;
}
