// named-entities: the people, companies, organizations and places a text
// names, found by rules in this process (no model, no network). Pure CPU, so
// it is on the proof-of-work tier (src/free-tier.js).
//
// METHOD. One linear scan cuts the text into word tokens with their offsets
// (one character class per match; no nested quantifier, so a long hostile
// string costs one pass). Runs of capitalized words, joined by a few lowercase
// name connectors ("of", "de", "van", "&"), are the candidate names. A
// sentence's first word is a candidate only when the text also capitalizes it
// mid-sentence or a list below names it. Each candidate is then typed by the
// first rule that fits, in this order:
//   person        a title before it (Mr, Dr, President, CEO...), a common given
//                 name as its first word, or a speech verb after it ("said");
//   company       a legal-form suffix as its last word (Inc, Ltd, GmbH, SA...),
//                 or a business context ("shares of", "'s CEO");
//   organization  an institution word inside it (University, Ministry, Bank,
//                 Agency...) or a listed acronym (NATO, WHO, IMF...);
//   place         a country, capital, US state, continent or time-zone city
//                 name (the committed world-countries list and the IANA zone
//                 names this runtime carries), or a geographic word as its
//                 last word (River, County, Island...).
// A later single word that is a typed person's surname, or a company's name
// without its suffix, counts toward that entity. Candidates no rule types are
// listed apart as `unclassified` (capped), never guessed.
//
// LIMITS, said in the answer's `method` field: English-style capitalization,
// no disambiguation (a capitalized common word can be taken for a name), no
// lowercase names. Every entity carries the rule that typed it and a
// confidence word (high: a title, a legal suffix, an institution word or a
// gazetteer hit; medium: a given name, a speech verb or a business context).
import { readFileSync } from "node:fs";
import { COUNTRIES_ODBL_NOTICE, countriesDatabaseUrl } from "../data-attribution.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const TEXT_MAX_CHARS = 100_000;
export const ENTITY_MAX = 500;
export const UNCLASSIFIED_MAX = 50;
// A name is a handful of words: a candidate span ends at this many tokens and
// the next token starts a new one, so the typing rules below read a bounded
// window whatever the text holds (a chain of "John of John of ... University"
// is cut into windows, never typed as one span).
export const SPAN_MAX_TOKENS = 12;
// The most one call may spend: past it the call answers 400 (the text is
// refused, not cut), checked on a fixed cadence inside each pass.
export const CPU_BUDGET_MS = 200;
export const TYPES = Object.freeze(["person", "company", "organization", "place"]);

const words = (s) => s.trim().split(/\s+/);
const lowerSet = (s) => new Set(words(s).map((w) => w.toLowerCase()));

const TITLES = lowerSet(`mr mrs ms miss mx dr prof professor sir dame lord lady president vice-president senator sen rep representative
  governor gov judge justice chancellor minister premier mayor general gen colonel col captain capt lieutenant sergeant admiral
  pope cardinal bishop rabbi imam reverend rev king queen prince princess duke duchess sheikh ceo cfo coo cto chairman chairwoman
  chair founder co-founder spokesman spokeswoman spokesperson secretary ambassador commissioner chief director officer detective
  inspector coach saint st`);
// Titles that also start an institution name ("President of ..." stays a
// title; "Secretary of State" is an office): only taken as a person title
// when the next word is capitalized and not a connector.
const COMPANY_SUFFIXES = lowerSet(`inc incorporated corp corporation co company llc l.l.c ltd limited plc gmbh ag sa s.a sas sarl srl spa s.p.a
  nv n.v bv b.v ab asa oy oyj as a/s kk kg kgaa se lp llp pllc pte pty bhd tbk holdings group technologies labs`);
const ORG_WORDS = lowerSet(`university universities college school academy institute institution ministry department agency bureau office
  commission committee council board authority administration association federation foundation fund union league society
  party parliament senate congress assembly court tribunal army navy police force guard church museum library hospital clinic
  bank reserve exchange organization organisation centre center trust alliance coalition network observatory laboratory
  cabinet government secretariat consortium syndicate guild club team orchestra festival`);
