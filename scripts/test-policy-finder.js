#!/usr/bin/env node
// policy-finder (src/tools/policy-finder-kit.js, src/tools/policy-finder-text.js),
// offline: every network read is a stub (the deps seam), the pages are
// hand-written fixtures on a made-up host, and the HTML text comes from the
// real worker op.
//   1. dates: every shape the text, metadata and URL give, ranges with a
//      year-less start, and a notice whose year is the page's own;
//   2. discovery: links and sitemap ranked, one registrable domain (allowHosts
//      adds a host), login and noise links skipped, duplicates read once;
//   3. as of a date: a covering window wins, a later clause is upcoming, a
//      2025 PDF is superseded, two current pages that disagree are a conflict
//      with both quotes, a dated notice is current then superseded;
//   4. per-field state: posted, not_posted (every page read) and
//      not_on_pages_read (a page not reached), and notReached reasons;
//   5. money: the quote is the pages it may read; upto and credits settle
//      pages read; an exact payment is refused before any read; no page read
//      is an error;
//   6. the catalog entry: wallet-only, robots-gated, listed where upto is
//      offered or on a free-mode server.
//   8. a retail site, a subscription site, and an old dated policy PDF kept
//      online beside a newer page (superseded, with controls), plus lodging
//      sentences read from real sites.
//
//   node scripts/test-policy-finder.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { oursMs } from "./lib/ours-clock.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

const T = await import("../src/tools/policy-finder-text.js");
const K = await import("../src/tools/policy-finder-kit.js");
const { UPTO_MCP_MIN_VERSION } = await import("../src/tools/room-types-multi.js");
const { runAsRouteCall } = await import("../src/not-charged.js");
const { applyActualCharge } = await import("../src/actual-charge.js");
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
const { ROBOTS_GATED_SLUGS } = await import("../src/tools/robots-gate.js");

// ---- 1. dates -----------------------------------------------------------------
{
  const ds = T.datesIn("Updated January 5, 2026; also 2026-02-03, 3/4/2026, 7 March 2026 and June 2026.");
  ok(ds.map((d) => `${d.y}-${d.m}-${d.d}`).join(",") === "2026-1-5,2026-2-3,2026-3-4,2026-3-7,2026-6-1", `five date shapes read (${ds.map((d) => `${d.y}-${d.m}-${d.d}`).join(",")})`);
  ok(T.datesIn("February 30, 2026").length === 0, "an impossible day is no date");
  const r = T.rangesIn("Repairs run Nov 30 – Dec 31, 2026 on the balconies.");
  ok(r.length === 1 && r[0].from === "2026-11-30" && r[0].to === "2026-12-31", `a range whose start names no year takes the end's (${JSON.stringify(r)})`);
  ok(T.rangesIn("Closed Dec 20, 2026 - Jan 3, 2027.")[0]?.to === "2027-01-03" && T.rangesIn("Open Dec 1-15, 2026.")[0]?.to === "2026-12-15", "ranges across a year and within one month");
  ok(T.clauseWindow("Effective January 1, 2027, the resort fee rises to $25.")?.from === "2027-01-01", "an effective clause opens a window");
  const td = T.textDates(["Last updated: November 24, 2026", "Effective January 1, 2027, the fee rises to $25."]);
  ok(td.updated === "2026-11-24" && td.effective === null, `a page's effective date is never read from a clause that carries an amount (${JSON.stringify(td)})`);
  const sc = T.scopeOf("https://x.example/docs/2025-policies.pdf", "");
  ok(sc.from === "2025-01-01" && sc.to === "2025-12-31", `a year in the URL scopes the page to that year (${JSON.stringify(sc)})`);
  const w = T.scopeOf("https://x.example/rates", "Winter 2026 rates");
  ok(w.season === "winter" && w.from === "2026-12-01" && w.to === "2027-02-28", `a season in the title scopes it to the season (${JSON.stringify(w)})`);
  ok(T.scopeOf("https://x.example/policies/", "Policies") === null, "control: no year, no scope");
  ok(T.dayOf("D:20250314120000Z") === "2025-03-14" && T.dayOf("Tue, 24 Nov 2026 10:00:00 GMT") === "2026-11-24", "PDF and HTTP dates read as days");
  ok(T.nearestYear(11, 30, "2026-12-11") === "2026-11-30" && T.nearestYear(1, 2, "2026-12-11") === "2027-01-02", "a year-less date takes the year nearest the page's date");
  let e = null; try { T.asOfInput("2026-13-01"); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && T.asOfInput(undefined, new Date("2026-12-10T05:00:00Z")) === "2026-12-10", "asOf: a bad date is the caller's 400, none is today");
}

