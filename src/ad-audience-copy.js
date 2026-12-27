// The words around the counts of src/ad-audience.js, for the order page and
// GET /api/seller-ads. No imports, so a page module can read them.

export const AUDIENCE_DAYS = 30;
/** The fewest whole days of counted searches the figure is given for. */
export const SEARCH_DAYS_MIN = 7;
/** Searches counted from one address in an hour, so one script that repeats itself does not read as a crowd. */
export const SEARCHES_PER_ADDRESS_HOUR = 60;

/** What each figure holds and leaves out, in the words both surfaces use. */
export const AUDIENCE_TEXT = Object.freeze({
  scope: "These are totals for this whole site, not for one ad, and we promise no ad reaches them. Programs and AI agents are counted, and so are outside services that pay to test tools. After a search, an ad shows only when the search matches its words, so it is shown for a part of the searches here, and that part can be small or none.",
  paidCalls: { is: "Paid tool calls from outside buyers", includes: "Every paid call, so one buyer can account for many.", leavesOut: "Left out: our own calls and tests, free calls, and what is bought on a card page, such as reports, subscriptions, credit packs and ads." },
  payingWallets: { is: "Different wallets that paid for those calls", includes: "One buyer can use more than one wallet.", leavesOut: "Left out: our own wallets, and calls whose payment shows us no wallet, such as those paid with prepaid credits." },
  toolSearches: { is: "Tool searches", includes: "On our search API, our search page and our MCP connector.", leavesOut: `Left out: our own tests and checks, crawlers and scanners that say what they are, repeats that a cache in front of us answered, and searches past ${SEARCHES_PER_ADDRESS_HOUR} an hour from one address.` },
});
export const AUDIENCE_FIGURES = Object.freeze(["toolSearches", "paidCalls", "payingWallets"]);

/** The `audience` field of GET /api/seller-ads, or undefined while no figure is held. */
export function audienceField(figures) {
  const held = AUDIENCE_FIGURES.filter((k) => figures?.[k]);
  if (!held.length) return undefined;
  return { note: AUDIENCE_TEXT.scope, dayBoundary: "UTC", ...Object.fromEntries(held.map((k) => [k, { ...figures[k], what: AUDIENCE_TEXT[k].is, includes: AUDIENCE_TEXT[k].includes, leavesOut: AUDIENCE_TEXT[k].leavesOut }])) };
}

/** The order page's section, or "" while no figure is held. */
export function audienceSection(figures) {
  const held = AUDIENCE_FIGURES.filter((k) => figures?.[k]);
  if (!held.length) return "";
  const li = (k) => {
    const f = figures[k], t = AUDIENCE_TEXT[k];
    return `  <li data-audience="${k}"><b>${t.is}: ${f.count.toLocaleString("en-US")}</b> in the ${f.days} full days from ${f.from} to ${f.to} (UTC). ${t.includes} ${t.leavesOut} Read ${f.readAt.slice(0, 10)} ${f.readAt.slice(11, 16)} UTC.</li>`;
  };
  return `<h2>Searches and paid calls on this site</h2>
<p>${AUDIENCE_TEXT.scope}</p>
<ul>
${held.map(li).join("\n")}
</ul>
`;
}
