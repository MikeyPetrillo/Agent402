// Tier variants of a tool page name their base tier's page as canonical.
//
// The thin-page rule (src/programmatic-pages.js) applied to tool pages: a tier
// variant whose /tools/<slug> page is its base tier's page with the tier's own
// name, route, price, limits and default model id substituted, and no sentence
// of its own, is still served (200) and still linked from every list; its
// rel=canonical names the base tier's page, and it takes no sitemap slot, since
// a sitemap lists only URLs whose canonical is themselves. Only the canonical
// link changes: the variant keeps its own title, description, og:url, social
// card and structured data.
//
// A family is listed here by MEASUREMENT, never by name alone. The measure:
// the words of the served page from <main> to the footer, code samples
// included, compared in order (longest common subsequence) with the base
// page's; a variant qualifies when at most TIER_VARIANT_MAX_DIFF of its words
// are not in the base page AND a reading of those words finds only the
// substituted values. scripts/test-thin-canonical.js repeats the measure on a
// booted server for every entry, so a variant that gains content of its own
// fails there and leaves this table.
//
// Measured and left out (each keeps a canonical to itself): the
// chat-completions tiers and the metered tiers of every wire (each describes
// its own model list or quote), the auto tiers (a router, not a price point),
// the premium tiers on the Messages and Responses wires, the premium image
// tier, the speech tiers and the transcription tiers (each names its own
// models, voices or limits in sentences of its own).
export const TIER_VARIANT_MAX_DIFF = 0.04;

export const TIER_FAMILIES = Object.freeze([
  { base: "v1-chat-messages", variants: ["v1-chat-nano-messages", "v1-chat-pro-messages"],
    reason: "Messages wire: the nano and pro tiers differ from the base tier by tier name, route, price, size caps and default model id" },
  { base: "v1-chat-responses", variants: ["v1-chat-nano-responses", "v1-chat-pro-responses"],
    reason: "Responses wire: the nano and pro tiers differ from the base tier by tier name, route, price, size caps and default model id" },
  { base: "v1-chat-gemini", variants: ["v1-chat-nano-gemini", "v1-chat-pro-gemini", "v1-chat-premium-gemini"],
    reason: "Gemini wire: the nano, pro and premium tiers differ from the base tier by tier name, route, price, output cap and default model id" },
  { base: "route-execute", variants: ["route-execute-plus"],
    reason: "the plus tier differs from the base tier by tier name, route, price and the underlying price ceiling" },
  // The mid, max and pro tiers publish an outside-seller example the two lower
  // tiers do not, so their base is the lowest tier that shows it.
  { base: "route-execute-mid", variants: ["route-execute-max", "route-execute-pro"],
    reason: "the tiers above mid differ from it by tier name, route, price and the underlying price ceiling" },
  { base: "image-gen", variants: ["image-gen-hd"],
    reason: "the HD tier differs from the base tier by tier name, route, price, quality setting and size limits" },
].map((f) => Object.freeze({ ...f, variants: Object.freeze([...f.variants]) })));

const BASE_OF = new Map(TIER_FAMILIES.flatMap((f) => f.variants.map((v) => [v, f.base])));

/** The base tier's slug for a variant, or null. `live` (a Set of catalog
 *  slugs, or a predicate) holds the rule to the catalog being served: a
 *  variant whose base is not listed stays its own canonical. */
export function tierBaseOf(slug, live = null) {
  const base = BASE_OF.get(slug) || null;
  if (!base || !live) return base;
  const has = typeof live === "function" ? live : (s) => live.has(s);
  return has(base) && has(slug) ? base : null;
}

/** A served tool page with its rel=canonical pointed at the base tier's page
 *  when `slug` is a variant; every other tag is left as rendered. */
export function withTierCanonical(html, baseUrl, slug, live = null) {
  const base = tierBaseOf(slug, live);
  if (!base) return html;
  return html.replace(`<link rel="canonical" href="${baseUrl}/tools/${slug}">`, `<link rel="canonical" href="${baseUrl}/tools/${base}">`);
}
