// What makes two payment headers the same payment.
//
// A signed payment carries something only its signer could have made once: the
// paying wallet and a nonce (an EIP-3009 or Permit2 authorization), or a signed
// transaction. That is what is compared, never the header's text, which can be
// written many ways for one payment, nor any field that nobody signed: such a
// field may get a payment turned away, and never makes it another payment. The
// same payment is one payment on every path, under either header name, and
// through MPP.
//
//   id       names the payment (a hash: no wallet and no nonce is kept)
//   also     its other names, when more than one thing in it was signed
//   proof    the signature itself, hashed. Once a payment has settled its
//            wallet and nonce can be read from the chain, so a page that is
//            still owed goes only to a request that carries the same signature
//   expires  when the signature stops being good, in ms (0 when it says none)
//   from     when it was signed or starts being good, in ms (0 when it does not
//            say): it cannot have been taken before that
//
// No node:* imports: the edge gate uses this file too.
import { keccak256Hex } from "./keccak.js";
import { solanaMessage, stellarAuthorizations, algorandTransaction, tempoMessage } from "./signed-bytes.js";

const utf8 = new TextEncoder();
const hash = (text) => keccak256Hex(utf8.encode(text)).slice(2, 42);
const canonical = (v, depth = 0) => {
  if (v === null || typeof v !== "object") return JSON.stringify(v) ?? "null";
  if (depth > 20) return '"deep"';
  if (Array.isArray(v)) return `[${v.map((x) => canonical(x, depth + 1)).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k], depth + 1)}`).join(",")}}`;
};

// One payment can be written many ways that all pay: base64 with or without its
// padding, in the web alphabet, with spaces; hex in either case; and names a
// payment service reads whatever their case. Each is read here to the same
// thing. What cannot be read to one thing is UNREADABLE, never guessed at.
class Unreadable extends Error {}
class Twofold extends Error {}
const unreadable = () => { throw new Unreadable(); };

function bytesOf(b64) {
  // The padding, matched from its first "=": from each one, a long run in the
  // middle of a header would be read again and again.
  const s = String(b64).replace(/\s+/g, "").replace(/(?<!=)=+$/, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!s || !/^[A-Za-z0-9+/]+$/.test(s) || s.length % 4 === 1) unreadable();
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
/** What JSON text says. A name given twice in one object is refused: readers
 *  differ on which of the two counts, and no client writes one. */
function jsonOf(text) {
  const value = JSON.parse(text);
  const open = [];
  for (const [part] of text.matchAll(/"(?:[^"\\]|\\.)*"(?:\s*:)?|[{}]/g)) {
    if (part === "{") open.push(new Set());
    else if (part === "}") open.pop();
    else if (part.endsWith(":")) {
      const name = JSON.parse(part.slice(0, part.lastIndexOf('"') + 1)), names = open[open.length - 1];
      if (names.has(name)) unreadable();
      names.add(name);
    }
  }
  return value;
}
/** An object's fields by name, whatever the case or the separators of the
 *  name. The same name twice is two payments in one. */
function fields(v) {
  const out = new Map();
  for (const [k, value] of Object.entries(v)) {
    const name = k.normalize("NFKC").toLowerCase().replace(/[^a-z0-9]/g, "");
    if (out.has(name)) throw new Twofold();
    if (value !== null && value !== undefined) out.set(name, value);
  }
  return out;
}
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const textOf = (v) => (typeof v === "string" && v.trim() ? v.trim() : unreadable());
const hexOf = (v, digits) => { const m = /^(?:0x)?([0-9a-f]+)$/i.exec(textOf(v)); return m && m[1].length === digits ? m[1].toLowerCase() : unreadable(); };
const hexBytes = (hex) => Uint8Array.from(hex.match(/../g), (x) => parseInt(x, 16));
const hexOrText = (v) => { const t = textOf(v); return /^0x[0-9a-f]+$/i.test(t) ? t.toLowerCase() : t; };
function numberOf(v) {
  if (typeof v === "number" ? !Number.isSafeInteger(v) : typeof v !== "string" || !v.trim()) unreadable();
  try { return BigInt(v).toString(16); } catch { return unreadable(); }
}

/** What was signed in a transaction, as names: one for each authorization in
 *  it. Which network it is for is told by the bytes. The network a payment
 *  names beside it only turns away bytes that are no transaction of it. */
function transactionNames(v, network) {
  const text = textOf(v);
  if (/^0x/i.test(text) && text.length % 2) unreadable();
  const bytes = /^(0x)?([0-9a-f]{2})+$/i.test(text) ? hexBytes(text.replace(/^0x/i, "")) : bytesOf(text);
  const whole = (b) => [keccak256Hex(b).slice(2, 42)];
  const message = solanaMessage(bytes);
  if (message) return whole(message);
  const signers = stellarAuthorizations(bytes);
  if (signers) return signers.length ? signers.map((s) => hash(`stellar ${s}`)) : unreadable();
  if (/^(solana|stellar)/i.test(network)) unreadable();
  // A transaction that is itself written as JSON, its signature beside it.
  if (bytes[0] === 0x7b) {
    let inner = null;
    try { inner = jsonOf(new TextDecoder().decode(bytes)); } catch { unreadable(); }
    const tx = isObject(inner) ? fields(inner).get("transaction") : undefined;
    return whole(utf8.encode(canonical(tx ?? unreadable())));
  }
  return whole(bytes);
}
/** The same for an Algorand group: which of it is the payment is told by a
 *  number nobody signed, so each transaction that is signed counts. */
function groupNames(group) {
  if (!Array.isArray(group) || !group.length || group.length > 16) unreadable();
  const all = group.map((t) => algorandTransaction(bytesOf(textOf(t))) ?? unreadable());
  const signed = all.filter((t) => t.signed);
  return (signed.length ? signed : all).map((t) => hash(`algorand ${t.says}`));
}

/** The payment a header holds, as an object; null when the header is no x402
 *  payment at all (an owner's own check may know what it is). One that only a
 *  lenient reader would take for a payment is unreadable, and so is one
 *  escaped more than twice over: each layer is another whole reading. */
function readHeader(header, layers = 0) {
  const raw = String(header).trim();
  const parse = (text) => { try { return jsonOf(text); } catch { return unreadable(); } };
  // A payment inside a list, a string or an escaped header is none of a client's.
  const wrapped = (text) => (/["\\](payload|authorization)\\*"/i.test(text) ? unreadable() : null);
  if (raw.startsWith("{")) return parse(raw);
  let text = null;
  try { text = new TextDecoder().decode(bytesOf(raw)).trim(); } catch { /* not base64 */ }
  if (text !== null) return text.startsWith("{") ? parse(text) : wrapped(text);
  if (/%[0-9a-f]{2}/i.test(raw)) { let plain = ""; try { plain = decodeURIComponent(raw); } catch { /* no such thing */ } if (plain && (layers >= 2 || readHeader(plain, layers + 1))) unreadable(); }
  for (const part of [raw, ...raw.split(/[=,]/)]) {
    const s = part.replace(/-/g, "+").replace(/_/g, "/").replace(/[^A-Za-z0-9+/]/g, "");
    try { if (atob(s.slice(0, s.length - (s.length % 4))).trimStart().startsWith("{")) unreadable(); } catch (e) { if (e instanceof Unreadable) throw e; }
  }
  return null;
}

// A client that signs as it is asked to makes a signature good for the seconds
// the terms name, from when it signs: that is when it was made. One that is
// good for longer than that was not signed that way, and says nothing.
const startOf = (a, terms, until) => {
  const after = Number(a.validAfter), asked = Number(terms?.maxTimeoutSeconds);
  const signed = asked > 0 && until > 0 ? until - asked : 0;
  const from = Math.max(after > 0 ? after : 0, signed) * 1000;
  return Number.isFinite(from) && from <= Date.now() + 5000 ? from : 0;
};

/**
 * @param {string} header a PAYMENT-SIGNATURE or X-PAYMENT value
 * @returns {{ id: string, also?: string[], proof: string, expires: number, from: number } | { twofold: true } | { unreadable: true } | { refund: true } | null}
 *   also: further names, when more than one thing in it was signed. It is the
 *   same payment as any that shares a name with it;
 *   null when it is no x402 payment (it is then judged by the payment check
 *   alone); twofold when it carries two payments at once; unreadable when it is
 *   one and cannot be told from another. Neither of those is to be settled;
 *   refund when it asks for a channel's money back, which buys no page.
 */
export function paymentIdentity(header) {
  try {
    const p = readHeader(header);
    if (!isObject(p)) return null;
    const top = fields(p);
    if (!top.has("payload")) return null;
    if (!isObject(top.get("payload"))) return { unreadable: true };
    return identityOf(p, fields(top.get("payload")), top.get("payload"));
  } catch (e) { return e instanceof Twofold ? { twofold: true } : { unreadable: true }; }
}

// Every signed thing in a payment, wherever it stands and whatever stands
// around it. A payment service looks for one under these names. Nothing else in
// a payment is signed, so nothing else has a say in what the payment is: not its
// type, its scheme, its network, nor a field nobody asked for.
//   ids      its names: the payer and a nonce, a transaction's signed message,
//            a channel and the total signed for it
//   money    it moves money by itself; the others draw on a payment channel
//   where    the fields it stands in
function signedParts(raw, network) {
  const found = [];
  const add = (ids, more) => { found.push({ ids: [...new Set(ids)].sort(), money: true, expires: 0, after: 0, ...more }); };
  const channelOf = (v) => { const t = textOf(v); return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(t) ? t : hexOf(t, 64); };
  const authorization = (name, a, around, where) => {
    const own = { where, signature: a.get("signature") ?? around.get("signature") };
    const proof = name === "authorization" && a.has("channelid") && a.has("requestid");
    if (proof) add([hash(`proof ${channelOf(a.get("channelid"))} ${textOf(a.get("requestid"))}`)], { ...own, money: false });
    const until = Number(a.get("validbefore") ?? a.get("deadline"));
    const witness = a.get("witness");
    const times = { expires: Number.isFinite(until) && until > 0 ? until * 1000 : 0, until, after: a.get("validafter") ?? (isObject(witness) ? fields(witness).get("validafter") : undefined) };
    if (a.has("nonce")) {
      const from = textOf(a.get("from"));
      const payer = /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(from) ? from : hexOf(from, 40);
      add([...new Set(noncesOf(a.get("nonce"), name === "permit2authorization"))].map((n) => hash(`auth ${payer} ${n}`)), { ...own, ...times });
    }
    const deposit = name === "erc3009authorization" && a.has("salt");
    if (deposit) add([hash(`salt ${noncesOf(a.get("salt"))[0]}`)], { ...own, ...times }); // a channel's deposit: its nonce is made from this
    if (!proof && !deposit && !a.has("nonce") && ![...a.keys()].some((k) => AUTHORIZATIONS.has(k))) unreadable();
  };
  const walk = (node, where) => {
    if (where.length > 20) unreadable();
    if (Array.isArray(node)) { for (const x of node) walk(x, [...where, "[]"]); return; }
    if (!isObject(node)) return;
    const body = fields(node);
    for (const [k, v] of body) {
      if (AUTHORIZATIONS.has(k)) { if (!isObject(v)) unreadable(); authorization(k, fields(v), body, where); }
      else if (k === "transaction" || k === "opentransaction") add(transactionNames(v, network), { where });
      else if (k === "paymentgroup") add(groupNames(v), { where });
      else if (k === "voucher") {
        const a = isObject(v) ? fields(v) : unreadable();
        add([hash(`voucher ${channelOf(a.get("channelid"))} ${numberOf(a.get("maxclaimableamount"))}`)], { where, money: false, signature: a.get("signature") });
      } else if (k === "permissioncontext") { const t = /^0x[0-9a-f]+$/i.test(textOf(v)) ? textOf(v).toLowerCase() : unreadable(); add([hash(`permission ${t}`)], { where, signature: t }); }
      walk(v, [...where, k]);
    }
  };
  walk(raw, []);
  // The same thing written twice is one.
  return [...new Map(found.map((f) => [f.ids.join(), f])).values()];
}
// 32 bytes in an authorization, a number in a permit: read as a number both.
// Sixty-four digits without "0x" are the hex of 32 bytes, whichever digits they
// are. In a permit they may be a decimal number too, and then both count.
const noncesOf = (v, permit = false) => {
  if (typeof v !== "string" || !/^[0-9a-f]{64}$/i.test(v.trim())) return [numberOf(v)];
  const hex = numberOf(`0x${v.trim()}`);
  return permit && !/[a-f]/i.test(v) ? [numberOf(v), hex] : [hex];
};
const AUTHORIZATIONS = new Set(["authorization", "permit2authorization", "erc3009authorization"]);

function identityOf(p, body, raw) {
  const network = String((Number(p.x402Version) === 1 ? p.network : p.accepted?.network ?? p.network) ?? "").trim();
  const parts = signedParts(raw, network);
  if (!parts.length) unreadable();
  const money = parts.filter((f) => f.money), channel = parts.filter((f) => !f.money);
  // A request to get a channel's money back carries the voucher of a payment
  // made before. It is no payment, and never gets a page.
  if (channel.length === 1 && String(body.get("type")).trim().toLowerCase() === "refund" && !money.some((f) => "until" in f)) return { refund: true };
  // One payment is one signed thing, or a channel's deposit with the first
  // voucher on it.
  if (money.length > 1 || channel.length > 1 || (money.length && channel.length && money[0].where[0] !== "deposit")) throw new Twofold();
  const [first] = [...money, ...channel];
  const [id, ...also] = [...money, ...channel].flatMap((f) => f.ids);
  const said = [...money, ...channel].map((f) => (f.signature === undefined ? ("until" in f || !f.money ? canonical(raw) : f.ids.join()) : hexOrText(f.signature).replace(/^0x/i, "").toLowerCase()));
  return { id, ...(also.length ? { also } : {}), proof: hash(said.join(" ")), expires: first.expires, from: "until" in first ? startOf({ validAfter: first.after }, p.accepted, first.until) : 0 };
}

/** What a request that carries both payment headers is: the one payment both
 *  name, or two at once. A payment check may read either. */
export function paymentOfHeaders(first, second) {
  const who = paymentIdentity(first || second);
  if (!first || !second || first === second) return who;
  const other = paymentIdentity(second);
  return who?.id && who.id === other?.id && `${who.also}` === `${other.also}` ? who : { twofold: true };
}
/** Why a payment that is not asked about is turned away, or "". */
export const notTakenUp = (who) => (who?.twofold ? "The payment carries two authorizations at once. Send one."
  : who?.refund ? "This asks for a payment channel's money back, and buys no page. No money was moved."
  : who?.unreadable ? "The payment could not be read, so it was not sent for settlement and no money was moved. Send it as an x402 client writes it." : "");

/** A short name for any text, the same text always the same name. */
export const hashText = (text) => hash(String(text));

/** The name a single-use record keeps a signed Tempo transaction (or the hash
 *  of one) under: its sender and what the sender signed, not the signatures. */
export function signedBytesId(text) {
  const hex = String(text).trim().toLowerCase().replace(/^0x/, "");
  const message = /^7[68]([0-9a-f]{2})+$/.test(hex) ? tempoMessage(hexBytes(hex)) : null;
  return message ? hash(`tempo ${message.sender} ${keccak256Hex(message.message)}`) : hash(hex);
}

const HOUR = 3_600_000;
/** How long a payment that bought its page is remembered: until its signature
 *  stops being good, at least an hour, at most 30 days; a day when it says none. */
export const rememberUntil = (expires, now = Date.now()) => (expires > 0 ? Math.min(Math.max(expires + 60_000, now + HOUR), now + 720 * HOUR) : now + 24 * HOUR);

// Refusals of the payment services, in words a person reads.
const REASONS = [
  [/insufficient_funds|insufficient.{0,12}(balance|funds)|exceeds balance/i, "the paying wallet does not hold enough of the token"],
  [/insufficient_allowance|allowance/i, "the paying wallet has not approved the token for this payment"],
  [/nonce.{0,24}(used|spent)|nonce_reused|already.{0,12}(used|settled|spent)|authorization.{0,12}used/i, "this payment was already used"],
  [/valid_before|expired|deadline/i, "the payment's time ran out before it was settled"],
  [/valid_after|not.yet.valid/i, "the payment is not valid yet"],
  [/signature/i, "the signature does not match the payment"],
  [/recipient|pay_?to/i, "the payment names another wallet than this site's"],
  [/value|amount/i, "the payment is for another amount than this page's price"],
  [/network|chain/i, "the payment is for another network than this page takes"],
  [/simulation/i, "a trial run of the transfer failed"],
];
/** A plain reason for a refusal code, the code itself at the end. */
export function plainRefusal(code) {
  const c = String(code || "").replace(/[^\x20-\x7e]/g, " ").trim().slice(0, 120);
  const known = REASONS.find(([re]) => re.test(c));
  return known ? `${known[1]} (${c})` : c ? `the payment service refused it (${c})` : "the payment service refused it and gave no reason";
}
