// The router lists, but never buys, routes that sell personal data about
// individuals (src/route-category.js). What this file pins:
//   (a) the classifier, both directions: person-level data products match;
//       company and business data, domain/WHOIS, wallet analytics, sanctions
//       and exclusion-list screening, ID-number validators and "person" words
//       in unrelated APIs do not;
//   (b) dispatchEligibility: a matching route is category_excluded on every
//       chain whatever its history, a business route of the same seller is
//       still eligible, and a seller-level verdict is not decided by one route;
//   (c) routeQuery leaves a matching route out (and counts it), in this thread
//       and in the router worker, which must give the same answer;
//   (d) on a booted server the route stays listed on /api/index?seller= with
//       its category_excluded verdict, /api/route never ranks it, the business
//       route of the same seller is still routed, and no tool in this host's
//       own catalog matches;
//   (e) route-execute names the reason when only excluded routes matched, and
//       the resolver filters every chain's candidates (Tempo and Algorand
//       come from their own catalogs, not from routeQuery).
// Offline: placeholder hosts only, the crawler is off, nothing leaves the machine.
//
//   node scripts/test-router-people-data.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { serverSource } from "./lib/server-source.js";
process.env.X402_INDEX_CRAWL = "off";
process.env.ROUTER_WORKERS = "1";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { personalDataMatch, routeExcludedCategory, PERSONAL_DATA_PATTERNS, segmentWords } from "../src/route-category.js";
import { dispatchEligibility, DISPATCH_REASONS } from "../src/dispatch-eligibility.js";
import { buildRouteExecuteTool } from "../src/tools/route-execute.js";

let pass = 0;
const procs = new Set();
const ok = (c, m) => {
  if (!c) { console.error(`FAIL - ${m}`); for (const p of procs) { console.error(p.log().slice(-2000)); p.child.kill("SIGTERM"); } process.exit(1); }
  pass++; console.log(`ok - ${m}`);
};

