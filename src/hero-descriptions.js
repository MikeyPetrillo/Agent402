// The opening words of the hero tools' descriptions: the noun a buyer types
// into a marketplace search first, then one "Use when ..." line, then the
// tool's own description unchanged. Discovery searches rank a listing by its
// first words, and a description that opened with a qualifier ("Checked
// live ...", "Extract the main ...") did not come back for the plain query.
//
// Applied once at boot to the catalog entries (src/server.js), before any
// surface reads them, so /api/pricing, /openapi.json, /llms-full.txt, the
// connector, /api/find and every 402 carry the same text. The lead is only
// ever added in front: nothing of a description is cut
// (scripts/test-bazaar-listing-parity.js), a marking that must open a
// description (the AI voice sentence, src/ai-voice.js) stays first, and a
// model-backed tool's lead says so. Plain nouns, no repetition
// (scripts/test-hero-descriptions.js).
//
// A lead fits the route's 402 listing budget: the listing never carries a
// shorter description or loses an input field's description for it
// (scripts/test-bazaar-listing-parity.js). Tools whose own text already opens
// with the searched words and whose listing has no room (image-gen, tts,
// transcribe) take no lead; whois says what it leaves out in its own first
// sentence (src/tools/kit.js).
import { AI_VOICE_SENTENCE } from "./ai-voice.js";

export const HERO_LEADS = Object.freeze({
  "weather-current": { lead: "Weather now.", use: "an agent needs current conditions in a place" },
  "weather-forecast": { lead: "Weather forecast for a US place.", use: "an agent needs the coming days' weather in the US" },
  search: { lead: "Web search API.", use: "an agent needs fresh web pages on a topic, with links to read next" },
  "search-news": { lead: "News search API.", use: "an agent needs recent headlines or articles on a current event" },
  extract: { lead: "Scrape a URL to markdown.", use: "an agent has a link and needs the page's article text in its context" },
  render: { lead: "Scrape a JavaScript page to markdown in a real browser.", use: "a page builds its content with JavaScript and a plain fetch returns an empty shell" },
  "pdf-to-markdown": { lead: "PDF to markdown.", use: "an agent has a link to a PDF and needs its text in its context" },
  "crypto-price": { lead: "Crypto price for BTC, ETH, SOL and any tracked coin.", use: "an agent needs a coin's current price, checked against a second source where one lists it" },
  "token-price": { lead: "Token price by contract address.", use: "an agent holds an ERC-20 contract address and needs its USD price" },
  "v1-chat-metered": { lead: "AI chat, OpenAI-compatible (model-backed).", use: "an agent needs a language model it holds no key for, from any OpenAI-compatible client" },
  "wallet-positions": { lead: "Wallet portfolio for an EVM address.", use: "an agent needs a wallet's balances and lending positions valued in USD, plus liquidity positions" },
  dns: { lead: "DNS records for a domain.", use: "an agent needs one A, AAAA, MX, TXT, NS or CNAME answer" },
  "perp-funding": { lead: "Perp funding rate.", use: "an agent tracks a perpetual's funding, now and over recent hours" },
  "onchain-sql": { lead: "Onchain SQL for Base and Solana.", use: "an agent queries decoded blockchain events or transactions" },
  "fx-rate": { lead: "Currency exchange rate and conversion.", use: "an agent needs to convert an amount between two currencies" },
  // The 402 text of these is written in src/payments.js (BAZAAR_DESCRIPTIONS),
  // so a lead here takes no room from it.
  "v1-videos": { lead: "Text to video (model-backed).", use: "an agent needs a short clip made from a written prompt" },
  "image-animate": { lead: "Image to video (model-backed).", use: "an agent has a still picture and needs it in motion" },
  "v1-images": { lead: "Text to image (model-backed).", use: "an agent needs a picture made from a written prompt" },
  "v1-chat": { lead: "AI chat completions (model-backed).", use: "an agent needs a model's answer without holding a key" },
  "wallet-balance": { lead: "Wallet balance for an EVM address.", use: "an agent needs the coins and ERC-20 tokens one address holds" },
  "stablecoin-peg": { lead: "Stablecoin peg check.", use: "an agent needs to know whether a dollar coin is holding $1" },
  "edgar-filings": { lead: "SEC filings by ticker.", use: "an agent needs a company's latest 10-K, 10-Q, 8-K or other filings" },
});

/** The words added in front of one slug's description, or "". */
export function heroLeadText(slug) {
  const h = HERO_LEADS[slug];
  return h ? `${h.lead} Use when ${h.use}.` : "";
}

/** One description with its hero lead in front (after a sentence that must
 *  open it). Idempotent: a description that already opens with the lead is
 *  returned as it is. */
export function withHeroLead(slug, description) {
  const lead = heroLeadText(slug);
  const d = String(description || "");
  if (!lead || d.includes(lead)) return d;
  if (d.startsWith(AI_VOICE_SENTENCE)) return `${AI_VOICE_SENTENCE} ${lead} ${d.slice(AI_VOICE_SENTENCE.length).trimStart()}`;
  return `${lead} ${d.trimStart()}`;
}

/** Boot: add the lead to every hero entry the catalog lists. Returns the slugs changed. */
export function applyHeroLeads(defs) {
  const changed = [];
  for (const def of defs || []) {
    if (!def || !HERO_LEADS[def.slug] || typeof def.description !== "string") continue;
    const next = withHeroLead(def.slug, def.description);
    if (next !== def.description) { def.description = next; changed.push(def.slug); }
  }
  return changed;
}
