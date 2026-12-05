// Coin price alerts (src/coin-alerts.js) are offered while the market data
// source's key (COINGECKO_API_KEY) is set and COIN_ALERTS is not "off".
// Otherwise the tool is absent from every listing surface and its route
// answers a free 503 not-offered ahead of every payment gate. Alerts already
// kept go on being checked while the key is set. No imports, so the listings,
// the changelog and the tests read it without a tool kit.

export const COIN_ALERT_SLUG = "coin-alert";
export const COIN_ALERT_SLUGS = Object.freeze(new Set([COIN_ALERT_SLUG]));
/** One alert's life: its price is set for this long, so it is not a setting. */
export const COIN_ALERT_DAYS = 30;

/** True while the source's key is set: kept alerts are checked. */
export const coinAlertsRun = (env = process.env) => Boolean(String(env.COINGECKO_API_KEY || "").trim());
/** True while new alerts are sold. */
export const coinAlertsEnabled = (env = process.env) => coinAlertsRun(env) && String(env.COIN_ALERTS || "").trim().toLowerCase() !== "off";
export function coinAlertNotOffered() {
  return Object.assign(new Error("This tool is not currently offered on this server."), { statusCode: 503, notOffered: true });
}