// ---- fields on fixed sentences ---------------------------------------------------
{
  const f = (fields, sentences) => T.fieldsOnPage(sentences, "https://x.example/p", fields).map((c) => `${c.field}=${JSON.stringify(c.value)}`);
  ok(f(["checkIn", "checkOut"], ["Check-in after 4 pm, check-out before 11 am."]).join(" ") === 'checkIn={"time":"4:00 pm"} checkOut={"time":"11:00 am"}', "check-in and check-out each take the time after their own words");
  ok(f(["minimumAge"], ["For each additional person over 16 years of age, there is a $10 surcharge.", "Check-In Age: 21* (25 for Penthouse)"]).join(" ") === 'minimumAge={"age":21}', "a surcharge age is not the minimum; Check-In Age is");
  ok(f(["resortFee"], ["A resort fee of $20 + tax applies and includes parking."])[0] === 'resortFee={"amount":"$20","amountState":"posted","covers":"parking","includesParking":true}', "resort fee amount, cover and parking");
  ok(f(["resortFee"], ["A resort fee is charged at check-in."])[0] === 'resortFee={"amount":null,"amountState":"not_posted","includesParking":null}', "a resort fee with no amount: charged, amountState not_posted");
  ok(f(["housekeepingFee"], ["Daily Housekeeping Fee: $15.95 to $39.95"])[0] === 'housekeepingFee={"amount":"$15.95-$39.95"}', "a money range");
  ok(f(["localResidents"], ["We do not authorize reservations to residents who reside in three counties."])[0] === 'localResidents={"accepted":false}', "local residents refused");
  ok(f(["pets"], ["Pets are welcome for $15 per night plus a $50 cleaning fee."])[0] === 'pets={"allowed":true,"fees":["$15","$50"]}', "pets allowed with fees");
  ok(f(["taxes"], ["Rates are subject to a 13% lodging tax."])[0] === 'taxes={"rate":"13%"}', "a tax rate");
  // "do not sell ... data" in its common wordings, and a privacy address given for access or erasure requests.
  for (const t of ["We do not sell customer data.", "Agent402 never rents or sells the data it keeps.", "We will not sell your information to anyone."]) ok(f(["dataSale"], [t])[0] === 'dataSale={"sold":false}', `data sale read from "${t}"`);
  ok(f(["dataSale"], ["We sell gift cards and tickets."]).length === 0, "control: selling goods says nothing of data");
  // Read by clause: a negation never reaches past an exception word, a sale in
  // the exception of a negated share is a sale, a negated sale with an exception says so.
  const sale = [
    ["We do not share your data, except that we sell it to advertisers.", '{"sold":true}'],
    ["We do not share personal data except when we sell it to partners.", '{"sold":true}'],
    ["We share your personal data with partners, except that we do not sell it.", '{"sold":false}'],
    ["We do not sell your personal data, except to our affiliates.", '{"sold":false,"withExceptions":true}'],
    ["We do not sell or share your personal information unless required by law.", '{"sold":false,"withExceptions":true}'],
    ["We share and sell your personal information to advertising partners.", '{"sold":true}'],
    ["We may sell your personal data to third parties.", '{"sold":true}'],
    ["Your personal data may be sold to partners.", '{"sold":true}'],
    ["Your data is never sold.", '{"sold":false}'],
    ["We sell products, but we never sell your data.", '{"sold":false}'],
    ["We do not share or sell your data.", '{"sold":false}'],
  ];
  for (const [t, want] of sale) ok(f(["dataSale"], [t])[0] === `dataSale=${want}`, `data sale read by clause from "${t}" (${f(["dataSale"], [t])[0] || "none"})`);
  for (const t of ["We sell data plans and phones.", "We do not share your data except with vendors."]) ok(f(["dataSale"], [t]).length === 0, `control: "${t}" says nothing of a data sale`);
  for (const t of ["Send access or deletion requests to data@example.com.", "To request erasure of your data, email help@example.com.", "You can ask for access, correction or erasure at help@example.com."]) ok(f(["privacyContact"], [t])[0] === `privacyContact=${JSON.stringify({ email: /\S+@\S+\.com/.exec(t)[0] })}`, `a privacy contact read from "${t}"`);
  ok(f(["privacyContact"], ["Questions about your order? Email orders@example.com."]).length === 0, "control: an order address is no privacy contact");
  const merged = T.sentencesOf("Do you rent to locals?\nYes, with a $150 deposit per room.").sentences[0];
  ok(merged === "Do you rent to locals? Yes, with a $150 deposit per room.", "an FAQ question is read with its answer");
  let e = null; try { T.fieldsForTopics(["hovercraft"]); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && T.fieldsForTopics("lodging").fields.includes("resortFee") && T.fieldsForTopics(undefined).fields.join() === T.COMMON_FIELDS.join(), "topics: a pack, the common default, and an unknown topic refused 400");
}

// ---- 2-4. the run, on a stub site -------------------------------------------------
const H = "https://www.resort.example";
const html = (title, body, head = "") => `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`;
const SITE = {
  [`${H}/`]: html("Home", `<nav><a href="/policies/">Policies</a> <a href="/faq">FAQ</a> <a href="/terms/">Terms</a> <a href="/docs/2025-policies.pdf">2025 policies (PDF)</a>
    <a href="/login">Sign in</a> <a href="https://other.example/policies/">Elsewhere</a> <a href="https://book.engine.example/policies">Booking policies</a> <a href="/rooms/">Rooms</a> <a href="/help/faq-old">Old FAQ</a></nav><p>Welcome.</p>`),
  [`${H}/policies/`]: html("Resort Policies", `<h1>Policies</h1><p>Last updated: November 24, 2026</p><p>Check-in after 4 pm, check-out before 11 am.</p>
    <p>A resort fee of $20 per night applies and includes parking.</p><p>Effective January 1, 2027, the resort fee rises to $25 per night.</p>
    <p>Guests must be 21 years or older.</p><h2>Balcony repairs</h2><p>Beginning Monday November 30th, we will repair balconies.</p><p>The work continues through December 31st.</p>`,
    `<script type="application/ld+json">{"@type":"WebPage","dateModified":"2026-11-24T10:00:00Z","datePublished":"2021-08-21"}</script>`),
  [`${H}/faq/`]: html("FAQ", `<h1>FAQ</h1><p>How much is the resort fee?</p><p>The resort fee is $15 per night.</p><p>Is there a late check-out fee? Ask the desk.</p>`),
  [`${H}/docs/2025-policies.pdf`]: "%PDF-1.4 fixture",
  [`${H}/rooms/`]: html("Rooms", "<p>Oceanfront rooms.</p>"),
  "https://book.engine.example/policies": html("Booking policies", "<p>Cancel 72 hours before arrival for a full refund.</p>"),
};
const SITEMAP = `<?xml version="1.0"?><urlset><url><loc>${H}/policies/</loc><lastmod>2026-11-24</lastmod></url><url><loc>${H}/faq/</loc><lastmod>2026-10-01</lastmod></url><url><loc>${H}/blog/a-long/post/path/</loc></url></urlset>`;
const reads = [];
let robotsDeny = new Set([`${H}/terms/`]);
let blocked = new Set();
const deps = {
  robots: async (u) => { if (robotsDeny.has(u) || robotsDeny.has("*")) throw Object.assign(new Error("robots"), { statusCode: 403, robotsDisallowed: true }); },
  fetch: async (u) => {
    reads.push(u);
    fakeNow += fetchCostMs;
    if (u.endsWith("/sitemap.xml")) return { finalUrl: u, buffer: Buffer.from(SITEMAP), contentType: "application/xml" };
    if (blocked.has(u)) throw Object.assign(new Error("refused"), { statusCode: 422, upstreamStatus: 403 });
    const key = u === `${H}/faq` || u === `${H}/help/faq-old` ? `${H}/faq/` : u; // redirects to the FAQ
    if (!(key in SITE)) throw Object.assign(new Error("missing"), { statusCode: 422, upstreamStatus: 404 });
    const pdf = key.endsWith(".pdf");
    return { finalUrl: key, buffer: Buffer.from(SITE[key]), contentType: pdf ? "application/pdf" : "text/html", validators: { lastModified: pdf ? "Wed, 15 Jan 2025 10:00:00 GMT" : null } };
  },
  visibleText: K.realDeps.visibleText,
  pdfText: async () => ({ text: "2025 Policies\nA resort fee of $10 per night applies.\nCheck-in after 3 pm.", info: { title: "2025 Policies", creationDate: "D:20250110000000Z" }, modDate: "D:20250301000000Z" }),
  render: async (u, { signal }) => {
    renders.push(u);
    if (renderDelayMs) await new Promise((res, rej) => { const t = setTimeout(res, renderDelayMs); signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { statusCode: 504 })); }); });
    return { markdown: "# Pet policy\n\nPets are welcome for $25 per night.\n\n**Check-in** after 3 pm." };
  },
  politeTurn: async () => {},
};
const today = new Date("2026-12-10T12:00:00Z");
const renders = [];
// A clock the stub fetch moves: each page read spends fetchCostMs of the run's budget.
let fakeNow = 0, fetchCostMs = 0;
const fakeClock = () => fakeNow;
let renderDelayMs = 0;
const RENDER = 0.003;
const run = (input, req = null, opts = {}) => runAsRouteCall(() => K.runPolicyFinder(input, req, { deps, today, renderUsd: RENDER, ...opts }));

