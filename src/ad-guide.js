// The guide to buying a seller ad (/guides/advertise-your-x402-api), listed,
// linked and served only while an ad can be bought (sellerAdsForSale): with
// ads off no page, sitemap, search or document names it. Its prices, limits and
// refund sentences are read from the code that enforces them, and its example
// is held to a booted server's own answers by scripts/test-seller-ads-serve.js.
import { NOT_CHARGED } from "./not-charged.js";
import { SELLER_AD_PRICE, SELLER_AD_DAYS, SELLER_AD_PAUSE_MAX_DAYS, SELLER_AD_DRAFT_KEEP_DAYS, SELLER_AD_REVIEW_MAX_DAYS, SELLER_ADS_PATH, ADVERTISING_TERMS_PATH, sellerAdsForSale, sellerAdsMax, sellerAdsReadFirst, sellerAdsUsdc } from "./sponsored-switch.js";
import { AD_GUIDE_PATH, SELLER_AD_END_EARLY, SELLER_AD_REFUND_LINE, SELLER_AD_SCREEN_WAIT, SELLER_AD_USDC_WHERE, SELLER_AD_USDC_REFUND_LINE, SELLER_AD_DECLINE_REASONS, sellerAdSendLine, sellerAdPayPhrase } from "./seller-ads-copy.js";
import { OPEN_RATE_MIN_SHOWN } from "./seller-ad-report.js";
import { AD_TEXT_MIN, AD_TEXT_MAX, AD_NAME_MAX, AD_ACCEPTS_MAX, OWNER_PROOF_PATH } from "./seller-ads-rules.js";

// The two facts that change when an ad gains a placement or a report. Each is
// one constant, so an update is one edit here.
/** Where an ad shows. */
export const AD_GUIDE_WHERE = "After the results of a tool search on our API, on our [search page](/search) and in our MCP connector. It may also show on our homepage and on our marketplace pages, in its own box apart from the listings. [About ads](/sponsored) lists every ad while it runs.";
/** What a seller sees of its ad's results. */
export const AD_GUIDE_COUNTS = `It counts the times the ad was shown and the times its link was opened, by day and by place: the search page, the homepage, the marketplace pages, the API and the MCP connector. It also says whether browsers, known robots or other programs opened the link, and gives an open rate from ${OPEN_RATE_MIN_SHOWN} showings. On a page people read, shown means we sent the page to a browser with the ad on it, not that somebody saw it. We count opens from the list of running ads, but not showings there. One address adds at most a few opens an hour. Our own tests are left out.

When the ad has run its full time we email you these counts once. Where our public seller boards cover your address, the report also says how many payments it received in about the days of the ad and in the 7 days before. Those payments are from anyone, and are not proof that the ad caused them.

An agent can also call your address straight from the ad, and we cannot see those calls. We never tell you who saw the ad or what they searched for.`;

/** The example's requests and answers, with stand-ins for what is random. */
export const AD_GUIDE_EXAMPLE = Object.freeze({
  host: "api.example.com",
  id: "ad_0123456789ab", token: "YOUR-43-CHARACTER-TOKEN", record: "agent402-site-verification=0123456789abcdef0123456789abcdef",
  order: { url: "https://api.example.com/v1/quote", method: "POST", name: "Parcel Quotes", text: "Shipping quotes for a parcel from several carriers, by size, weight and postal code.", legalName: "Parcel Quotes, Inc.", country: "US", email: "ads@example.com", agree: true },
});
const E = AD_GUIDE_EXAMPLE, key = `${E.id}.${E.token}`;
/** The answers as the API gives them: 201 to the order, 422 to a checkout whose record is not up, 200 to one that passes. */
export const adGuideAnswers = (baseUrl) => ({
  order: { id: E.id, key, privatePage: `${baseUrl}/sell/manage#${key}`, proof: { host: E.host, record: E.record, path: OWNER_PROOF_PATH, document: { adProof: E.record } }, board: { taken: 0, max: sellerAdsMax(), full: false, opensAt: null }, next: 'publish the record, then POST {"key"} to /api/seller-ads/checkout; keep the key private' },
  failed: { error: `the ad did not pass every check. ${NOT_CHARGED}`, failures: [{ check: "site", reason: `we could not read the record on ${E.host}: publish it as a DNS TXT record on that host name, or serve it at ${OWNER_PROOF_PATH}` }] },
  passed: { url: "https://checkout.stripe.com/c/pay/...", ...(sellerAdsUsdc() ? { payWith: ["card"] } : {}) },
});
const json = (o) => `\`\`\`json\n${JSON.stringify(o, null, 2)}\n\`\`\``;
const curl = (baseUrl, path, body) => `\`\`\`bash\ncurl -s ${baseUrl}${path} \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(body)}'\n\`\`\``;

