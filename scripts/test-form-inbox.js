// Form inboxes (src/form-inbox.js, src/tools/form-inbox-kit.js,
// src/form-inbox-routes.js, src/form-inbox-copy.js), offline. Every rule here
// has a control that is accepted (or kept as sent) beside the case that is
// refused (or masked).
//
//   1. The switch: on exactly with a usable key; closing keeps data served.
//   2. The refusal list of credential-shaped field names (create) and the
//      masks of posted values: a card, an SSN, a private or wallet key and a
//      recovery phrase are replaced by their kind's mask (MASKS) and the post
//      is stored, never refused; each with names and values kept as sent.
//   3. The spec: origins, redirect, retention, field types, a password field.
//   4. Create: the documentation example is answered and stored nowhere; a
//      real one needs a credits key with a proven email; it is kept only when
//      its call settles (the kit's req.__onSettled hook), and the sweep drops
//      a pending one nothing settled.
//   5. The bot-check secret: stored encrypted, never returned, never logged.
//   6. Posts: origin, honeypot, the address limits (no address stored),
//      what a post holds is masked by kind and the post stored (never
//      refused), the bot check (pass, fail, outage),
//      capacity, the post period.
//   7. Reads: the key (and nobody else) reads, filters, pages with a cursor
//      and exports CSV with formula cells neutralized.
//   8. Deletion, takedown and the records hold.
//   9. Retention and the digest (counts only, only to the proven email).
//  10. The file store keeps its records 0600 across a restart.
//  11. The routes, on an app of their own (port 0).
//  12. The legal copy is empty off and present while data is served.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes, createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { join } from "node:path";
import { oursMs } from "./lib/ours-clock.js";

