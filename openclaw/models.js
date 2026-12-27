// Model list for OpenClaw, built from the gateway's own GET /v1/models so the
// plugin never carries a hand-typed catalog (a stale id would be a paid 502
// for the user). "auto" is always first: it is the routed tier and the
// recommended primary. Every other entry is an explicit model id with the
// tier's flat per-call price in its display name, because OpenClaw's cost
// fields are per token and Agent402 bills per call - those stay at zero so
// the UI never shows a made-up per-token figure.

export const AUTO_ID = "auto";

/** The metered route's own caps (llm-gateway-kit TIERS["v1-chat-metered"]),
 *  used when the catalog entry does not carry `meteredMaxInputChars` /
 *  `meteredMaxTokens` (gateways older than 2026-08-26). A metered call is
 *  validated against the METERED tier's limits, never the model's flat home
 *  tier - so a nano model that takes 12k chars flat takes 200k chars metered. */
export const METERED_MAX_INPUT_CHARS = 200_000;
export const METERED_MAX_TOKENS = 8192;

/** What a model must accept to be OpenClaw's primary. Measured on OpenClaw
 *  2026.7.1 with the stock agent: ~33k chars of system prompt plus ~37k chars
 *  of tool schemas BEFORE the user's first word, and OpenClaw's own precheck
 *  refuses the turn ("Context overflow") when that exceeds the model's
 *  contextWindow. The routed `auto` tier caps input at 16k chars, so a primary
 *  of `agent402/auto` never completes a single turn - found by the real-install
 *  test, invisible to every stub. */
export const OPENCLAW_MIN_INPUT_CHARS = 80_000;

/** Linear trailing-slash strip (a regex like /\/+$/ is polynomial on long runs of "/"). */
export function stripTrailingSlashes(s) {
  let str = String(s ?? ""); let end = str.length;
  while (end > 0 && str.charCodeAt(end - 1) === 47) end--;
  return str.slice(0, end);
}


/** The raw catalog entry -> { id, endpoint, tier, priceUsd, maxTokens, maxInputChars }.
 *
 *  `pricing`: "metered" (default) routes every explicit model to the gateway's
 *  metered endpoint when the catalog advertises one (`x402.meteredEndpoint`):
 *  the 402 quotes each request from its body, from `meteredFromUsd`, instead
 *  of the tier's flat price - a short call costs a fraction of a cent, a long
 *  one pays for what it asks. "flat" keeps every model on its home tier.
 *  `auto` always stays on the routed tier (the metered route needs an explicit
 *  model). */
export function routesFromCatalog(catalog, { pricing = "metered" } = {}) {
  const data = Array.isArray(catalog?.data) ? catalog.data : [];
  const routes = new Map();
  const metered = pricing !== "flat";
  for (const m of data) {
    const x = m?.x402;
    if (!m?.id || !x?.endpoint || typeof x.priceUsd !== "number") continue;
    if (String(m.id).endsWith("*")) continue; // family wildcard, not an id
    const useMetered = metered && typeof x.meteredEndpoint === "string" && x.meteredEndpoint.startsWith("/");
    // An id the catalog lists on several tiers keeps its first row (its home
    // tier), unless that row cannot take the metered route and this one can:
    // a later routed-tier row never replaces a metered route.
    const held = routes.get(m.id);
    if (held && (held.metered || !useMetered)) continue;
    routes.set(m.id, {
      id: m.id,
      endpoint: useMetered ? x.meteredEndpoint : x.endpoint,
      tier: useMetered ? "v1-chat-metered" : (x.tier || null),
      priceUsd: useMetered ? (Number(x.meteredFromUsd) || x.priceUsd) : x.priceUsd,
      metered: useMetered,
      maxTokens: useMetered ? (Number(x.meteredMaxTokens) || METERED_MAX_TOKENS) : (Number(x.maxTokens) || 1024),
      maxInputChars: useMetered ? (Number(x.meteredMaxInputChars) || METERED_MAX_INPUT_CHARS) : (Number(x.maxInputChars) || 32_000),
      stealth: !!x.stealth,
      // The model's flat home-tier price: what ranks metered models by cost,
      // since every metered route quotes from the same floor.
      homePriceUsd: x.priceUsd,
      // The metered Responses route the catalog names, when it names one.
      ...(useMetered && typeof x.meteredResponsesEndpoint === "string" && x.meteredResponsesEndpoint.startsWith("/") ? { responsesEndpoint: x.meteredResponsesEndpoint } : {}),
      // The gateway's own default for the metered tier, as the catalog states it.
      ...(typeof x.meteredDefaultModel === "string" ? { meteredDefault: x.meteredDefaultModel } : {}),
    });
  }
  // The routed tier accepts a bare "auto" (model optional); expose it under
  // that id whatever the catalog lists for the tier's own prefixes.
  const autoRow = data.find((m) => m?.x402?.tier === "v1-chat-auto");
  if (autoRow) {
    routes.set(AUTO_ID, {
      id: AUTO_ID, endpoint: autoRow.x402.endpoint, tier: "v1-chat-auto",
      priceUsd: autoRow.x402.priceUsd, maxTokens: Number(autoRow.x402.maxTokens) || 1024,
      maxInputChars: Number(autoRow.x402.maxInputChars) || 32_000, stealth: false,
    });
  }
  return routes;
}