{
  reads.length = 0;
  const out = await run({ url: `${H}/`, topics: "lodging", asOf: "2026-12-10" });
  const byUrl = Object.fromEntries(out.pagesFound.map((p) => [p.url, p]));
  ok(!reads.some((u) => /other\.example|\/login|book\.engine/.test(u)), `discovery stays on the site: no other domain, no sign-in, no unlisted booking host (${reads.join(" ")})`);
  ok(reads.filter((u) => /\/faq\/?$/.test(u)).length === 1, "a link and a sitemap entry for one page are one read");
  ok(out.pagesFound.filter((p) => p.url === `${H}/faq/`).length === 1 && out.summary.duplicatesNotCharged === 1 && out.pricing.pagesRead === out.pagesFound.length, `a second address that lands on a page already read is not a second page, and is not charged (${JSON.stringify(out.summary)})`);
  ok(out.notReached.some((n) => n.url === `${H}/terms/` && n.reason === "robots_disallowed"), `robots.txt refusal is in notReached (${JSON.stringify(out.notReached)})`);
  const pol = byUrl[`${H}/policies/`];
  ok(pol?.kind === "policies" && pol.status === "current" && pol.dates.updated === "2026-11-24" && pol.dates.modified === "2026-11-24" && pol.dates.published === "2021-08-21" && pol.dates.lastmod === "2026-11-24", `the policies page with every date signal (${JSON.stringify(pol)})`);
  const pdf = byUrl[`${H}/docs/2025-policies.pdf`];
  ok(pdf?.kind === "pdf" && pdf.status === "superseded" && pdf.dates.pdfCreated === "2025-01-10" && pdf.dates.httpLastModified === "2025-01-15" && pdf.dates.inUrl?.years?.[0] === 2025, `the 2025 PDF is dated and superseded (${JSON.stringify(pdf)})`);
  ok(byUrl[`${H}/faq/`]?.kind === "faq" && byUrl[`${H}/faq/`].status === "current", "the FAQ is current");
  ok(out.current.resortFee.conflict === true && out.conflicts.some((c) => c.field === "resortFee" && c.values.map((v) => v.value.amount).sort().join() === "$15,$20"), `the FAQ's $15 and the policies' $20 are a conflict with both quotes (${JSON.stringify(out.current.resortFee)})`);
  ok(!JSON.stringify(out.current).includes("$10") && out.superseded.some((s) => s.field === "resortFee" && s.value.amount === "$10"), "the superseded PDF's $10 is never current and is listed as superseded");
  ok(out.upcoming.some((u) => u.field === "resortFee" && u.value.amount === "$25" && u.effectiveFrom === "2027-01-01" && /rises to \$25/.test(u.quote)), `the 2027 rise is upcoming with its quote (${JSON.stringify(out.upcoming)})`);
  ok(out.current.checkIn.value.time === "4:00 pm" && out.current.checkIn.state === "posted" && out.current.checkIn.url === `${H}/policies/` && /Check-in after 4 pm/.test(out.current.checkIn.quote), "check-in posted with its quote and URL; the PDF's 3 pm is superseded");
  ok(out.current.lateCheckoutFee.state === "not_on_pages_read", `with a page not reached a missing field is not_on_pages_read (${out.current.lateCheckoutFee.state})`);
  const n = out.notices.find((x) => /balconies/.test(x.quote));
  ok(n?.effectiveFrom === "2026-11-30" && n.effectiveTo === "2026-12-31" && n.status === "current", `the balcony notice is current on Dec 10 (${JSON.stringify(n)})`);
  ok(out.pricing.pagesRead === out.pagesFound.length && out.summary.pagesRead === out.pagesFound.length && out.method === "deterministic" && out.untrustedContent === true, "pages read are counted, the method is named, the content is marked untrusted");

  const later = await run({ url: `${H}/`, topics: "lodging", asOf: "2027-01-15" });
  ok(later.notices.find((x) => /balconies/.test(x.quote))?.status === "superseded", "the same notice is superseded on Jan 15, 2027");
  ok(later.current.resortFee.value?.amount === "$25" && !later.current.resortFee.conflict && later.current.resortFee.effectiveFrom === "2027-01-01", `on Jan 15, 2027 the $25 clause covers the date and wins (${JSON.stringify(later.current.resortFee)})`);
  const changed = await run({ url: `${H}/`, topics: "lodging", asOf: "2027-01-15", previous: { resortFee: { value: { amount: "$20" } }, checkIn: out.current.checkIn } });
  ok(changed.changes.length === 1 && changed.changes[0].field === "resortFee" && changed.changes[0].to.amount === "$25", `previous: changes[] names the field that moved, not the one that stayed (${JSON.stringify(changed.changes)})`);
}

