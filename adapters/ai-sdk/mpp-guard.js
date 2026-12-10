// MPP under a spending cap: the payer reads the 402's MPP challenges itself,
// prices each one, and hands the signer (the `mppClient` option) exactly one
// challenge that fits what the caps leave. The amount it signs is the amount
// that challenge names, so the check is made before the signer runs: in push
// mode the signer broadcasts the transfer itself, so a challenge over the cap
// never reaches it. The credential that comes back must name the same
// challenge (id, method, intent, currency, recipient and amount), or it is not
// sent.
//
// `mppClient` is an mppx client (Mppx.create from mppx/client) or any signer
// with the same `createCredential(response)`: it is given a 402 response whose
// WWW-Authenticate header carries that one challenge and returns the
// Authorization header value ("Payment <base64url>").
//
// Only `charge` intents are paid (a session deposit stays open across calls,
// which a per-call cap cannot hold), and only in a currency priced from a known
// table: a tempo challenge in Tempo's dollar tokens on Tempo, an evm challenge
// from the known-asset table (./known-assets.js), never from decimals the
// seller writes. This file is shipped, byte-identical, by agent402-client and
// the JS adapters (scripts/test-known-assets.js holds the copies equal).
import { knownAsset } from "./known-assets.js";

// Tempo's dollar tokens (TIP-20, six decimals, the same address on Tempo
// mainnet and its testnet).
export const TEMPO_DOLLAR_TOKENS = Object.freeze(["0x20C000000000000000000000b9537d11c60E8b50", "0x20c0000000000000000000000000000000000000", "0x20c0000000000000000000006a37DA5C996874BE"]);
const TEMPO_CHAIN_IDS = new Set([4217, 42431]);
const TEMPO_DECIMALS = 6;
const MAX_HEADER = 16_384;
const MAX_CHALLENGES = 16;

/** The Payment challenges of a WWW-Authenticate header value: each with its
 *  auth-params and `raw`, the text of that one challenge. Quote-aware and
 *  linear; a header past 16 KB, or a challenge that does not read, gives none. */