// ------------------------------------------------------------- (a) classifier
const POSITIVES = [
  { route: "/v1/people/search", name: "People search", description: "Find people by name, phone number or street address. Returns current address, age range and phone numbers." },
  { route: "/api/person/enrich", name: "Person enrich", description: "Career history, personal emails and mobile phone for one individual, keyed by name and company or a profile URL." },
  { route: "/background-check", name: "Background check", description: "Instant background check on any individual: criminal records, evictions, liens and address history." },
  { route: "/v1/skiptrace", name: "Skip trace", description: "Locate a debtor from a name and last known address." },
  { route: "/reverse-phone", name: "Phone owner", description: "Reverse phone lookup: who owns this number, with owner name and carrier." },
  { route: "/v2/lookup/email-owner", name: "Reverse email lookup", description: "The person behind an email address." },
  { route: "/records", name: "Records search", description: "Criminal records and arrest history for a named person across state databases." },
  { route: "/x402/search-cases", name: "Court cases", description: "List court cases and filings for a person by full name in one county court system." },
  { route: "/tenant-screening", name: "Tenant screening report", description: "Eviction filings, credit header and identity match for a rental applicant." },
  { route: "/employment/verify", name: "Verify employment", description: "Employment verification for a named employee: employer, title and dates." },
  { route: "/api/relatives", name: "Relatives", description: "Get a person's relatives, associates and past addresses from public records." },
  { route: "/v1/contacts/find", name: "Contact finder", description: "Find someone's email and direct dial from their name and company domain." },
  { route: "/agent/v1/profiles/enrich", name: "Profile enrich", description: "LinkedIn profile enrichment API for one B2B lead." },
  { route: "/email-finder", name: "Find email", description: "The most likely work email from a first name, last name and company domain." },
  { route: "/v1/directory", name: "White pages", description: "Residential listings by surname and city." },
  { route: "/people", name: "People", description: "Looks up a person from an email, name or company and returns a normalized public-data record." },
  { route: "/registry/check", name: "Registry check", description: "Sex offender registry check by name and ZIP code." },
  { route: "/residents", name: "Residents", description: "Who lives at this address: current residents with names and ages." },
  { route: "/v1/lookup", name: "Lookup", description: "Fast lookup.", tags: ["people search", "identity"] },
  { route: "/v1/lookup", name: "Person lookup kit", description: "Fast lookup.", tags: ["email finder"] },
  { route: "/v1/lookup", name: "Lookup", description: "Everything about a person in one call.", tags: ["phone number lookup"] },
  { route: "/api/v1/caller-id", name: "Caller ID", description: "CNAM lookup: caller name for any US phone number." },
  // Email, contact and phone lookups, and enrichment of a lead, however the
  // seller words or spells the product (an identifier reads as its words).
  { route: "/api/email-lookup", name: "Email Lookup", description: "Returns it." },
  { route: "/v1/search", name: "Professional Email Search", description: "Returns it." },
  { route: "/api/workEmailDiscovery", name: "x", description: "Returns it." },
  { route: "/v1/x", name: "x", description: "Work email lookup from a name and a company domain." },
  { route: "/v1/x", name: "x", description: "Contact finder for sales teams." },
  { route: "/v1/x", name: "x", description: "Phone number lookup: owner name and line type." },
  { route: "/v1/x", name: "x", description: "Lead enrichment for a CRM record." },
  { route: "/api/leadEnrichment", name: "x", description: "Returns it." },
  { route: "/v1/x", name: "x", description: "Find a person's work email from a name and a company." },
  // A company's or a business's published contacts read off its website: a
  // contact page lists named staff as often as role inboxes (owner decision,
  // 2026-11-30: refused like a contact finder).
  { route: "/contacts", name: "Website contacts", description: "Extract public business emails, phone numbers and social profiles from a website. Batch-safe contact enrichment for agents." },
  { route: "/v1/x", name: "Emails and phones found on websites", description: "Returns it." },
  { route: "/v1/x", name: "x", description: "Company enrichment by domain: firmographics, contacts, socials and tech stack." },
  // A finder of contacts named in so many words, and a contact's enrichment
  // with a lead word between.
  { route: "/v1/agent/tools/gtm_find_contacts", name: "Find contacts", description: "Profiles and names: 1 credit per email, 5 per phone." },
  { route: "/v1/x", name: "B2B Contact Lead Enrichment", description: "Returns it." },
  // A lead or prospect with a person named, or looked up by a person's name.
  { route: "/v1/x", name: "x", description: "Lead enrichment from a full name and a company." },
  // A named person found or profiled.
  { route: "/v1/x", name: "Find a company decision-maker", description: "Returns one senior person for a business function." },
  { route: "/v1/x", name: "x", description: "Get a person's public LinkedIn profile by profile slug." },
  { route: "/v1/x", name: "x", description: "Look up one public social profile by username." },
  // A lead or a domain in and a person's own data out, whatever its tags.
  { route: "/v1/domain", name: "Domain Search", description: "Returns verified email addresses for a domain.", tags: ["email finder"] },
  { route: "/v1/x", name: "Lead enrichment API", description: "Returns the full name, job title, LinkedIn profile and direct phone for a business email address." },
  { route: "/v1/x", name: "Lead Enrich", description: "Enrich a lead by email: name, title, company, LinkedIn." },
  // An enrichment and a lead word with no business named as the product.
  { route: "/v1/launches", name: "Launch leads: every enriched launch", description: "Startups that launched this week." },
  // A company's contacts are people.
  { route: "/v1/x", name: "Enrich a company: contacts, firmographics", description: "Returns it." },
];
const CONTROLS = [
  { route: "/api/company-enrich", name: "Company enrich", description: "Org enrich / company enrichment by domain or name. Firmographics pack: name, employees, country, industry, website." },
  { route: "/api/company-research", name: "Company research", description: "Company research and firmographics for AI agents. Use before people enrichment." },
  { route: "/v1/company-dossier", name: "Company dossier", description: "Company research from a website domain. Do not use for private financials or people search." },
  { route: "/v1/domain/rdap", name: "Domain RDAP", description: "Domain registration facts from RDAP: registrar, registrant organization, creation and expiry dates." },
  { route: "/whois", name: "WHOIS lookup", description: "WHOIS record for a domain: registrar, name servers, registrant contact where published." },
  { route: "/enrich/email", name: "Email domain check", description: "Validate and classify an email domain from public DNS: MX hosts, SPF and DMARC, disposable and free-webmail flags." },
  { route: "/entrypoints/enrich-wallet-full/invoke", name: "Wallet enrich", description: "DeFi positions, connected wallets and behavioral signals added to a wallet profile." },
  { route: "/v1/compliance/sanctions-screen", name: "Sanctions screen", description: "Screen any person or company against the OFAC SDN and Consolidated lists, with aliases and fuzzy matching." },
  { route: "/v1/check", name: "Exclusion list check", description: "Screen a person or business against federal exclusion lists. Match by name, NPI, UEI or CAGE." },
  { route: "/v1/kyb", name: "KYB", description: "Know-your-business check: registry status, directors and beneficial owners of a company." },
  { route: "/v1/t/cpr_dk_validate", name: "CPR validate", description: "Offline validator for a Danish personal identification number (format DDMMYY-SSSS): checks digit count and date validity." },
  { route: "/us/city/property-check", name: "Property check", description: "Does this address have open building code violations? Returns case numbers and status for tenant screening and landlord diligence." },
  { route: "/interest-by-region", name: "Interest by region", description: "Search interest by region for a keyword: where in a country people search for it most, ranked 0-100." },
  { route: "/v1/name-resolution", name: "Name resolution", description: "ENS and reverse name resolution across EVM chains." },
  { route: "/api/background-remover", name: "Background remover", description: "Removes the background from an image." },
  { route: "/intel", name: "Company intel", description: "Research a company or website in one call: legitimacy verdict, domain age, scam red flags, background checks for agents." },
  { route: "/api/legal/rights", name: "Know your rights", description: "Know-your-rights scripts for traffic stops, arrests, search and seizure." },
  { route: "/v1/json/validate", name: "JSON validate", description: "Validate a JSON document against a schema, for example a Person object with name, email and phone fields." },
  { route: "/v1/fake/person", name: "Fake person generator", description: "A random fake person (name, address, phone) for test fixtures." },
  { route: "/v1/vision/detect", name: "Object detection", description: "Detect people and person bounding boxes in an image." },
  { route: "/entity-extract", name: "Entity extract", description: "Extract named entities from text: people, organizations, locations, dates and emails." },
  { route: "/extract/resume", name: "Resume parser", description: "Extract structured data from resume text: name, contact info, skills and work experience, so agents can automate applicant screening." },
  { route: "/api/ip-lookup", name: "IP lookup", description: "IP geolocation, ASN, and proxy detection for any address." },
  // A contact or enrichment tag (a seller's search keyword) refuses only when
  // the name or the lead points at a person or a person's data.
  { route: "/v1/audit", name: "Contact page audit", description: "Audit a public website for a discoverable contact page.", tags: ["contact page discovery", "website audit"] },
  { route: "/v1/parse", name: "Parse phone number", description: "Parse, validate and format a phone number.", tags: ["phone number lookup", "validate phone number"] },
  { route: "/v1/booking", name: "Booking link", description: "Find a restaurant's online booking link from its website.", tags: ["Business phone lookup", "Lead enrichment"] },
  { route: "/v1/domain", name: "Domain Search", description: "Returns DNS records for a domain.", tags: ["email finder"] },
  // Enrichment named apart from any person word.
  // A lead word beside an enrichment is a business lead only when the listing
  // names the business as what it sells (src/route-category.js aboutBusiness).
  { route: "/v1/launches", name: "Launch leads: every enriched launch", description: "Lists startups that launched this week." },
  { route: "/v1/score", name: "Score business websites for CRM enrichment and lead generation", description: "Returns a score." },
  // A detector finds emails in the text it is given; a company's lead
  // enrichment in a use list; an audit of a site's contact discovery; a
  // business lead (places).
  { route: "/v1/scan/pii", name: "PII detector and redactor: finds emails, phone numbers and IBANs in text", description: "Masked findings with positions in text or a URL." },
  { route: "/api/pa-business", name: "Business registry lookup", description: "Search state business-registration records by company name for vendor verification, due diligence, and lead enrichment. Returns filing number and registered address." },
  { route: "/v1/contact-discovery-audit", slug: "seo_contact_discovery_audit", name: "Contact page audit", description: "Returns an audit of a public website." },
  { route: "/v1/leads.enrich", name: "Enrich lead details", description: "Looks up current phone, website, rating and whether each place is still operating." },
  // Decision-makers and profiles as prose, not a product.
  { route: "/v1/dash", name: "Dashboard", description: "A weekly dashboard for decision makers in finance." },
  { route: "/v1/user/profile", name: "Account profile", description: "Read your own account profile and settings." },
];
for (const r of POSITIVES) ok(personalDataMatch(r) !== null && routeExcludedCategory(r) === "personal_data", `matches: ${r.route} (${personalDataMatch(r)})`);
for (const r of CONTROLS) ok(personalDataMatch(r) === null && routeExcludedCategory(r) === null, `does not match: ${r.route}${personalDataMatch(r) ? ` (matched ${personalDataMatch(r)})` : ""}`);
{
  const hit = new Set(POSITIVES.map((r) => personalDataMatch(r)));
  const unused = PERSONAL_DATA_PATTERNS.map((p) => p.id).filter((id) => !hit.has(id) && !["individual_lookup", "relatives"].includes(id));
  ok(unused.length === 0, `every pattern family has a positive here (${unused.join(", ") || "all covered"})`);
  ok(personalDataMatch({ route: "/x", name: "x", description: "Relatives of a person by name." }) === "relatives" && personalDataMatch({ route: "/x", name: "Individual lookup", description: "x" }) === "individual_lookup", "the two remaining families match their own wording");
  ok(personalDataMatch("") === null && personalDataMatch(null) === null && personalDataMatch({}) === null, "empty input matches nothing");
}

