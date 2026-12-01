// Route categories the router lists but never buys.
//
// The router buys from outside sellers with this host's own wallet on behalf
// of buyers it cannot identify. A route whose product is personal data about
// an individual (people search, background checks, skip tracing, reverse
// phone or email lookup, enrichment of a named person, a person's criminal or
// court records, tenant or employment screening, a person's address or
// relatives) stays LISTED in the index like any other route, but it is not
// router-dispatchable: dispatchEligibility labels it `category_excluded`,
// routeQuery never ranks it, and route-execute never selects or pays it.
//
// The decision reads only the route's own text as the index stores it: its
// path, slug, name, tags and the first sentence of its description (the
// product, not every use it lists). Deterministic, no model, no network.
//
// THE PATTERN LIST IS HERE AND NOWHERE ELSE. Each pattern names the product,
// not a word that merely occurs in one: company enrichment, firmographics,
// domain or WHOIS data, wallet analytics, sanctions and KYB screening of a
// person or entity, ID-number format validators and the "person" fields of
// unrelated APIs must not match (scripts/test-router-people-data.js holds
// controls for each, and runs every tool in this host's own catalog as one).
// A change here changes what the router buys: add a positive AND a control.

// Segments: a phrase never spans a clause or list boundary in prose (a
// name, a tag, a description's lead). A comma, semicolon, pipe or a sentence
// end separates two items ("DNS lookup, email security" is two products, not
// an "email lookup"), so the text is cut there and the segments joined by
// " | ", which no pattern below crosses: every pattern reads words separated
// by spaces. A slash is a word separator, never a break ("Email/finder" is an
// email finder; "SSL/TLS" is two words). A colon is a word separator too,
// never a break: "Tenant screening: report" and "Court records: for any
// person by full name" are one product each, and a rare listing that uses a
// colon between two items is read as one phrase, the safe side for this
// rule. A product name has no boundary inside it ("Work email lookup",
// "workEmailLookup", "email-finder"). A route path is not prose: every
// character in it that is not a letter or digit is a word separator
// (routeTextOf), so "/v1/people/search" reads "v1 people search".
// src/capability-gaps.js reads listing names the same way (gapNamedBy).
//
// The segment readings only ADD readings. Every text is also read flat
// (flatWords): the fields joined by a space, cut only at a comma, semicolon
// or pipe the seller wrote outside every bracket, with sentence marks,
// brackets and quotes as word separators, and the lead cut at the first
// sentence end. A pattern that matches any reading
// refuses, so the one phrase the segments let through is one a list
// separator parts ("Blocklist lookup. Email headers parsed" is refused).
//
// A bracketed aside is cut OUT of its segment and read as a
// segment of its own, and the text around it is rejoined: "Find a person's
// (current) address" reads "find a persons address | current", and "DNS
// lookup (email security)" reads "dns lookup | email security". The segment
// is also read with every aside in line ("Tenant screening (report)",
// "People (search API)", "(People) search"), and a pattern that matches
// either reading refuses: a bracket never hides a product word. The cost is
// a rare false refusal ("Phone (lookup by carrier prefix only)" is refused),
// the safe side for this rule. Brackets nest
// (an inner pair is part of its outer aside), and an unpaired bracket is a
// word separator ("People (search" reads "people search"). A break inside a closed aside does not end the segment: the
// text is cut only at bracket depth 0, so "Find a person's (current,
// verified) address" is one segment whose aside is cut out as above, and the
// aside's own contents are then cut at their breaks into segments of their
// own ("current | verified"). An unpaired bracket holds no break. Linear in the text: a run of sentence
// ends is matched only from its first character, so a long run with no space
// after it costs its length once, not its square.
//
// A bracket is a PAIR: any Unicode opening punctuation (\p{Ps}: (, [, {,
// fullwidth （ ［, 【, 「, „ and the rest), an angle bracket < or an opening
// quote (\p{Pi}: “ ‘ « ‹) opens, and any closing punctuation (\p{Pe}), > or a
// closing quote (\p{Pf}: ” ’ » ›) closes the innermost open one; an opening
// quote after „ or ‚ closes it („current“). A straight double quote opens
// after the start, a space or opening punctuation and closes before the end,
// a space or punctuation; a straight single quote, or ’, between two letters
// is an apostrophe, never a quote. An opener with no closer and a closer
// with no opener are not brackets at all: each reads as a space.
export const SEGMENT_BREAK = /[,;|]+|(?<![.!?])[.!?]+(?=\s|$)/;
const OPENER = /[\p{Ps}\p{Pi}<]/u;
const CLOSER = /[\p{Pe}\p{Pf}>]/u;
const LOW_QUOTE = /[„‚]/;
const WORD_CHAR = /[\p{L}\p{N}]/u;
const SPACE = /\s/;
const PUNCT = /\p{P}/u;
/** Indexes (UTF-16) of the brackets that pair up, by one stack pass. */
function pairedBrackets(text) {
  const opens = new Set();
  const closes = new Set();
  const stack = []; // indexes of open brackets
  const close = (i) => { opens.add(stack.pop()); closes.add(i); };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\"" || ch === "'" || ch === "’") {
      const prev = text[i - 1];
      const next = text[i + 1];
      if (ch !== "\"" && prev !== undefined && next !== undefined && WORD_CHAR.test(prev) && WORD_CHAR.test(next)) continue; // an apostrophe
      if (ch === "’") { if (stack.length) close(i); continue; }
      const canClose = next === undefined || SPACE.test(next) || PUNCT.test(next);
      const canOpen = prev === undefined || SPACE.test(prev) || OPENER.test(prev);
      if (canClose && stack.length && text[stack[stack.length - 1]] === ch) close(i);
      else if (canOpen) stack.push(i);
      continue;
    }
    if (/\p{Pi}/u.test(ch) && stack.length && LOW_QUOTE.test(text[stack[stack.length - 1]])) close(i);
    else if (OPENER.test(ch)) stack.push(i);
    else if (CLOSER.test(ch) && stack.length) close(i);
  }
  return { opens, closes };
}
/** The matches of global `re` in `text` at bracket depth 0. */
function* topLevelMatches(text, re, pairs = pairedBrackets(text)) {
  const { opens, closes } = pairs;
  let depth = 0;
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[0] === "") { re.lastIndex++; continue; }
    for (; at < m.index; at++) { if (opens.has(at)) depth++; else if (closes.has(at)) depth--; }
    if (depth === 0) yield m;
  }
}
/** A segment's readings: the outer text with every aside cut, the text with
 *  every aside in line (when there is one), then each aside cut at its own
 *  breaks. `from` is the segment's index in the text `pairs` was read from. */
