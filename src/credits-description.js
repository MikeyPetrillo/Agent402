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

const REWRITES = [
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
  if (!/x402|USDC|MPP|EIP-?3009|EVM/i.test(raw)) return raw;
  let s = raw;
  for (const [re, to] of REWRITES) s = s.replace(re, to);
  const kept = sentences(s).filter((x) => !CREDITS_PAY_WORDING.test(x));
  return kept.join(" ").replace(/\s+([,.;:])/g, "$1").replace(/\s{2,}/g, " ").trim();
}
