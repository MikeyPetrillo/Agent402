#!/usr/bin/env node
// /listed prints only the listings its data file holds, and claims nothing for them.
//
//   node scripts/test-listed-page.js          (offline, no server)
//
// The rows are src/listed-places.json, each added after a GET of its address
// answered with our entry. This holds the page to that file: every row is a
// link to its entry, a badge link appears only where the entry carries one, no
// outside image is loaded, the one no-endorsement line is printed, and no
// sentence of ours grades or ranks a service. It also checks the page is
// reachable (route, footer, sitemap, page-dates source list, llms.txt) and
// that the AWS Marketplace row follows the switch that names that listing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { pageText } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const BASE = "https://agent402.tools";
delete process.env.AWS_MARKETPLACE_LISTING_URL;

const { listedPage, listedPlaces, listedRows, LISTED_PATH, LISTED_GROUPS, LISTED_NOTE } = await import("../src/listed-page.js");
const { ledgerFooterCompact } = await import("../src/ledger-chrome.js");
const { sitemapPages, llmsTxt, llmsFullTxt } = await import("../src/seo.js");
const { PAGE_SOURCES } = await import("../src/page-dates.js");

const data = JSON.parse(src("src/listed-places.json"));
const { rows, read } = listedPlaces();
const html = listedPage(BASE, { env: {} });
const text = pageText(html);
const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
const own = main.slice(0, main.indexOf("<footer") >= 0 ? main.indexOf("<footer") : main.length);

