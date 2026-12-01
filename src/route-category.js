// Route categories the router lists but never buys.
//
// The router buys from outside sellers with this host's own wallet on behalf
// of buyers it cannot identify. A route whose product is personal data about
// an individual (people search, background checks, skip tracing, reverse
// phone or email lookup, enrichment of a named person, a person's criminal or
// court records, tenant or employment screening, a person's address or
// relatives, a company's decision-maker, a person's profile, and the
// contacts published on a company's or a business's website, which list
// named staff as often as role inboxes) stays LISTED in the index like any other route, but it is not
// router-dispatchable: dispatchEligibility labels it `category_excluded`,
// routeQuery never ranks it, and route-execute never selects or pays it.
//
// The decision reads only the route's own text as the index stores it: its
// path, slug, name, tags and the first sentence of its description (the
// product, not every use it lists). A tag alone refuses a contact-channel
// kind only beside a person word (see TAG_NEEDS_PERSON). Deterministic, no
// model, no network.
//
// THE PATTERN LIST IS HERE AND NOWHERE ELSE. Each pattern names the product,
// not a word that merely occurs in one: company enrichment (without its
// published contacts), firmographics,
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
const RAW_STEMS = /people|person|individual|someone|somebody|background|skip|reverse|white|criminal|arrest|conviction|mugshot|inmate|offender|tenant|renter|applicant|employ|relative|associate|live|reside|enrich|caller|cnam|finder|linkedin|prospect|lead|email|contact|phone|candidate|decision|profile|username|handle/;
function rawGate(s) {
  return RAW_STEMS.test(String(s || "").slice(0, NORM_MAX).toLowerCase().replace(/[\u2019']/g, ""));
}

// A cheap gate: no pattern below can match text that carries none of these.
const PREFILTER = /\b(?:people|person|persons|individual|individuals|someone|somebody|someones|background|skip|reverse|white ?pages|criminal|arrest|conviction|convictions|mugshots?|inmate|inmates|offender|offenders|tenant|tenants|renter|applicant|applicants|employment|employee|employees|relatives|associates|lives|lived|resides|enrich|enriches|enriching|enriched|enrichment|caller|cnam|finder|linkedin|prospect|prospects|leads?|email|emails|contact|contacts|phone|candidates?|decision|profiles?|username|usernames|handle)\b/;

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
  { id: "tenant_employment_screening", re: /\b(?:tenant|renter|rental applicant|applicant|pre employment|preemployment|employment) screening (?:report|reports|check|checks|api|search|lookup)\b|\bscreen (?:a |an |any )?(?:rental |job |prospective )?(?:tenant|renter|applicant|job candidate|employee|new hire|hire)s?\b|\b(?:employment|employee) (?:verification|history check|background)\b|\b(?:tenant|applicant) background\b/ },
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
  // An audit or a check of a site's contact discovery is not a finder.
  { id: "contact_finder", re: /\bcontacts? (?:finder|finders|lookup|look up|locator|discovery|enrich|enrichment)\b(?! (?:audit|audits|check|checks|score|scores|test|tests)\b)/ },
  { id: "phone_lookup", re: /\bphone (?:number |numbers )?(?:lookup|lookups|look up|finder|owner|owners)\b/ },
  // A named person found or profiled: a company's decision-maker, a
  // person's profile, a profile looked up by a username or handle.
  { id: "decision_maker", re: /\b(?:find|finds|finding|search|searches|search for|identify|identifies|locate|locates|get|gets|look up|looks up|lookup|discover|discovers)(?: [a-z0-9]+){0,3} decision makers?\b|\bdecision makers? (?:search|searches|lookup|look up|finder|finders|ids?|by (?:title|name|role|seniority|company|domain)|at (?:a |an |any |the |one )?(?:company|companies|domain|organization)|for (?:a |an |any |the |one )?(?:company|companies|domain|organization))\b/ },
  { id: "person_profile", re: /\b(?:persons|someones|individuals|somebodys) (?:[a-z0-9]+ ){0,3}profiles?\b|\bprofiles? (?:by|from|for) (?:a |an |their |his |her |one |any )?(?:username|usernames|user name|user handle|social handle|handle|profile slug|profile url|linkedin url)\b/ },
  { id: "person_enrichment", re: /\b(?:people|peoples|person|persons|contact|contacts|individual|individuals|candidate|candidates) (?:(?:lead|leads|prospect|prospects) )?(?:data )?(?:enrich|enriches|enriching|enriched|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my )?(?:people|person|persons|contact|contacts|individual|individuals|candidate|candidates|linkedin)\b/ },
  // A lead or a prospect is a person unless the listing is about a company,
  // a business or a website and names no person ("vendor verification and
  // lead enrichment" on a business registry, "enrich lead details" for places).
  { id: "lead_enrichment", leadWord: true, re: /\b(?:lead|leads|prospect|prospects) (?:data )?(?:enrich|enriches|enriching|enriched|enrichment)\b|\b(?:enrich|enriches|enriching|enriched) (?:a |an |the |any |your |my )?(?:lead|leads|prospect|prospects)\b/ },
]);

// A listing's slug or name alone, each read the way src/capability-gaps.js
// reads it (gapNamedBy: identifiers split at case boundaries, every other
// character a space). A seller NAMED for finding a person's email or for
// enriching a person (the email-finder and person-enrichment families) is
// personal data whatever else its name says, so these mirror what those
// families accept, as a superset (scripts/test-capability-gaps.js holds the two
// together).
// A detector or redactor "finds emails" in the text it is given: not a finder.
// The name must say so: a detector, redactor, masker, anonymizer, scrubber or
// sanitizer by that noun, or a detect, redact, mask, strip or find IN given
// text (a document, a string, a prompt, a log). A claim about the listing
// itself ("PII-free", "privacy-safe", "compliant") is never one, and a name
// that also points at a person or a person's data is never one.
const DETECTOR_TOOL = / (?:detectors?|redactors?|maskers?|anonymi[sz]ers?|scrubbers?|sanitizers?) /;
const DETECTOR_IN_TEXT = / (?:detect|detects|detecting|detection|redact|redacts|redacting|redaction|mask|masks|masking|anonymi[sz]e|anonymi[sz]es|anonymi[sz]ing|scrub|scrubs|scrubbing|strip|strips|stripping|find|finds|finding)(?: [a-z0-9]+){0,8} (?:in|from) (?:(?:a|an|the|any|your|given|supplied|provided|raw|free|plain) ){0,2}(?:text|texts|document|documents|string|strings|prompt|prompts|log|logs|blob|blobs|payload|payloads|message bodies|transcripts?) /;
const DETECTOR_PERSON = / (?:person|persons|people|peoples|individual|individuals|someone|someones|somebody|somebodys|anyone|anyones|anybody|anybodys|employee|employees|candidate|candidates|applicant|applicants|tenant|tenants|renter|renters|prospect|prospects|lead|leads|decision makers?) | (?:by|from|with) (?:a |their |his |her )?(?:full |first and last |first |last )?names? /;
/** Whether a name or slug, read as plain words (" a b c "), names a detector
 *  or redactor of personal data in given text and nothing about a person.
 *  src/capability-gaps.js reads it for the email-finder family. */
export function namesDetector(n) {
  const s = String(n);
  return (DETECTOR_TOOL.test(s) || DETECTOR_IN_TEXT.test(s)) && !DETECTOR_PERSON.test(s) && !PERSONAL_OUTPUT.test(s);
}
// A finder of contacts named in so many words ("Find contacts"), not of a
// contact page or form.
const NAMED_CONTACT_FINDER = / (?:find|finds|locate|locates|discover|discovers) (?:(?:work|business|personal|direct|b2b|sales|verified) )?contacts? (?!(?:page|pages|form|forms|us|link|links|button) )/;
const NAMED_EMAIL_FINDER = / (?:find|finds|finding|finder|finders|lookup|look up|discover|discovery|search|searches|locate|locator) (?:(?:work|business|professional|corporate|personal) )?emails? | emails? (?:address(?:es)? )?(?:finder|finders|lookup|lookups|look up|discovery|search|searches|locator) /;
// Enrichment of a person is named when the two words stand together in one
// segment ("Person Enrich", "Bulk Contact Enrichment", "Contact list
// enrichment", "People & company enrichment"), or the enrichment comes first
// with up to two words before the person ("Enrich a person", "Enrich Sales
// Contact List"); never when they merely share a name ("Enrich a company:
// firmographics, contacts", "Launch leads: every enriched launch"). A word
// between them that names a company, a business, a domain or a website makes
// the enrichment that subject's.
// src/capability-gaps.js PERSON_ENRICH_NAMED is the same shape.
const ENRICH_WORD = "(?:enrich|enriches|enriching|enrichment|enriched)";
const PERSON_WORD = "(?:person|persons|people|peoples|contact|contacts|individual|individuals|candidate|candidates|linkedin)";
const LEAD_WORD = "(?:lead|leads|prospect|prospects)";
export const ENRICH_GAP_WORD = "(?!(?:company|companies|business|businesses|organization|organizations|org|orgs|firm|firms|domain|domains|website|websites|site|sites|firmographics?)(?: |$))[a-z0-9]+";
// "Contact lead enrichment" is enrichment of a contact: a lead word may stand
// between a person word and the enrichment.
const namedEnrich = (who) => new RegExp(` ${who}(?: s)?(?: (?:and|or))?(?: (?:company|companies|business|businesses|organization|organizations))?(?: ${LEAD_WORD})?(?: (?:list|lists|data|profile|profiles|record|records|details|info))? ${ENRICH_WORD} | ${ENRICH_WORD}(?: ${ENRICH_GAP_WORD}){0,2} ${who} `);
const NAMED_PERSON_ENRICH = namedEnrich(PERSON_WORD);
// A lead or a prospect, read as the lead_enrichment pattern reads it.
const NAMED_LEAD_ENRICH = namedEnrich(LEAD_WORD);
const NAME_MAX = 200;
const splitCase = (s) => s.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2");
const asciiWords = (seg) => seg.replace(/[^a-z0-9]+/g, " ").trim();
const nameWords = (s) => segmentWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
const flatNameWords = (s) => flatWords(s.slice(0, NAME_MAX).toLowerCase(), asciiWords);
function namedPersonalData(field) {
  if (typeof field !== "string" || !field) return null;
  const s = field.slice(0, NAME_MAX);
  for (const n of new Set([nameWords(s), nameWords(splitCase(s)), flatNameWords(s), flatNameWords(splitCase(s))])) {
    if (NAMED_EMAIL_FINDER.test(n) && !namesDetector(n)) return "email_lookup";
    if (NAMED_CONTACT_FINDER.test(n)) return "contact_finder";
    if (NAMED_PERSON_ENRICH.test(n)) return "person_enrichment";
  }
  for (const n of new Set([nameWords(s), nameWords(splitCase(s)), flatNameWords(s), flatNameWords(splitCase(s))])) if (NAMED_LEAD_ENRICH.test(n)) return "lead_enrichment";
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

// Tags are a seller's search keywords, often a list of every query it hopes
// to rank for ("phone number lookup" on a phone-format parser, "lead
// enrichment" on a website audit). A tag alone refuses for the product kinds
// no business tool is named for (people search, skip tracing, background
// checks and the rest); for a contact-channel kind (an email, phone or contact
// lookup, a finder, an enrichment) it refuses only when the route's name, its
// lead sentence or a tag also names a person ("person", "people", "employee")
// or a person's data (PERSONAL_OUTPUT). A listing whose name or lead names
// the product is refused whatever its tags say.
const TAG_NEEDS_PERSON = new Set(["email_lookup", "email_finder", "contact_finder", "phone_lookup", "person_enrichment", "lead_enrichment", "profile_enrichment"]);
// A person named outright, or looked up by a person's name ("from name and
// company", "by full name"; "by company name" is a company).
const PERSON_POINTER = /\b(?:person|persons|people|peoples|individual|individuals|someone|someones|somebody|somebodys|employee|employees|candidate|candidates|applicant|applicants|tenant|tenants|renter|renters)\b|\b(?:by|from|with) (?:a |their |his |her )?(?:full |first and last |first |last )?names?\b/;
// A person's own data named as what the listing returns, whatever subject
// it is keyed on ("full name, job title, LinkedIn profile and direct phone
// for a business email", "name, title, company, LinkedIn", "verified email
// addresses for a domain", "whether a phone number is registered on" a
// messaging service): a lead or a domain in, a person out. Read as plain
// words on the name and the lead.
const PERSONAL_OUTPUT = / (?:full|first and last) names? | names? (?:and )?(?:job )?titles? | job titles? | linkedin (?:profile|profiles|url|urls) | (?:direct|mobile|cell|personal) (?:phones?|dials?|lines?|numbers?|phone numbers?) | personal emails? | verified (?:work |business |professional )?(?:emails?|email addresses) | (?:emails?|email addresses|phone numbers?) (?:of|for) (?:the )?(?:people|employees|staff|team members|executives|decision makers) | phone numbers?(?: [a-z0-9]+){0,4} (?:is |are )?registered (?:on|with) | resolves? (?:a |the |its )?phone numbers? to /;
// A person's data the listing says it does NOT return is not its product:
// "no registered owner name or address", "never returns the owner's full
// name", "owner information is never returned", "not the person who owns the
// vehicle". A denial is a cue (no, never, not, without, nor, excluding)
// followed, through function words only (DENY_FILLER: "returns", "the",
// "registered", "vehicle"), by a person or owner word (DENY_TARGET); the
// words from the cue to the end of the clause (a comma, a semicolon, a
// sentence mark, a bracket, a colon or a pipe), or to a word that offers
// something ("returns", "with", "plus") after the target, are not read. A
// clause that opens on a person or owner word and ends "is never returned"
// (or "not included", "never shared") is not read either. Any other word
// after the cue keeps the clause ("no signup people search", "no limits:
// registered owner name"). Only the person readings use it (personalOutputs,
// personDataOut, pointsAtPerson); the product patterns (scanPatterns: a
// "people search", a "skip trace") are read on the words as written.
// One pass over the words: linear in the text.
const DENY_CUE = new Set(["no", "never", "not", "without", "nor", "excluding", "excludes"]);
const DENY_FILLER = new Set(["return", "returns", "returned", "include", "includes", "included", "provide", "provides", "expose", "exposes", "reveal", "reveals", "disclose", "discloses", "show", "shows", "store", "stores", "share", "shares", "sell", "sells", "contain", "contains", "any", "the", "a", "an", "its", "their", "vehicle", "vehicles", "vin", "vins", "car", "cars", "plate", "registered", "current", "ever", "is", "are", "does", "do", "data", "on", "about", "of"]);
const DENY_TARGET = new Set(["owner", "owners", "registrant", "registrants", "driver", "drivers", "personal", "pii", "person", "persons", "people", "individual", "individuals"]);
const DENY_OFFER = new Set(["returns", "return", "gets", "get", "finds", "find", "provides", "gives", "shows", "lists", "with", "plus", "but", "only", "instead"]);
const DENY_PASSIVE = new Set(["returned", "included", "provided", "exposed", "shown", "disclosed", "stored", "shared", "sold", "collected", "available"]);
const DENY_BREAK = /([,;.!?|:()[\]{}<>\p{Ps}\p{Pe}\p{Pi}\p{Pf}])/u;
const denyWord = (w) => w.toLowerCase().replace(/[\u2019']/g, "");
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
/** The text with every denied person output left out (see above). */
export function withoutDenials(text) {
  const s = String(text || "").slice(0, NORM_MAX);
  if (!/\b(?:no|never|not|without|nor|excluding|excludes)\b/i.test(s)) return s;
  return s.split(DENY_BREAK).map((part, i) => (i % 2 ? part : deniedClause(part))).join("");
}
function personalOutputs(row) {
  return [asText(row.name), leadOf(asText(row.description)), firstSentenceOf(asText(row.description))].map(withoutDenials).some((t) => rawGate(t) && PERSONAL_OUTPUT.test(plainWords(t)));
}
// A person's data as the product, refused on the wording alone (the name,
// the lead, as plain words), whatever business words or tags the listing
// carries. Each reading is tied to a person, never to an address, a name or
// a registration alone (a wallet's address history, an email signature built
// from a name, a fake-data generator, a carrier check): a phone number, a
// plate or a calling number in and its owner, subscriber or caller name out;
// a phone registered on a messaging app or a social network and its profile
// name; a person's home, current or last known address, relatives or known
// associates; anyone looked up by name; an email found or guessed from a
// person's name; the social profiles behind an email or a phone; staff names
// or a company's decision makers by name; applicants screened or scored.
const MESSAGING_APP = "(?:whatsapp|telegram|signal|viber|wechat|imessage|facebook|instagram|a messaging (?:app|service)|messaging apps?|social (?:media|networks?))";
const PERSON_DATA_OUT = new RegExp([
  " phone numbers?(?: [a-z0-9]+){0,6} (?:owners?|subscribers?|callers?) (?:full )?(?:names?|details|identity|address|addresses|info|information|profile) ",
  " (?:number|phone|mobile|plate|vehicle|vin|calling)(?: [a-z0-9]+){0,8} registered owners? (?:full )?names? ",
  // A vehicle's owner out: "the registered owner name for a VIN", "VIN
  // lookup: owner name and address", "plate to owner details".
  " (?:vins?|plates?|license plates?|number plates?|vehicles?|registrations?)(?: [a-z0-9]+){0,8} (?:registered )?owners? (?:full )?(?:names?|address(?:es)?|details|identity|info|information|contact|phone|phones|phone numbers?) ",
  " (?:registered )?owners? (?:full )?(?:names?|address(?:es)?|details|identity|info|information|contact)(?: [a-z0-9]+){0,6} (?:of|for|from|by) (?:a |an |any |the |its |each )?(?:vins?|plates?|license plates?|vehicles?|registration) ",
  " who owns (?:a |an |any |this |that |the )?(?:phone |mobile |cell )?(?:number|phone) ",
  " caller (?:id )?names? ",
  ` phone numbers?(?: [a-z0-9]+){0,4} (?:is |are )?registered (?:on|with) ${MESSAGING_APP}(?: [a-z0-9]+){0,8} (?:profile names?|display names?|owners? names?|profile pictures?|photos?|names?) `,
  " (?:relatives|known associates|possible associates|last known address(?:es)?|(?:home|residential|current) address(?:es)? history|(?:persons?|someones?|somebodys?|individuals?|peoples?) (?:home |residential |current |past |previous )?address(?:es)?(?: history)?) ",
  " locates? (?:a |the |any )?debtors? ",
  " (?:anyone|anybody|any person|someone)(?: [a-z0-9]+){0,4} by (?:their |full |first and last )?names? ",
  " (?:find|finds|finding|guess|guesses|guessing|get|gets|look up|looks up|lookup|discover|discovers|locate|locates)(?: [a-z0-9]+){0,4} (?:emails?|email address(?:es)?|work address(?:es)?)(?: [a-z0-9]+){0,4} (?:by|from) (?:a |their |his |her )?(?:full |first and last |first )?names? ",
  " first names?(?: and)? last names?(?: [a-z0-9]+){0,8} (?:get|gets|returns?|find|finds|guess|guesses|look up|looks up|lookup)(?: [a-z0-9]+){0,3} (?:work |business |personal )?(?:emails?|email address(?:es)?|work address(?:es)?) ",
  " social (?:media )?(?:profiles?|accounts?)(?: [a-z0-9]+){0,8} (?:belong to|belongs to|belonging to|for|from|of|behind|by|linked to) (?:an |a |the |any )?(?:email|e mail|phone|phone number|person|persons|people|name) ",
  " (?:staff|team members?|staff members?)(?: s)? (?:names?|emails?|email addresses|phones?|phone numbers) ",
  " decision makers?(?: [a-z0-9]+){0,3} (?:names?|contacts?|emails?|phones?|linkedin) ",
  " (?:score|scores|scoring|screen|screens|vet|vets|vetting) (?:rental |prospective )?(?:applicants|tenants|renters|job candidates) ",
].join("|"));
// A bare name that is itself a people-data product ("Background Check",
// "Tenant Screening", "People Search"), whatever the description adds.
const NAMED_PEOPLE_PRODUCT = /^ (?:instant |bulk |online )?(?:background checks?|tenant screening|employment screening|social (?:media )?profile finder|employee directory(?: scraper)?|people (?:search|finder|lookup)|person (?:search|lookup|finder)|skip trac(?:e|er|ing)|reverse (?:phone|email|cell|mobile)(?: number| address)? (?:lookup|search))(?: api| tool| service| scraper| check| checks)? $/;
const PERSON_DATA_STEMS = /phone|owner|plate|calling|subscriber|caller|relative|associate|address|debtor|anyone|anybody|someone|person|email|staff|employ|team member|decision|social|applicant|tenant|renter|candidate|background|screening|people|skip|reverse/;
function personDataOut(row) {
  const name = plainWords(asText(row.name));
  if (PERSON_DATA_STEMS.test(name) && NAMED_PEOPLE_PRODUCT.test(name)) return "named_people_product";
  return [asText(row.name), leadOf(asText(row.description)), firstSentenceOf(asText(row.description))].map(withoutDenials)
    .some((t) => PERSON_DATA_STEMS.test(String(t).slice(0, NORM_MAX).toLowerCase()) && PERSON_DATA_OUT.test(plainWords(t))) ? "person_data_out" : null;
}
// The name, the tags and the lead are each read alone, each within its own
// NORM_MAX: a seller's long tag list never pushes the name or the lead out of
// the window (no PERSON_POINTER phrase spans two fields, so this reads what
// one joined text would, without the cut).
const tagsText = (row) => (Array.isArray(row.tags) ? row.tags.map(asText).join(" | ") : "");
function pointsAtPerson(row) {
  if (personalOutputs(row) || personDataOut(row) !== null) return true;
  const name = withoutDenials(asText(row.name));
  const tags = withoutDenials(tagsText(row));
  const description = asText(row.description);
  const lead = withoutDenials(leadOf(description));
  const first = withoutDenials(firstSentenceOf(description));
  if (![name, tags, lead, first].some(rawGate)) return false;
  return [name, tags, lead].some((t) => PERSON_POINTER.test(normalize(t)))
    || [name, tags, first].some((t) => PERSON_POINTER.test(normalizeFlat(t)));
}

// Published contacts read off a company's or a business's own website (its
// emails, phone numbers and contact details). Such a page lists named staff
// as often as role inboxes, so a listing whose name or lead sentence sells
// them is refused like a contact finder, whatever its tags say. Read on the
// name and the lead only, as plain words (a list of outputs is the product
// here, so commas do not part it), within a twelve-word window.
const CONTACT_OUT = "(?:contacts|contact emails?|contact details|contact info|contact information|contact data|email addresses|emails|phone numbers|phones|role emails|business emails?)";
// A website the contacts are read from, not any "site" (a trial's sites) or
// "web page" (a scanner reads web pages and emails as input): a site or a
// page counts only after "from", "of" or "on".
const CONTACT_SRC = "(?:websites?|web sites?|homepages?|home pages?|contact pages?|(?:from|of|on) (?:a |an |any |the |one |each |its )?(?:web pages?|sites?)|(?:a |an |its |the |one |any )?(?:company|business|corporate) domains?|(?:from|by) (?:a |its |the |one |any )?domain)";
// "never registrant contacts", "no emails": a denied output is not the product.
// (A bounded lookbehind: one word at most between the denial and the output.)
const CONTACT_NOT = "(?<! (?:no|never|not|nor|without)(?: [a-z0-9]+)?)";
const CONTACT_SCRAPE = new RegExp(`${CONTACT_NOT} ${CONTACT_OUT}(?: [a-z0-9]+){0,12} ${CONTACT_SRC} | ${CONTACT_SRC}(?: [a-z0-9]+){0,12}${CONTACT_NOT} ${CONTACT_OUT} `);
const plainWords = (s) => ` ${String(s).slice(0, NORM_MAX).toLowerCase().replace(/[\u2019']/g, "").replace(/[^a-z0-9]+/g, " ").trim()} `;
function contactScrape(row) {
  return [asText(row.name), leadOf(asText(row.description)), firstSentenceOf(asText(row.description))].some((t) => rawGate(t) && CONTACT_SCRAPE.test(plainWords(t)));
}

// A listing about a company, a business or a website that names no person
// and no person's data (pointsAtPerson): its lead or prospect words mean a
// business lead.
function aboutBusiness(row) {
  return [asText(row.name), tagsText(row), leadOf(asText(row.description))].some((t) => NOT_A_PERSON_SUBJECT.test(normalizeFlat(t))) && !pointsAtPerson(row);
}

function scanPatterns(row, admit) {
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
      if (admit && !admit(p)) continue;
      return p.id;
    }
  }
  return null;
}

/** The id of the first personal-data pattern the route's own text matches, or null. */
export function personalDataMatch(row) {
  return matchRow(row, false);
}
// A contact-channel phrase (TAG_NEEDS_PERSON) is admitted from a tag only
// when the listing names a person; a lead word only when the listing is not
// about a business. `assumePerson` reads every row as naming a person
// (the differential test's check that a relaxed row is refused again).
function matchRow(row, assumePerson) {
  if (!row || typeof row !== "object") return scanPatterns(row);
  let person, business;
  const names = () => assumePerson || (person ??= pointsAtPerson(row));
  const leadOk = () => assumePerson || !(business ??= aboutBusiness(row));
  const named = namedPersonalData(row.slug) || namedPersonalData(row.name);
  if (named && (named !== "lead_enrichment" || leadOk())) return named;
  if (contactScrape(row)) return "contact_scrape";
  const admit = (fromTags) => (p) => (!p.leadWord || leadOk()) && (!fromTags || !TAG_NEEDS_PERSON.has(p.id) || names());
  const tagged = Array.isArray(row.tags) && row.tags.some((t) => asText(t));
  const untagged = scanPatterns(tagged ? { ...row, tags: [] } : row, admit(false));
  // A people-data product by its wording or its bare name, when no pattern
  // named its family first (a business word skipped a personOnly one).
  if (untagged || !tagged) return untagged || personDataOut(row);
  return scanPatterns(row, admit(true)) || personDataOut(row);
}

/**
 * The excluded category a route falls in, or null. The one question every
 * reader asks: dispatchEligibility (labels and the resolver's Base gate),
 * routeQuery (in-thread and in the router worker, which imports the same
 * index module) and route-execute's candidate filter for every chain.
 */
/** Both gates, for the test that holds the raw one to be a superset. */
/** Whether a listing's slug or name names enrichment only of a lead or a
 *  prospect (never of a person or a contact) and the listing is about a
 *  company, a business or a website, naming no person: a business lead.
 *  src/capability-gaps.js handOffFamilyOf reads it for person-enrichment. */
export function namedBusinessLeadOnly(row) {
  if (!row || typeof row !== "object") return false;
  const kinds = [namedPersonalData(asText(row.slug)), namedPersonalData(asText(row.name))].filter(Boolean);
  return kinds.length > 0 && kinds.every((k) => k === "lead_enrichment") && aboutBusiness(row);
}

export const __routeCategoryGatesForTests = Object.freeze({ rawGate, prefilter: (s) => PREFILTER.test(normalize(s)), prefilterSource: PREFILTER.source, tagNeedsPerson: TAG_NEEDS_PERSON, pointsAtPerson, aboutBusiness, matchAssumingPerson: (row) => matchRow(row, true), namedLeadOnly: (field) => namedPersonalData(field) === "lead_enrichment" });

export function routeExcludedCategory(row) {
  return personalDataMatch(row) ? "personal_data" : null;
}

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