function md(baseUrl = "") {
  const a = adGuideAnswers(baseUrl), read = sellerAdsReadFirst(), usdc = sellerAdsUsdc();
  return `
An ad puts your own paid API in front of people and agents who look for tools on
Agent402. It costs
${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, paid once${usdc ? "," : ""} ${sellerAdPayPhrase()}. Nothing renews.
[Place an ad](${SELLER_ADS_PATH}).

You do not need an ad to be found. A [free listing](/sell) and its ranking are
the same with or without one.

## Who can buy one

- A business in almost every country. The [order page](${SELLER_ADS_PATH}#sa-closed) names
  the few we don't sell ads to.
- Some countries' tax laws make us ask for your business's tax number. The order
  page says if yours does. In the EU and the UK, a business without a VAT number
  can give its registration number instead.
- You run a paid address on your own site: an unpaid call to it answers 402
  with an x402 price that a standard client can pay.
- Your service is none of the kinds the [advertising
  terms](${ADVERTISING_TERMS_PATH}#outside-services) refuse.
- One ad runs per seller at a time, and at most ${sellerAdsMax()} run at once. If every
  place is taken, the order page says when the next one opens, if we know.

## Where it shows, and what it never does

${AD_GUIDE_WHERE}
It is labeled Ad. An answer or one of those pages carries one ad at most, and ads
take turns.

An ad never changes a result, a listing, a ranking or what our router buys. After
a search it is not shown when our search has no good result, and it is never shown
to a caller that turned ads off. We
promise no number of showings, clicks or sales.

## Write words that match searches

Your ad says what the service does in ${AD_TEXT_MIN} to ${AD_TEXT_MAX} characters. Its name is at
most ${AD_NAME_MAX} characters. Searches are matched on the name, that text and the path
of your address. On a marketplace page, the page's own search or category is
matched the same way; a directory search that lists no service shows no ad. The page of a chain shows the ad only when your address takes
payment on that chain. The homepage shows running ads in turn.

An ad matches a search when it holds the rarest word of the search and more than
half of its meaningful words. So:

- Use the words a buyer types: "shipping quote for a parcel", not "logistics
  platform".
- Name the input, the output and the subject. A word you leave out cannot match.
- Give it one job. An ad for one address does better with exact words than with
  broad ones.
- Write plain statements in Latin letters: no web address, no instruction to the
  reader, no comparison with others ("best", "faster than"), no claim that we
  recommend you. ${read ? "Words that may be a problem are named on your private page\n  before you pay. You can go on as written: a person reads every ad and decides." : "A refusal names the words to change."}

To see what agents ask for, the [agent demand radar](/tools/demand-radar) is a
paid tool that ranks the searches here that found nothing. Try your own words on
the [search page](/search) too: if our search has no good result for them, no ad
shows after that search.

## Place the order

1. **Fill in the form** at [${SELLER_ADS_PATH}](${SELLER_ADS_PATH}). You get a private link. Keep it:
   it is the only way back until our email arrives. It shows the ad as it will
   look, and you can change the words there until you pay. An order you do not pay
   for is deleted after ${SELLER_AD_DRAFT_KEEP_DAYS} days.
   You can give a page for people, on the same domain. People who open the ad go
   there, and agents go to your address.
2. **Publish the record** your private page shows. It proves the site is yours.
   Do one of these two.

   As a DNS TXT record on the host name of your address:

   \`\`\`text
   ${E.host}.  300  IN  TXT  "${E.record}"
   \`\`\`

   Or as a JSON file at \`https://${E.host}${OWNER_PROOF_PATH}\`:

   \`\`\`json
   ${JSON.stringify({ adProof: E.record })}
   \`\`\`

   If you already serve that file, add the field to it.
3. **Press the button** on your private page. We read the record, call your
   address without paying, and screen the names${read ? " and the payment\n   addresses" : ", the words and the payment\n   addresses"}. You pay only after every check passes.
4. **Pay** on the ${usdc ? "payment" : "card"} page that opens when every check has passed and a place is
   free. ${usdc ? "A" : "The"} card must be billed in the country of your business.
${read ? `5. **We read the ad** before it starts, normally within one business day. It keeps
   its place and its days have not begun.
6. **It starts** once we approve it, and we write to you. Its ${SELLER_AD_DAYS} days count from
   that moment.` : `5. **It starts** when your payment is confirmed. Its ${SELLER_AD_DAYS} days count from then.`}

## When a check fails

Each line is what you read, then what to do.

- **We could not read the record.** Check that it is on the exact host name of your address, not on the main domain. A new DNS record can take a while to be seen.
- **Your endpoint did not answer an unpaid call in time.** Make sure it is up, public and quick to answer.
- **It answered another status than 402.** An unpaid call must answer 402 before you check the input. For a POST we send \`{}\`.
- **No x402 payment offer, or no dollar price, that we could read.** Send the offer in the \`payment-required\` header or in the JSON body, with an amount.
- **The wrong token domain.** Set the \`name\` the message gives in that offer's \`extra\`.
- **A standard client cannot pay any offer.** Add an ordinary \`exact\` offer on a chain x402 clients pay on.
- **Too many payment offers.** Keep at most ${AD_ACCEPTS_MAX}.
${read ? "" : "- **This kind of service can't be advertised.** Our terms do not accept it, and other words do not change that.\n"}${read ? "- **Words that may be a problem.** They do not stop your order. Your private page names them and says why. A person reads every ad after it is paid for, and may decline it for its words." : "- **Words that can't run.** The message names them. Change them on your private page and press the button again."}
- **Your page for people did not open.** It must answer 200 with a web page. On another host name than your address, it must publish the same record.
- **Our sanctions list is not loaded.** Nothing is wrong with your order. Try again in a few minutes.
- **This ad can't be sold online.** Write to us. A person looks at it.

You can press the button again after a fix.

## After you pay

Your private page says whether the ad waits, runs or has ended.
${AD_GUIDE_COUNTS}

We check your address again each day. While it fails that check the ad is not
shown, and its time still runs.

## Refunds

${read ? `If we decline the ad, or have not read it within ${SELLER_AD_REVIEW_MAX_DAYS} days, it does not run and you
get your whole payment back. ${SELLER_AD_SCREEN_WAIT} ${sellerAdSendLine()}

When we decline an ad we give the reason:

${Object.values(SELLER_AD_DECLINE_REASONS).map((r) => `- ${r}`).join("\n")}

` : ""}If we end a running ad and you broke no term, we refund the unused days, with the
day in progress counted as unused. While we pause an ad its time stops, for at
most ${SELLER_AD_PAUSE_MAX_DAYS} days. ${SELLER_AD_REFUND_LINE}${usdc ? ` ${SELLER_AD_USDC_REFUND_LINE}` : ""}

Nothing is refunded if you broke the terms.
${SELLER_AD_END_EARLY}
The [advertising terms](${ADVERTISING_TERMS_PATH}#outside-services) are the full rules.

## Order by API

An agent can do every step but the payment. \`GET /api/seller-ads\` says the price,
the terms and whether a place is free.
${usdc ? `\n${SELLER_AD_USDC_WHERE} \`payWith\` in the checkout's answer names what it takes.\n` : ""}
First, the order:

