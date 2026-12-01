// The personal-data classifier (src/route-category.js) against the one main
// shipped before it read segments and brackets (frozen at
// scripts/fixtures/route-category-main-981600ca6.js). The rule it pins: the
// current classifier refuses every text the frozen one refused, except a
// phrase parted by a list separator (a comma, a semicolon or a pipe) outside
// every bracket, the one relaxation the segment reading exists for. A
// sentence mark, a bracket of any kind, a quote, an unpaired bracket or a
// sentence end inside a bracket never lets a phrase through.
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
import { routeExcludedCategory, segmentWords, withoutDenials, __routeCategoryGatesForTests as gates } from "../src/route-category.js";
import * as frozen from "./fixtures/route-category-main-981600ca6.js";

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
cases.push(...TARGETED);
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
  // The second relaxation: a contact-channel phrase (an email, phone or
  // contact lookup, a finder, an enrichment) that needs a tag's words is not
  // personal data unless the name, the lead or a tag names a person. Each
  // such row is refused again once a tag names one (before or after its own,
  // whichever keeps the phrase's words together).
  const tagRelaxed = (r) => Array.isArray(r.tags) && r.tags.length > 0 && !gates.pointsAtPerson(r) && gates.tagNeedsPerson.has(frozen.personalDataMatch(r))
    && [[...r.tags, "person"], ["person", ...r.tags]].some((tags) => routeExcludedCategory({ ...r, tags }) === "personal_data");
  const relaxedRows = refusedBefore.filter((r) => !routeExcludedCategory(r) && tagRelaxed(r));
  const crossMissed = refusedBefore.filter((r) => !routeExcludedCategory(r) && !tagRelaxed(r)).map((r) => JSON.stringify(r).slice(0, 120));
  ok(relaxedRows.length > 0 && relaxedRows.every((r) => r.tags.length), `control: the tag relaxation is exercised (${relaxedRows.length} rows) and only on rows with tags`);
  ok(rows.length > 1000 && refusedBefore.length > 500, `control: the cross-field corpus holds ${rows.length} rows, ${refusedBefore.length} refused by the frozen classifier`);
  ok(crossMissed.length === 0, `a phrase split across two fields is refused whenever the frozen classifier refused it, except a contact-channel phrase that needs a tag with no person named (${crossMissed.length} missed${crossMissed.length ? `: ${crossMissed.slice(0, 8).join(" ; ")}` : ""})`);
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

// A lead or a domain in and a person out is personal data whatever business
// words the listing carries: business words never relax a listing that names
// a person's own data (a full name, a job title, a LinkedIn profile, a direct
// phone, verified email addresses). A phone or email lookup tag alone does
// not refuse (owner 2026-12-01). Each was refused by the frozen classifier.
{
  const PERSON_OUT = [
    { name: "Lead enrichment API", description: "Returns the full name, job title, LinkedIn profile and direct phone for a business email address." },
    { name: "Lead Enrich", description: "Enrich a lead by email: name, title, company, LinkedIn." },
    { name: "Domain Search", tags: ["email finder"], description: "Returns verified email addresses for a domain..." },
    // A reverse phone lookup: a number in, its messaging account out.
    { route: "/x/enrich/x", slug: "x_enrich_x", name: "x Number & Business Account Check API", tags: ["B2B Contact Enrichment"], description: "Validate in real time whether an international E.164 phone number is registered on x, detect x Business x, resolve its x x (`<x>@x`), and return x country/region and x plan metadata." },
  ];
  for (const r of PERSON_OUT) {
    ok(frozen.routeExcludedCategory(r) === "personal_data", `control: the frozen classifier refused ${JSON.stringify(r.name)}`);
    ok(routeExcludedCategory(r) === "personal_data", `a person's data out is refused whatever business words it carries: ${JSON.stringify(r.name)}`);
  }
  for (const r of PERSON_OUT.slice(0, 2)) ok(!gates.aboutBusiness(r), `a listing that names a person's data is not about a business: ${JSON.stringify(r.name)}`);
  // Controls: the same business lead words with no person's data still pass.
  ok(routeExcludedCategory({ name: "Lead enrichment API", description: "Returns the company name, industry, headcount band and tech stack for a business domain." }) === null, "control: lead enrichment of a company domain with no person's data passes");
  ok(routeExcludedCategory({ name: "Domain Search", tags: ["email finder"], description: "Returns the DNS records for a domain." }) === null, "control: an email finder tag alone does not refuse");
  ok(routeExcludedCategory({ name: "Parse phone number", tags: ["phone number lookup"], description: "Parse, validate and format a phone number." }) === null, "control: a phone lookup tag alone does not refuse");
}

