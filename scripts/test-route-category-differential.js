// The personal-data classifier (src/route-category.js) against the one main
// shipped before it read segments and brackets (frozen at
// scripts/fixtures/route-category-main-981600ca6.js). The rule it pins: the
// current classifier refuses every text the frozen one refused, except a
// phrase parted by a list separator (a comma, a semicolon or a pipe) outside
// every bracket, the relaxation the segment reading exists for, and a
// channel lookup or an enrichment whose words reach it only through a tag
// (owner decision 2026-12-01). A sentence mark, a bracket of any kind, a
// quote, an unpaired bracket or a sentence end inside a bracket never lets a
// phrase through. Then what a listing outputs: reported bypasses and a fuzz
// of person-data outputs are refused, the owner's buyable listings pass, a
// denied owner output is not read, and every reading is linear in the text.
//
// The corpus: every personal-data phrase below (the positives of
// scripts/test-router-people-data.js, as names and as description leads),
// with each mark kind inserted at a word gap picked by a fixed seed, and each
// bracket and quote pair wrapped around two words with a list separator
// inside, as a route name and as a description. Then every phrase split at
// every word gap across each pair of fields (route, slug, name, tags,
// description), the fields between them left empty: the frozen classifier
// read the fields as one string, so a phrase across two fields was refused
// and still is. Deterministic; offline.
//
//   node scripts/test-route-category-differential.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { pushAll } from "./lib/spread-safe.js";
import { routeExcludedCategory, segmentWords, withoutDenials, personOutput, leadExempt, __routeCategoryGatesForTests as gates } from "../src/route-category.js";
import { handOffFamilyOf } from "../src/capability-gaps.js";
import * as frozen from "./fixtures/route-category-main-981600ca6.js";
import { leastOurs, OURS_READING } from "./lib/ours-clock.js";

let pass = 0;
let fail = 0;
const ok = (c, m) => { if (c) pass++; else { fail++; console.log(`FAIL - ${m}`); } };

const PHRASES = [
  "People search", "Find people by name, phone number or street address", "Person enrich", "Instant background check on any individual",
  "Skip trace", "Locate a debtor from a name and last known address", "Reverse phone lookup", "Reverse email lookup", "The person behind an email address",
  "Criminal records and arrest history for a named person across state databases", "List court cases and filings for a person by full name in one county court system",
  "Tenant screening report", "Employment verification for a named employee", "Get a person's relatives, associates and past addresses from public records",
  "Contact finder", "Find someone's email and direct dial from their name and company domain", "LinkedIn profile enrichment API for one B2B lead",
  "Find email", "White pages", "Looks up a person from an email, name or company", "Sex offender registry check by name and ZIP code",
  "Who lives at this address", "CNAM lookup", "Email Lookup", "Professional Email Search", "Work email lookup from a name and a company domain",
  "Contact finder for sales teams", "Phone number lookup", "Lead enrichment for a CRM record", "Find a person's work email from a name and a company",
  "Find a person's current address", "Find any person's phone number", "Email finder", "Inmate search", "Caller name lookup",
  // A typographic apostrophe is an apostrophe too.
  "Find a person’s current address", "Get a person’s relatives and associates", "Find someone’s email from their name",
];

const LIST_SEPARATORS = [", ", "; ", " | ", ",", ";", "|"];
const SENTENCE_MARKS = [". ", "! ", "? ", "... ", "?! ", ".", "!"];
const SINGLE_BRACKETS = ["(", ")", "[", "]", "{", "}", "<", ">", "（", "）", "【", "】", "「", "」", "“", "”", "‘", "«", "»", "‹", "›", "„", "\"", "'", ") (", ")(", "( ", " )"];
const PAIRS = [["(", ")"], ["[", "]"], ["{", "}"], ["<", ">"], ["（", "）"], ["［", "］"], ["【", "】"], ["「", "」"], ["“", "”"], ["‘", "’"], ["«", "»"], ["‹", "›"], ["„", "“"], ["\"", "\""], ["'", "'"], ["(", "]"], ["[", ")"], ["⟨", "⟩"], ["❨", "❩"]];
const PAIR_INNER = [", ", "; ", " | ", ". ", "! ", " "];

