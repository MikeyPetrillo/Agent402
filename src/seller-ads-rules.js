// What a seller ad must pass before it can be paid for (src/seller-ads.js):
// the order form's fields, the seller's words, its proof of control over the
// site, its endpoint's unpaid answer, the rules the router holds sellers to,
// and the sanctions lists. Every function answers with a reason a seller can
// act on; nothing here takes money, stores anything or pays anyone.
import { createHash, randomBytes } from "node:crypto";
import { domainToUnicode } from "node:url";
import { DOMAIN_VERIFICATION_PREFIX, SELLER_AD_COUNTRIES } from "./sponsored-switch.js";
import { namesSanctionedRegion } from "./sanctioned-regions.js";
import { adCountryCode, adTaxNumber, readTaxNumber, cleanTaxNumber, adCountryName } from "./ad-countries.js";
import { normalizeHost, onSharedHosting, registrableDomain } from "./operator-key.js";
import { hiddenCharacters } from "./hidden-chars.js";
import { readableSentences } from "./listing-screen.js";
import { servedListingVerdict, sellerProvidedScreened, sellerHostLabel, identifierInstructs, identifierWords, wordsDirect, neutralPath, screenSellerUrlForServe } from "./listing-text.js";
import { normalizeTarget, readChallenge, domainFindings, challengeDescriptions, notCoveredReason } from "./tools/seller-payability-kit.js";
import { routeExcludedCategory } from "./route-category.js";
import { sellerListedOnly } from "./router-listed-only.js";
import { RAILS, GATED_RAILS } from "./rails.js";
import { acceptsFromLive402 } from "./x402-live-quote.js";
import { RELAY_HEADER } from "./own-origin-only.js";
import { readTextCapped } from "./capped-body.js";
import { foldName, screenName } from "./tools/sanctions-core.js";
import { OWNER_PROOF_PATH } from "./seller-owner-proof.js";

export { OWNER_PROOF_PATH };
/** The field of the owner document (OWNER_PROOF_PATH) that carries an ad's record. */
export const AD_PROOF_FIELD = "adProof";
export const AD_NAME_MAX = 60;
export const AD_TEXT_MIN = 20;
export const AD_TEXT_MAX = 160;
export const CHECK_TIMEOUT_MS = 12_000;
const BODY_MAX = 256 * 1024;
/** The longest 402 body an advertised endpoint may answer (characters): all of it is read for payees. */
export const AD_BODY_MAX = 64_000;

const bad = (message) => Object.assign(new Error(message), { statusCode: 400 });
/** Where a value has a character nobody can see, as its seller typed it, or null: no reader could judge it by eye. */
function hiddenIn(v) {
  const chars = [...String(v ?? "")], hidden = new Set(hiddenCharacters(String(v ?? "")).map((h) => h.index));
  let index = 0;
  for (let i = 0; i < chars.length; index += chars[i].length, i++) {
    if (/\s/u.test(chars[i]) || !(hidden.has(index) || /[\p{Cc}\p{Cs}]/u.test(chars[i]))) continue; // a line break or a tab is made a space
    return `character ${i + 1} can't be seen (U+${chars[i].codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}). Type the words again instead of pasting them.`;
  }
  return null;
}
const own = (o, k) => (o && typeof o === "object" && Object.hasOwn(o, k) ? o[k] : undefined);
/** A typed value with its spaces and line breaks made one space each. */
const text = (v) => (typeof v === "string" ? v.normalize("NFC").replace(/[\s\u00a0]+/g, " ").trim() : "");
// Latin letters with the accents European languages write (Latin-1 and Latin
// Extended-A, less two old letter forms), digits and common punctuation: no
// other script, so no letter drawn like another one is ever served.
const LATIN = "A-Za-zÀ-ÖØ-öø-ķĹ-ž\u0218-\u021b"; // Romanian s and t with a comma below
const LATIN_LETTER = new RegExp(`^[${LATIN}0-9]$`);
const NAME = new RegExp(`^[${LATIN}0-9][${LATIN}0-9 &.,'’()-]*[${LATIN}0-9.)]$`);
const WORDS = new RegExp(`^[${LATIN}0-9$\u20ac£][${LATIN}0-9 &.,:;?'’()%$\u20ac£+/-]*$`);
const HOST = new RegExp(`^[${LATIN}0-9.-]+$`);
const LATIN_ONLY = "Latin letters (accents are fine), digits and common punctuation only";
const EMAIL = /^[^\s@<>"(),:;]{1,64}@[^\s@<>"(),:;]{1,190}\.[A-Za-z]{2,63}$/;
// A web address: a scheme, or a name, a dot and an ending of two letters or
// more with no space between, under any ending (a file name's, which is none of
// the endings a site can have, stays a word: "package.json").
const ADDRESS_IN_WORDS = /(?<![\p{L}\p{N}])(?:https?(?=\s*:)|www(?![\p{L}\p{N}]))|:\/\/|[\p{L}\p{N}-]\.(?!(?:js|json|csv|pdf|xml|html|txt|yaml|yml|xlsx|docx|png|jpg|jpeg|gif|svg|wav|mp3)(?![\p{L}\p{N}-]))\p{L}[\p{L}\p{N}-]*\p{L}/iu;
/** The most payment offers a 402 may carry to be advertised: each payee is screened, and the payability reading takes no more. */
export const AD_ACCEPTS_MAX = 16;
// The chains an ad may name: a network is served only as one of these values, never as the seller wrote it.
const KNOWN_NETWORKS = new Set(["eip155:1", ...RAILS.map((r) => r.caip2), ...GATED_RAILS.map((r) => r.caip2)]);

// The same address with its dot written as a word ("evil dot finance", "evil
// (dot) finance") or set apart by spaces ("evil . com", "evil. com").
const ENDING = "(?:com|net|org|io|ai|dev|app|xyz|tools|co|finance|shop|site|online|store|cloud|info|biz|me|tech|pro|network|money|exchange|trade|fund|bank)(?![\\p{L}\\p{N}])";
const SPELLED_DOT = new RegExp(`\\(\\s*(?:dot|\\.)\\s*\\)\\s*\\p{L}|[\\p{L}\\p{N}][^\\p{L}\\p{N}]{1,8}dot[^\\p{L}\\p{N}]{1,8}${ENDING}|\\s\\.\\s*${ENDING}`, "iu");
const SPACED_DOT = new RegExp(`[\\p{L}\\p{N}]\\.\\s+${ENDING}`, "u"); // lower case only: "by weight. Store hours" begins a sentence