function bracketReadings(seg, from, pairs, wordsOf) {
  let outer = "";
  let inline = "";
  let aside = "";
  let depth = 0;
  const asides = [];
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (pairs.opens.has(from + i)) {
      if (depth === 0) { outer += " "; inline += " "; } else aside += " ";
      depth++;
    } else if (pairs.closes.has(from + i)) {
      depth--;
      if (depth > 0) { aside += " "; continue; }
      const w = wordsOf(aside);
      if (w) {
        inline += ` ${w} `;
        for (const part of aside.split(SEGMENT_BREAK)) { const pw = wordsOf(part); if (pw) asides.push(pw); }
      }
      aside = "";
    } else if (ch !== "\u2019" && (OPENER.test(ch) || CLOSER.test(ch))) {
      // An unpaired bracket is a space (an apostrophe stays for wordsOf).
      if (depth === 0) { outer += " "; inline += " "; } else aside += " ";
    } else if (depth === 0) { outer += ch; inline += ch; } else aside += ch;
  }
  const out = [wordsOf(outer)];
  if (asides.length) out.push(wordsOf(inline));
  return out.concat(asides);
}
/** ` seg | seg ` from `s`, each segment read by `wordsOf` (trimmed words). */
export function segmentWords(s, wordsOf) {
  const text = String(s);
  const pairs = pairedBrackets(text);
  const out = [];
  let from = 0; // start of the open segment
  const take = (end) => {
    // A colon is not a break: wordsOf turns it into a word separator.
    for (const w of bracketReadings(text.slice(from, end), from, pairs, wordsOf)) if (w) out.push(w);
  };
  for (const m of topLevelMatches(text, new RegExp(SEGMENT_BREAK.source, "g"), pairs)) {
    take(m.index);
    from = m.index + m[0].length;
  }
  take(text.length);
  return ` ${out.join(" | ")} `;
}
// The flat reading: the text cut only at a list separator (a comma, a
// semicolon or a pipe) outside every bracket, and nothing else: a sentence
// mark, a bracket or a quote is a word separator. Every reading above is
// read beside this one, so a sentence mark, a bracket or a quote never hides
// a phrase that the words alone would name; only a list separator between
// two words parts them (scripts/test-route-category-differential.js).
export function flatWords(s, wordsOf) {
  const text = String(s);
  const out = [];
  let from = 0;
  for (const m of topLevelMatches(text, /[,;|]+/g)) {
    const w = wordsOf(text.slice(from, m.index));
    if (w) out.push(w);
    from = m.index + m[0].length;
  }
  const w = wordsOf(text.slice(from));
  if (w) out.push(w);
  return ` ${out.join(" | ")} `;
}