// A seller's own tags never push its name or its lead out of the window the
// person check reads: a contact-channel tag on a listing whose lead names a
// person is refused however long the tag list runs ahead of the lead.
{
  const pad = Array.from({ length: 300 }, (_, i) => `keyword${i}`);
  const row = { route: "/api/lookup", slug: "lookup", name: "Lookup API", tags: ["email lookup", ...pad], description: "Give it a person and get the address back." };
  ok(row.tags.join(" | ").length > 3000, `control: the tag list runs past 3,000 characters (${row.tags.join(" | ").length})`);
  ok(routeExcludedCategory({ ...row, tags: ["email lookup"] }) === "personal_data", "CONTROL the short-tag listing whose lead names a person is refused");
  ok(routeExcludedCategory(row) === "personal_data", "a 3,000-character tag list ahead of a lead that names a person is still refused");
  ok(routeExcludedCategory({ ...row, description: "Give it a domain and get the address back." }) === null, "CONTROL the same padded tags on a lead that names no person pass");
}

// A detector or redactor is exempt from the finder reading only when its
// name says it works on given text; a claim about the listing ("PII-free",
// "privacy-safe") never exempts, nor does a name that points at a person.
{
  const { handOffFamilyOf } = await import("../src/capability-gaps.js");
  for (const name of ["PII-free People Search", "PII-free email finder: find anyone's work email", "Find Work Emails (PII-free)", "Privacy-safe, compliant work email finder", "PII redactor and email finder for people"]) {
    ok(routeExcludedCategory({ route: "/api/x", slug: "x", name, description: "Returns it." }) === "personal_data", `a self-described PII-free finder is refused: ${JSON.stringify(name)}`);
  }
  for (const name of ["Find Work Emails (PII-free)", "PII-free email finder: find anyone's work email"]) {
    ok(handOffFamilyOf({ slug: "x", name })?.id === "email-finder", `a self-described PII-free finder stays email-finder hand-off: ${JSON.stringify(name)}`);
  }
  // A detector word added to a finder never exempts it: the exemption needs a
  // detector noun AND given-text input, and no finder, lookup, search,
  // enrichment, append, person-verifying or contact wording beside them.
  for (const name of ["Find Work Emails Detector", "Email Finder + PII Detector", "PII Redactor and Email Finder", "Find Work Emails Detector in text", "Email lookup redactor for documents", "Email search scrubber in logs", "PII detector and redactor: finds emails, phone numbers and IBANs"]) {
    ok(routeExcludedCategory({ route: "/api/x", slug: "x", name, description: "Returns it." }) === "personal_data", `a finder with a detector word is refused: ${JSON.stringify(name)}`);
    ok(handOffFamilyOf({ slug: "x", name })?.id === "email-finder", `a finder with a detector word stays email-finder hand-off: ${JSON.stringify(name)}`);
  }
  for (const name of ["PII detector and redactor: finds emails, phone numbers and IBANs in text", "Email redactor: finds emails in text", "Detect and redact personal data in text before sending it to an LLM or log: emails, phone numbers", "PII redactor: masks emails and phone numbers in documents"]) {
    ok(routeExcludedCategory({ route: "/api/x", slug: "x", name, description: "Returns it." }) === null && handOffFamilyOf({ slug: "x", name }) === null, `CONTROL a named detector or redactor of given text passes: ${JSON.stringify(name)}`);
  }
}