const KEY = "5a".repeat(32);
process.env.FORM_INBOX = "on";
process.env.FORM_INBOX_KEY = KEY;
const sw = await import("../src/form-inbox-switch.js");
const fi = await import("../src/form-inbox.js");
const kit = await import("../src/tools/form-inbox-kit.js");
const copy = await import("../src/form-inbox-copy.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const DAY = 86_400_000;

// ---- 1. the switch ----
ok(!sw.formInboxEnabled({}) && !sw.formInboxDataServed({}), "off by default");
ok(sw.formInboxEnabled({ FORM_INBOX: "on", FORM_INBOX_KEY: KEY }), "control: on with a usable key");
ok(!sw.formInboxEnabled({ FORM_INBOX: "on" }) && !sw.formInboxEnabled({ FORM_INBOX: "on", FORM_INBOX_KEY: "short" }), "on without a usable key is off");
ok(["ON", " on", "yes", "1", "closing"].every((v) => !sw.formInboxEnabled({ FORM_INBOX: v, FORM_INBOX_KEY: KEY })), "only the exact word on takes posts");
ok(sw.formInboxDataServed({ FORM_INBOX: "closing", FORM_INBOX_KEY: KEY }) && !sw.formInboxDataServed({ FORM_INBOX: "closing" }), "closing (with the key) keeps data served for reads and deletes");
ok(sw.formInboxKeyOf({ FORM_INBOX_KEY: Buffer.alloc(32, 7).toString("base64url") })?.length === 32, "control: a base64url key of 32 bytes is read");

// ---- 2. refusal lists ----
const refusedNames = ["password", "confirmPassword", "user_pwd", "passcode", "pin", "cvv", "card_number", "cardNumber", "creditCard", "cc-number", "ssn", "social_security", "api_key", "apiKey", "secret_key", "private_key", "seed_phrase", "mnemonic", "iban", "routing_number", "bank_account", "otp", "taxId", "passport_number", "security_code"];
const acceptedNames = ["name", "email", "message", "company", "username", "passport_country", "pinned", "spinner", "giftCardMessage", "card_message", "account_type", "phone", "subject", "postcode", "opinion", "keynote"];
const badName = refusedNames.filter((n) => !fi.credentialFieldRule(n));
ok(badName.length === 0, `every credential-shaped field name is refused (${refusedNames.length}; missed: ${badName.join(", ") || "none"})`);
const wrongName = acceptedNames.filter((n) => fi.credentialFieldRule(n));
ok(wrongName.length === 0, `control: ordinary field names pass (${acceptedNames.length}; refused: ${wrongName.join(", ") || "none"})`);
// PEM armor lines are built at run time: no literal private-key header sits in this file.
const PEM = (label) => "-----" + ["BEGIN", label].join(" ") + "-----";
// Nothing is refused for what a value holds: maskValue replaces each card,
// SSN, key and phrase with its kind's mask. `flagged` is a value maskValue
// changes, and what it leaves must read clean (a leftover fails the case).
// credentialValueRule names the kinds other than a card; cardInValue a card.
const leftover = (m, o) => fi.credentialValueRule(m, o) || fi.cardInValue(m);
const flagged = (v, o) => { const m = fi.maskValue(v, o); return m === String(v) ? null : leftover(m, o) ? null : "masked"; };
const cardValues = ["4111 1111 1111 1111", "card 4111-1111-1111-1111 exp", "5555555555554444"];
const refusedValues = ["my ssn is 123-45-6789", PEM("PRIVATE KEY") + "\nMIIE", PEM("RSA PRIVATE KEY")];
const acceptedValues = ["call me at (704) 555-0100", "4111 1111 1111 1112", "order 1234567890123", "2026-12-11", "000-12-3456", "1111111111111111", "Hello, I would like a quote for 12 rooms.", "-----BEGIN PUBLIC KEY-----"];
ok(cardValues.every((v) => fi.cardInValue(v) && !fi.credentialValueRule(v) && fi.maskValue(v).includes(fi.CARD_MASK)), `a card number is read as a card and masked with the card mask (${cardValues.length})`);
ok(fi.maskCardValue("card 4111-1111-1111-1111 exp") === `card ${fi.CARD_MASK} exp` && fi.maskCardValue("hello") === "hello", "a card is replaced by the mask and the rest of the value is kept (control: a value with none is unchanged)");
ok(refusedValues.every((v) => fi.credentialValueRule(v) && flagged(v)) && fi.maskValue(refusedValues[0]) === `my ssn is ${fi.MASKS.ssn}` && fi.maskValue(refusedValues[1]) === fi.MASKS.private_key, `every other credential-shaped value is masked by its kind, never refused (${refusedValues.length})`);
const wrongVal = acceptedValues.filter((v) => flagged(v));
ok(wrongVal.length === 0, `control: ordinary values pass (${acceptedValues.length}; flagged: ${wrongVal.join(" | ") || "none"})`);
// The same values in the forms a visitor's keyboard or a copy from a page gives:
// doubled and no-break spaces, dots, full-width digits, an en dash, no
// separators beside the word that names it, a lowercase key header.
{
  const spaced = ["4111  1111 1111 1111", "4111 1111 1111 1111", "4111 1111 1111 1111", "4111.1111.1111.1111", "4111 - 1111 - 1111 - 1111", "４１１１１１１１１１１１１１１１",
    "my ssn is 123 45 6789", "my ssn is 123456789", "SSN: 123456789", "social security 123456789", "my ssn is 123–45–6789", "123−45−6789", "１２３-45-6789",
    "-----begin " + "private key-----\nMIIE", "-----Begin " + "Rsa Private Key-----"];
  const missed = spaced.filter((v) => !flagged(v));
  ok(missed.length === 0, `credential values in other separator, digit and case forms are read (each masked by its kind) (${spaced.length}; missed: ${missed.join(" | ") || "none"})`);
  ok(fi.credentialValueRule("123456789", { fieldName: "taxpayerSsn" }) === "a social security number" && fi.maskValue("123456789", { fieldName: "taxpayerSsn" }) === fi.MASKS.ssn, "a bare nine-digit number in a field named for an SSN is masked");
  const plain = ["order 123456789", "invoice 987654321 is late", "tracking 123456789012", "123 45 6789 0", "1 123 45 6789", "123-45-6789-1", "4111.1111.1111.1112", "call 704 555 0100", "v1.2.3 build 4.5.6", "room 12. 2 nights. 3 guests.", "-----begin public key-----", "１２３４５"];
  const wrong = plain.filter((v) => flagged(v));
  ok(wrong.length === 0, `control: nine-digit order numbers and other ordinary values are kept as sent (${plain.length}; masked: ${wrong.join(" | ") || "none"})`);
  ok(fi.credentialValueRule("123456789", { fieldName: "orderNumber" }) === null, "control: a bare nine-digit number in an ordinary field is kept");
  ok(fi.valueForRules("４ –") === "4 -", "the rules read NFKC with every space and dash form folded");
}
// Generated: every separator run, every format character and every script's
// digits, on a card, an SSN and a key armor line; controls are dates, times,
// order and phone numbers written the same ways.
{
  const seps = [" ", "  ", ".", "-", "/", "_", "\\", "|", ":", ",", "~", "*", "+", " / ", " - ", ". ", " ", "–", "—"];
  const cf = ["​", "‌", "‍", "⁠", "﻿", "­", "‎", "‪"];
  // The zero of each decimal digit run Unicode lists (\p{Nd}), found by scan.
  const zeros = [];
  for (let cp = 0x80; cp < 0x20000; cp++) { const c = String.fromCodePoint(cp); if (/\p{Nd}/u.test(c) && !/\p{Nd}/u.test(String.fromCodePoint(cp - 1))) zeros.push(cp); }
  const inScript = (s, z) => s.replace(/[0-9]/g, (d) => String.fromCodePoint(z + Number(d)));
  const card = (sep) => ["4111", "1111", "1111", "1111"].join(sep);
  const amex = (sep) => ["3782", "822463", "10005"].join(sep);
  const directed = [];
  for (const s of seps) directed.push(card(s), amex(s), `my ssn is ${["123", "45", "6789"].join(s)}`);
  for (const c of cf) directed.push(["4111", "1111", "1111", "1111"].join(c), `4111${c} 1111 1111 1111`, `my ssn is 123${c}-45-6789`, `-----${["BE", "GIN"].join(c)} PRIVATE${c} KEY-----`);
  for (const z of zeros) directed.push(inScript("4111 1111 1111 1111", z), inScript("my ssn is 123-45-6789", z));
  for (const dashes of ["----", "-----"]) for (const label of ["PRIVATE KEY", "RSA PRIVATE KEY", "EC PRIVATE KEY", "OPENSSH PRIVATE KEY", "ENCRYPTED PRIVATE KEY", "PGP PRIVATE KEY BLOCK"]) for (const cased of [(x) => x, (x) => x.toLowerCase()]) directed.push(cased(`${dashes}${["BEGIN", label].join(" ")}${dashes}\nMIIE`));
  const missed = directed.filter((v) => !flagged(v));
  ok(zeros.length > 50 && directed.length > 250 && missed.length === 0, `generated: cards, SSNs and key armor in ${seps.length} separators, ${cf.length} format characters and ${zeros.length} digit scripts are read (${directed.length}; missed ${missed.length}: ${missed.slice(0, 5).map((v) => JSON.stringify(v)).join(" | ") || "none"})`);
  const controls = [];
  for (const s of seps) controls.push(["2026", "12", "11"].join(s), `${["2026", "12", "11"].join(s)} 10:30 to 12:30`, `order ${["2026", "1211", "0042"].join(s)}`, `call ${["704", "555", "0100"].join(s)}`, `+1 ${["704", "555", "0100"].join(s)} ext 12`, ["4111", "1111", "1111", "1112"].join(s), ["123", "45", "6789", "0"].join(s), `tracking ${["1Z999", "AA1", "0123456784"].join(s)}`);
  for (const z of zeros.slice(0, 40)) controls.push(inScript("order 123456789", z), inScript("2026-12-11 10:30:45", z), inScript("call 704 555 0100", z));
  controls.push("2026-12-11 10:30:45", "2026/12/11 10:30:45 UTC", "12/11/2026 at 10:30", "Mon 2026-12-11, 10:00-12:30, 14:00-16:30", "-----begin public key-----", "----BEGIN CERTIFICATE----", "room 2, floor 3, desk 45", "IP 192.168.100.200");
  const wrongC = controls.filter((v) => flagged(v));
  ok(controls.length > 250 && wrongC.length === 0, `generated control: dates, times, order, phone and tracking numbers in the same forms are kept as sent (${controls.length}; masked ${wrongC.length}: ${wrongC.slice(0, 5).map((v) => JSON.stringify(v)).join(" | ") || "none"})`);
  ok(fi.valueForRules("٤١​१") === "411", "valueForRules maps every script's digits to ASCII and drops format characters");
  const t0 = oursMs();
  fi.maskCardValue("4/".repeat(2500)); fi.maskCardValue("4111/".repeat(1000)); fi.credentialValueRule("4111/".repeat(1000)); fi.credentialValueRule("123/45/".repeat(700)); fi.credentialValueRule("​".repeat(5000)); fi.credentialValueRule("٤".repeat(5000)); fi.credentialValueRule("---- begin ".repeat(450));
  ok(oursMs() - t0 < 200, `the widened rules stay linear on long hostile values (${Math.round(oursMs() - t0)} ms)`);
}
// Any separator, any key form: a card or an SSN written with any repeated
// separator of up to four characters (a letter at most) is read with every
// separator stripped; a wallet's secret key in hex (with or without 0x), in
// base58 (64 bytes decoded) or as a 64-byte array; a recovery phrase of BIP-39
// English words; an unarmored private key header. Controls: dates, phones,
// order numbers, short hex ids, prose. A 64-hex transaction hash is masked
// like a key in any field (no field name or nearby word exempts it).
// Keys, phrases and armor are built at run time: none sits in this file.
const { BIP39_ENGLISH } = await import("../src/bip39-english.js");
{
  ok(BIP39_ENGLISH.length === 2048 && createHash("sha256").update(BIP39_ENGLISH.join("\n") + "\n").digest("hex") === "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda", "the shipped word list is the BIP-39 English standard file");
  const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b58 = (buf) => { let n = BigInt("0x" + buf.toString("hex")); let out = ""; while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; } for (const x of buf) { if (x === 0) out = "1" + out; else break; } return out; };
  const hex = () => randomBytes(32).toString("hex");
  const phrase = (n, sep = " ") => Array.from({ length: n }, () => BIP39_ENGLISH[randomBytes(2).readUInt16BE() % 2048]).join(sep);
  const begin = (label) => ["BEGIN", label].join(" ");
  const refusedNew = [
    ["4111 // 1111 // 1111 // 1111"], ["4111x1111x1111x1111"], ["④①①① ①①①① ①①①① ①①①①"], ["⁴¹¹¹ ¹¹¹¹ ¹¹¹¹ ¹¹¹¹"],
    ["4\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1\n1"], ["41 11 11 11 11 11 11 11"], ["4111 1111 1111 1111 12/27"], ["3782 _ 822463 _ 10005"],
    ["123 -- 45 -- 6789"], ["123a45a6789 (ssn)"], ["123z45z6789"], ["ssn 123 / 456 / 789"],
    ["0x" + hex()], [hex()], [`my key is ${hex()} thanks`], [b58(randomBytes(64))], [`[${Array.from(randomBytes(64)).join(",")}]`],
    // A hash and a key have one shape, and the owner names the field while the
    // visitor writes the words beside it: a 64-hex or base58 64-byte value is
    // masked in any field after any word (these passed before as hashes).
    ["0x" + hex(), "txHash"], [hex(), "transactionId"], ["0x" + hex(), "blockHash"], [hex(), "tx_id"], [`tx hash: 0x${hex()}`], [`sha256 ${hex()}`], [`receipt ${hex()}`],
    [b58(randomBytes(64)), "txSignature"], [b58(randomBytes(64)), "transaction"], [`signature ${b58(randomBytes(64))}`],
    [phrase(12)], [phrase(24)], [phrase(12, ", ")], [Array.from({ length: 12 }, (_, i) => `${i + 1}. ${BIP39_ENGLISH[(i * 97) % 2048]}`).join("\n")],
    [`${begin("RSA PRIVATE KEY")} ${"MIIEowIBAAKCAQEA"}`], [`${begin("OPENSSH PRIVATE KEY")}\n${"b3BlbnNzaC1rZXktdjE"}`],
  ];
  const missedNew = refusedNew.filter(([v, f = "message"]) => !flagged(v, { fieldName: f }));
  ok(missedNew.length === 0, `cards (masked) and SSNs with any repeated separator, wallet keys in hex, base58 and bytes, recovery phrases and unarmored key headers are masked by kind, never refused (${refusedNew.length}; missed: ${missedNew.map(([v]) => JSON.stringify(v.slice(0, 40))).join(" | ") || "none"})`);
  const passedNew = [
    ["Order 4111-2231-0042"], ["+1 (704) 555-0182"], ["2026-12-11"], ["Mon 2026-12-11, 10:00-12:30, 14:00-16:30"], ["call 704 555 0182 or 704 555 0183"],
    ["IP 192.168.100.200"], ["room 2, floor 3, desk 45"], ["123 or 45 or 6789"], ["4111x1111"],
    [b58(randomBytes(32))], [randomBytes(16).toString("hex"), "txHash"],
    ["ref 9e956a58-e19a-4626-8597-27388d0df35a"], ["order 5E206476E23422E2"], ["order 493124C926903701"],
    ["We begin private key rotation next week."], [begin("PUBLIC KEY") + " MIIBIjANBgkqhkiG9w0B"],
    ["I would like to book a table for six people this Friday evening, ideally near the window, and we may need a high chair too."],
    ["Please find attached the quarterly report; the budget review will happen after the board meeting on Tuesday."],
    [`[${Array.from(createHash("sha256").update("form-inbox list 0").digest()).join(",")}]`], // fixed: lists are read in bulk below
  ];
  const wrongNew = passedNew.filter(([v, f = "message"]) => flagged(v, { fieldName: f }));
  ok(wrongNew.length === 0, `control: dates, phones, order numbers, ids, short hex ids, prose and public keys are kept as sent (${passedNew.length}; masked: ${wrongNew.map(([v]) => JSON.stringify(v.slice(0, 50))).join(" | ") || "none"})`);
  // Ids and order codes (a fixed pseudo-random set, so the run is the same
  // every time): none masked off the card rule. A full 64-hex transaction
  // hash is no longer a control: it is masked like a key, in a hash-named
  // field too. One masked: an order code whose run of 13 to 19 digits
  // touches a letter is read as a card when the run passes the card check
  // ("D4C3580301644942": "x4111111111111111" is a card too), the cost of
  // reading a card written against a letter; held to at most 3 of 6000.
  let wrongRandom = 0, maskedRandom = 0, hashPassed = 0;
  const longRunPasses = (v) => (v.match(/[0-9]{13,19}/g) || []).some((d) => /^[2-68]/.test(d) && [...d].reverse().reduce((s, c, i) => { let x = +c; if (i % 2) { x *= 2; if (x > 9) x -= 9; } return s + x; }, 0) % 10 === 0);
  for (let i = 0; i < 3000; i++) {
    const h = createHash("sha256").update(`form-inbox control ${i}`).digest("hex");
    for (const v of [`ref ${h.slice(0, 32).replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-")}`, `order ${h.slice(32, 48).toUpperCase()}`]) {
      if (fi.credentialValueRule(v)) wrongRandom++;
      else if (fi.cardInValue(v)) { if (longRunPasses(v)) maskedRandom++; else wrongRandom++; }
    }
    if (i < 300 && fi.maskValue("0x" + h, { fieldName: "txHash" }) !== fi.MASKS.private_key) hashPassed++;
  }
  ok(wrongRandom === 0 && maskedRandom <= 3, `control: 3000 ids and order codes are kept (${wrongRandom} masked off the rule; ${maskedRandom} masked for a 13-to-19-digit run that passes the card check, at most 3)`);
  // Lists of numbers ("218,96,189,78,..."): a card in a run is read only in
  // groups of one printed size (one, two or four digits), so a list of mixed
  // lengths is not a card (about one 32-byte list in five was read as one before).
  // What is still masked is a list whose first or last seven or more numbers
  // are all two digits and pass the card check: the card-in-pairs shape itself
  // ("41 11 11 11 11 11 11 11"), kept masked at this cost.
  let listRefused = 0;
  for (let i = 0; i < 2000; i++) {
    const bytes = createHash("sha256").update(`form-inbox list ${i}`).digest();
    if (flagged(`[${Array.from(bytes).join(",")}]`)) listRefused++;
    if (flagged(Array.from(bytes.subarray(0, 12)).join(", "))) listRefused++;
  }
  ok(listRefused <= 20, `control: 4000 lists of numbers are kept but for the card-in-pairs shape (${listRefused} masked, at most 20)`);
  ok(hashPassed === 0, `a 64-hex value in a field named for a transaction hash is masked as a key (${hashPassed} of 300 kept)`);
  // A whole post: every kept value in field order, joined with one space, read
  // by the key, armor and phrase rules, so a value the owner's layout splits
  // across fields is read as one and refused. A card number is never refused
  // (owner decision 2026-12-13): in one field or split across fields it is
  // masked and the post is delivered. Digit-only fields whose digits join to
  // 13 to 19 digits passing the Luhn check are read as a card, as the same
  // digits in one field are (the accepted cost: an honest run of boxes that
  // passes is masked, and still delivered).
  {
    const spec = (names) => fi.parseInboxSpec({ fields: names.map((name) => ({ name, maxLength: 5000 })), allowedOrigins: ["https://shop.test"] });
    const post = (body) => { try { fi.checkPost(spec(Object.keys(body)), body); return null; } catch (e) { return e; } };
    const screen = (body) => fi.screenPost(spec(Object.keys(body)), body);
    // Delivered with the card masked: stored (no refusal), marked masked, and
    // neither any field nor the stored fields joined in field order (filler
    // fields and masks dropped) hold the card's digits; read again, nothing.
    const digitsOf = (vals) => fi.valueForRules(vals.join("")).replace(/[^0-9]/g, "");
    const deliveredMasked = (body, num) => {
      let r;
      try { r = screen(body); } catch { return false; }
      const vals = Object.values(r.fields);
      return r.masked && !digitsOf(vals).includes(num) && vals.every((v) => !digitsOf([v]).includes(num)) && !fi.maskCardPost(vals).masked;
    };
    // Delivered as sent: stored, nothing masked, every field unchanged.
    const intact = (body) => { try { const r = screen(body); return !r.masked && JSON.stringify(r.fields) === JSON.stringify(body); } catch { return false; } };
    const maskedRun = (vals) => fi.maskCardPost(vals).masked;
    const words = phrase(12).split(" ");
    const split = [
      ["12 seed words, one field each", Object.fromEntries(words.map((w, i) => [`word${i + 1}`, w]))],
      ["12 seed words, two fields of six", { first: words.slice(0, 6).join(" "), second: words.slice(6).join(" ") }],
      ["an SSN in three fields 3-2-4", { a: "123", b: "45", c: "6789" }],
      ["a hex key in two halves", (() => { const k = hex(); return { left: k.slice(0, 32), right: k.slice(32) }; })()],
      ["a base58 key in two halves", (() => { const k = b58(randomBytes(64)); return { left: k.slice(0, 40), right: k.slice(40) }; })()],
    ];
    // Delivered with every part masked by its kind's mask: each part field
    // reads exactly that mask, every other field as sent, and the result
    // read again holds nothing to mask.
    const partsMasked = (body, kind, partNames = Object.keys(body)) => {
      let r;
      try { r = screen(body); } catch { return false; }
      const m = fi.MASKS[kind];
      return r.masked && r.kinds.includes(kind) && Object.entries(body).every(([n, v]) => (partNames.includes(n) ? r.fields[n] === m : r.fields[n] === v)) && !fi.maskPost(Object.values(r.fields)).masked;
    };
    const splitKinds = ["recovery_phrase", "recovery_phrase", "ssn", "private_key", "private_key"];
    const through = split.filter(([, body], i) => post(body) !== null || !partsMasked(body, splitKinds[i]));
    ok(through.length === 0, `a value split across fields is delivered with every part masked by its kind, never refused (${split.length}; not masked: ${through.map(([n]) => n).join(" | ") || "none"})`);
    ok(deliveredMasked({ a: "4111", b: "1111", c: "1111", d: "1111" }, "4111111111111111") && post({ a: "4111", b: "1111", c: "1111", d: "1111" }) === null, "a card in four fields of four is delivered with every box masked, never refused");
    const masked4 = screen({ name: "Dana", a: "4111", b: "1111", c: "1111", d: "1111", note: "thanks" });
    ok(masked4.fields.name === "Dana" && masked4.fields.note === "thanks" && [masked4.fields.a, masked4.fields.b, masked4.fields.c, masked4.fields.d].every((v) => v === fi.CARD_MASK), "the masked post keeps every other field as sent; each box reads the mask");
    const honest = [
      { name: "Dana Reyes", email: "dana@shop.test", phone: "(704) 555-0182", date: "2026-12-11", order: "123456789", message: "Please call about order 4111-2231-0042." },
      { year: "2026", month: "12", day: "11", hour: "10", minute: "30", contact: "Sam", phone: "704 555 0100", ext: "12" },
      { qty: "1", sku: "AB-1234", note: "I would like to book a table for six people this Friday evening, ideally near the window." },
    ];
    const wrongPost = honest.filter((b) => !intact(b));
    ok(wrongPost.length === 0, `control: honest multi-field posts are delivered as sent (${honest.length}; changed or refused: ${wrongPost.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);
    // The accepted cost: three or more adjacent digit boxes whose digits pass
    // the card check are masked whatever they are. A booking post whose zip,
    // guests, time, nights and room join to 2820241030245 (13 digits that
    // pass) is delivered with those boxes masked and its other fields as sent.
    const costBody = { first: "Sam", last: "Lee", street: "12 Elm St", zip: "28202", guests: "4", time: "10:30", nights: "2", room: "45" };
    const cost = screen(costBody);
    ok(post(costBody) === null && cost.masked && cost.fields.first === "Sam" && cost.fields.street === "12 Elm St" && !/[0-9]/.test(cost.fields.zip + cost.fields.room), "the accepted cost: five adjacent booking boxes whose digits pass the card check are masked and the post is delivered, never refused");
    // Parts read by shape: an ordinary field the owner places between the
    // parts (an email box, a name, a hidden input) does not hide them. The
    // phrase counts the words of every field whose every word is on the list;
    // the card, SSN and key rules read only the fields of their own shape
    // (all digits, all hex, all base58) in field order, a window of whole fields.
    const k = hex(), s58 = b58(randomBytes(64));
    const between = [
      ["12 seed words, one field each, an email after word six", { ...Object.fromEntries(words.slice(0, 6).map((w, i) => [`word${i + 1}`, w])), email: "jane@mail.test", ...Object.fromEntries(words.slice(6).map((w, i) => [`word${i + 7}`, w])) }],
      ["12 seed words, two fields of six, an email between", { part1: words.slice(0, 6).join(" "), email: "jane@mail.test", part2: words.slice(6).join(" ") }],
      ["12 seed words in four fields, a name and a message between", { a: words.slice(0, 3).join(" "), name: "Jane Roe", b: words.slice(3, 6).join(" "), note: "hello there, see you", c: words.slice(6, 9).join(" "), d: words.slice(9).join(" ") }],
      ["a hex key in two halves, a name between", { k1: k.slice(0, 32), holder: "Jane", k2: k.slice(32) }],
      ["a hex key in four quarters with 0x, a message between", { k1: "0x" + k.slice(0, 16), note: "thanks!", k2: k.slice(16, 32), k3: k.slice(32, 48), k4: k.slice(48) }],
      // Fixed keys whose digits hold a number that passes the card check (one key in some 600).
      ["a hex key whose first half holds a card-shaped run, a name between", { k1: "b51188706371185a9d50db66e37899b1", holder: "Jane", k2: "000afeb58f6524e508e676acc60eda45" }],
      ["a hex key in quarters, one of them mostly a card-shaped run", { k1: "0x233049f81ef929e1", note: "thanks!", k2: "2965429555511e7a", k3: "d0542a7e99d8a989", k4: "48a9397581f3779f" }],
      ["a base58 key in two halves, a message between", { left: s58.slice(0, 40), note: "see attached please", right: s58.slice(40) }],
      ["an SSN 3-2-4 in three fields, a name between", { a: "123", holder: "Jane", b: "45", c: "6789" }],
    ];
    const betweenParts = [
      ["recovery_phrase", words.map((_, i) => `word${i + 1}`)], ["recovery_phrase", ["part1", "part2"]], ["recovery_phrase", ["a", "b", "c", "d"]],
      ["private_key", ["k1", "k2"]], ["private_key", ["k1", "k2", "k3", "k4"]], ["private_key", ["k1", "k2"]], ["private_key", ["k1", "k2", "k3", "k4"]], ["private_key", ["left", "right"]], ["ssn", ["a", "b", "c"]],
    ];
    const hidden = between.filter(([, body], i) => post(body) !== null || !partsMasked(body, ...betweenParts[i]));
    ok(hidden.length === 0, `parts with an ordinary field between them are masked and the post delivered with that field as sent (${between.length}; not masked: ${hidden.map(([n]) => n).join(" | ") || "none"})`);
    const cardsBetween = [
      ["a card in four fields, a name after the second", { n1: "4111", n2: "1111", holder: "Jane", n3: "1111", n4: "1111" }, "4111111111111111"],
      ["a card 4-6-5 in three fields, an email between", { a: "3782", email: "jane@mail.test", b: "822463", c: "10005" }, "378282246310005"],
    ];
    const cardsHidden = cardsBetween.filter(([, body, num]) => !deliveredMasked(body, num));
    ok(cardsHidden.length === 0, `a card in parts with an ordinary field between them is delivered masked (${cardsBetween.length}; not masked: ${cardsHidden.map(([n]) => n).join(" | ") || "none"})`);
    // Controls: ordinary posts with a phone, a zip, an order number, a date and
    // common words that are on the list ("order", "call", "about") are
    // delivered as sent. A free-text field counts toward a phrase only when
    // every word in it is on the list; of 3,506 sentences of three or more
    // words read from this repo's wiki and docs and 60 ordinary contact
    // messages, one was (0.03%), and none of four words or more.
    const ordinary = [
      { name: "Dana Reyes", email: "dana@shop.test", phone: "(704) 555-0182", zip: "28202", order: "100234", date: "2026-12-11", subject: "order", message: "please call me about the order" },
      { topic: "support", subject: "order issue", reason: "damage", message: "Please call me about the order.", phone: "704 555 0100", zip: "28202-1234", qty: "2", when: "12/11/2026" },
      { first: "Sam", city: "Denver", state: "CO", zip: "80202", phone: "303-555-0147", order: "4111", ref: "2231", invoice: "0042", note: "Good morning, I hope you are well." },
      { year: "2026", month: "12", day: "11", order: "12345678", zip: "30301", phone: "4045550123", guests: "4", message: "Can I book a table for six people on Friday evening?" },
      { house: "1208", unit: "4", zip: "28202", order: "5521", tracking: "9400111899223197428490", note: "The link in your email is broken." },
      // An IBAN, a long reference that fails the Luhn check, an address, a
      // booking with a 16-digit tracking number that fails it.
      { name: "Lena", payee: "DE89 3704 0044 0532 0130 00", ref: "REF-2026-000123456789", address: "221B Baker Street, London NW1 6XE", message: "Booking for 2 adults, 3 nights from 14/03/2027." },
      { name: "Omar", tracking: "4111 1111 1111 1112", order: "#20261213-0042", phone: "+44 20 7946 0958", note: "Order 1234567890123 arrived damaged." },
    ];
    const wrongOrd = ordinary.filter((b) => !intact(b));
    ok(wrongOrd.length === 0, `control: ordinary posts with a phone, zip, order number, date, IBAN, address and long references are delivered as sent (${ordinary.length}; changed or refused: ${wrongOrd.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);
    // Decided: a 16-digit tracking or reference number that passes the Luhn
    // check by chance and starts as a card does is masked, and the post is
    // delivered with every other field as sent. Masking is acceptable;
    // refusal is not.
    const chance = { name: "Omar", tracking: "4111 1111 1111 1111", note: "Where is my parcel?" };
    const chanceOut = screen(chance);
    ok(post(chance) === null && chanceOut.masked && chanceOut.fields.tracking === fi.CARD_MASK && chanceOut.fields.note === "Where is my parcel?", "decided: a tracking number that passes the card check is masked, the post delivered (never refused)");
    // Generated contact posts (a fixed pseudo-random set): a phone, a zip, an
    // order number of four to eight digits, a date and a quantity side by
    // side. An independent read of the 3-box rule: whether some run of three
    // or more adjacent all-digit fields (fields with a letter or no digit are
    // skipped) joins to 13 to 19 digits starting 2 to 6 that pass the Luhn check.
    const luhnOk = (d) => [...d].reverse().reduce((s, c, i) => { let x = +c; if (i % 2) { x *= 2; if (x > 9) x -= 9; } return s + x; }, 0) % 10 === 0;
    const longLuhnRun = (vals) => {
      const dv = vals.filter((v) => /[0-9]/.test(v) && !/\p{L}/u.test(v)).map((v) => v.replace(/[^0-9]/g, ""));
      for (let i = 0; i < dv.length; i++) {
        let d = "";
        for (let j = i; j < dv.length; j++) { d += dv[j]; if (d.length > 19) break; if (j - i >= 2 && d.length >= 13 && /^[2-6]/.test(d) && !/^(\d)\1+$/.test(d) && luhnOk(d)) return true; }
      }
      return false;
    };
    let seed = 7;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const dig = (n) => Array.from({ length: n }, () => rnd(10)).join("");
    // These posts are masked at about the Luhn rate of their 3-box runs. Held
    // to the rule: every masked post is a 3-or-more-box run that passes the
    // check or a pair (genPair: a zip or date beside an order whose digits are
    // an issuer's number, never excused since cards are masked), and the
    // total stays under 16%. None is refused.
    let genMasked = 0, genPair = 0, genRefused = 0;
    for (let i = 0; i < 5000; i++) {
      const b = { name: "Dana", email: "d@x.test", phone: `(${2 + rnd(8)}${dig(2)}) ${dig(3)}-${dig(4)}`, zip: dig(5), order: dig(4 + rnd(5)), date: `2026-${String(1 + rnd(12)).padStart(2, "0")}-${String(1 + rnd(28)).padStart(2, "0")}`, qty: String(1 + rnd(9)), message: "please call me about the order" };
      const vals = Object.values(b);
      if (fi.credentialPostRule(vals)) genRefused++;
      if (maskedRun(vals)) { genMasked++; if (!longLuhnRun(vals)) genPair++; }
    }
    ok(genRefused === 0 && genMasked / 5000 < 0.16 && genPair / 5000 < 0.02, `control: 5000 generated contact posts are never refused and masked only by the card rule (${genMasked} masked, ${(100 * genMasked / 5000).toFixed(2)}%, under 16%; ${genPair} with no 3-box run that passes, under 2%)`);
    // The digit-field shape read is linear: twelve fields of digits that end
    // in a letter (a pattern with a digit between two open runs backtracks
    // over each one). Read once to warm, then timed as a mean of five.
    {
      const longVals = Array.from({ length: 12 }, () => "1".repeat(4999) + "a");
      fi.credentialPartsRule(longVals); fi.cardPartFields(longVals);
      const t2 = oursMs();
      for (let i = 0; i < 5; i++) { fi.credentialPartsRule(longVals); fi.cardPartFields(longVals); }
      const per = (oursMs() - t2) / 5;
      ok(per < 20, `twelve 5000-character digit fields ending in a letter are read in under 20 ms a post (${per.toFixed(2)} ms)`);
    }
    // A card split across adjacent digit-only boxes in the layouts card forms
    // use: two or three boxes of any sizes side by side, or boxes of one size
    // of one to four digits with a last box of one to four.
    const splitAt = (num, sizes) => { const out = []; let i = 0; for (const n of sizes) { out.push(num.slice(i, i + n)); i += n; } return Object.fromEntries(out.map((p, j) => [`c${j + 1}`, p])); };
    const boxes = [
      ["two boxes of eight", "4111111111111111", [8, 8]],
      ["two boxes of eight (another brand)", "5555555555554444", [8, 8]],
      ["sixteen one-digit boxes", "4111111111111111", Array(16).fill(1)],
      ["eight two-digit boxes", "4111111111111111", Array(8).fill(2)],
      ["boxes 6 + 10", "4111111111111111", [6, 10]],
      ["boxes 4 + 12", "4111111111111111", [4, 12]],
      ["boxes 12 + 4", "4111111111111111", [12, 4]],
      ["boxes 4-4-8", "4111111111111111", [4, 4, 8]],
      ["boxes 3-3-3-3-4", "4111111111111111", [3, 3, 3, 3, 4]],
      ["boxes 4 + 11 (15 digits)", "378282246310005", [4, 11]],
    ];
    const boxStored = boxes.filter(([, num, sizes]) => !deliveredMasked(splitAt(num, sizes), num));
    ok(boxStored.length === 0, `a card in adjacent digit boxes of any card layout is delivered masked (${boxes.length}; not masked: ${boxStored.map(([n]) => n).join(" | ") || "none"})`);
    // Boxes with a filler field between them (a field with no digit: "-", " ",
    // "x", an email; or a field holding a letter: "v1", "Plan 2", a street),
    // boxes of mixed sizes in any number, and a part shaped like a bare phone:
    // adjacency counts only the all-digit fields.
    {
      const withFill = (num, sizes, fill) => { const out = {}; let i = 0; sizes.forEach((n, j) => { out[`c${j}`] = num.slice(i, i + n); i += n; if (fill != null && j < sizes.length - 1) out[`f${j}`] = fill; }); return out; };
      const filled = [];
      for (const sizes of [[8, 8], [6, 10], [4, 12], [4, 4, 8], [8, 4, 4], [3, 5, 8], [2, 3, 4, 7], [5, 3, 4, 4], [1, 2, 3, 4, 6], [5, 5, 6]]) for (const fill of [null, "-", " ", "x", "a@b.example", "v1", "Plan 2", "12 Elm St"]) filled.push([`${sizes.join("+")} filler ${JSON.stringify(fill)}`, withFill("4111111111111111", sizes, fill), "4111111111111111"]);
      filled.push(["6+10, the tail a bare phone", withFill("4111112345678909", [6, 10], null), "4111112345678909"]);
      filled.push(["10+6, the head a bare phone", withFill("4111112345678909", [10, 6], "-"), "4111112345678909"]);
      filled.push(["3+5+8 Mastercard", withFill("5555555555554444", [3, 5, 8], " "), "5555555555554444"]);
      filled.push(["4+6+5 Amex, filler", withFill("378282246310005", [4, 6, 5], "x"), "378282246310005"]);
      filled.push(["3-5-3-5 Mastercard, Plan 2 between", withFill("5555555555554444", [3, 5, 3, 5], "Plan 2"), "5555555555554444"]);
      filled.push(["7-8 Amex, a street between", withFill("378282246310005", [7, 8], "12 Elm St"), "378282246310005"]);
      const fillStored = filled.filter(([, body, num]) => !deliveredMasked(body, num));
      ok(fillStored.length === 0, `a card in boxes with filler or lettered fields between them or in mixed sizes is delivered masked (${filled.length}; not masked: ${fillStored.map(([n]) => n).join(" | ") || "none"})`);
      // Any number of boxes is read on the Luhn check alone, whatever the
      // issuer (a number from a range no issuer names, such as 56xx), and a
      // box shaped like an amount does not excuse a run that passes it.
      const unlisted = [
        ["60xx 8+8", { a: "60702100", b: "00000007" }, "6070210000000007"],
        ["60xx 6+10", { a: "607021", b: "0000000007" }, "6070210000000007"],
        ["50xx 8+8", { a: "50909100", b: "00000000" }, "5090910000000000"],
        ["60xx 4-4-8", { a: "6070", b: "2100", c: "00000007" }, "6070210000000007"],
        ["60xx 4-4-8, filler", { a: "6070", f: "-", b: "2100", c: "00000007" }, "6070210000000007"],
        ["an amount-shaped box", { account: "411111111111", amount: "1,111.00" }, "4111111111111111"],
        ["56xx four mixed boxes", { a: "5600", b: "00", c: "123456", d: "7890" }, "5600001234567890"],
        ["60xx 2-6-4-4", { a: "60", b: "702100", c: "0000", d: "0007" }, "6070210000000007"],
        ["60xx 3-5-5-3", { a: "607", b: "02100", c: "00000", d: "007" }, "6070210000000007"],
        ["60xx 10+6, the head no phone", { a: "6070210000", b: "000007" }, "6070210000000007"],
        ["60xx 6-5-5, the middle no zip", { a: "607021", b: "00000", c: "00007" }, "6070210000000007"],
      ];
      const unlistedStored = unlisted.filter(([, b, num]) => !deliveredMasked(b, num));
      ok(unlistedStored.length === 0, `a Luhn-valid number in plain boxes is delivered masked whatever its prefix and width, an amount shape included (${unlisted.length}; not masked: ${unlistedStored.map(([n]) => n).join(" | ") || "none"})`);
      // A contact's box excuses only a pair whose digits are no issuer's
      // number; ten bare digits are a card box and not a phone. RuPay, Elo and
      // Verve are issuers (their published ranges), so a pair carrying phone
      // or date marks beside their digits is masked, and so is a bare zip
      // beside eleven digits that make a Visa number with it.
      const luhnFill = (body) => { for (let c = 0; c < 10; c++) if (luhnOk(body + c)) return body + c; };
      const rupay = luhnFill("607021283746591"), elo = luhnFill("636368123456789"), verve = luhnFill("506099123456789");
      const ownerRule = [
        ["56xx 10+6, the head ten bare digits", { a: "5612221111", b: "111119" }],
        ["60xx 10+6, the head ten bare digits with a phone's area code and exchange", { a: "6072345678", b: "123455" }],
        ["Visa beside a marked phone", { order: "411112", phone: "(704) 555-0182" }],
        ["Visa with phone marks 10+6", { a: "453-201-5812", b: "345673" }],
        ["Mastercard with phone marks 10+6", { a: "(552) 345-6789", b: "012342" }],
        ["Visa with date marks 8+8", { a: "4532-01-58", b: "12345673" }],
        ["60xx 6-5-5, the middle a zip", { a: "607021", b: "28374", c: "65916" }],
        ["63xx 5-5-6, the head a zip", { a: "63636", b: "81234", c: "567894" }],
        ["50xx 5-6-5, zips both ends", { a: "50609", b: "912345", c: "67895" }],
        ["60xx 5-2-2-2-2-3, the head a zip", { a: "60702", b: "12", c: "83", d: "74", e: "65", f: "916" }],
        ["RuPay with phone marks 10+6", { a: `${rupay.slice(0, 3)}-${rupay.slice(3, 6)}-${rupay.slice(6, 10)}`, b: rupay.slice(10) }],
        ["Elo with phone marks (xxx) xxx-xxxx + 6", { a: `(${elo.slice(0, 3)}) ${elo.slice(3, 6)}-${elo.slice(6, 10)}`, b: elo.slice(10) }],
        ["RuPay with date marks 8+8", { a: `${rupay.slice(0, 4)}-${rupay.slice(4, 6)}-${rupay.slice(6, 8)}`, b: rupay.slice(8) }],
        ["Verve 5-6-5", { a: verve.slice(0, 5), b: verve.slice(5, 11), c: verve.slice(11) }],
        ["Visa: a bare zip beside eleven digits", { account: "41111111111", zip: "10006" }],
      ];
      const ownerStored = ownerRule.filter(([, b]) => !deliveredMasked(b, Object.values(b).join("").replace(/[^0-9]/g, "")));
      ok(ownerStored.length === 0, `a card a contact's box would have excused is delivered masked: three or more boxes, ten bare digits, or a pair holding an issuer's digits (${ownerRule.length}; not masked: ${ownerStored.map(([n]) => n).join(" | ") || "none"})`);
      ok(["6070212837465918", "8212345678901237", "5041751234567893", "6363681234567896", "5060991234567890", "5060991234567890123"].every((d) => fi.issuerNumber(d)) && !fi.issuerNumber("5600001234567890") && !fi.issuerNumber("8312345678901236"), "RuPay (60, 65, 81, 82, 508, 353, 356), Elo and Verve ranges are issuers' numbers (controls: 56xx and 83xx are no issuer's)");
      // Controls: an amount whose run fails the Luhn check and a marked phone
      // beside an order whose digits are no issuer's (prefix 56) are delivered as sent.
      const notCard = [
        { account: "411111111111", amount: "1,111.01" },
        { order: "560009", phone: "(704) 555-0182" },
      ];
      const notCardChanged = notCard.filter((b) => !intact(b));
      ok(notCardChanged.length === 0, `control: an amount that fails the check and a marked phone beside an order of no issuer are delivered as sent (${notCardChanged.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);
      // The mask rate on honest pairs (fixed seed), held under bounds: an
      // order number of 6 to 12 digits beside a quantity, and a 12-digit
      // account beside a 4-digit number (the one pair shape a 12+4 card layout
      // shares): about one Luhn pass in ten among runs that start 2 to 6.
      let seed3 = 99;
      const rnd3 = (n) => { seed3 = (seed3 * 1103515245 + 12345) % 2147483648; return Math.floor(seed3 / 65536) % n; };
      const dig3 = (n) => Array.from({ length: n }, () => rnd3(10)).join("");
      let oq = 0, a12 = 0;
      for (let i = 0; i < 20000; i++) {
        if (maskedRun(["Dana", dig3(6 + rnd3(7)), String(1 + rnd3([9, 99, 999, 9999][rnd3(4)]))])) oq++;
        if (maskedRun(["Dana", dig3(12), dig3(4)])) a12++;
      }
      ok(oq / 20000 < 0.025 && a12 / 20000 < 0.08, `control: honest pairs are masked at the Luhn rule's rate, no more (order + quantity ${(100 * oq / 20000).toFixed(2)}%, under 2.5%; 12-digit account + 4 digits ${(100 * a12 / 20000).toFixed(2)}%, under 8%)`);
    }
    // Controls for the pair read: a phone written as one, a zip (5 or 9
    // digits) and a date with separators beside one other number are each
    // read as what they are, not as a card's part, when the pair's digits are
    // no issuer's number. Each pair joins to 13 to 19 digits that pass the
    // card check and is delivered as sent.
    const cardLike = (d) => d.length >= 13 && d.length <= 19 && /^[2-6]/.test(d) && luhnOk(d) && !fi.issuerNumber(d);
    const besideOk = [];
    for (let i = 0; besideOk.length < 40 && i < 100000; i++) {
      const h = createHash("sha256").update(`beside ${i}`).digest("hex").replace(/[a-f]/g, "").padEnd(20, "7");
      const ph = `${2 + (+h[0] % 4)}${h.slice(1, 3)}${2 + (+h[3] % 7)}${h.slice(4, 10)}`;
      const kinds = [
        { name: "Dana", phone: ph, zip: h.slice(10, 15) },
        { name: "Dana", phone: `(${2 + (+h[0] % 2)}${ph.slice(1, 3)}) ${ph.slice(3, 6)}-${ph.slice(6)}`, qty: h.slice(10, 13) },
        { name: "Dana", zip: `${h.slice(10, 15)}-${h.slice(15, 19)}`, order: `${2 + (+h[0] % 4)}${h.slice(1, 7)}` },
        { name: "Dana", order: `2${h.slice(1, 7)}`, date: `2026-${String(1 + (+h[9] % 9)).padStart(2, "0")}-1${h[10]}` },
      ];
      const b = kinds[i % kinds.length];
      if (cardLike(Object.values(b).slice(1).join("").replace(/[^0-9]/g, ""))) besideOk.push(b);
    }
    const besideChanged = besideOk.filter((b) => !intact(b));
    ok(besideOk.length === 40 && besideChanged.length === 0, `control: a phone, zip or date beside another number is delivered as sent though the pair passes the card check (${besideOk.length}; changed: ${besideChanged.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);
    // 20,000 generated contact posts (fixed seed): a phone in seven formats, a
    // zip of 5 or 9 digits, an order number, a date with separators and a
    // quantity, a quarter of them in shuffled order and a third with a text
    // field between: never refused, masked only by the card rule (every
    // masked post a 3-or-more-box run that passes the check, or a pair
    // holding an issuer's digits), under 7% in all.
    let seed2 = 12345;
    const rnd2 = (n) => { seed2 = (seed2 * 1103515245 + 12345) % 2147483648; return Math.floor(seed2 / 65536) % n; };
    const dig2 = (n) => Array.from({ length: n }, () => rnd2(10)).join("");
    const pick2 = (a) => a[rnd2(a.length)];
    const area2 = () => { let a; do { a = `${2 + rnd2(8)}${rnd2(9)}${rnd2(10)}`; } while (/^.11$/.test(a)); return a; };
    const phone2 = () => { const a = area2(), e = `${2 + rnd2(8)}${dig2(2)}`, l = dig2(4); return pick2([`(${a}) ${e}-${l}`, `${a}-${e}-${l}`, `${a}${e}${l}`, `${a} ${e} ${l}`, `+1 ${a} ${e} ${l}`, `1${a}${e}${l}`, `${a}.${e}.${l}`]); };
    const date2 = () => { const y = 2020 + rnd2(8), m = String(1 + rnd2(12)).padStart(2, "0"), d = String(1 + rnd2(28)).padStart(2, "0"); return pick2([`${y}-${m}-${d}`, `${m}/${d}/${y}`, `${+m}/${+d}/${String(y).slice(2)}`, `${m}.${d}.${y}`]); };
    let gen2Masked = 0, gen2Pair = 0, gen2Refused = 0, gen2Kept = 0;
    for (let i = 0; i < 20000; i++) {
      const df = [phone2(), pick2([dig2(5), dig2(5), `${dig2(5)}-${dig2(4)}`, dig2(9)]), pick2([dig2(4 + rnd2(9)), `#${dig2(6 + rnd2(5))}`, `${dig2(3)}-${dig2(7)}`]), date2(), String(1 + rnd2(pick2([9, 20, 250])))];
      if (rnd2(4) === 0) for (let k = df.length - 1; k > 0; k--) { const j = rnd2(k + 1); [df[k], df[j]] = [df[j], df[k]]; }
      const vals = ["Dana Reyes", "dana@mail.test", ...df, "please call me about the order"];
      if (rnd2(3) === 0) vals.splice(3 + rnd2(4), 0, "Denver");
      if (fi.credentialPostRule(vals)) gen2Refused++;
      const out = fi.maskCardPost(vals);
      if (out.masked) {
        gen2Masked++;
        if (!longLuhnRun(vals)) gen2Pair++;
        // Every field the mask did not touch is kept exactly as sent.
        if (out.values.every((v, j) => v === vals[j] || v.includes(fi.CARD_MASK)) && out.values[0] === "Dana Reyes" && out.values.at(-1) === vals.at(-1)) gen2Kept++;
      }
    }
    ok(gen2Refused === 0 && gen2Masked / 20000 < 0.07 && gen2Pair / 20000 < 0.02 && gen2Kept === gen2Masked, `control: 20000 generated contact posts in seven phone formats, shuffled, are never refused and masked only by the card rule, other fields kept (${gen2Masked} masked, ${(100 * gen2Masked / 20000).toFixed(2)}%, under 7%; ${gen2Pair} with no 3-box run that passes, under 2%)`);
    const t1 = oursMs();
    post(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "4111 // ".repeat(600)])));
    post(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "abandon ".repeat(600)])));
    post(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "4111 1111 1111 1111 ".repeat(240)])));
    ok(oursMs() - t1 < 800, `the whole-post read and mask stay linear on 20 long hostile values (${Math.round(oursMs() - t1)} ms)`);
  }
  ok(fi.credentialValueRule("0x" + hex(), { fieldName: "message" }) === "a wallet secret key" && fi.credentialValueRule(phrase(12)) === "a wallet recovery phrase", "the refusal names the kind");
  const t0 = oursMs();
  for (const s of ["4x".repeat(2500), "4111 // ".repeat(600), "123a45a".repeat(700), "abandon ".repeat(600), "1".repeat(5000), "a".repeat(5000), "[1,".repeat(1600), "begin ".repeat(800), "9 ".repeat(2500), ("A".repeat(85) + " ").repeat(55)]) fi.credentialValueRule(s);
  ok(oursMs() - t0 < 400, `the added rules stay linear on long hostile values (${Math.round(oursMs() - t0)} ms)`);
}
{
  const t0 = oursMs();
  fi.credentialValueRule("4".repeat(5000)); fi.credentialValueRule("1-".repeat(2500)); fi.credentialValueRule("-----BEGIN ".repeat(450));
  fi.credentialValueRule("4" + " ".repeat(4998) + "1"); fi.credentialValueRule("4 .-".repeat(1250)); fi.credentialValueRule("ssn " + "1".repeat(4996)); fi.credentialValueRule("ﷺ".repeat(5000));
  ok(oursMs() - t0 < 200, "the value rules stay linear on long hostile values");
}

