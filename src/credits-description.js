// A catalog description as an app signed in to credits reads it (/mcp/credits,
// or /mcp with a connector grant): the tool's own words without the sentences
// that tell a wallet how to pay ("pay per call via x402", "one x402 payment
// runs ...", "pay per request with USDC", "on x402 the payment settles ...").
// Under a grant a paid tool is paid from the account's credits, so those
// sentences are wrong there; the wallet connector (/mcp unsigned) keeps the
// catalog's text unchanged.
//
// Phrase rewrites first (so a sentence that also says what the tool does
// keeps it), then any sentence still matching CREDITS_PAY_WORDING is left
// out. A description that names x402 as its subject (a seller audit, the
// x402 index) is not a pay instruction and is not changed.
// scripts/test-credits-description.js reads every catalog description.

/** A sentence that tells the reader how to pay with a wallet. */
export const CREDITS_PAY_WORDING = /\b(?:via|over|with) x402\b|\bon x402\b|\bx402 (?:payment|exact|upto|v\d)\b|\bpay(?:s|ing)?\b[^.]{0,80}\b(?:with|in) USDC\b|\bpaid\b[^.]{0,40}\bin USDC\b|\bpay(?:s|ing)? per (?:call|request|image|picture)\b[^.]{0,40}\b(?:x402|USDC|MPP)\b|\bEIP-?3009 payment\b|\bUSDC \(x402\/MPP\)|\bpayable in USDC\b|\bUSDC or card\b|\bsigned EVM (?:x402 )?authorization\b/i;

/** A sentence whose subject is x402 itself (a tool that reads or builds x402
 *  payments), not how to pay: kept whatever it names. */
export const X402_SUBJECT = /\buse x402-verify\b|\btransferWithAuthorization typed data\b|\bx402 seller's\b|\bthe complete x402 payment loop\b/i;

const REWRITES = [
  // Each rail's settle rule, said for credits instead (a sentence that also
  // says what the tool does keeps it).
  [/ \(on x402 the payment settles only on a delivered result\)/gi, " (credits are debited only on a delivered result)"],
  [/\bOn x402 the payment settles only when\b/g, "Credits are debited only when"],
  [/\bis never settled on x402\b/gi, "is never charged"],
  [/\bpaid with x402 upto or prepaid credits\b/gi, "paid from credits"],
  [/\ban x402 upto or prepaid-credits payment is settled for the (pages|days) requested;\s*an x402 exact payment or a Tempo charge settles the quote, and the \1 never requested are owed back to the paying wallet \(owedUsd, refundStatusUrl\);?/gi, "credits are debited for the $1 requested;"],
  [/(credits are debited for the (?:pages|days) requested);\s*other rails keep the quote \(refund names why\)/gi, "$1"],
  [/\bbooked as a refund owed to the paying wallet on an x402 exact payment or a Tempo charge, and on credits only the (days|pages) read are debited; a card, a Tempo session or an x402 channel call keeps the full charge \(refund: "not-repayable-on-this-rail"\)/gi, "on credits only the $1 read are debited"],
  [/ \(a Tempo push (?:or Lightning )?payment is final before the call and is booked as owed\)/gi, ""],
  [/, except a Tempo transfer (?:you send|sent) before the call, which is (?:final when sent|recorded as owed and repaid after on-chain proof)/gi, ""],
  [/\(an x402 v2 exact payment signed by the paying wallet's own key, a verified Tempo sender, or the same credits key\)/gi, "(the same credits key)"],
  [/; an x402 payment \(exact, signed before the model is chosen\) stays at the list price, and the answer's charge field says which/gi, "; the answer's charge field says which"],
  [/\bPay the quote over x402 exact, or authori[sz]e it as a ceiling over upto and settle actual usage plus the per-request fixed part the quote carries(?: \(a credits key is debited actual usage\))?(?:; a card payment is charged the quote plus the processor fee)?\./g, "Credits are debited actual usage."],
  [/\ban upto \(Permit2\) buyer settles actual usage plus the quote's fixed part, a credits buyer actual usage\b/gi, "credits are debited actual usage"],
  [/\bupto and credits payments cover\b/gi, "credits cover"],
  [/\bnot charged on x402, MPP evm, card or credits\b/gi, "not charged"],
  [/\bpaid per (call|request|image|picture) in USDC(?: over x402(?: or MPP)?)?/gi, "paid per $1 from credits"],
  [/ per (call|request|image|picture) in USDC(?: over x402(?: or MPP)?)?/gi, " per $1"],
  [/\bpay per call over x402 or MPP \(the 402 lists every accepted rail\)/gi, "pay per call from credits"],
  // "one x402 payment runs 7 underlying tools" (skill packs)
  [/\bone x402 payment\b/gi, "one call"],
  // "not charged on x402, card and credits" / ", not charged on x402"
  [/\bnot charged on x402, card and credits\b/gi, "not charged"],
  [/\bnot charged on x402\b/gi, "not charged"],
  // "No API key needed; pay per call via x402." / ", and pay $0.002 per call in USDC"
  [/[;,]?\s*(?:and\s+)?pay (?:\$[\d.]+ )?per (?:call|request|image|picture)(?: in USDC)? (?:via|over|with) (?:x402|USDC)(?: or MPP)?(?: exact)?/gi, ""],
  [/[;,]?\s*(?:and\s+)?pay (?:\$[\d.]+ )?per (?:call|request|image|picture) in USDC/gi, ""],
  // "Text-to-video over x402: one clip" / "embeddings over x402 - point"
  [/ (?:over|via) x402(?: or MPP)?(?=[\s,.:;)-])/gi, ""],
];

/** Sentences of `text` (an abbreviation such as "e.g." never ends one). */
function sentences(text) {
  const t = String(text || "").replace(/\s+/g, " ").trim();
  const out = [];
  let start = 0;
  const re = /[.?!](?=\s+[A-Z("'`$])/g;
  let m;
  while ((m = re.exec(t))) {
    const head = t.slice(start, m.index + 1);
    if (/(?:\be\.g|\bi\.e|\bvs|\betc|\bU\.S|\bNo)\.$/i.test(head)) continue;
    out.push(head.trim());
    start = m.index + 1;
  }
  const tail = t.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

/** `text` as an app signed in to credits reads it. */
export function creditsDescription(text) {
  const raw = String(text ?? "");
  if (!/x402|USDC|MPP|EIP-?3009|EVM|\bupto\b|Tempo|Permit2/i.test(raw)) return raw;
  let s = raw;
  for (const [re, to] of REWRITES) s = s.replace(re, to);
  const kept = sentences(s).filter((x) => X402_SUBJECT.test(x) || !CREDITS_PAY_WORDING.test(x));
  return kept.join(" ").replace(/\s+([,.;:])/g, "$1").replace(/\s{2,}/g, " ").trim();
}
