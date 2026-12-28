// What /privacy says about request text in the paid demand report
// (src/demand-radar.js), at its demand board item: approved wording, so a
// change here is a change to a legal page (scripts/test-legal-dates.js). It
// is printed once DEMAND_TEXT_SHOWN_SINCE holds a date (src/demand-notices.js),
// and the report shows no request text before that moment; until then the item
// keeps the earlier promise alone. `since` is the date in words, UTC.
export const demandBoardNotice = ({ since, staleDays, help }) => `<b>Until then, the wording of a request sent on or after ${since} can appear in a paid report about what agents ask for.</b>
    The report never shows your context or the code. An automatic check looks for personal details, links, wallet addresses and codes, and we leave out any wording where it finds them. We also read each wording before it is shown. Both can miss something, so please leave personal or confidential details out of a request.
    A request sent before ${since} is only counted in the report, under a topic in our own words, with dates and how many callers asked, and its entry still leaves the board after ${staleDays} days without a repeat.
    To have wording taken out of the report, email <a href="mailto:${help}">${help}</a> with the wording. You don't need to say who you are. We can't take back a copy a buyer already has;`;
