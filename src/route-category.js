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
// path, slug, name, tags and the first sentence of its description for the
// product (not every use it lists), and its path, slug, name and description
// for what it outputs (personOutput below). Deterministic, no model, no
// network.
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
// Held once: a regular expression literal is a new object each time it is
// evaluated, and this one was read per character of every route's text.
const INITIAL_QUOTE = /\p{Pi}/u;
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
    if (INITIAL_QUOTE.test(ch) && stack.length && LOW_QUOTE.test(text[stack[stack.length - 1]])) close(i);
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
  // A run of plain characters is appended as one slice when the next bracket
  // or unpaired mark ends it (the same text as one character at a time,
  // without a string per character).
  let run = 0;
  const flush = (i) => {
    if (i > run) {
      const piece = seg.slice(run, i);
      if (depth === 0) { outer += piece; inline += piece; } else aside += piece;
    }
    run = i + 1;
  };
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (pairs.opens.has(from + i)) {
      flush(i);
      if (depth === 0) { outer += " "; inline += " "; } else aside += " ";
      depth++;
    } else if (pairs.closes.has(from + i)) {
      flush(i);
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
      flush(i);
      if (depth === 0) { outer += " "; inline += " "; } else aside += " ";
    }
  }
  flush(seg.length);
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
const RAW_STEMS = /people|person|individual|someone|somebody|background|skip|reverse|white|criminal|arrest|conviction|mugshot|inmate|offender|tenant|renter|applicant|employ|relative|associate|live|reside|enrich|caller|cnam|finder|linkedin|prospect|lead|email|contact|phone|candidate|staff|user|subscriber|member|customer/;
function rawGate(s) {
  return RAW_STEMS.test(String(s || "").slice(0, NORM_MAX).toLowerCase().replace(/[\u2019']/g, ""));
}

// A cheap gate: no pattern below can match text that carries none of these.
const PREFILTER = /\b(?:people|person|persons|individual|individuals|someone|somebody|someones|background|skip|reverse|white ?pages|criminal|arrest|conviction|convictions|mugshots?|inmate|inmates|offender|offenders|tenant|tenants|renter|applicant|applicants|employment|employee|employees|relatives|associates|lives|lived|resides|enrich|enriches|enriching|enriched|enrichment|caller|cnam|finder|linkedin|prospect|prospects|leads?|email|emails|contact|contacts|phone|phones|candidates?|staff|users?|subscribers?|members?|customers?)\b/;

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
  // Research or a profile of a person as the product: "research a person",
  // "person research", "people dossier".
  { id: "person_research", re: /\b(?:research|researches|researching|investigate|investigates|dossier on|dossiers on) (?:a |an |any |the )?(?:person|persons|people|individual|individuals|someone)\b|\b(?:person|persons|people|individual|individuals) (?:research|dossier|dossiers|intelligence|intel)\b/ },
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
  { id: "contact_finder", re: /\bcontacts? (?:finder|finders|lookup|look up|locator|discovery|enrich|enrichment|scraper|scrapers|scraping|extractor|extractors|extraction|harvester|harvesting)\b/ },
  { id: "phone_lookup", re: /\bphone (?:number |numbers )?(?:lookup|lookups|look up|finder|owner|owners)\b/ },
  // Enrichment of a person, a contact, a staff member or an inbox: refused
  // whatever else the listing says. Enrichment of a lead or a prospect
  // (lead_enrichment) is refused too, unless the listing's stated outputs
  // are records about companies, domains or websites and none is a person's
  // data (leadExempt below): a lead can be a company.
  { id: "person_enrichment", re: /\b(?:people|peoples|person|persons|contact|contacts|individual|individuals|candidate|candidates|employee|employees|staff|users?|subscribers?|members?) (?:data )?(?:enrich|enriches|enriching|enriched|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my )?(?:people|person|persons|contact|contacts|individual|individuals|candidate|candidates|linkedin|employee|employees|staff|users?|subscribers?|members?)\b/ },
  { id: "lead_enrichment", re: /\b(?:lead|leads|prospect|prospects|customer|customers) (?:data )?(?:enrich|enriches|enriching|enriched|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my )?(?:lead|leads|prospect|prospects|customer|customers)\b/ },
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
const NAMED_PERSON = / (?:person|persons|people|peoples|contact|contacts|individual|individuals|candidate|candidates|employee|employees|staff|users?|subscribers?|members?) /;
// A lead, a prospect, a customer or a LinkedIn page can be a company's: the
// listing is refused as lead_enrichment, which only stated company outputs
// with no person data lift (leadExempt).
const NAMED_LEAD = / (?:lead|leads|prospect|prospects|customer|customers|linkedin) /;
const NAME_MAX = 200;
const splitCase = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
const asciiWords = (seg) => seg.replace(/[^a-z0-9]+/g, " ").trim();
const nameWords = (s) => segmentWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
const flatNameWords = (s) => flatWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
// An exact gate: every rule below needs an "email" or an "enrich" word, and
// each reading's words are runs of the lowercased field's own characters.
const NAMED_GATE = /email|enrich/;
function namedPersonalData(field) {
  if (typeof field !== "string" || !field) return null;
  const s = field.slice(0, NAME_MAX);
  return NAMED_GATE.test(s.toLowerCase()) ? namedReadings(s) : null;
}
function namedReadings(s) {
  let lead = null;
  for (const n of new Set([nameWords(s), nameWords(splitCase(s)), flatNameWords(s), flatNameWords(splitCase(s))])) {
    if (NAMED_EMAIL_FINDER.test(n)) return "email_lookup";
    if (NAMED_ENRICH.test(n) && (NAMED_PERSON.test(n) || channelNamed(s))) return "person_enrichment";
    if (NAMED_ENRICH.test(n) && NAMED_LEAD.test(n)) lead = "lead_enrichment";
  }
  return lead;
}

// The enrichment of an inbox or a number, in either order ("email
// enrichment", "enrich an inbox", "enrich mailbox owners"): the channel is
// the thing enriched, never a mail system word that follows it ("enrich
// email events", "enrich email domains"). Read on the slug, the name and the
// description's lead, each alone, never on the route path: a path
// "/enrich/email" is as often a lookup keyed on an address.
const INBOX_ENRICHMENT = /\b(?:emails?|email address(?:es)?|inbox(?:es)?|mailbox(?:es)?|phone numbers?) (?:data )?(?:enrich|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my |each |every )?(?:emails?|inbox(?:es)?|mailbox(?:es)?|phone numbers?)\b(?! (?:validation|verification|security|deliverability|providers?|domains?|servers?|routing|headers?|templates?|campaigns?|marketing|content|logs?|events?|traffic|metadata|reputation|authentication)\b)/;
function inboxEnrichment(f, lead) {
  for (const t of [f.slug.slice(0, NAME_MAX), f.name.slice(0, NAME_MAX), lead]) {
    if (!/enrich/i.test(t)) continue;
    if (INBOX_ENRICHMENT.test(normalize(t)) || INBOX_ENRICHMENT.test(normalize(splitCase(t)))) return true;
  }
  return false;
}

// Enrichment of a person with other words between the two ("contact record
// enrichment", "enrich CRM contacts", "enrich a list of people", "enrichment
// for people in your CRM"): up to three words after an enrich verb, two
// after the person. A word that turns the phrase to something else stops
// it: a preposition or a conjunction ("enrich domains for people teams"),
// a company, domain or product word ("enrich company contacts pages"), and
// a contact page, form or center is not a person. Read on the route path
// and on the description's lead, each alone and by segment, so the words
// are never gathered from two fields or across a comma.
const ENRICH_PERSON = "contact|contacts|person|persons|people|individual|individuals|employee|employees|candidate|candidates";
const ENRICH_GAP_STOP = "for|from|by|with|to|via|using|and|or|in|on|at|not|no|without|then|company|companies|business|businesses|domain|domains|website|websites|organization|organizations|firm|firms|brand|brands|product|products|wallet|wallets|token|tokens";
const ENRICH_GAP = `(?:(?!(?:${ENRICH_GAP_STOP})\\b)[^ |]+ )`;
const NOT_A_PERSON_AFTER = "(?! (?:us|page|pages|form|forms|center|centre|support|ops|operations|team|teams|analytics|counting)\\b)";
const SPACED_PERSON_ENRICHMENT = new RegExp(
  `\\b(?:enrich|enriches|enriching|enriched) ${ENRICH_GAP}{0,3}(?:${ENRICH_PERSON})\\b${NOT_A_PERSON_AFTER}`
  + `|\\b(?:${ENRICH_PERSON})\\b${NOT_A_PERSON_AFTER} ${ENRICH_GAP}{0,2}(?:enrich|enrichment)\\b`
  + `|\\benrichment (?:for|of) (?:a |an |the |any |your |my )?(?:${ENRICH_PERSON})\\b${NOT_A_PERSON_AFTER}`);
function spacedPersonEnrichment(f, lead) {
  for (const t of [f.path, lead]) {
    if (!/enrich/i.test(t)) continue;
    if (SPACED_PERSON_ENRICHMENT.test(normalize(t)) || SPACED_PERSON_ENRICHMENT.test(normalize(splitCase(t)))) return true;
  }
  return false;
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
  const f = routeFields(row);
  return joinRouteText(f, lead(f.description), sep);
}
// The fields routeTextOf joins, read once: personalDataMatch joins them up to
// four times (two readings, with and without the tags), and the index reads
// every row of every seller through it, so each field, the identifier split
// and the description's lead are computed once per row, not once per join
// (scripts/test-route-category-cost.js counts the work).
function routeFields(row) {
  let path = asText(row.route) || asText(row.path);
  if (!path && typeof row.url === "string") { try { path = new URL(row.url).pathname; } catch { path = ""; } }
  // A path is words, never segments: "/v1/people/search" is "v1 people search".
  path = path.slice(0, NORM_MAX).replace(/[\u2019']/g, "").replace(/[^\p{L}\p{N}]+/gu, " ");
  const tags = Array.isArray(row.tags) ? row.tags.map(asText).join(" ") : "";
  const slug = asText(row.slug), name = asText(row.name);
  // An identifier (workEmailLookup, PeopleSearch) reads as its words too.
  const ids = [path, slug, name].map((x) => x.slice(0, NAME_MAX)).map((x) => { const y = splitCase(x); return y === x ? "" : y; }).filter(Boolean);
  return { path, slug, name, ids, tags, description: asText(row.description) };
}
const joinRouteText = (f, lead, sep, tags = f.tags) => [f.path, f.slug, f.name, f.ids.join(sep), tags, lead].join(sep);

// ---------------------------------------------------------------------------
// Person data OUT: what the listing says it returns. A listing whose stated
// outputs hold a person's data is refused whatever else it says (its business
// words, a "detector", "PII-free", its tags or LinkedIn): an individual's
// email, phone or address, contact names, contacts and contact details (a
// company's too, bundled into a profile, a dossier, a record or a lead list:
// owner decisions 2026-11-30 and 2026-12-01), a person's or a lead's
// profile, decision makers, an owner's name. Whether a bundled inbox or
// number is a business's general one cannot be read from the listing's
// words without exempting a word a seller can append, so it is refused. A
// listing whose outputs are records about domains, companies, networks,
// places or text the caller supplies, with no contact channel among them,
// is not (scripts/test-router-people-data.js).
//
// Read on the name, the slug, the route path and the description (its first
// OUT_DESC_MAX characters, every sentence), each field alone, never the tags.
// Each field is cut into clauses at a sentence end, a semicolon or a pipe,
// and every mention of a contact channel in a clause is judged:
//   - not an output when the channel is the INPUT: governed by a verb or a
//     preposition that takes it in (validate, verify, check, parse, format,
//     normalize, clean, dedupe, send, draft, from, by, via, using), directly
//     or through a list ("validate a phone number, an email address and an ID
//     number"); a governing verb coordinated with an output verb ("find and
//     verify work emails") governs nothing. Or when the clause reads given
//     text (from or in a text, a document, a resume ...) and no web source.
//   - not a channel at all when a mail or phone infrastructure word follows
//     it ("email security", "phone validation", "contact page") or a message
//     word precedes it ("inbound emails", "disposable emails").
//   - an output otherwise when it is plural ("emails", "phone numbers",
//     "contacts"), always-plural ("contact details"), bound to a person
//     ("employee emails", "a lead's phone", "emails of executives"), modified
//     as data ("work email", "business email", "public phone"), or in a
//     clause that says it outputs something (returns, get, find, extract,
//     scrape, enrich, plus ...).
// A denied output ("no personal emails", "owner name never returned") is
// not read (withoutDenials). One pass per field: linear in the text.
const OUT_DESC_MAX = 600;
const DENY_CUE = new Set(["no", "never", "not", "without", "nor", "excluding", "excludes"]);
const DENY_FILLER = new Set(["return", "returns", "returned", "include", "includes", "included", "provide", "provides", "expose", "exposes", "reveal", "reveals", "disclose", "discloses", "show", "shows", "store", "stores", "share", "shares", "sell", "sells", "contain", "contains", "any", "the", "a", "an", "its", "their", "vehicle", "vehicles", "vin", "vins", "car", "cars", "plate", "registered", "current", "ever", "is", "are", "does", "do", "data", "on", "about", "of", "work", "business", "private", "home", "mobile", "direct", "raw", "public", "real"]);
const DENY_TARGET = new Set(["owner", "owners", "registrant", "registrants", "driver", "drivers", "personal", "pii", "person", "persons", "people", "individual", "individuals", "email", "emails", "phone", "phones", "contact", "contacts", "address", "addresses"]);
const DENY_OFFER = new Set(["returns", "return", "gets", "get", "finds", "find", "provides", "gives", "shows", "lists", "with", "plus", "but", "only", "instead"]);
const DENY_PASSIVE = new Set(["returned", "included", "provided", "exposed", "shown", "disclosed", "stored", "shared", "sold", "collected", "available", "copied", "logged", "kept", "retained", "saved"]);
const DENY_BREAK = /([,;.!?|:()[\]{}<>\p{Ps}\p{Pe}\p{Pi}\p{Pf}])/u;
const denyWord = (w) => w.toLowerCase().replace(/[’']/g, "");
function deniedClause(clause) {
  const words = clause.split(/\s+/).filter(Boolean);
  if (!words.length) return clause;
  const plain = words.map((w) => denyWord(w).replace(/[^\p{L}\p{N}]+/gu, ""));
  // "Owner information is never returned": the whole clause.
  let k = 0;
  while (k < plain.length && DENY_FILLER.has(plain[k])) k++;
  const n = plain.length;
  if (k < n && DENY_TARGET.has(plain[k]) && n >= 2 && DENY_PASSIVE.has(plain[n - 1]) && (plain[n - 2] === "never" || plain[n - 2] === "not")
    && !plain.some((w) => DENY_OFFER.has(w))) return "";
  const keep = [];
  for (let i = 0; i < n; i++) {
    if (!DENY_CUE.has(plain[i])) { keep.push(words[i]); continue; }
    let j = i + 1;
    while (j < n && DENY_FILLER.has(plain[j])) j++;
    if (j >= n || !DENY_TARGET.has(plain[j])) { keep.push(words[i]); continue; }
    // Denied from the cue to the clause end or the next offering word.
    let end = j + 1;
    while (end < n && !DENY_OFFER.has(plain[end])) end++;
    i = end - 1;
  }
  return keep.length === n ? clause : ` ${keep.join(" ")} `;
}
/** The text with every denied person output left out: a cue (no, never,
 *  not, without, nor, excluding) followed through function words by a person
 *  or channel word, to the clause end or the next offering word; and a
 *  clause that opens on one and ends "is never returned". Any other word
 *  after the cue keeps the clause ("no signup", "not just emails"). */
export function withoutDenials(text) {
  const s = String(text || "").slice(0, NORM_MAX);
  if (!/\b(?:no|never|not|without|nor|excluding|excludes)\b/i.test(s)) return s;
  // A denied list runs on through its short items to a last "or" or "nor"
  // item: "stores no wallet keys, API keys, or customer contact information".
  const parts = s.split(DENY_BREAK);
  let open = false;
  for (let i = 0; i < parts.length; i += 2) {
    const words = parts[i].trim().split(/\s+/).filter(Boolean).map((w) => denyWord(w).replace(/[^\p{L}\p{N}]+/gu, ""));
    const sep = parts[i - 1];
    if (open && sep === "," && (words[0] === "or" || words[0] === "nor")) { parts[i] = " "; open = false; continue; }
    const listItem = open && sep === "," && words.length <= 3 && !words.some((w) => DENY_TARGET.has(w) || DENY_OFFER.has(w) || DENY_CUE.has(w));
    const out = deniedClause(parts[i]);
    const cue = words.findIndex((w) => DENY_CUE.has(w));
    open = listItem || (cue >= 0 && !words.slice(cue).some((w) => DENY_OFFER.has(w)) && out === parts[i]);
    parts[i] = out;
  }
  return parts.join("");
}

// Channels, longest first: [words, kind]. kind "a" is always a person's
// data ("direct dial", "home address", "personal email"); "p" a plural inbox
// or number ("emails", "phone numbers"); "c" contacts ("contacts", "contact
// details"); "s" a singular inbox or number; "addr" a postal address and
// "prof" a profile (a person's only when bound to one, or for an address a
// home, or a LinkedIn profile); "dm" a decision maker (always a person).
const CHANNELS = [
  ["contact details", "c"], ["contact info", "c"], ["contact information", "c"], ["contact data", "c"], ["contact emails", "c"], ["contact numbers", "c"],
  ["contact phones", "c"], ["contact persons", "a"], ["contact people", "a"], ["contact names", "a"], ["contact name", "a"], ["contact email", "s"], ["contact number", "s"], ["contact phone", "s"], ["contact person", "a"],
  ["email addresses", "p"], ["email address", "s"], ["mail addresses", "p"], ["phone numbers", "p"], ["phone number", "s"], ["telephone numbers", "p"], ["telephone number", "s"],
  ["mobile numbers", "a"], ["mobile number", "a"], ["mobile phones", "a"], ["mobile phone", "a"], ["cell numbers", "a"], ["cell number", "a"], ["cell phones", "a"], ["cell phone", "a"],
  ["direct dials", "a"], ["direct dial", "a"], ["direct lines", "a"], ["direct line", "a"], ["whatsapp numbers", "p"], ["decision makers", "dm"], ["decision maker", "dm"],
  ["linkedin profiles", "prof"], ["linkedin profile", "prof"], ["linkedin urls", "prof"], ["linkedin url", "prof"], ["home addresses", "a"], ["home address", "a"],
  ["residential addresses", "a"], ["residential address", "a"], ["personal emails", "a"], ["personal email", "a"], ["personal phones", "a"], ["personal phone", "a"],
  ["emails", "p"], ["email", "s"], ["phones", "p"], ["phone", "s"], ["telephones", "p"], ["telephone", "s"], ["mobiles", "p"], ["contacts", "c"],
  ["addresses", "addr"], ["address", "addr"], ["profiles", "prof"], ["profile", "prof"],
].map(([w, kind]) => [w.split(" "), kind]);
const CHANNEL_FIRST = new Set(CHANNELS.map(([w]) => w[0]));
// An exact gate for statesPersonOutput: every mention starts on a
// CHANNEL_FIRST word, and outClauses only lowercases, drops apostrophes, joins
// "e mail" (CHANNEL_FIRST holds "mail") and "linked in" and splits, so a text
// that holds none of these words (or "linked") anywhere, read the same way,
// has no mention.
const CHANNEL_GATE = new RegExp([...CHANNEL_FIRST, "linked"].join("|"));
const mayNameChannel = (text) => CHANNEL_GATE.test(String(text || "").toLowerCase().replace(/[\u2019']/g, ""));
const wordSet = (s) => new Set(s.split(" "));
// A verb or a preposition that takes the channel in.
const INPUT_GOV = wordSet("validate validates validating validation verify verifies verifying verification check checks checking parse parses parsing format formats formatting normalize normalizes normalizing normalise normalises clean cleans cleaning cleanse cleanup dedupe dedupes deduplicate deduplicates send sends sending draft drafts compose composes by from via using given");
// A word that says the clause hands something back.
const OUTPUT_CUE = wordSet("returns return returning outputs output gives provides provide adds add appends append appended including includes include plus find finds finding found extract extracts extracting extraction scrape scrapes scraping scraped collect collects collecting harvest harvests harvesting reveal reveals revealing export exports exporting discover discovers discovering get gets getting fetch fetches pull pulls retrieve retrieves locate locates enrich enriches enriched enriching enrichment deliver delivers yields lookup looks look search searches searching");
// Words that end a governed list item.
const ITEM_STOP = wordSet("in on at to for into with without across against per than before after through over under about and or nor then that which who whose where when while if");
// After the channel: infrastructure, a check or a page, not the data.
const INFRA_AFTER = wordSet("security provider providers authentication auth setup dns policy policies configuration config infrastructure posture routing deliverability sending sender server servers domain domains service services hosting host hosts record records header headers draft drafts template templates body bodies campaign campaigns marketing newsletter newsletters verification verifications verify validation validations validator validators validate verifier verifiers check checks checker checkers checking verdict verdicts syntax format formats formatting formatter risk reputation spam bounce bounces intel intelligence hygiene accuracy quality type types carrier carriers country countries region regions metadata parse parser parsing normalization standardization field fields column columns schema schemas property properties attribute attributes key keys param params parameter parameters input inputs regex pattern patterns page pages form forms link links url urls button buttons section sections alias aliases forwarding signature signatures thread threads inbox inboxes client clients mx spf dmarc dkim alert alerts notification notifications agent agents call calls bot bots assistant assistants reminder reminders receipt receipts confirmation confirmations otp code codes login logins signup signups");
// Before the channel: a message, a check's subject or the caller's own list.
const NOT_OUT_BEFORE = wordSet("inbound outbound incoming outgoing transactional marketing cold spam phishing received sent forwarded disposable temporary throwaway burner catch fake test duplicate duplicated existing your own crm saved imported uploaded given input supplied provided sender recipient invalid bounced");
// Before the channel: it is data handed back.
const OUTPUT_MOD = wordSet("work business professional corporate company public published contact role generic verified direct mobile cell press sales support info found extracted scraped enriched raw blurred real shared official main primary listed personal private home current best");
// A person the channel belongs to ("employee emails", "a lead's phone",
// "emails of executives"). Apostrophes are dropped, so "lead's" reads "leads".
const PERSON_NOUN = wordSet("person persons people peoples individual individuals someone someones somebody somebodys anyone anyones everyone everyones employee employees staff team member members executive executives founder founders lead leads prospect prospects contact contacts customer customers user users owner owners subscriber subscribers candidate candidates applicant applicants resident residents tenant tenants homeowner homeowners debtor debtors driver drivers patient patients student students ceo ceos cfo cfos cto ctos director directors officer officers manager managers rep reps recruiter recruiters influencer influencers creator creators author authors");
const PERSON_MOD = wordSet("work personal business direct mobile cell home current private verified professional corporate contact public primary main s");
// A lead, a prospect or a customer can be a company: its inbox or number is
// a person's, its profile or address is not read as one.
const MAYBE_COMPANY = wordSet("lead leads prospect prospects customer customers");
const BOUND_AFTER = wordSet("of for behind");
const AT_ORG = wordSet("company companies business businesses organization organizations organisation organisations firm firms domain domains account accounts employer employers brand brands startup startups");
const BOUND_DET = wordSet("a an the any each every all your their its his her up to new senior key target named one");
const NOT_PERSON_BEFORE = wordSet("company companies business businesses organization organizations brand brands corporate");
const TEXT_SOURCE = / (?:from|in|within|inside|out of) (?:(?:a|an|the|any|your|given|raw|free|unstructured|plain|supplied|pasted|arbitrary|some|this|each|one|[0-9]+) )*(?:text|texts|document|documents|doc|docs|resume|resumes|cv|cvs|pdf|pdfs|file|files|string|strings|message|messages|transcript|transcripts|input|payload|image|images|screenshot|screenshots|ticket|tickets|chat|chats|conversation|conversations|note|notes|prompt|prompts|paragraph|paragraphs|sentence|sentences|content)(?: (?:or|and) (?:an? |the )?([a-z]+))? /;
const WEB_SOURCE = / (?:url|urls|website|websites|site|sites|domain|domains|webpage|webpages|web|online|internet|homepage|homepages|page|pages|crawl|crawls|crawling|scrape|scrapes|scraping) /;
// Contacts read off a site or a page (a contact scraper; a domain's WHOIS
// contacts are not this).
const SITE_SOURCE = / (?:website|websites|site|sites|webpage|webpages|homepage|homepages|page|pages|crawl|crawls|crawling|scrape|scrapes|scraping) /;

// A clause as tokens: words, and "," for a list mark (a comma, a slash, an
// ampersand, a plus) or ":" for a soft mark (a colon, a bracket, a quote, a
// dash between spaces), which neither ends the clause nor joins two words.
function outClauses(text) {
  const s = String(text || "").slice(0, NORM_MAX).toLowerCase()
    .replace(/[’']/g, "")
    .replace(/\be[\s-]?mail(s?)\b/g, "email$1")
    .replace(/\blinked in\b/g, "linkedin")
    .replace(/([.!?])(?=[^\s.!?])/g, " ");
  const clauses = [];
  let cur = [];
  for (const m of s.matchAll(/[\p{L}\p{N}]+|[.!?;|]+|[,/&+]|\s-\s|[^\s\p{L}\p{N}]/gu)) {
    const t = m[0];
    if (/^[\p{L}\p{N}]/u.test(t)) cur.push(t);
    else if (/^[.!?;|]/.test(t)) { if (cur.length) clauses.push(cur); cur = []; }
    else if (/^[,/&+]$/.test(t)) cur.push(",");
    else if (t === "-" || t === "_") continue; // a hyphen inside a word: "role-based" reads "role based"
    else cur.push(":");
  }
  if (cur.length) clauses.push(cur);
  return clauses;
}
const isWord = (t) => t !== undefined && t !== "," && t !== ":";
// A preposition takes in identifiers only: "from a domain, URL or email",
// "by name or phone", never "from its jobs board, tech stack, role contacts".
const PREPOSITION_GOV = wordSet("by from via using given");
const IDENT = wordSet("domain domains url urls email emails address addresses name names phone phones number numbers id ids username usernames handle handles ticker tickers website websites site sites link links linkedin slug slugs company companies wallet wallets ip ips query queries string strings e164 cik lei vat a an the any its their your his her one given work business full first last mobile cell contact x");
// The last token index a governor at g takes in: list items of at most six
// words, separated by list marks or and/or, each item ended by a stop word,
// a cue, another governor or a soft mark; after a preposition, only items
// of identifier words.
function governedExtent(tok, g) {
  const prep = PREPOSITION_GOV.has(tok[g]);
  // "find and verify", "find, verify": coordinated with an output verb.
  const before = tok[g - 1];
  if ((before === "," || before === "and" || before === "or" || before === "then") && OUTPUT_CUE.has(tok[g - 2])) return g;
  let i = tok[g + 1] === ":" ? g + 2 : g + 1;
  let last = g;
  for (;;) {
    while (tok[i] === "," || tok[i] === "and" || tok[i] === "or" || tok[i] === "nor") i++;
    let n = 0;
    const from = i;
    while (n < 6 && isWord(tok[i]) && !ITEM_STOP.has(tok[i]) && !OUTPUT_CUE.has(tok[i]) && !INPUT_GOV.has(tok[i])) { i++; n++; }
    if (!n) return last;
    if (prep && tok.slice(from, i).some((w) => !IDENT.has(w))) return last;
    last = i - 1;
    if (!(tok[i] === "," || tok[i] === "and" || tok[i] === "or" || tok[i] === "nor")) return last;
  }
}
function channelAt(tok, i) {
  if (!CHANNEL_FIRST.has(tok[i])) return null;
  for (const [w, kind] of CHANNELS) {
    let k = 0;
    while (k < w.length && tok[i + k] === w[k]) k++;
    if (k === w.length) return { len: w.length, kind };
  }
  return null;
}
function personBound(tok, i, len, strict) {
  const person = (w) => PERSON_NOUN.has(w) && !(strict && MAYBE_COMPANY.has(w));
  // Before: up to two modifiers, then a person ("employee work emails").
  let j = i - 1;
  for (let m = 0; m < 2 && PERSON_MOD.has(tok[j]); m++) j--;
  if (person(tok[j]) && !NOT_PERSON_BEFORE.has(tok[j - 1])) return true;
  // After: the people at a company ("contacts at any company", "emails at a
  // domain").
  let k = i + len;
  if (!strict && (tok[k] === "at" || tok[k] === "inside" || tok[k] === "within")) {
    let q = k + 1;
    while (BOUND_DET.has(tok[q])) q++;
    if (AT_ORG.has(tok[q])) return true;
  }
  // After: "of", "for" or "behind", up to three determiners or words, a person.
  if (!BOUND_AFTER.has(tok[k])) return false;
  k++;
  for (let n = 0; n < 4 && isWord(tok[k]); n++, k++) {
    if (person(tok[k])) return true;
    if (!BOUND_DET.has(tok[k]) && !/^[0-9]+$/.test(tok[k]) && n >= 2) return false;
  }
  return false;
}
const EMAIL_KIND = /email|mail/;
const baseOf = (w) => (EMAIL_KIND.test(w) ? "email" : /phone|mobile|cell|dial|line|number|telephone/.test(w) ? "phone" : "contact");
/** Whether one field's text states a person's data as an output (above). */
function statesPersonOutput(text) {
  return mayNameChannel(text) && statedPersonOutput(text);
}
function statedPersonOutput(text) {
  for (const tok of outClauses(withoutDenials(text))) {
    const plain = ` ${tok.filter(isWord).join(" ")} `;
    const web = SITE_SOURCE.test(plain);
    // Given text read as the source, not text or a page ("in text or a URL").
    const src = plain.match(TEXT_SOURCE);
    const textOnly = !!src && !(src[1] && WEB_SOURCE.test(` ${src[1]} `));
    // First pass: every mention, with what governs it and what surrounds it.
    let outMode = false;
    let cueAt = -9;
    let governedTo = -1;
    const mentions = [];
    for (let i = 0; i < tok.length; i++) {
      const t = tok[i];
      if (!isWord(t)) continue;
      const ch = channelAt(tok, i);
      if (!ch) {
        if (OUTPUT_CUE.has(t)) { outMode = true; cueAt = i; }
        if (INPUT_GOV.has(t)) governedTo = Math.max(governedTo, governedExtent(tok, i));
        continue;
      }
      const next = tok[i + ch.len];
      if (!INFRA_AFTER.has(next)) {
        mentions.push({ ...ch, i, prev: tok[i - 1], first: tok[i], base: baseOf(tok.slice(i, i + ch.len).join(" ")), cueBefore: i - cueAt <= 3, governed: i <= governedTo, bound: personBound(tok, i, ch.len, ch.kind === "addr" || ch.kind === "prof") });
      }
      i += ch.len - 1;
    }
    // An inbox and a number together in one clause read as contact data.
    const bases = new Set(mentions.filter((m) => !m.governed && !textOnly && (m.kind === "p" || m.kind === "s") && !NOT_OUT_BEFORE.has(m.prev)).map((m) => m.base));
    const pair = bases.has("email") && bases.has("phone");
    for (const m of mentions) {
      if (m.kind === "dm") return true;
      if (m.kind === "a") { if (!m.governed) return true; continue; }
      if (m.bound) { if (!(m.governed && m.kind === "s")) return true; continue; }
      if (m.governed) continue;
      if (m.kind === "prof") { if (m.first === "linkedin" && !NOT_PERSON_BEFORE.has(m.prev)) return true; continue; }
      if (m.kind === "addr") { if (m.prev === "home" || m.prev === "residential" || m.prev === "personal" || m.prev === "private") return true; continue; }
      if (NOT_OUT_BEFORE.has(m.prev)) continue;
      if (OUTPUT_MOD.has(m.prev) || m.prev === "with") return true;
      // Given text as the source lifts only an unmodified mention.
      if (textOnly) continue;
      if (m.kind === "p" && (outMode || pair)) return true;
      // Contacts read off a website or a page: a contact scraper.
      if (m.kind === "c" && (m.cueBefore || web)) return true;
      if (m.kind === "s" && outMode && pair) return true;
    }
  }
  return false;
}

// Plain words for the phrase readings below: lowercase, apostrophes dropped,
// every other run of non-letters one space.
const plainWords = (s) => ` ${String(s).slice(0, NORM_MAX).toLowerCase().replace(/[’']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
// A person's data named as a phrase: a number, a plate or a vehicle in and
// its owner, subscriber or caller name out; a phone registered on a
// messaging app and its profile name; a person's address, relatives or
// associates; anyone looked up by name; an email found from a person's name;
// the social profiles behind an email or a phone; staff names; applicants
// screened or scored.
const MESSAGING_APP = "(?:whatsapp|telegram|signal|viber|wechat|imessage|facebook|instagram|a messaging (?:app|service)|messaging apps?|social (?:media|networks?))";
const PERSON_DATA_OUT = new RegExp([
  " phone numbers?(?: [a-z0-9]+){0,6} (?:owners?|subscribers?|callers?) (?:full )?(?:names?|details|identity|address|addresses|info|information|profile) ",
  " (?:number|phone|mobile|plate|vehicle|vin|calling)(?: [a-z0-9]+){0,8} registered owners? (?:full )?names? ",
  " (?:vins?|plates?|license plates?|number plates?|vehicles?|registrations?)(?: [a-z0-9]+){0,8} (?:registered )?owners? (?:full )?(?:names?|address(?:es)?|details|identity|info|information|contact|phone|phones|phone numbers?) ",
  " (?:registered )?owners? (?:full )?(?:names?|address(?:es)?|details|identity|info|information|contact)(?: [a-z0-9]+){0,6} (?:of|for|from|by) (?:a |an |any |the |its |each )?(?:vins?|plates?|license plates?|vehicles?|registration) ",
  " who owns (?:a |an |any |this |that |the )?(?:phone |mobile |cell )?(?:number|phone) ",
  " caller (?:id )?names? ",
  ` phone numbers?(?: [a-z0-9]+){0,4} (?:is |are )?registered (?:on|with) ${MESSAGING_APP}(?: [a-z0-9]+){0,8} (?:profile names?|display names?|owners? names?|profile pictures?|photos?|names?) `,
  // A number checked against an app and its account resolved: a reverse lookup.
  " phone numbers?(?: [a-z0-9]+){0,4} (?:is |are )?registered (?:on|with) [a-z0-9]+(?: [a-z0-9]+){0,10} resolves? ",
  " (?:relatives|known associates|possible associates|last known address(?:es)?|(?:home|residential|current) address(?:es)? history|(?:persons?|someones?|somebodys?|individuals?|peoples?) (?:home |residential |current |past |previous )?address(?:es)?(?: history)?) ",
  " locates? (?:a |the |any )?debtors? ",
  " (?:anyone|anybody|any person|someone)(?: [a-z0-9]+){0,4} by (?:their |full |first and last )?names? ",
  " (?:find|finds|finding|guess|guesses|guessing|get|gets|look up|looks up|lookup|discover|discovers|locate|locates)(?: [a-z0-9]+){0,4} (?:emails?|email address(?:es)?|work address(?:es)?)(?: [a-z0-9]+){0,4} (?:by|from) (?:a |their |his |her )?(?:full |first and last |first )?names? ",
  " first names?(?: and)? last names?(?: [a-z0-9]+){0,8} (?:get|gets|returns?|find|finds|guess|guesses|look up|looks up|lookup)(?: [a-z0-9]+){0,3} (?:work |business |personal )?(?:emails?|email address(?:es)?|work address(?:es)?) ",
  " social (?:media )?(?:profiles?|accounts?)(?: [a-z0-9]+){0,8} (?:belong to|belongs to|belonging to|behind|linked to) (?:an |a |the |any )?(?:email|e mail|phone|phone number|person|persons|people) ",
  " (?:staff|team members?|staff members?|employees?)(?: s)? (?:names?|list|lists|directory|directories) ",
  " names? and (?:job )?titles? ",
  " (?:score|scores|scoring|screen|screens|vet|vets|vetting) (?:rental |prospective )?(?:applicants|tenants|renters|job candidates) ",
].join("|"));
const PERSON_DATA_STEMS = /phone|owner|plate|calling|subscriber|caller|relative|associate|address|debtor|anyone|anybody|someone|person|email|staff|employ|team member|social|applicant|tenant|renter|candidate|title/;
const OUT_FIELD_MAX = NAME_MAX;
/** The listing's own fields the output reading takes, each alone. */
function outFields(row) {
  const path = (asText(row.route) || asText(row.path)).slice(0, OUT_FIELD_MAX).replace(/[^\p{L}\p{N}]+/gu, " ");
  const ids = [asText(row.slug), asText(row.name)].map((x) => x.slice(0, OUT_FIELD_MAX)).flatMap((x) => (splitCase(x) === x ? [x] : [x, splitCase(x)])).map((x) => x.replace(/[_-]+/g, " "));
  return [path, ...ids, asText(row.description).slice(0, OUT_DESC_MAX)].filter(Boolean);
}
/** "person_data_out" when the listing states a person's data as an output, or null. */
export function personOutput(row) {
  if (!row || typeof row !== "object") return null;
  for (const f of outFields(row)) {
    if (statesPersonOutput(f)) return "person_data_out";
    const t = withoutDenials(f);
    if (PERSON_DATA_STEMS.test(t.toLowerCase()) && PERSON_DATA_OUT.test(plainWords(t))) return "person_data_out";
  }
  return null;
}

// Whether a name states an inbox or a phone as the thing it works on, not as
// its input ("Email Enrichment API", "Enrich employee emails"; never "from a
// domain, URL or email", "email provider").
function channelNamed(name) {
  for (const tok of outClauses(name)) {
    let governedTo = -1;
    for (let i = 0; i < tok.length; i++) {
      if (!isWord(tok[i])) continue;
      const ch = channelAt(tok, i);
      if (!ch) { if (INPUT_GOV.has(tok[i])) governedTo = Math.max(governedTo, governedExtent(tok, i)); continue; }
      if (ch.kind === "addr" || ch.kind === "prof") { i += ch.len - 1; continue; }
      if (i > governedTo && !INFRA_AFTER.has(tok[i + ch.len]) && !NOT_OUT_BEFORE.has(tok[i - 1])) return true;
      i += ch.len - 1;
    }
  }
  return false;
}

// A lead's enrichment the listing words as company data: its name or its
// description states a company, domain or website record as what it
// returns or enriches. Read only beside no stated person output
// (personalDataMatch refuses that first), and never from a tag.
const COMPANY_OUTPUT = / (?:company|companies|business|businesses|organization|organizations|organisation|organisations|firm|firms|domain|domains|website|websites|startup|startups|brand|brands|store|stores|merchant|merchants|vendor|vendors|entity|entities|corporate) (?:profile|profiles|data|record|records|details|info|information|metadata|evidence|signals?|identity|enrichment|enrich|research|registration|registry|intel|intelligence|facts|summary|type|types|score|scores|scoring|quality|socials|social profiles|social links|age|firmographics?) | firmographics? | firmographic (?:fields|data|records?) | tech(?:nology)? stacks? | industry codes? | (?:enrich|enriches|enriched|enriching) (?:(?:a|an|the|one|any|each|every|public|up|to|[0-9]+) )*(?:company|companies|domain|domains|business|businesses|website|websites|organization|organizations|startup|startups|brand|brands|store|stores) /;
export function leadExempt(row) {
  if (!row || typeof row !== "object") return false;
  return [asText(row.name), asText(row.description).slice(0, OUT_DESC_MAX)].some((t) => COMPANY_OUTPUT.test(plainWords(withoutDenials(t))));
}

// Every pattern id a text matches, in PERSONAL_DATA_PATTERNS order, read on
// both readings (segments and flat), behind the two gates.
// `flatOf` makes the flat reading on demand: a text the raw gate refuses
// (most rows) never builds it.
function patternIds(raw, flatOf) {
  const ids = [];
  if (!rawGate(raw)) return ids;
  for (const t of [normalize(raw), normalizeFlat(flatOf())]) {
    if (!PREFILTER.test(t)) continue;
    for (const p of PERSONAL_DATA_PATTERNS) {
      if (ids.includes(p.id) || !p.re.test(t)) continue;
      if (p.personOnly && NOT_A_PERSON_SUBJECT.test(t) && !PERSON_SUBJECT.test(t)) continue;
      ids.push(p.id);
    }
  }
  return PERSONAL_DATA_PATTERNS.map((p) => p.id).filter((id) => ids.includes(id));
}

// The channel products (an email, contact or phone lookup) and enrichment:
// read on the route path, slug, name and description lead, never on a tag
// alone (owner decision: a lookup tag does not refuse a listing whose own
// words name no such product). Every other pattern (people search, a
// background check, a skip trace, a person's address ...) refuses on a tag
// too.
const TAG_BLIND = new Set(["email_lookup", "contact_finder", "phone_lookup", "person_enrichment", "lead_enrichment"]);

/** The id of the first personal-data rule the route's own text matches, or null. */
export function personalDataMatch(row) {
  if (typeof row === "string") {
    const ids = patternIds(row, () => row);
    const first = ids.find((id) => id !== "lead_enrichment");
    if (first) return first;
    const out = personOutput({ description: row });
    if (out) return out;
    return ids.length ? (leadExempt({ description: row }) ? null : "lead_enrichment") : null;
  }
  if (!row || typeof row !== "object") return null;
  const named = [namedPersonalData(row.slug), namedPersonalData(row.name)];
  const strictNamed = named.find((n) => n && n !== "lead_enrichment");
  if (strictNamed) return strictNamed;
  // The four readings (segments and flat, with and without the tags) share
  // one read of the row's fields and of each lead.
  const f = routeFields(row);
  const lead = leadOf(f.description);
  let flatLead;
  const flatOf = (tags) => () => joinRouteText(f, (flatLead ??= firstSentenceOf(f.description)), " ", tags);
  const joined = joinRouteText(f, lead, " | ");
  let all = patternIds(joined, flatOf(f.tags));
  // The joined text is read to NORM_MAX, so one long field (a name, a slug,
  // a path, the tags) would push the fields after it past the cut: each
  // field is then read alone too, the tags for what a tag may refuse.
  const alone = joined.length > NORM_MAX
    ? [f.path, f.slug, f.name, ...f.ids, lead].flatMap((t) => patternIds(t, () => (t === lead ? (flatLead ??= firstSentenceOf(f.description)) : t)))
    : null;
  if (alone) all = [...all, ...alone, ...patternIds(f.tags, () => f.tags)];
  const strong = all.find((id) => !TAG_BLIND.has(id));
  if (strong) return strong;
  // Without the tags: the same text when the row has none.
  let own = f.tags === "" && !alone ? all : patternIds(joinRouteText(f, lead, " | ", ""), flatOf(""));
  if (alone) own = [...own, ...alone];
  const channel = own.find((id) => id !== "lead_enrichment");
  if (channel) return channel;
  if (inboxEnrichment(f, lead) || spacedPersonEnrichment(f, lead)) return "person_enrichment";
  const out = personOutput(row);
  if (out) return out;
  if (own.includes("lead_enrichment") || named.includes("lead_enrichment")) return leadExempt(row) ? null : "lead_enrichment";
  return null;
}

/**
 * The excluded category a route falls in, or null. The one question every
 * reader asks: dispatchEligibility (labels and the resolver's Base gate),
 * routeQuery (in-thread and in the router worker, which imports the same
 * index module) and route-execute's candidate filter for every chain.
 */
/** Both gates, for the test that holds the raw one to be a superset. */
export const __routeCategoryGatesForTests = Object.freeze({ rawGate, prefilter: (s) => PREFILTER.test(normalize(s)), prefilterSource: PREFILTER.source,
  outputRegexes: Object.freeze({ PERSON_DATA_OUT, COMPANY_OUTPUT, TEXT_SOURCE, WEB_SOURCE, SITE_SOURCE }),
  // The two cost gates beside the readings they skip, for the test that holds
  // each gate to pass every text its reading would act on.
  namedGate: (field) => NAMED_GATE.test(String(field).slice(0, NAME_MAX).toLowerCase()),
  namedRead: (field) => namedReadings(String(field).slice(0, NAME_MAX)),
  channelGate: mayNameChannel, channelRead: statedPersonOutput,
  channelWords: Object.freeze([...CHANNEL_FIRST]) });

export function routeExcludedCategory(row) {
  if (personalDataMatch(row)) return "personal_data";
  // A router row's own slug (matchSlug, the one the ranking scores) is read too.
  const own = row && typeof row === "object" && typeof row.matchSlug === "string" && row.matchSlug && row.matchSlug !== row.slug ? row.matchSlug : null;
  return own && personalDataMatch({ ...row, slug: own }) ? "personal_data" : null;
}

// People-adjacent: a listing the rule passed whose own words touch people or
// a person's data (a person, an owner, a resident, an email, a phone, a
// contact, a profile, an identity, a background, a plate, a VIN, a court, a
// voter, a registrant), or the words a lead list sold as company data uses
// (enrichment, firmographics, executives, officers, founders, a headcount).
// Common words a lead list shares with ordinary listings (team, org) are
// left out so the judge stays rarely asked; the delivery check reads every
// bought answer whatever the listing says. The router's buy path asks the people-data judge
// (src/tool-judge.js judgePeopleData) about such a listing only, so the model
// is asked rarely; every other listing is decided by the rule alone. Read on
// the route path, slug, name, tags and the description's lead, as plain words.
const PEOPLE_ADJACENT = / (?:person|persons|people|peoples|individual|individuals|someone|somebody|anyone|owner|owners|ownership|resident|residents|occupant|occupants|email|emails|phone|phones|contact|contacts|profile|profiles|identity|identities|identify|background|employee|employees|staff|tenant|tenants|applicant|applicants|candidate|candidates|directory|linkedin|social|plate|plates|vin|vins|driver|drivers|voter|voters|court|courts|criminal|arrest|arrests|relatives|genealogy|obituary|obituaries|birth|ssn|registrant|registrants|username|usernames|caller|subscriber|subscribers|debtor|debtors|lead|leads|prospect|prospects|patient|patients|student|students|enrich|enrichment|firmographic|firmographics|executive|executives|officer|officers|founder|founders|headcount|kyb) /;
/** Whether the listing's own words touch people (see above). */
export function peopleAdjacent(row) {
  if (!row || typeof row !== "object") return false;
  const tags = Array.isArray(row.tags) ? row.tags.map(asText).join(" ") : "";
  const path = asText(row.route) || asText(row.path) || "";
  const fields = [path, asText(row.slug), asText(row.matchSlug), asText(row.name), tags, leadOf(asText(row.description))];
  return fields.some((t) => t && PEOPLE_ADJACENT.test(plainWords(splitCase(t.slice(0, NORM_MAX)))));
}