// Cards are masked, never refused: the review rounds' attack cases (a card
// split across boxes in every layout, beside contact-shaped boxes, with
// filler or lettered fields between, in other digit forms, of the RuPay, Elo
// and Verve ranges) are each delivered with the card masked, and no field,
// nor the stored fields joined in field order, holds its digits.
{
  const luhnFill = (body) => { for (let c = 0; c < 10; c++) { const d = body + c; let s = 0; for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9; } s += x; } if (s % 10 === 0) return d; } };
  const cut = (d, sizes) => { const out = []; let i = 0; for (const n of sizes) { out.push(d.slice(i, i + n)); i += n; } return out; };
  const between = (d, sizes, fill) => { const out = []; cut(d, sizes).forEach((p, i, all) => { out.push(p); if (i < all.length - 1) out.push(Array.isArray(fill) ? fill[i % fill.length] : fill); }); return out; };
  const visa = luhnFill("453201581234567"), mc = luhnFill("552345678901234"), amex = luhnFill("37828224631000"), visa1 = luhnFill("411111111111111");
  const rupay = luhnFill("607021283746591"), rupayPhone = luhnFill("607234567812345"), elo = luhnFill("636368123456789"), verve = luhnFill("506099123456789");
  const card = "4111111111111111";
  const fw = (s) => [...s].map((c) => String.fromCodePoint(0xff10 + +c)).join(""), ar = (s) => [...s].map((c) => String.fromCodePoint(0x0660 + +c)).join("");
  const cases = [
    ["Visa 5-5-6", cut(visa1, [5, 5, 6]), visa1], ["RuPay 4-4-4-4", cut(rupay, [4, 4, 4, 4]), rupay], ["RuPay 6-5-5", cut(rupay, [6, 5, 5]), rupay],
    ["RuPay 5-5-6", cut(rupay, [5, 5, 6]), rupay], ["RuPay 10+6", cut(rupayPhone, [10, 6]), rupayPhone], ["RuPay 5-2-2-2-2-3", cut(rupay, [5, 2, 2, 2, 2, 3]), rupay],
    ["Elo 5-5-6", cut(elo, [5, 5, 6]), elo], ["Verve 5-6-5", cut(verve, [5, 6, 5]), verve],
    ["Visa phone-marked 10+6", [`${visa.slice(0, 3)}-${visa.slice(3, 6)}-${visa.slice(6, 10)}`, visa.slice(10)], visa],
    ["Mastercard phone-marked 10+6", [`(${mc.slice(0, 3)}) ${mc.slice(3, 6)}-${mc.slice(6, 10)}`, mc.slice(10)], mc],
    ["Visa date-marked 8+8", [`${visa.slice(0, 4)}-${visa.slice(4, 6)}-${visa.slice(6, 8)}`, visa.slice(8)], visa],
    ["Visa bare 10+6", cut(visa, [10, 6]), visa],
    ["Visa 5-5-6, v1 between", between(visa, [5, 5, 6], "v1"), visa], ["Visa 4-4-4-4, v1 v2 v3 between", between(visa, [4, 4, 4, 4], ["v1", "v2", "v3"]), visa],
    ["Mastercard 3-5-3-5, Plan 2 between", between(mc, [3, 5, 3, 5], "Plan 2"), mc], ["Visa 6+10, ref1 between", between(visa, [6, 10], "ref1"), visa],
    ["Amex 7-8, a street between", between(amex, [7, 8], "12 Elm St"), amex],
    ["RuPay phone-marked 10+6", [`${rupay.slice(0, 3)}-${rupay.slice(3, 6)}-${rupay.slice(6, 10)}`, rupay.slice(10)], rupay],
    ["Elo phone-marked (xxx) xxx-xxxx + 6", [`(${elo.slice(0, 3)}) ${elo.slice(3, 6)}-${elo.slice(6, 10)}`, elo.slice(10)], elo],
    ["RuPay date-marked 8+8", [`${rupay.slice(0, 4)}-${rupay.slice(4, 6)}-${rupay.slice(6, 8)}`, rupay.slice(8)], rupay],
    ["Visa zip 5+11", cut(visa, [5, 11]), visa],
    ["full-width 8+8", [fw(card.slice(0, 8)), fw(card.slice(8))], card], ["Arabic-Indic 8+8", [ar(card.slice(0, 8)), ar(card.slice(8))], card],
    ["zero-width inside 8+8", ["4111​1111", "11111111"], card], ["combining mark inside 8+8", ["4111̇1111", "11111111"], card],
    ["superscript one 8+8", ["4111111¹", "11111111"], card], ["trailing dot and spaces 8+8", ["41111111.", "  11111111"], card],
    ["6+10, the tail starting 2 to 9", ["411111", "2345678909"], "4111112345678909"],
  ];
  for (const sizes of [[8, 8], [6, 10], [4, 12], [4, 4, 8], [8, 4, 4]]) {
    for (const fill of ["-", " ", "x", "a@b.example"]) cases.push([`${sizes.join("+")} filler ${JSON.stringify(fill)}`, between(card, sizes, fill), card]);
    cases.push([`${sizes.join("+")} side by side`, cut(card, sizes), card]);
  }
  const digitsOf = (vals) => fi.valueForRules(vals.join("")).replace(/[^0-9]/g, "");
  const missed = cases.filter(([, values, num]) => {
    const names = values.map((_, i) => `f${i}`);
    const inbox = fi.parseInboxSpec({ name: "T", allowedOrigins: ["https://shop.test"], fields: names.map((name) => ({ name, maxLength: 100 })) });
    let r;
    try { r = fi.screenPost(inbox, Object.fromEntries(values.map((v, i) => [names[i], v]))); } catch { return true; }
    const kept = Object.values(r.fields);
    return !r.masked || digitsOf(kept).includes(num) || kept.some((v) => digitsOf([v]).length >= 13) || fi.maskCardPost(kept).masked;
  });
  ok(cases.length >= 50 && missed.length === 0, `the review rounds' attack cases are each delivered with the card masked, in no field or split (${cases.length}; not: ${missed.map(([n]) => n).join(" | ") || "none"})`);
  // In one field: a card behind a decoy card (the digits a mask leaves on
  // each side are read together), a card against a letter, the expiry and
  // code written on to it; the rest of the value is kept as sent, the
  // characters the fold drops included.
  let nest = card, nestX = "4111x1111x1111x1111";
  for (let i = 0; i < 6; i++) { nest = `4111 1111 ${nest} 1111 1111`; nestX = `4111x1111x${nestX}x1111x1111`; }
  ok(fi.maskCardValue(nest) === fi.CARD_MASK && fi.maskCardValue(nestX) === fi.CARD_MASK && fi.maskCardValue(`a ${nest} b`) === `a ${fi.CARD_MASK} b`, "a card around a decoy card, six deep, is masked whole");
  ok(fi.maskCardValue("x4111111111111111") === `x${fi.CARD_MASK}` && fi.maskCardValue("4111 1111 1111 1111 12/27") === fi.CARD_MASK && fi.maskCardValue("card 4111 1111 1111 1111 exp 12/27") === `card ${fi.CARD_MASK} exp 12/27`, "a card against a letter is masked, and digits written on to a card go with it (control: a word stops the mask)");
  ok(fi.maskCardValue("hi​ there 4111​1111 1111 1111 bye") === `hi​ there ${fi.CARD_MASK} bye` && fi.maskCardValue("Ｉ ４１１１ １１１１ １１１１ １１１１ ok") === `Ｉ ${fi.CARD_MASK} ok`, "every character outside a mask is kept as sent (zero-width and full-width forms included)");
  ok(fi.maskCardValue(`I read ${fi.CARD_MASK} on your page`) === `I read ${fi.CARD_MASK} on your page` && !fi.maskCardPost([`I read ${fi.CARD_MASK}`]).masked, "the mask's own words typed by a visitor are kept and mark nothing masked");
  ok(fi.maskCardValue("4111 1111 1111 1111 and 5555 5555 5555 4444") === `${fi.CARD_MASK} and ${fi.CARD_MASK}`, "every card in a value is masked, each in its place");
  // Across fields the read repeats on what the masks leave: a card in two
  // boxes around a decoy card in two boxes is masked with it.
  const decoy = fi.maskCardPost(["41111111", "55555555", "55554444", "11111111"]);
  ok([...fi.cardPartFields(["41111111", "55555555", "55554444", "11111111"])].sort().join() === "0,1,2,3" && decoy.masked && decoy.values.every((v) => v === fi.CARD_MASK), "a card in boxes around a decoy card in boxes is masked with it");
  // A card starting 8 is read when an issuer publishes its range (RuPay 81, 82).
  ok(fi.cardInValue("8212 3456 7890 1238") && fi.maskCardValue("ref 8212345678901238") === `ref ${fi.CARD_MASK}` && !fi.cardInValue("8312 3456 7890 1237"), "a RuPay card starting 82 is masked (control: a Luhn-valid 83xx number is no card)");
  // Linear on long hostile values: 20 fields of 5000 characters each.
  const hostile = [((nest + " x ").repeat(30)).slice(0, 5000), "4111 1111 1111 1111 ".repeat(250), "4 ".repeat(2500), "4̇".repeat(2500), "٤١١١-".repeat(1000), "41 11 ".repeat(830), (fi.CARD_MASK + "4111 ").repeat(120), "4" + " ".repeat(4998) + "1", "4x".repeat(2500)];
  fi.maskCardPost(Array(20).fill(hostile[0]));
  const t0 = oursMs();
  for (const v of hostile) fi.maskCardPost(Array(20).fill(v));
  const ms = oursMs() - t0;
  ok(ms < 1500, `masking stays linear on ${hostile.length} posts of 20 long hostile fields (${Math.round(ms)} ms)`);
}

