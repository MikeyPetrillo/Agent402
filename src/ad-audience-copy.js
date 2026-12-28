// The words around the counts of src/ad-audience.js, for the order page and
// GET /api/seller-ads. No imports, so a page module can read them.

export const AUDIENCE_DAYS = 30;
/** The fewest whole days of counted searches the figure is given for. */
export const SEARCH_DAYS_MIN = 7;
/** Searches counted from one address in an hour, so one script that repeats itself does not read as a crowd. */
export const SEARCHES_PER_ADDRESS_HOUR = 60;

/** Page views counted from one address in an hour. */
export const VIEWS_PER_ADDRESS_HOUR = 120;

/** The /privacy sentence on the daily number of page views (src/page-views.js), printed while they are counted. */
export const PAGE_VIEW_COUNT_PRIVACY = "As it relays a page view, our server may also add one to that day's total, which holds only the number.";

/** What each figure holds and leaves out, in the words both surfaces use. */
export const AUDIENCE_TEXT = Object.freeze({
  scope: "These are totals for this whole site, not for one ad, and we promise no ad reaches them. Programs and AI agents are counted, and so are outside services that pay to test tools. After a search, an ad shows only when the search matches its words, so it is shown for a part of the searches here, and that part can be small or none.",
  pageViews: { is: "Page views", includes: "Pages opened in a browser, not people: one person can open many. Some of our own visits may be among them.", leavesOut: `Left out: robots and automated browsers we can recognize, our own tests where we can tell, owner and private pages, visitors whose choice or browser keeps our page counter from loading, and views past ${VIEWS_PER_ADDRESS_HOUR} an hour from one address.` },
  // The starting figure (AD_PAGE_VIEWS), while it is valid and our own daily count does not cover the whole window.
  pageViewsStarting: { is: "Page views", includes: "Pages opened in a browser, not people: one person can open many. Some of our own visits and some automated browsers may be among them. This figure comes from our website analytics and was entered by hand.", leavesOut: "Left out: visitors whose choice or browser keeps our analytics from loading." },
  paidCalls: { is: "Paid tool calls from outside buyers", includes: "Every paid call, so one buyer can account for many.", leavesOut: "Left out: our own calls and tests, free calls, and what is bought on a card page, such as reports, subscriptions, credit packs and ads." },
  payingWallets: { is: "Different wallets that paid for those calls", includes: "One buyer can use more than one wallet.", leavesOut: "Left out: our own wallets, and calls whose payment shows us no wallet, such as those paid with prepaid credits." },
  toolSearches: { is: "Tool searches", includes: "On our search API, our search page and our MCP connector.", leavesOut: `Left out: our own tests and checks, crawlers and scanners that say what they are, repeats that a cache in front of us answered, and searches past ${SEARCHES_PER_ADDRESS_HOUR} an hour from one address.` },
});
export const AUDIENCE_FIGURES = Object.freeze(["pageViews", "toolSearches", "paidCalls", "payingWallets"]);

const textOf = (k, f) => AUDIENCE_TEXT[k === "pageViews" && f.source === "analytics" ? "pageViewsStarting" : k];

/** The `audience` field of GET /api/seller-ads, or undefined while no figure is held. */
export function audienceField(figures) {
  const held = AUDIENCE_FIGURES.filter((k) => figures?.[k]);
  if (!held.length) return undefined;
  return { note: AUDIENCE_TEXT.scope, dayBoundary: "UTC", ...Object.fromEntries(held.map((k) => [k, { ...figures[k], what: textOf(k, figures[k]).is, includes: textOf(k, figures[k]).includes, leavesOut: textOf(k, figures[k]).leavesOut }])) };
}

/** The order page's section, or "" while no figure is held. */
export function audienceSection(figures) {
  const held = AUDIENCE_FIGURES.filter((k) => figures?.[k]);
  if (!held.length) return "";
  const li = (k) => {
    const f = figures[k], t = textOf(k, f);
    return `  <li data-audience="${k}"><b>${t.is}: ${f.count.toLocaleString("en-US")}</b> in the ${f.days} full days from ${f.from} to ${f.to} (UTC). ${t.includes} ${t.leavesOut}${f.readAt ? ` Read ${f.readAt.slice(0, 10)} ${f.readAt.slice(11, 16)} UTC.` : ""}</li>`;
  };
  return `<h2>How much this site is used</h2>
<p>${AUDIENCE_TEXT.scope}</p>
<ul>
${held.map(li).join("\n")}
</ul>
`;
}