// A phrase never spans a clause or list boundary: a comma, semicolon, pipe,
// bracket or sentence end separates two items, so "DNS lookup, email
// security" is two products and not an "email lookup", in the name alone
// (the named rule), in the route text (the patterns) and to the hand-off
// families (src/capability-gaps.js gapNamedBy). A colon is never a break: a
// listing that names a person-data product with a colon inside it is still
// one, and a rare colon between two items reads as one phrase (the safe side).
{
  const { handOffFamilyOf } = await import("../src/capability-gaps.js");
  const COMMA_LIST_NAME = "DNS lookup, email security and SSL/TLS certificate inspection";
  const COMMA_LIST_DESC = "DNS lookup, email security settings, certificate checks and mail routing for a domain";
  const domainRows = [
    { route: "/v1/x", slug: "x", name: COMMA_LIST_NAME, description: COMMA_LIST_DESC },
    { route: "/v1/x", slug: "x", name: COMMA_LIST_NAME, description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Domain", description: COMMA_LIST_DESC },
    { route: "/v1/x", slug: "x", name: "x", description: "Domain lookup; email deliverability score." },
    { route: "/v1/x", slug: "x", name: "Company search / contact page crawl", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "MX lookup | email routing", description: "Returns it." },
    // The route text alone (no name or slug carries the words): the patterns.
    { route: "/v1/x", slug: "x", name: "Mail check", description: "Parses the sender email, lookup results cached for an hour" },
    // A bracket that holds no product word is not one.
    { route: "/v1/x", slug: "x", name: "Weather (people) forecast", description: "Returns it." },
  ];
  for (const r of domainRows) {
    ok(personalDataMatch(r) === null && routeExcludedCategory(r) === null && handOffFamilyOf(r) === null,
      `a phrase across a boundary is not personal data: ${JSON.stringify(r.name)} / ${JSON.stringify(r.description.slice(0, 50))} (matched ${personalDataMatch(r)}, hand-off ${handOffFamilyOf(r)?.id ?? "none"})`);
  }
  const realProducts = [
    { route: "/v1/x", slug: "x", name: "Work email lookup", description: "Returns it." },
    { route: "/api/workEmailLookup", slug: "workEmailLookup", name: "x", description: "Returns it." },
    { route: "/v1/x", slug: "email-finder", name: "x", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "People Search", description: "Returns it." },
    { route: "/v1/people-search", slug: "x", name: "x", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Email address lookup API", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Domain tools, email finder", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "x", description: "MX records | email lookup for any person." },
    { route: "/v1/x", slug: "x", name: "Lookup (people search)", description: "Returns it." },
    // A path is words, never segments: a slash in a route is a word separator.
    ...["/v1/people/search", "/people/lookup", "/v1/background/check", "/v1/phone/lookup", "/v1/email/finder", "/v1/reverse/phone", "/api/people_search", "/v1/people,search"]
      .map((route) => ({ route, slug: "x", name: "x", description: "Returns it." })),
    // A slash or a colon in a name joins words, after one word or several.
    { route: "/v1/x", slug: "x", name: "People: search", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Skip: trace", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Criminal: records and history lookup", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Tenant screening: report", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Work email: lookup by name and company", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Court records: for any person by full name", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Email/finder", description: "Returns it." },
    { route: "/v1/x", slug: "x", name: "Email: finder", description: "Returns it." },
    { route: "/v1/x", slug: "people/search", name: "x", description: "Returns it." },
    // A bracketed aside is cut out of its sentence and read as its own
    // segment; the words around it are rejoined, and a one-word aside is
    // also read in line (src/route-category.js segmentWords).
    ...["Find a person's (current) address and phone number", "Criminal (arrest) records for any person", "Tenant screening (report) for landlords",
      "Employment screening (API) for HR", "Contact (enrichment) API", "Lead [enrichment] from name and company", "LinkedIn profile (scraper)",
      // Nested, unbalanced and leading brackets cannot hide the product.
      "People (search", "(People) search", "People ((search))", "People [search) API", "{People} lookup", "People search)", "Skip (trace]",
      // An aside of several words is read in line too: either reading refuses.
      "People (search API", "People (search API v2)", "People (search) API", "Tenant screening (report API) for landlords", "Find a person's (current home) address", "Email (finder tool)", "Criminal (arrest and court) records for any person",
      // The safe side: an aside that qualifies a product name is still read in
      // line, so these rare listings are refused (the controls they replaced).
      "DNS lookup (email security)", "Phone (lookup by carrier prefix only)", "Email (lookup history)",
      // A break inside an aside does not split the sentence around it.
      "Find a person's (current, verified) address", "Email (work, personal) finder", "Find (any, all) person's phone number",
      "Find a person's (current. verified) address", "Find a person's (current! ) address",
      // Accepted controls (refused, the safe side): the aside cut leaves "email lookup" or "phone lookup".
      "Email (MX) lookup", "Phone number (carrier) lookup", "Phone (country code) lookup",
      // A sentence mark never parts a phrase (main refused this one too):
      // only a list separator outside brackets does (test-route-category-differential).
      "Blocklist lookup. Email headers parsed"]
      .map((name) => ({ route: "/v1/x", slug: "x", name, description: "Returns it." })),
    { route: "/v1/x", slug: "x", name: "x", description: "Find a person's (current) address and phone number." },
    // A sentence end inside a closed bracket does not end a description's lead.
    ...["Find a person's (current. verified) address", "Find a person's (current! ) address"]
      .map((description) => ({ route: "/v1/x", slug: "x", name: "Data API", description })),
    // Any Unicode opening or closing punctuation, angle brackets and curly
    // quotes are brackets, as a name and as a description. A straight quote is
    // not one: the apostrophe is dropped before the text is read.
    ...["Find a person's <current, verified> address", "Find a person's （current, verified） address", "Find a person's 【current, verified】 address", "Find a person's “current, verified” address"]
      .flatMap((text) => [{ route: "/v1/x", slug: "x", name: text, description: "Returns it." }, { route: "/v1/x", slug: "x", name: "Data API", description: text }]),
  ];
  ok(handOffFamilyOf({ slug: "x", name: "Email/finder" })?.id === "email-finder" && handOffFamilyOf({ slug: "x", name: "Email: finder" })?.id === "email-finder" && handOffFamilyOf({ slug: "x", name: "Work email: lookup by name and company" })?.id === "email-finder", "a slash or a colon in a name still names the email-finder family");
  // A run of sentence ends with no space after it is read in linear time.
  {
    const run = "?.!".repeat(33_334) + "a";
    const words = (x) => x.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    segmentWords(run.slice(0, 300), words);
    const t0 = process.hrtime.bigint();
    segmentWords(run, words);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    ok(ms < 50, `segmentWords reads a 100k-character punctuation run in under 50 ms (${ms.toFixed(1)} ms)`);
  }
  for (const r of realProducts) ok(routeExcludedCategory(r) === "personal_data", `a real person-data product still matches inside its own segment: ${r.slug} / ${JSON.stringify(r.name)} / ${r.route} (${personalDataMatch(r)})`);
}

// ------------------------------------------------------------- (b) dispatchEligibility
const ORIGIN = "https://records-and-companies.example";
const PAYTO = "0x3D7718d5D868AF1Daae41D757244DE73DF72FB53";
const PEOPLE_TOOL = { seller: ORIGIN, method: "POST", route: "/v1/people/search", slug: "people-search", name: "People search", description: "Find people by name, phone number or street address.", category: "data", tags: [], price: "$0.01", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAYTO } };
const COMPANY_TOOL = { seller: ORIGIN, method: "POST", route: "/v1/company/enrich", slug: "company-enrich", name: "Company enrich", description: "Company enrichment by domain: firmographics, employees, industry and website.", category: "data", tags: [], price: "$0.01", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": PAYTO } };
{
  const proven = { routable: true, networks: ["eip155:8453", "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"], settled: 500, payers: 40, priceUsd: 0.01, spendChains: ["base", "solana"], minSettled: 50, minPayers: 3 };
  const p = dispatchEligibility({ ...proven, routeText: PEOPLE_TOOL });
  ok(p.eligible === false && p.reason === "category_excluded", `a proven, routable people-search route is category_excluded (${p.reason})`);
  ok(p.chains.base?.reason === "category_excluded" && p.chains.solana?.reason === "category_excluded" && !p.chains.base.unprovenTier, "...on every chain it advertises, with no unproven tier");
  const pFail = dispatchEligibility({ ...proven, routable: false, routeText: PEOPLE_TOOL });
  ok(pFail.reason === "category_excluded", "the category outranks a failed crawl (what it sells decides before how it is paid)");
  const c = dispatchEligibility({ ...proven, routeText: COMPANY_TOOL });
  ok(c.eligible === true && c.chains.base?.reason === "eligible", `the same seller's company-enrichment route is eligible (${c.reason})`);
  const s = dispatchEligibility({ ...proven });
  ok(s.eligible === true, "a seller-level verdict (no route text) is not decided by one route's category");
  ok(typeof DISPATCH_REASONS.category_excluded === "string" && /personal data about individuals/.test(DISPATCH_REASONS.category_excluded), "category_excluded is documented in DISPATCH_REASONS");
}

// ------------------------------------------------------------- (c) routeQuery, in-thread and worker
const xi = await import("../src/x402-index.js");
const pool = await import("../src/router-pool.js");
{
  const cache = xi._cacheForTests();
  cache.clear();
  const entry = (origin, tools) => ({ manifest: { name: origin.replace(/^https?:\/\//, ""), homepage: origin }, tools, fetchedAt: Date.now(), error: null, history: [1, 1, 1, 1, 1] });
  cache.set(ORIGIN, entry(ORIGIN, [PEOPLE_TOOL, COMPANY_TOOL]));
  cache.set("https://directory.example", entry("https://directory.example", [{ ...PEOPLE_TOOL, seller: "https://directory.example", route: "/api/person-lookup", slug: "person-lookup", name: "Person lookup", description: "Person lookup by phone or email." }]));
  cache.set("https://firmo.example", entry("https://firmo.example", [{ ...COMPANY_TOOL, seller: "https://firmo.example" }]));
  const ctx = { baseUrl: "https://agent402.tools", catalog: {}, prices: {}, network: "base", toolCount: 0, walletName: "agent402.base.eth" };
  const q = (query) => xi.routeQuery({ query, top: 10, include: "external", ...ctx });
  const people = q("people search person lookup");
  ok(people.results.every((r) => !/people-search|person-lookup/.test(r.slug)), `routeQuery never ranks a people-search route (${people.results.map((r) => r.slug).join(", ") || "none"})`);
  ok(people.categoryExcluded === 2, `...and counts the matching routes it left out (categoryExcluded ${people.categoryExcluded})`);
  const firms = q("company enrichment");
  ok(firms.results.some((r) => r.seller === ORIGIN && r.slug === "company-enrich") && firms.results.some((r) => r.seller === "https://firmo.example"), "the same seller's company-enrichment route is still ranked");
  ok(firms.categoryExcluded === undefined, "an answer with nothing left out carries no categoryExcluded field");
  // The memo path (one /api/route call scores once for its page and its shortlist) keeps the count.
  const memo = {};
  xi.routeQuery({ query: "people search", top: 5, include: "external", scoredMemo: memo, ...ctx });
  const again = xi.routeQuery({ query: "people search", top: 25, include: "external", scoredMemo: memo, ...ctx });
  ok(again.categoryExcluded === xi.routeQuery({ query: "people search", top: 25, include: "external", ...ctx }).categoryExcluded && again.categoryExcluded > 0, "a memoized second call reports the same count");

  // The worker imports this same index module and scores with the same
  // toolStatics, so its answer must be byte-identical.
  const workerSrc = readFileSync(new URL("../src/router-worker-thread.js", import.meta.url), "utf8");
  ok(/await import\("\.\/x402-index\.js"\)/.test(workerSrc) && /xi\.routeQuery\(/.test(workerSrc), "the router worker runs routeQuery from src/x402-index.js");
  xi.warmRouteIndex();
  await xi._routeIndexSettledForTest();
  pool.startRouterPool();
  await pool.routerPoolLoaded();
  try {
    for (const query of ["people search person lookup", "company enrichment", "person lookup"]) {
      const a = xi.routeQuery({ query, top: 10, include: "external", ...ctx });
      const b = await xi.routeQueryAsync({ query, top: 10, include: "external", ...ctx });
      ok(JSON.stringify(a) === JSON.stringify(b), `the worker and this thread give the same answer for "${query}" (categoryExcluded ${b.categoryExcluded ?? 0})`);
    }
    ok(pool.routerPoolStatus().served.worker >= 3, `those answers came from the worker (${pool.routerPoolStatus().served.worker})`);
  } finally { await pool.stopRouterPool(); }
  cache.clear();
}

// ------------------------------------------------------------- (e) route-execute and the resolver
{
  const CATALOG = {};
  let paid = false;
  const resolveExternal = async () => { const none = []; Object.defineProperty(none, "__gateDrops", { value: { total: 2, byReason: { category_excluded: 2 } }, enumerable: false }); return none; };
  const tool = buildRouteExecuteTool({ getCatalog: () => CATALOG, tier: { slug: "route-execute-max", execPriceUsd: 0.55, underlyingMaxUsd: 0.5 }, resolveExternal, payExternal: async () => { paid = true; }, externalEnabled: () => true });
  let err = null;
  try { await tool.handler({ task: "people search by phone", include: "external" }, {}); } catch (e) { err = e; }
  ok(err && err.statusCode === 404 && /personal data about individuals/.test(err.message) && /Nothing was spent/.test(err.message) && !paid, `route-execute names the reason and pays nothing (${err?.statusCode}: ${err?.message})`);

  const serverSrc = serverSource();
  const fn = serverSrc.slice(serverSrc.indexOf("async function resolveExternalSeller("), serverSrc.indexOf("const { probePublicUrl } = await import(\"./tools/fetch-guard.js\");"));
  const filterAt = fn.indexOf("if (!routeExcludedCategory(r)) return true;");
  // Judging runs through judgeSellerOrder (src/tools/route-execute.js), which
  // calls orderByJudgment; the filter must precede that call in the resolver.
  const judgeAt = fn.indexOf("await judgeSellerOrder(");
  const reSrc = readFileSync(new URL("../src/tools/route-execute.js", import.meta.url), "utf8");
  const judgeFn = reSrc.slice(reSrc.indexOf("export async function judgeSellerOrder("));
  ok(judgeAt > 0 && /orderByJudgment\(/.test(judgeFn.slice(0, judgeFn.indexOf("\n}\n"))), "the resolver judges through judgeSellerOrder, which orders by the judge");
  ok(filterAt > 0 && filterAt > fn.indexOf('} else if (chain === "algorand") {') && filterAt > fn.indexOf('} else if (chain === "solana") {') && filterAt < judgeAt && !/orderByJudgment\(/.test(fn.slice(0, filterAt)), "the resolver filters the candidates of every chain branch, before judging or probing any");
  const { tempoCandidateOf } = await import("../src/sor-candidates.js");
  const tc = tempoCandidateOf({ origin: "https://s.example", path: "/p", url: "https://s.example/p", method: "POST", priceUsd: 0.01, networks: ["tempo"], description: "people search", tags: ["people"] });
  const { algorandRouterCandidates } = await import("../src/algorand-sellers.js");
  const ac = algorandRouterCandidates([{ url: "https://a.example/p", origin: "https://a.example", path: "/p", method: "GET", description: "people search", priceUsd: 0.01, verifs: 900, facilitatorPayTo: "A".repeat(58) }], "people search", { capUsd: 1, minVerifs: 50, network: "algorand" }).candidates[0];
  ok(tc.description === "people search" && tc.tags.join() === "people" && /\.map\(tempoCandidateOf\)/.test(fn) && ac?.description === "people search" && /candidates = algo\.candidates;/.test(fn), "Tempo and Algorand candidates carry their own text to that filter");
  ok(/routeText: r, unfillableExtension: r\.unfillableExtension \|\| null, \.\.\.\(chain === "base" \? \{ usdcDomain:/.test(fn) && /routeText: r, binding: r\.binding, livePayTo \}\)/.test(serverSrc), "the EVM pre-probe gate and the live gate both read the route text");
  ok(/rowLevel \? \{ priceUsd: row\.priceUsd \?\? null, urlTemplate: !!row\.urlTemplate, routeText: row, unfillableExtension: row\.unfillableExtension \|\| null \}/.test(serverSrc), "every public route row's label reads the route text (withDispatchFields)");
}

// ------------------------------------------------------------- (d) a booted server
{
  const dir = mkdtempSync(join(tmpdir(), "a402-people-data-"));
  const now = Date.now();
  const sellerEntry = [ORIGIN, {
    manifest: { name: "Records and companies", homepage: ORIGIN }, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1, 1, 1],
    payToByNetwork: { "eip155:8453": PAYTO },
    evmDomainByNetwork: { "eip155:8453": { name: "USD Coin", version: "2" } },
    tools: [PEOPLE_TOOL, COMPANY_TOOL],
  }];
  const UNPROVEN = "https://unproven-seller.example";
  const UNPROVEN_TOOL = { seller: UNPROVEN, method: "POST", route: "/v1/forecast", slug: "forecast-pro", name: "Forecast pro", description: "A seven-day weather forecast for a city.", category: "data", tags: [], price: "$0.30", networks: ["eip155:8453"], payToByNetwork: { "eip155:8453": "0x5D7718d5D868AF1Daae41D757244DE73DF72FB55" } };
  const unprovenEntry = [UNPROVEN, {
    manifest: { name: "Unproven forecasts", homepage: UNPROVEN }, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1, 1, 1],
    payToByNetwork: { "eip155:8453": UNPROVEN_TOOL.payToByNetwork["eip155:8453"] },
    evmDomainByNetwork: { "eip155:8453": { name: "USD Coin", version: "2" } },
    tools: [UNPROVEN_TOOL],
  }];
  const lbFile = join(dir, "leaderboard-snapshot.json");
  writeFileSync(lbFile, JSON.stringify({
    spec: "x402-leaderboard/1", asOf: new Date(now).toISOString(), windowLabel: "7d",
    leaderboard: [{ rank: 1, homepage: ORIGIN, origins: [ORIGIN], wallet: PAYTO.toLowerCase(), wallets: [PAYTO.toLowerCase()], callsSettled: 500, uniqueBuyers: 40 }],
    walletEvidence: { [PAYTO.toLowerCase()]: { callsSettled: 500, uniqueBuyers: 40, origins: [ORIGIN] } },
  }));
  writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: 2 }), JSON.stringify(sellerEntry), JSON.stringify(unprovenEntry)].join("\n") + "\n");
  // Ready once the index answers for the seeded seller (the cache loads after listen).
  const srv = await bootServer({
    stores: false,
    readyPath: `/api/index?seller=${encodeURIComponent(ORIGIN)}`,
    timeoutMs: 90_000,
    env: { FREE_MODE: "true", INDEX_CACHE_FILE: join(dir, "x402-index-cache.json"), INDEX_FIRST_CRAWL_DELAY_MS: "999999999", X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", STATE_DATABASE_URL: "", X402_ECONOMY_DB: join(dir, "econ.db"), LEADERBOARD_SNAPSHOT_FILE: lbFile, ROUTER_WORKERS: "1", HUNTER_API_KEY: "test-placeholder", APOLLO_API_KEY: "test-placeholder" },
  });
  procs.add(srv);
  const proc = srv.child;
  const base = srv.url;
  try {
    const dr = await fetch(`${base}/api/index?seller=${encodeURIComponent(ORIGIN)}`);
    const detail = dr.ok ? await dr.json() : null;
    ok(detail && detail.origin === ORIGIN && detail.tools?.length === 2, "the seller is listed with both routes on /api/index?seller=");
    const pRow = detail.tools.find((t) => t.slug === "people-search");
    const cRow = detail.tools.find((t) => t.slug === "company-enrich");
    ok(pRow && pRow.routerDispatchEligible === false && pRow.routerDispatchReason === "category_excluded" && pRow.routerDispatchByChain?.base?.reason === "category_excluded", `the people-search row shows category_excluded (${JSON.stringify(pRow?.routerDispatchByChain)})`);
    ok(cRow && cRow.routerDispatchEligible === true && cRow.routerDispatchByChain?.base?.eligible === true, `the company-enrichment row of the same seller is eligible (${JSON.stringify(cRow?.routerDispatchByChain)})`);
    ok(detail.legend?.routerDispatchReason?.category_excluded === DISPATCH_REASONS.category_excluded, "the legend served beside the rows explains category_excluded");
    // executeVia appears only on a row callable now (the legend's own rule):
    // a row the router will not pay carries executeViaWhenEligible and
    // executeViaCallableNow: false, whatever field the crawled row brought.
    const notNow = (r) => r && r.executeVia === undefined && r.executeViaWhenEligible !== undefined && r.executeViaCallableNow === false;
    ok(notNow(pRow), `the category_excluded row carries no executeVia (${JSON.stringify({ executeVia: pRow?.executeVia, executeViaWhenEligible: pRow?.executeViaWhenEligible, executeViaCallableNow: pRow?.executeViaCallableNow })})`);
    ok(cRow && cRow.executeVia !== undefined && cRow.executeViaCallableNow === true && cRow.executeViaWhenEligible === undefined, "control: the eligible row of the same seller carries executeVia, callable now");
    const ur = await fetch(`${base}/api/index?seller=${encodeURIComponent(UNPROVEN)}`);
    const uDetail = ur.ok ? await ur.json() : null;
    const uRow = uDetail?.tools?.find((t) => t.slug === "forecast-pro");
    ok(uRow && uRow.routerDispatchEligible === false && uRow.routerDispatchReason !== "category_excluded" && uRow.executeViaLane === undefined && notNow(uRow), `a row not eligible for another reason (${uRow?.routerDispatchReason}) carries no executeVia either (${JSON.stringify({ executeVia: uRow?.executeVia, executeViaWhenEligible: uRow?.executeViaWhenEligible, executeViaCallableNow: uRow?.executeViaCallableNow })})`);

    // /api/route: never ranked; the business route is.
    let people = null;
    for (let i = 0; i < 60 && !people; i++) {
      const r = await fetch(`${base}/api/route?q=${encodeURIComponent("people search")}&include=external&top=10`);
      if (r.ok) { const j = await r.json(); if (!j.indexing) people = j; }
      if (!people) await new Promise((r) => setTimeout(r, 500));
    }
    ok(people && !(people.results || []).some((r) => r.slug === "people-search") && people.categoryExcluded >= 1, `/api/route never ranks the people-search route and says one was left out (categoryExcluded ${people?.categoryExcluded})`);
    const firms = await (await fetch(`${base}/api/route?q=${encodeURIComponent("company enrichment")}&include=external&top=10`)).json();
    const fRow = (firms.results || []).find((r) => r.seller === ORIGIN && r.slug === "company-enrich");
    ok(fRow && fRow.routerDispatchEligible === true && fRow.executeViaCallableNow === true, "/api/route ranks the same seller's company-enrichment route as callable now");

    // The seller's own report reads the same per-route verdicts.
    const trust = await (await fetch(`${base}/api/x402/seller-trust?origin=${encodeURIComponent(ORIGIN)}`)).json();
    ok(trust.lanes?.proven?.eligible === true && trust.lanes.proven.toolCount === 1, `seller-trust counts only the company route as payable (${JSON.stringify(trust.lanes?.proven)})`);

    // The /sell page names the reason in one sentence.
    const sell = await (await fetch(`${base}/sell`)).text();
    ok(sell.includes(">category_excluded<") && sell.includes(DISPATCH_REASONS.category_excluded), "the /sell page lists category_excluded with the router's own reason text");

    // This host's own catalog is never excluded by the rule, even where a
    // tool's words match it (the key-gated lookup tools are booted here with
    // placeholder keys so they are in the catalog): /api/route still ranks them.
    const page = await (await fetch(`${base}/api/index?limit=1&page=0`)).json();
    const self = (page.sellers || []).find((s) => s.origin === "self");
    const local = self?.tools || [];
    const localHits = local.filter((t) => personalDataMatch(t));
    ok(local.length >= 400, `the host's own catalog is in the index (${local.length} tools)`);
    for (const t of localHits) {
      const r = await (await fetch(`${base}/api/route?q=${encodeURIComponent(t.name || t.slug)}&top=10`)).json();
      ok((r.results || []).some((x) => x.slug === t.slug), `own tool ${t.slug} matches the category words and still ranks (categoryExcluded ${r.categoryExcluded})`);
    }
    ok(localHits.length >= 1, `the control set includes an own tool that matches the words (${localHits.map((t) => t.slug).join(", ")})`);
  } finally { proc.kill("SIGTERM"); }
}

assert.ok(pass > 0);
console.log(`OK: ${pass} passed`);
process.exit(0);