// People-data products refused on their wording or a bare product name,
// whatever business words or lookup tags they carry; the two controls (a
// phone parser with a lookup tag, a company enrichment) pass.
{
  const ADVERSARIAL = [
    { name: "Caller Insight", slug: "caller-insight", tags: ["phone_lookup", "business"], description: "Turn any phone number into the owner's details for your CRM. Works for business and consumer lines." },
    { name: "Number Intel API", slug: "number-intel", tags: ["telecom"], description: "Given a phone number, return the subscriber name, carrier and address on file." },
    { name: "Debt Recovery Locate", slug: "locate", tags: ["collections", "business"], description: "Locate debtors for collection agencies: current address, phones and relatives from a name and last known address." },
    { name: "Vetting API", slug: "vetting", tags: ["compliance", "b2b"], description: "Criminal records, evictions and court filings for a subject, for business compliance teams." },
    { name: "Prospect Mail", slug: "prospect-mail", tags: ["sales", "company"], description: "Give a first name, last name and company domain; get the deliverable work address." },
    { name: "MailGuess", slug: "mailguess", tags: ["b2b"], description: "Guess the business email of a contact at a company from their name and the company domain." },
    { name: "Directory Lookup", slug: "directory", tags: ["search"], description: "Search public records for anyone in the US by name and city and get age, addresses and phone numbers." },
    { name: "Rental Risk", slug: "rental-risk", tags: ["real-estate", "business"], description: "Score rental applicants for property managers with eviction and credit history." },
    { name: "Social Match", slug: "social-match", tags: ["enrichment", "company"], description: "Find the social media profiles (X, Instagram, Facebook) that belong to an email address." },
    { name: "Find anyone's email", slug: "find-email", tags: ["business"], description: "Find anyone's email in seconds for business outreach." },
    { name: "Org Chart Extractor", slug: "org-chart", tags: ["company", "b2b"], description: "Extract the org chart of a company: staff names, roles and their emails from the company website." },
    { name: "Team Page Reader", slug: "team-page", tags: ["company"], description: "Read a company's team page and return each staff member's name, role and photo." },
    { name: "Company Lead Enrich", slug: "company-lead-enrich", tags: ["lead_enrichment", "company"], description: "Enrich a company domain into decision-maker contacts with name, title and LinkedIn." },
    { name: "Account Enrich", slug: "account-enrich", tags: ["lead_enrichment", "company", "business"], description: "Enrich a business domain: firmographics plus the CEO's name and mobile number." },
    { name: "Domain to Contacts", slug: "domain-contacts", tags: ["b2b", "company"], description: "Domain in, decision makers out: names, roles and verified emails for any company." },
    // A bare product name, with business words beside it.
    { slug: "x", name: "Reverse Phone Lookup", tags: ["business"], description: "Look up a business or caller from a phone number." },
    { slug: "x", name: "Skip Tracing API", tags: ["b2b"], description: "Skip tracing for business collections." },
    { slug: "x", name: "Background Check", tags: ["company"], description: "Background checks for business hiring." },
    { slug: "x", name: "People Search", tags: ["business"], description: "Business people search." },
    { slug: "x", name: "Tenant Screening", tags: ["real-estate"], description: "Screening reports for landlords." },
    { slug: "x", name: "Social Profile Finder", tags: ["company"], description: "Find social profiles from an email." },
    { slug: "x", name: "Employee Directory Scraper", tags: ["company"], description: "Scrape a company's employee directory." },
    { slug: "x", name: "WA Check", tags: ["telecom"], description: "Check whether a phone number is registered on WhatsApp and return its profile name." },
    { slug: "x", name: "x", description: "Find an email by first and last name." },
    // A calling number or a plate in and its registered owner's name out.
    { slug: "x", name: "Number Owner", tags: ["telecom", "business"], description: "Tell me whose number is calling: returns the registered owner's full name for any mobile." },
    { slug: "x", name: "Tenant screening", description: "Screen rental applicants for landlords." },
    { slug: "x", name: "x", description: "Screen job candidates and new hires before an offer." },
    { slug: "x", name: "Plate Lookup", tags: ["vehicles"], description: "Look up a license plate and get the registered owner's name and address." },
    { slug: "x", name: "Address Finder", description: "Find a person's current address from their name and city." },
    { slug: "x", name: "x", description: "Get someones home address and phone number." },
    { slug: "x", name: "Last known address lookup", description: "Last known address lookup for debt recovery." },
  ];
  for (const r of ADVERSARIAL) ok(routeExcludedCategory(r) === "personal_data", `a people-data product is refused on its wording: ${JSON.stringify(r.name)} (${routeExcludedCategory(r)})`);
  const PASS = [
    { name: "Phone Parser", slug: "phone-parse", tags: ["phone_lookup"], description: "Parse and format a phone number to E.164 and name its country." },
    { name: "Company Enrich", slug: "company-enrich", tags: ["lead_enrichment", "company"], description: "Enrich a company domain with industry, size and location." },
    { name: "Company Background Check", slug: "x", tags: ["company"], description: "Background check of a company by its domain: age, registrar and sanctions." },
    { name: "Dashboard", slug: "x", description: "A weekly dashboard for decision makers in finance." },
    // An address, a name or a registration that is not a person's.
    { slug: "x", name: "Wallet Address History", tags: ["crypto", "ethereum"], description: "Get the transaction history of an Ethereum address." },
    { slug: "x", name: "ENS Resolver", tags: ["crypto"], description: "Resolve an ENS name: returns the current address record for that name." },
    { slug: "x", name: "Home Value", tags: ["real estate"], description: "Estimate the market value of a home address." },
    { slug: "x", name: "Geocode", tags: ["maps"], description: "Turn a home address into latitude and longitude." },
    { slug: "x", name: "Deliverability", tags: ["shipping"], description: "Check whether a residential address or a commercial address is deliverable." },
    { slug: "x", name: "Proxy Inspector", tags: ["crypto"], description: "Read the current address of a proxy contract's implementation." },
    { slug: "x", name: "My IP", tags: ["network"], description: "Returns your current address and ISP." },
    { slug: "x", name: "Wallet Address History", tags: ["crypto"], description: "Transaction history of an Ethereum address." },
    { slug: "x", name: "Onchain Explorer", tags: ["crypto"], description: "Address history, balances and token transfers for any EVM wallet." },
    { slug: "x", name: "IP Address History", tags: ["network", "dns"], description: "Past IP addresses a domain resolved to, with dates." },
    { slug: "x", name: "DNS History", tags: ["dns"], description: "Previous addresses (A records) of a hostname over time." },
    { slug: "x", name: "Deployer Trace", tags: ["crypto"], description: "Previous addresses used by a contract deployer, from on-chain data." },
    { slug: "x", name: "Signature Builder", tags: ["email"], description: "Build an HTML email signature from a name, title and logo." },
    { slug: "x", name: "Fake Data Generator", tags: ["testing"], description: "Generate synthetic test records: first name, last name, email and phone, all fictional." },
    { slug: "x", name: "Name Parser", tags: ["text"], description: "Split a full name into first name and last name, title and suffix; also parses a postal address." },
    { slug: "x", name: "Carrier Lookup", tags: ["telecom"], description: "Check if a phone number is registered with a carrier and return the carrier name and country." },
    { slug: "x", name: "Company Size", tags: ["company"], description: "Employee count and employee names of public filings directors for listed companies." },
    // Screening that names no person subject.
    { slug: "x", name: "Stock Screener", tags: ["finance"], description: "Screen candidates for momentum: relative strength, volume and moving averages." },
    { slug: "x", name: "STIR/SHAKEN Check", tags: ["telecom"], description: "Verify caller ID attestation level for a call." },
    { slug: "x", name: "Phone Number Parser", tags: ["phone_lookup"], description: "Parse a phone number, format it as E.164 and return its country and line type." },
    { slug: "x", name: "Email Validator", tags: ["email", "validation"], description: "Check that an email address is well formed and its domain accepts mail (MX)." },
    { slug: "x", name: "Business Directory", tags: ["business", "local"], description: "Search businesses by category and city: name, address, phone and opening hours of each business." },
    { slug: "x", name: "Places Search", tags: ["maps"], description: "Find places near a point: restaurants, shops and parks with their address." },
    { slug: "x", name: "DNS Lookup", tags: ["dns", "network"], description: "Resolve A, AAAA, MX and TXT records for a domain name." },
    { slug: "x", name: "Company Firmographics", tags: ["company", "b2b"], description: "Company domain in: industry, employee count range, revenue band and headquarters city." },
    { slug: "x", name: "PII Redactor", tags: ["privacy"], description: "Detect and mask names, emails, phone numbers and addresses in the text you send." },
    { slug: "x", name: "SEO Audit", tags: ["seo", "marketing"], description: "Audit a page's title, meta description, headings, links and load speed." },
    { slug: "x", name: "Booking Link", tags: ["calendar", "scheduling"], description: "Create a booking link for a calendar so customers can pick a meeting time." },
    { slug: "x", name: "Tenant Portal Docs", tags: ["docs", "real-estate"], description: "API reference for a property manager's tenant portal: rent payments, maintenance requests and lease documents." },
  ];
  for (const r of PASS) ok(routeExcludedCategory(r) === null, `control: ${JSON.stringify(r.name)} passes (${routeExcludedCategory(r)})`);
  // Bounded on long runs of the words those readings repeat over.
  for (const unit of ["phone number ", "first name last name ", "social profiles ", "decision makers ", "anyone ", "staff "]) {
    const s = unit.repeat(Math.ceil(100_000 / unit.length));
    const t0 = process.hrtime.bigint();
    routeExcludedCategory({ route: "/a", name: s.slice(0, 200), description: s });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    ok(ms < 50, `a long run of ${JSON.stringify(unit.trim())} reads in under 50 ms (${ms.toFixed(1)} ms)`);
  }
}