const PLACE_SUFFIXES = lowerSet(`city county province state region district river lake mountain mountains mount island islands bay sea ocean
  valley street avenue boulevard road square park peninsula desert gulf strait canyon falls coast harbor harbour airport station
  township village borough`);
const ACRONYM_ORGS = new Set(`UN NATO EU WHO IMF WTO OECD OPEC UNESCO UNICEF UNHCR ASEAN FIFA UEFA IOC ECB FBI CIA NSA SEC FDA EPA IRS
  FTC FCC DOJ DOD NASA NOAA CDC NIH NHS ICC ICJ BIS IEA IAEA WFP ILO WIPO MI5 MI6 GCHQ ESA CERN BOJ BOE PBOC RBI FINRA CFTC OFAC`.trim().split(/\s+/));
const CONNECTORS = lowerSet(`of de du des la le van von der den da di del della dos das y & for and-co`);
const SPEECH_VERBS = lowerSet(`said says told wrote writes added argued asked replied explained noted stated announced tweeted warned`);
const BUSINESS_AFTER_POSSESSIVE = lowerSet(`ceo cfo shares stock board revenue earnings subsidiary chief spokesperson spokesman spokeswoman`);
const BUSINESS_BEFORE = new Set(["shares of", "stake in", "acquisition of", "acquired", "subsidiary of", "ceo of", "chief executive of", "founder of", "founded", "investors in", "invested in"]);
// Words that are capitalized for grammar, not as names.
const NOT_NAMES = lowerSet(`the a an in on at by for from with to of and or but nor so yet if as when while after before since until though
  although because however therefore meanwhile moreover this that these those it its he she we they i you his her our their my your
  there here what which who whom whose where why how all any each every some many most no not yes also then thus still yet
  monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october
  november december today yesterday tomorrow tonight one two three four five six seven eight
  nine ten mr mrs ms dr according during despite unlike under over about into onto upon within without between among`);
const GIVEN_NAMES = lowerSet(`james john robert michael william david richard joseph thomas charles christopher daniel matthew anthony mark
  donald steven paul andrew joshua kenneth kevin brian george timothy ronald edward jason jeffrey ryan jacob gary nicholas eric
  jonathan stephen larry justin scott brandon benjamin samuel gregory alexander frank patrick raymond jack dennis jerry tyler
  aaron jose adam nathan henry douglas zachary peter kyle noah ethan jeremy walter christian keith roger terry austin sean
  gerald carl harold dylan arthur lawrence jordan jesse bryan billy bruce gabriel joe logan alan juan albert willie elijah
  wayne randy vincent mason roy ralph bobby russell bradley philip eugene mary patricia jennifer linda elizabeth barbara
  susan jessica sarah karen lisa nancy betty sandra margaret ashley kimberly emily donna michelle carol amanda melissa
  deborah stephanie dorothy rebecca sharon laura cynthia amy kathleen angela shirley brenda emma anna pamela nicole samantha
  katherine christine helen debra rachel carolyn janet maria catherine heather diane olivia julie joyce victoria ruth
  virginia lauren kelly christina joan evelyn judith andrea hannah megan cheryl jacqueline martha madison teresa gloria sara
  janice ann kathryn abigail sophia frances jean alice judy isabella julia grace amber denise danielle marilyn beverly
  charlotte natalie theresa diana brittany doris kayla alexis lori marie elon jeff tim satya sundar mark bill warren jamie
  sam larry sergey jensen lisa mary ginni indra sheryl susan marissa reed travis brian dara jack evan kevin vitalik changpeng
  satoshi christine janet jerome ben alan mario mario emmanuel angela olaf boris rishi keir narendra xi vladimir volodymyr
  justin giorgia pedro recep benjamin joe kamala donald barack hillary nancy chuck mitch ursula charles william harry
  mohammed muhammad ahmed ali omar hassan fatima aisha wei li zhang wang chen liu yang hiroshi yuki kenji takashi akira
  haruki raj priya amit anil sanjay rahul arjun ravi deepak sunita pierre jean jacques francois marie claude louis antoine
  nicolas camille hans klaus jurgen wolfgang stefan andreas matthias angela ursula carlos jose luis miguel javier antonio
  manuel francisco alejandro diego lucia carmen sofia giuseppe giovanni marco luca alessandro francesca chiara ivan dmitri
  sergei alexei olga natasha anders lars erik nils johan ingrid astrid sven magnus kim park lee choi min ji seo yoon`);

