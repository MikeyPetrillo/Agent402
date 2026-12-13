// A payment whose signed transaction is base64 text a rail decodes itself
// (Solana and Stellar `payload.transaction`, Algorand `payload.paymentGroup`)
// is refused at intake when that text holds any character outside the strict
// base64 alphabet (src/payment-header.js transactionEncodingFault): decoders
// disagree on such text (Node 24.24.0 skips a code unit past 0xFF that our
// replay reader takes by its low byte), so the payer, screen, spend ceiling and
// expiry readers could read other bytes than the facilitator verifies and
// settles. Through one PAID-mode server on stub chains (scripts/lib/paid-wires-rig.js):
//   - the outside reviewer's exploit (a code unit past 0xFF inside an
//     otherwise valid Algorand payment) is answered 402 transaction-encoding
//     before any verify: the facilitator is never asked, nothing settles, the
//     handler never runs, and the refusal record names the reason;
//   - the same for Solana and Stellar, and for "-", whitespace and an inner "=";
//   - Tempo's signed transaction is hex read by one decoder that refuses a
//     non-hex character: the same exploit there is refused and not settled;
//   - controls: a canonical payment on every rail is verified, settled and
//     served exactly as before, and an EVM payment carrying a stray
//     `transaction` field is not read by the rule.
//
//   node scripts/test-transaction-encoding-intake.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports
import "./lib/file-mode.js";
import { bootPaidWires, sleep } from "./lib/paid-wires-rig.js";

let pass = 0, fail = 0, rig = null;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const ROUTE = { method: "POST", path: "/api/hash", body: { text: "hello" } };
const decode = (h) => JSON.parse(Buffer.from(h, "base64").toString("utf8"));
const encode = (o) => Buffer.from(JSON.stringify(o), "utf8").toString("base64");
// Second spellings of the same length class as the text, so only the
// alphabet rule can refuse them: one character replaced by the code unit 0x100
// above it (the low-byte reader reads the same bytes, Node 24.24.0 skips it),
// a "+" or "/" in its URL-safe spelling (Node reads both alike), four line
// breaks, and "====" inside the text.
const mid = (t) => t.length >> 1;
const SPELLINGS = [
  ["a code unit past 0xFF", (t) => t.slice(0, mid(t)) + String.fromCharCode(0x100 | t.charCodeAt(mid(t))) + t.slice(mid(t) + 1)],
  ["a URL-safe character", (t) => (/[+/]/.test(t) ? t.replace(/[+/]/, (c) => (c === "+" ? "-" : "_")) : null)],
  ["line breaks", (t) => t.slice(0, mid(t)) + "\n\n\n\n" + t.slice(mid(t))],
  ["an inner '===='", (t) => t.slice(0, mid(t)) + "====" + t.slice(mid(t))],
];
// The Tempo exploit: one character inserted in the middle.
const insert = (t, c) => t.slice(0, t.length >> 1) + c + t.slice(t.length >> 1);

