// How a module may say what prepaid credits are bought with: only through
// creditsPayPhrase() or creditsPayShort() (src/credits-sales.js), so that
// CREDITS_CRYPTO=on changes every such sentence at once. A typed "by card"
// beside credits would keep saying card only while the checkout takes crypto.
// scripts/test-credits-promo.js reads these modules with this rule.
export const CREDIT_COPY_MODULES = Object.freeze([
  "src/next-step-copy.js", "src/start-page.js", "src/mcp-flagship.js", "src/og-cards.js", "src/ledger-chrome.js",
  "src/guides.js", "src/integration-pages.js", "src/credits-page.js", "src/mcp-oauth-page.js", "src/seo.js", "src/mcp-http.js",
  "src/ledger-docs.js", "src/phone-ready.js", "src/company.js", "src/discovery.js", "src/pages.js",
]);
// A typed purchase phrase about credits. Card reports ("Reports by card",
// "a finished report by card") are a card product of their own and are not read.
const TYPED = [
  /credits?[^.`"\n]{0,80}\b(?:bought|buy|sold|paid|pay)\s+by\s+card\b/i,
  /\b(?:bought|buy|buy a pack|sold|paid)\s+by\s+card\b[^.`"\n]{0,40}credits?/i,
  /\bcard credits\b/i,
  /\bcredits by card\b/i,
  /\bpay by card(?:,| instead)/i,
  /\bno wallet\? pay by card\b/i,
  /\bpaid \*\*by card\*\*/i,
  /\bget a credits key \(card,/i,
  // A heading that names the card as the way to pay ("pay by card", "One card"),
  // where the credits pages and the start page lead with it.
  /<h[1-6]\b[^>]*>[^<]*\b(?:pay by card|one card)\b/i,
  /\bprepaid card credits\b/i,
];
/** The lines of `source` that type a credits purchase phrase (comments skipped). */
export function typedCreditPayLines(source) {
  const out = [];
  String(source).split("\n").forEach((line, i) => {
    const t = line.trim();
    if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
    if (TYPED.some((re) => re.test(line))) out.push({ line: i + 1, text: t.slice(0, 160) });
  });
  return out;
}