/** Preferred primaries, in order: capable tool-callers that are cheap when
 *  metered. Only consulted among routes that can hold OpenClaw's prompt. */
// Exported so the gateway's live-catalog guard (scripts/test-gateway-model-ids.js)
// fails the day any of these ids carries an expiration date upstream: the first
// pick is haiku-4.5, whose retirement floor is 2026-10-15 with no notice yet.
// google/gemini-2.5-flash left this list 2026-09-18: the live catalog stamps it
// expiration_date 2026-10-20, which is exactly what that guard was written to
// catch on its first run. gpt-4.1-mini (stamped 2027-01-14) and gpt-4o-mini
// (shut down the same day) left it 2026-12-15 for gpt-6-luna, the model the
// gateway serves both with from that day.
export const PRIMARY_PREFERENCE = ["anthropic/claude-haiku-4.5", "openai/gpt-6-luna"];

/** The route OpenClaw should make its primary model: the gateway's own metered
 *  default (the catalog's `meteredDefaultModel`) when it fits
 *  OPENCLAW_MIN_INPUT_CHARS, else the first preferred id that fits, else the
 *  cheapest fitting one (floor, then home-tier price, then id), else
 *  null (nothing in this catalog can hold OpenClaw's prompt - the caller says
 *  so instead of writing a primary that fails every turn). `auto` is never
 *  chosen: its input cap is the routed tier's. */
export function defaultPrimary(routes, { minInputChars = OPENCLAW_MIN_INPUT_CHARS, preferGatewayDefault = true } = {}) {
  const fits = [...routes.values()].filter((r) => r.id !== AUTO_ID && !r.stealth && r.maxInputChars >= minInputChars);
  if (!fits.length) return null;
  // The gateway's own metered default, when asked and when it fits.
  if (preferGatewayDefault) {
    const named = new Set(fits.map((r) => r.meteredDefault).filter(Boolean));
    const r = fits.find((x) => x.metered && named.has(x.id));
    if (r) return r;
  }
  for (const id of PRIMARY_PREFERENCE) { const r = fits.find((x) => x.id === id); if (r) return r; }
  // Cheapest first: by the call's floor, then by the model's home-tier price
  // (metered routes share one floor), then by id.
  const home = (r) => (Number.isFinite(r.homePriceUsd) ? r.homePriceUsd : r.priceUsd);
  fits.sort((a, b) => a.priceUsd - b.priceUsd || home(a) - home(b) || a.id.localeCompare(b.id));
  return fits[0];
}

const priceLabel = (usd) => (usd < 0.01 ? `$${usd.toFixed(3)}` : `$${usd.toFixed(2)}`);

/** OpenClaw `models[]` entries for a provider block. `auto` first. */
export function openclawModels(routes) {
  // Chat models only: the catalog also lists image, embedding and voice models,
  // which cannot answer a turn.
  const rows = [...routes.values()].filter((r) => !r.stealth && /\/(?:chat\/completions|messages|responses)$/.test(r.endpoint));
  rows.sort((a, b) => (a.id === AUTO_ID ? -1 : b.id === AUTO_ID ? 1 : a.priceUsd - b.priceUsd || a.id.localeCompare(b.id)));
  return rows.map((r) => ({
    id: r.id,
    name: r.id === AUTO_ID ? `Agent402 auto (routed, ${priceLabel(r.priceUsd)}/call)` : r.metered ? `${r.id} (metered, from ${priceLabel(r.priceUsd)}/call)` : `${r.id} (${priceLabel(r.priceUsd)}/call)`,
    reasoning: false,
    input: ["text"],
    // Flat per-call billing: OpenClaw's per-token cost display does not apply.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: Math.min(Math.floor(r.maxInputChars / 4), 128_000),
    maxTokens: r.maxTokens,
  }));
}

/** OpenClaw ModelProviderConfig pointing at the local proxy. */
export function providerModelsConfig(baseUrl, routes) {
  return { baseUrl: `${stripTrailingSlashes(baseUrl)}/v1`, api: "openai-completions", models: openclawModels(routes) };
}