try {
  rig = await bootPaidWires({ label: "tx-encoding" });
  const view = async (qs = "") => (await rig.operator(`/__operator/refusals.json${qs}`)) || {};
  const counts = () => ({ verifies: rig.st.verifies, settleAttempts: rig.st.settleAttempts, settled: rig.st.settled });

  const respell = {
    avm: (p, f) => { const e = f(p.payload.paymentGroup[0]); return e == null ? null : { ...p, payload: { ...p.payload, paymentGroup: [e] } }; },
    svm: (p, f) => { const t = f(p.payload.transaction); return t == null ? null : { ...p, payload: { ...p.payload, transaction: t } }; },
    stellar: (p, f) => { const t = f(p.payload.transaction); return t == null ? null : { ...p, payload: { ...p.payload, transaction: t } }; },
  };
  let refusedSoFar = 0;
  for (const wire of ["avm", "svm", "stellar"]) {
    // Control first: the canonical payment is verified, settled and served.
    const cw = await rig.wallet(wire);
    rig.fund(cw, (await rig.priceOf(cw, ROUTE)) * 10n);
    const c0 = counts();
    const good = await rig.pay(cw, ROUTE);
    ok(good.status === 200 && rig.outcomesOf(cw).settled === 1 && rig.st.verifies > c0.verifies, `${wire}: control: a canonical payment is verified, settled and served (${good.status}, ${JSON.stringify(rig.outcomesOf(cw))})`);

    for (const [label, f] of SPELLINGS) {
      const w = await rig.wallet(wire);
      rig.fund(w, (await rig.priceOf(w, ROUTE)) * 10n);
      let spelled = null;
      // A fresh signature until the text holds what the spelling replaces.
      for (let i = 0; i < 8 && !spelled; i++) spelled = respell[wire](decode((await rig.credentialFor(w, ROUTE))["payment-signature"]), f);
      if (!spelled) { ok(false, `${wire}: ${label}: no signed text held a character to respell`); continue; }
      const before = counts();
      const r = await rig.send(ROUTE, { "payment-signature": encode(spelled) });
      const after = counts();
      refusedSoFar++;
      ok(r.status === 402 && r.json?.reason === "transaction-encoding" && r.json?.retry === "rebuild-payment", `${wire}: ${label} in the transaction text is refused transaction-encoding (${r.status}, ${r.json?.reason})`);
      ok(after.verifies === before.verifies && after.settleAttempts === before.settleAttempts && after.settled === before.settled && rig.outcomesOf(w).settled === 0, `${wire}: ${label}: refused before verify, nothing settled (${JSON.stringify(before)} -> ${JSON.stringify(after)})`);
      ok(!r.json?.hash && typeof r.json?.hint === "string" && /standard base64/.test(r.json.hint), `${wire}: ${label}: not served, the hint names the encoding to send`);
    }
  }
  await sleep(250);
  const rows = (await view("?reason=transaction-encoding")).rows || [];
  const n = rows.reduce((t, x) => t + (x.count || 0), 0);
  ok(n === refusedSoFar && rows.every((x) => x.rail === "x402"), `the refusal record counts every one under transaction-encoding on the x402 rail (${n}/${refusedSoFar})`);
  const nets = new Set(rows.map((x) => x.headerStructure?.network).filter(Boolean));
  ok(rows.every((x) => x.headerStructure?.x402Version === 2 && x.headerStructure?.scheme === "exact" && !x.headerShape) && nets.has("stellar:pubnet") && nets.has("solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"), `and keeps each one's structure (version, scheme, network), with no unread shape (${[...nets].join(", ")})`);

  // Tempo: the signed transaction is hex; ox refuses a non-hex character, the
  // same function every reader and the relay path use, so nothing settles.
  {
    const tw = await rig.wallet("tempo");
    rig.fund(tw, (await rig.priceOf(tw, ROUTE)) * 10n);
    const good = await rig.pay(tw, ROUTE);
    ok(good.status === 200 && rig.outcomesOf(tw).settled === 1, `tempo: control: a canonical pull credential is settled and served (${good.status}, ${JSON.stringify(rig.outcomesOf(tw))})`);
    const bw = await rig.wallet("tempo");
    rig.fund(bw, (await rig.priceOf(bw, ROUTE)) * 10n);
    const cred = rig.Credential.deserialize((await rig.credentialFor(bw, ROUTE)).Authorization);
    const bad = rig.Credential.serialize({ challenge: cred.challenge, payload: { ...cred.payload, signature: insert(cred.payload.signature, "\u0155") } });
    const r = await rig.send(ROUTE, { Authorization: bad });
    ok(r.status >= 400 && r.status < 500 && !r.json?.hash && rig.outcomesOf(bw).settled === 0 && rig.outcomesOf(bw).attempts === 0, `tempo: a code unit past 0xFF in the signed transaction is refused, never settled (${r.status}, ${r.text.slice(0, 160)}, ${JSON.stringify(rig.outcomesOf(bw))})`);
  }

  // An EVM payment is not read by the rule: a stray `transaction` field beside
  // its authorization is verified and settled as before.
  {
    const ew = await rig.wallet("evm");
    rig.fund(ew, (await rig.priceOf(ew, ROUTE)) * 10n);
    const p = decode((await rig.credentialFor(ew, ROUTE))["payment-signature"]);
    const r = await rig.send(ROUTE, { "payment-signature": encode({ ...p, payload: { ...p.payload, transaction: "not base64 \u0155" } }) });
    ok(r.status === 200 && rig.outcomesOf(ew).settled === 1, `control: an EVM payment with a stray transaction field is settled and served (${r.status}, ${JSON.stringify(rig.outcomesOf(ew))})`);
  }
} catch (e) {
  fail++;
  console.error(`FAIL - ${e?.stack || e}`);
  for (const l of (rig?.log() || "").split("\n").filter(Boolean).slice(-25)) console.error("  server:", l.slice(0, 300));
} finally {
  try { await rig?.stop(); } catch (e) { fail++; console.error(`FAIL - ${e?.message || e}`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