const STATES = "Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming";
const REGIONS = "Europe|Asia|Africa|North America|South America|Latin America|Central America|Middle East|Oceania|Antarctica|Caribbean|Scandinavia|Balkans|Silicon Valley|Wall Street|Southeast Asia|East Asia|Eastern Europe|Western Europe|Sub-Saharan Africa|Arctic|Pacific|Atlantic";

const COUNTRIES_URL = new URL("../data/countries.json", import.meta.url);
/** name (lowercased) -> { kind, country (ISO alpha-2) | null }. Built once. */
let placeIndex = null;
function places() {
  if (placeIndex) return placeIndex;
  const m = new Map();
  const add = (name, kind, country = null) => {
    const k = String(name || "").trim().toLowerCase();
    if (k && !m.has(k)) m.set(k, { kind, country });
  };
  for (const c of JSON.parse(readFileSync(COUNTRIES_URL, "utf8"))) {
    add(c.name, "country", c.code2);
    if (Array.isArray(c.capital)) for (const cap of c.capital) add(cap, "capital", c.code2);
    else add(c.capital, "capital", c.code2);
  }
  for (const s of STATES.split("|")) add(s, "us-state", "US");
  for (const r of REGIONS.split("|")) add(r, "region");
  for (const tz of Intl.supportedValuesOf?.("timeZone") || []) {
    const city = tz.split("/").pop().replace(/_/g, " ");
    if (city && !/^(GMT|UTC|UCT|Zulu|Universal)/i.test(city) && !/\d/.test(city)) add(city, "city");
  }
  // Common English names that the lists above spell another way.
  for (const [n, cc] of [["United States", "US"], ["USA", "US"], ["U.S.", "US"], ["US", "US"], ["UK", "GB"], ["Britain", "GB"], ["Great Britain", "GB"], ["England", "GB"], ["Scotland", "GB"], ["Wales", "GB"], ["Russia", "RU"], ["South Korea", "KR"], ["North Korea", "KP"], ["Iran", "IR"], ["Syria", "SY"], ["Vietnam", "VN"], ["Taiwan", "TW"], ["Bolivia", "BO"], ["Venezuela", "VE"], ["Tanzania", "TZ"], ["Moldova", "MD"], ["Laos", "LA"], ["Czech Republic", "CZ"], ["Hong Kong", "HK"], ["Washington, D.C.", "US"], ["Beijing", "CN"], ["Mumbai", "IN"], ["Delhi", "IN"], ["New Delhi", "IN"], ["San Francisco", "US"], ["Boston", "US"], ["Seattle", "US"], ["Houston", "US"], ["Dallas", "US"], ["Miami", "US"], ["Atlanta", "US"], ["Frankfurt", "DE"], ["Munich", "DE"], ["Geneva", "CH"], ["Zurich", "CH"], ["Milan", "IT"], ["Barcelona", "ES"], ["Osaka", "JP"], ["Kyoto", "JP"], ["Toronto", "CA"], ["Montreal", "CA"], ["Sydney", "AU"], ["Melbourne", "AU"], ["Dubai", "AE"], ["Abu Dhabi", "AE"], ["Shenzhen", "CN"], ["Hamburg", "DE"]]) add(n, "place-name", cc);
  placeIndex = m;
  return m;
}

