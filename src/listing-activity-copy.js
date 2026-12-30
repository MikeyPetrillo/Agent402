// The words around a listing's activity (src/listing-activity.js), one source
// for the seller status page and the JSON. Nothing here promises a sale, and
// nothing says how a listing is ordered, matched or chosen.
import { OWNER_PROOF_PATH, OWNER_PROOF_FIELD, OWNER_DETAIL_PATH } from "./seller-owner-proof.js";
import { SEARCHES_PER_ADDRESS_HOUR, VIEWS_PER_ADDRESS_HOUR } from "./ad-audience-copy.js";

export const ACTIVITY_TITLE = "Activity on this listing";
export const ACTIVITY_WHAT = "Over the last 30 days: how often the listing was shown in answers to searches, how often this page was opened, and what our router bought from it. Beside them, how many wallets paid its address in our last reading of the chain.";
export const ACTIVITY_OWNER_ONLY = "Only the listing's owner is shown how often it was shown and opened. The wallet count comes from the public chain record, which our leaderboard also reads, and our paid seller record says how many of our router's purchases it measured.";
export const ACTIVITY_LIMITS = "These are counts, not a forecast, and being shown or opened is not a sale.";
export const ACTIVITY_LEFT_OUT = `Left out of times shown and page opens: our own checks and tests, and robots and crawlers we can recognize. One address adds at most one to each in an hour, and nothing past ${SEARCHES_PER_ADDRESS_HOUR} searches or ${VIEWS_PER_ADDRESS_HOUR} page opens an hour. A search a cache answered before it reached us is not seen.`;

/** What the privacy policy says of the two totals, while they are counted (activityOn). */
export const ACTIVITY_PRIVACY = "When you open a seller's page, or a search answer names a seller, our server may also add one to that seller's total for the day. It holds the seller, the day and the number, never your search, your address or who you are. We delete that total after 35 days.";
const OPENED_HERE = "Times this page was opened in a browser.", OPENED_JSON = "Times this listing's status page was opened in a browser.";

const day = (d) => new Date(`${String(d).slice(0, 10)}T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", year: "numeric", month: "long", day: "numeric" });
const num = (n) => Number(n).toLocaleString("en-US");
const plural = (n, one, many) => (n === 1 ? one : many);
const since = (f) => `Counting since ${day(f.since)}.`;
const windowOf = (s) => (s % 86_400 === 0 ? (s === 86_400 ? "24 hours" : `${s / 86_400} days`) : `${Math.round(s / 3600)} hours`);

const WALLETS_LEFT_OUT = {
  "no-single-address": "This count needs exactly one payment address on Base, and we read none or more than one for your listing.",
  "shared-address": "Other sellers share your host or your Base address, so a count there might not be yours alone.",
  "not-read": "Our last reading of Base does not hold a complete count for your address.",
};

/** The view (createListingActivity.view) as rows: `{ key, label, value, note }`. */
export function activityRows(view) {
  const row = (key, label, f, note) => ({
    key, label,
    value: f.state === "counted" ? (f.count ? num(f.count) : "None") : f.state === "off" ? "Not counted on this server" : "Could not be read just now",
    note: f.state === "counted" ? `${note} ${since(f)}` : f.state === "off" ? "" : "Try again in a minute.",
  });
  const w = view.wallets;
  return [
    row("shown", "Times shown", view.shown, "Answers to a search or a filtered list, on our site, our API and our MCP connector, that named your listing."),
    row("opened", "Page opens", view.opened, `${OPENED_HERE} Your own visits may be among them. A visitor whose choice or browser keeps our page counter from loading is not counted.`),
    row("bought", "Bought through us", view.bought, "Completed calls our router bought from you for outside buyers: you answered, you were paid, and the buyer's payment went through."),
    w.state === "counted"
      ? {
        key: "wallets", label: `Wallets that paid your address, last ${windowOf(w.windowSeconds)}`, value: w.count ? num(w.count) : "None",
        note: `${plural(w.count, "A wallet", "Different wallets")} seen in the public record of USDC payments to ${w.address} on Base, up to ${day(w.readAt)}. Our own wallets, larger transfers and other networks are left out. This is not a count of new buyers: some may have paid you before. It does not show that a buyer came from us.`,
      }
      : { key: "wallets", label: "Wallets that paid your address", value: "Not shown", note: WALLETS_LEFT_OUT[w.reason] || WALLETS_LEFT_OUT["not-read"] },
  ];
}
export const activityWindowText = (view) => `${day(view.from)} to ${day(view.to)}, UTC. Today is still being counted.`;

/** The owner's JSON: the numbers, and the words that say what each is. */
export function activityJson(view) {
  // Read away from the page, "this page" names nothing.
  const text = Object.fromEntries(activityRows(view).map((r) => [r.key, { ...r, note: r.note.replace(OPENED_HERE, OPENED_JSON) }]));
  const part = (key, f) => ({ count: f.state === "counted" ? f.count : null, ...(f.since ? { countingSince: f.since } : {}), ...(f.state === "counted" ? {} : { unavailable: text[key].value }), ...(text[key].note ? { means: text[key].note } : {}) });
  const w = view.wallets;
  return {
    windowDays: view.days, from: view.from, to: view.to,
    timesShown: part("shown", view.shown), pageOpens: part("opened", view.opened), boughtThroughUs: part("bought", view.bought),
    walletsThatPaidYourAddress: { count: w.state === "counted" ? w.count : null, ...(w.state === "counted" ? { windowSeconds: w.windowSeconds, network: "eip155:8453", address: w.address, readAt: w.readAt } : { unavailable: w.reason }), means: text.wallets.note },
    leftOut: ACTIVITY_LEFT_OUT, note: ACTIVITY_LIMITS,
  };
}
/** What the public record says of it: where the owner reads it, and no number. */
export const activityPointer = (seller) => ({ visibleTo: "owner", url: `${OWNER_DETAIL_PATH}?seller=${encodeURIComponent(seller)}`, note: ACTIVITY_OWNER_ONLY, how: `Serve {"${OWNER_PROOF_FIELD}":"<the SHA-256 of a secret, in hex>"} at ${OWNER_PROOF_PATH} on the seller's origin and send the secret in the X-Agent402-Owner-Proof header.` });

/** What a refused form says, by createOwnerProof's reason (or "rate"). */
export const ACTIVITY_REFUSED = Object.freeze({
  malformed: "That is not a secret this page can read. It needs at least 32 letters, digits or the marks . _ ~ -.",
  "not-served": `We could not find that secret's SHA-256 on your site. Check ${OWNER_PROOF_PATH}, then try again in a minute.`,
  busy: "Other sellers' secrets are being checked right now. Try again in a few seconds.",
  rate: "Too many tries from this address. Try again in a few minutes.",
});
