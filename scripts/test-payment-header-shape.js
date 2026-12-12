// An x402 payment header that did not decode: its coarse shape, and the safe
// variants read as a payment.
//
//   - every shape in the closed set is named for a header of that shape, and
//     the length band for each length boundary; neither carries any part of
//     the value;
//   - raw JSON and a percent-escaped copy (of base64 or of raw JSON) are read
//     only when they hold a well-formed payment, and intake rewrites them to
//     the canonical base64; a variant of anything else is still dropped;
//   - control: a standard base64 header is rewritten to the same bytes as
//     before, and a request with no payment header is untouched;
//   - the malformed-header 402 detail names the shape and what to send;
//   - a quoted payment is read, and a v2 payment under X-PAYMENT alone is
//     carried under PAYMENT-SIGNATURE too (a v1 one is not);
//   - the structure of a header refused unread: header, encoding, key names,
//     version, scheme and network, nothing from inside the payload.
//
//   node scripts/test-payment-header-shape.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { paymentHeaderShape, paymentHeaderShapeOf, paymentHeaderStructure, headerLengthBand, HEADER_SHAPES, HEADER_LENGTH_BANDS, HEADER_ENCODINGS } from "../src/payment-header-shape.js";
import { canonicalizePaymentHeaders, parsePaymentHeaderVariant, isWellFormedPayment, encodePaymentHeader, decodePaymentHeader } from "../src/payment-header.js";
import { classifyPaymentRejection } from "../src/payment-reject.js";
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const PAY = { x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453", amount: "1000", payTo: "0x" + "cd".repeat(20) }, payload: { signature: "0x" + "11".repeat(65), authorization: { from: "0x" + "ab".repeat(20), to: "0x" + "cd".repeat(20), value: "1000", validAfter: "0", validBefore: "9999999999", nonce: "0x" + "fe".repeat(32) } } };
// A note whose length makes the base64 carry padding and a "/" or "+", so its
// percent-escaped copy differs from it.
for (let i = 0; i < 12; i++) { PAY.note = "~?>".repeat(4) + "x".repeat(i); const b = Buffer.from(JSON.stringify(PAY)).toString("base64"); if (b.endsWith("=") && /[+/]/.test(b)) break; }
const JSON_TEXT = JSON.stringify(PAY);
const STD = Buffer.from(JSON_TEXT).toString("base64");
if (!(STD.endsWith("=") && /[+/]/.test(STD))) throw new Error("the payment under test needs padding and a + or / in its base64");

// ---- 1. shapes ---------------------------------------------------------------
const cases = {
  empty: ["   ", "\t"],
  "raw-json": ['{"x402Version":2', "[1,2,3]", ' {"a":1} '],
  "url-encoded": [encodeURIComponent(STD) + "%3D", "eyJh%3D%3D"],
  "scheme-prefixed": ["Bearer abc.def", "x402 eyJhbGciOi"],
  "jwt-like": ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln", "aaa.bbb."],
  hex: ["0x" + "ab".repeat(40), "deadbeef"],
  base64url: [Buffer.from("not json at all??>").toString("base64url"), "ab-cd_ef"],
  "base64-of-non-json": [Buffer.from("not json").toString("base64"), "QUJD"],
  other: ["!!!garbage", "a,b", "abc~def"],
};
for (const [shape, values] of Object.entries(cases)) {
  ok(HEADER_SHAPES.includes(shape), `"${shape}" is in the closed set`);
  for (const v of values) ok(paymentHeaderShapeOf(v) === shape, `${JSON.stringify(v.slice(0, 40))} reads as ${shape} (${paymentHeaderShapeOf(v)})`);
}
ok(HEADER_SHAPES.every((s) => s in cases), "every shape in the closed set has a case");
ok(paymentHeaderShapeOf(null) === "other" && paymentHeaderShapeOf(42) === "other" && paymentHeaderShapeOf({ toString: null }) === "other", "a value that is not text reads as other, never throws");
ok(paymentHeaderShapeOf("﻿{\"a\":1}") === "raw-json", "a leading byte order mark is not part of the shape");
ok(paymentHeaderShapeOf("abc") === "base64-of-non-json" && paymentHeaderShapeOf("abcde") === "base64-of-non-json", "odd hex-looking or short base64 text is base64, not hex");

const bands = [[0, "lt64"], [63, "lt64"], [64, "64-511"], [511, "64-511"], [512, "512-2047"], [2047, "512-2047"], [2048, "2048-8191"], [8191, "2048-8191"], [8192, "8192+"], [100_000, "8192+"]];
for (const [n, band] of bands) ok(headerLengthBand(n) === band && HEADER_LENGTH_BANDS.includes(band), `length ${n} is band ${band}`);
const secret = "{\"x402Version\":2,\"marker\":\"SECRET-VALUE-0123\"";
const s = paymentHeaderShape(secret);
ok(Object.keys(s).join(",") === "shape,lengthBand" && HEADER_SHAPES.includes(s.shape) && HEADER_LENGTH_BANDS.includes(s.lengthBand) && !JSON.stringify(s).includes("SECRET") && !JSON.stringify(s).includes("x402Version"),
  `the shape holds two closed-set words and nothing of the value (${JSON.stringify(s)})`);
// A long hostile value is read in bounded time.
{
  const t0 = oursMs();
  for (const v of ["a".repeat(300_000) + "!", "Bearer " + "a ".repeat(100_000), "a.".repeat(100_000), "%".repeat(200_000), "0x" + "a".repeat(200_001)]) paymentHeaderShape(v);
  const ms = oursMs() - t0;
  ok(ms < 500, `long hostile values are shaped in bounded time (${ms.toFixed(1)} ms)`);
}

// ---- 2. safe variants ---------------------------------------------------------
const req = (h) => { const headers = { ...h }; return { headers, header: (n) => headers[String(n).toLowerCase()] }; };
ok(isWellFormedPayment(PAY), "the payment under test is well formed");
ok(!isWellFormedPayment({ ...PAY, x402Version: 3 }) && !isWellFormedPayment({ ...PAY, payload: "x" }) && !isWellFormedPayment({ x402Version: 2, payload: {} }) && !isWellFormedPayment({ x402Version: 2, accepted: { scheme: "exact" }, payload: {} }) && !isWellFormedPayment([PAY]) && !isWellFormedPayment(null),
  "a version other than 1 or 2, a payload that is not an object, or no scheme or network is not well formed");
ok(isWellFormedPayment({ x402Version: 1, scheme: "exact", network: "base", payload: {} }), "a v1 payment names its scheme and network at the top level");

const variants = {
  "raw-json": JSON_TEXT,
  "raw-json with whitespace": `  ${JSON.stringify(PAY, null, 0)}  `,
  "url-encoded base64": encodeURIComponent(STD),
  "url-encoded raw JSON": encodeURIComponent(JSON_TEXT),
  "url-encoded padded base64url": encodeURIComponent(Buffer.from(JSON_TEXT).toString("base64").replace(/\+/g, "-").replace(/\//g, "_")),
  "quoted base64": `"${STD}"`,
  "quoted url-encoded base64": `"${encodeURIComponent(STD)}"`,
};
for (const [name, value] of Object.entries(variants)) {
  ok(decodePaymentHeader(value) === null, `${name} is not the standard encoding (the standard reader does not take it)`);
  const v = parsePaymentHeaderVariant(value);
  ok(v && JSON.stringify(v.payload) === JSON_TEXT, `${name} is read as the payment (${v?.variant})`);
  for (const hname of ["payment-signature", "x-payment"]) {
    const r = req({ [hname]: value });
    const out = canonicalizePaymentHeaders(r);
    ok(out === "canonical" && r.headers[hname] === encodePaymentHeader(PAY) && !Object.hasOwn(r, "__paymentHeaderAsSent"),
      `${name} in ${hname} is rewritten at intake to the canonical base64 (${out})`);
  }
}
const notPayments = {
  "raw JSON that is not a payment": JSON.stringify({ hello: "world" }),
  "raw JSON with no payload": JSON.stringify({ x402Version: 2, accepted: PAY.accepted }),
  "raw JSON array": JSON.stringify([PAY]),
  "truncated raw JSON": JSON_TEXT.slice(0, -1),
  "url-encoded junk": "%7Bnot%20json",
  "url-encoded non-payment JSON": encodeURIComponent(JSON.stringify({ x402Version: 2 })),
  "broken percent escape": "%E0%A4%A",
  hex: Buffer.from(JSON_TEXT).toString("hex"),
  "jwt-like": "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2ln",
  "oversized raw JSON": JSON.stringify({ ...PAY, pad: "x".repeat(20_000) }),
  "quoted non-payment base64": `"${Buffer.from(JSON.stringify({ hello: "world" })).toString("base64")}"`,
  "quoted raw JSON": `"${JSON_TEXT}"`,
  "two pairs of quotes": `""${STD}""`,
  "one quote": `"${STD}`,
};
for (const [name, value] of Object.entries(notPayments)) {
  ok(parsePaymentHeaderVariant(value) === null, `${name} is not read as a payment`);
  const r = req({ "payment-signature": value });
  ok(canonicalizePaymentHeaders(r) === "dropped" && !("payment-signature" in r.headers) && r.__paymentHeaderAsSent === value, `${name} is dropped at intake, the value as sent kept for the hint`);
}

// ---- 3. control: the standard header is untouched ---------------------------------
{
  const r = req({ "payment-signature": STD });
  ok(canonicalizePaymentHeaders(r) === "canonical" && r.headers["payment-signature"] === STD && !Object.hasOwn(r, "__paymentHeaderAsSent"), "a standard base64 header is read and left byte-identical");
  const url = Buffer.from(JSON_TEXT).toString("base64url");
  const r2 = req({ "payment-signature": url });
  ok(canonicalizePaymentHeaders(r2) === "canonical" && r2.headers["payment-signature"] === STD, "a base64url header reads as before (the standard reader takes it)");
  const r3 = req({ accept: "*/*" });
  ok(canonicalizePaymentHeaders(r3) === "none" && JSON.stringify(r3.headers) === JSON.stringify({ accept: "*/*" }), "a request with no payment header is untouched");
}

// ---- 3b. a v2 payment under X-PAYMENT alone is carried to PAYMENT-SIGNATURE ---------
{
  const r = req({ "x-payment": STD });
  ok(canonicalizePaymentHeaders(r) === "canonical" && r.headers["payment-signature"] === STD && r.headers["x-payment"] === STD, "a v2 payment under X-PAYMENT alone is also carried under PAYMENT-SIGNATURE, the same bytes");
  const v1 = encodePaymentHeader({ x402Version: 1, scheme: "exact", network: "base", payload: PAY.payload });
  const r1 = req({ "x-payment": v1 });
  ok(canonicalizePaymentHeaders(r1) === "canonical" && !("payment-signature" in r1.headers), "control: a v1 payment under X-PAYMENT is left where it is (the version check refuses it)");
  const other = encodePaymentHeader({ ...PAY, note: "other" });
  const r2 = req({ "payment-signature": STD, "x-payment": other });
  ok(canonicalizePaymentHeaders(r2) === "canonical" && r2.headers["payment-signature"] === STD && r2.headers["x-payment"] === other, "control: a request that names both keeps both as sent");
  const rq = req({ "payment-signature": `"${STD}"` });
  ok(canonicalizePaymentHeaders(rq) === "canonical" && rq.headers["payment-signature"] === STD, "a quoted payment is rewritten to the canonical bytes");
}

// ---- 4. the malformed-header detail says what to send ---------------------------------
{
  const PR = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [PAY.accepted] })).toString("base64");
  const hexHeader = Buffer.from(JSON_TEXT).toString("hex");
  const why = classifyPaymentRejection({ paymentHeader: hexHeader, paymentRequiredHeader: PR });
  ok(why?.reason === "malformed-header" && why.headerShape === "hex" && /reads as hex/.test(why.detail) && /base64 of its JSON/.test(why.detail) && /PAYMENT-SIGNATURE/.test(why.detail) && /X-PAYMENT/.test(why.detail),
    `the detail names the shape and what to send (${why?.detail})`);
  ok(!why.detail.includes(hexHeader.slice(0, 16)), "the detail carries no part of the header");
  const good = classifyPaymentRejection({ paymentHeader: STD, paymentRequiredHeader: PR });
  ok(good?.reason !== "malformed-header", `control: a standard header is not called malformed (${good?.reason ?? "no refusal"})`);
}