// Every page read: a field not stated is not_posted; the booking host is read only when allowed.
{
  robotsDeny = new Set();
  reads.length = 0;
  const out = await run({ url: `${H}/`, pages: [`${H}/policies/`, `${H}/faq/`, "https://book.engine.example/policies"], allowHosts: ["book.engine.example"], topics: ["cancellation", "checkin", "fees"] });
  ok(reads.some((u) => u === "https://book.engine.example/policies") && out.notReached.length === 0, "allowHosts lets the booking host be read");
  ok(out.current.cancellation.value?.window === "72 hours", `cancellation read from the booking host (${JSON.stringify(out.current.cancellation)})`);
  const all = await run({ url: `${H}/`, pages: [`${H}/policies/`], topics: ["lodging"] });
  ok(all.current.lateCheckoutFee.state === "not_posted" && all.current.smokingFee.state === "not_posted", "every page read and a policy page among them: a missing field is not_posted");
  let e = null; try { await run({ url: `${H}/`, pages: ["https://other.example/policies/"] }); } catch (x) { e = x; }
  ok(e?.statusCode === 400 && /not on resort\.example/.test(e.message), "pages off the site are the caller's 400");
}

// A blocked site: no further page is requested; nothing read is an error.
{
  blocked = new Set([`${H}/policies/`]);
  reads.length = 0;
  const out = await run({ url: `${H}/`, topics: "lodging" }, null);
  ok(out.summary.stoppedBy === "site-blocked" && out.notReached.some((n) => n.reason === "blocked"), `a 403 stops the run's further reads (${JSON.stringify(out.notReached)})`);
  blocked = new Set([`${H}/`]);
  let e = null; try { await run({ url: `${H}/` }); } catch (x) { e = x; }
  ok(e?.statusCode === 422 && Array.isArray(e.notReached) && e.notReached[0].reason === "blocked", `no page read: a 422 naming why (${e?.message})`);
  blocked = new Set();
  robotsDeny = new Set(["*"]);
  e = null; try { await run({ url: `${H}/` }); } catch (x) { e = x; }
  ok(e?.statusCode === 403 && e.robotsDisallowed === true, `robots.txt refuses every page: the gate's own 403 (${e?.statusCode})`);
  robotsDeny = new Set([`${H}/`]);
  const rest = await run({ url: `${H}/` });
  ok(rest.notReached.some((n) => n.url === `${H}/` && n.reason === "robots_disallowed") && rest.pagesFound.length > 0, "control: the start page refused alone, the sitemap's pages are still read");
  robotsDeny = new Set([`${H}/terms/`]);
}