${curl(baseUrl, "/api/seller-ads", E.order)}

It answers 201:

${json(a.order)}

Send \`agree: true\` only for a business that accepts the advertising terms. Keep
\`key\` private: it opens the order.

Then, with the record published, ask for the checks:

${curl(baseUrl, "/api/seller-ads/checkout", { key })}

A check that fails answers 422 and says what to fix:

${json(a.failed)}

When all pass it answers 200 with the ${usdc ? "payment" : "card"} page, where a person pays:

${json(a.passed)}

Until it is paid, \`POST /api/seller-ads/edit\` with the \`key\` changes \`name\`, \`text\`
or \`page\`.

To read the ad as it will look, its state and its counts:

${curl(baseUrl, "/api/seller-ads/status", { key })}
`;
}

export const AD_GUIDE = Object.freeze({
  slug: AD_GUIDE_PATH.replace("/guides/", ""),
  shown: () => sellerAdsForSale(),
  metaDescription: `How to advertise a paid x402 API on Agent402: ${SELLER_AD_PRICE} for ${SELLER_AD_DAYS} days, who can buy, the checks, words that match, refunds and the API route.`,
  title: "Advertise your x402 API on Agent402",
  description: "How to place one labeled ad for your own paid API: who can buy it, what it costs, where it shows, how to pass each check, and how an agent orders it.",
  md,
});