// The data file.
ok(rows.length === data.places.length && rows.length >= 10, `every entry of the data file is well formed (${rows.length} of ${data.places.length})`);
ok(/^\d{4}-\d{2}-\d{2}$/.test(data.read) && read === data.read && !Number.isNaN(Date.parse(data.read)) && Date.parse(data.read) <= Date.now() + 86400000, `the file states the day its entries were read (${data.read})`);
const kinds = new Set(LISTED_GROUPS.map((g) => g.kind));
ok(rows.every((r) => kinds.has(r.kind)), "every entry is of a kind the page has a group for");
ok(new Set(rows.map((r) => r.url)).size === rows.length && new Set(rows.map((r) => r.name)).size === rows.length, "no entry is listed twice");
ok(rows.every((r) => r.url.startsWith("https://") && (!r.badge || r.badge.startsWith("https://"))), "every address is https");
ok(rows.every((r) => /agent402/i.test(decodeURIComponent(r.url)) || /\/server\/[0-9a-f-]{32,}$/.test(r.url) || (r.kind === "feed-catalog" && /\/s\/\d+$/.test(r.url)) || (r.kind === "monthly-list" && /\/s\/most-used-\d{4}-\d{2}$/.test(r.url))), "every address is our own entry (it carries our name, the id an explorer gave our server, the number a feed catalog gave our feed, or the edition of a monthly list that placed us)");
{
  // A monthly list: one entry an edition, with the placement and the month beside
  // the name, in words that stay true after the month ends, and nothing else of the list.
  const { listEdition } = await import("../src/listed-page.js");
  const lists = rows.filter((r) => r.kind === "monthly-list");
  ok(lists.length === 1 && listEdition(lists[0]) === "November 2026" && listEdition({ kind: "monthly-list", url: "https://lists.example/s/most-used-2027-01" }) === "January 2027" && listEdition({ kind: "monthly-list", url: "https://lists.example/s/most-used" }) === "" && listEdition({ kind: "feed-catalog", url: "https://lists.example/s/x-2026-11" }) === "", `a monthly list's edition is read from its address, for that kind only (${lists.map(listEdition).join(", ")})`);
  const { listEditionsLine } = await import("../src/listed-page.js");
  const section = /Monthly lists<\/h2>([\s\S]*?)<\/section>/.exec(own)?.[1].replace(/<[^>]+>/g, " ").replace(/&#160;|↗/g, " ").replace(/\s+/g, " ").trim() || "";
  ok(section === `A monthly list of the services most used by AI agents. The service was placed first in the November 2026 edition. ${lists[0]?.name}`, `the group says the placement and the edition's month, then the entry's name, and nothing else (${section})`);
  ok(!/\$\s?\d|\b(AAA?|BBB?)\b|\brat(ed|ing)\b|\bwallets?\b|\bsettled\b|\d+ (agents|calls|payments)/i.test(section) && !/\b(this|last|current) month\b|\bis (ranked|placed) first\b|\bcurrently\b/i.test(section), "it repeats no count, rating or amount from the list, and says nothing that stops being true when the month ends");
  const two = [{ kind: "monthly-list", url: "https://lists.example/s/most-used-2026-11" }, { kind: "monthly-list", url: "https://lists.example/s/most-used-2027-01" }];
  ok(listEditionsLine(two).includes("placed first in the November 2026 and January 2027 editions.") && listEditionsLine([{ kind: "feed-catalog", url: "https://lists.example/s/1" }]) === "" && listEditionsLine([]) === "", "two editions are named together, and a group with no edition gets no sentence");
  ok((own.match(/data-list-edition/g) || []).length === 1, "no other group carries a placement");
}
{
  // A claimed listing: one sentence for the group, the name and the link; no
  // figure of the directory's and no badge image.
  const claimed = rows.filter((r) => r.kind === "claimed-directory");
  const section = /Claimed listings<\/h2>([\s\S]*?)<\/section>/.exec(own)?.[1].replace(/<[^>]+>/g, " ").replace(/&#160;|↗/g, " ").replace(/\s+/g, " ").trim() || "";
  ok(claimed.length === 1 && claimed.every((r) => r.badge === undefined && /\/providers\/agent402\.tools$/.test(r.url)) && section === `Independent directories of x402 APIs where the service is listed and the listing is claimed by us. ${claimed.map((r) => r.name).join(" ")}`, `the claimed listing group is one sentence and the entry's name, with no badge (${section})`);
  ok(section.length > 0 && !/\d/.test(claimed.reduce((t, r) => t.replace(r.name, ""), section).replace("x402 APIs", "")) && !/\bendpoints?\b|\buptime\b|\brank|\bscore|%/i.test(section), "it repeats no endpoint count, uptime figure or rank from the directory");
}
ok(rows.some((r) => r.kind === "feed-catalog") && own.includes(">Feed catalogs</h2>") && rows.filter((r) => r.kind !== "feed-catalog").every((r) => !/\/s\/\d+$/.test(r.url) || /agent402/i.test(decodeURIComponent(r.url))), "the feed catalog has its own group, and a numbered address passes for that kind only");
ok(rows.every((r) => !/agent402\.tools$/.test(new URL(r.url).hostname)), "no entry is a page of our own site");
const lines = src("src/listed-places.json").split("\n");
const entryLines = lines.filter((l) => l.includes('"url"'));
ok(entryLines.length === rows.length && entryLines.every((l) => /^ {4}\{ "name": "[^"]+", "url": "https:\/\/[^\s"]+", "kind": "[a-z-]+"(?:, "badge": "https:\/\/[^\s"]+")? \},?$/.test(l)), "each entry is one line of the shape the names test allows");

// The page prints the file, no more.
for (const r of rows) {
  const at = own.indexOf(`href="${r.url.replace(/&/g, "&amp;")}"`);
  if (at < 0) { ok(false, `the page links ${r.name}`); continue; }
  const li = own.slice(own.lastIndexOf("<li", at), own.indexOf("</li>", at));
  const badge = r.badge ? li.includes(`href="${r.badge.replace(/&/g, "&amp;")}"`) : !/badge/.test(li);
  ok(li.includes(`>${r.name}<`) && badge, `the page links ${r.name} to its entry${r.badge ? " and to that service's badge" : ", with no badge link"}`);
}
const outside = [...own.matchAll(/<a [^>]*href="(https:\/\/[^"]+)"/g)].map((m) => m[1].replace(/&amp;/g, "&")).filter((u) => !u.startsWith(BASE));
const known = new Set(rows.flatMap((r) => [r.url, r.badge].filter(Boolean)));
ok(outside.length === known.size && outside.every((u) => known.has(u)), `every outside link in the page body is an address from the data file (${outside.length} links)`);
ok(!/<img\b/i.test(own) && !/<iframe\b|<script\b[^>]*src="https:\/\/(?!agent402)/i.test(own), "the page loads no outside image, frame or script: a badge is a plain link");
ok([...own.matchAll(/<a [^>]*href="https:\/\/[^"]+"[^>]*>/g)].every((m) => /rel="noopener"/.test(m[0])), "every outside link carries rel=noopener");

// What the page says.
ok(text.includes(LISTED_NOTE) && text.split(LISTED_NOTE).length === 2 && /not an endorsement/.test(LISTED_NOTE), "the no-endorsement line is printed once");
ok(text.includes(`as read on ${data.read}`), "the page prints the day the list was read");
ok(!/\b(endorsed by|recommended by|trusted by|approved by|certified|partner(?:s|ed)?|as seen|featured|award|top[- ]rated|best|#1|verified by|rated|grade [A-F]\b|score of)\b/i.test(text.replace(LISTED_NOTE, "")), "no sentence of ours claims an endorsement, a rank or a grade");
ok(!/\b(paid|sponsor(?:ed)?)\b/i.test(own.replace(/<[^>]+>/g, " ").replace(/our paid routes/g, "")), "the page offers no paid placement");
ok(!/\u2014|\u2013/.test(text) && !/\b\d{3,}\+? tools\b/.test(text.replace(/500\+ tools/g, "")), "house style: no dashes for punctuation, no exact tool count");
ok((html.match(/<h1\b/g) || []).length === 1 && />Where we're listed\.</.test(html), "one h1, the page's name");
const groupsShown = LISTED_GROUPS.filter((g) => rows.some((r) => r.kind === g.kind));
ok(groupsShown.every((g) => own.includes(`>${g.h}</h2>`)) && !own.includes(">Marketplaces</h2>"), "each group with an entry has its heading, and a group with none is not printed");

// AWS Marketplace follows the switch that names the listing.
{
  const on = { AWS_MARKETPLACE_LISTING_URL: "https://aws.amazon.com/marketplace/pp/prodview-example" };
  ok(listedRows({}).every((r) => r.kind !== "marketplace"), "with no listing named, the page prints no marketplace row");
  const { awsPresence } = await import("../src/aws-presence.js");
  const named = awsPresence(on);
  const withAws = listedRows(on);
  ok(named ? withAws.some((r) => r.kind === "marketplace" && r.url === named.listingUrl) : withAws.every((r) => r.kind !== "marketplace"), `the AWS Marketplace row is printed exactly while the site names that listing (${named ? "named" : "not offered on this boot"})`);
  ok(listedRows({ AWS_MARKETPLACE_LISTING_URL: "https://example.com/marketplace/pp/x" }).every((r) => r.kind !== "marketplace"), "a listing address off aws.amazon.com is never printed");
}

// Reachable.
ok(LISTED_PATH === "/listed" && /app\.get\(LISTED_PATH, \(_req, res\) => htmlCache\(res, 300, 900\)\.send\(HOSTED \? listedPage\(BASE_URL\) : operatorNoticePage\(BASE_URL, "listed"\)\)\)/.test(serverSource()), "the hosted service serves /listed (a server run by someone else does not list the hosted company's listings as its own)");
ok(ledgerFooterCompact().includes('<a href="/listed" class="mlc-fl">listed</a>'), "the footer links /listed on every page");
ok(!/href="\/listed"/.test(src("src/ledger-home.js")), "the home page body does not link it: the footer does");
ok(sitemapPages(BASE, {}).includes(`<loc>${BASE}/listed</loc>`), "the sitemap lists /listed");
ok(llmsFullTxt(BASE, {}).includes(`(${BASE}/listed)`) && !llmsTxt(BASE, {}).includes("/security"), "llms-full.txt lists /listed beside /security and /trust (the short index carries none of the three)");
ok(Array.isArray(PAGE_SOURCES["/listed"]) && PAGE_SOURCES["/listed"].includes("src/listed-places.json"), "the page's date follows its module and its data file");
ok(html.includes(`<link rel="canonical" href="${BASE}/listed"`) && /BreadcrumbList/.test(html), "the page carries its canonical address and a breadcrumb trail");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