// ---- 8. a retail site, a subscription site and an old dated policy PDF --------------
// Shaped on sentences read from real sites on a local run (2026-12-12): a
// retail returns page, a subscription's terms, a lodging FAQ, and a site that
// keeps a 2024 house-rules PDF online beside a policies page updated in 2026.
{
  const site = (host, pages, pdf = null) => ({
    robots: async () => {}, politeTurn: async () => {}, visibleText: K.realDeps.visibleText, render: async () => ({ markdown: "" }),
    fetch: async (u) => {
      if (u.endsWith("/sitemap.xml") || !(u in pages)) throw Object.assign(new Error("missing"), { statusCode: 422, upstreamStatus: 404 });
      const isPdf = u.endsWith(".pdf");
      return { finalUrl: u, buffer: Buffer.from(pages[u]), contentType: isPdf ? "application/pdf" : "text/html", validators: { lastModified: isPdf ? pdf?.httpLastModified || null : null } };
    },
    pdfText: async () => pdf?.text || { text: "" },
  });
  const go = (deps, input) => runAsRouteCall(() => K.runPolicyFinder(input, null, { deps, today, renderUsd: 0 }));

  // Retail: return window, final sale, return shipping, free shipping over an amount.
  const R = "https://shop.example";
  const retail = await go(site(R, {
    [`${R}/`]: html("Shop", `<a href="/pages/returns">Returns</a>`),
    [`${R}/pages/returns`]: html("Returns & Exchanges", `<p>Our standard return policy is 30 days from delivery.</p><p>Final sale items cannot be returned or exchanged.</p>
      <p>We provide a prepaid return label, so return shipping is free.</p><p>Free ground shipping on orders over $75.</p><p>A 15% restocking fee applies to opened electronics.</p>`),
  }), { url: `${R}/`, topics: "retail", asOf: "2026-12-10" });
  ok(retail.current.returnWindow.value?.window === "30 days" && retail.current.finalSale.state === "posted" && retail.current.returnShipping.value?.paidBy === "merchant", `retail: return window, final sale and who pays return shipping (${JSON.stringify([retail.current.returnWindow.value, retail.current.returnShipping.value])})`);
  ok(JSON.stringify(retail.current.shippingCost.value) === '{"free":true,"over":"$75"}', `retail: "free ground shipping on orders over $75" is free shipping over $75, not a $75 charge (${JSON.stringify(retail.current.shippingCost.value)})`);
  ok(retail.current.restockingFee.value?.amount === "15%" && retail.current.priceMatch.state === "not_posted", `retail: a restocking fee, and price match not posted (${JSON.stringify(retail.current.restockingFee.value)})`);

  // Subscription: auto-renew, notice, refund on cancel, trial; a court's "trial" is no trial.
  const S = "https://box.example";
  const sub = await go(site(S, {
    [`${S}/`]: html("Box", `<a href="/terms">Terms</a>`),
    [`${S}/terms`]: html("Terms of Service", `<p>Last updated: October 2, 2026</p><p>Your subscription will automatically renew each month until you cancel.</p>
      <p>You must cancel at least 5 days before your next delivery to avoid being charged.</p><p>If you cancel, you will receive a prorated refund for any unused weeks.</p>
      <p>New members may start with a 14-day free trial.</p><p>You waive any right to a trial by jury, and disputes go to small claims court.</p>`),
  }), { url: `${S}/`, topics: "subscription", asOf: "2026-12-10" });
  ok(sub.current.autoRenew.value?.autoRenews === true && sub.current.noticePeriod.value?.notice === "5 days" && sub.current.refundOnCancel.value?.refund === "prorated", `subscription: auto-renew, notice and refund on cancel (${JSON.stringify([sub.current.noticePeriod.value, sub.current.refundOnCancel.value])})`);
  ok(sub.current.trial.value?.length === "14 days" && !sub.current.trial.also?.length && !/jury/.test(JSON.stringify(sub.current.trial)), `subscription: the 14-day trial, never the jury trial (${JSON.stringify(sub.current.trial)})`);

  // The old dated policy PDF: effective 2024, never changed since, beside a policies page updated in 2026.
  const I = "https://www.inn.example";
  const old = { text: "House Rules\nEffective January 1, 2024\nCheck-in after 3 pm.\nA resort fee of $10 per night applies.", info: { title: "House Rules", creationDate: "D:20231215000000Z" }, modDate: "D:20240105000000Z" };
  const innPages = {
    [`${I}/`]: html("Home", `<a href="/policies/">Policies</a> <a href="/files/house-rules.pdf">House rules (PDF)</a>`),
    [`${I}/policies/`]: html("Policies", `<p>Last updated: March 1, 2026</p><p>Check-in after 4 pm.</p><p>A resort fee of $20 per night applies.</p>`),
    [`${I}/files/house-rules.pdf`]: "%PDF-1.4 fixture",
  };
  const inn = await go(site(I, innPages, { text: old, httpLastModified: "Mon, 08 Jan 2024 10:00:00 GMT" }), { url: `${I}/`, topics: "lodging", asOf: "2026-12-10" });
  const pdfPage = inn.pagesFound.find((p) => p.url.endsWith(".pdf"));
  ok(pdfPage?.status === "superseded" && pdfPage.dates.effective === "2024-01-01", `the 2024 house-rules PDF, unchanged since, is superseded by the policies page updated in 2026 (${JSON.stringify(pdfPage)})`);
  ok(inn.current.checkIn.value?.time === "4:00 pm" && inn.current.resortFee.value?.amount === "$20" && !inn.conflicts.length && inn.superseded.some((x) => x.field === "resortFee" && x.value.amount === "$10"), `the current page's 4 pm and $20 win; the PDF's $10 is listed superseded (${JSON.stringify([inn.current.checkIn.value, inn.current.resortFee.value])})`);
  // Control: the same PDF modified in 2026 is a version still in force, so it stays current.
  const kept = await go(site(I, innPages, { text: { ...old, modDate: "D:20260601000000Z" }, httpLastModified: "Mon, 01 Jun 2026 10:00:00 GMT" }), { url: `${I}/`, topics: "lodging", asOf: "2026-12-10" });
  ok(kept.pagesFound.find((p) => p.url.endsWith(".pdf"))?.status === "current", "control: an effective-dated PDF modified after the page's update stays current");
  // Control: a page that states no effective day is never superseded by this rule.
  const plain = await go(site(I, { ...innPages, [`${I}/files/house-rules.pdf`]: "%PDF" }, { text: { ...old, text: "House Rules\nCheck-in after 3 pm." } }), { url: `${I}/`, topics: "lodging", asOf: "2026-12-10" });
  ok(plain.pagesFound.find((p) => p.url.endsWith(".pdf"))?.status === "current", "control: an old PDF that states no effective day keeps its status");

  // Lodging, read from a real FAQ: a question read with its answer, a pet rule
  // stated across two sentences, a locals deposit past the cap of one page.
  const f = (fields, sentences) => T.fieldsOnPage(sentences, "https://x.example/p", fields);
  // Refunds: a penalty or a fee kept back is not a refund policy (Crown Reef, a retail returns page).
  for (const t of ["There will be a charge of $250 and eviction with no refund if there is evidence of smoking.", "Paid shipping fees will not be refunded.", "A $100 fine applies, and violations are not refunded.", "The booking fee is non-refundable.", "An owed refund is reviewed within 7 days.", "Refunds are processed within 10 business days."]) ok(!f(["refunds"], [t]).length, `refunds: "${t}" is no refund policy`);
  for (const [t, want] of [["Once registered, there are no refunds for early departure.", '{"rule":"no refund"}'], ["Cancellations 8 days or more before arrival receive a refund within 14 days.", '{"window":"14 days"}'], ["All sales are non-refundable.", '{"rule":"no refund"}'], ["Fees are final and non-refundable except as described in these terms.", '{"rule":"no refund"}'], ["Refunds are processed within 30 days of purchase.", '{"window":"30 days"}'], ["Refunds requested within 30 days are processed within 5 business days.", '{"window":"30 days"}'], ["Refunds are processed within 7 days when requested within 30 days of delivery.", '{"window":"30 days"}'], ["Refunds are processed within 5 days if you ask within 14 days.", '{"window":"14 days"}']]) ok(JSON.stringify(f(["refunds"], [t])[0]?.value) === want, `control: refunds read from "${t}" (${JSON.stringify(f(["refunds"], [t])[0]?.value)})`);
  // An exception to a no-refund rule is a field beside the value: the value is
  // what an earlier reading of the same words gave, so an alert sends no change.
  {
    const said = "All sales are final and non-refundable except where required by law.";
    const read = (s) => T.chooseCurrent(f(["refunds"], [s]).map((c) => ({ ...c, url: "https://x.example/terms" })), [{ url: "https://x.example/terms", status: "current", window: { from: null, to: null }, family: "terms" }], ["refunds"], "2026-12-10", { complete: true, policyPageRead: true }).current;
    const now = read(said);
    ok(JSON.stringify(now.refunds.value) === '{"rule":"no refund"}' && now.refunds.exceptions === "except where required by law", `refunds: the exception is served beside the rule (${JSON.stringify(now.refunds)})`);
    ok(T.changesSince({ refunds: { value: { rule: "no refund" } } }, now).length === 0 && T.changesSince({ refunds: { value: { window: "30 days" } } }, now).length === 1, "refunds: a baseline read before the field existed sees no change; a real one is still seen");
    ok(!("exceptions" in read("All sales are non-refundable.").refunds), "control: a rule with no exception carries no such field");
  }
  // Deposit: a deposit stated for one product says so and yields to the deposit for every stay.
  const dp = [{ url: "https://x.example/policies/", status: "current", window: { from: null, to: null }, family: "policies" }];
  const dep = (ss, extra = []) => T.chooseCurrent([...f(["deposit"], ss).map((c) => ({ ...c, url: dp[0].url })), ...extra], [...dp, { url: "https://x.example/faq/", status: "current", window: { from: null, to: null }, family: "faq" }], ["deposit"], "2026-12-10", { complete: true, policyPageRead: true }).current.deposit;
  const car = dep(["A deposit of $100.00 per person will be taken upon booking for all golf packages.", "A $100 security deposit is due at check-in and is refundable at check-out."]);
  ok(/security deposit is due at check-in/.test(car.quote) && car.value.amount === "$100" && !car.value.appliesTo, `the deposit quotes the deposit for every stay, not the golf-package one (${car.quote})`);
  ok(f(["deposit"], ["A deposit of $100.00 per person will be taken upon booking for all golf packages."])[0]?.value.appliesTo === "golf packages", "a product deposit names what it applies to");
  const cross = dep(["A $50 security deposit is due at check-in."], f(["deposit"], ["A $300 deposit is required for wedding events."]).map((c) => ({ ...c, url: "https://x.example/faq/" })));
  ok(cross.value?.amount === "$50" && !cross.conflict, `a product deposit on another page is no conflict with the stay deposit (${JSON.stringify(cross)})`);
  const real = dep(["A $50 security deposit is due at check-in."], f(["deposit"], ["A $75 security deposit is due at check-in."]).map((c) => ({ ...c, url: "https://x.example/faq/" })));
  ok(real.conflict === true, "control: two stay deposits that disagree are still a conflict");
  // A bot check (a challenge header on the fetch) names itself and keeps the status; a plain 403 does not.
  const nr = K.notReachedOf("https://x.example/p", Object.assign(new Error("challenge"), { statusCode: 422, upstreamStatus: 403, challenge: true, hint: "bot-challenge" }));
  ok(nr.reason === "blocked" && nr.blockedReason === "bot_check" && nr.upstreamStatus === 403, `notReached says bot_check with HTTP 403 kept (${JSON.stringify(nr)})`);
  const waf = K.notReachedOf("https://x.example/p", Object.assign(new Error("challenge"), { statusCode: 422, upstreamStatus: 202, challenge: true, hint: "bot-challenge" }));
  ok(waf.reason === "blocked" && waf.blockedReason === "bot_check" && waf.upstreamStatus === 202, `a 202 challenge is blocked, not ok (${JSON.stringify(waf)})`);
  const pl = K.notReachedOf("https://x.example/p", Object.assign(new Error("refused"), { statusCode: 422, upstreamStatus: 403 }));
  ok(pl.reason === "blocked" && pl.blockedReason === "http_403" && !("upstreamStatus" in pl), `control: a plain 403 reads http_403 as before (${JSON.stringify(pl)})`);
  ok(!f(["trial"], ["You waive any right to a trial by jury, and disputes go to small claims court."]).length && f(["trial"], ["New members may start with a 14-day free trial."])[0]?.value.length === "14 days", "a court's trial is no trial; a free trial is");
  ok(!f(["fees"], ["What is the security deposit and Worry Free Vacation fee? A refundable $100 security deposit is due at check-in."]).length, "an FAQ question's fee is not given the answer's deposit amount");
  ok(f(["fees"], ["How much is the cleaning fee? It is $50 per stay."])[0]?.value[0]?.amount === "$50", "control: an FAQ answer that states only the fee's amount gives it");
  for (const t of ["We are now accepting pets on the first 3 floors.", "Only cats and dogs are accepted.", "Pets Welcome (additional fees apply)"]) ok(f(["pets"], [t])[0]?.value.allowed === true, `pets allowed read from "${t}"`);
  ok(f(["pets"], ["Dogs are not accepted."])[0]?.value.allowed === false, "control: a negated acceptance is no pets");
  const locals = [...Array(7)].map((_, i) => `Local guests are welcome in room block ${i + 1}.`).concat(["Please note: A $150 refundable cash security deposit is required at check-in for all local guest reservations."]);
  ok(!f(["deposit", "localResidents"], locals).some((c) => c.field === "deposit"), "a locals deposit is never the generic deposit, even past the specific field's first six sentences on the page");
  const pages = [{ url: "https://x.example/policies/", status: "current", window: { from: null, to: null }, family: "policies" }];
  const two = T.chooseCurrent(f(["pets"], ["There is a nightly pet rate of $15 plus tax per pet.", "We are now accepting pets on the first 3 floors.", "A $500 fine applies to any unregistered dog."]).map((c) => ({ ...c, url: pages[0].url })), pages, ["pets"], "2026-12-10", { complete: true, policyPageRead: true });
  ok(two.current.pets.value?.allowed === true && JSON.stringify(two.current.pets.value.fees) === '["$15"]' && two.current.pets.also?.some((a) => /accepting pets/.test(a.quote)), `a pet rate and "we accept pets" on one page read as one rule, with no fine taken as a fee (${JSON.stringify(two.current.pets)})`);
  const no = T.chooseCurrent(f(["pets"], ["NO PETS ALLOWED.", "A $500 fine applies to any pet found in a room."]).map((c) => ({ ...c, url: pages[0].url })), pages, ["pets"], "2026-12-10", { complete: true, policyPageRead: true });
  ok(no.current.pets.value?.allowed === false && !no.current.pets.value.fees, `control: "no pets" takes no fee from a fine sentence (${JSON.stringify(no.current.pets.value)})`);
}