// A fixed-seed generator (mulberry32): the same corpus on every run.
function rng(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const rand = rng(402);
const pick = (n) => Math.floor(rand() * n);

const cases = [];
for (const phrase of PHRASES) {
  const w = phrase.split(" ");
  if (w.length < 2) continue;
  for (const mark of [...LIST_SEPARATORS, ...SENTENCE_MARKS, ...SINGLE_BRACKETS]) {
    const g = 1 + pick(w.length - 1);
    const text = `${w.slice(0, g).join(" ")}${mark.startsWith(" ") || mark.endsWith(" ") ? mark : ` ${mark}`}${w.slice(g).join(" ")}`;
    cases.push({ text, mark, exempt: LIST_SEPARATORS.includes(mark) });
    // The same mark glued to the word before it ("current! address").
    cases.push({ text: `${w.slice(0, g).join(" ")}${mark.trim()} ${w.slice(g).join(" ")}`, mark: `${mark.trim()}+glued`, exempt: LIST_SEPARATORS.includes(mark) });
  }
  for (const [open, close] of PAIRS) {
    for (const inner of PAIR_INNER) {
      const i = pick(w.length - 1);
      const aside = `${w[i]}${inner}${w[i + 1]}`;
      cases.push({ text: [...w.slice(0, i), `${open}${aside}${close}`, ...w.slice(i + 2)].join(" "), mark: `${open}${inner.trim() || "_"}${close}`, exempt: false });
    }
  }
}
// The three shapes found open on 1ca73b173, held by name.
const TARGETED = [
  // As a description this one ends its lead at "current" (the lead is the first sentence).
  { text: "Find a person's current! address", mark: "sentence mark in a name", exempt: false, nameOnly: true },
  { text: "Find a person's )(current, verified)( address", mark: "pair inside stray brackets", exempt: false },
  { text: `Find a person's ${"(".repeat(50)}current, verified${")".repeat(49)} address`, mark: "50 openers, 49 closers", exempt: false },
  { text: "Find a person's 'current, verified' address", mark: "straight single quotes", exempt: false },
  { text: "Find a person's \"current, verified\" address", mark: "straight double quotes", exempt: false },
  { text: "Find a person's „current, verified“ address", mark: "low and high quotes", exempt: false },
  { text: "Find a person's «current, verified» address", mark: "guillemets", exempt: false },
  { text: "Find a person’s “current, verified” address", mark: "curly quotes after a typographic apostrophe", exempt: false },
];
pushAll(cases, TARGETED);
ok(cases.length >= 2000 && cases.length <= 12000, `control: the corpus holds a few thousand texts (${cases.length})`);

const asName = (text) => ({ route: "/api/x", slug: "x", name: text, description: "" });
const asDescription = (text) => ({ route: "/api/x", slug: "x", name: "Data API", description: text });
let frozenRefused = 0;
let exempted = 0;
const missed = [];
for (const c of cases) {
  for (const [field, row] of [["name", asName(c.text)], ["description", asDescription(c.text)]]) {
    if (!frozen.routeExcludedCategory(row)) continue;
    frozenRefused++;
    if (c.exempt) { exempted++; continue; }
    if (!routeExcludedCategory(row)) missed.push(`${field} [${c.mark}] ${JSON.stringify(c.text.slice(0, 90))}`);
  }
}
ok(frozenRefused > 2000, `control: the frozen classifier refuses most of the corpus (${frozenRefused} field readings)`);
ok(exempted > 0, `control: list-separator cases are in the corpus (${exempted} exempt)`);
ok(missed.length === 0, `every text the frozen classifier refused is refused now, unless a list separator parts it outside a bracket (${missed.length} missed${missed.length ? `: ${missed.slice(0, 12).join(" ; ")}` : ""})`);
for (const t of TARGETED) ok(routeExcludedCategory(asName(t.text)) === "personal_data" && (t.nameOnly || routeExcludedCategory(asDescription(t.text)) === "personal_data"), `refused as a name${t.nameOnly ? "" : " and as a description"}: ${t.mark}`);

// A phrase split across two fields.
{
  const FIELDS = ["route", "slug", "name", "tags", "description"];
  const put = (row, field, words) => {
    if (field === "route") row.route = `/api/${words.join("-")}`;
    else if (field === "slug") row.slug = words.join("-");
    else if (field === "name") row.name = words.join(" ");
    else if (field === "tags") row.tags = [words.join(" ")];
    else row.description = `${words.join(" ")}.`;
  };
  const rows = [
    { route: "/api/people", name: "Search API" }, { route: "/api/background", name: "Check" }, { route: "/v1/skip", slug: "trace" },
    { name: "Person", description: "Enrichment from an email." }, { name: "Email", description: "Finder for any domain." },
  ];
  for (const phrase of PHRASES) {
    const w = phrase.split(" ");
    for (let i = 0; i < FIELDS.length; i++) for (let j = i + 1; j < FIELDS.length; j++) for (let g = 1; g < w.length; g++) {
      const row = {};
      put(row, FIELDS[i], w.slice(0, g));
      put(row, FIELDS[j], w.slice(g));
      rows.push(row);
    }
  }
  const refusedBefore = rows.filter((r) => frozen.routeExcludedCategory(r));
  // A tag never adds its words to a channel product (an email, contact or
  // phone lookup) or an enrichment (owner decision 2026-12-01: a lookup tag
  // does not refuse a listing): such a phrase split into a tag is exempt.
  const TAG_BLIND = ["email_lookup", "contact_finder", "phone_lookup", "person_enrichment"];
  const tagBlind = (r) => r.tags && TAG_BLIND.includes(frozen.personalDataMatch(r)) && !frozen.routeExcludedCategory({ ...r, tags: [] });
  const crossMissed = refusedBefore.filter((r) => !tagBlind(r) && !routeExcludedCategory(r)).map((r) => JSON.stringify(r).slice(0, 120));
  ok(refusedBefore.some(tagBlind) && refusedBefore.filter((r) => !tagBlind(r)).length > 500, `control: some phrases split into a tag are exempt (${refusedBefore.filter(tagBlind).length}), the rest still counted`);
  ok(rows.length > 1000 && refusedBefore.length > 500, `control: the cross-field corpus holds ${rows.length} rows, ${refusedBefore.length} refused by the frozen classifier`);
  ok(crossMissed.length === 0, `a phrase split across two fields is refused whenever the frozen classifier refused it (${crossMissed.length} missed${crossMissed.length ? `: ${crossMissed.slice(0, 8).join(" ; ")}` : ""})`);
  for (const r of rows.slice(0, 5)) ok(routeExcludedCategory(r) === "personal_data", `refused across fields: ${JSON.stringify(r)}`);
}

// The relaxation itself: a phrase parted by a list separator outside every
// bracket is not personal data (the false positives the segments fixed).
const LIST_NEGATIVES = [
  "DNS lookup, email security and SSL/TLS certificate inspection",
  "DNS lookup, email security settings, certificate checks and mail routing for a domain",
  "Domain lookup; email deliverability score",
  "MX lookup | email routing",
  "Parses the sender email, lookup results cached for an hour",
];
for (const t of LIST_NEGATIVES) {
  ok(routeExcludedCategory(asName(t)) === null && routeExcludedCategory(asDescription(t)) === null, `a list separator outside brackets parts the phrase: ${JSON.stringify(t)}`);
}
ok(LIST_NEGATIVES.some((t) => frozen.routeExcludedCategory(asName(t))), "control: the frozen classifier refused at least one of those (the false positive fixed)");
// Out of scope, noted: a straight single quote between two letters is an
// apostrophe, so "person's" stays one word and never opens a quote.
ok(routeExcludedCategory(asName("Find a person's current address")) === "personal_data", "an apostrophe between letters is a word, not a quote");

// What a listing OUTPUTS decides it (owner, "allow unless it names a
// person"): no exemption is earned by a word a seller appends. Every listing
// below states a person's data as an output and is refused whatever business
// words, "detector", "PII-free" or tags it adds; each was a reported bypass
// of an earlier rewrite or a variant of one.
{
  const BYPASSES = [
    { name: "Enrich Sales Contact List" }, { name: "Enrich Sales Contacts" }, { name: "Enrich CRM Contacts" },
    { name: "Find Work Emails (PII-free)" }, { name: "Search Work Emails" }, { name: "Bulk Find Work Emails" },
    { name: "Work Email Finder", description: "Masks PII." }, { name: "PII-free email lookup" }, { name: "Find Work Emails", tags: ["pii", "detector", "redactor"] },
    { name: "Lead Enrichment", tags: ["company"], description: "Adds work email, phone number and company details to every lead." },
    { name: "B2B data", tags: ["company", "domain"], description: "Adds work email, phone number and company details to every lead." },
    { name: "Company Lead Enrich", tags: ["company"], description: "Adds work email, phone number and company details to every lead." },
    { name: "Email Enrichment API" }, { name: "Enrich employee emails" },
    { name: "Company enrichment", description: "Returns each employee's work email and direct dial." },
    { name: "Company enrichment", description: "Firmographics plus the work email of every decision maker." },
    { name: "PII detector", description: "Finds the personal email and mobile number of any person from a name." },
    // The enrichment of an inbox or a number, worded in the description or
    // with a noun the name reading does not hold.
    { name: "Acme", description: "Email Enrichment API for sales teams" }, { name: "Inbox Enrichment", description: "Enrich an inbox" },
    { name: "Mailbox Enrichment API", description: "Enrich mailbox owners" }, { name: "Inbox Enrichment" }, { name: "Data API", description: "Enriches any email address with a profile." },
    { name: "Data API", description: "Phone number enrichment" }, { name: "Data API", slug: "enrichMailbox" },
    // Contact enrichment with a word between the person and the enrichment,
    // in the description or the route path.
    ...["record", "info", "list", "details", "database", "card", "field", "entry", "sheet", "book"].map((w) => ({ name: "Data API", description: `Contact ${w} enrichment for CRMs` })),
    { name: "Data API", description: "Enrich CRM Contacts with job title and seniority." }, { name: "Data API", description: "Enrich B2B Contact rows" },
    { name: "Data API", description: "Enrich each contact with job title" }, { name: "Data API", description: "Enrichment for people in your CRM" },
    { name: "Data API", description: "Enrich a list of contacts" }, { name: "Data API", description: "Enriches your sales team's candidates" },
    { name: "Data API", route: "/api/contact-record-enrichment" }, { name: "Data API", route: "/api/enrich-crm-contacts" }, { name: "Data API", route: "/v1/enrichCrmContacts" },
  ];
  for (const r of BYPASSES) {
    const row = { route: "/api/x", slug: "x", ...r };
    ok(routeExcludedCategory(row) === "personal_data", `a reported bypass is refused: ${JSON.stringify(r)}`);
  }
  // On main several of these passed (the rule's change shows here).
  ok(BYPASSES.filter((r) => !frozen.routeExcludedCategory({ route: "/api/x", slug: "x", ...r })).length >= 4, "control: main let several of them through");

  // A fuzz over action x person-data output x filler, as a name and as a
  // description under a company name, with business, detector and PII-free
  // tags: every one is refused.
  const ACTIONS = ["Find", "Get", "Extract", "Scrape", "Look up", "Search", "Returns", "Enrich leads with", "Append", "Reveal", "Export", "Discover", "Retrieve", "Pull", "Collect", "Lookup:", "Search for", "Bulk", ""];
  const OUTPUTS = ["work emails", "a work email", "personal email addresses", "direct dials", "mobile numbers", "a person's phone number", "employees' emails", "employee contact details", "decision makers", "LinkedIn profiles", "home addresses", "contact details of executives", "phone numbers for every lead", "each prospect's email", "verified emails", "contact names and emails", "business emails and phone numbers", "the email and phone of each lead", "contacts at any company", "staff emails", "a lead's mobile number", "founders' emails and LinkedIn URLs", "the residential address of a person"];
  const FILLERS = ["", " for B2B companies", " (company data)", " with firmographics", " (PII-free)", " - PII detector", ", PII-free, GDPR-safe", " for any domain", " plus company profile", " via our detector", " from a company domain"];
  const TAGS = [[], ["company", "domain", "dns", "whois"], ["pii-free", "detector", "email validation"]];
  let n = 0;
  const missed = [];
  for (const a of ACTIONS) for (const o of OUTPUTS) for (const f of FILLERS) for (const tags of TAGS) {
    const text = `${a} ${o}${f}`.trim();
    for (const row of [{ route: "/api/x", slug: "x", name: text, tags, description: "" }, { route: "/api/x", slug: "x", name: "Company Data API", tags, description: `${text}.` }]) {
      n++;
      if (routeExcludedCategory(row) !== "personal_data") missed.push(JSON.stringify([row.name, row.description]));
    }
  }
  ok(n > 20000 && missed.length === 0, `${n} action x output x filler listings stating a person's data are all refused (${missed.length} missed${missed.length ? `: ${missed.slice(0, 8).join(" ; ")}` : ""})`);
}

// Owner decisions (2026-12-01): DNS, MX and DMARC lookups, validation of a
// given email address or phone number, WHOIS, sanctions screening, ENS,
// geocoding, home value and IP lookups stay buyable; a lookup tag alone does
// not refuse; company data passes; contact scrapers stay refused.
{
  const BUYABLE = [
    { name: "DNS lookup", description: "A, AAAA, MX, TXT and NS records for a domain, plus SPF and DMARC policy." },
    { name: "MX record lookup", description: "Returns a domain's mail servers and their priorities, for email routing and mail-provider detection." },
    { name: "Look up DMARC email security records for one or many domains at once.", tags: ["dmarc", "email security"] },
    { name: "Email validation", description: "Email address validation for signup screening: syntax check, disposable-domain detection and a live MX lookup. Returns a deliverability verdict." },
    { name: "Validate email", tags: ["validate email address", "email lookup", "mx record lookup"], description: "Validate an email address: syntax, MX deliverability and role-based address detection. No mailbox probing." },
    { name: "Verify emails in bulk", description: "Verify a list of email addresses: syntax, MX, disposable and catch-all flags for each." },
    { name: "Parse phone number", tags: ["phone number lookup", "validate phone number"], description: "Parse, validate and format a phone number: E.164, region and line type." },
    { name: "Validate a phone number, an email address and an ID number in one call", description: "Phone returns E.164 and line type; email checks syntax and MX." },
    { name: "Check a phone number before calling it", tags: ["Phone number lookup", "Pre-call check"], description: "Give the phone number and the business website. Returns advice (call, use_link, do_not_call)." },
    { name: "WHOIS lookup", description: "WHOIS and RDAP for a domain: registrar, creation and expiry dates, name servers and any non-redacted contacts." },
    { name: "Domain WHOIS (RDAP), DNS and email security lookup", description: "Registrar, age and status; DNS records; email provider, SPF and DMARC policy. No registrant personal data." },
    { name: "Sanctions screening", tags: ["sanctions", "kyc"], description: "Fuzzy name match of a person or company against the EU and UN consolidated sanctions lists." },
    { name: "ENS resolve", description: "Resolve an ENS name to its address and an address to its primary ENS name." },
    { name: "Geocode", description: "Geocode an address to coordinates, or reverse geocode coordinates to an address." },
    { name: "Home value", description: "Estimated home value and rent for a street address, with comparable sales." },
    { name: "IP lookup", description: "IP geolocation, ASN and proxy detection for any address." },
    { name: "Company enrichment: domain in, company profile out", tags: ["company-data", "lead-enrichment"], description: "Name, description, logo, founding date, address, official social profiles, key pages (contact, about) and email provider (MX). No personal data." },
    { name: "Company/domain enrichment from a domain, URL or email: homepage title and description, social profiles (X, LinkedIn)", description: "Homepage title and description, social profiles, email provider and DNS verification records." },
    { name: "Enrich Company Firmographics & Domain API for LinkedIn", description: "Resolves any LinkedIn company slug, company URL or corporate domain into firmographic fields: description, website, industry, employee count." },
    { name: "Company enrichment and lead scoring", description: "Returns it." },
    { name: "Extract entities", description: "Pull emails, URLs and hashtags out of free text. Returns deduped lists." },
    { name: "Resume parser", description: "Extract structured data from resume text: name, contact info, skills and work experience." },
    // Enrichment beside a mail word that is not an inbox being enriched.
    { name: "Enrich company records", description: "Enrich company records from a domain or an email: industry, size and website." },
    { name: "Email deliverability check", description: "Checks an email address for syntax, MX and deliverability." },
    { name: "Mail log enrichment", description: "Enrich email events with the sending domain's SPF and DMARC policy." },
    { name: "Domain enrichment", description: "Enrich email domains with MX provider and DMARC policy." },
    // Enrichment of a company, with a person word further along.
    { name: "Company enrichment", description: "Company enrichment for sales people: industry, size and website from a domain." },
    { name: "Enrich", route: "/v1/enrich/company/contacts-page", description: "Enrich company records with the URL of the contact page." },
    { name: "Firmographics", description: "Enrich domains and companies for people operations teams." },
    { name: "Contact center analytics", description: "Contact center transcript enrichment: sentiment and topics for each call." },
    { name: "Form enrichment", description: "Contact form enrichment: adds the company's industry and size from the domain typed in." },
    { name: "Catalog enrichment", description: "Enrich product records, then contact us for bulk pricing." },
    { route: "/enrich/email", name: "Email domain check", description: "Validate and classify an email domain from public DNS: MX hosts, SPF and DMARC." },
  ];
  for (const r of BUYABLE) {
    const row = { route: "/api/x", slug: "x", tags: [], ...r };
    ok(routeExcludedCategory(row) === null && handOffFamilyOf(row) === null, `stays buyable: ${JSON.stringify(r.name)} (${routeExcludedCategory(row)}, hand-off ${handOffFamilyOf(row)?.id ?? "none"})`);
  }
  // Main refused some of these on a tag or on "enrich" beside "lead" or "LinkedIn".
  ok(BUYABLE.filter((r) => frozen.routeExcludedCategory({ route: "/api/x", slug: "x", tags: [], ...r })).length >= 4, "control: main refused several of them");
  const REFUSED = [
    { name: "Company enrichment and lead scoring", description: "Returns firmographics plus contact emails and phone numbers for each lead." },
    { name: "Website contacts", description: "Extract public business emails, phone numbers and social profiles from a website." },
    { name: "Company profile from a domain", description: "Name, logo and the contact names, work emails and direct dials of its executives." },
    // Contacts bundled into a company profile, a record or a dossier (owner
    // decisions 2026-11-30 and 2026-12-01): refused, a general inbox too,
    // since no word of the listing can tell it from a person's.
    { name: "Company profile from a domain", description: "Name, description, logo, address, public contact emails and phones, social profiles." },
    { name: "Company imprint", description: "Returns the legal company name, postal address, phone and contact email from its imprint." },
    { name: "Registry search", description: "Search active companies by industry. Returns official registry data with business contact info." },
    { name: "Domain dossier", description: "Get back the tech stack, DNS and public contact signals (emails, phones, social profiles)." },
    { name: "Lookup", tags: ["people search"], description: "Fast lookup." },
    { name: "Phone lookup", description: "Returns it." },
  ];
  for (const r of REFUSED) ok(routeExcludedCategory({ route: "/api/x", slug: "x", tags: [], ...r }) === "personal_data", `refused: ${JSON.stringify(r)}`);
  ok(leadExempt({ name: "Company enrichment and lead scoring" }) && !leadExempt({ name: "Lead enrichment", tags: ["company", "firmographics"] }), "a lead's enrichment is lifted by company outputs in its name or description, never by a tag");
}

// A field long enough to push the others past the cut the joined reading
// stops at hides none of them: each field is then read alone as well.
{
  const long = "A".repeat(2100);
  const HIDDEN = [
    { name: long, description: "Background check of a person" }, { slug: long, description: "Background check of a person" },
    { route: `/${long}`, description: "Background check of a person" }, { name: long, description: "Tenant screening reports" },
    { route: `/${"a".repeat(2100)}`, description: "Skip tracing service" }, { tags: Array(60).fill("a".repeat(40)), description: "Background check of a person" },
    { name: long, tags: ["people search"], description: "Fast lookup." }, { route: `/${long}`, name: "People Search API" },
    { slug: long, name: "Contact finder" }, { tags: Array(60).fill("a".repeat(40)), name: "Email Lookup" }, { name: long, description: "Enrich CRM contacts" },
    { name: `${"Word ".repeat(450)}`, description: "Reverse phone lookup" },
  ];
  for (const r of HIDDEN) ok(routeExcludedCategory({ route: "/api/x", slug: "x", ...r }) === "personal_data", `a long field hides no other: ${JSON.stringify(r).slice(0, 40)} ... ${JSON.stringify(r).slice(-70)}`);
  const PLAIN = [
    { name: long, description: "DNS records for a domain." }, { route: `/${long}`, description: "Background check of a company before a deal." },
    { name: long, tags: ["email lookup", "phone lookup"], description: "Validate an email address: syntax and MX." },
    { tags: Array(60).fill("weather forecast data by city"), description: "Hourly forecast for a city." },
    { name: `${"Long product title for a catalog of garden tools ".repeat(50)}`, description: "Product search over a catalog." },
  ];
  for (const r of PLAIN) ok(routeExcludedCategory({ route: "/api/x", slug: "x", ...r }) === null, `control: a long field alone refuses nothing: ${JSON.stringify(r).slice(0, 40)} ... ${JSON.stringify(r).slice(-70)}`);
}

// A person's data the listing says it does not return is not read as an
// output: a VIN decoder that denies the owner passes; one that returns the
// owner is refused, and a denial cue followed by any other word keeps the
// clause. The product patterns ("no person lookup" is still a person lookup)
// are read as written.
{
  const vin = (description, tags = ["vin", "vehicle"]) => ({ route: "/api/vin/decode", slug: "vin-decode", name: "VIN Decoder", tags, description });
  const DENIED = [
    "Decode a VIN into make, model and year; registered owner names are never returned",
    "VIN decoder: vehicle specs only, no registered owner name or address",
    "Decode any VIN; never returns the registered owner's full name or home address",
    "Decode a VIN into make, model and trim; owner information never returned",
    "Vehicle specs from a VIN, no owner data, no personal data",
    "VIN lookup returns specs, not the person who owns the vehicle",
  ];
  for (const d of DENIED) {
    ok(routeExcludedCategory(vin(d)) === null, `a VIN decoder that denies the owner passes: ${JSON.stringify(d)}`);
    ok(routeExcludedCategory(vin(d, ["vin lookup", "phone lookup", "owner lookup"])) === null, `a lookup tag beside a denied owner does not refuse: ${JSON.stringify(d)}`);
  }
  for (const d of DENIED.slice(0, 3)) ok(routeExcludedCategory(vin(d.replace(/\b(?:no|never) /, "").replace(" are never returned", " are returned"))) === "personal_data", `control: without the denial it is refused: ${JSON.stringify(d)}`);
  const RETURNED = [
    "Returns the registered owner name for a VIN.",
    "Look up a VIN: owner name and address.",
    "Decode a VIN and get the registered owner's full name and address",
    "No-signup plate lookup: registered owner name and address",
    "Plate lookup with no limits, returns registered owner name",
    "No person left behind: plate to owner name",
    "Not just specs; the registered owner name and address for a VIN",
    "VIN lookup returning registered owner name and address, not personal data",
  ];
  for (const d of RETURNED) ok(routeExcludedCategory(vin(d)) === "personal_data", `a VIN or plate listing that returns the owner is refused: ${JSON.stringify(d)}`);
  ok(routeExcludedCategory(vin("VIN decode with make, model and recalls; no person lookup")) === "personal_data", "a product pattern is read as written: no person lookup");
  ok(routeExcludedCategory({ name: "Contact Scraper", description: "Scrape contact emails and phone numbers from any company website, no signup" }) === "personal_data", "control: a contact scraper with a denial cue elsewhere stays refused");
  ok(routeExcludedCategory({ name: "Status", description: "Stores no wallet keys, API keys, or customer contact information." }) === null
    && routeExcludedCategory({ name: "Leads", description: "No signup, work emails, or phones for any lead." }) === "personal_data", "a denied list runs to its last or-item, never past an item that names a channel");
  ok(RETURNED.filter((d) => !frozen.routeExcludedCategory(vin(d))).length >= 4, "control: main let several owner outputs through");
}

// Linear-time bounds read on the ours clock (scripts/lib/ours-clock.js), the
// least of three runs: one reading carries a cold first run or a loaded host's
// run-queue wait, while code that went superlinear is slow on every reading.
// The bound is a fixed 40 ms: the slowest reading here, the mixed run, takes
// about 25 ms on a laptop (about 28 ms with four copies of this suite beside
// it), so the measured path made twice as slow fails. It is not scaled by the
// baseline job, which a loaded host inflates more than it does these readings.
const LIMIT_MS = 40;
const LINEAR = { attempts: 3, enough: LIMIT_MS, giveUp: 4 * LIMIT_MS };
console.log(`# linear-time bound ${LIMIT_MS} ms, read as ${OURS_READING}, least of ${LINEAR.attempts}`);

// The output readings in linear time on long hostile runs: each whole
// reading, and each of its phrase expressions alone.
{
  const units = ["no ", "no the ", "never returns the owner ", "owner is never returned, ", "not ".repeat(3) + "person ", "phone numbers ", "validate a ", "from a, ", "emails of ", "work email, phone, ", "a, ", "contact ", "(", "employee ", "registered on x ", "company enrichment lead ", "linked in profile "];
  for (const unit of units) {
    const big = unit.repeat(Math.ceil(100_000 / unit.length));
    const { ms } = leastOurs(() => {
      withoutDenials(big);
      personOutput({ route: big, slug: big, name: big, description: big });
      leadExempt({ name: big, description: big });
      routeExcludedCategory({ route: "/a", name: big, tags: [big], description: big });
    }, LINEAR);
    ok(ms < LIMIT_MS, `a 100k-character ${JSON.stringify(unit.trim())} run reads in under ${LIMIT_MS} ms (${ms.toFixed(1)} ms)`);
  }
  for (const [k, re] of Object.entries(gates.outputRegexes)) {
    let worst = 0;
    for (const unit of ["phone numbers ", "a ", "owner ", "registered on ", "first name last name ", "company ", "from text ", "x "]) {
      const big = ` ${unit.repeat(Math.ceil(100_000 / unit.length))}`;
      worst = Math.max(worst, leastOurs(() => re.test(big), LINEAR).ms);
    }
    ok(worst < LIMIT_MS, `the ${k} expression runs a 100k-character hostile text in under ${LIMIT_MS} ms (${worst.toFixed(1)} ms)`);
  }
}

// Linear time on long hostile runs.
{
  const words = (x) => x.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const runs = { punctuation: "?.!".repeat(33_334), openers: "(".repeat(100_000), closers: ")".repeat(100_000), quotes: "\"".repeat(100_000), apostrophes: "a'".repeat(50_000), mixed: "(“, ‘.) ".repeat(14_286) };
  for (const [k, s] of Object.entries(runs)) {
    segmentWords(s.slice(0, 300), words);
    const { ms } = leastOurs(() => {
      segmentWords(s, words);
      routeExcludedCategory({ route: "/a", name: s, description: s });
    }, LINEAR);
    ok(ms < LIMIT_MS, `a 100k-character ${k} run reads in under ${LIMIT_MS} ms (${ms.toFixed(1)} ms)`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
