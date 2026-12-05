// coin-alert-kit - `POST /api/coin-alert`: one signed POST when a coin's price
// crosses a US dollar level. The rules are in src/coin-alerts.js; who the
// registrant is and when an alert is kept are the price webhook's
// (src/tools/price-webhook-kit.js).
//
// The price covers an alert's whole life (COIN_ALERT_DAYS), so a longer life or
// a closer check (CHECK_EVERY_MS in src/coin-alerts.js) means setting the price again.
import { makePriceWebhookHandler } from "./price-webhook-kit.js";
import { coinAlerts, CANCEL_PATH, EVENT_CROSSED, checkEveryMs } from "../coin-alerts.js";
import { SIGNATURE_HEADER, SIGNATURE_SCHEME, RETRY_DELAYS_MS, MAX_URL_CHARS, maxPerRegistrant } from "../price-webhooks.js";
import { COIN_ALERT_SLUG, COIN_ALERT_DAYS, coinAlertsEnabled, coinAlertNotOffered } from "../coin-alert-switch.js";
import { attribute, creditAnswers, COINGECKO_CREDIT } from "../data-attribution.js";
import { markResaleComputed } from "../resale-terms.js";
import { cgScopeAll } from "./coingecko-rate.js";
import { CG_API_HOSTS } from "./coingecko-endpoint.js";
import { underBudgetAll, PAYMENT_WINDOW_BUDGET_MS } from "../upstream-deadline.js";

const register = makePriceWebhookHandler({ store: coinAlerts, pick: (b) => ({ url: b.url, coin: b.coin, level: b.level }) });
const EXAMPLE_ID = "ca_3f9a1c2e4b6d8f0a1c3e5a7b9d1f2e4c";

export const COIN_ALERT_TOOLS = [
  {
    route: "POST /api/coin-alert",
    name: "Coin price alert",
    slug: COIN_ALERT_SLUG,
    category: "crypto",
    price: "$0.05",
    upstreamHosts: CG_API_HOSTS,
    description:
      `Get one signed POST at your https URL when a coin's price crosses a level you set. Give "coin" (a coin id such as bitcoin), "level" (US dollars) and "url". The message says the level was crossed and which way, up or down; it never carries the price. It fires once, whichever way the price crosses from where it was when you made the alert. The price is checked about every ${Math.round(checkEveryMs() / 60_000)} minutes, less often when many coins are watched or this server is near its daily reads, so a move that crosses and comes back between checks is missed. An alert lasts ${COIN_ALERT_DAYS} days ("expiresAt") and ends then if the level was never crossed. The answer carries a secret; each POST is signed with it in ${SIGNATURE_HEADER}. A POST your receiver does not accept is tried up to ${RETRY_DELAYS_MS.length + 1} times, with the same delivery id. One wallet holds up to ${maxPerRegistrant()}. Cancel free with POST ${CANCEL_PATH} and the id and secret. Not investment advice, and not for automatic trading. Deterministic code, no model.`,
    tags: ["crypto", "price", "alert", "webhook", "notification"],
    aliases: ["coin-price-alert", "crypto-price-alert"],
    discovery: {
      bodyType: "json",
      // A documentation host: answered in full, nothing read, stored or sent.
      input: { coin: "bitcoin", level: 100000, url: "https://example.com/" },
      inputSchema: {
        properties: {
          coin: { type: "string", maxLength: 100, description: "Coin id, such as bitcoin, ethereum or solana (not a ticker)." },
          level: { type: "number", description: "The price in US dollars to watch for." },
          url: { type: "string", maxLength: MAX_URL_CHARS, description: "The https URL that receives the signed POST. No credentials in the URL; it must resolve to a public address." },
        },
        required: ["coin", "level", "url"],
      },
      output: {
        example: {
          id: EXAMPLE_ID,
          url: "https://example.com/",
          coin: "bitcoin",
          level: 100000,
          currency: "usd",
          secret: "a402whsec_<64 hex characters>",
          signature: { header: SIGNATURE_HEADER, scheme: SIGNATURE_SCHEME },
          event: EVENT_CROSSED,
          unsubscribe: { method: "POST", url: `https://agent402.tools${CANCEL_PATH}`, body: { id: EXAMPLE_ID, secret: "<the secret above>" } },
          expiresAt: "2027-01-04T12:00:00.000Z",
          registered: false,
          delivers: false,
          note: "example.com is a documentation host: the registration is answered as a real one would be, and nothing is stored or sent.",
        },
      },
    },
    handler: async (input, req) => {
      if (!coinAlertsEnabled()) throw coinAlertNotOffered();
      return register(input, req);
    },
  },
];
for (const t of COIN_ALERT_TOOLS) creditAnswers(attribute(t, "coingecko"), COINGECKO_CREDIT);
markResaleComputed(COIN_ALERT_TOOLS, [COIN_ALERT_SLUG]);
underBudgetAll(cgScopeAll(COIN_ALERT_TOOLS, { ceiling: "screens" }), PAYMENT_WINDOW_BUDGET_MS);

/** The kit as this server lists it. */
export const coinAlertToolsEnabled = (env = process.env) => (coinAlertsEnabled(env) ? COIN_ALERT_TOOLS : []);