// ---- 5. money ---------------------------------------------------------------------
const PRICE = K.POLICY_PAGE_USD;
const round = (n) => Math.round(n * 1e6) / 1e6;
const SIGNER = "0x00000000000000000000000000000000000000aa";
const payHeader = (scheme) => b64({ x402Version: 2, accepted: { scheme, network: "eip155:8453" }, payload: { authorization: { from: SIGNER } } });
const mkReq = ({ scheme = "exact", credits = false, quote } = {}) => {
  const headers = scheme ? { "payment-signature": payHeader(scheme) } : {};
  return { headers, header: (n) => headers[String(n).toLowerCase()], ...(credits ? { creditsSettled: true, creditsPriceUsd: quote } : {}), ...(quote ? { __meteredQuoteUsd: quote } : {}) };
};
const charged = (out, req) => {
  let override = null;
  const res = { headersSent: false, headers: {}, setHeader(k, v) { this.headers[k.toLowerCase()] = v; } };
  const amount = applyActualCharge({ result: out, req, res, setOverrides: (_r, o) => { override = o; }, log: () => {} });
  return { amount, override };
};
{
  const def = K.POLICY_FINDER_TOOL;
  ok(def.quote({ url: `${H}/` }) === round(K.DEFAULT_PAGES * PRICE) && def.quote({ url: `${H}/`, maxPages: 3 }) === round(3 * PRICE) && def.quote({ url: `${H}/`, pages: [`${H}/a`, `${H}/b`] }) === round(2 * PRICE), "the quote is the pages the call may read");
  ok(def.quote({ url: "not a url" }) === PRICE, "a body the run refuses quotes one page (answered 400, uncharged)");
  for (const label of ["upto", "credits"]) {
    const quote = round(K.DEFAULT_PAGES * PRICE);
    const req = label === "upto" ? mkReq({ scheme: "upto", quote }) : mkReq({ scheme: null, credits: true, quote });
    robotsDeny = new Set([`${H}/terms/`]);
    const out = await run({ url: `${H}/`, topics: "lodging" }, req);
    const want = round(out.pagesFound.length * PRICE);
    const c = charged(out, req);
    ok(out.pricing.payment === label && out.pricing.chargedUsd === want && Math.abs(c.amount - want) < 1e-9 && (label === "credits" ? c.override === null : c.override?.amount === `$${want.toFixed(6)}`), `${label}: settled for the ${out.pagesFound.length} pages read ($${want}), not the $${quote} ceiling (${JSON.stringify(c)})`);
  }
  reads.length = 0;
  let e = null; try { await run({ url: `${H}/` }, mkReq({ scheme: "exact", quote: PRICE })); } catch (x) { e = x; }
  ok(e?.statusCode === 402 && e.code === "per_page_needs_upto_or_credits" && e.message.includes(UPTO_MCP_MIN_VERSION) && /Permit2 contract/.test(e.message) && e.message.includes("a wallet that has not approved Permit2 pays with a sponsored approval from agent402-mcp 0.23.3 on; versions before it can only pay from a wallet that approved Permit2.") && reads.length === 0, `an exact payment is refused before any read (${e?.statusCode} ${e?.code})`);
  ok(def.paymentRefusal(mkReq({ scheme: "exact" }), { url: `${H}/` })?.refused === true && def.paymentRefusal(mkReq({ scheme: "upto" }), { url: `${H}/` }) === null, "the gate-side refusal drops exact and passes upto");
}