// Normalized text: lowercase, apostrophes dropped ("person's" -> "persons"),
// cut into segments, and within a segment every other run of
// non-letter/digit characters one space, so a path "/v1/people-search" and
// prose "People Search" read the same. The apostrophe is dropped inside each
// segment, after the brackets are paired, so a quote still pairs.
const NORM_MAX = 2000;
const unicodeWords = (seg) => seg.replace(/[’']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function normalize(s) {
  return segmentWords(String(s || "").slice(0, NORM_MAX).toLowerCase(), unicodeWords);
}
function normalizeFlat(s) {
  return flatWords(String(s || "").slice(0, NORM_MAX).toLowerCase(), unicodeWords);
}

// A cheaper gate first, on the raw text: lowercased, apostrophes dropped and
// cut exactly as normalize() does, with no word boundaries. normalize() only
// turns other characters into spaces or segment breaks, which split words
// and never join them, so text holding none of these stems cannot pass PREFILTER either, and
// most routes skip the Unicode pass altogether.
const RAW_STEMS = /people|person|individual|someone|somebody|background|skip|reverse|white|criminal|arrest|conviction|mugshot|inmate|offender|tenant|renter|applicant|employ|relative|associate|live|reside|enrich|caller|cnam|finder|linkedin|prospect|lead|email|contact|phone|candidate/;
function rawGate(s) {
  return RAW_STEMS.test(String(s || "").slice(0, NORM_MAX).toLowerCase().replace(/[\u2019']/g, ""));
}

// A cheap gate: no pattern below can match text that carries none of these.
const PREFILTER = /\b(?:people|person|persons|individual|individuals|someone|somebody|someones|background|skip|reverse|white ?pages|criminal|arrest|conviction|convictions|mugshots?|inmate|inmates|offender|offenders|tenant|tenants|renter|applicant|applicants|employment|employee|employees|relatives|associates|lives|lived|resides|enrich|enriches|enriching|enriched|enrichment|caller|cnam|finder|linkedin|prospect|prospects|leads?|email|emails|contact|contacts|phone|candidates?)\b/;

// Words that turn "people search" into prose about a crowd ("where people
// search for it most"): a product name is not followed by these.
const NOT_A_PRODUCT = "(?! (?:for|on|in|it|alongside|the|by|and|across|online|more|most|each|through|run|use|ask|want|need)\\b)";
// A background check of a company, a website or a wallet is not about a person.
const NOT_A_PERSON_SUBJECT = /\b(?:company|companies|business|businesses|website|websites|domain|domains|wallet|wallets|token|tokens|seller|sellers|vendor|vendors|merchant|merchants|contract|contracts|organization|organizations|firm|firms|brand|brands|project|projects)\b/;
const PERSON_SUBJECT = /\b(?:person|persons|people|individual|individuals|someone|somebody|tenant|tenants|renter|renters|applicant|applicants|employee|employees|candidate|candidates|name|names)\b/;

export const PERSONAL_DATA_PATTERNS = Object.freeze([
  // People search / person lookup as a product: "people search", "person
  // lookup", "people finder", "person enrich", "person discovery".
  { id: "people_search", re: new RegExp(`(?<!(?:company|org|business) )\\b(?:people|person|persons) (?:search|searches|finder|lookup|look up|locator|enrich|enrichment|discovery|records|record|background)\\b${NOT_A_PRODUCT}`) },
  { id: "individual_lookup", re: /\bindividuals? (?:search|lookup|look up|locator|enrichment|background check)\b/ },
  // Person lookup by an identifier: "looks up a person from an email".
  { id: "person_by_identifier", re: /\b(?:look up|looks up|lookup|resolve|resolves|identify|identifies) (?:a |an |any )?(?:person|individual|someone) (?:from|by|with) (?:an |a |their |his |her )?(?:email|e mail|phone|phone number|name|full name|home address|linkedin)\b/ },
  // Background checks (of a person, not a company or a wallet) and
  // white-pages style directories of private people.
  { id: "background_check", re: /\bbackground (?:check|checks|screening|screenings|report|reports|search)\b/, personOnly: true },
  { id: "white_pages", re: /\bwhite ?pages\b/ },
  // Skip tracing.
  { id: "skip_trace", re: /\bskip ?(?:trace|traces|tracing|tracer)\b/ },
  // Reverse lookups that return who is behind a number or an inbox.
  { id: "reverse_lookup", re: /\breverse (?:phone|cell|mobile|telephone|email|e mail)(?: number| address)?(?: lookup| look up| search| check)?\b/ },
  { id: "caller_name", re: /\b(?:caller name|cnam) (?:lookup|look up|data|search)\b/ },
  { id: "who_lives_at", re: /\bwho (?:lives|lived|resides) at\b/ },
  // A person's criminal or court history.
  { id: "criminal_records", re: /\b(?:criminal|arrest|conviction|incarceration|mugshot) (?:record|records|history|histories|report|reports|sentence|sentences|lookup|look up|check|checks)\b|\binmate (?:search|lookup|look up|locator|records?)\b/ },
  { id: "offender_registry", re: /\bsex offenders?\b|\bmugshots?\b/ },
  { id: "court_records_of_person", re: /\b(?:court|case|cases|docket|dockets|judgment|judgments|eviction|evictions|bankruptcy|bankruptcies|lien|liens|records)\b[^.|]{0,80}\b(?:for|of|on) (?:a |an |any )?(?:person|individual|named person|private person) (?:by name|by full name|by first and last name)\b/ },
  // Tenant and employment screening of an applicant.
  { id: "tenant_employment_screening", re: /\b(?:tenant|renter|rental applicant|applicant|pre employment|preemployment|employment) screening (?:report|reports|check|checks|api|search|lookup)\b|\bscreen (?:a |an |any )?(?:tenant|renter|applicant|job applicant|candidate|employee)s?\b|\b(?:employment|employee) (?:verification|history check|background)\b|\b(?:tenant|applicant) background\b/ },
  // A person's address, phone, email, contact details or relatives.
  { id: "person_contact", re: /\b(?:find|finds|locate|locates|search for|get|gets|returns?) (?:a |an |the |any )?(?:person|persons|people|peoples|someone|someones|somebody|somebodys|individual|individuals) (?:current |home |residential |personal |mobile |direct )?(?:address|addresses|relatives|phone|phones|phone number|phone numbers|email|emails|email address|email addresses|contact|contact info|contact information|contact details)\b|\b(?:contact details|contact info|contact information|phone numbers|personal emails?) (?:for|of) (?:a |an |any )?(?:prospects?|people|persons?|individuals?|leads?|someone)\b/ },
  { id: "relatives", re: /\b(?:possible|known|likely) (?:relatives|associates)\b|\brelatives (?:of|for) (?:a |an |any )?(?:person|individual|someone)\b/ },
  // Enrichment of a named individual keyed on a person (not a company, a
  // domain or a website), and finders of one person's email or phone.
  { id: "profile_enrichment", re: /\blinkedin profile (?:enrich|enrichment|lookup|look up|scrape|scraper|scraping|finder|search)\b|\bprofile enrichment\b/ },
  { id: "email_finder", re: /\b(?:email|phone number) finder\b|\bfind (?:a |an |any )?(?:persons|someones|individuals|professionals) (?:work |personal )?(?:email|phone)\b/ },
  // Email, contact and phone lookups as products: "email lookup", "work
  // email search", "contact finder", "phone number lookup".
  { id: "email_lookup", re: /\b(?:(?:work|business|professional|corporate|personal) )?emails? (?:address(?:es)? )?(?:lookup|lookups|look up|finders?|discovery|locator)\b|\b(?:work|business|professional|corporate|personal) emails? (?:address(?:es)? )?(?:search|searches)\b/ },
  { id: "contact_finder", re: /\bcontacts? (?:finder|finders|lookup|look up|locator|discovery|enrich|enrichment)\b/ },
  { id: "phone_lookup", re: /\bphone (?:number |numbers )?(?:lookup|lookups|look up|finder|owner|owners)\b/ },
  { id: "person_enrichment", re: /\b(?:people|peoples|person|persons|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates) (?:data )?(?:enrich|enriches|enriching|enriched|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my )?(?:people|person|persons|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates|linkedin)\b/ },
]);

// A listing's slug or name alone, each read the way src/capability-gaps.js
// reads it (gapNamedBy: identifiers split at case boundaries, every other
// character a space). A seller NAMED for finding a person's email or for
// enriching a person (the email-finder and person-enrichment families) is
// personal data whatever else its name says, so these mirror what those
// families accept, as a superset (scripts/test-capability-gaps.js holds the two
// together).
const NAMED_EMAIL_FINDER = / (?:find|finds|finding|finder|finders|lookup|look up|discover|discovery|search|searches|locate|locator) (?:(?:work|business|professional|corporate|personal) )?emails? | emails? (?:address(?:es)? )?(?:finder|finders|lookup|lookups|look up|discovery|search|searches|locator) /;
const NAMED_ENRICH = / (?:enrich|enriches|enriching|enrichment|enriched) /;
const NAMED_PERSON = / (?:person|persons|people|peoples|contact|contacts|lead|leads|prospect|prospects|individual|individuals|candidate|candidates|linkedin) /;
const NAME_MAX = 200;
const splitCase = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
const asciiWords = (seg) => seg.replace(/[^a-z0-9]+/g, " ").trim();
const nameWords = (s) => segmentWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
const flatNameWords = (s) => flatWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
function namedPersonalData(field) {
  if (typeof field !== "string" || !field) return null;
  const s = field.slice(0, NAME_MAX);
  for (const n of new Set([nameWords(s), nameWords(splitCase(s)), flatNameWords(s), flatNameWords(splitCase(s))])) {
    if (NAMED_EMAIL_FINDER.test(n)) return "email_lookup";
    if (NAMED_ENRICH.test(n) && NAMED_PERSON.test(n)) return "person_enrichment";
  }
  return null;
}

// The first sentence of a description: the product, not every task it
// mentions ("use before people enrichment", "not for tenant screening").
// A sentence end inside a closed bracket does not end it ("Find a person's
// (current. verified) address" is one sentence).
// The flat reading takes the lead up to the first sentence end wherever it
// is (firstSentenceOf), so it never reads a word past one the other readings
// stop at.
const LEAD_MAX = 300;
function leadOf(description) {
  const d = String(description || "").slice(0, NORM_MAX);
  const m = topLevelMatches(d, /[.!?](?=\s|$)/g).next().value;
  return (m ? d.slice(0, m.index) : d).slice(0, LEAD_MAX);
}
function firstSentenceOf(description) {
  const d = String(description || "").slice(0, NORM_MAX);
  const m = d.match(/[.!?](?:\s|$)/);
  return (m ? d.slice(0, m.index) : d).slice(0, LEAD_MAX);
}

/** The text the classifier reads for one route row, as the index stores it:
 *  its path, slug, name, tags and the first sentence of its description. */
// A seller field as text (a crawled listing can put a number, an object or an
// array where a string belongs; reading one must never throw).
const asText = (v) => (typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : "");
// `sep` joins the fields: " | " parts them for the segment readings; the
// flat reading joins them with a space, so a phrase split across two fields
// (route "/api/people", name "Search API") still reads as one.
export function routeTextOf(row, lead = leadOf, sep = " | ") {
  if (!row || typeof row !== "object") return "";
  let path = asText(row.route) || asText(row.path);
  if (!path && typeof row.url === "string") { try { path = new URL(row.url).pathname; } catch { path = ""; } }
  // A path is words, never segments: "/v1/people/search" is "v1 people search".
  path = path.slice(0, NORM_MAX).replace(/[\u2019']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ");
  const tags = Array.isArray(row.tags) ? row.tags.map(asText).join(" ") : "";
  // An identifier (workEmailLookup, PeopleSearch) reads as its words too.
  const ids = [path, asText(row.slug), asText(row.name)].map((x) => x.slice(0, NAME_MAX)).map((x) => { const y = splitCase(x); return y === x ? "" : y; }).filter(Boolean).join(sep);
  return [path, asText(row.slug), asText(row.name), ids, tags, lead(asText(row.description))].join(sep);
}

/** The id of the first personal-data pattern the route's own text matches, or null. */
export function personalDataMatch(row) {
  if (row && typeof row === "object") {
    const named = namedPersonalData(row.slug) || namedPersonalData(row.name);
    if (named) return named;
  }
  const raw = typeof row === "string" ? row : routeTextOf(row);
  // The flat reading holds the same field words as raw or fewer (its lead
  // stops at the first sentence end), joined by a space instead of " | ",
  // so near the length cap it can run a few characters further than raw; the raw gate on raw still decides for both (main read
  // the same capped text, so this misses nothing main refused).
  if (!rawGate(raw)) return null;
  const flatRaw = typeof row === "string" ? row : routeTextOf(row, firstSentenceOf, " ");
  for (const t of [normalize(raw), normalizeFlat(flatRaw)]) {
    if (!PREFILTER.test(t)) continue;
    for (const p of PERSONAL_DATA_PATTERNS) {
      if (!p.re.test(t)) continue;
      if (p.personOnly && NOT_A_PERSON_SUBJECT.test(t) && !PERSON_SUBJECT.test(t)) continue;
      return p.id;
    }
  }
  return null;
}

/**
 * The excluded category a route falls in, or null. The one question every
 * reader asks: dispatchEligibility (labels and the resolver's Base gate),
 * routeQuery (in-thread and in the router worker, which imports the same
 * index module) and route-execute's candidate filter for every chain.
 */
/** Both gates, for the test that holds the raw one to be a superset. */
export const __routeCategoryGatesForTests = Object.freeze({ rawGate, prefilter: (s) => PREFILTER.test(normalize(s)), prefilterSource: PREFILTER.source });

export function routeExcludedCategory(row) {
  return personalDataMatch(row) ? "personal_data" : null;
}

// Plain words: lowercase, apostrophes dropped, every other run of non-letters one space.
const plainWords = (s) => ` ${String(s).slice(0, NORM_MAX).toLowerCase().replace(/[\u2019']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;

// People-adjacent: a listing the rule passed whose own words touch people or
// a person's data (a person, an owner, a resident, an email, a phone, a
// contact, a profile, an identity, a background, a plate, a VIN, a court, a
// voter, a registrant). The router's buy path asks the people-data judge
// (src/tool-judge.js judgePeopleData) about such a listing only, so the model
// is asked rarely; every other listing is decided by the rule alone. Read on
// the route path, slug, name, tags and the description's lead, as plain words.
const PEOPLE_ADJACENT = / (?:person|persons|people|peoples|individual|individuals|someone|somebody|anyone|owner|owners|ownership|resident|residents|occupant|occupants|email|emails|phone|phones|contact|contacts|profile|profiles|identity|identities|identify|background|employee|employees|staff|tenant|tenants|applicant|applicants|candidate|candidates|directory|linkedin|social|plate|plates|vin|vins|driver|drivers|voter|voters|court|courts|criminal|arrest|arrests|relatives|genealogy|obituary|obituaries|birth|ssn|registrant|registrants|username|usernames|caller|subscriber|subscribers|debtor|debtors|lead|leads|prospect|prospects|patient|patients|student|students) /;
/** Whether the listing's own words touch people (see above). */
export function peopleAdjacent(row) {
  if (!row || typeof row !== "object") return false;
  const tags = Array.isArray(row.tags) ? row.tags.map(asText).join(" ") : "";
  const path = asText(row.route) || asText(row.path) || "";
  const fields = [path, asText(row.slug), asText(row.name), tags, leadOf(asText(row.description))];
  return fields.some((t) => t && PEOPLE_ADJACENT.test(plainWords(splitCase(t.slice(0, NORM_MAX)))));
}