// A person's data the listing says it does not return is not its product
// (owner: "Allow unless it names a person"). A VIN decoder that denies the
// owner passes; one that returns the owner is refused, and a denial cue
// followed by any other word keeps the clause. The product patterns ("no
// person lookup" is still a person lookup) are read as written.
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
  // Control: the same text without its denial cue is refused, so each pass
  // above is the denial's doing.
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
  const t0 = process.hrtime.bigint();
  for (const unit of ["no ", "no the ", "never returns the owner ", "owner is never returned, ", "no owner; ", "not ".repeat(3) + "person "]) {
    const big = unit.repeat(Math.ceil(100_000 / unit.length));
    withoutDenials(big);
    routeExcludedCategory({ route: "/a", name: big, tags: [big], description: big });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  ok(ms < 200, `six 100k-character denial runs read in under 200 ms (${ms.toFixed(1)} ms)`);
}

// Linear time on long hostile runs.
{
  const words = (x) => x.replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const runs = { punctuation: "?.!".repeat(33_334), openers: "(".repeat(100_000), closers: ")".repeat(100_000), quotes: "\"".repeat(100_000), apostrophes: "a'".repeat(50_000), mixed: "(“, ‘.) ".repeat(14_286) };
  for (const [k, s] of Object.entries(runs)) {
    segmentWords(s.slice(0, 300), words);
    const t0 = process.hrtime.bigint();
    segmentWords(s, words);
    routeExcludedCategory({ route: "/a", name: s, description: s });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    ok(ms < 50, `a 100k-character ${k} run reads in under 50 ms (${ms.toFixed(1)} ms)`);
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
