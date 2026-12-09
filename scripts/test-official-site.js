#!/usr/bin/env node
// official-site (src/tools/official-site-kit.js) against a stubbed web search
// and stub sites on a port-0 server (made-up hosts, routed by path):
//   1. an official site found from a search: listing results left out, the
//      business's own page chosen with high confidence;
//   2. an old domain that redirects to a realty company, and one that
//      redirects to a rental listing site: both flagged, neither chosen, and
//      the answer is none;
//   3. no official site at all: none, never a guess;
//   4. candidates only: no search request, only those URLs judged;
//   5. an old domain that moved to the same business's new domain is chosen;
//   6. input refusals, read statuses, the listing list's shape, the catalog
//      entry (wallet-only, settle first, declared host, an example that needs
//      no search) and an armed run settling before its web request.
// Offline: the search host is stubbed on fetch; nothing leaves the machine.
//
//   node scripts/test-official-site.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { readFileSync } from "node:fs";
import { isHost } from "./lib/url-host.js";

process.env.BRAVE_API_KEY = "test-official-site-key";
const kit = await import("../src/tools/official-site-kit.js");
const listing = await import("../src/tools/listing-domains.js");
const page = await import("../src/tools/official-site-page.js");
const sf = await import("../src/settle-first.js");
const { WALLET_ONLY_SLUGS } = await import("../src/pow.js");
const { FREE_TIER_SLUGS } = await import("../src/free-tier.js");
const { settleFirstSlugs } = await import("../src/settle-first-tools.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const thrown = async (p) => { try { await p; return null; } catch (e) { return e; } };

// ---- stub sites ---------------------------------------------------------------
const ld = (o) => `<script type="application/ld+json">${JSON.stringify(o)}</script>`;
const SITES = {
  "seaoatsinn.example/": { html: `<html><head><title>Seaoats Inn | Oceanfront Rooms</title><meta property="og:site_name" content="Seaoats Inn">
${ld({ "@context": "https://schema.org", "@graph": [{ "@type": "WebSite", name: "Seaoats" }, { "@type": "Hotel", name: "Seaoats Inn", url: "https://seaoatsinn.example/", telephone: "+1 843-555-0100", address: { "@type": "PostalAddress", streetAddress: "100 Ocean Blvd", addressLocality: "Myrtle Beach", addressRegion: "SC", postalCode: "29577" } }] })}
</head><body><h1>Welcome to Seaoats Inn</h1><p>Call (843) 555-0100.</p></body></html>` },
  "blog.example/": { html: `<title>Ten beach hotels we love</title><p>Myrtle Beach picks, Seaoats and others.</p>` },
  "northshoreplantation.example/": { redirect: "https://shorelinerealty.example/" },
  "shorelinerealty.example/": { html: `<title>Shoreline Realty | Vacation Rentals in Myrtle Beach</title><meta property="og:site_name" content="Shoreline Realty">
${ld({ "@type": "RealEstateAgent", name: "Shoreline Realty", address: { addressLocality: "Myrtle Beach", addressRegion: "SC" } })}<p>North Shore condos for rent.</p>` },
  "oldnorthshore.example/": { redirect: "https://www.rentalshub.example/listing/42" },
  "www.rentalshub.example/listing/42": { html: `<title>North Shore Plantation 2BR | RentalsHub</title>` },
  "dunesclubhotel.example/": { redirect: "https://www.dunesclub.example/" },
  "www.dunesclub.example/": { html: `<title>Home</title><meta property="og:site_name" content="The Dunes Club Hotel"><p>Myrtle Beach, South Carolina</p>` },
  "northshoregrill.example/": { html: `<title>North Shore Grill | Myrtle Beach</title><p>Myrtle Beach seafood.</p>` },
  "closed.example/": { status: 403 },
  "down.example/": { status: 503 },
};
const hits = [];
const server = http.createServer((req, res) => {
  const key = decodeURIComponent(req.url.replace(/^\/h\//, ""));
  hits.push(key);
  const s = SITES[key];
  if (!s) { res.writeHead(404); return res.end("no"); }
  if (s.redirect) { res.writeHead(301, { location: s.redirect }); return res.end(); }
  if (s.status) { res.writeHead(s.status); return res.end("refused"); }
  res.writeHead(200, { "content-type": "text/html" });
  res.end(s.html);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;
const realFetch = globalThis.fetch;
const local = (u) => { const x = new URL(u); return `http://127.0.0.1:${PORT}/h/${encodeURIComponent(x.host + x.pathname)}`; };
// The stub read: the same hop rule as the real one (follow a redirect, keep
// the landing URL), against the stub server. Statuses map as fetch-guard's do.
kit.__test.setReadPage(async (url) => {
  let at = url;
  for (let hop = 0; hop < 5; hop++) {
    const r = await realFetch(local(at), { redirect: "manual" });
    if (r.status >= 300 && r.status < 400) { at = new URL(r.headers.get("location"), at).href; continue; }
    if (!r.ok) return { finalUrl: at, html: null, status: kit.__test.readStatus({ upstreamStatus: r.status }) };
    return { finalUrl: at, html: await r.text(), status: "ok" };
  }
  return { finalUrl: at, html: null, status: "unreachable" };
});
listing.__test.addListing("bookstay.example", "booking");
listing.__test.addListing("rentalshub.example", "rental");
listing.__test.addListing("mapsite.example", "map");

// ---- stubbed web search (the real braveGet path, fetch stubbed) ---------------
let braveCalls = 0, searchResults = [], order = null;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  if (isHost(u, "api.search.brave.com", { scheme: "https" })) {
    braveCalls++;
    order?.push("upstream");
    return new Response(JSON.stringify({ web: { results: searchResults } }), { status: 200, headers: { "content-type": "application/json" } });
  }
  return realFetch(url, init);
};
const R = (url, title = "") => ({ url, title, description: "" });

// 1. Official site found from a search.
{
  searchResults = [R("https://www.bookstay.example/hotel/seaoats-inn"), R("https://seaoatsinn.example/rooms/king"), R("https://blog.example/beach-hotels"), R("https://www.mapsite.example/place/seaoats")];
  const out = await kit.findOfficialSite({ name: "Seaoats Inn", city: "Myrtle Beach", region: "South Carolina" });
  ok(braveCalls === 1, `one web request for a search (${braveCalls})`);
  ok(out.mode === "search" && out.site === "https://seaoatsinn.example/" && out.confidence === "high", `the business's own site is chosen with high confidence (${out.site}, ${out.confidence})`);
  ok(out.droppedListings.length === 2 && out.droppedListings.map((d) => d.kind).sort().join() === "booking,map", `the booking and map results are left out by kind (${JSON.stringify(out.droppedListings.map((d) => d.kind))})`);
  const c = out.candidates.find((x) => x.chosen);
  ok(c && c.url === "https://seaoatsinn.example/" && c.matched.name === true && c.matched.location === true && c.locationMatch === "city" && c.address?.locality === "Myrtle Beach" && /555-0100/.test(c.phone || ""),
    `the chosen candidate is its front page, with name, place, address and phone read (${JSON.stringify(c && { ...c, reasons: undefined })})`);
  const blog = out.candidates.find((x) => x.url === "https://blog.example/");
  ok(blog && !blog.chosen && blog.matched.name === false && blog.redirectsToOtherBusiness === false, "a page that only mentions the name in passing is not chosen");
  ok(out.untrustedContent === true && out.reasons.length > 0, "the answer carries reasons and the untrusted marker");
}

// 2. Old domains that redirect to a realty company and to a rental listing site.
{
  braveCalls = 0;
  searchResults = [R("https://northshoreplantation.example/"), R("https://oldnorthshore.example/")];
  const out = await kit.findOfficialSite({ name: "North Shore Plantation", city: "Myrtle Beach", region: "SC" });
  const realty = out.candidates.find((x) => x.url === "https://northshoreplantation.example/");
  const rental = out.candidates.find((x) => x.url === "https://oldnorthshore.example/");
  ok(realty?.redirectsToOtherBusiness === true && realty.finalUrl === "https://shorelinerealty.example/" && realty.otherBusiness === "realty" && !realty.chosen && realty.score === 0,
    `the domain that redirects to a realty company is flagged and not chosen (${JSON.stringify(realty && { f: realty.finalUrl, o: realty.otherBusiness, r: realty.reasons })})`);
  ok(rental?.redirectsToOtherBusiness === true && rental.listing === "rental" && !rental.chosen, `the domain that redirects to a rental listing site is flagged (${JSON.stringify(rental?.reasons)})`);
  ok(out.site === null && out.confidence === "none" && out.reasons.some((r) => /redirect/.test(r)), `no site is chosen and the answer says why (${JSON.stringify(out.reasons)})`);
}

// 3. No official site at all.
{
  searchResults = [R("https://www.bookstay.example/hotel/polynesia"), R("https://blog.example/x"), R("https://closed.example/"), R("https://down.example/")];
  const out = await kit.findOfficialSite({ name: "Polynesia Lodge", city: "Myrtle Beach" });
  ok(out.site === null && out.confidence === "none" && out.candidates.every((c) => !c.chosen), `nothing qualifies: site null, confidence none (${out.confidence})`);
  ok(out.candidates.find((c) => c.url === "https://closed.example/")?.status === "blocked" && out.candidates.find((c) => c.url === "https://down.example/")?.status === "server_error",
    "a refused page reads blocked and a failing one server_error, never an empty success");
  searchResults = [];
  const empty = await kit.findOfficialSite({ name: "Polynesia Lodge" });
  ok(empty.site === null && empty.confidence === "none" && empty.candidates.length === 0, "an empty search answers none");
}

// 3b. A page that names the business only in part is never chosen.
{
  const out = await kit.findOfficialSite({ name: "North Shore Plantation", city: "Myrtle Beach", candidates: ["https://northshoregrill.example/"] });
  const c = out.candidates[0];
  ok(c.nameMatch === "partial" && c.matched.name === false && !c.chosen && out.site === null && out.confidence === "none", `a partial name match is not a guess (${c.nameMatch}, ${out.confidence})`);
}

// 4. Candidates only: no search.
{
  braveCalls = 0;
  const out = await kit.findOfficialSite({ name: "Seaoats Inn", city: "Myrtle Beach", candidates: ["seaoatsinn.example", "https://northshoreplantation.example/"] });
  ok(braveCalls === 0 && out.mode === "candidates" && !("droppedListings" in out), `no web request with candidates (${braveCalls})`);
  ok(out.candidates.length === 2 && out.site === "https://seaoatsinn.example/" && out.confidence === "high", `only the sent URLs are judged and the right one chosen (${out.site})`);
  const asString = await kit.findOfficialSite({ name: "Seaoats Inn", candidates: '["https://seaoatsinn.example/"]' });
  ok(braveCalls === 0 && asString.site === "https://seaoatsinn.example/", "candidates as a JSON string (a GET query) read the same");
}

// 5. An old domain that moved to the same business's new domain.
{
  const out = await kit.findOfficialSite({ name: "Dunes Club Hotel", city: "Myrtle Beach", candidates: ["https://dunesclubhotel.example/"] });
  const c = out.candidates[0];
  ok(c.redirectsToOtherBusiness === false && out.site === "https://www.dunesclub.example/" && c.reasons.some((r) => /moved to dunesclub\.example/.test(r)),
    `a move to the same business's new domain is followed and chosen (${out.site}, ${out.confidence})`);
}

// 6a. Input refusals, before any request.
{
  braveCalls = 0;
  for (const [input, re, label] of [
    [{}, /"name" is required/, "a missing name"],
    [{ name: "  " }, /"name" is required/, "a blank name"],
    [{ name: "x".repeat(201) }, /at most 200/, "a long name"],
    [{ name: "A", city: 5 }, /"city" must be a string/, "a city that is not a string"],
    [{ name: "A", candidates: Array.from({ length: 6 }, (_, i) => `https://s${i}.example/`) }, /at most 5/, "six candidates"],
    [{ name: "A", candidates: ["ftp://x.example/"] }, /not an http\(s\) URL/, "a non-http candidate"],
    [{ name: "A", candidates: [] }, /holds no URL/, "an empty candidates list"],
    [{ name: "A", candidates: [{}] }, /list of URLs/, "a candidate that is not a string"],
  ]) {
    const e = await thrown(kit.findOfficialSite(input));
    ok(e?.statusCode === 400 && re.test(e.message), `${label} is a 400 (${e?.message})`);
  }
  ok(braveCalls === 0, "no refused input reaches the search");
}

// 6b. The real read path refuses a private address per candidate, never the call.
{
  kit.__test.setReadPage(null);
  const before = hits.length;
  const out = await kit.findOfficialSite({ name: "Loopback", candidates: [`http://127.0.0.1:${PORT}/h/seaoatsinn.example/`] });
  ok(out.confidence === "none" && out.candidates[0].status === "unreachable", `a private candidate reads unreachable through the address guard (${out.candidates[0].status})`);
  ok(hits.length === before, "nothing was fetched from the private address");
}

// 6c. Read statuses, matching helpers.
{
  const st = kit.__test.readStatus;
  ok(st({ robotsDisallowed: true }) === "robots_disallowed" && st({ upstreamStatus: 429 }) === "rate_limited" && st({ upstreamStatus: 403 }) === "blocked"
    && st({ upstreamStatus: 502 }) === "server_error" && st({ upstreamStatus: 404 }) === "not_found" && st(new Error("x")) === "unreachable", "each read failure has its own status");
  const id = page.readSiteIdentity(`${ld({ "@type": "Hotel", name: "X", address: { addressRegion: "SC" } })}<p>Our address: Surfside Beach, SC</p>`);
  ok(page.matchLocation({ region: "South Carolina" }, id).level === "region" && page.matchLocation({ city: "Surfside Beach" }, id).level === "city" && page.matchLocation({ city: "Conway" }, id).level === "none",
    "a state name matches its code in an address; a city matches as a whole phrase");
  ok(page.matchName("The Seaside Resort", page.readSiteIdentity("<title>Seaside | Home</title>")).level === "full", "filler words (the, resort) do not decide a name");
  ok(page.otherBusinessKind("Coastal Realty", page.readSiteIdentity("<title>Coastal Realty</title>")) === null, "a kind word the asked-for name holds is not another business");
}

// 6d. The listing list: bounded, by kind, digests only.
{
  const src = readFileSync(new URL("../src/tools/listing-domains.js", import.meta.url), "utf8");
  const listed = src.slice(src.indexOf("const LISTED"), src.indexOf("});", src.indexOf("const LISTED")));
  ok(listing.LISTING_DOMAIN_COUNT >= 60 && listing.LISTING_DOMAIN_COUNT <= 200, `the list holds ${listing.LISTING_DOMAIN_COUNT} registrable domains`);
  ok(!/[a-z0-9-]+\.(?:com|org|net|co)\b/i.test(listed) && /"[0-9a-f]{20}"/.test(listed), "the list carries digests, never a domain name");
  ok(listing.listingKind("https://sub.www.bookstay.example/a") === "booking" && listing.listingKind("https://bookstay.example.other/") === null, "a listing is matched by registrable domain");
}

// 6e. Catalog entry.
{
  const t = kit.OFFICIAL_SITE_TOOLS[0];
  ok(WALLET_ONLY_SLUGS.has("official-site") && !FREE_TIER_SLUGS.has("official-site"), "wallet-only, never proof of work");
  ok(settleFirstSlugs([]).has("official-site"), "on the settle-first list, like search");
  ok(JSON.stringify(t.upstreamHosts) === JSON.stringify(["api.search.brave.com"]), "declares the search host it reads through search.js");
  ok(Array.isArray(t.discovery.input.candidates) && t.discovery.input.candidates.length >= 1, "the published example sends candidates, so it never searches");
  ok(t.price === kit.OFFICIAL_SITE_PRICE && /^\$0\.\d{3}$/.test(t.price), `price derived in the kit (${t.price})`);
  ok(!/\bmodel\b(?! reads)/i.test(t.description.replace("no model", "")), "the description claims no model");
}

// 6f. An armed run settles once, before its web request; a candidates run never settles.
{
  searchResults = [R("https://seaoatsinn.example/")];
  kit.__test.setReadPage(async () => ({ finalUrl: "https://seaoatsinn.example/", html: SITES["seaoatsinn.example/"].html, status: "ok" }));
  order = [];
  const armed = {};
  sf.armSettleFirst(armed, { reason: "never-settled", run: async () => { order.push("settle"); } });
  sf.setSettleFirstAmbient(() => armed);
  try { await kit.OFFICIAL_SITE_TOOLS[0].handler({ name: "Seaoats Inn" }); } finally { sf.setSettleFirstAmbient(null); sf.disarmSettleFirst(armed); }
  ok(order.join(">") === "settle>upstream", `an armed run settles once, before its web request (${order.join(" > ")})`);
  order = [];
  const armed2 = {};
  sf.armSettleFirst(armed2, { reason: "never-settled", run: async () => { order.push("settle"); } });
  sf.setSettleFirstAmbient(() => armed2);
  try { await kit.OFFICIAL_SITE_TOOLS[0].handler({ name: "Seaoats Inn", candidates: ["https://seaoatsinn.example/"] }); } finally { sf.setSettleFirstAmbient(null); sf.disarmSettleFirst(armed2); }
  ok(order.length === 0, "a candidates run reaches no settle point (no paid upstream call)");
  order = null;
}

// The search mode's read of the web search answer (src/tools/search.js
// siteSearchResultsOf): an answer that is not a search answer ({} or an error
// shape) is an upstream 502, never "the search found no site"; a search that
// matched nothing (no web block) is a true none.
{
  const { siteSearchResultsOf } = await import("../src/tools/search.js");
  const refusal = (d) => { try { siteSearchResultsOf(d, 5); return null; } catch (e) { return e; } };
  for (const d of [{}, null, [], { error: "x" }, { type: "search", web: {} }, { type: "search", web: { results: {} } }]) {
    const e = refusal(d);
    ok(e?.statusCode === 502 && e.attribution === "upstream" && /web search source/.test(e.message), `a search answer of ${JSON.stringify(d)} is an upstream 502`);
  }
  ok(siteSearchResultsOf({ type: "search", query: { original: "x" } }, 5).length === 0, "control: a search that matched nothing reads as no result");
  const got = siteSearchResultsOf({ type: "search", web: { results: [{ url: "https://a.example/", title: "A" }, { title: "no url" }] } }, 5);
  ok(got.length === 1 && got[0].url === "https://a.example/", "control: the results' URLs are read in rank order");
}

globalThis.fetch = realFetch;
server.close();
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