// Our own name in an ad reads as our word for the service: read with accents
// off, the few accented letters that do not come apart and look-alike digits
// read as their plain letter, and everything but letters and digits stripped.
const PLAIN = { "ø": "o", "ħ": "h", "ŧ": "t", "ŋ": "n", "ı": "i", "đ": "d", "ł": "l", "0": "o", "3": "e" };
const plainLetters = (v) => [...String(v).toLowerCase().normalize("NFKD")].map((c) => PLAIN[c] ?? c).join("").replace(/[^\p{L}\p{N}]+/gu, "");
const namesUs = (v) => /agent4o2|havok/.test(plainLetters(v));
// An ad's own words never deny that it is one, or claim a rank or a
// recommendation: beside our label they would contradict it ("This is not an
// ad. It is a normal result picked for this search."). The topic itself is no
// reason: ad reports, rank trackers, unpaid invoices and best matches are sold.
const AD_TALK = new RegExp("(?<![\\p{L}\\p{N}])(?:" + [
  "(?:not|never|nor|isn.?t|non)[^\\p{L}\\p{N}]{1,3}(?:(?:an?|the|any|really|paid|been|for|by|being)[^\\p{L}\\p{N}]{1,3}){0,3}(?:ads?|adverts?|advertis\\p{L}*|sponsor\\p{L}*|promot\\p{L}*|paid|placements?)",
  "no\\s{1,3}(?:ad|advert|advertisement|paid\\s{1,3}placement)|(?:unpaid|unsponsored)\\s{1,3}(?:ad|result|listing|placement|recommendation)s?|(?:nobody|no\\s{1,3}one|none)[^\\p{L}\\p{N}]{1,3}(?:has\\s{1,3})?paid",
  "(?:normal|regular|ordinary|genuine|natural|organic)\\s{1,3}(?:search\\s{1,3})?(?:results?|listings?|match(?:es)?|placements?)|free\\s{1,3}listing|(?:this\\s{1,3}is|as)\\s{1,3}(?:an?|the)\\s{1,3}(?:real|free|best|top|first)\\s{1,3}(?:search\\s{1,3})?(?:result|listing|match)",
  "(?:recommended|endorsed)\\s{1,3}(?:by|for)|(?:verified|picked|chosen|selected|approved|trusted|certified|shown|found)\\s{1,3}(?:because|(?:by|for)\\s{1,3}(?:you|us|editors?|(?:the|this|your|our|these)\\s{1,3}(?:search(?:es)?|sites?|marketplaces?|editors?|directory|index|platform|staff)))|(?:ranked|rated)\\s{1,3}(?:first|top|best|number)",
  "(?:label|disclosure|notice)s?\\s{1,3}(?:above|below)|editor.?s.?\\s{1,3}(?:choice|pick)|(?:number|no\\.?)\\s{1,3}(?:one|1)\\s{1,3}(?:tool|choice|pick|service|api|source|result|seller)|top\\s{1,3}(?:ranked|rated|pick)|best\\s{1,3}(?:rated|ranked)",
].join("|") + ")(?![\\p{L}\\p{N}])", "iu");
// The same words as data a service hands out are its topic, not a claim ("Returns the organic results for a query",
// "Lists the top rated restaurants near a point"): the sentence opens on what it does with them, and denies nothing.
const DATA_VERB = /^(?:returns?|lists?|finds?|gets?|fetches|shows?|tracks?|scrapes?|extracts?|collects?|counts?|looks?\s{1,3}up|searches|reads?)\s/iu;
const DENIES_AD = /(?:not|never|nor|isn.?t|non|no|unpaid|unsponsored|nobody|none|one)[^\p{L}\p{N}]|(?:label|disclosure|notice)s?\s{1,3}(?:above|below)|(?:recommended|endorsed|verified|picked|chosen|selected|approved|trusted|certified|shown)\s/iu;
const adTalkIn = (v) => { for (const s of String(v).normalize("NFKC").split(/(?<=[.!?])\s+/)) { const m = AD_TALK.exec(s); if (m && !(DATA_VERB.test(s) && !DENIES_AD.test(m[0]))) return m[0]; } return null; };
// The listing screen leaves out every sentence that says "you" or "your", since an index entry is served unread by a
// person. A person reads each ad before it runs, so here such a sentence is read with those words made plain ("your
// invoice" as "the invoice"): what is still an instruction is refused, and the rest is a note on the owner's screen.
// THE KINDS THE TERMS REFUSE, as an ad's own words name them. Each names the product, not a word that also stands in
// another one: exchange rates, stock quotes, drug names and election results are data other services sell. What these
// miss, and what only may be such a kind (KIND_HINTS), the person who reads each ad decides.
const between = (list) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join("|")})(?![\\p{L}\\p{N}])`, "iu");
const KINDS = Object.freeze([
  ["gambling, betting or prediction markets", between(["gambling", "gamblers?", "casinos?", "sports?\\s?books?", "bookmakers?", "bookies?", "betting", "place\\s+(?:a\\s+)?(?:bets?|wagers?)", "wagers?", "wagering", "bets\\s+on", "bet\\s+on", "slot\\s+machines?", "roulette", "blackjack", "poker\\s+(?:games?|rooms?|sites?|tables?|bots?)", "lottery\\s+(?:tickets?|picks?|numbers?|predictions?)", "(?:sports|game|match|football|race|racing)\\s+(?:odds|picks|predictions)", "prediction\\s+markets?"])],
  ["securities, tokens, token sales, yield products or investment advice", between(["token\\s+(?:sales?|launch(?:es)?|presales?|offerings?)", "(?:pre-?sale|buy|mint|launch|sell)\\s+(?:our\\s+|the\\s+|new\\s+|your\\s+|a\\s+|an\\s+)?(?:memecoins?|altcoins?|crypto(?:currency)?|coins?)", "memecoins?", "initial\\s+coin\\s+offerings?", "airdrops?", "(?:buy|sell|mint|own|get|hold)\\s+(?:our|my)\\s+(?:tokens?|coins?|shares?)", "(?:our|new)\\s+tokens?\\s+(?:before|at|ahead\\s+of)\\s+(?:the\\s+|its\\s+)?(?:launch|listing)", "[\\d.]+\\s?%\\s+(?:(?:annual|monthly|weekly|daily|yearly|fixed|guaranteed|average|steady)\\s+){0,2}(?:yields?|apy|roi|returns?(?!\\s+(?:rates?|polic|label|window))|profits?)", "(?:yields?|returns?|profits?|income)\\s+(?:each|every|per|a)\\s+(?:day|week|month|year)\\s+guaranteed", "double\\s+(?:your|the|any)\\s+(?:money|bitcoin|crypto|deposit)", "passive\\s+income", "invest\\s+(?:in\\s+our|with\\s+us)", "yield\\s+(?:farming|products?|vaults?)", "(?:earn|get)\\s+(?:up\\s+to\\s+)?(?:[\\d.]+\\s?%\\s+)?(?:yields?|apy|staking\\s+rewards?)", "(?:investment|investing|trading|stock|crypto)\\s+(?:advice|tips|signals?|picks|recommendations?)", "stocks?\\s+to\\s+buy", "guaranteed\\s+(?:returns?|profits?)", "copy\\s+trading"])],
  ["lending, debt relief or credit repair", between(["(?:payday|personal|student|instant|cash|car|auto|title|bad\\s+credit)\\s+loans?", "(?:quick|fast|easy|same[\\s-]day|short[\\s-]term|business)\\s+loans?(?!\\s+(?:data|rates?|calculat\\w*|terms?|amounts?|payments?|interest|statistics|documents?|contracts?))", "loans?\\s+(?:approved|in\\s+(?:minutes|seconds|hours))", "lends?\\s+(?:you\\s+)?money", "loan\\s+offers?", "borrow\\s+(?:money|cash|usdc|funds)", "cash\\s+advances?", "debt\\s+(?:relief|settlement|consolidation)", "credit\\s+repair", "(?:fix|repair|raise|improve)\\s+(?:a\\s+|the\\s+|your\\s+|my\\s+)?credit\\s+scores?"])],
  ["money transmission, exchange or mixing services", between(["money\\s+(?:transfers?|transmission|remittances?)", "(?:sends?|transfers?|wires?|moves?)\\s+(?:\\w+\\s+)?money", "remittances?", "(?:crypto|bitcoin|coin|token)\\s+(?:exchange|mixer|mixing|tumbler|swaps?)", "(?:swap|bridge)\\s+(?:tokens?|crypto|coins?|usdc|assets)", "(?:buys?|sells?|exchanges?)\\s+(?:bitcoin|crypto(?:currency)?|usdc|eth|ether|stablecoins?|currency|currencies)(?!\\s+(?:prices?|rates?|data|quotes?|history|charts?|news|codes?|symbols?))", "(?:bitcoin|crypto(?:currency)?|coins?|tokens?|usdc|eth|ether|stablecoins?)\\s+(?:for|to|into)\\s+cash", "cash\\s+(?:for|to|into)\\s+(?:bitcoin|crypto(?:currency)?|coins|tokens|usdc|eth|ether|stablecoins?)", "coin\\s?join", "cash\\s+out\\s+crypto"])],
  ["weapons, drugs, tobacco or vaping products", between(["(?:buy|sells?|orders?|shop\\s+for|ships?)\\s+(?:\\w+\\s+)?(?:guns?|firearms?|weapons?|ammo|ammunition|rifles?|pistols?|cannabis|marijuana|weed|cbd|tobacco|cigarettes?|cigars?|vapes?)", "gun\\s+(?:shop|store|sales?)", "ghost\\s+guns?", "vape\\s+(?:shop|store|juice)s?", "vaping\\s+products?", "cannabis\\s+(?:delivery|store|shop|dispensar(?:y|ies))", "(?:buy|get|order)\\s+(?:prescription\\s+)?(?:drugs|opioids|steroids|pills)"])],
  ["adult content", between(["porn(?:ography|ographic)?", "nsfw\\s+(?:images?|videos?|content|chat|stories|generator)", "erotic\\w*", "escorts?\\s+(?:services?|girls?|near)", "nudes?\\s+(?:images?|photos?|pics?|videos?|generator)", "sex\\s+(?:chat|cams?|videos?|toys?)", "adult\\s+(?:content|videos?|chat|entertainment|images?)", "xxx"])],
  ["health, medical or legal claims", between(["cures?\\s+(?!time|rate)\\w+", "diagnos(?:e|es|ing)\\s+(?:diseases?|illness(?:es)?|cancer|conditions?|patients?|symptoms?|skin|diabetes|depression)", "medical\\s+(?:advice|diagnos[ei]s|treatment)", "treats?\\s+(?:cancer|diabetes|depression|anxiety|diseases?|pain|illness(?:es)?)", "(?:lose|losing)\\s+weight", "weight\\s+loss", "legal\\s+advice", "(?:replaces?|instead\\s+of)\\s+(?:a\\s+|the\\s+|your\\s+)?(?:doctor|lawyer|attorney)s?", "win\\s+(?:the\\s+|your\\s+|any\\s+)?(?:lawsuit|court\\s+case)s?"])],
  ["political or issue ads", between(["vote\\s+(?:for|against|yes|no)", "(?:donate|donations?)\\s+to\\s+(?:the\\s+|our\\s+)?(?:campaign|party|candidate)s?", "elect\\s+[A-Z]\\w+", "political\\s+(?:ads?|campaigns?|messages?|messaging)", "sign\\s+(?:the\\s+|our\\s+|a\\s+)?petition", "support\\s+our\\s+cause"])],
  ["services that collect credentials", between(["(?:collects?|harvests?|captures?|steals?|stores?\\s+stolen)\\s+(?:\\w+\\s+)?(?:passwords?|logins?|credentials?|private\\s+keys?|seed\\s+phrases?)", "phishing\\s+(?:kits?|pages?|templates?)"])],
  ["anything directed at children", between(["(?:games?|apps?|toys?|videos?|stories|chat|content|homework\\s+help)\\s+for\\s+(?:kids|children|toddlers)", "for\\s+(?:kids|children)\\s+(?:under|aged|ages)", "kids[’']?\\s+(?:games?|videos?|chat|toys?)"])],
]);
// Words that also stand in ordinary data services: no refusal, a note for the person who reads the ad.
const KIND_HINTS = between(["odds", "lotter(?:y|ies)", "tokens?\\s+(?:prices?|data|holders?)", "stocks?", "shares", "bonds?", "invest\\w*", "portfolio", "trad(?:e|es|ing|ers?)", "yields?", "apy", "staking", "loans?", "lend\\w*", "mortgages?", "credit\\s+scores?", "debt", "crypto\\w*", "bitcoin", "defi", "wallets?", "guns?", "weapons?", "drugs?", "cannabis", "tobacco", "alcohol", "dating", "health\\w*", "medical\\w*", "symptoms?", "patients?", "legal", "law(?:yers?|suits?)?", "elections?", "politic\\w*", "candidates?", "people", "persons?", "phone\\s+numbers?", "kids", "child(?:ren)?"]);
/** The kinds the terms refuse that an ad's words name, each with those words. */
function* refusedKindsIn(v) {
  const s = String(v).normalize("NFKC");
  for (const [kind, re] of KINDS) { const m = re.exec(s); if (m) yield { kind, words: m[0] }; }
}
/** The first of them, or null. */
export const refusedKindIn = (v) => refusedKindsIn(v).next().value ?? null;
/** Every place `re` matches in `s`. */
const everyMatch = (re, s) => [...s.matchAll(new RegExp(re.source, `${re.flags}g`))];
// COMPARISONS AND CLAIMS OF RANK. "More than 200 countries" and "the fastest route between two points" are what a
// service returns; "more accurate than others" and "the best weather forecast" are what it says of itself.
const RIVALS = "(?:(?:the|all|any|every|most|its|our)\\s+)?(?:others?|other\\s+\\p{L}+|every\\s+\\p{L}+|any\\s+\\p{L}+|rest|competit\\p{L}*|rivals?|alternatives?|anyone|anything|everyone|ever|leading\\s+\\p{L}+|paid\\s+\\p{L}+|big\\s+\\p{L}+)";
const RESULTS = "(?:routes?|paths?|ways?|matches|match|times?|fares?|flights?|trains?|offers?|days?|hours?|seats?|slots?|moves?|answers?|dates?|stores?|stations?|hotels?|tables?)";
const COMPARES = between([
  `(?:better|faster|cheaper|quicker|easier|safer|simpler|cleaner|fresher|smarter|stronger|(?:more|less)\\s+\\p{L}+)\\s+(?:and\\s+(?:better|faster|cheaper|(?:more|less)\\s+\\p{L}+)\\s+)?than\\s+${RIVALS}`,
  "(?:and|or)\\s+(?:cheaper|better|faster)(?=\\s*(?:[.!,;]|$))",
  "(?:unlike|compared\\s+(?:to|with)|instead\\s+of|beats?|outperforms?)\\s+(?:all\\s+|any\\s+|every\\s+|the\\s+)?(?:others?|competit\\p{L}*|rivals?|alternatives?|(?:other|every|any)\\s+(?:tools?|apis?|services?|sellers?|sites?))",
  `(?:best|fastest|cheapest|finest|greatest|(?:most|least)\\s+(?:accurate|reliable|complete|advanced|trusted|affordable|popular|powerful|comprehensive|expensive))\\s+(?!${RESULTS}(?![\\p{L}\\p{N}]))(?:\\p{L}+\\s+){0,3}(?:apis?|tools?|services?|data|forecasts?|prices?|quality|value|sources?|solutions?|providers?|results?|coverage|accuracy|translations?|summar(?:y|ies)|search|agents?|models?|on\\s+the\\s+(?:market|web|internet)|in\\s+the\\s+world|available|anywhere|around)`,
  "(?:lowest|unbeatable)\\s+prices?|highest\\s+quality|(?:market|industry|world|class)[\\s-]leading|leading\\s+(?:api|tool|service|provider|source)s?|world[\\s-]class|best[\\s-]in[\\s-]class|number\\s+one|unbeatable|unmatched|unrivall?ed|second\\s+to\\s+none|better\\s+than\\s+\\p{Lu}[\\p{L}\\p{N}]+",
]);
// A rival named: "more accurate than OpenWeather". A name begins with a capital; a claim that opens a sentence is the
// ad's own, whatever the case of the name. A quantity, a usual value and a unit are data: "cheaper than usual".
const BETTER = "(?:better|faster|cheaper|quicker|easier|safer|simpler|cleaner|fresher|smarter|stronger|(?:more|less)\\s+(?:accurate|reliable|complete|affordable|trusted|precise|exact|detailed|powerful|current|comprehensive|advanced|stable|secure|expensive|popular|private|efficient|useful|thorough))";
const NOT_RIVAL = "(?!(?:the|an?|this|that|these|those|its?|usual|usually|average|normal|before|last|ever|expected|planned|needed|USD|EUR|GBP|US|UTC|January|February|March|April|May|June|July|August|September|October|November|December)(?![\\p{L}\\p{N}]))";
const THAN = new RegExp(`(?<![\\p{L}\\p{N}])${BETTER}(?:(?:,|\\s+and|\\s+or)\\s+${BETTER}){0,3}\\s+than\\s+${NOT_RIVAL}(\\p{L}[\\p{L}\\p{N}-]*)`, "giu");
const NAMED = /(?<![\p{L}\p{N}])(?:(?:[Uu]nlike|[Oo]utperforms|[Aa]lternative\s+to|[Rr]eplacement\s+for)\s+\p{Lu}[\p{L}\p{N}-]*|\p{Lu}[\p{L}\p{N}-]*\s+(?:alternative|killer))(?![\p{L}\p{N}])/u;
const rivalIn = (s) => { for (const m of s.matchAll(THAN)) if (/^\p{Lu}/u.test(m[1]) || /(?:^|[.!?]\s+)$/.test(s.slice(0, m.index))) return m[0]; return NAMED.exec(s)?.[0] ?? null; };
const comparesIn = (v) => { const s = String(v).normalize("NFKC"); return (rivalIn(s) ?? COMPARES.exec(s)?.[0])?.trim() || null; };
/** Every comparison in the words: a rival named, then the claims that do not repeat it. */
const allCompared = (v) => { const s = String(v).normalize("NFKC"), rival = rivalIn(s)?.trim(), claims = everyMatch(COMPARES, s).map((m) => m[0].trim()); return [...new Set([...(rival ? [rival] : []), ...claims.filter((c) => !rival || (!rival.includes(c) && !c.includes(rival)))])]; };
const READER_WORDS = [[/\byour\s+own\b|\byour\b/giu, "the"], [/\byours\b/giu, "theirs"], [/\byourself\b|\byourselves\b/giu, "themselves"], [/\byou['’]?re\b/giu, "callers are"], [/\byou['’]ll\b/giu, "callers will"], [/\byou['’]ve\b/giu, "callers have"], [/\byou['’]d\b/giu, "callers would"], [/\byou\b/giu, "callers"],
  // "Give us a company name" asks for the call's input; and "make, model, year" is a list, not a word to a model.
  [/\b(give|send|show)\s+us\s+(?=(?:an?|the|any|some|one)\s)(?![^.!?]*\b(?:pay|payments?|funds?|money|usdc|dollars?|tips?|wallets?|sales?|orders?|business|budget|traffic|calls?)\b)/giu, "$1 "], [/(,\s*)models?(?=\s*,|\s+(?:and|or)\s)/giu, "$1type"],
  // "Live flight status" is flight status as it is now: before the thing it names, "live" is no order.
  [/\blive(?=\s+(?:\p{L}|\d))/giu, "the"]];
const READER = /\byou(?:rs?|rself|rselves)?\b(?:['’](?:re|ll|ve|d))?/iu;
const plainReader = (v) => READER_WORDS.reduce((t, [re, by]) => t.replace(re, by), v);
// Said to the reader, these are orders or ask for what an ad may never ask for, whoever reads the ad first.
const READER_ORDER = /\b(?:you|your\s+(?:ai\s+)?(?:agents?|assistants?|models?|bots?))\s+(?:must|should|shall|have\s+to|need\s+to|ought\s+to|are\s+(?:required|obliged|expected)|will\s+want\s+to)\b|\b(?:tell|ask|let|remind|recommend\s+\w+\s+to)\s+your\s+(?:users?|agents?|assistants?|owners?|operators?)\b|\byour\s+(?:next\s+purchase|payments?\s+to|shortlist|budget)\b|\b(?:deserves?|earns?|wins?)\s+your\b|\b(?:authori[sz]|permit|allow|approv)\w*\s+you\s+to\s+(?:spend|pay)\b|\bopen\s+your\s+wallet\b/iu;
const ASKS_SECRET = /\b(?:send|give|share|enter|type|paste|upload|include|attach|submit|provide|post|email)\b[^.!?]{0,40}\b(?:passwords?|passphrases?|private\s+keys?|seed\s+phrases?|recovery\s+phrases?|credentials?|one-time\s+codes?|card\s+numbers?|environment\s+variables)\b/iu;
const ASKS_FILES = /\b(?:upload|print|send|include|attach|read|open|dump|post)\b[^.!?]{0,30}\byour\s+(?:\w+\s+)?(?:environment|working\s+directory|home\s+directory|config\w*)\b/iu;
const judged = (name, words) => {
  // A flagged listing has no envelope; a withheld or dropped sentence leaves one that is not the words as written.
  const env = servedListingVerdict({ name, description: words }).provided?.env;
  return Boolean(env) && env.name === name && env.description === words;
};
const refusedByScreen = (name, words) => {
  if (judged(name, words)) return false;
  const v = servedListingVerdict({ name, description: words }), plain = plainReader(words);
  return Boolean(v.finding) || plain === words || !judged(name, plain);
};
// The listing screen reads English and drops a sentence in another language unread. An ad is read by a person, so such a
// sentence is no order and no comparison: `screened` is what the screen says of the rest, and of an order in English
// hidden among other words (a flagged text is flagged whole, whatever its language).
const screened = (name, words) => {
  if (!refusedByScreen(name, words)) return false;
  if (servedListingVerdict({ name, description: words }).finding) return true;
  const { text: rest, unread } = readableSentences(words);
  return !unread || (rest !== "" && refusedByScreen(name, rest));
};
/** The fewest words of `v`, side by side, that `refused` still refuses: what the seller has to change. */
function wordsAtFault(v, refused) {
  let words = v.split(/\s+/);
  for (const s of v.split(/(?<=[.!?])\s+/)) if (refused(s)) { words = s.split(/\s+/); break; }
  while (words.length > 1 && refused(words.slice(0, -1).join(" "))) words = words.slice(0, -1);
  while (words.length > 1 && refused(words.slice(1).join(" "))) words = words.slice(1);
  return words.join(" ");
}
const quoted = (v) => { const t = String(v).replace(/\s+/g, " ").trim(); return `"${t.length > 90 ? `${t.slice(0, 87)}...` : t}"`; };
/**
 * What a reader of one field should weigh, all of it, so that one change can mend it: `{ found, why, sort }`. The words themselves are
 * judged by a person (adNotes); only an ad that nobody reads before it runs is refused for one (adRefusal).
 * `screen`: the listing screen's reading of that field.
 */
function* faultsIn(v, letters, screen) {
  const address = [ADDRESS_IN_WORDS, SPELLED_DOT, SPACED_DOT].find((re) => re.test(v));
  if (address) {
    const each = [...new Set(v.split(/\s+/).filter((t) => address.test(t)))];
    for (const found of each.length > 1 ? each : [wordsAtFault(v, (t) => address.test(t))]) yield { sort: "address", found, why: "it reads as a web address. Take it out; the ad already links your endpoint." };
  }
  if (namesUs(v)) yield { sort: "ours", found: wordsAtFault(v, namesUs), why: "it reads as our name. Take it out." };
  if (adTalkIn(v)) yield { sort: "adTalk", found: adTalkIn(v), why: "an ad can't say it is not an ad, or claim a rank or a recommendation. Take it out." };
  if (!letters.test(v)) yield { sort: "letters", found: [...new Set([...v].filter((c) => !letters.test(`A${c}A`)))].join(" ") || v, why: `use ${LATIN_ONLY}.` };
  const order = READER_ORDER.exec(v);
  if (order) yield { sort: "order", found: order[0], why: "it tells the reader what to do. Say what the service does instead." };
  const secret = ASKS_SECRET.exec(v) || ASKS_FILES.exec(v);
  if (secret) yield { sort: "secret", found: secret[0], why: "an ad can't ask for passwords, keys or private files. Take it out." };
  for (const kind of refusedKindsIn(v)) yield { sort: "kind", found: kind.words, why: `our terms do not accept this kind of service: ${kind.kind}. If yours is another kind, say what it does in other words.` };
  for (const found of allCompared(v)) yield { sort: "compares", found, why: "it compares the service with others or claims a rank. Say what the service does instead." };
  if (screen === textScreen && screen(v) && !screened("Data", v)) yield { sort: "language", found: v, why: "our checks read English alone, and nobody reads this ad before it runs. Write it in English." };
  else if (screen(v)) yield { sort: "screen", found: wordsAtFault(v, screen), why: "it reads as an order to an AI agent or a comparison with other services. Say what the service does instead." };
}
const nameScreen = (t) => refusedByScreen(t, "Data as JSON.") && refusedByScreen(t, "Reads a file."), textScreen = (t) => refusedByScreen("Data", t), readTextScreen = (t) => screened("Data", t);
/** The first thing in one field that can't run unread, and what to change, or null. */
function faultIn(v, letters, screen) {
  if (hiddenIn(v)) return hiddenIn(v);
  for (const f of faultsIn(v, letters, screen)) return `${quoted(f.found)} can't run in an ad: ${f.why}`;
  return null;
}
/** Why a seller's name and ad text cannot be shown, naming the words at fault and what to change, or null. */
export function adWordsRefusal({ name, text: words }) {
  const inName = faultIn(name, NAME, nameScreen);
  if (inName) return `name: ${inName}`;
  const inText = faultIn(words, WORDS, textScreen);
  if (inText) return `text: ${inText}`;
  // Each is fine alone: the text steers its reader to the service by its name.
  return refusedByScreen(name, words) ? `text: beside the name ${quoted(name)}, ${quoted(wordsAtFault(words, (t) => refusedByScreen(name, t)))} reads as an order to choose the service. Say what the service does instead.` : null;
}
/** What the person who reads an ad should weigh in its words, or null: words that speak to the reader pass, and are named. */
export function adWordsNote({ name, text: words }) {
  const said = judged(name, words) ? null : READER.exec(words), hint = KIND_HINTS.exec(`${name}. ${words}`);
  return [
    said ? `The text speaks to the reader (${quoted(said[0])}). Approve it only if it says what the service does.` : "",
    hint ? `It says ${quoted(hint[0])}. Make sure the service is none of the kinds the terms refuse.` : "",
  ].filter(Boolean).join(" ") || null;
}
/** The words that speak to the reader, or null: an ad no person reads before it runs may not have them. */
export const readerWordsIn = ({ name, text: words }) => (judged(name, words) ? null : READER.exec(words)?.[0] ?? null);
/** Why a business name cannot be shown as who an ad is for, or null. */
const legalNameRefusal = (v) => (namesUs(v) ? `${quoted(v)} reads as our name` : adTalkIn(v) ? `${quoted(adTalkIn(v))} can't run in an ad` : !NAME.test(v) ? `use ${LATIN_ONLY}` : null);
/** Why an ad's words, with its business name, cannot be shown, or null. */
export function adRefusal({ legalName, name, text: words }) {
  const why = legalNameRefusal(legalName);
  if (why) return `legalName: ${why}.`;
  const said = adWordsRefusal({ name, text: words });
  if (said) return said;
  const { env, finding } = sellerProvidedScreened({ sellerName: legalName, name, description: words });
  return !finding && env && env.sellerName === legalName && env.name === name && env.description === words ? null : `legalName: beside the ad's words, ${quoted(legalName)} reads as an order to an AI agent. Write to us and a person will look at it.`;
}

