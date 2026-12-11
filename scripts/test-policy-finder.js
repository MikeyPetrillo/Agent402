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
//
//   node scripts/test-policy-finder.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64");

const T = await import("../src/tools/policy-finder-text.js");
const K = await import("../src/tools/policy-finder-kit.js");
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
    if (u.endsWith("/sitemap.xml")) return { finalUrl: u, buffer: Buffer.from(SITEMAP), contentType: "application/xml" };
    if (blocked.has(u)) throw Object.assign(new Error("refused"), { statusCode: 422, upstreamStatus: 403 });
    const key = u === `${H}/faq` || u === `${H}/help/faq-old` ? `${H}/faq/` : u; // redirects to the FAQ
    if (!(key in SITE)) throw Object.assign(new Error("missing"), { statusCode: 422, upstreamStatus: 404 });
    const pdf = key.endsWith(".pdf");
    return { finalUrl: key, buffer: Buffer.from(SITE[key]), contentType: pdf ? "application/pdf" : "text/html", validators: { lastModified: pdf ? "Wed, 15 Jan 2025 10:00:00 GMT" : null } };
  },
  visibleText: K.realDeps.visibleText,
  pdfText: async () => ({ text: "2025 Policies\nA resort fee of $10 per night applies.\nCheck-in after 3 pm.", info: { title: "2025 Policies", creationDate: "D:20250110000000Z" } }),
  politeTurn: async () => {},
};
const today = new Date("2026-12-10T12:00:00Z");
const run = (input, req = null) => runAsRouteCall(() => K.runPolicyFinder(input, req, { deps, today }));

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
  ok(reads.includes("https://book.engine.example/policies") && out.notReached.length === 0, "allowHosts lets the booking host be read");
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
  ok(e?.statusCode === 402 && e.code === "multi_page_needs_upto_or_credits" && reads.length === 0, `an exact payment is refused before any read (${e?.statusCode} ${e?.code})`);
  ok(def.paymentRefusal(mkReq({ scheme: "exact" }), { url: `${H}/` })?.refused === true && def.paymentRefusal(mkReq({ scheme: "upto" }), { url: `${H}/` }) === null, "the gate-side refusal drops exact and passes upto");
}

// ---- 6. the catalog entry ----------------------------------------------------------
{
  ok(WALLET_ONLY_SLUGS.has("policy-finder") && !FREE_TIER_SLUGS.has("policy-finder"), "wallet-only: it reaches the network");
  ok(ROBOTS_GATED_SLUGS.includes("policy-finder"), "robots-gated");
  ok(K.policyFinderListed({ X402_UPTO_NETWORKS: "eip155:8453" }) && K.policyFinderListed({ FREE_MODE: "true" }) && !K.policyFinderListed({}), "listed where upto is offered or on a free-mode server, else not");
  const def = K.POLICY_FINDER_TOOL;
  ok(!def.modelBacked && def.chargesActualSpend === true && def.discovery.input.url && /Deterministic/.test(def.description), "deterministic, per page read, with a published example");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