export function parseMppChallenges(header) {
  const s = typeof header === "string" ? header : "";
  if (!s || s.length > MAX_HEADER) return [];
  // Split on commas outside quotes into items; a new challenge starts at an
  // item that begins with a scheme token followed by a space.
  const items = [];
  let cur = "", inQ = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (inQ) {
      cur += ch;
      if (ch === "\\" && i + 1 < s.length) { cur += s[++i]; continue; }
      if (ch === '"') inQ = false;
      continue;
    }
    if (ch === '"') { inQ = true; cur += ch; continue; }
    if (ch === ",") { items.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (inQ) return [];
  if (cur.trim()) items.push(cur.trim());
  const out = [];
  let ch = null;
  const PARAM = /^([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s",]+))$/;
  for (const item of items) {
    const m = /^([A-Za-z][A-Za-z0-9_-]*)\s+(.+)$/.exec(item);
    let param = item;
    if (m && !/^[A-Za-z][A-Za-z0-9_-]*\s*=/.test(item)) {
      if (ch) out.push(ch);
      ch = /^payment$/i.test(m[1]) ? { params: {}, parts: [] } : { skip: true, params: {}, parts: [] };
      param = m[2];
    }
    if (!ch) continue;
    const p = PARAM.exec(param);
    if (!p) { ch.bad = true; continue; }
    const key = p[1].toLowerCase();
    if (Object.hasOwn(ch.params, key)) { ch.bad = true; continue; }
    ch.params[key] = p[2] !== undefined ? p[2].replace(/\\(.)/g, "$1") : p[3];
    ch.parts.push(param);
  }
  if (ch) out.push(ch);
  return out.filter((c) => !c.skip && !c.bad).slice(0, MAX_CHALLENGES).map((c) => ({ ...c.params, raw: `Payment ${c.parts.join(", ")}` }));
}

function b64urlJson(v) {
  try { return JSON.parse(Buffer.from(String(v || ""), "base64url").toString("utf8")); } catch { return null; }
}

/** A charge challenge priced: { challenge, usd, amount, currency, recipient,
 *  chainId, method }, or null when it is not a charge or cannot be priced. */
export function mppOption(challenge) {
  if (!challenge || String(challenge.intent || "").toLowerCase() !== "charge") return null;
  const req = b64urlJson(challenge.request);
  if (!req || typeof req !== "object") return null;
  const amount = req.amount;
  if ((typeof amount !== "string" && typeof amount !== "number") || !/^\d{1,30}$/.test(String(amount))) return null;
  const chainId = Number(req.methodDetails?.chainId ?? req.chainId);
  if (!Number.isSafeInteger(chainId) || typeof req.currency !== "string") return null;
  const method = String(challenge.method || "").toLowerCase();
  let decimals = null;
  if (method === "evm") decimals = knownAsset(`eip155:${chainId}`, req.currency)?.decimals ?? null;
  else if (method === "tempo" && TEMPO_CHAIN_IDS.has(chainId) && TEMPO_DOLLAR_TOKENS.some((a) => a.toLowerCase() === req.currency.toLowerCase())) decimals = TEMPO_DECIMALS;
  if (decimals == null) return null;
  const md = req.methodDetails;
  if (md && typeof md === "object" && Array.isArray(md.splits) && md.splits.length) return null; // a split pays others too
  return { challenge, usd: Number(amount) / 10 ** decimals, amount: String(amount), currency: req.currency, recipient: typeof req.recipient === "string" ? req.recipient : null, chainId, method };
}

/** The USD value of one MPP charge challenge, or null when it cannot be read. */
export function mppChallengeUsd(challenge) {
  return mppOption(challenge)?.usd ?? null;
}

/** The MPP challenges a response's WWW-Authenticate header carries. */
export function mppChallengesOf(res) {
  return parseMppChallenges(res?.headers?.get?.("www-authenticate") || "");
}

/** True when `c` can sign an MPP credential (an mppx client or our own signer). */
export const isMppClient = (c) => !!c && typeof c.createCredential === "function";

/** Why `credential` does not pay exactly `opt`, or null when it does. */
export function credentialProblem(credential, opt) {
  const m = /^Payment\s+([A-Za-z0-9_-]+={0,2})$/i.exec(String(credential || "").trim());
  if (!m) return "the credential is not a Payment credential";
  const body = b64urlJson(m[1]);
  const ch = body?.challenge;
  if (!ch || typeof ch !== "object" || !body.payload || typeof body.payload !== "object") return "the credential does not decode";
  const c = opt.challenge;
  if (String(ch.id) !== String(c.id) || String(ch.method) !== String(c.method) || String(ch.intent) !== String(c.intent)) return "the credential answers another challenge than the one checked";
  const req = typeof ch.request === "string" ? b64urlJson(ch.request) : ch.request;
  if (!req || String(req.amount) !== opt.amount) return "the credential signs another amount than the one checked";
  if (String(req.currency || "").toLowerCase() !== opt.currency.toLowerCase()) return "the credential pays in another currency than the one checked";
  if (String(req.recipient || "").toLowerCase() !== String(opt.recipient || "").toLowerCase()) return "the credential pays another recipient than the one checked";
  return null;
}

/**
 * Pay one MPP challenge of `res` (a 402) with `mppClient`, held to what the
 * caps leave. `allowance()` returns { cap, limit } at this moment; `reserve(usd)`
 * is called synchronously once the challenge fits (before the signer runs, so
 * two calls cannot both pass on one remainder) and returns a release for a
 * signer that fails. Resolves { headers, usd, until } to send, or throws an
 * Error with `.mppRefusal` ({ reason, priceUsd, allowanceUsd, limit, detail })
 * before anything is signed or sent.
 */
export async function payMppChallenge({ res, mppClient, allowance, reserve }) {
  const refuse = (reason, detail, fields = {}) => { const e = new Error(detail); e.mppRefusal = { reason, detail, ...fields }; return e; };
  if (!isMppClient(mppClient)) throw refuse("mpp-client-required", "the 402 asks for an MPP payment and no mppClient was passed");
  const options = mppChallengesOf(res).map(mppOption).filter(Boolean).sort((a, b) => a.usd - b.usd);
  if (!options.length) throw refuse("unknown-asset", "no MPP charge it offers is in a currency this client can price");
  const a = allowance();
  const opt = options.find((o) => o.usd <= a.cap + 1e-9);
  if (!opt) throw refuse("over-cap", `its cheapest MPP charge asks $${options[0].usd}, over the $${a.cap} that ${a.limit || "the cap"} leaves`, { priceUsd: options[0].usd, allowanceUsd: a.cap, limit: a.limit });
  const release = reserve(opt.usd) || (() => {});
  let credential;
  try {
    const single = new Response(null, { status: 402, headers: { "WWW-Authenticate": opt.challenge.raw } });
    credential = await mppClient.createCredential(single);
  } catch (e) {
    release();
    throw e;
  }
  const problem = credentialProblem(credential, opt);
  // Not sent. Its reservation stays: a push-mode signer may have broadcast already.
  if (problem) throw refuse("signed-amount", problem, { priceUsd: opt.usd });
  const exp = Date.parse(String(opt.challenge.expires || ""));
  return { headers: { Authorization: String(credential).trim() }, usd: opt.usd, until: Number.isFinite(exp) ? exp : null, option: opt };
}
