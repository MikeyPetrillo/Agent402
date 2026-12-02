// WEATHER_CARD_PRODUCTS=on offers the two weather products sold by card: the
// site climate-risk report on /reports and the weather watch monitor on
// /monitors. Unset (the default) or any other value: neither is on the card
// storefronts, a checkout for either finds no product, and no copy offers
// them. The agent tool behind the report (climate-risk-report) is listed
// either way: it is a per-call tool like any other. Kept apart from the kits
// so the product tables, pages and tests can read it without importing a kit.

/** True only with WEATHER_CARD_PRODUCTS=on (trimmed, any case). */
export function weatherCardProductsEnabled(env = process.env) {
  return String(env.WEATHER_CARD_PRODUCTS || "").trim().toLowerCase() === "on";
}