// One token: a word (letters, digits, inner apostrophes, hyphens, dots for
// initials and abbreviations), or one punctuation mark that ends or breaks a
// name. A single character class per alternative, matched once per token.
const TOKEN_RE = /[\p{L}\p{N}][\p{L}\p{M}\p{N}'’.\-]*|[&]|[!?;:,()"“”\n]/gu;
const ABBREV = lowerSet("mr. mrs. ms. dr. prof. st. jr. sr. inc. corp. co. ltd. gen. sen. rep. gov. capt. col. rev. vs. u.s. d.c. s.a. n.v. b.v. l.l.c. s.p.a. no. vol.");

function tokenize(text, budget) {
  const out = [];
  let sentenceStart = true;
  for (const m of text.matchAll(TOKEN_RE)) {
    if ((out.length & 1023) === 0) budget();
    let w = m[0];
    const start = m.index;
    if (/^[!?;:,()"“”\n]$/.test(w) || w === "&") {
      out.push({ w, start, end: start + w.length, punct: true, sentenceStart: false });
      if (/[!?\n]/.test(w)) sentenceStart = true;
      continue;
    }
    let endsSentence = false;
    if (w.endsWith(".")) {
      const lw = w.toLowerCase();
      const initial = /^\p{Lu}\.$/u.test(w);
      if (!ABBREV.has(lw) && !initial && !/^(?:\p{L}\.){2,}$/u.test(w)) { w = w.replace(/(?<!\.)\.+$/, ""); endsSentence = true; }
    }
    if (!w) continue;
    out.push({ w, start, end: start + w.length, punct: false, sentenceStart });
    sentenceStart = endsSentence;
  }
  return out;
}

const isCap = (w) => /^\p{Lu}/u.test(w);
const isAllCaps = (w) => /^[\p{Lu}\p{N}&.\-]{2,}$/u.test(w) && /\p{Lu}/u.test(w);
const bare = (w) => w.replace(/(?<![.'’])[.'’]+$/g, "").replace(/['’]s$/i, "");

/** Candidate spans: { from, to } token index ranges [from, to), each at most SPAN_MAX_TOKENS long. */
function candidates(toks, budget) {
  const spans = [];
  let i = 0;
  while (i < toks.length) {
    if ((i & 1023) === 0) budget();
    const t = toks[i];
    if (t.punct || !isCap(t.w)) { i++; continue; }
    let j = i + 1;
    while (j < toks.length && j - i < SPAN_MAX_TOKENS) {
      const u = toks[j];
      if (u.sentenceStart) break;
      if (!u.punct && isCap(u.w) && !/['’]s$/i.test(toks[j - 1].w)) { j++; continue; }
      const conn = u.w === "&" || (!u.punct && CONNECTORS.has(u.w.toLowerCase()));
      const next = toks[j + 1];
      if (conn && next && j + 2 - i <= SPAN_MAX_TOKENS && !next.punct && !next.sentenceStart && isCap(next.w) && !/['’]s$/i.test(toks[j - 1].w)) { j += 2; continue; }
      break;
    }
    spans.push({ from: i, to: j });
    i = j;
  }
  return spans;
}

function spanText(text, toks, from, to) {
  return text.slice(toks[from].start, toks[to - 1].end).replace(/\s+/g, " ").replace(/['’]s$/i, "").replace(/(?<![.,])[.,]+$/, (m) => (ABBREV.has(text.slice(toks[to - 1].start, toks[to - 1].end).toLowerCase()) ? m : ""));
}

function lowerBefore(toks, i, n) {
  const ws = [];
  for (let k = i - 1; k >= 0 && ws.length < n; k--) { if (toks[k].punct) break; ws.unshift(toks[k].w.toLowerCase()); }
  return ws.join(" ");
}

/** A deadline check: throws a 400 once the call has spent CPU_BUDGET_MS. */
function cpuBudget(ms) {
  const deadline = performance.now() + ms;
  return () => {
    if (performance.now() > deadline) throw bad(`"text" takes more work to read than one call allows (${ms} ms); send a shorter or plainer text`);
  };
}

export function extractNamedEntities(text, { types = TYPES, budgetMs = CPU_BUDGET_MS } = {}) {
  const budget = cpuBudget(budgetMs);
  const toks = tokenize(text, budget);
  const midCaps = new Set();
  for (const t of toks) if (!t.punct && !t.sentenceStart && isCap(t.w)) midCaps.add(bare(t.w).toLowerCase());
  const P = places();
  const found = new Map(); // key type|lower -> entity
  const unclassified = new Map();
  // Short forms of typed entities, for later single-word mentions: a
  // person's surname, a company's or organization's first word. First typed wins.
  const shortForms = new Map();
  const add = (type, name, start, confidence, rule, country) => {
    const key = `${type}|${name.toLowerCase()}`;
    const e = found.get(key);
    if (e) { e.count++; return; }
    found.set(key, { text: name, type, count: 1, firstOffset: start, confidence, rule, ...(country ? { country } : {}) });
    const parts = name.split(" ");
    if (parts.length > 1) {
      const short = type === "person" ? parts[parts.length - 1] : type === "company" || type === "organization" ? parts[0] : null;
      if (short && !shortForms.has(short.toLowerCase())) shortForms.set(short.toLowerCase(), key);
    }
  };

  const isConn = (t) => !t.punct && (t.w === "&" || CONNECTORS.has(t.w.toLowerCase()));
  // A person named with an institution ("Dr. Jane Smith of Stanford
  // University"): the person, then the institution, each typed alone. The
  // split is a loop over a window of at most SPAN_MAX_TOKENS tokens: the
  // person half holds no "of"/"at" past its first word, so only the rest is
  // read again, and each turn moves `from` forward.
  const typeSpan = (from, to, title) => {
    for (;;) {
      if (to - from < 2 || !(title || GIVEN_NAMES.has(bare(toks[from].w).toLowerCase()))) break;
      let k = -1;
      for (let n = from + 1; n < to; n++) if (!toks[n].punct && (toks[n].w === "of" || toks[n].w === "at")) { k = n - from; break; }
      if (k <= 0) break;
      const lws = toks.slice(from, to).map((t) => bare(t.w).toLowerCase());
      const last = lws[lws.length - 1];
      const restName = lws.slice(k + 1).join(" ");
      const restKnown = lws.slice(k + 1).some((w) => ORG_WORDS.has(w)) || COMPANY_SUFFIXES.has(last.replace(/\.$/, "")) || PLACE_SUFFIXES.has(last) || P.has(restName);
      if (!restKnown || lws.slice(0, k).some((w) => ORG_WORDS.has(w))) break;
      typeOne(from, from + k, title);
      from = from + k + 1;
      title = null;
      if (from >= to) return;
    }
    typeOne(from, to, title);
  };
  const typeOne = (from, to, title) => {
    const ws = toks.slice(from, to).map((t) => bare(t.w));
    const lws = ws.map((w) => w.toLowerCase());
    const name = spanText(text, toks, from, to);
    if (!name || name.length < 2) return;
    const first = lws[0], last = lws[lws.length - 1];
    const single = to - from === 1;
    const start = toks[from].start;
    // A lone sentence-initial word with no other support is grammar, not a name.
    const listed = P.has(name.toLowerCase()) || ACRONYM_ORGS.has(ws[0]);
    if (single && toks[from].sentenceStart && !midCaps.has(first) && !listed && !title) return;
    if (single && NOT_NAMES.has(first)) return;
    const after = toks[to];
    const afterW = after && !after.punct ? after.w.toLowerCase() : "";
    const possessive = /['’]s$/i.test(toks[to - 1].w);
    const before1 = lowerBefore(toks, from, 1), before2 = lowerBefore(toks, from, 2), before3 = lowerBefore(toks, from, 3);

    if (title && !lws.some((w) => ORG_WORDS.has(w))) return add("person", name, start, "high", "title", null);
    if (!single && COMPANY_SUFFIXES.has(last.replace(/\.$/, ""))) return add("company", name, start, "high", "legal-suffix");
    if (lws.some((w) => ORG_WORDS.has(w))) return add("organization", name, start, "high", "institution-word");
    if (single && ACRONYM_ORGS.has(ws[0])) return add("organization", name, start, "high", "listed-acronym");
    const place = P.get(name.toLowerCase());
    if (place) return add("place", name, start, "high", "gazetteer", place.country);
    if (!single && PLACE_SUFFIXES.has(last)) return add("place", name, start, "medium", "geographic-word");
    if ((possessive && BUSINESS_AFTER_POSSESSIVE.has(afterW)) || BUSINESS_BEFORE.has(before1) || BUSINESS_BEFORE.has(before2) || BUSINESS_BEFORE.has(before3)) {
      return add("company", name, start, "medium", "business-context");
    }
    if (!single && to - from <= 4 && GIVEN_NAMES.has(first) && ws.every((w) => !isAllCaps(w))) return add("person", name, start, "medium", "given-name");
    if (!single && to - from <= 3 && SPEECH_VERBS.has(afterW) && ws.every((w) => !isAllCaps(w))) return add("person", name, start, "medium", "speech-verb");
    // A later mention of a typed entity's short form.
    if (single) {
      const hit = shortForms.get(first);
      if (hit) { found.get(hit).count++; return; }
    }
    const key = name.toLowerCase();
    const u = unclassified.get(key);
    if (u) u.count++; else unclassified.set(key, { text: name, count: 1, firstOffset: start });
  };

  let spanCount = 0;
  for (let { from, to } of candidates(toks, budget)) {
    if ((++spanCount & 255) === 0) budget();
    // Leading grammar words are not part of a name.
    while (from < to && NOT_NAMES.has(bare(toks[from].w).toLowerCase()) && !TITLES.has(bare(toks[from].w).toLowerCase())) from++;
    if (from >= to) continue;
    // A sentence's first word joined to a name by a connector ("Shares of
    // Nvidia") is only a capitalized common word unless the text uses it as a name.
    const lead = bare(toks[from].w).toLowerCase();
    if (to - from > 2 && toks[from].sentenceStart && isConn(toks[from + 1]) && !midCaps.has(lead) && !GIVEN_NAMES.has(lead) && !TITLES.has(lead) && !P.has(lead)) from += 2;
    let title = null;
    while (to - from > 1 && TITLES.has(bare(toks[from].w).toLowerCase())) { title = toks[from].w; from++; }
    typeSpan(from, to, title);
  }

  const want = new Set(types);
  const all = [...found.values()].filter((e) => want.has(e.type)).sort((a, b) => a.firstOffset - b.firstOffset);
  const entities = all.slice(0, ENTITY_MAX);
  const counts = Object.fromEntries(TYPES.filter((t) => want.has(t)).map((t) => [t, all.filter((e) => e.type === t).length]));
  const rest = [...unclassified.values()].sort((a, b) => a.firstOffset - b.firstOffset);
  const usesCountries = entities.some((e) => e.country);
  return {
    entities,
    counts,
    returned: entities.length, matched: all.length, complete: entities.length >= all.length, truncated: entities.length < all.length,
    unclassified: rest.slice(0, UNCLASSIFIED_MAX),
    unclassifiedTotal: rest.length,
    method: "rules, no model: capitalized name spans typed by titles, legal-form suffixes, institution words, place lists, given names and nearby verbs; English-style capitalization; no disambiguation",
    ...(usesCountries ? { license: COUNTRIES_ODBL_NOTICE, database: countriesDatabaseUrl() } : {}),
  };
}

function takeTypes(raw) {
  if (raw === undefined || raw === null || raw === "") return TYPES;
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list || !list.length || list.length > TYPES.length) throw bad(`"types" must list 1-${TYPES.length} of ${TYPES.join(", ")}`);
  const out = [];
  for (const t of list) {
    const v = typeof t === "string" ? t.trim().toLowerCase() : "";
    if (!TYPES.includes(v)) throw bad(`"types" must list 1-${TYPES.length} of ${TYPES.join(", ")}`);
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

const EXAMPLE_TEXT = "Maria Lopez, chief executive of Northwind Corp., met President Elena Varga in Paris on Tuesday. Officials from the European Central Bank and the University of Oxford joined them, Lopez said.";

export const NAMED_ENTITY_TOOLS = [
  {
    route: "POST /api/named-entities",
    name: "Named entity extraction (people, companies, places)",
    slug: "named-entities",
    category: "text",
    price: "$0.002",
    description:
      "Extract the named people, companies, organizations and places from a text, each with its type, mention count, first offset, a confidence word and the rule that typed it. Rule-based, no model: capitalized names typed by titles (Mr, Dr, President, CEO), legal-form suffixes (Inc, Ltd, GmbH, SA), institution words (University, Ministry, Bank), country, capital, US state and city lists, common given names and speech verbs; a later surname or short company name counts toward its entity. Names no rule types are listed apart as unclassified. Places matched to a country carry its ISO code. English-style capitalization; up to 100,000 characters. Body: {\"text\":\"...\",\"types\":[\"person\",\"place\"]?}. For emails, URLs and hashtags use extract-entities.",
    tags: ["ner", "named-entities", "entities", "extract", "people", "companies", "organizations", "places", "nlp", "text"],
    aliases: ["ner", "named-entity-recognition", "extract-names", "entity-extraction", "extract-people", "extract-companies"],
    discovery: {
      bodyType: "json",
      input: { text: EXAMPLE_TEXT },
      inputSchema: {
        properties: {
          text: { type: "string", maxLength: TEXT_MAX_CHARS, description: `Text to read, up to ${TEXT_MAX_CHARS} characters` },
          types: { type: "array", items: { type: "string", enum: [...TYPES] }, description: "Entity types to return (default: all four)" },
        },
        required: ["text"],
      },
      output: {
        example: {
          entities: [
            { text: "Maria Lopez", type: "person", count: 2, firstOffset: 0, confidence: "medium", rule: "given-name" },
            { text: "Northwind Corp.", type: "company", count: 1, firstOffset: 32, confidence: "high", rule: "legal-suffix" },
            { text: "Elena Varga", type: "person", count: 1, firstOffset: 63, confidence: "high", rule: "title" },
            { text: "Paris", type: "place", count: 1, firstOffset: 78, confidence: "high", rule: "gazetteer", country: "FR" },
            { text: "European Central Bank", type: "organization", count: 1, firstOffset: 115, confidence: "high", rule: "institution-word" },
            { text: "University of Oxford", type: "organization", count: 1, firstOffset: 145, confidence: "high", rule: "institution-word" },
          ],
          counts: { person: 2, company: 1, organization: 2, place: 1 },
          returned: 6, matched: 6, complete: true, truncated: false,
          unclassified: [], unclassifiedTotal: 0,
          method: "rules, no model: capitalized name spans typed by titles, legal-form suffixes, institution words, place lists, given names and nearby verbs; English-style capitalization; no disambiguation",
          license: COUNTRIES_ODBL_NOTICE,
          database: "https://agent402.tools/data/countries.json",
        },
      },
    },
    handler: (i) => {
      if (typeof i?.text !== "string" || !i.text.trim()) throw bad('Missing "text": the text to read');
      if (i.text.length > TEXT_MAX_CHARS) throw bad(`"text" is too long (${i.text.length} characters); the most is ${TEXT_MAX_CHARS}`);
      return extractNamedEntities(i.text, { types: takeTypes(i.types) });
    },
  },
];