// ---- 7. second-pass reads: rate tables, FAQ data, PDF modified date, sitemap order, render ----
{
  const t = T.tableRows(["Daily Housekeeping Fee:Standard Room \u2013 $15.95", "One Bedroom \u2013 $24.95", "Four Bedroom \u2013 $39.95", "An optional plan costs $49.99 and covers damage.", "Monthly \u2013 $99.00"], 0);
  ok(t?.amount === "$15.95-$39.95" && t.rows.length === 3, `a rate table across lines reads as its range, and stops at the first line that is not a row (${JSON.stringify(t)})`);
  ok(T.tableRows(["A resort fee of $20 per night applies.", "One Bedroom \u2013 $24.95"], 0) === null, "control: a sentence that is not a table head joins nothing");
  const faq = K.faqLines(`<script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"What does the resort fee cover?","acceptedAnswer":{"@type":"Answer","text":"The Resort Fee is standard for all reservations and includes: waterpark access, pool towels."}}]}</script><script type="application/ld+json">{"@type":"Organization","name":"x"}</script>`);
  ok(faq.length === 1 && /^What does the resort fee cover\? The Resort Fee/.test(faq[0]), `FAQPage data is read as question and answer (${JSON.stringify(faq)})`);
  const rf = T.fieldsOnPage(faq, "u", ["resortFee"])[0]?.value;
  ok(rf?.amount === null && rf.amountState === "not_posted" && /^waterpark access/.test(rf.covers), `a resort fee stated without an amount: charged, amountState not_posted, with what it covers (${JSON.stringify(rf)})`);
  ok(K.faqLines("<script type=\"application/ld+json\">{not json</script>").length === 0, "control: a block that is not JSON adds nothing");
  const ck = T.fieldsOnPage(["What time is check-in and check-out? Check-in time starts after 4:00 PM.", "Check-out time is before 11:00 AM"], "u", ["checkIn", "checkOut"]).map((c) => `${c.field}=${c.value.time}`).join(" ");
  ok(ck === "checkIn=4:00 pm checkOut=11:00 am", `a question naming both keeps each time with its own keyword (${ck})`);
  const order = ["https://x.example/post-sitemap.xml", "https://x.example/page-sitemap.xml"].sort((a, b) => K.sitemapRank(a) - K.sitemapRank(b));
  ok(order[0].includes("page-sitemap"), "the page sitemap is read before the post sitemap");

  robotsDeny = new Set();
  SITE[`${H}/faq-data/`] = html("Questions", `<p>Answers below.</p><script type="application/ld+json">{"@type":"FAQPage","mainEntity":[{"@type":"Question","name":"What does the resort fee cover?","acceptedAnswer":{"@type":"Answer","text":"The Resort Fee is charged on every stay and includes: waterpark access."}}]}</script>`);
  const fd = await run({ url: `${H}/`, pages: [`${H}/faq-data/`], topics: ["resort-fee"] });
  ok(fd.current.resortFee.state === "posted" && fd.current.resortFee.value.amountState === "not_posted" && /waterpark/.test(fd.current.resortFee.value.covers), `a page's FAQ data is read on the run (${JSON.stringify(fd.current.resortFee)})`);
  const out = await run({ url: `${H}/`, pages: [`${H}/docs/2025-policies.pdf`] });
  ok(out.pagesFound[0].dates.pdfModified === "2025-03-01" && out.pagesFound[0].dates.pdfCreated === "2025-01-10", `a PDF's modified and created dates (${JSON.stringify(out.pagesFound[0].dates)})`);

  SITE[`${H}/pets/`] = html("Pets", '<div id="root"></div>');
  SITE[`${H}/pets2/`] = html("Pets 2", '<div id="app"></div>');
  SITE[`${H}/pets3/`] = html("Pets 3", '<div id="app"></div>');
  renders.length = 0;
  const plain = await run({ url: `${H}/`, pages: [`${H}/pets/`], topics: ["pets"] });
  ok(renders.length === 0 && plain.pagesFound[0].needsRender === true && plain.current.pets.state !== "posted" && plain.pricing.perRenderUsd === undefined, "without render a shell page is marked needsRender and nothing is rendered");
  const quote = round(3 * PRICE + K.MAX_RENDERS * RENDER);
  const req = mkReq({ scheme: "upto", quote });
  const rend = await run({ url: `${H}/`, pages: [`${H}/pets/`, `${H}/pets2/`, `${H}/pets3/`, ], topics: ["pets", "checkin"], render: true }, req);
  // The three shells are read in parallel (RUN.PARALLEL): which one finds the
  // render limit spent depends on which reads end first, so the rule is read
  // as counts, not as a named page.
  ok(renders.length === K.MAX_RENDERS && rend.pagesFound.filter((p) => p.rendered).length === 2 && rend.pagesFound.filter((p) => p.renderSkipped === "render_limit").length === 1, `render: true renders at most ${K.MAX_RENDERS} shells (${renders.length}) ${JSON.stringify(rend.pagesFound.map((p) => [p.url, p.rendered, p.renderSkipped]))}`);
  ok(rend.current.pets.value?.allowed === true && rend.current.checkIn.value?.time === "3:00 pm", `the rendered text is read for fields (${JSON.stringify(rend.current.pets.value)})`);
  const want = round(3 * PRICE + 2 * RENDER);
  ok(rend.pricing.pagesRendered === 2 && rend.pricing.chargedUsd === want && want === quote && charged(rend, req).amount === null, `charged pages read plus pages rendered ($${want}; ${JSON.stringify(rend.pricing)})`);
  renders.length = 0;
  renderDelayMs = 60_000;
  fakeNow = 0; fetchCostMs = K.RUN.TOTAL_MS - K.RENDER_RESERVE_MS; // the reserve exactly is left: the render starts, and is aborted at the budget's end
  const slowReq = mkReq({ scheme: "upto", quote: round(PRICE + 2 * RENDER) });
  // A fake timer on the fake clock: the budget's end is reached by moving the
  // clock, never by waiting for it.
  const asked = [];
  const fakeTimers = { setTimeout: (fn, ms) => { asked.push(ms); const h = setImmediate(() => { fakeNow += ms; fn(); }); return h; }, clearTimeout: (h) => clearImmediate(h) };
  const slow = await run({ url: `${H}/`, pages: [`${H}/pets/`], topics: ["pets"], render: true }, slowReq, { now: fakeClock, timers: fakeTimers });
  ok(renders.length === 1 && slow.pagesFound[0].renderSkipped === "time_budget" && slow.pricing.pagesRendered === 0 && slow.pricing.chargedUsd === round(PRICE) && asked.length === 1 && asked[0] === K.RENDER_RESERVE_MS - 500 && fakeNow === K.RUN.TOTAL_MS - 500, `a render that outlives the budget is aborted at the budget's end and not charged (timer ${asked.join()} ms, clock ${fakeNow}, ${JSON.stringify(slow.pricing)})`);
  renderDelayMs = 0;
  renders.length = 0;
  fakeNow = 0; fetchCostMs = K.RUN.TOTAL_MS - K.RENDER_RESERVE_MS + 1;
  const late = await run({ url: `${H}/`, pages: [`${H}/pets/`], topics: ["pets"], render: true }, null, { now: fakeClock });
  fetchCostMs = 0;
  ok(renders.length === 0 && late.pagesFound[0].renderSkipped === "time_budget", "no render starts without its reserve of the budget");
  ok(K.policyQuoteUsd({ url: `${H}/`, render: true, maxPages: 2 }) === round(2 * PRICE + K.MAX_RENDERS * K.policyRenderUsd()) && K.policyQuoteUsd({ url: `${H}/`, maxPages: 2 }) === round(2 * PRICE), "the quote adds the renders only with render: true");
}