// Every kind masked, never refused (owner decision 2026-12-13): an SSN, a
// private or wallet key and a recovery phrase get the same reading as a
// card: split across fields, beside decoys, in other scripts' digits and
// look-alike letters, with zero-width characters. Each case is delivered
// with its kind's mask and no part of the secret left in any field (the
// result read again masks nothing); honest posts are delivered as sent.
{
  const spec = (names) => fi.parseInboxSpec({ fields: names.map((name) => ({ name, maxLength: 5000 })), allowedOrigins: ["https://shop.test"] });
  const screen = (body) => fi.screenPost(spec(Object.keys(body)), body);
  const key = createHash("sha256").update("every kind key").digest("hex");
  const words = BIP39_ENGLISH.slice(300, 312), ph = words.join(" ");
  const B58A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b58 = (buf) => { let n = BigInt("0x" + buf.toString("hex")); let out = ""; while (n > 0n) { out = B58A[Number(n % 58n)] + out; n /= 58n; } return out; };
  const sk = b58(Buffer.concat([createHash("sha512").update("every kind b58").digest()]));
  const cyr = (s) => s.replace(/a/g, "а").replace(/o/g, "о").replace(/e/g, "е").replace(/c/g, "с");
  const fw = (s) => s.replace(/[0-9a-z]/g, (c) => String.fromCodePoint(c.charCodeAt(0) + 0xFEE0));
  const deva = (s) => s.replace(/[0-9]/g, (d) => String.fromCodePoint(0x0966 + Number(d)));
  const zw = (s, every = 3) => [...s].map((c, i) => (i && i % every === 0 ? `​${c}` : c)).join("");
  // [label, body, kind, secret digits or text that must be gone]
  const cases = [
    ["ssn in a sentence", { message: "my ssn is 123-45-6789 thanks" }, "ssn", "123456789"],
    ["ssn devanagari digits", { message: `ssn ${deva("123-45-6789")}` }, "ssn", "123456789"],
    ["ssn zero-width", { message: `ssn ${zw("123-45-6789", 2)}` }, "ssn", "123456789"],
    ["ssn full-width", { message: `my ssn ${fw("123-45-6789")}` }, "ssn", "123456789"],
    ["ssn bare beside the word", { message: "my ssn: 123456789" }, "ssn", "123456789"],
    ["ssn three boxes", { a: "123", b: "45", c: "6789" }, "ssn", "123456789"],
    ["ssn three boxes, a name between", { a: "123", name: "Jane", b: "45", c: "6789" }, "ssn", "123456789"],
    // A whole SSN is read beside any number; joined to a card, one mask takes both and names the SSN.
    ["ssn beside a decoy card", { message: "123-45-6789 / 4111 1111 1111 1111" }, "ssn", "123456789"],
    ["ssn and a card, words between", { message: "ssn 123-45-6789 and card 4111 1111 1111 1111" }, "ssn", "123456789"],
    ["hex key", { message: `key ${key}` }, "private_key", key],
    ["hex key, Cyrillic look-alikes", { message: cyr(key) }, "private_key", key],
    ["hex key, full-width", { message: fw(key) }, "private_key", key],
    ["hex key, zero-width every 3", { message: zw(key) }, "private_key", key],
    ["hex key in halves, a hex-letter word between", { a: key.slice(0, 32), name: "Dee", b: key.slice(32) }, "private_key", key],
    ["hex key in four fields, an email between", { k1: key.slice(0, 16), email: "j@x.co", k2: key.slice(16, 32), k3: key.slice(32, 48), k4: key.slice(48) }, "private_key", key],
    ["hex key, a word before one half", { a: `key ${key.slice(0, 32)}`, b: key.slice(32) }, "private_key", key],
    ["base58 key", { message: `secret ${sk}` }, "private_key", sk],
    ["base58 key in three fields, a name between", { a: sk.slice(0, 30), name: "Jo", b: sk.slice(30, 60), c: sk.slice(60) }, "private_key", sk],
    ["byte-array key", { message: `[${Array.from(createHash("sha512").update("bytes").digest()).join(",")}]` }, "private_key", Array.from(createHash("sha512").update("bytes").digest()).join(",")],
    ["armor block", { message: `here -----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg\n-----END PRIVATE KEY----- ok` }, "private_key", "MIIEvQIBADANBg"],
    ["armor, no end line", { message: `-----begin openssh private key-----\nb3BlbnNzaC1rZXktdjE` }, "private_key", "b3BlbnNzaC1rZXktdjE"],
    ["armor split across fields", { a: "-----BEGIN PRIVATE", b: "KEY-----\nMIIEvQIBADANBg" }, "private_key", "MIIEvQIBADANBg"],
    ["phrase", { message: `my words: ${ph}.` }, "recovery_phrase", ph],
    ["phrase numbered", { message: words.map((w, i) => `${i + 1}. ${w}`).join("\n") }, "recovery_phrase", ph],
    ["phrase Cyrillic look-alikes", { message: cyr(ph) }, "recovery_phrase", ph],
    ["phrase full-width", { message: fw(ph) }, "recovery_phrase", ph],
    ["phrase zero-width", { message: zw(ph, 2) }, "recovery_phrase", ph],
    ["phrase one word per field", Object.fromEntries(words.map((w, i) => [`w${i}`, w])), "recovery_phrase", ph],
    ["phrase in halves, an email between", { a: words.slice(0, 6).join(" "), email: "j@x.co", b: words.slice(6).join(" ") }, "recovery_phrase", ph],
    ["phrase, a decoy card inside", { message: `${words.slice(0, 6).join(" ")} 4111 1111 1111 1111 ${words.slice(6).join(" ")}` }, "recovery_phrase", ph],
  ];
  const gone = (vals, secret) => {
    const folded = fi.valueForRules(vals.join(" ")).toLowerCase();
    if (/^[0-9]+$/.test(secret)) return !folded.replace(/[^0-9]/g, "").includes(secret);
    if (secret === ph) return !words.some((w, i) => i > 0 && folded.includes(`${words[i - 1]} ${w}`)) && !words.slice(0, 3).every((w) => folded.includes(w));
    return !fi.valueForRules(vals.join("")).toLowerCase().replace(/\s/g, "").includes(secret.toLowerCase().slice(0, 24));
  };
  const bad = cases.filter(([, body, kind, secret]) => {
    let r;
    try { r = screen(body); } catch { return true; }
    const vals = Object.values(r.fields);
    return !r.masked || !r.kinds.includes(kind) || !vals.some((v) => v.includes(fi.MASKS[kind])) || !gone(vals, secret) || fi.maskPost(vals).masked;
  });
  ok(bad.length === 0, `every kind is masked by its own mask and delivered: split, decoys, other scripts, look-alike letters, zero-width (${cases.length}; not: ${bad.map(([n]) => n).join(" | ") || "none"})`);
  // A field named for an SSN cues a bare nine digits in maskPost too (a
  // field so named is refused when the inbox is made; this reads any name).
  ok(fi.maskPost(["123456789"], { names: ["ssn"] }).values[0] === fi.MASKS.ssn && fi.maskPost(["123456789"], { names: ["order"] }).values[0] === "123456789", "a bare nine-digit value is masked in a field named for an SSN (control: kept in an order field)");
  // An SSN's mask takes the digit groups joined to it, as a card's does, so
  // digits written on (a split-off part) go with it.
  ok(fi.maskValue("ssn: 123456789-12 thanks") === `ssn: ${fi.MASKS.ssn} thanks`, "an SSN's mask takes the digits joined to it (control below: a word stops it)");
  ok(fi.maskValue("ssn: 123456789, room 12") === `ssn: ${fi.MASKS.ssn}, room 12`, "control: digits after a word stay");
  // The marker names the kind; a visitor who types one keeps it as typed.
  ok(fi.maskValue("a 123-45-6789 b") === `a ${fi.MASKS.ssn} b` && fi.maskValue(`x ${key} y`) === `x ${fi.MASKS.private_key} y` && fi.maskValue(`${ph}!`) === `${fi.MASKS.recovery_phrase}!`, "each kind's marker names it, the rest of the value as sent");
  const typed = `I saw ${fi.MASKS.ssn} and ${fi.MASKS.private_key} in my last reply`;
  ok(fi.maskValue(typed) === typed && !fi.maskPost([typed]).masked, "control: markers a visitor types are kept as typed and count as nothing removed");
  // A typed marker reads as a mask (one space), so it does not hide a card or a key written around it.
  const around = fi.maskPost([`4111 1111 ${fi.MASKS.ssn} 1111 1111`]);
  ok(around.masked && !fi.valueForRules(around.values[0]).replace(/[^0-9]/g, "").includes("41111111"), `a typed marker between a card's halves does not hide the card (${around.values[0]})`);
  // Honest posts: nine-digit order numbers, zip+4, phones, 40-hex and 32-hex
  // hashes, a 0x address, UUIDs, base58 of 32 bytes (a public address), and
  // ordinary twelve- and twenty-four-word English sentences.
  const honest = [
    { order: "123456789", message: "order 987654321 has not arrived" }, { zip: "28202-1234", phone: "(704) 555-0182" },
    { phone: "+1 704 555 0100", alt: "704.555.0101", fax: "704-555-0102" },
    { commit: createHash("sha1").update("c").digest("hex"), digest: createHash("md5").update("d").digest("hex") },
    { wallet: "0x" + createHash("sha1").update("w").digest("hex"), note: `tx ${createHash("md5").update("t").digest("hex")}` },
    { ref: "9e956a58-e19a-4626-8597-27388d0df35a", id: "550e8400-e29b-41d4-a716-446655440000" },
    { address: b58(createHash("sha256").update("pub").digest()) },
    { message: "I would like to book a table for six people this Friday evening near the window please" },
    { message: "We had a great time at your hotel last week and the staff were very kind to our children, thank you so much for everything you did for us" },
    { message: "please call me about the order today if you can because my family will travel soon and need help" },
    { message: "Our team will review the budget and the draft plan at the board meeting, then send a summary to every member before the holiday break." },
  ];
  const changed = honest.filter((b) => { try { const r = screen(b); return r.masked || JSON.stringify(r.fields) !== JSON.stringify(b); } catch { return true; } });
  ok(changed.length === 0, `control: order numbers, zip+4, phones, short hashes, addresses, UUIDs and ordinary English sentences are delivered as sent (${honest.length}; changed: ${changed.map((b) => JSON.stringify(b).slice(0, 60)).join(" | ") || "none"})`);
  // A card split across fields where a box also holds a word: the digits a
  // mixed field ends with (four or more, no letter after them) start a card
  // and the digits a field starts with end one. Ends of fewer digits ("v1",
  // "Plan 2", "12 Elm St") stay outside any card.
  const mixed = [
    ["a word, then the first half", { a: "card 4111 1111", b: "1111 1111" }],
    ["the second half, then a word", { a: "4111 1111", b: "1111 1111 thanks" }],
    ["both ends mixed, a name between", { a: "my card 4111 1111", name: "Dana", b: "1111 1111 thanks" }],
    ["a mixed end, two boxes", { a: "card: 4111", b: "1111", c: "1111", d: "1111" }],
  ];
  const leftMixed = mixed.filter(([, body]) => { const r = screen(body); const v = Object.values(r.fields); return !r.masked || fi.valueForRules(v.join("")).replace(/[^0-9]/g, "").includes("41111111") || fi.maskPost(v).masked; });
  ok(leftMixed.length === 0, `a card split across fields where a box also holds a word is masked (${mixed.length}; missed: ${leftMixed.map(([n]) => n).join(" | ") || "none"})`);
  const kept = screen({ a: "card 4111 1111", b: "1111 1111 thanks", name: "Dana" });
  ok(kept.fields.a === `card ${fi.CARD_MASK}` && kept.fields.b === `${fi.CARD_MASK} thanks` && kept.fields.name === "Dana", "only the digits of a mixed field are masked; its words are kept");
  const decoys = [{ a: "v1", b: "Plan 2", c: "12 Elm St", d: "28202" }, { street: "12 Elm St", zip: "28202", guests: "4", time: "10:30" }, { a: "order 4111", b: "item 12" }, { plan: "Plan 2", year: "2026", ver: "v1" },
    // "Plan 2" then a 15-digit reference: "2" and the reference join to 16
    // digits that pass the card check, so an end of one digit would mask it.
    { plan: "Plan 2", ref: "400000002827683" }];
  const wrongDecoy = decoys.filter((b) => { const r = screen(b); return r.masked || JSON.stringify(r.fields) !== JSON.stringify(b); });
  ok(wrongDecoy.length === 0, `control: "v1", "Plan 2", "12 Elm St" and short mixed ends add no card part (${decoys.length}; masked: ${wrongDecoy.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);
  // The confirmation line names each kind removed.
  ok(fi.removedNote(["card_number"]) === fi.CARD_MASK_NOTE && /card number was removed/.test(fi.CARD_MASK_NOTE) && fi.removedNote(["recovery_phrase", "ssn", "card_number"]) === "Text that looked like a card number, a Social Security number and a recovery phrase was removed before your message was stored." && fi.removedNote([]) === "", "the confirmation line names what was removed, in a fixed order");
  // The redirect after a masked post carries the kinds in form_removed, the
  // owner's own query and fragment kept; nothing removed, it is unchanged.
  ok(fi.REMOVED_PARAM === "form_removed" && fi.redirectWithRemoved("https://shop.test/thanks?src=ad#top", ["ssn", "card_number"]) === "https://shop.test/thanks?src=ad&form_removed=ssn%2Ccard_number#top" && fi.redirectWithRemoved("https://shop.test/thanks", []) === "https://shop.test/thanks" && fi.redirectWithRemoved(null, ["ssn"]) === null, "a redirect names the kinds removed in form_removed and is unchanged when nothing was");
  // Linear: every reader on long hostile values, twenty fields of each.
  const L = 5000;
  const hostile = ["abandon ".repeat(L / 8), "abandon zzz ".repeat(L / 12), "a".repeat(L), ("a".repeat(63) + " ").repeat(L / 64), "2".repeat(L), ("2".repeat(85) + " ").repeat(L / 86),
    "-----BEGIN PRIVATE KEY-----".repeat(L / 27), "begin private key ".repeat(L / 18), "[" + "1,".repeat(L / 2 - 1) + "1]", "123-45-6789 ".repeat(L / 12), "ssn 123 45 678 ".repeat(L / 15),
    "4111 abandon 123-45-6789 ".repeat(L / 25), cyr("abandon ").repeat(L / 8), zw("123-45-6789 ", 2).repeat(L / 20)];
  const t0 = oursMs();
  for (const h of hostile) fi.maskPost(Array(20).fill(h.slice(0, L)));
  const full = oursMs() - t0;
  const t1 = oursMs();
  for (const h of hostile) fi.maskPost(Array(20).fill(h.slice(0, L / 4)));
  const quarter = oursMs() - t1;
  ok(full < 3000 && full < 8 * quarter + 100, `every reader stays linear on long hostile values, twenty fields of each (${hostile.length} shapes: ${Math.round(full)} ms at ${L} characters, ${Math.round(quarter)} ms at a quarter)`);
}

// ---- 2c. split values with text beside the parts ----
// One method reads every kind (src/form-inbox.js, THE WHOLE POST): a part is
// found whatever words stand around it in its field, only the part is masked,
// and the words are delivered. The corpus after it is what people do write in
// a form: phones, orders, tracking numbers and postal addresses beside words.
{
  const spec = (names) => fi.parseInboxSpec({ fields: names.map((name) => ({ name, maxLength: 5000 })), allowedOrigins: ["https://shop.test"] });
  const screen = (body) => fi.screenPost(spec(Object.keys(body)), body);
  const key = createHash("sha256").update("split key").digest("hex");
  const w = BIP39_ENGLISH.slice(700, 712), half = (a, b) => w.slice(a, b).join(" ");
  const B58A = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const b58 = (buf) => { let n = BigInt("0x" + buf.toString("hex")), out = ""; while (n > 0n) { out = B58A[Number(n % 58n)] + out; n /= 58n; } return out; };
  const sk = b58(createHash("sha512").update("split b58").digest());
  const real = "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" "); // BIP-39's own test vector
  const M = fi.MASKS, C = M.card_number, S = M.ssn, K = M.private_key, P = M.recovery_phrase;
  // [label, post, what is stored]
  const cases = [
    ...[", ", "/", "|", "+", " and ", "; then ", "\n"].map((sep) => [`wallet key, two halves in one field joined by ${JSON.stringify(sep)}`, { a: `key ${key.slice(0, 32)}${sep}${key.slice(32)} ok` }, sep === "\n" ? { a: `key ${K} ok` } : { a: `key ${K}${sep}${K} ok` }]),
    ["wallet key, four quarters in one field", { a: [0, 16, 32, 48].map((i) => key.slice(i, i + 16)).join(", ") }, { a: [K, K, K, K].join(", ") }],
    ["phrase, a word beside each half", { a: `my words: ${half(0, 6)} ok`, b: `the rest: ${half(6, 12)}, thanks` }, { a: `my words: ${P} ok`, b: `the rest: ${P}, thanks` }],
    ["phrase, a word beside one half, a field between", { a: `${half(0, 6)} zzz`, email: "j@x.co", b: half(6, 12) }, { a: `${P} zzz`, email: "j@x.co", b: P }],
    ["phrase, six and five with text around, one word in a field of its own", { a: `1st: ${half(0, 6)} ok`, b: half(6, 7), c: `2nd: ${half(7, 12)} ok` }, { a: `1st: ${P} ok`, b: P, c: `2nd: ${P} ok` }],
    ["ssn, a letter in the last box", { a: "123", b: "45", c: "6789x" }, { a: S, b: S, c: `${S}x` }],
    ["ssn, a letter in the first and middle boxes", { a: "a 123", b: "45 b", c: "6789" }, { a: `a ${S}`, b: `${S} b`, c: S }],
    ["ssn, words beside every part in a post that names it", { a: "my ssn starts 123", b: "then 45 in the middle", c: "and 6789 last" }, { a: `my ssn starts ${S}`, b: `then ${S} in the middle`, c: `and ${S} last` }],
    ["card, text on both sides of each half", { a: "card 4111 1111 first", b: "and 1111 1111 last" }, { a: `card ${C} first`, b: `and ${C} last` }],
    ["card, a head then a box", { a: "4111 1111 is the start", b: "1111 1111" }, { a: `${C} is the start`, b: C }],
    ["card, a head then boxes of four", { a: "4111 is the start", b: "1111", c: "1111", d: "1111" }, { a: `${C} is the start`, b: C, c: C, d: C }],
    ["card, a box then text on both sides", { a: "41111111", b: "then 11111111 ok" }, { a: C, b: `then ${C} ok` }],
    ["card, an expiry after the first half", { a: "4111 1111 exp 12/27", b: "1111 1111 cvv 123" }, { a: `${C} exp 12/27`, b: `${C} cvv 123` }],
    ["card, a text field with digits of its own between", { a: "card 4111 1111 x", note: "room 1204 please", b: "y 1111 1111 z" }, { a: `card ${C} x`, note: "room 1204 please", b: `y ${C} z` }],
    ["hex key, text beside both halves", { a: `first ${key.slice(0, 32)} next`, b: `last ${key.slice(32)} done` }, { a: `first ${K} next`, b: `last ${K} done` }],
    ["hex key, a digit-bearing hex field between the halves", { a: key.slice(0, 32), room: "42", b: key.slice(32) }, { a: K, room: "42", b: K }],
    ["hex key, text and a hex field between", { a: `k1=${key.slice(0, 40)};`, ref: "2b", b: `k2=${key.slice(40)};` }, { a: `k1=${K};`, ref: "2b", b: `k2=${K};` }],
    ["base58 key, text beside both halves", { a: `first: ${sk.slice(0, 44)}.`, b: `last: ${sk.slice(44)}.` }, { a: `first: ${K}.`, b: `last: ${K}.` }],
    ["base58 key, a base58 field between the halves", { a: sk.slice(0, 44), room: "42", b: sk.slice(44) }, { a: K, room: "42", b: K }],
    ["card halves, the last one first", { a: "0000 0002", b: "4000 0000" }, { a: C, b: C }],
    ["card quarters, the last one first", { a: "0002", b: "0000", c: "0000", d: "4000" }, { a: C, b: C, c: C, d: C }],
    ["card quarters, a zip between", { a: "4111", b: "1111", zip: "90210", c: "1111", d: "1111" }, { a: C, b: C, zip: "90210", c: C, d: C }],
    ["card halves, a small number between", { a: "41111111", qty: "Order 7", b: "11111111" }, { a: C, qty: "Order 7", b: C }],
    ["ssn, a stray digit after", { a: "219-09-9999 5" }, { a: `${S} 5` }],
    ["ssn in a sentence, a number after it", { a: "My SSN is 123-45-6789, 2 dependents" }, { a: `My SSN is ${S}, 2 dependents` }],
    ["ssn, a number before it", { a: "5 123-45-6789" }, { a: `5 ${S}` }],
    ["ssn, a phone on the line before or after", { a: "555-123-4567\n123-45-6789", b: "123-45-6789\n555-123-4567" }, { a: `555-123-4567\n${S}`, b: `${S}\n555-123-4567` }],
    ["ssn, a date, a slash or brackets beside it", { a: "01/02/1980 123-45-6789", b: "123-45-6789 / 2", c: "123-45-6789 (2)" }, { a: `01/02/1980 ${S}`, b: `${S} / 2`, c: `${S} (2)` }],
    ["ssn in spaces after a number, where a word names it", { a: "ssn: 5 123 45 6789" }, { a: `ssn: 5 ${S}` }],
    ["base58 key on two lines", { a: `${sk.slice(0, 44)}\n${sk.slice(44)}` }, { a: K }],
    ["base58 key in four pieces with spaces", { a: `key: ${sk.match(/.{1,22}/g).join(" ")} end` }, { a: `key: ${K} end` }],
    ["hex key in pairs with colons", { a: key.match(/../g).join(":") }, { a: K }],
    ["hex key in sixteens with dots or underscores", { a: key.match(/.{16}/g).join("."), b: `x ${key.match(/.{16}/g).join("_")} y` }, { a: K, b: `x ${K} y` }],
    ["phrase, a new other word between every two", { a: w.map((x, i) => `${x} zz${"abcdefghijkl"[i]}`).join(" ") }, { a: `${P} zzl` }],
    ["phrase, two other words between every two", { a: w.join(" the of ") }, { a: P }],
    ["phrase with its checksum, number words between (some on the list)", { a: ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"].map((x, i) => `${x} ${real[i]}`).join(" ") }, { a: `one ${P}` }],
    ["phrase, one labeled word per field", Object.fromEntries(w.map((x, i) => [`w${i}`, `zzpart ${i + 1}: ${x}`])), Object.fromEntries(w.map((_, i) => [`w${i}`, i ? P : `zzpart 1: ${P}`]))],
    ["phrase, six words and then six", { a: `${half(0, 6)} and then ${half(6, 12)}` }, { a: `${P} and ${P}` }],
    ["ssn boxes, the last one first", { a: "9999", b: "09", c: "219" }, { a: S, b: S, c: S }],
    ["ssn pieces in any order in a post that names it", { a: "social security: 09", b: "219", c: "9999" }, { a: `social security: ${S}`, b: S, c: S }],
    ["hex key on two lines", { a: `${key.slice(0, 32)}\n${key.slice(32)}` }, { a: K }],
    ["hex key in eights", { a: `key ${key.match(/.{8}/g).join(" ")} end` }, { a: `key ${K} end` }],
    ["hex key in fours with dashes", { a: key.match(/.{4}/g).join("-") }, { a: K }],
    ["hex key in two uneven pieces", { a: `0x${key.slice(0, 40)} ${key.slice(40)}` }, { a: K }],
    ["phrase, one other word between every two", { a: `so ${w.join(" the ")} ok` }, { a: `so ${P} ok` }],
    ["characters past U+FFFF before the parts", { a: "\u{1F600}\u{1F600} card 4111 1111 \u{1F600}", b: "\u{1D4D0} 1111 1111 \u{1F600}" }, { a: `\u{1F600}\u{1F600} card ${C} \u{1F600}`, b: `\u{1D4D0} ${C} \u{1F600}` }],
  ];
  // A real keypair (the seed, then its public key) and 64 bytes that are none,
  // in two halves and in pieces, with separators and words between.
  const pairSeed = createHash("sha256").update("split keypair").digest();
  const pub = createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), pairSeed]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32);
  const pair = b58(Buffer.concat([pairSeed, pub]));
  for (const sep of [", ", " / ", " and then ", "; the rest is ", " + "]) {
    for (const cut of [30, 43, 44, 45, 60]) cases.push([`base58 keypair cut at ${cut}, joined by ${JSON.stringify(sep)}`, { a: `my key ${pair.slice(0, cut)}${sep}${pair.slice(cut)} ok` }, { a: `my key ${K}${sep}${K} ok` }]);
    cases.push([`base58 key, two uneven halves joined by ${JSON.stringify(sep)}`, { a: `${sk.slice(0, 40)}${sep}${sk.slice(40)}` }, { a: `${K}${sep}${K}` }]);
  }
  cases.push(["base58 keypair in four pieces with commas", { a: pair.match(/.{1,22}/g).join(", ") }, { a: pair.match(/.{1,22}/g).map(() => K).join(", ") }]);
  // What people write that looks like a part of one: addresses, ids, orders, long words.
  const addr = (n) => { const h = createHash("sha256").update(`address ${n}`).digest(); return "1".repeat(h.findIndex((x) => x !== 0)) + b58(h); };
  const id = (n, len) => b58(createHash("sha512").update(`id ${n}`).digest()).slice(0, len);
  const keptOnes = [
    ...Array.from({ length: 12 }, (_, i) => `Sent from ${addr(i)} to ${addr(i + 20)} yesterday.`),
    `My wallet is ${addr(50)}, please refund there.`, `Wallets: ${addr(51)}, ${addr(52)} and ${addr(53)}`, `Old address ${addr(54)} / new address ${addr(55)}`,
    `Orders ${id(1, 22)}, ${id(2, 22)}, ${id(3, 22)}, ${id(4, 22)} have not arrived.`, `Tracking ${id(5, 24)} and ${id(6, 24)}`, `Refs: ${id(7, 28)}, ${id(8, 28)}, ${id(9, 28)}`,
    "Order 1Z999AA10123456784, then 1Z999AA10123456795 and 9400111899223197428490.", "We need a counterrevolutionaries poster and an uncharacteristicness essay, then characteristicness.",
    "Donaudampfschifffahrtsgesellschaft und Rechtsschutzversicherungsgesellschaften", "Invoice INV-2026-000123456789, PO 4500012345, SKU ABCDEFGHJKMNPQRSTUVW", `Contract ${addr(60)} on Solana, token ${id(10, 20)}`,
  ];
  const masked = keptOnes.filter((t) => screen({ a: t }).fields.a !== t);
  ok(masked.length === 0, `control: addresses, order and tracking numbers, ids and long words in one field are kept (${keptOnes.length}; masked: ${masked.slice(0, 3).join(" | ") || "none"})`);
  // Two addresses in fields of their own stay; a keypair's halves there do not,
  // whatever they decode to alone, nor with a long word between them.
  const pairs = Array.from({ length: 400 }, (_, i) => ({ from: addr(1000 + i), to: addr(3000 + i) }));
  const hidden = [(p) => p, (p) => ({ from: `from ${p.from}`, to: p.to }), (p) => ({ a: p.from, note: "thanks a lot", b: p.to }), (p) => ({ a: `${p.from} ${p.to}` })]
    .map((shape) => pairs.filter((p) => JSON.stringify(screen(shape(p)).fields) !== JSON.stringify(shape(p))).length);
  ok(hidden.every((n) => n === 0), `control: two addresses in separate fields, or side by side, are kept (masked in ${hidden.join(", ")} of 400 posts each)`);
  const keypairs = Array.from({ length: 60 }, (_, i) => {
    const sd = createHash("sha256").update(`pair ${i}`).digest();
    return b58(Buffer.concat([sd, createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), sd]), format: "der", type: "pkcs8" })).export({ format: "der", type: "spki" }).subarray(-32)]));
  });
  const LONG = "counterrevoLutionaries".replace(/L/g, "R"); // a 22-letter run of the base58 alphabet
  const readable = [];
  for (const k of keypairs) for (const cut of [40, 43, 44, 45]) for (const post of [{ a: k.slice(0, cut), b: k.slice(cut) }, { a: `first ${k.slice(0, cut)}`, b: `then ${k.slice(cut)} ok` }, { a: `${k.slice(0, cut)} ${LONG} ${k.slice(cut)}` }, { a: `${k.slice(0, cut)}, then ${LONG}, ${k.slice(cut)}` }, { a: `${k.slice(0, cut)} ${LONG} ${LONG}s ${k.slice(cut)}` }, { a: `${k.slice(0, cut)} ${Array(6).fill(LONG).join(", ")} ${addr(7000)} ${k.slice(cut)}` }]) {
    const out = JSON.stringify(screen(post).fields);
    if (out.includes(k.slice(0, cut)) || out.includes(k.slice(cut))) readable.push(post);
  }
  ok(readable.length === 0, `a keypair's halves in two fields, or around a long word, are masked (${readable.length} of ${60 * 24} readable)`);
  const crowd = Array.from({ length: 110 }, (_, i) => addr(8000 + i)).join(" "), t2 = oursMs();
  const same = screen({ a: crowd }).fields.a === crowd, took = oursMs() - t2;
  ok(same && took < 1500, `a field of 110 addresses is kept and read in bounded time (${Math.round(took)} ms)`);
  const got = cases.map(([label, body, want]) => { let r = null; try { r = screen(body).fields; } catch { /* a refusal is a miss */ } return [label, JSON.stringify(r) === JSON.stringify(want), r]; });
  ok(got.every((g) => g[1]), `a split value is masked whatever text stands beside its parts, and only the parts are (${cases.length}; wrong: ${got.filter((g) => !g[1]).map((g) => `${g[0]} ${JSON.stringify(g[2])}`).join(" | ") || "none"})`);

  const honest = [
    { name: "Dana Reyes", phone: "415-555-0134", message: "My order 412345 has not arrived, can you check?" },
    { phone: "4155550134", message: "order 412345 is late, call me after 5" },
    { phone: "+44 20 7946 0958", message: "Order 4821 arrived with a broken lid" },
    { mobile: "+447911123456", message: "ref 4821 please" },
    { street: "4321 Elm St", city: "Denver CO", zip: "80202", phone: "303 555 0147" },
    { address: "5100 Main Street, Apt 1204, Springfield 62704", phone: "(217) 555-0101", date: "2026-12-11" },
    { unit: "Apt 123", qty: "45", street: "1234 Main St" }, { room: "Suite 310", guests: "12", street: "4400 Oak Avenue" },
    { street: "221B Baker Street", postcode: "NW1 6XE", message: "Ring bell 12, then 3456#" },
    { order: "#4100223", tracking: "1Z999AA10123456784", message: "The tracking says delivered 12/09/2026 at 14:35" },
    { message: "FedEx 449044304137821 says delivered", order: "SO-20261" },
    { invoice: "INV-2026-0042", amount: "$1,234.56", po: "PO 450012", message: "Paid on 2026-12-01, 30 days net" },
    { from: "10:30", to: "12:45", date: "12/24/2026", guests: "party of 6", phone: "704.555.0182" },
    { commit: "fixed in 3f2a9c1 and 88be1d04", build: "build 20261217", message: "still broken on 2.28.6" },
    { id: "ticket 550e8400-e29b-41d4-a716-446655440000", other: "see 9e956a58-e19a-4626-8597-27388d0df35a" },
    { sha: `at ${createHash("sha1").update("c").digest("hex")} on main`, file: `md5 ${createHash("md5").update("d").digest("hex")} ok` },
    { wallet: "send to 0x" + createHash("sha1").update("w").digest("hex"), amount: "20 USDC", message: "thanks" },
    { subject: "I need help with the order", message: "We had a great time, you can call me when the new table will arrive. I will have more time next week.", other: "please also check that both lamps are there" },
    { message: "Do you have this jacket in medium? I can come and try it on any day this week after work.", referral: "a friend told me about your shop" },
    { vin: "1HGCM82633A004352", plate: "7ABC123", miles: "41200 miles", year: "2019" },
    { ids: "550e8400-e29b-41d4-a716-446655440000 9e956a58-e19a-4626-8597-27388d0df35a" },
    { log: "3f2a9c1b 88be1d04 0c11d2aa 91ffe012 7c7c01ab 5d5e9a10" },
    { list: "2024 2025 2026 2027 1001 1002 1003 1004 1005 1006 1007 1008 1009 1010 1011 1012" },
    { year: "2026", month: "12", budget: "250" }, { part: "part 100-2000-3000 5 pieces", sku: "AB-1234" },
    { message: "the red one, the blue one and the green one, the small size in each, the same as the last time" },
    { order: "40012345", qty: "2", invoice: "87654321" },
    { part: "ref 4400-123-45-6789-12", list: "1 123 45 6789 9", ip: "192.168.10.1 255.255.255.0", phones: "555-123-4567, 555-123-4568" },
    { mac: "3c:22:fb:0a:91:7e", v6: "2001:0db8:85a3:0000:0000:8a2e:0370:7334", version: "2.28.6_3f2a9c1b" },
    { address: `pay ${b58(createHash("sha256").update("one pub").digest())} please` },
    { message: "one way to test this is to pick any two that match, then ask your team to use both and note which one will work best for them" },
    { isbn: "978-0-306-40615-7", qty: "2 copies", message: "Is 978-3-16-148410-0 in stock too?" },
  ];
  const changed = honest.filter((b) => { const r = screen(b); return r.masked || JSON.stringify(r.fields) !== JSON.stringify(b); });
  ok(changed.length === 0, `control: phones, orders, tracking numbers, postal addresses, hashes and prose with text beside them are delivered as sent (${honest.length}; changed: ${changed.map((b) => JSON.stringify(b)).join(" | ") || "none"})`);

  // 20,000 generated posts (fixed seed) whose numbers sit in sentences: a
  // street, a phone, an order, a tracking number, a date, shuffled.
  let seed = 777;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 65536) % n; };
  const dig = (n) => `${1 + rnd(9)}${Array.from({ length: n - 1 }, () => rnd(10)).join("")}`;
  const pick = (a) => a[rnd(a.length)];
  const phone = () => { const a = `${2 + rnd(8)}${dig(2)}`, e = `${2 + rnd(8)}${dig(2)}`, l = dig(4); return pick([`(${a}) ${e}-${l}`, `${a}-${e}-${l}`, `${a}${e}${l}`, `+1 ${a} ${e} ${l}`, `${a}.${e}.${l}`, `+44 20 ${dig(4)} ${dig(4)}`]); };
  const N = 20000;
  let hit = 0, refused = 0;
  for (let i = 0; i < N; i++) {
    const f = [`${dig(1 + rnd(5))} ${pick(["Elm St", "Oak Avenue", "Main Street, Apt " + dig(3)])}`, pick([phone(), `call me on ${phone()} please`]),
      pick([`my order ${dig(5 + rnd(5))} has not arrived`, `order #${dig(6)} is wrong, I paid $${dig(2)}.${dig(2)}`]), pick([`tracking ${dig(12)} shows nothing`, `it was due ${2026}-12-${10 + rnd(19)} at 10:30`, "please write back soon"]), pick(["Denver", `Springfield ${dig(5)}`])];
    for (let k = f.length - 1; k > 0; k--) { const j = rnd(k + 1); [f[k], f[j]] = [f[j], f[k]]; }
    try { if (fi.maskPost(["Dana Reyes", ...f]).masked) hit++; } catch { refused++; }
  }
  ok(refused === 0 && hit / N < 0.01, `control: ${N} generated posts with their numbers in sentences are never refused and under 1% are masked (${hit}, ${(100 * hit / N).toFixed(2)}%)`);

  // Linear in the text, bounded in the fields: twenty fields full of parts.
  const L = 5000;
  const hostile = ["ab ", "a1b2c3d4 ", `${"a1".repeat(11)} `, "able the ", "123-45-6789 5 ", "x 4111 y ", "x 4111 ", "4111 x ", "411 x 1 ", `${"a1".repeat(8)} z `, `${"a1".repeat(10)} `, `${"2z".repeat(11)} `, "ssn 123 x 45 y 6789 ", "able about above absent zzz "];
  const time = (n) => { const t = oursMs(); for (const h of hostile) fi.maskPost(Array(20).fill(h.repeat(Math.ceil(n / h.length)).slice(0, n))); for (const h of ["x4111y", "4z", `x ${"a1".repeat(8)}`, `x ${"2z".repeat(11)}`]) fi.maskPost(Array(20).fill(h)); return oursMs() - t; };
  const quarter = time(L / 4), full = time(L);
  ok(full < 3000 && full < 8 * quarter + 100, `the split reading stays linear on twenty fields full of parts (${Math.round(full)} ms at ${L} characters, ${Math.round(quarter)} ms at a quarter)`);
}

