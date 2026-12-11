// policy-alert-kit - `POST /api/policy-alert`: a signed POST at the buyer's
// https URL whenever a watched policy field on a site changes value. The rules
// are in src/policy-alerts.js; who the registrant is and when an alert is kept
// are the price webhook's (src/tools/price-webhook-kit.js).
//
// The price covers the alert's whole life (POLICY_ALERT_DAYS of daily checks,
// each at most ALERT_MAX_PAGES pages), so a longer life, a closer check or
// more pages means setting the price again.
import { makePriceWebhookHandler } from "./price-webhook-kit.js";
import { policyAlerts, POLICY_ALERT_SLUG, POLICY_ALERT_CANCEL_PATH, EVENT_POLICY_CHANGED, POLICY_ALERT_DAYS, CHECK_EVERY_MS, ALERT_MAX_PAGES, ALERT_DEFAULT_PAGES, POLICY_ALERT_SITE_MAX_CHARS } from "../policy-alerts.js";
import { SIGNATURE_HEADER, SIGNATURE_SCHEME, RETRY_DELAYS_MS, MAX_URL_CHARS, maxPerRegistrant } from "../price-webhooks.js";
import { PACKS } from "./policy-finder-text.js";

const register = makePriceWebhookHandler({ store: policyAlerts, pick: (b) => ({ url: b.url, site: b.site, topics: b.topics, maxPages: b.maxPages }) });
const EXAMPLE_ID = "pa_3f9a1c2e4b6d8f0a1c3e5a7b9d1f2e4c";
const HOURS = CHECK_EVERY_MS / 3_600_000;

export const POLICY_ALERT_TOOLS = [
  {
    route: "POST /api/policy-alert",
    name: "Policy change alert",
    slug: POLICY_ALERT_SLUG,
    category: "web",
    price: "$0.10",
    description:
      `Policy change alert: get a signed webhook POST at your https URL whenever a watched policy field on a site changes: a fee, a deposit, check-in times, refund and cancellation terms, return rules, auto-renew terms and the other policy fields a site states. Give "site" (any page of the site), "topics" (a pack: ${Object.keys(PACKS).join(", ")}, or topic words; default the common fields) and "url" for the alert webhook. The site is read once when the alert is made, which sets the values it watches (the answer lists them), and again every ${HOURS} hours for ${POLICY_ALERT_DAYS} days, at most ${ALERT_MAX_PAGES} pages a check (maxPages, default ${ALERT_DEFAULT_PAGES}), with robots.txt honored and only the site's own domain read. Each delivery is JSON ({ type: "${EVENT_POLICY_CHANGED}", site, changes: [{ field, from, to, quote, url }], untrustedContent: true }) signed in ${SIGNATURE_HEADER}; a POST your receiver does not accept is tried up to ${RETRY_DELAYS_MS.length + 1} times. A site with no readable page refuses the alert with an error. One wallet holds up to ${maxPerRegistrant()}. Cancel free with POST ${POLICY_ALERT_CANCEL_PATH} and the id and secret. Deterministic: fields come from fixed text patterns, no model.`,
    pageSummary: `A signed POST at your https URL whenever a watched policy field on a site changes (fees, deposits, check-in, refund and cancellation windows, returns, auto-renew). Checked every ${HOURS} hours for ${POLICY_ALERT_DAYS} days, at most ${ALERT_MAX_PAGES} pages a check, robots.txt honored. Cancel free with POST ${POLICY_ALERT_CANCEL_PATH}. Deterministic text patterns, no model.`,
    tags: ["policy", "alert", "webhook", "monitoring", "terms", "fees", "notification"],
    aliases: ["policy-change-alert", "policy-monitor", "terms-change-alert"],
    discovery: {
      bodyType: "json",
      // A documentation host as the receiver: the site is read for the values
      // watched and the answer is given in full; nothing is stored or sent.
      input: { site: "https://agent402.tools/terms", topics: ["refunds", "terms"], url: "https://example.com/" },
      inputSchema: {
        properties: {
          site: { type: "string", maxLength: POLICY_ALERT_SITE_MAX_CHARS, description: "Any page of the site whose policies to watch" },
          topics: { description: `A pack (${Object.keys(PACKS).join(", ")}) or a list of topic words, as policy-finder takes them; default the common fields`, oneOf: [{ type: "string" }, { type: "array", items: { type: "string" }, maxItems: 20 }] },
          maxPages: { type: "integer", minimum: 1, maximum: ALERT_MAX_PAGES, description: `Pages one check reads at most (default ${ALERT_DEFAULT_PAGES})` },
          url: { type: "string", maxLength: MAX_URL_CHARS, description: "The https URL that receives the signed POST. No credentials in the URL; it must resolve to a public address." },
        },
        required: ["site", "url"],
      },
      output: {
        example: {
          id: EXAMPLE_ID,
          url: "https://example.com/",
          site: "https://agent402.tools/terms",
          topics: ["refunds", "terms"],
          maxPages: ALERT_DEFAULT_PAGES,
          checkEveryHours: HOURS,
          secret: "a402whsec_<64 hex characters>",
          signature: { header: SIGNATURE_HEADER, scheme: SIGNATURE_SCHEME },
          event: EVENT_POLICY_CHANGED,
          unsubscribe: { method: "POST", url: `https://agent402.tools${POLICY_ALERT_CANCEL_PATH}`, body: { id: EXAMPLE_ID, secret: "<the secret above>" } },
          expiresAt: "2027-01-10T12:00:00.000Z",
          registered: false,
          delivers: false,
          note: "example.com is a documentation host: the registration is answered as a real one would be, and nothing is stored or sent.",
        },
      },
    },
    handler: (input, req) => register(input, req),
  },
];