// ---- 5. the structure of a header refused unread ---------------------------------------
{
  const SIG = PAY.payload.signature, FROM = PAY.payload.authorization.from;
  const v1 = { x402Version: 1, scheme: "exact", network: "base", payload: PAY.payload };
  const cases = [
    [encodePaymentHeader(v1), "base64", "network,payload,scheme,x402Version", 1, "exact", "base"],
    [JSON.stringify({ x402Version: 2, accepted: { scheme: "exact", network: "eip155:8453" }, payloadd: { signature: SIG } }), "json", "accepted,payloadd,x402Version", 2, "exact", "eip155:8453"],
    [encodeURIComponent(JSON.stringify({ x402Version: 2, foo: 1 })), "url-encoded", "foo,x402Version", 2, null, null],
    [`"${encodePaymentHeader({ hello: 1 })}"`, "quoted", "hello", null, null, null],
    ["deadbeef", "base64", "", null, null, null],
    ["!!!", "other", "", null, null, null],
  ];
  for (const [v, enc, keys, ver, scheme, network] of cases) {
    const st = paymentHeaderStructure(v, { header: "x-payment" });
    ok(st.encoding === enc && HEADER_ENCODINGS.includes(st.encoding) && st.keys.join(",") === keys && st.x402Version === ver && st.scheme === scheme && st.network === network && st.header === "x-payment",
      `structure of a ${enc} header: ${JSON.stringify(st)}`);
    ok(!JSON.stringify(st).includes(SIG.slice(2, 20)) && !JSON.stringify(st).includes(FROM.slice(2)), `and nothing from inside its payload (${enc})`);
  }
  const hostile = paymentHeaderStructure(JSON.stringify({ x402Version: "2; drop", scheme: "<b>", network: "x".repeat(200), ["bad key"]: 1, ["$k"]: 1, ...Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${String(i).padStart(2, "0")}`, i])) }), { header: "authorization" });
  ok(hostile.header === null && hostile.x402Version === "other" && hostile.scheme === null && hostile.network === null && hostile.keys.length === 12 && hostile.otherKeys === 13, `caller-chosen words outside the patterns are not kept (${JSON.stringify(hostile)})`);
  ok(paymentHeaderStructure(null).encoding === "other" && paymentHeaderStructure({ toString: null }).keys.length === 0, "a value that is not text reads as other, never throws");
  const t0 = oursMs();
  for (const v of ["{" + "\"a\":1,".repeat(50_000), "%7B".repeat(50_000), "\"" + "a".repeat(200_000) + "\""]) paymentHeaderStructure(v);
  ok(oursMs() - t0 < 500, "long hostile values are read in bounded time");
  // The classifier reads by the intake's rules: a quoted junk value is malformed, not "unclassified".
  const PRH = Buffer.from(JSON.stringify({ x402Version: 2, accepts: [PAY.accepted] })).toString("base64");
  ok(classifyPaymentRejection({ paymentHeader: `"${STD}x"`, paymentRequiredHeader: PRH })?.reason === "malformed-header", "a value the intake could not read is malformed-header to the classifier too");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