// ---- 3. the spec ----
const SPEC = { name: "Contact", fields: [{ name: "name", required: true }, { name: "email", type: "email", required: true }, { name: "message", maxLength: 2000 }, { name: "topic", type: "choice", options: ["sales", "support"] }], allowedOrigins: ["https://shop.test"] };
const specErr = (b) => { try { fi.parseInboxSpec(b); return null; } catch (e) { return e; } };
ok(specErr(SPEC) === null, "control: a plain spec is accepted");
ok(specErr({ ...SPEC, fields: [{ name: "pw", type: "password" }] })?.statusCode === 400, "a password field type is refused");
ok(/credentials/.test(specErr({ ...SPEC, fields: [{ name: "card_number" }] })?.message || ""), "a credential-shaped field name is refused at create, with the reason");
ok(specErr({ ...SPEC, allowedOrigins: ["http://shop.test"] })?.statusCode === 400 && specErr({ ...SPEC, allowedOrigins: ["http://localhost:8080"] }) === null, "http origins are refused except localhost (control)");
ok(specErr({ ...SPEC, allowedOrigins: ["https://shop.test/contact"] })?.statusCode === 400, "an origin with a path is refused");
ok(specErr({ ...SPEC, redirect: "https://elsewhere.test/thanks" })?.statusCode === 400 && specErr({ ...SPEC, redirect: "https://shop.test/thanks" }) === null, "a redirect off the allowed origins is refused (control: one on them)");
ok(specErr({ ...SPEC, retentionDays: 91 })?.statusCode === 400 && specErr({ ...SPEC, retentionDays: 0 })?.statusCode === 400 && specErr({ ...SPEC, retentionDays: 90 }) === null, "retention is held to 1..90 days");
ok(specErr({ ...SPEC, fields: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}` })) })?.statusCode === 400, "more than 20 fields is refused");

// ---- a service on a clock of our own ----
let clock = Date.parse("2026-12-11T12:00:00Z");
const sent = [];
const logged = [];
let botAnswer = true;
const botCalls = [];
const emails = { k_owner: "owner@shop.test", k_other: "other@shop.test" };
const mk = (store = fi.createMemoryStore()) => fi.createFormInboxes({
  store, now: () => clock, baseUrl: "https://agent402.test",
  ownerEmailOf: async (id) => emails[id] || null,
  sendEmail: async (m) => { sent.push(m); return true; },
  verifyBotCheck: async (a) => { botCalls.push(a); if (botAnswer === "down") throw new Error("down"); return botAnswer; },
  log: (...a) => logged.push(a.join(" ")),
});
const svc = mk();
const store = svc._store;

// ---- 4. create ----
{
  const doc = await svc.create({ ...SPEC, allowedOrigins: ["https://example.com"] }, { owner: null, ownerEmail: null });
  ok(doc.answer.registered === false && (await store.listInboxes()).length === 0 && doc.answer.postUrl && doc.answer.readKey, "the documentation example is answered in full and stores nothing");
  ok((await rejects(svc.create(SPEC, { owner: null })))?.statusCode === 403, "a real inbox with no credits key is refused 403");
  ok((await rejects(svc.create(SPEC, { owner: "k_none", ownerEmail: null })))?.error === "owner_email_unproven", "a credits key with no proven email is refused");
  const made = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  ok(made.answer.registered === true && made.answer.ownerEmail === "o***@shop.test", "control: with a proven email the inbox is made, the email shown masked");
  const pend = await store.getInbox(made.answer.id);
  ok(pend.pending && (await rejects(svc.post(made.answer.id, { origin: "https://shop.test", ip: "198.51.100.1", body: { name: "a", email: "a@b.co" } })))?.statusCode === 404, "a pending inbox takes no post");
  ok(await made.settle(true) && !(await store.getInbox(made.answer.id)).pending, "a settled call activates it");
  const lost = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await lost.settle(false);
  ok(!(await store.getInbox(lost.answer.id)), "a call that did not settle removes it");
  const stale = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  clock += fi.PENDING_MS + 1000;
  const sw1 = await svc.sweep();
  ok(sw1.droppedPending === 1 && !(await store.getInbox(stale.answer.id)) && !!(await store.getInbox(made.answer.id)), "the sweep drops a pending inbox nothing settled (control: the settled one stays)");
  ok(JSON.stringify(await store.getInbox(made.answer.id)).indexOf("owner@shop.test") < 0, "the stored inbox holds the key id, never the email");
  ok(JSON.stringify(await store.getInbox(made.answer.id)).indexOf(made.answer.readKey) < 0, "the read key is stored only as a digest");
  globalThis.MADE = made;
}
// The kit: the hook on the request, a switch check before anything.
{
  const calls = [];
  const fake = () => ({ create: async (input, o) => { calls.push(o); return { answer: { registered: true }, settle: async (okv) => { calls.push({ settled: okv }); } }; } });
  const h = kit.makeFormInboxHandler({ service: fake, emailOfKeyId: async () => "owner@shop.test" });
  const req = { headers: {}, creditsKeyId: "k_owner", res: { once() {} } };
  await h(SPEC, req);
  ok(calls[0].owner === "k_owner" && calls[0].ownerEmail === "owner@shop.test" && calls[0].pending === true && req.__onSettled?.length === 1, "the kit makes the inbox pending under the paying key and leaves a settle hook");
  await req.__onSettled[0](true);
  ok(calls[1]?.settled === true, "the hook settles the inbox with the call's outcome");
  const off = kit.makeFormInboxHandler({ service: fake, enabled: () => false });
  ok((await rejects(off(SPEC, req)))?.statusCode === 503, "switch off: the handler answers 503 before anything");
  const def = kit.FORM_INBOX_TOOLS_ALL[0];
  ok(def.creditsOnly === true && def.route === "POST /api/form-inbox" && def.discovery.example.allowedOrigins[0] === "https://example.com", "the catalog entry is credits only and its example names a documentation host");
  const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
  const { hasLastingEffect } = await import("../src/lasting-effect-slugs.js");
  const freeTier = readFileSync(new URL("../src/free-tier.js", import.meta.url), "utf8");
  ok(WALLET_ONLY_SLUGS.has("form-inbox") && hasLastingEffect("form-inbox") && !freeTier.includes("form-inbox"), "never free (wallet-only, not in the free tier) and a lasting effect");
}
const made = globalThis.MADE;
const ID = made.answer.id;
const RK = made.answer.readKey;
const ORIGIN = "https://shop.test";
let ipSeq = 0;
const post = (body, { ip = `198.51.${(ipSeq++ % 200) + 1}.7`, origin = ORIGIN } = {}) => svc.post(ID, { origin, ip, body });

// ---- 5. the bot-check secret ----
const SECRET = "0x4AAAAAAA-test-secret-value-1234567890";
let tsId = null;
{
  const t = await svc.create({ ...SPEC, turnstileSecret: SECRET }, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await t.settle(true);
  tsId = t.answer.id;
  const rec = await store.getInbox(tsId);
  ok(!JSON.stringify(rec).includes(SECRET) && rec.turnstile?.ct && fi.openSecret(rec.turnstile) === SECRET, "the bot-check secret is stored encrypted and opens with the server key");
  ok(!JSON.stringify(t.answer).includes(SECRET) && t.answer.botCheck === "turnstile", "the create answer never returns the secret (it says a bot check is set)");
  const info = await svc.info(tsId, t.answer.readKey);
  ok(!JSON.stringify(info).includes(SECRET), "the owner's view never returns it");
  const exp = await svc.operatorExport(tsId);
  ok(!JSON.stringify(exp).includes(SECRET), "the operator export never returns it");
  ok((await rejects(Promise.resolve().then(() => fi.openSecret(rec.turnstile, { FORM_INBOX_KEY: "6b".repeat(32) })))) !== null, "another server key cannot open it");
  botAnswer = false;
  ok((await rejects(svc.post(tsId, { origin: ORIGIN, ip: "203.0.113.9", body: { name: "a", email: "a@b.co", "cf-turnstile-response": "tok" } })))?.error === "bot_check_failed", "a failed bot check is refused 403");
  ok((await rejects(svc.post(tsId, { origin: ORIGIN, ip: "203.0.113.9", body: { name: "a", email: "a@b.co" } })))?.error === "bot_check_failed", "a post with no bot-check token is refused");
  botAnswer = "down";
  ok((await rejects(svc.post(tsId, { origin: ORIGIN, ip: "203.0.113.9", body: { name: "a", email: "a@b.co", "cf-turnstile-response": "tok" } })))?.statusCode === 503, "a bot check that cannot be asked is a 503 to retry, nothing stored");
  botAnswer = true;
  const okPost = await svc.post(tsId, { origin: ORIGIN, ip: "203.0.113.9", body: { name: "a", email: "a@b.co", "cf-turnstile-response": "tok" } });
  ok(okPost.stored === true && botCalls.at(-1).secret === SECRET && botCalls.at(-1).token === "tok" && !("remoteip" in botCalls.at(-1)), "control: a passed check stores the post; the check is sent the secret and token, never the address");
  ok(!logged.join("\n").includes(SECRET), "the secret never reaches a log line");
}

// ---- 6. posts ----
{
  ok((await rejects(post({ name: "x", email: "x@y.co" }, { origin: "https://evil.test" })))?.statusCode === 403, "a post from another origin is refused 403");
  const hp = await post({ name: "bot", email: "b@b.co", _hp: "filled" });
  ok(hp.ok === true && hp.stored === false && (await store.countSubs(ID)) === 0, "a filled honeypot is answered as a success and stores nothing");
  // Nothing is refused for what a post holds (owner decision 2026-12-13): a
  // card, an SSN, a private or wallet key and a recovery phrase are each
  // replaced by their kind's mask, the post is delivered, the answer names
  // the kinds, and none of them is in a stored record, a log line or an email.
  const before = (await svc.status()).counts;
  const ssnPost = await post({ name: "x", email: "x@y.co", message: "my ssn is 123-45-6789" });
  const [ssnSub] = await store.pageSubs(ID, {});
  ok(ssnPost.ok === true && ssnPost.stored === true && ssnPost.masked === true && JSON.stringify(ssnPost.removed) === '["ssn"]' && ssnSub.fields.message === `my ssn is ${fi.MASKS.ssn}`, "an SSN in a post is masked and the post delivered, never refused; the answer names the kind");
  await svc.deleteSubmission(ID, RK, ssnSub.id);
  const key = createHash("sha256").update("section 6 key").digest("hex");
  const words12 = BIP39_ENGLISH.slice(100, 112).join(" ");
  const card = await post({ name: "Cara", email: "cara@y.co", message: `my card 4111 1111 1111 1111, key ${key}, words ${words12}; thanks` });
  const [cardSub] = await store.pageSubs(ID, {});
  const storedAll = JSON.stringify([await store.listInboxes(), await store.pageSubs(ID, { limit: 500 })]);
  ok(card.ok === true && card.stored === true && card.masked === true && JSON.stringify(card.removed) === '["card_number","private_key","recovery_phrase"]' && cardSub.fields.message === `my card ${fi.CARD_MASK}, key ${fi.MASKS.private_key}, words ${fi.MASKS.recovery_phrase}; thanks` && cardSub.fields.name === "Cara", "a post holding a card, a key and a phrase is delivered with each masked by its kind and every other word as sent, and the answer names the kinds");
  const leaked = (t) => /4111.?1111.?1111.?1111/.test(t) || t.includes("123-45-6789") || t.includes(key) || t.includes(words12);
  ok(!leaked(storedAll) && !leaked(logged.join("\n")) && !leaked(JSON.stringify(sent)), "none of them is in a stored record, log line or email");
  const after = (await svc.status()).counts;
  ok(before.masked === 0 && after.masked === 2 && after.maskedKinds.ssn === 1 && after.maskedKinds.card_number === 1 && after.maskedKinds.private_key === 1 && after.maskedKinds.recovery_phrase === 1 && !("refusedCredential" in after), "the masked posts are counted by kind; no post is counted as refused for its content");
  ok((await store.getInbox(ID)).removedSinceDigest?.ssn === 1 && (await store.getInbox(ID)).removedSinceDigest?.card_number === 1, "the inbox keeps counts by kind for the owner's digest, never a value");
  await svc.deleteSubmission(ID, RK, cardSub.id);
  ok((await rejects(post({ name: "x", email: "not-an-email" })))?.field === "email", "a field of the wrong type is refused naming it");
  ok((await rejects(post({ email: "x@y.co" })))?.field === "name", "a missing required field is refused naming it");
  ok((await rejects(post({ name: "x", email: "x@y.co", topic: "other" })))?.field === "topic", "a choice outside the options is refused");
  const good = await post({ name: "Ada", email: "ada@x.co", message: "Hi", extra: "dropped", topic: "sales" });
  ok(good.stored === true && (await store.countSubs(ID)) === 1, "control: a good post is stored");
  const [only] = await store.pageSubs(ID, {});
  ok(!("extra" in only.fields) && Object.keys(only).sort().join(",") === "at,fields,id,nt" && /^[0-9a-f]{4}$/.test(only.nt), "a submission keeps only the allowed fields, the time and a 16-bit network tag (no address, no agent)");
  ok(!JSON.stringify(await store.listInboxes()).includes("198.51.") && !JSON.stringify(await store.pageSubs(ID, { limit: 500 })).includes("198.51."), "no visitor address is stored anywhere");
  // the per-address limit: 5 a minute from one address, then 429; another address is served.
  let limited = null;
  for (let i = 0; i < 6; i++) { const e = await rejects(post({ name: `n${i}`, email: "a@b.co" }, { ip: "192.0.2.50" })); if (e) { limited = e; break; } }
  ok(limited?.statusCode === 429 && limited.retryAfterSeconds > 0, "one address past 5 posts a minute is answered 429 with Retry-After");
  ok((await post({ name: "z", email: "z@b.co" }, { ip: "192.0.3.51" })).stored === true, "control: an address in another network is served");
  ok((await rejects(post({ name: "z", email: "z@b.co" }, { ip: "2001:db8:1:2::9" }))) === null && (await rejects(post({ name: "z", email: "z@b.co" }, { ip: "2001:db8:1:2::a" }))) === null, "control: IPv6 posts are served");
}
// capacity and the post period
{
  const c = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await c.settle(true);
  // Fill it to its stored cap directly (the post path's own windows are tested below).
  for (let i = 0; i < fi.MAX_POSTS_PER_INBOX; i++) await store.addSub(c.answer.id, { id: `${(clock - 1e6 + i).toString(36).padStart(10, "0")}${"0".repeat(12)}`, at: clock - 1e6 + i, fields: { name: "x" } });
  const cur = await store.getInbox(c.answer.id);
  cur.posts = 5; // the received count is shown, not the cap: the cap reads what the inbox holds
  await store.putInbox(cur);
  ok((await rejects(svc.post(c.answer.id, { origin: ORIGIN, ip: "192.0.2.80", body: { name: "a", email: "a@b.co" } })))?.error === "inbox_full", "an inbox holding its most posts is refused, nothing stored");
  const [first] = await store.pageSubs(c.answer.id, { limit: 1 });
  await svc.deleteSubmission(c.answer.id, c.answer.readKey, first.id);
  ok((await svc.post(c.answer.id, { origin: ORIGIN, ip: "192.0.2.82", body: { name: "a", email: "a@b.co" } })).stored === true, "an owner's delete gives a place back: the next post is stored inside the paid period");
  ok((await rejects(svc.post(c.answer.id, { origin: ORIGIN, ip: "192.0.2.83", body: { name: "b", email: "b@b.co" } })))?.error === "inbox_full", "control: full again once that place is taken");
  ok(fi.MAX_POSTS_PER_INBOX === (await svc.info(c.answer.id, c.answer.readKey)).limits.postsStored, "the owner's view names the cap as posts stored");
  clock += (fi.FORM_INBOX_DAYS * DAY) + 1000;
  ok((await rejects(svc.post(ID, { origin: ORIGIN, ip: "192.0.2.81", body: { name: "a", email: "a@b.co" } })))?.error === "inbox_closed", "after its 30 days an inbox takes no post (410)");
  clock -= (fi.FORM_INBOX_DAYS * DAY) + 1000;
}

// the shared windows: refused posts never spend the inbox-wide minute, and
// the per-address limits count an IPv6 /48 as one poster.
{
  const W = fi.createFormInboxes({ store: fi.createMemoryStore(), now: () => clock, verifyBotCheck: async ({ token }) => token === "good" });
  const A = await W.create({ ...SPEC, turnstileSecret: SECRET }, { owner: "k_w", ownerEmail: "w@shop.test", pending: false });
  const idA = A.answer.id;
  const v6 = (n) => `2001:db8:aaaa:${n.toString(16)}::1`; // the n-th /64 of one /48
  let refused403 = 0, limited = 0;
  for (let n = 0; n < 12; n++) for (let k = 0; k < 5; k++) { const e = await rejects(W.post(idA, { origin: ORIGIN, ip: `198.18.${n}.${k}`, body: { name: "x", email: "x@y.co", "cf-turnstile-response": "bad" } })); if (e?.statusCode === 403) refused403++; if (e?.statusCode === 429) limited++; }
  ok(refused403 === 60 && limited === 0, `60 posts failing the bot check are each refused 403 (${refused403}, 429s ${limited})`);
  ok((await W.post(idA, { origin: ORIGIN, ip: "203.0.113.200", body: { name: "Real", email: "r@y.co", "cf-turnstile-response": "good" } })).stored === true, "a real visitor after them is stored: refused posts never spend the inbox-wide minute");
  // the same 60 refused through a bad field, a credential value and the honeypot
  for (let i = 0; i < 20; i++) await rejects(W.post(idA, { origin: ORIGIN, ip: `198.19.${i}.1`, body: { email: "x@y.co" } }));
  for (let i = 0; i < 20; i++) await rejects(W.post(idA, { origin: ORIGIN, ip: `198.19.${i}.2`, body: { name: "x", email: "not-an-email", "cf-turnstile-response": "good" } }));
  for (let i = 0; i < 20; i++) await W.post(idA, { origin: ORIGIN, ip: `198.19.${i}.3`, body: { name: "x", email: "x@y.co", _hp: "bot" } });
  ok((await W.post(idA, { origin: ORIGIN, ip: "203.0.113.201", body: { name: "Real", email: "r@y.co", "cf-turnstile-response": "good" } })).stored === true, "nor do posts refused for a missing field, a mistyped field or a filled honeypot");
  // control: accepted posts still meet the inbox-wide minute
  let inboxLimited = null;
  for (let i = 0; i < fi.PER_INBOX_PER_MINUTE + 2 && !inboxLimited; i++) { const e = await rejects(W.post(idA, { origin: ORIGIN, ip: `100.64.${i}.9`, body: { name: `ok${i}`, email: "a@y.co", "cf-turnstile-response": "good" } })); if (e) inboxLimited = e; }
  ok(inboxLimited?.statusCode === 429 && inboxLimited.retryAfterSeconds > 0, "control: accepted posts past the inbox-wide minute are answered 429 with Retry-After");
  clock += 61_000;
  // an IPv6 /48 is one poster for the per-address limits
  const B = await W.create(SPEC, { owner: "k_w", ownerEmail: "w@shop.test", pending: false });
  let v6Limited = null, stored = 0;
  for (let n = 0; n < 12 && !v6Limited; n++) { const e = await rejects(W.post(B.answer.id, { origin: ORIGIN, ip: v6(n), body: { name: "s", email: "s@y.co" } })); if (e) v6Limited = e; else stored++; }
  ok(v6Limited?.statusCode === 429 && stored === fi.PER_ADDRESS_PER_MINUTE, `distinct /64s of one /48 share the per-address minute (${stored} stored, then 429)`);
  ok((await rejects(W.post(B.answer.id, { origin: ORIGIN, ip: "2001:db8:bbbb:1::1", body: { name: "s", email: "s@y.co" } }))) === null, "control: an address in another /48 is served");
  ok(fi.addressNetwork("2001:db8:aaaa:7::1") === fi.addressNetwork("2001:db8:aaaa:ffff::2") && fi.addressNetwork("192.0.2.7") === fi.addressNetwork("192.0.2.200") && fi.addressNetwork("::ffff:192.0.2.9") === fi.addressNetwork("192.0.2.7"), "IPv6 folds to its /48 and IPv4 to its /24, a mapped address included");
  ok(fi.addressNetwork("192.0.2.7") !== fi.addressNetwork("192.0.3.7") && fi.addressNetwork("2001:db8:aaaa::1") !== fi.addressNetwork("2001:db8:aaab::1"), "control: the next /24 and the next /48 are other networks");
  // 20 addresses of one IPv4 /24 are one poster for the per-address limits
  const C = await W.create(SPEC, { owner: "k_w", ownerEmail: "w@shop.test", pending: false });
  let v4Limited = null, v4Stored = 0;
  for (let n = 1; n <= 20 && !v4Limited; n++) { const e = await rejects(W.post(C.answer.id, { origin: ORIGIN, ip: `203.0.113.${n}`, body: { name: "s", email: "s@y.co" } })); if (e) v4Limited = e; else v4Stored++; }
  ok(v4Limited?.statusCode === 429 && v4Stored === fi.PER_ADDRESS_PER_MINUTE, `distinct addresses of one /24 share the per-address minute (${v4Stored} stored, then 429)`);
  ok((await rejects(W.post(C.answer.id, { origin: ORIGIN, ip: "203.0.114.1", body: { name: "s", email: "s@y.co" } }))) === null, "control: an address in the next /24 is served");
}

// one network's share of an inbox's places: an IPv4 /24 (or an IPv6 /48)
// holds at most MAX_POSTS_PER_NETWORK of them, day after day; a delete, the
// operator's delete and the retention sweep give its places back.
{
  let t = clock;
  const S = fi.createFormInboxes({ store: fi.createMemoryStore(), now: () => t });
  const I = await S.create({ ...SPEC, retentionDays: 2 }, { owner: "k_n", ownerEmail: "n@shop.test", pending: false });
  const id = I.answer.id, key = I.answer.readKey;
  const flood = async (ipOf, days) => {
    let stored = 0, share = 0;
    for (let d = 0; d < days; d++) {
      for (let m = 0; m < 30; m++) { t += 61_000; for (let n = 0; n < 20; n++) { const e = await rejects(S.post(id, { origin: ORIGIN, ip: ipOf(n), body: { name: "s", email: "s@y.co" } })); if (!e) stored++; else if (e.error === "network_share") share++; } }
      t += DAY;
    }
    return { stored, share };
  };
  const v4 = await flood((n) => `203.0.113.${n + 1}`, 4);
  ok(v4.stored === fi.MAX_POSTS_PER_NETWORK && v4.share > 0, `20 addresses of one /24 over four days hold ${v4.stored} places (cap ${fi.MAX_POSTS_PER_NETWORK} of ${fi.MAX_POSTS_PER_INBOX}), then 429 network_share`);
  const v6 = await flood((n) => `2001:db8:cccc:${(n + 1).toString(16)}::1`, 4);
  ok(v6.stored === fi.MAX_POSTS_PER_NETWORK, `20 /64s of one /48 hold ${v6.stored} places`);
  ok((await rejects(S.post(id, { origin: ORIGIN, ip: "198.51.100.7", body: { name: "Real", email: "r@y.co" } }))) === null, "control: a visitor from another network is stored beside them");
  const shownInfo = await S.info(id, key);
  ok(shownInfo.limits.postsStoredPerNetwork === fi.MAX_POSTS_PER_NETWORK && !JSON.stringify(shownInfo).includes("\"nets\""), "the owner's view names the per-network cap and shows no tag");
  // the owner deletes one of the /24's posts: one place comes back to it
  const page = await S.read(id, key, { limit: 500 });
  ok(page.submissions.length > 0 && page.submissions.every((s) => !("nt" in s)), "a read answer carries no network tag");
  const tag24 = fi.networkTag(id, "203.0.113.9");
  const mine = (await S._store.pageSubs(id, { limit: 500 })).filter((s) => s.nt === tag24);
  ok(mine.length === fi.MAX_POSTS_PER_NETWORK, `the /24's posts carry its tag (${mine.length})`);
  await S.deleteSubmission(id, key, mine[0].id);
  t += 61_000;
  const back = await rejects(S.post(id, { origin: ORIGIN, ip: "203.0.113.50", body: { name: "s", email: "s@y.co" } }));
  const after = await rejects(S.post(id, { origin: ORIGIN, ip: "203.0.113.51", body: { name: "s", email: "s@y.co" } }));
  ok(back === null && after?.error === "network_share", "an owner's delete gives the network exactly one place back");
  await S.operatorDeleteSubmission(id, mine[1].id);
  t += 61_000;
  ok((await rejects(S.post(id, { origin: ORIGIN, ip: "203.0.113.52", body: { name: "s", email: "s@y.co" } }))) === null, "so does the operator's delete");
  // the retention sweep gives every pruned place back
  t += 3 * DAY;
  await S.sweep();
  const rec = await S._store.getInbox(id);
  ok(rec && (!rec.nets || Object.keys(rec.nets).length === 0), "the retention sweep gives every pruned place back (no count left)");
  ok((await rejects(S.post(id, { origin: ORIGIN, ip: "203.0.113.60", body: { name: "s", email: "s@y.co" } }))) === null, "the /24 posts again once its places are back");
  // the tag is keyed per inbox and is 16 bits
  ok(/^[0-9a-f]{4}$/.test(fi.networkTag(id, "203.0.113.1")) && fi.networkTag(id, "203.0.113.1") === fi.networkTag(id, "203.0.113.77") && fi.networkTag(id, "203.0.113.1") !== fi.networkTag(I.answer.id.replace(/.$/, (c) => (c === "0" ? "1" : "0")), "203.0.113.1"), "the tag is 16 bits of a per-inbox keyed hash of the network");
}

// the caps under concurrent creates: count and write are one step, through the kit's handler as the paid route runs it.
{
  const capEnv = { ...process.env, FORM_INBOX_MAX: "30" };
  const C = fi.createFormInboxes({ store: fi.createMemoryStore(), env: capEnv });
  const h = kit.makeFormInboxHandler({ service: () => C, emailOfKeyId: async () => "owner@acme.test", enabled: () => true });
  const input = { fields: [{ name: "message" }], allowedOrigins: ["https://acme-widgets.test"] };
  const res = await Promise.allSettled(Array.from({ length: 40 }, () => h(input, { creditsKeyId: "key-1" })));
  const made = res.filter((r) => r.status === "fulfilled" && r.value.registered).length;
  const refused = res.filter((r) => r.status === "rejected" && r.reason.statusCode === 409).length;
  const held = (await C._store.listInboxes()).filter((r) => r.owner === "key-1").length;
  ok(made === fi.formInboxesPerOwner() && held === fi.formInboxesPerOwner() && refused === 40 - made, `40 concurrent creates from one key keep the per-owner cap (${held} kept, ${refused} refused 409)`);
  ok((await h(input, { creditsKeyId: "key-2" })).registered === true, "control: another owner's create is made beside them");
  const many = await Promise.allSettled(Array.from({ length: 12 }, (_, i) => h(input, { creditsKeyId: `key-x${i}` })));
  ok((await C._store.listInboxes()).length === 30 && many.filter((r) => r.status === "rejected" && r.reason.statusCode === 503).length === 3, "concurrent creates from many owners keep the server cap (30 kept, the rest 503)");
}

// ---- 7. reads ----
{
  ok((await rejects(svc.read(ID, "fir_" + "A".repeat(43))))?.statusCode === 404, "a wrong read key is a 404, as an unknown id is");
  ok((await rejects(svc.read("fi_" + "0".repeat(24), RK)))?.statusCode === 404, "control: an unknown id is the same 404");
  for (let i = 0; i < 5; i++) await post({ name: `p${i}`, email: `p${i}@x.co`, message: i === 0 ? "=HYPERLINK(\"http://x\")" : "ok", topic: i % 2 ? "support" : "sales" }, { ip: `198.51.100.${100 + i}` });
  const all = await svc.read(ID, RK, { limit: 500 });
  ok(all.untrustedContent === true && all.complete === true && all.submissions.length >= 6, `the key reads every submission, marked untrusted (${all.submissions.length})`);
  const p1 = await svc.read(ID, RK, { limit: 2 });
  const p2 = await svc.read(ID, RK, { limit: 2, cursor: p1.nextCursor });
  ok(p1.truncated && p1.nextCursor && p2.submissions[0].id > p1.submissions[1].id, "a page past its limit says so and the cursor continues after it");
  const f = await svc.read(ID, RK, { field: "topic", equals: "support", limit: 500 });
  ok(f.submissions.length > 0 && f.submissions.every((s) => s.fields.topic === "support"), "field=equals filters");
  const csv = svc.toCsv(all);
  ok(csv.includes(`"'=HYPERLINK(""http://x"")"`) && csv.startsWith(`"id","at","name","email","message","topic"`), "CSV quotes every cell and prefixes a formula so a spreadsheet does not run it");
  {
    const leads = [" =1+1", "\u3000=cmd", "\t@SUM(A1)", "  +1", "\u00a0-2+3", "\uff1dHYPERLINK(\"x\")", " \uff0b1", "\uff0d1", "\uff20A1", "\ufeff=1", "\n=1"];
    const missed = leads.filter((v) => !fi.csvCell(v).startsWith(`"'`));
    ok(missed.length === 0, `a formula lead after spaces, or in its full-width form, is neutralized (${JSON.stringify(missed)})`);
    const plain = ["hello = world", "a+b", "user@example.com", " plain text", "1-2", "\uff21bc", ""];
    const touched = plain.filter((v) => fi.csvCell(v).startsWith(`"'`));
    ok(touched.length === 0, `controls: text with a formula sign later on, or none, is left as written (${JSON.stringify(touched)})`);
    const t0 = oursMs();
    fi.csvCell(" ".repeat(100_000) + "x");
    ok(oursMs() - t0 < 50, "a long run of spaces is read in linear time");
  }
  const since = await svc.read(ID, RK, { since: new Date(clock + 1000).toISOString() });
  ok(since.submissions.length === 0, "since filters by arrival time");
}

// ---- 8. deletion, takedown, hold ----
{
  const page = await svc.read(ID, RK, { limit: 1 });
  const sid = page.submissions[0].id;
  ok((await rejects(svc.deleteSubmission(ID, "fir_" + "B".repeat(43), sid)))?.statusCode === 404, "only the key deletes");
  ok((await svc.deleteSubmission(ID, RK, sid)).deleted === true && !(await svc.read(ID, RK, { limit: 500 })).submissions.some((s) => s.id === sid), "the owner deletes one submission at once");
  await svc.operatorSet(ID, { hold: true, note: "legal request" });
  ok((await rejects(svc.deleteSubmission(ID, RK, (await svc.read(ID, RK, { limit: 1 })).submissions[0].id)))?.error === "records_hold", "under a records hold a deletion is refused and nothing is deleted");
  const held = await svc.deleteInbox(ID, RK);
  ok(held.held === true && !!(await store.getInbox(ID)) && (await rejects(post({ name: "a", email: "a@b.co" }, { ip: "192.0.2.99" })))?.statusCode === 404, "an inbox delete under a hold is recorded, takes no more posts, and keeps the data");
  clock += 200 * DAY;
  await svc.sweep();
  ok(!!(await store.getInbox(ID)) && (await store.countSubs(ID)) > 0, "the sweep deletes nothing under a hold, however old");
  await svc.operatorSet(ID, { hold: false, note: "released" });
  await svc.sweep();
  ok(!(await store.getInbox(ID)) && (await store.countSubs(ID)) === 0, "once the hold ends the sweep carries out the owner's delete");
  clock -= 200 * DAY;
  // takedown
  const t = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await t.settle(true);
  await svc.post(t.answer.id, { origin: ORIGIN, ip: "192.0.2.120", body: { name: "a", email: "a@b.co" } });
  await svc.operatorSet(t.answer.id, { takedown: true, note: "abuse report" });
  ok((await rejects(svc.post(t.answer.id, { origin: ORIGIN, ip: "192.0.2.121", body: { name: "a", email: "a@b.co" } })))?.statusCode === 410, "a taken-down inbox takes no post");
  ok((await rejects(svc.read(t.answer.id, t.answer.readKey)))?.statusCode === 410, "a taken-down inbox is not read");
  ok((await svc.deleteInbox(t.answer.id, t.answer.readKey)).deleted === true && !(await store.getInbox(t.answer.id)), "control: its owner can still delete it");
  const v = await svc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await v.settle(true);
  await svc.post(v.answer.id, { origin: ORIGIN, ip: "192.0.2.122", body: { name: "a", email: "a@b.co" } });
  const vs = (await svc.read(v.answer.id, v.answer.readKey)).submissions[0].id;
  ok((await svc.operatorDeleteSubmission(v.answer.id, vs)).status === "deleted" && (await store.countSubs(v.answer.id)) === 0, "the operator deletes one submission on a visitor's request");
  globalThis.V = v;
}

// ---- 9. retention and the digest ----
{
  const r = await svc.create({ ...SPEC, retentionDays: 3, name: "Leads <b>" }, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await r.settle(true);
  await svc.post(r.answer.id, { origin: ORIGIN, ip: "192.0.2.130", body: { name: "Secret Person", email: "sp@x.co", message: "private words" } });
  sent.length = 0;
  clock += DAY + 1000;
  await svc.sweep();
  const digest = sent.find((m) => m.subject.includes("Leads"));
  ok(digest && digest.to === "owner@shop.test", "the digest goes to the email of the credits key that paid");
  ok(digest && !digest.text.includes("Secret Person") && !digest.text.includes("private words") && !digest.html.includes("<b>") && /1 new submission/.test(digest.text) && !/removed/.test(digest.text), "the digest counts and links; it carries no submitted value and escapes the inbox name (control: no removed line when nothing was masked)");
  sent.length = 0;
  await svc.sweep();
  ok(!sent.some((m) => m.subject.includes("Leads")), "no second digest without new submissions");
  // Masked posts: the next digest counts them by kind, never a value, then clears.
  await svc.post(r.answer.id, { origin: ORIGIN, ip: "192.0.2.132", body: { name: "M1", email: "m@x.co", message: "ssn 123-45-6789, card 4111 1111 1111 1111" } });
  await svc.post(r.answer.id, { origin: ORIGIN, ip: "192.0.2.133", body: { name: "M2", email: "m@x.co", message: "card 5555 5555 5555 4444" } });
  sent.length = 0;
  clock += DAY + 1000;
  await svc.sweep();
  const md = sent.find((m) => m.subject.includes("Leads"));
  ok(md && /2 new submissions/.test(md.text) && md.text.includes("where it looked like a card number (2) or a Social Security number (1)") && !/4111|5555|6789/.test(md.text + md.html) && !("removedSinceDigest" in (await store.getInbox(r.answer.id))), `the digest counts masked posts by kind and clears the counts once sent (${md?.text.split("\n").find((l) => /removed/.test(l))})`);
  const o = await svc.create({ ...SPEC, name: "Other" }, { owner: "k_gone", ownerEmail: "gone@shop.test" });
  await o.settle(true);
  await svc.post(o.answer.id, { origin: ORIGIN, ip: "192.0.2.131", body: { name: "a", email: "a@b.co" } });
  clock += DAY + 1000;
  sent.length = 0;
  const out = await svc.sweep();
  ok(!sent.some((m) => m.subject.includes("Other")) && out.digestSkipped >= 1, "a key with no proven email now (refunded, disabled) gets no digest, and nothing goes elsewhere");
  clock += 2 * DAY;
  const pr = await svc.sweep();
  ok(pr.prunedSubmissions >= 1 && (await store.countSubs(r.answer.id)) === 0, "a submission past its retention is deleted by the sweep");
  clock += (fi.FORM_INBOX_DAYS + 3) * DAY;
  await svc.sweep();
  ok(!(await store.getInbox(r.answer.id)), "an inbox is deleted once its post period and retention have passed");
  // A failed send keeps the count: the next period's digest counts it.
  {
    const f = await svc.create({ ...SPEC, name: "Failing" }, { owner: "k_owner", ownerEmail: "owner@shop.test" });
    await f.settle(true);
    await svc.post(f.answer.id, { origin: ORIGIN, ip: "192.0.2.132", body: { name: "a", email: "a@b.co" } });
    const fsvc = fi.createFormInboxes({ store, now: () => clock, baseUrl: "https://agent402.test", ownerEmailOf: async (id) => emails[id] || null, sendEmail: async (m) => { if (m.subject.includes("Failing")) return false; sent.push(m); return true; }, log: () => {} });
    clock += DAY + 1000;
    const r1 = await fsvc.sweep();
    ok(r1.digestFailed >= 1 && (await store.getInbox(f.answer.id)).newSinceDigest === 1, "a digest whose send failed keeps the inbox's count");
    await svc.post(f.answer.id, { origin: ORIGIN, ip: "192.0.2.133", body: { name: "b", email: "b@b.co" } });
    sent.length = 0;
    const r2 = await fsvc.sweep();
    ok(r2.digests === 0 && !sent.some((m) => m.subject.includes("Failing")), "control: within the digest period no second send is tried");
    clock += DAY + 1000;
    sent.length = 0;
    await svc.sweep();
    const next = sent.find((m) => m.subject.includes("Failing"));
    ok(next && /2 new submissions/.test(next.text) && (await store.getInbox(f.answer.id)).newSinceDigest === 0, `the next sent digest counts the kept post with the new one, then clears (${next?.subject})`);
    const nos = await svc.create({ ...SPEC, name: "NoRecipient" }, { owner: "k_gone", ownerEmail: "gone@shop.test" });
    await nos.settle(true);
    await svc.post(nos.answer.id, { origin: ORIGIN, ip: "192.0.2.134", body: { name: "a", email: "a@b.co" } });
    clock += DAY + 1000;
    await svc.sweep();
    ok((await store.getInbox(nos.answer.id)).newSinceDigest === 1, "with no recipient now, the count is kept too");
  }
}

// ---- 9b. retention whatever the switch says, and the word that reads it ----
{
  const ms = fi.createMemoryStore();
  const dsvc = mk(ms);
  ok((await fi.readFormInboxSweepWord({ store: ms, now: clock })) === "ok", "with no inbox stored the retention word reads ok");
  const d = await dsvc.create({ ...SPEC, retentionDays: 2, name: "Unset" }, { owner: "k_owner", ownerEmail: "owner@shop.test" });
  await d.settle(true);
  await dsvc.post(d.answer.id, { origin: ORIGIN, ip: "192.0.2.140", body: { name: "a", email: "a@b.co" } });
  ok((await fi.readFormInboxSweepWord({ store: ms, now: Date.now() + fi.SWEEP_STALE_MS + 1000 })) === "stale", "inboxes stored and no sweep in three periods: stale");
  sent.length = 0;
  clock += 3 * DAY;
  const out = await dsvc.sweep({ deletionOnly: true });
  ok(out.prunedSubmissions === 1 && (await ms.countSubs(d.answer.id)) === 0 && !sent.some((m) => m.subject.includes("Unset")), "a deletion-only sweep (FORM_INBOX unset) deletes past retention and sends no digest");
  ok((await ms.sweptAt()) === clock && (await fi.readFormInboxSweepWord({ store: ms, now: clock + 1000 })) === "ok", "a finished sweep is marked and the word reads ok");
  ok((await fi.readFormInboxSweepWord({ store: ms, now: clock + fi.SWEEP_STALE_MS + 1000 })) === "stale", "control: three sweep periods later with no sweep the word reads stale again");
  const broken = { hasInboxes: async () => { throw new Error("down"); } };
  ok((await fi.readFormInboxSweepWord({ store: broken, now: clock })) === "unknown", "an unreadable store reads unknown");
  const server = serverSource();
  ok(/startFormInboxSweep\(\{ deletionOnly: \(\) => !formInboxDataServed\(\) \}\);/.test(server) && !/startFormInboxSweep\(\{ enabled/.test(server), "the server starts the sweep whatever the switch says, deletion only while the data is not served");
  ok(/\.\.\.\(full \? \{ formInboxSweep: /.test(server), "the retention word is on the operator view only");
}

// ---- 10. the file store ----
{
  const dir = mkdtempSync(join(tmpdir(), "form-inbox-"));
  try {
    const s1 = fi.createMemoryStore({ dir });
    const svc1 = mk(s1);
    const c = await svc1.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
    await c.settle(true);
    await svc1.post(c.answer.id, { origin: ORIGIN, ip: "192.0.2.140", body: { name: "Ada", email: "a@b.co" } });
    const files = readdirSync(dir);
    ok(files.length === 1 && (statSync(join(dir, files[0])).mode & 0o077) === 0, "the file store writes one private (0600) file per inbox");
    const svc2 = mk(fi.createMemoryStore({ dir }));
    ok((await svc2.read(c.answer.id, c.answer.readKey)).submissions.length === 1, "a restart reads the inbox and its submissions back");
    await svc2.deleteInbox(c.answer.id, c.answer.readKey);
    ok(readdirSync(dir).length === 0, "deleting the inbox deletes its file");
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

// ---- 11. the routes (port 0) ----
{
  const express = (await import("express")).default;
  const { mountFormInboxRoutes } = await import("../src/form-inbox-routes.js");
  const app = express();
  const rsvc = mk();
  mountFormInboxRoutes(app, { express, clientIp: (req) => req.headers["x-test-ip"] || req.ip, operatorAuthed: (req) => req.headers["x-operator-token"] === "op", operatorNotFound: (_q, res) => res.status(404).end(), service: () => rsvc });
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    const c = await rsvc.create({ ...SPEC, redirect: "https://shop.test/thanks" }, { owner: "k_owner", ownerEmail: "owner@shop.test" });
    await c.settle(true);
    const id = c.answer.id;
    const form = await fetch(`${base}/forms/${id}`, { method: "POST", redirect: "manual", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "x-test-ip": "192.0.2.150" }, body: "name=Ada&email=ada%40x.co&message=hello" });
    ok(form.status === 303 && form.headers.get("location") === "https://shop.test/thanks" && form.headers.get("access-control-allow-origin") === ORIGIN, "a form post is stored and redirected (303) to the owner's page, with CORS for its origin");
    // A redirected post with something masked: the 303 names the kinds in
    // form_removed for the owner's page; the post is stored with the masks.
    const formMasked = await fetch(`${base}/forms/${id}`, { method: "POST", redirect: "manual", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "x-test-ip": "192.0.2.170" }, body: "name=Ada&email=ada%40x.co&message=ssn%20123-45-6789%20card%204111%201111%201111%201111" });
    ok(formMasked.status === 303 && formMasked.headers.get("location") === "https://shop.test/thanks?form_removed=card_number%2Cssn", `a redirected post with something masked names the kinds in form_removed (${formMasked.headers.get("location")})`);
    const js = await fetch(`${base}/forms/${id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "x-test-ip": "192.0.2.151" }, body: JSON.stringify({ name: "Bo", email: "bo@x.co" }) });
    const jsBody = await js.json();
    ok(js.status === 200 && jsBody.ok === true && !("masked" in jsBody) && !("note" in jsBody), "a fetch() JSON post is answered JSON");
    // A post with a card number is delivered; its confirmation adds one line.
    const plain = await rsvc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
    await plain.settle(true);
    const jsCard = await fetch(`${base}/forms/${plain.answer.id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "x-test-ip": "192.0.2.160" }, body: JSON.stringify({ name: "Bo", email: "bo@x.co", message: "4111 1111 1111 1111" }) });
    const jsCardBody = await jsCard.json();
    ok(jsCard.status === 200 && jsCardBody.ok === true && jsCardBody.masked === true && jsCardBody.note === fi.CARD_MASK_NOTE && !JSON.stringify(jsCardBody).includes("4111"), "a JSON post with a card number is stored and answered with the note that a number was removed");
    const jsKey = await fetch(`${base}/forms/${plain.answer.id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "x-test-ip": "192.0.2.163" }, body: JSON.stringify({ name: "Bo", email: "bo@x.co", message: `my ssn is 123-45-6789 and ${BIP39_ENGLISH.slice(40, 52).join(" ")}` }) });
    const jsKeyBody = await jsKey.json();
    ok(jsKey.status === 200 && jsKeyBody.masked === true && JSON.stringify(jsKeyBody.removed) === '["ssn","recovery_phrase"]' && jsKeyBody.note === fi.removedNote(["ssn", "recovery_phrase"]) && !JSON.stringify(jsKeyBody).includes("6789"), "a JSON post with an SSN and a phrase is stored and answered with the kinds and a note naming them, never 422");
    const txCard = await fetch(`${base}/forms/${plain.answer.id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "x-test-ip": "192.0.3.161" }, body: "name=Ada&email=ada%40x.co&message=4111%201111%201111%201111" });
    const txText = await txCard.text();
    ok(txCard.status === 200 && txText === `Thanks, your message was sent.\n${fi.CARD_MASK_NOTE}\n` && !txText.includes("4111"), "a form post with a card number is answered with one added line saying a number was removed");
    const txPlain = await fetch(`${base}/forms/${plain.answer.id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded", "x-test-ip": "192.0.4.162" }, body: "name=Ada&email=ada%40x.co&message=hello" });
    ok((await txPlain.text()) === "Thanks, your message was sent.\n", "control: a post with no card number is answered without that line");
    const kept = (await rsvc.read(plain.answer.id, plain.answer.readKey, {})).submissions.map((x) => x.fields.message);
    ok(kept.filter((m) => m === fi.CARD_MASK).length === 2 && kept.includes("hello") && kept.includes(`my ssn is ${fi.MASKS.ssn} and ${fi.MASKS.recovery_phrase}`), "the masked posts are stored with their masks (control: the plain post as sent)");
    const mp = await fetch(`${base}/forms/${id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "multipart/form-data; boundary=x" }, body: "--x--" });
    ok(mp.status === 415, "a multipart (file) post is refused 415");
    const evil = await fetch(`${base}/forms/${id}`, { method: "POST", headers: { origin: "https://evil.test", "content-type": "application/json" }, body: JSON.stringify({ name: "x", email: "x@y.co" }) });
    ok(evil.status === 403 && !evil.headers.get("access-control-allow-origin"), "another origin is refused and given no CORS");
    const pre = await fetch(`${base}/forms/${id}`, { method: "OPTIONS", headers: { origin: ORIGIN } });
    ok(pre.status === 204 && pre.headers.get("access-control-allow-origin") === ORIGIN, "the preflight answers the allowed origin");
    const nokey = await fetch(`${base}/api/form-inbox/${id}/submissions`);
    ok(nokey.status === 404 && /private, no-store/.test(nokey.headers.get("cache-control") || ""), "a read without the key is a 404, never cached");
    const auth = { authorization: `Bearer ${c.answer.readKey}` };
    const list = await (await fetch(`${base}/api/form-inbox/${id}/submissions?limit=1`, { headers: auth })).json();
    ok(list.submissions.length === 1 && list.nextCursor, "the key reads a page with a cursor");
    const csv = await fetch(`${base}/api/form-inbox/${id}/submissions?format=csv&limit=1`, { headers: auth });
    ok(csv.status === 200 && /text\/csv/.test(csv.headers.get("content-type")) && csv.headers.get("x-next-cursor"), "CSV export with X-Next-Cursor");
    const del = await fetch(`${base}/api/form-inbox/${id}/submissions/${list.submissions[0].id}/delete`, { method: "POST", headers: auth });
    ok(del.status === 200 && (await del.json()).deleted === true, "the owner deletes a submission by POST");
    ok((await fetch(`${base}/__operator/form-inbox.json`)).status === 404, "the operator routes are 404 without the token");
    const opv = await (await fetch(`${base}/__operator/form-inbox.json`, { headers: { "x-operator-token": "op" } })).json();
    ok(opv.inboxes >= 1 && opv.switch?.posts === true, "control: with the token the operator reads counts");
    const td = await fetch(`${base}/__operator/form-inbox/takedown`, { method: "POST", headers: { "x-operator-token": "op", "content-type": "application/json" }, body: JSON.stringify({ id, on: true, note: "abuse report" }) });
    ok(td.status === 200 && (await td.json()).disabled === true, "the operator takes an inbox down");
    const after = await fetch(`${base}/forms/${id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", "x-test-ip": "192.0.2.152" }, body: JSON.stringify({ name: "x", email: "x@y.co" }) });
    ok(after.status === 410, "a taken-down inbox answers 410 to its form");
    process.env.FORM_INBOX = "closing";
    const closed = await fetch(`${base}/forms/${id}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" });
    const stillDel = await fetch(`${base}/api/form-inbox/${id}/delete`, { method: "POST", headers: auth });
    ok(closed.status === 503 && stillDel.status === 200, "closing: no post is taken, while the owner still deletes");
    process.env.FORM_INBOX = "";
    ok((await fetch(`${base}/api/form-inbox/${id}`, { headers: auth })).status === 503, "unset: every route answers 503");
    process.env.FORM_INBOX = "on";
  } finally { srv.close(); }
}

// ---- 11b. the form address under a flood: a per-address limit before any
// read, one store read per request, and a short memory of ids with no inbox ----
{
  const express = (await import("express")).default;
  const { mountFormInboxRoutes } = await import("../src/form-inbox-routes.js");
  const { createLimiter } = await import("../src/rate-limit.js");
  const fstore = fi.createMemoryStore();
  let reads = 0;
  const realGet = fstore.getInbox.bind(fstore);
  fstore.getInbox = async (id) => { reads++; return realGet(id); };
  const fsvc = mk(fstore);
  const app = express();
  mountFormInboxRoutes(app, { express, clientIp: (req) => req.headers["x-test-ip"] || req.ip, operatorAuthed: () => false, operatorNotFound: (_q, res) => res.status(404).end(), service: () => fsvc, postLimiter: createLimiter("form-inbox-post-test", { perMin: 20, perHour: 200 }) });
  const srv = app.listen(0, "127.0.0.1");
  await new Promise((r) => srv.once("listening", r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const send = (id, ip, method = "POST") => fetch(`${base}/forms/${id}`, { method, headers: { origin: ORIGIN, "content-type": "application/json", "x-test-ip": ip }, body: method === "POST" ? JSON.stringify({ name: "x", email: "x@y.co" }) : undefined });
  const rid = () => `fi_${randomBytes(12).toString("hex")}`; // made up: no tag
  const gid = () => fi.newFormInboxId(); // tagged by this key, held by no inbox
  try {
    const c = await fsvc.create(SPEC, { owner: "k_owner", ownerEmail: "owner@shop.test" });
    await c.settle(true);
    reads = 0;
    const good = await send(c.answer.id, "192.0.2.201");
    ok(good.status === 200 && good.headers.get("access-control-allow-origin") === ORIGIN, "control: a post to a real inbox is stored with its CORS headers");
    // The post's serial step reads the inbox again under its lock; the route itself reads once.
    ok(reads === 2, `a stored post reads the inbox once in the route and once under its lock (${reads})`);
    reads = 0;
    const pre = await send(c.answer.id, "192.0.2.201", "OPTIONS");
    ok(pre.status === 204 && pre.headers.get("access-control-allow-origin") === ORIGIN && reads === 1, `a preflight reads the inbox once (${reads})`);
    reads = 0;
    const statuses = [];
    for (let i = 0; i < 15; i++) statuses.push((await send(rid(), "198.51.77.9")).status);
    ok(statuses.every((x) => x === 404) && reads === 0, `made-up ids (no tag from this key) each answer 404 and read nothing (${reads} reads for 15)`);
    ok(!fi.genuineInboxId(rid()) && fi.genuineInboxId(c.answer.id) && !fi.genuineInboxId(c.answer.id.slice(0, -1) + (c.answer.id.endsWith("0") ? "1" : "0")), "an id is genuine only with its tag (control: the real inbox's id; one changed digit is not)");
    reads = 0;
    const gs = [];
    for (let i = 0; i < 15; i++) gs.push((await send(gid(), "198.51.76.9")).status);
    ok(gs.every((x) => x === 404) && reads === 15, `tagged ids no inbox holds each answer 404 with one read each, never two (${reads} reads for 15)`);
    reads = 0;
    const same = gid();
    const rep = [];
    for (let i = 0; i < 4; i++) rep.push((await send(same, "198.51.78.9")).status, (await send(same, "198.51.78.9", "OPTIONS")).status);
    ok(rep.join() === "404,204,404,204,404,204,404,204" && reads === 1 && (await fsvc.status()).counts.missCached === 7, `one unknown id posted and preflighted again is read once, then answered from memory (${reads} reads, ${rep})`);
    clock += fi.MISS_CACHE_MS + 1;
    reads = 0;
    await send(same, "198.51.78.9");
    ok(reads === 1, "the memory of a miss ends after MISS_CACHE_MS: the id is read again");
    // The per-address limit, before any read: one address past its bound is refused and reads nothing.
    reads = 0;
    const flood = [];
    for (let i = 0; i < 40; i++) flood.push(send(gid(), "203.0.113.77", i % 2 ? "OPTIONS" : "POST"));
    const fl = await Promise.all(flood);
    const refused = fl.filter((r) => r.status === 429).length;
    ok(refused === 20 && reads === 40 - refused && fl.filter((r) => r.status === 429).every((r) => r.headers.get("retry-after")), `one address past the limit is answered 429 with Retry-After and reads nothing (${refused} refused, ${reads} reads)`);
    const other = await send(c.answer.id, "192.0.2.202");
    ok(other.status === 200, "control: another address is still served while the first is limited");
  } finally { srv.close(); }
}

// ---- 12. the legal copy ----
{
  const off = { FORM_INBOX: "", FORM_INBOX_KEY: KEY };
  const on = { FORM_INBOX: "on", FORM_INBOX_KEY: KEY };
  const fns = [copy.formInboxPrivacyItem, copy.formInboxRetentionSentence, copy.formInboxTermsItem, copy.formInboxDpaSubject, copy.formInboxDpaSubjects, copy.formInboxDpaDuration, copy.formInboxDpaRecipient];
  ok(fns.every((f) => f(off) === ""), "off: every legal text is empty");
  ok(fns.every((f) => f(on).length > 40) && fns.every((f) => f({ FORM_INBOX: "closing", FORM_INBOX_KEY: KEY }).length > 40), "on and closing: every legal text is present");
  ok(/processor/.test(copy.formInboxPrivacyItem(on)) && /controller/.test(copy.formInboxTermsItem(on)) && /deleted/.test(copy.formInboxRetentionSentence(on)) && /take down|disable/i.test(copy.formInboxTermsItem(on)), "the texts name the roles, the retention and the takedown path");
  ok(copy.formInboxPrivacyItem(on).replace(/\s+/g, " ").includes(`16-bit tag of a keyed hash of the visitor's network, which cannot name an address, only so one network holds at most ${fi.MAX_POSTS_PER_NETWORK} of an inbox's places`), "/privacy names the network tag kept with a submission and the share it counts");
  const termsDay = copy.FORM_INBOX_TERMS_DATE;
  ok(copy.withFormInboxDate("x last updated 2026-11-30. y", { env: on, today: termsDay }) === `x last updated ${termsDay}. y` && copy.withFormInboxDate("x last updated 2026-11-30. y", { env: off, today: termsDay }) === "x last updated 2026-11-30. y", "the printed date moves only while the text shows (control: off keeps it)");
  const all = fns.map((f) => f(on)).join(" ");
  ok(!/\u2014/.test(all), "no em dash in the legal texts");
}

{
  // a character past U+FFFF before, inside the cue of, or after a secret moves no mask
  const pem = ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n" + ["-----END", "PRIVATE KEY-----"].join(" ");
  const secrets = [["4111 1111 1111 1111", "4111 1111"], ["my ssn is 123-45-6789", "123-45-6789"], [pem, "MIIEvQIB"]];
  for (const mark of ["\u0301", "\u034f", "\ufe0f", "\u20dd"]) {
    const inside = (s) => [...s].join(mark);
    for (const [cue, v, left] of [["", "4111 1111 1111 1111", /4\W*1\W*1\W*1/], ["my ssn is ", "123-45-6789", /1\W*2\W*3\W*4/], ["", pem, /M\W*I\W*I\W*E/]]) {
      const got = fi.maskValue(cue + inside(v));
      ok(/\[removed: looked like/.test(got) && !left.test(got.replace(/\p{M}/gu, "")), `a combining mark (${mark.codePointAt(0).toString(16)}) between the characters of ${JSON.stringify(v.slice(0, 11))} hides nothing`);
    }
  }
  ok(fi.maskValue("Cafe\u0301 re\u0301sume\u0301, \u0928\u092e\u0938\u094d\u0924\u0947") === "Cafe\u0301 re\u0301sume\u0301, \u0928\u092e\u0938\u094d\u0924\u0947", "control: ordinary text with marks is kept as sent");
  for (const [value, piece] of secrets) for (const pad of ["\u{1F600}", "\u{1F600}\u{1F680} hi ", "\u{1D400}\u{20000} "]) {
    const alone = fi.maskValue(value), before = fi.maskValue(pad + value), both = fi.maskValue(`${pad}${value} ${pad}`);
    ok(!alone.includes(piece) && !before.includes(piece) && !both.includes(piece) && before.startsWith(pad.trimEnd()) && both.trimEnd().endsWith(pad.trimEnd()), `${JSON.stringify(piece)} after ${JSON.stringify(pad)} is masked and the rest is kept`);
  }
}

const cardDigitsOk = (list, luhn) => list.length === 3 && list.every(([a, b]) => luhn(a + b));
// Two evasions together, each masked alone: a card in two groups on two
// lines of one field, and a phrase whose halves carry a filler word, split
// across fields or with commas in the other half. Controls: a column of
// numbers, an ordinary list with "and", two short lists in two fields.
{
  const w = BIP39_ENGLISH.slice(0, 12);
  const post = (vals) => fi.maskPost(vals, { names: vals.map((_, i) => `message${i}`) });
  const leaks = (vals, pieces) => { const flat = post(vals).values.join(" | "); return pieces.every((x) => flat.includes(x)); };
  for (const [label, vals] of [
    ["8 and 8 digits on two lines (CRLF)", ["my card\r\n41111111\r\n11111111\r\nexp 12/29"]],
    ["12 and 4 digits on two lines, under a label", ["Card number:\n411111111111\n1111"]],
    ["4 and 12 digits on two lines, the label before them", ["visa: 4111\n111111111111"]],
    ["8 and 8 digits, a blank line between, a card named", ["card:\n41111111\n\n11111111"]],
  ]) ok(post(vals).masked && !post(vals).values.join("").replace(/\D/g, "").includes("4111111111111111"), `card split across two lines is masked: ${label}`);
  for (const [label, vals] of [
    ["filler half, comma half, one field", [`${w.slice(0, 6).join(" um ")} ${w.slice(6).join(" , ")}`]],
    ["filler halves in two fields", [w.slice(0, 6).join(" um "), w.slice(6).join(" um ")]],
    ["filler half and comma half in two fields", [w.slice(0, 6).join(" um "), w.slice(6).join(" , ")]],
    ["'and' filler halves in two fields", [w.slice(0, 6).join(" and "), w.slice(6).join(" and ")]],
  ]) ok(!leaks(vals, w), `phrase with two evasions together is masked: ${label}`);
  // Pairs that pass the card checksum and start like a card, so these
  // controls fail if the two-line reading is too wide.
  const luhn = (d) => { let sum = 0; for (let i = 0; i < d.length; i++) { let x = +d[d.length - 1 - i]; if (i % 2) { x *= 2; if (x > 9) x -= 9; } sum += x; } return sum % 10 === 0; };
  const pairs = (a, b, lead, count) => { const out = []; for (let i = 0; out.length < count && i < 1e6; i++) { const h = createHash("sha256").update(`pair ${a} ${b} ${i}`).digest("hex").replace(/[a-f]/g, (c) => String(c.charCodeAt(0) % 10)); const x = lead + h.slice(0, a - 1), y = h.slice(a, a + b); if (luhn(x + y)) out.push([x, y]); } return out; };
  const zipPhone = pairs(5, 10, "2", 3), phoneZip = pairs(10, 5, "4", 3), orders = pairs(8, 8, "3", 3);
  const colOk = (() => { const col = pairs(8, 8, "5", 3).flat(); return col; })();
  ok(cardDigitsOk(zipPhone, luhn) && cardDigitsOk(orders, luhn), "the controls' digit pairs pass the card checksum");
  for (const [zip, phone] of zipPhone) ok(!post([`Jo Smith\n12 Oak St\nRaleigh, NC\n${zip}\n${phone}`]).masked, `control kept as sent: an address, a zip then a phone (${zip})`);
  for (const [phone, zip] of phoneZip) ok(!post([`call ${phone}\n${zip}`]).masked, `control kept as sent: a phone then a zip (${zip})`);
  for (const [a, b] of orders) ok(!post([`orders:\n${a}\n${b}`]).masked, `control kept as sent: two order numbers on two lines (${a})`);
  ok(!post([`orders:\n${colOk.join("\n")}`]).masked, "control kept as sent: a column of six order numbers");
  // A card over lines with other separators, in a value that names a card.
  for (const v of ["card:\n4111 1111\n11111111", "card:\n41111111\n1111 1111", "card:\n4111-1111\n11111111", "card:\n411111\n111111\n1111", "card:\n41111\n11111\n111111", "card:\n41111111,\n11111111", "card:\n41111111.\n11111111", "card:\u202841111111\u202811111111", "card:\u008541111111\u008511111111"])
    ok(post([v]).masked && !post([v]).values[0].replace(/\D/g, "").includes("4111111111111111"), `card over lines with other separators is masked: ${JSON.stringify(v)}`);
  for (const [zip, phone] of zipPhone) ok(!post([`Business card:\nJo Smith\n${zip}\n${phone.slice(0, 3)}-${phone.slice(3, 6)}-${phone.slice(6)}`]).masked, `control kept as sent: a business card's zip and phone (${zip})`);
  // A real phrase (it carries its checksum), split or padded two ways at once.
  const realPhrase = (bytes) => { const ent = randomBytes(bytes), cs = (bytes * 8) / 32; let x = (BigInt("0x" + ent.toString("hex")) << BigInt(cs)) | BigInt(createHash("sha256").update(ent).digest()[0] >> (8 - cs)); const out = []; for (let i = 0; i < (bytes * 8 + cs) / 11; i++) { out.unshift(BIP39_ENGLISH[Number(x & 2047n)]); x >>= 11n; } return out; };
  for (let t = 0; t < 5; t++) {
    const p = realPhrase(16), q = realPhrase(32), alt = (ws) => ws.map((x, i) => (i < ws.length - 1 ? `${x} ${i % 2 ? "um" : "uh"}` : x)).join(" ");
    for (const [label, vals, pw] of [
      ["fillers that change in one half, the other plain, one field", [`${alt(p.slice(0, 6))} ${p.slice(6).join(" ")}`], p],
      ["the same, two fields", [alt(p.slice(0, 6)), p.slice(6).join(" ")], p],
      ["a filler half, then a labeled plain half", [p.slice(0, 6).join(" um "), `part two: ${p.slice(6).join(" ")}`], p],
      ["a filler half, then a labeled filler half", [p.slice(0, 6).join(" um "), `rest: ${p.slice(6).join(" um ")}`], p],
      ["thirds of four with one word between", [`${p.slice(0, 4).join(" ")} and ${p.slice(4, 8).join(" ")} and ${p.slice(8).join(" ")}`], p],
      ["24 words, fillers that change in one half", [`${alt(q.slice(0, 12))} ${q.slice(12).join(" ")}`], q],
    ]) ok(!leaks(vals, pw), `real phrase, two evasions together, masked: ${label}`);
  }
  // A card word that labels something else, or numbers with no label: kept.
  const d = (a, b, lead) => pairs(a, b, lead, 3);
  for (const [x, y] of d(12, 4, "6")) ok(!post([`Tracking\n${x}\n${y}`]).masked, `control kept as sent: a tracking number and a time, no label (${x})`);
  for (const [x, y] of d(8, 8, "4")) {
    ok(!post([`Gift card orders:\n${x}\n${y}`]).masked, `control kept as sent: gift card order numbers (${x})`);
    ok(!post([`Paid by credit card, orders:\n${x}\n${y}`]).masked, `control kept as sent: orders paid by card (${x})`);
    ok(!post([`card:\n${x}\n${y}\n${x}`]).masked, `control kept as sent: a column of three numbers under a card label (${x})`);
  }
  // A sentence that mentions a card is no label (Devil, 2.29.11).
  for (const lab of ["I paid by Visa.", "Refunded to my card.", "Charged to my Amex.", "Thanks for the card", "Got a new card", "Here is a photo of the card", "I lost my card -", "My card was charged twice:", "Card transactions:", "Paid by card, transaction numbers:", "Card on file. Bookings:", "Visa application numbers:", "Insurance card:", "cc: accounting", "Thanks for the card!", "My card was charged on:"])
    for (const [x, y] of d(8, 8, "5")) ok(!post([`${lab}\n${x}\n${y}`]).masked, `control kept as sent: "${lab}" above two numbers (${x})`);
  for (const [x, y] of d(8, 8, "4")) ok(!post([`card:\n${x}\n${y}\n\n${x}`]).masked, `control kept as sent: a column under a card label, a blank line inside (${x})`);
  for (const v of ["Card number:\n41111111\n11111111\n123", "Card number:\n41111111\n11111111\n12/29", "Card #\n41111111\n11111111", "visa: 4111\n111111111111"])
    ok(post([v]).masked && !post([v]).values[0].replace(/\D/g, "").includes("4111111111111111"), `card under its label is masked, its code or expiry after it: ${JSON.stringify(v)}`);
  // A real phrase among the words people write around one, or under a
  // label of two listed words, padded unevenly or in four pieces.
  for (let t = 0; t < 5; t++) {
    const p = realPhrase(16), alt = (ws) => ws.map((x, i) => (i < ws.length - 1 ? `${x} ${i % 2 ? "um" : "uh"}` : x)).join(" ");
    for (const [label, vals] of [
      ["between 'Seed phrase' and 'Please help'", [`Seed phrase ${alt(p.slice(0, 6))} ${p.slice(6).join(" ")}. Please help`]],
      ["my first seed phrase is ...", [`My first seed phrase is ${alt(p.slice(0, 6))} ${p.slice(6).join(" ")}`]],
      ["a second-half label of two listed words", [alt(p.slice(0, 6)), `Second half: ${p.slice(6).join(" ")}`]],
      ["uneven padding", [p.map((x, i) => (i % 2 ? `${x} um` : x)).join(" ")]],
      ["four pieces of three", [`${p.slice(0, 3).join(" ")} and ${p.slice(3, 6).join(" um ")} and ${p.slice(6, 9).join(" ")} and ${p.slice(9).join(" uh ")}`]],
      ["two and ten across fields", [p.slice(0, 2).join(" um "), p.slice(2).join(" uh ")]],
    ]) ok(!leaks(vals, p), `real phrase masked: ${label}`);
  }
  // Every issuer the module knows, under a label; the card's expiry or code
  // after it in ordinary spellings; the labels added beside "card".
  const withLuhn = (body) => { for (let c = 0; c < 10; c++) if (luhn(body + c)) return body + c; return null; };
  for (const pre of ["6222307418", "2200307418", "6052307418", "6759307418", "5090307418", "3652307418"]) {
    const num = withLuhn(pre + "52963"), v = `Card number:\n${num.slice(0, 8)}\n${num.slice(8)}`;
    ok(fi.issuerNumber(num) && post([v]).masked && !post([v]).values[0].includes(num.slice(8)), `a labeled card of every issued brand is masked (${pre.slice(0, 4)})`);
  }
  for (const after of ["\n12-29", "\n12 29", "\n12.29", "\n1229 123", " exp 12/29", " cvv 123", "\nexp 12/2029"])
    ok(post([`Card number:\n41111111\n11111111${after}`]).masked, `a labeled card with its expiry or code after it is masked (${JSON.stringify(after)})`);
  for (const lab of ["Here are my visa details:", "Sending my visa info:", "Total debit:", "Credit/debit:", "Frying pan", "Peter Pan", "Discover:"])
    for (const [x, y] of d(8, 8, "5")) ok(!post([`${lab}\n${x}\n${y}`]).masked, `control kept as sent: "${lab}" above two numbers (${x})`);
  for (const [x, y] of d(8, 8, "4")) for (const after of ["\n2026", "\n529 8057", "\n1999"]) ok(!post([`Card number:\n${x}\n${y}${after}`]).masked, `control kept as sent: a number that is no expiry or code after the digits (${JSON.stringify(after)}, ${x})`);
  {
    const t0 = oursMs();
    post([`Card number:\n41111111\n11111111\n123${" ".repeat(60000)}x`, `Card number:\n41111111\n11111111\n123${" \t".repeat(2400)}456`]);
    ok(oursMs() - t0 < 500, `a card's next line with a long run of spaces is read in linear time (${Math.round(oursMs() - t0)} ms)`);
  }
  for (const lab of ["Debit card:", "Discover card number:", "PAN:", "Card details:", "Credit card info:"]) ok(post([`${lab}\n41111111\n11111111`]).masked, `the label "${lab}" is read`);
  // A real phrase among ordinary listed words before and after it.
  for (let t = 0; t < 5; t++) {
    const p = realPhrase(16), alt = (ws) => ws.map((x, i) => (i < ws.length - 1 ? `${x} ${i % 2 ? "um" : "uh"}` : x)).join(" ");
    const x1 = `${alt(p.slice(0, 6))} ${p.slice(6).join(" ")}`;
    for (const frame of [`Hello, ${x1}`, `${x1}\nThank you`, `I lost access to my wallet, phrase is ${x1} can you help me restore it`, `My wallet recovery words (do not share) ${x1} and my wallet is still empty`])
      ok(!leaks([frame], p), `real padded phrase masked among ordinary words: ${frame.slice(0, 24)}`);
  }
  // Snare on 05b0ead: what may follow a labeled card, its brand names, a
  // 19-digit card in any split; a phrase in short pieces split by one word,
  // or with a sentence mark at the split, among ordinary words.
  for (const after of [", 12/29", "; cvv 123", " valid thru 12/29", " exp date 12/29", " security code: 123", " (exp 12/29)", " - 12/29", " John Smith", " exp 12/29, cvv 123, zip 94107"])
    ok(post([`Card number:\n41111111\n11111111${after}`]).masked, `a labeled card with ${JSON.stringify(after)} after it is masked`);
  ok(!post(["Card number:\n41111111\n11111111 order 2026122101"]).masked, "control kept as sent: a long number after the digits under a card label");
  for (const [lab, num] of [["JCB:", "3530111333300000"], ["Maestro:", withLuhn("675930741852963")], ["UnionPay:", withLuhn("622230741852963")]])
    ok(post([`${lab}\n${num.slice(0, 8)}\n${num.slice(8)}`]).masked, `the brand label "${lab}" is read`);
  {
    const n19 = withLuhn("622202000000123456");
    for (const [a, b] of [[6, 13], [12, 7], [8, 11]]) ok(post([`Card number:\n${n19.slice(0, a)}\n${n19.slice(a, a + b)}`]).masked, `a 19-digit card split ${a} and ${b} under a label is masked`);
  }
  for (let t = 0; t < 5; t++) {
    const p = realPhrase(16), alt = (ws) => ws.map((x, i) => (i < ws.length - 1 ? `${x} ${i % 2 ? "um" : "uh"}` : x)).join(" ");
    for (const v of [
      `Can you restore my old account with ${p.slice(0, 4).join(" ")} and ${p.slice(4, 8).join(" ")} and ${p.slice(8).join(" ")}`,
      `${p.slice(0, 4).join(" ")} and ${p.slice(4, 8).join(" ")} and ${p.slice(8).join(" ")} is that correct`,
      `${alt(p.slice(0, 6))}. ${p.slice(6).join(" ")}`,
      `${p.slice(0, 4).join(" ")} and. ${p.slice(4, 8).join(" ")} and. ${p.slice(8).join(" ")}`,
    ]) ok(!leaks([v], p), `real phrase in short pieces or split by a sentence mark is masked: ${v.slice(0, 30)}`);
  }
  // Snare and Devil on 7dc0e1a: PAN with a number word; a 13-15 digit card
  // in fours over two lines; a phrase split by different single words;
  // given names and non-payment cards are no labels.
  for (const lab of ["PAN number:", "PAN no:", "PAN No.", "PAN NO:", "PAN NUMBER:", "Maestro:", "Maestro number", "Mir card:", "Diners Club:", "Diners Club card:", "Rewards credit card:", "Visa rewards card:", "Visa travel card number:", "Student credit card:", "Business credit card number:", "Business Visa card:", "Visa gift card number:", "Transit Visa card:", "Rewards CC number:", "Travel CC:", "Visa account number:", "Credit card account number:", "Debit card account number:", "Card account number:", "CC account number:", "Discover account number:", "Maestro account number:", "Maestro account:", "Mir account:", "Visa card account number:"]) ok(post([`${lab}\n41111111\n11111111`]).masked, `the label "${lab}" is read`);
  for (const v of ["3782 8224\n6310 005", "3056 9309\n0259 04", "4222 2222\n2222 2"]) ok(post([`Card number:\n${v}`]).masked, `a 13-15 digit card in fours over two lines is masked (${v.split("\n")[0]})`);
  for (const lab of ["Bank account number:", "Gift card account number:", "Student card account number:", "Rewards card account number:", "Account number:", "Business account number:", "Gift card:", "Business card:", "Health card:", "Member card:", "Mir", "Maestro", "Student card:", "Oyster card number:", "Club card:", "Rewards card:", "Employee card:"])
    for (const [x, y] of d(8, 8, "4")) ok(!post([`${lab}\n${x}\n${y}`]).masked, `control kept as sent: "${lab}" above two numbers (${x})`);
  for (let t = 0; t < 5; t++) {
    const p = realPhrase(16);
    for (const v of [
      `${p.slice(0, 4).join(" ")} um. ${p.slice(4, 8).join(" ")} uh. ${p.slice(8).join(" ")}`,
      `${p.slice(0, 4).join(" ")} and ${p.slice(4, 8).join(" ")} or ${p.slice(8).join(" ")} is that correct`,
    ]) ok(!leaks([v], p), `real phrase split by different single words is masked: ${v.slice(0, 30)}`);
  }
  // Devil on 95cbb3b: one word of an ordinary field between a phrase's parts
  // is no separator, so that field stays as sent (it was lost on some draws).
  {
    let lost = 0, kept = 0;
    for (let t = 0; t < 300; t++) {
      const p = realPhrase(16);
      const r = fi.screenPost({ fields: ["a", "b", "note", "c", "d"].map((name) => ({ name, maxLength: 500, type: "text" })) }, { a: p.slice(0, 3).join(" "), b: p.slice(3, 6).join(" "), note: "hello there, see you", c: p.slice(6, 9).join(" "), d: p.slice(9).join(" ") });
      if (r.fields.note !== "hello there, see you") lost++;
      if (r.fields.a === p.slice(0, 3).join(" ")) kept++;
    }
    ok(lost === 0 && kept === 0, `an ordinary field between a phrase's parts stays as sent, the parts masked (300 phrases; field lost ${lost}, parts kept ${kept})`);
  }
  // Snare and Devil on dbe196d: a phrase over a post's fields with one word at
  // one break and ordinary words around it is masked; a short field between
  // the parts stays as sent.
  {
    const run = (vals) => { const f = Object.fromEntries(vals.map((v, i) => [`f${i}`, v])); return Object.values(fi.screenPost({ fields: Object.keys(f).map((name) => ({ name, maxLength: 5000, type: "text" })) }, f).fields); };
    const shapes = {
      "8 and 4, a word before the second part": (c) => [c(0, 8), `and ${c(8, 12)} is that correct`],
      "4 and 8, words before": (c) => [`restore my old account with ${c(0, 4)}`, `and ${c(4, 12)}`],
      "10 and 2": (c) => [`restore my old account with ${c(0, 10)}`, `and ${c(10, 12)}`],
      "thirds, two in one field": (c) => [`can you help ${c(0, 4)} and ${c(4, 8)}`, `${c(8, 12)} is that all`],
      "thirds, one word at one break": (c) => [`can you help ${c(0, 4)}`, `and ${c(4, 8)}`, `${c(8, 12)} is that all`],
      "5, 5 and 2, a name between": (c) => [c(0, 5), "Jane", c(5, 10), `${c(10, 12)} is that correct`],
      "4, 4 and 4, a word inside the middle part": (c) => [`can you help ${c(0, 4)}`, `${c(4, 6)} um ${c(6, 8)}`, `${c(8, 12)} is that all`],
      "4, 4 and 4, a word inside the last part": (c) => [c(0, 4), c(4, 8), `${c(8, 10)} and ${c(10, 12)} is that correct`],
      "5, 5 and 2, a word before the last part": (c) => [c(0, 5), c(5, 10), `and ${c(10, 12)} is that correct`],
      "8 and 4, a full name between": (c) => [c(0, 8), "Jane Roe", `${c(8, 12)} is that correct`],
      "4 and 8, a full name between": (c) => [`restore my old account with ${c(0, 4)}`, "Jane Roe", c(4, 12)],
      "5, 5 and 2, one word at the first break": (c) => [c(0, 5), `and ${c(5, 10)}`, `${c(10, 12)} is that correct`],
    };
    for (const [name, make] of Object.entries(shapes)) {
      let readable = 0;
      for (let t = 0; t < 100; t++) { const p = realPhrase(16), out = run(make((x, y) => p.slice(x, y).join(" "))).join(" "); if (p.every((x) => new RegExp(`\\b${x}\\b`).test(out))) readable++; }
      ok(readable === 0, `a phrase over fields is masked: ${name} (100 phrases; readable ${readable})`);
    }
    for (const note of ["Jane", "Jane Roe", "Jo Smith", "thanks", "yes", "no rush"]) for (const cut of [4, 6, 8]) {
      let lost = 0, left = 0;
      for (let t = 0; t < 40; t++) { const p = realPhrase(16), out = run([p.slice(0, cut).join(" "), note, p.slice(cut).join(" ")]); if (out[1] !== note) lost++; if (p.slice(0, cut).join(" ") === out[0]) left++; }
      ok(lost === 0 && left === 0, `"${note}" between a phrase's parts (${cut} and ${12 - cut}) stays as sent, the parts masked (lost ${lost}, parts left ${left})`);
    }
  }
  // An ordinary message beside a name field, among twelve listed words that
  // are the other fields' whole text, stays as sent whatever their checksum.
  {
    let lost = 0;
    for (let t = 0; t < 400; t++) {
      const p = t % 2 ? realPhrase(16) : realPhrase(16).reverse(), v = { a: p.slice(0, 3).join(" "), name: "Jane Roe", b: p.slice(3, 6).join(" "), note: "hello there, see you", c: p.slice(6, 9).join(" "), d: p.slice(9).join(" ") };
      const r = fi.screenPost({ fields: Object.keys(v).map((name) => ({ name, maxLength: 500, type: "text" })) }, v).fields;
      if (r.note !== v.note || r.name !== v.name) lost++;
    }
    ok(lost === 0, `a name and a message among a phrase's parts stay as sent (400 posts; lost ${lost})`);
  }
  for (const lab of ["Debit account number:", "Direct debit account number:"]) for (const [x, y] of d(8, 8, "4")) ok(!post([`${lab}\n${x}\n${y}`]).masked, `control kept as sent: "${lab}" above two numbers (${x})`);
  // Hostile shape for the label reading: many short lines with colons.
  {
    const t0 = oursMs();
    post(Array.from({ length: 13 }, () => "a b:\n".repeat(1000)));
    const ms = oursMs() - t0;
    ok(ms < 1000, `13 fields of 5000 characters of "a b:" lines are read in linear time (${Math.round(ms)} ms)`);
  }
  // A sentence's end inside the words between two listed ones ends a stretch.
  ok(!post(["We thank the many people who help keep the code open for the applications. While the work goes on, every user, sponsor and maintainer can help."]).masked, "control kept as sent: two sentences of ordinary prose");
  for (const [zip, phone] of zipPhone) {
    ok(!post([`cc:\n${phone.slice(0, 3)} ${phone.slice(3, 6)} ${phone.slice(6)}\n${zip}`]).masked, `control kept as sent: cc and a phone and a zip (${zip})`);
    ok(!post([`Business card\nJo Smith\nTel ${phone}\nFax ${phone}`]).masked, `control kept as sent: a business card's phone and fax (${zip})`);
  }
  for (const [label, vals] of [
    ["credit card statement dates", ["Credit card statement dates:\n20261221\n20270121"]],
    ["a column of order numbers", ["orders:\n12345678\n87654321\n11223344"]],
    ["a shopping list with and", ["we need apples and pears and milk and bread and eggs, then call about the order today"]],
    ["two short lists in two fields", ["red and blue and green", "north and south and east and west"]],
    ["prose", ["Please call me about the order and the delivery, I am able to pay above the price if the address is right."]],
  ]) ok(!post(vals).masked, `control kept as sent: ${label}`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