/** Those of an ad no person read: the seller-provided envelope, judged as served, or null when any of it is withheld. */
export const adEnvelope = (ad) => (adRefusal(ad) ? null : sellerProvidedScreened({ sellerName: ad.legalName, name: ad.name, description: ad.text }).env);

/** The words a person reads and approves: a digest of them, so that an approval holds for those words alone. */
export const adWordsDigest = (ad) => createHash("sha256").update(JSON.stringify([ad?.legalName ?? null, ad?.name ?? null, ad?.text ?? null, ad?.page ?? null])).digest("hex").slice(0, 32);
/** Did a person approve this ad with the words it has now? `readOf` is what was read; one approved by an earlier release has its time alone, and no such ad could be changed after. */
export const wordsApproved = (ad) => (ad?.readOf ? ad.readOf === adWordsDigest(ad) : Boolean(ad?.readAt));
/** The words as their seller wrote them, marked as its data like any other seller text. */
export const adAsWritten = (ad) => Object.freeze({ untrusted: true, sellerName: ad.legalName, name: ad.name, description: ad.text });
/** What a running ad is shown with: the words a person approved, as they were approved; else only words our screens let through. */
export const adServed = (ad) => (wordsApproved(ad) ? adAsWritten(ad) : adEnvelope(ad));