// ---- 6. the catalog entry ----------------------------------------------------------
{
  ok(WALLET_ONLY_SLUGS.has("policy-finder") && !FREE_TIER_SLUGS.has("policy-finder"), "wallet-only: it reaches the network");
  ok(ROBOTS_GATED_SLUGS.includes("policy-finder"), "robots-gated");
  ok(K.policyFinderListed({ X402_UPTO_NETWORKS: "eip155:8453" }) && K.policyFinderListed({ FREE_MODE: "true" }) && !K.policyFinderListed({}), "listed where upto is offered or on a free-mode server, else not");
  const def = K.POLICY_FINDER_TOOL;
  ok(!def.modelBacked && def.chargesActualSpend === true && def.discovery.input.url && /Deterministic/.test(def.description), "deterministic, per page read, with a published example");
}

// Long links and sitemap entries: a page key trims its trailing slashes in
// one pass, and the ranking gives the event loop turns while it runs.
{
  const urls = Array.from({ length: 400 }, (_, i) => `https://ex.test/policy${"/".repeat(1960)}${i}`);
  const t0 = oursMs();
  for (const u of urls) K.pageKey(u);
  const ms = oursMs() - t0;
  ok(ms < 150, `400 page keys of 2 KB slash-run links take under 150 ms (${Math.round(ms)} ms)`);
  ok(K.pageKey("https://www.Ex.test/a///?q=1") === "https://ex.test/a?q=1" && K.pageKey("https://ex.test///") === "https://ex.test/", "control: a page key keeps its host, path and query, trailing slashes trimmed");
  const links = Array.from({ length: 3000 }, (_, i) => ({ href: `https://ex.test/refund-policy/${"x".repeat(1500)}${i}`, text: "refund policy" }));
  const inp = K.policyInput({ url: "https://ex.test/" });
  let turns = 0;
  const opts = { inScope: inp.inScope, words: [], pack: null, startUrl: "https://ex.test/" };
  const sliced = await K.rankCandidatesInSlices(links, [], opts, { sliceMs: 1, yieldTurn: async () => { turns++; } });
  const whole = K.rankCandidates(links, [], opts);
  ok(turns > 0 && JSON.stringify(sliced) === JSON.stringify(whole), `the ranking in slices gives way (${turns} turns) and ranks as the whole call does`);
}

// A source that answers {} (or nothing) for every URL: no page read, so the
// call is an error, never a charged answer of empty fields.
{
  const depsFor = (body, contentType) => ({
    robots: async () => {}, politeTurn: async () => {}, render: async () => ({ markdown: "" }), pdfText: async () => ({ text: "" }),
    fetch: async (url) => ({ finalUrl: url, buffer: Buffer.from(body), contentType }),
    visibleText: async (html) => ({ title: null, text: html.replace(/<[^>]*>/g, " ") }),
  });
  for (const [body, type] of [["{}", "application/json"], ["", "text/html"], ["   ", ""]]) {
    let e = null, out = null;
    try { out = await K.runPolicyFinder({ url: "https://empty.example/" }, null, { deps: depsFor(body, type), now: () => Date.UTC(2026, 11, 10) }); } catch (x) { e = x; }
    ok(e && e.statusCode >= 400 && !out, `a source that answers ${JSON.stringify(body)} (${type || "no type"}) is no page read: an error, nothing charged (${e?.statusCode} ${String(e?.message).slice(0, 80)})`);
  }
  const plain = await K.runPolicyFinder({ url: "https://plain.example/", maxPages: 1 }, null, { deps: depsFor("Refunds are issued within 7 days of a request.", "text/plain"), now: () => Date.UTC(2026, 11, 10) });
  ok(plain.pagesRead >= 1 || plain.pagesFound?.length >= 1, `control: a plain-text policy page is a page read (${plain.pagesRead ?? plain.pagesFound?.length})`);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