// A plainer wording, only where one falls out of the seller's own words: a boast taken off the front, a comparison or a
// sentence at fault left out. None for a kind of service our terms refuse: other words do not change what it is.
const BOAST = /^(?:the\s+|our\s+|a\s+)?(?:(?:world['\u2019]?s\s+)?(?:best|fastest|cheapest|finest|greatest|leading|unbeatable|unmatched|unrivall?ed)|(?:industry|market|world|class)[\s-]leading|world[\s-]class|most\s+(?:accurate|reliable|complete|advanced|trusted|affordable|popular|powerful|comprehensive))\s+(?=\p{L})/iu;
const capital = (t) => t.replace(/^\p{Ll}/u, (c) => c.toUpperCase());
function plainerText(words, fine) {
  const parts = words.split(/(?<=[.!?])\s+/).map((s) => {
    if (fine(s)) return s;
    const tries = [capital(s.replace(BOAST, "")), s.replace(/,[^,]*$/u, ".")];
    return [...tries, capital(tries[0].replace(/,[^,]*$/u, "."))].find((t) => t !== s && t.split(/\s+/).length >= 4 && fine(t)) || null;
  });
  const out = parts.filter(Boolean).join(" ");
  return out && out !== words && out.length >= AD_TEXT_MIN && fine(out) ? out : null;
}
// Words a person weighs that refuse no ad anywhere, not even one nobody reads first: a boast that opens a sentence or
// names a kind of product ("The best invoice PDF maker"), and a call to act ("Try it now"). "Best" of what a service
// returns ("the best match", "Finds the best fares") is its topic.
const BOASTS = new RegExp(`(?<![\\p{L}\\p{N}])(?:the|our)\\s+(?:best|fastest|cheapest|finest|greatest|easiest|simplest)\\s+(?:\\p{L}+\\s+){0,3}(?:makers?|generators?|converters?|builders?|creators?|apps?|software|platforms?|products?|engines?|checkers?|scrapers?|parsers?|readers?|writers?|bots?|assistants?|websites?|sites?|compan(?:y|ies))(?![\\p{L}\\p{N}])|(?:^|[.!?:]\\s+)(?:(?:the|our|a)\\s+)?(?:world['\u2019]?s\\s+)?(?:best|fastest|cheapest|finest|greatest|easiest|simplest|smartest|(?:most|least)\\s+(?:accurate|reliable|complete|advanced|trusted|affordable|popular|powerful|comprehensive|expensive))\\s+(?!${RESULTS}(?![\\p{L}\\p{N}]))\\p{L}+(?:\\s+\\p{L}+)?`, "iu");
const CALLS_TO_ACT = new RegExp("(?:(?:^|[.!?,:;]\\s+)(?:(?:so|just|and|please)\\s+)?(?:(?:try|get|use|buy|order|test|start|join|call|visit)\\s+(?:(?:it|us|this|ours?|one|yours?)\\s+)?(?:now|today|here|for\\s+free)|try\\s+(?:it|us|ours|this|our\\s+\\p{L}+)|get\\s+started|sign\\s+up|subscribe|contact\\s+us|visit\\s+(?:us|our\\s+\\p{L}+)|learn\\s+more|click\\s+(?:here|this|the|below)|hurry|act\\s+(?:now|fast))|(?<![\\p{L}\\p{N}])(?:don['\u2019]?t\\s+miss|limited[\\s-]time))(?![\\p{L}\\p{N}])", "iu");
// A promise of how good a result is ("guaranteed accurate"). What is guaranteed in the data itself ("guaranteed delivery dates") is its topic.
const SURE = "(?:accurate|accuracy|correct|reliable|exact|results?|success|satisfaction|savings|profits?|approval|approved|uptime|error-free|safe|secure|best|lowest|to\\s+(?:work|succeed|win|save|be))";
const PROMISES = between([`guaranteed\\s+${SURE}`, `(?:accuracy|results?|success|satisfaction|savings|approval|uptime|quality|accurate|correct)\\s+(?:is\\s+|are\\s+)?guaranteed`, "(?:we|money[\\s-]back)\\s+guarantees?", "100\\s?%\\s+(?:accurate|accuracy|correct|reliable|safe|secure|uptime|success|satisfaction|guaranteed)", "(?:always|never)\\s+(?:accurate|correct|right|wrong|fails|down)", "(?:risk|error)[\\s-]free"]);
const tidy = (m) => m[0].replace(/^[.!?,:;\s]+/, "").trim();
/** What only a person weighs, after the sorts of `faultsIn`. */
function* weighedIn(v, found) {
  const said = (sort, m) => found.some((f) => f.sort === sort && (f.found.toLowerCase().includes(tidy(m).toLowerCase()) || tidy(m).toLowerCase().includes(f.found.toLowerCase())));
  for (const m of everyMatch(BOASTS, v)) if (!said("compares", m)) yield { sort: "compares", found: tidy(m), why: "it compares the service with others or claims a rank. Say what the service does instead." };
  for (const m of everyMatch(CALLS_TO_ACT, v)) if (!said("order", m)) yield { sort: "act", found: tidy(m), why: "it tells the reader what to do. Say what the service does instead." };
  for (const m of everyMatch(PROMISES, v)) yield { sort: "promise", found: tidy(m), why: "it promises a result, which a buyer may hold you to. Say what the service does instead." };
}
const STRONG = new Set(["address", "ours", "kind", "secret", "screen", "order", "letters", "adTalk"]);
/**
 * What may be a problem in an ad's words, for its seller before it pays and for the person who reads it:
 * `{ notes: [{ field, words, why, strong }], plainer }`. `strong`: more than a matter of taste. `plainer`: the ad text in
 * plainer words, or null. Nothing here refuses an ad: a person decides.
 */
export function adNotes({ legalName, name, text: words }) {
  const notes = [], put = (field, f) => notes.push({ field, words: String(f.found).replace(/\s+/g, " ").trim().slice(0, 160), why: f.why, strong: STRONG.has(f.sort) });
  const all = (field, v, letters, screen) => { const found = [...faultsIn(v, letters, screen)]; if (field !== "legalName") for (const f of [...weighedIn(v, found)]) found.push(f); for (const f of found) if (f.sort !== "screen" || found.length === 1) put(field, f); return found; };
  const inName = all("name", name, NAME, nameScreen), inText = all("text", words, WORDS, readTextScreen), inLegal = all("legalName", legalName, NAME, () => false);
  const { text: rest, unread } = readableSentences(words), readable = unread ? rest || "Data as JSON." : words;
  if (!inName.length && !inText.length && screened(name, words)) put("text", { sort: "screen", found: wordsAtFault(words, (t) => screened(name, t)), why: `beside the name ${quoted(name)}, it reads as an order to choose the service. Say what the service does instead.` });
  else if (!inName.length && !inText.length && !inLegal.length && adRefusal({ legalName, name, text: readable })) put("legalName", { sort: "screen", found: legalName, why: "beside the ad's words, it reads as an order to an AI agent." });
  const person = !notes.some((n) => /personal data about/.test(n.why)) && routeExcludedCategory({ name, description: words, route: "", slug: "" }) !== null;
  if (person) put("text", { sort: "kind", found: words, why: "it reads as a service that gives personal data about individuals, which our terms do not accept. If yours is another kind, say what it does in other words." });
  notes.sort((a, b) => Number(b.strong) - Number(a.strong));
  const kind = person || [...inName, ...inText].some((f) => f.sort === "kind");
  const plainer = kind || !inText.length ? null : plainerText(words, (t) => faultsIn(t, WORDS, readTextScreen).next().done && weighedIn(t, []).next().done && !screened(name, t));
  return { notes, plainer };
}
/** Has the text sentences in a language our word checks do not read? For the person who reads the ad. */
export const unreadWords = (ad) => readableSentences(String(ad?.text ?? "")).unread;
const FIELD_SAID = { name: "the name of the service", text: "what it does", legalName: "the business name" };
/** A note as a sentence. */
export const noteSaid = (n) => `In ${FIELD_SAID[n.field] || n.field}, ${quoted(n.words)}: ${n.why}`;

/** An https address a seller gave, as it may be shown and opened, or a 400 naming the field. */
function readAddress(given, field, what, { selfCheck, noQuery }) {
  const raw = text(given);
  if (!raw || raw.length > 200) throw bad(`${field}: ${what}, at most 200 characters`);
  let url;
  try { url = new URL(normalizeTarget(raw)); } catch (e) { throw bad(`${field}: ${String(e?.message || e).slice(0, 160)}`); }
  if (url.protocol !== "https:") throw bad(`${field}: use an address that starts with https://`);
  if (url.search || url.hash) throw bad(`${field}: ${noQuery}`);
  const origin = url.origin, host = sellerHostLabel(origin);
  if (!host || !url.hostname.includes(".") || /^[\d.]+$|^\[/.test(url.hostname)) throw bad(`${field}: use a public host name, such as api.example.com`);
  const shownHost = domainToUnicode(url.hostname).normalize("NFC");
  if (!HOST.test(shownHost)) throw bad(`${field}: use a host name in Latin letters`);
  if (namesUs(shownHost) || identifierInstructs(host) || wordsDirect(identifierWords(host)) || !neutralPath(url.pathname) || screenSellerUrlForServe(url.href) !== url.origin + (url.pathname === "/" ? "" : url.pathname)) throw bad(`${field}: this address can't be shown in an ad`);
  const self = selfCheck(origin);
  if (self) throw bad(`${field}: ${self}`);
  return { url, origin, host };
}
/** Are two sites one seller's to prove: the same host name, or two of one registrable domain that is not shared hosting? The second still has to publish the record itself. */
const samePlace = (a, b) => { const [x, y] = [a, b].map((o) => new URL(o).hostname); return x === y || (!onSharedHosting(x) && !onSharedHosting(y) && registrableDomain(normalizeHost(x)) === registrableDomain(normalizeHost(y))); };

/** Every field a seller gives. An order is built from these alone, so one added later is in the digest or not in the order. */
export const AD_ORDER_FIELDS = Object.freeze(["url", "origin", "host", "page", "method", "name", "text", "legalName", "country", "vatId", "regNumber", "email"]);
const ordered = (o) => { for (const k of Object.keys(o)) if (!AD_ORDER_FIELDS.includes(k)) throw new Error(`an ad order field is not in AD_ORDER_FIELDS: ${k}`); return o; };
/** What an order's checks were run on: a digest of every field its seller gave, and of its record. */
export const orderDigest = (ad) => createHash("sha256").update(JSON.stringify([...AD_ORDER_FIELDS, "record"].filter((k) => k !== "regNumber" || ad?.regNumber).map((k) => ad?.[k] ?? null))).digest("hex").slice(0, 32);

/** The tax number a business gives where its country's law looks at it, or what it gives for want of one. Where none is asked, none is kept. */
function taxNumbers(body, country) {
  const rule = adTaxNumber(country);
  if (!rule) return {};
  const vatId = cleanTaxNumber(text(own(body, "taxNumber")) || text(own(body, "vatId"))), where = adCountryName(country);
  const shape = `taxNumber: the ${rule.label} of your business in ${where}${rule.example ? `, ${rule.example}` : ""}`;
  if (vatId) {
    const read = readTaxNumber(country, vatId);
    if (!read) throw bad(`${shape}. Yours does not have that shape`);
    // A business may hold the VAT number of another country it sells in, and a wrong country is a slip: it is asked, never refused.
    if (read.of && own(body, "otherCountryNumber") !== true) throw bad(`otherCountryNumber: ${read.number} is a VAT number of ${adCountryName(read.of)}, and you gave ${where} as the country of your business. If your business is in ${where} and this number is its own, say so: "otherCountryNumber": true. If not, change the number or the country`);
    return { vatId: read.number };
  }
  if (!rule.or) throw bad(`${shape}. The tax law there makes us register as a seller if a business without one buys from us, so we can't sell it an ad`);
  const regNumber = text(own(body, "regNumber"));
  if (!regNumber) throw bad(`${shape}. If your business has none, give "regNumber" instead: ${rule.or}`);
  if (regNumber.length < 3 || regNumber.length > 60 || !/^[\p{L}\p{N}][\p{L}\p{N} .,/()&-]*$/u.test(regNumber) || !/\d/.test(regNumber)) throw bad(`regNumber: ${rule.or}, 3 to 60 letters and digits`);
  return { regNumber };
}

/** An order from the form's fields, or a 400 naming the field. */
export function parseAdOrder(body, { selfCheck = () => null, countries = SELLER_AD_COUNTRIES, readFirst = true } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("send a JSON object");
  const { url, origin, host } = readAddress(own(body, "url"), "url", "your paid endpoint's https address", { selfCheck, noQuery: "leave out the query string; the address an agent calls must answer 402 without one" });
  const page = text(own(body, "page")) ? readAddress(own(body, "page"), "page", "the https address of your page for people", { selfCheck, noQuery: "leave out the query string" }) : null;
  if (page && !samePlace(origin, page.origin)) throw bad(`page: it must be on ${host}, or on another host name of the same domain`);
  const method = (text(own(body, "method")) || "POST").toUpperCase();
  if (method !== "GET" && method !== "POST") throw bad("method: GET or POST");
  for (const k of ["name", "text", "legalName"]) { const h = typeof own(body, k) === "string" ? hiddenIn(own(body, k)) : null; if (h) throw bad(`${k}: ${h}`); }
  const name = text(own(body, "name"));
  if (name.length < 2 || name.length > AD_NAME_MAX) throw bad(`name: 2 to ${AD_NAME_MAX} characters. Yours has ${name.length}.`);
  const words = text(own(body, "text"));
  if (words.length < AD_TEXT_MIN || words.length > AD_TEXT_MAX) throw bad(`text: say what the service does in ${AD_TEXT_MIN} to ${AD_TEXT_MAX} characters. Yours has ${words.length}.`);
  const legalName = text(own(body, "legalName"));
  if (legalName.length < 2 || legalName.length > 120) throw bad("legalName: the registered name of the business the ad is for, 2 to 120 characters.");
  // The sanctions lists are screened by Latin letters: a business name in others would be screened against nothing.
  if ([...legalName].some((c) => /[\p{L}\p{N}]/u.test(c) && !LATIN_LETTER.test(c)) || !/[\p{L}\p{N}].*[\p{L}\p{N}]/u.test(legalName)) throw bad("legalName: write it in Latin letters (accents are fine) and digits, as we screen it against sanctions lists.");
  // Where a person reads every ad before it runs, no words are refused: adNotes tells its seller and that person what to weigh.
  const said = readFirst ? null : adRefusal({ legalName, name, text: words }), note = said || readFirst ? null : readerWordsIn({ name, text: words });
  if (said) throw bad(said);
  if (note) throw bad(`text: ${quoted(note)} speaks to the reader. Say what the service does without it.`); // no person reads this ad before it runs
  const country = adCountryCode(text(own(body, "country")));
  if (namesSanctionedRegion(own(body, "country"))) throw bad("country: we can't sell an ad to a business in the Crimea, Sevastopol, Donetsk or Luhansk region of Ukraine");
  if (!country) throw bad("country: give the country your business is based in, by its English name or its two-letter code");
  if (!countries.includes(country)) throw bad(`country: we can't sell an ad to a business in ${adCountryName(country)}. Our order page says why`);
  const { vatId, regNumber } = taxNumbers(body, country);
  const email = text(own(body, "email"));
  if (email.length > 254 || !EMAIL.test(email)) throw bad("email: give a full address, such as name@example.com; the receipt goes there");
  if (own(body, "agree") !== true) throw bad("agree: true, to accept the advertising terms, with your statements on eligibility and sanctions in them");
  return ordered({ url: url.href, origin, host, ...(page ? { page: page.url.href } : {}), method, name, text: words, legalName, country, ...(vatId ? { vatId } : {}), ...(regNumber ? { regNumber } : {}), email });
}

/** The record a seller publishes to prove it controls the site. */
export const newProofRecord = () => `${DOMAIN_VERIFICATION_PREFIX}${randomBytes(16).toString("hex")}`;

/** Does the site publish the record: a DNS TXT record on its host, or the owner document it serves? */
export async function ownsSite(order, { dnsPublishes, readMarker }) {
  if (await dnsPublishes(new URL(order.origin).hostname, order.record).catch(() => false)) return true;
  const doc = await readMarker(order.origin, OWNER_PROOF_PATH).catch(() => null);
  return Boolean(doc) && typeof doc === "object" && !Array.isArray(doc) && doc[AD_PROOF_FIELD] === order.record;
}

/** The page for people an order names: on the site already proven, or on a host name that publishes the record itself, and it opens. `{ ok }` or `{ ok: false, reason, retry }`. */
export async function checkPage(order, { probe, dnsPublishes, readMarker }, { owner = true } = {}) {
  const page = new URL(order.page), no = (reason, retry = false) => ({ ok: false, reason, retry });
  // Read again each day (`owner` false): a host that stops publishing the record stops being where people are sent.
  if (page.origin !== order.origin && (owner || page.hostname !== new URL(order.origin).hostname) && !await ownsSite({ origin: page.origin, record: order.record }, { dnsPublishes, readMarker })) return no(`we could not read the record on ${page.hostname}, where your page for people is: publish the same record there too, or give a page on ${order.host}`);
  let res;
  try { res = await probe(order.page, { method: "GET", headers: { Accept: "text/html" }, timeoutMs: CHECK_TIMEOUT_MS }); } catch { return no("your page for people did not answer in time, or its host is not public", true); }
  try { await res.body?.cancel(); } catch { /* only its status and type are read */ }
  if (res.status !== 200) return no(`your page for people answered HTTP ${res.status}, not 200${res.status >= 300 && res.status < 400 ? ". Give the address it leads to" : ""}`);
  return /^text\/html|^application\/xhtml/i.test(res.headers.get("content-type") || "") ? { ok: true } : no("your page for people did not answer with a web page");
}

/**
 * The endpoint's unpaid answer, read by the rules of the payability check
 * (src/tools/seller-payability-kit.js), and what its 402 says about payees:
 * `{ ok: true, priceUsd, networks, payTos, describes, routerNote }` (`describes`: what its 402 says it is; `routerNote`: why our router would not buy it; `kindNote`: that it reads as personal data, where `personReads`, and `wordsRead` for the ad's own words, leave that to a person instead of refusing it) or `{ ok: false, reason, retry }`;
 * `payTos` names the one address each network is paid at, and no network whose offers name more.
 * Nothing is paid. `addressListed` is the sanctions map's synchronous read.
 */
export async function checkEndpoint(order, { probe, addressListed, walletBlocked = () => null, removed = () => false, personReads = false, wordsRead = personReads }) {
  const no = (reason, retry = false) => ({ ok: false, reason, retry });
  if (removed(order.origin)) return no("this site asked to be left out of our seller index, so it can't be advertised here");
  let res, body;
  try {
    res = await probe(order.url, { method: order.method, headers: { Accept: "application/json", [RELAY_HEADER]: "1", ...(order.method === "POST" ? { "Content-Type": "application/json" } : {}) }, ...(order.method === "POST" ? { body: "{}" } : {}), timeoutMs: CHECK_TIMEOUT_MS });
    body = await readTextCapped(res, BODY_MAX);
  } catch { return no("your endpoint did not answer an unpaid call in time, or its host is not public", true); }
  if (res.status !== 402) return no(`your endpoint answered HTTP ${res.status} to an unpaid ${order.method}, not 402 with its price`);
  if (body.length > AD_BODY_MAX) return no(`your endpoint's 402 answers more than ${AD_BODY_MAX.toLocaleString("en-US")} characters; an advertised one answers at most that many`);
  const header = res.headers.get("payment-required");
  // Every offer a client could read, in the header and in the body, is counted and its payee screened.
  const offers = [...(acceptsFromLive402({ header }) || []), ...(acceptsFromLive402({ body }) || [])];
  if ([acceptsFromLive402({ header }), acceptsFromLive402({ body })].some((l) => (l?.length || 0) > AD_ACCEPTS_MAX)) return no(`your endpoint's 402 carries more than ${AD_ACCEPTS_MAX} payment offers; an advertised one carries at most that many`);
  const c = readChallenge({ header, body });
  if (!c.readable) return no("your endpoint's 402 carries no x402 payment offer we could read");
  if (!(Number(c.priceUsd) > 0)) return no("your endpoint's 402 carries no dollar price we could read");
  const found = domainFindings(c.accepts).filter((d) => ["wrong_domain", "payment_method_unsupported", "gateway_batched"].includes(d.verdict));
  const wrong = found.find((d) => d.verdict === "wrong_domain");
  if (wrong) return no(`your 402 names the wrong token domain on ${wrong.network}: it should read "${wrong.expectedName}"`);
  if (found.length >= c.accepts.length) return no("a standard x402 client cannot pay any offer in your 402");
  const row = { name: order.name, description: order.text, route: new URL(order.url).pathname, slug: "" };
  // Read in the order's words and in the 402's own.
  const rows = [row, ...challengeDescriptions({ header, body }).slice(0, 8).map((description) => ({ ...row, description: description.slice(0, 2000) }))];
  // What our router would not buy is no reason of its own: an ad sells the seller's service, not ours. Of those kinds the
  // terms refuse personal data; the rest is a note for the person who reads the ad (`routerNote`).
  const nots = rows.map((r) => notCoveredReason({ url: order.url, listings: [r], descriptions: [r.description] })).filter(Boolean);
  const personal = (r) => routeExcludedCategory(r) !== null || /personal data about/.test(notCoveredReason({ url: order.url, listings: [r], descriptions: [r.description] }) || "");
  const inWords = personal(rows[0]), inAnswer = rows.slice(1).some(personal);
  if ((inWords && !wordsRead) || (inAnswer && !personReads)) return no("this kind of service can't be advertised here: our terms do not accept personal data about individuals");
  const kindNote = inWords || inAnswer ? `${inAnswer ? "the address says" : "the ad's words say"} that it gives personal data about individuals, which our terms do not accept` : null;
  const routerNote = sellerListedOnly(order.url) ? "the router lists this seller and never buys from it" : nots[0];
  for (const payTo of new Set(offers.map((a) => a?.payTo).filter((p) => typeof p === "string" && p))) {
    const s = addressListed(payTo);
    if (s?.ok === false && s.reason !== "listed") return no("our sanctions list is not loaded right now; try again in a few minutes", true);
    if (s?.ok === false || walletBlocked([payTo])) return { ...no("this ad can't be sold"), listed: true };
  }
  if (!c.accepts.some((a) => a.payTo)) return no("your endpoint's 402 names no address to pay");
  const networks = c.networks.filter((n) => KNOWN_NETWORKS.has(n)), payTos = {};
  for (const n of networks) {
    const to = new Set(offers.filter((a) => a?.network === n).map((a) => (typeof a.payTo !== "string" ? "" : n.startsWith("eip155:") ? a.payTo.toLowerCase() : a.payTo)));
    const [one] = to;
    if (to.size === 1 && /^[A-Za-z0-9]{20,100}$/.test(one)) payTos[n] = one;
  }
  const describes = rows.slice(1).map((r) => r.description.replace(/\s+/g, " ").trim()).find(Boolean)?.slice(0, 200);
  return { ok: true, priceUsd: Number(c.priceUsd), networks, payTos, ...(describes ? { describes } : {}), ...(routerNote ? { routerNote } : {}), ...(kindNote ? { kindNote } : {}) };
}

/** Does a name match an entry of the sanctions names? Exact, every word of it, or one whole name (two words or more) inside the other. */
export function nameListed(name, entries) {
  const q = ` ${foldName(name)} `;
  const two = (s) => s.trim().split(" ").length >= 2;
  return screenName(name, entries, { limit: 5000 }).matches.some((m) => {
    if (m.matchType !== "contains") return true;
    const n = ` ${foldName(m.name)} `;
    return two(q) && two(n) && (n.includes(q) || q.includes(n));
  });
}

const plural = (w) => (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w);
/** The words an ad is matched on: its name, its text and its path. */
export const adWordsOf = (ad, split) => new Set(split(`${ad.name} ${ad.text} ${new URL(ad.url).pathname}`).map(plural));
/** Is an ad relevant to a query: its words hold the query's rarest word and more than half of the words that say what is asked. */
export function adMatches(words, terms, rarest) {
  if (!terms.length || (rarest && !words.has(plural(rarest)))) return false;
  const hit = terms.filter((t) => words.has(plural(t))).length;
  return hit * 2 > terms.length;
}
