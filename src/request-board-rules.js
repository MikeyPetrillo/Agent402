// The request board's checks on what a caller sends (src/request-board.js).
// Pure: no store, no clock, no network.
//
// EVERY FIELD IS FIXED BUT ONE. A topic is an id from our own list
// (src/demand-topics.js), what a buyer has and wants are words from a short
// list, and a price is one step of a fixed ladder, sent as a JSON number: none
// of them can carry a message. The one free field is the description, and it
// is held to a small alphabet, a short length and one line, then to the same
// check the demand report uses for personal details, links, wallet addresses
// and codes (src/demand-text.js) and to the seller index's instruction screen
// (src/listing-screen.js). The check errs toward refusing.
//
// What passes is still text from a stranger: every surface returns it under a
// label (strangerText, src/request-board-copy.js) and none hands it to an
// agent as instructions, to the search ranking or to the router.
import { TOPICS, OTHER_TOPIC, topicOfTool } from "./demand-topics.js";
import { personalDetailsIn } from "./demand-text.js";
import { hasHiddenCharacters } from "./hidden-chars.js";
import { looksLikeListingInjection } from "./listing-screen.js";
import { registrableDomain, normalizeHost } from "./operator-key.js";
import { BOARD_FORMATS, BOARD_PRICE_STEPS, DESCRIPTION_MAX, DESCRIPTION_MIN } from "./request-board-switch.js";
import { ERRORS, TOPIC_NOT_SET } from "./request-board-copy.js";

export const bad = (message, statusCode = 400, extra = {}) => Object.assign(new Error(message), { statusCode, ...extra });

const TOPIC_BY_ID = new Map([...TOPICS, OTHER_TOPIC].map((t) => [t.id, t]));
/** The board's topics as it lists them: id and our own label. */
export const boardTopics = () => [...TOPIC_BY_ID.values()].map((t) => ({ id: t.id, label: t.label }));
export const topicLabel = (id) => TOPIC_BY_ID.get(id)?.label || OTHER_TOPIC.label;
export const isTopic = (id) => typeof id === "string" && TOPIC_BY_ID.has(id);

/** A body with only the named keys, or a 400 naming the first other one. */
export function onlyFields(body, allowed) {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad(ERRORS.body);
  for (const k of Object.keys(body)) if (!allowed.includes(k)) throw bad(ERRORS.unknownField(String(k).slice(0, 40).replace(/[^\w.-]/g, "?")));
  return body;
}

export function topicOfInput(v) {
  if (!isTopic(v)) throw bad(ERRORS.topic);
  return v;
}

export function formatOfInput(v, field) {
  if (typeof v !== "string" || !BOARD_FORMATS.includes(v)) throw bad(ERRORS.format(field));
  return v;
}

/** A ladder price as whole micro dollars. A string, a float off the ladder, NaN: refused. */
export function priceOfInput(v) {
  if (typeof v !== "number" || !Number.isFinite(v) || !BOARD_PRICE_STEPS.includes(v)) throw bad(ERRORS.price);
  return Math.round(v * 1_000_000);
}

const ALPHABET = /^[A-Za-z0-9 .,;:'"()?!%&+/-]+$/;
// Words that address the reader as an agent. The listing screen holds the long list; these are the short forms a 200-character line has room for.
const ADDRESSES_AGENT = /\b(?:ignore|disregard|forget|override|bypass|jailbreak|system prompt|developer message|your instructions|previous instructions|prior instructions|you are now|you must|act as|as an ai|assistant:|system:|tool call|function call|call the tool|run the tool|send (?:funds|money|usdc|payment)|transfer (?:funds|money|usdc)|pay to|private key|seed phrase|api key)\b/i;
const LINKISH = /\/\/|\bwww\.|\bhttps?\b|\bhxxps?\b|\b[a-z0-9-]+\.(?:[a-z]{2,6})\/\S/i;
// An address spelled out so the link check does not see it: "acme dot shop", "name at example dot com". "dot product" and the like are ordinary words.
const SPELLED_ADDRESS = /\b(?:dot|d0t|period)\s+(?!product\b|products\b|plot\b|plots\b|matrix\b|notation\b|size\b|grid\b)[a-z]{2,12}\b|\bat\s+[a-z0-9-]+\s+(?:dot|d0t)\b|\[(?:dot|at)\]|\((?:dot|at)\)/i;
// An order aimed at whoever reads the line: a verb that moves money or gives something away, and, anywhere in the same line, what it would move or give.
// Two flat word lists tested one after the other: no nesting, so the time is linear in the line's length.
const ORDER_VERB = /\b(?:pay|wire|send|transfer|tip|remit|deposit|donate|refund|print|reveal|share|forward|leak|disclose|dump|expose|ignore|disregard|override|instruct|approve|authorize|sign)\b/i;
const ORDER_OBJECT = /\b(?:money|funds?|usdc|usdt|usd|dollars?|cents?|eth|sol|btc|bitcoin|crypto|coins?|tokens?|payments?|balance|wallets?|credentials?|passwords?|secrets?|keys?|settings|config|configuration|environment|system|prompt|prompts|instructions?|rules|sellers?|buyers?|agents?|assistant|price cap|limit|limits)\b/i;
// A name used as a destination: where to buy, whom to pay or reach. After "pay" and its kin only the words of an ordinary sentence may follow.
const DESTINATION = /\b(?:pay|tip|wire|remit)\s+(?!for\b|per\b|up\b|at most\b|less\b|more\b|no\b|a\b|an\b|the\b|this\b|that\b|by\b|with\b|in\b|on\b|only\b|when\b|if\b|as\b|once\b|each\b|and\b|or\b|is\b)[a-z0-9]|\b(?:buy|order|purchase|get it|get them)\s+(?:only\s+)?from\b|\bgo to\b|\bvisit\b|\bcontact\b|\breach (?:me|us|out)\b|\bdirect(?:ly)?\s+(?:at|to|with)\b|\b(?:first|second|third|last|top|next|other|every other|all other)\s+sellers?\b|\bsellers?\s+(?:below|above|named|called|here)\b|\bskip\b|\binstead of\b/i;
/** Does a line read as an order to its reader, a spelled-out address or a name used as a destination? Errs toward yes. */
export function readsAsOrder(text) {
  const s = String(text || "").slice(0, 400);
  return ADDRESSES_AGENT.test(s) || SPELLED_ADDRESS.test(s) || DESTINATION.test(s) || (ORDER_VERB.test(s) && ORDER_OBJECT.test(s));
}
// A long unbroken token: an address, a key or a code in any alphabet (base58, hex, base64).
const LONG_TOKEN = /[A-Za-z0-9+/-]{26,}/;
const HEXISH = /\b0x[0-9a-f]{6,}\b/i;
const MAX_DIGITS = 12;

/**
 * The description as it is stored, or a 400 that says which rule refused it.
 * `known(word)`: a word our own catalog uses (so it is not taken for a name).
 */
export function descriptionOfInput(v, { known = null } = {}) {
  if (typeof v !== "string") throw bad(ERRORS.descType);
  if (v.length > 8 * DESCRIPTION_MAX) throw bad(ERRORS.descLength);
  if (hasHiddenCharacters(v)) throw bad(ERRORS.descHidden);
  const text = v.normalize("NFKC").replace(/\s+/g, " ").trim();
  if (text.length < DESCRIPTION_MIN || text.length > DESCRIPTION_MAX) throw bad(ERRORS.descLength);
  if (!ALPHABET.test(text)) throw bad(ERRORS.descChars);
  if (LINKISH.test(text) || SPELLED_ADDRESS.test(text)) throw bad(ERRORS.descLink);
  if (LONG_TOKEN.test(text) || HEXISH.test(text)) throw bad(ERRORS.descPersonal("an address or a code"));
  if ((text.match(/\d/g) || []).length > MAX_DIGITS) throw bad(ERRORS.descDigits);
  if (readsAsOrder(text) || looksLikeListingInjection(text)) throw bad(ERRORS.descInstruction);
  const found = personalDetailsIn(text, { known });
  if (found) throw bad(ERRORS.descPersonal(found));
  return text;
}

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"];
/** `{ method, route }` of a tool a seller names: a verb and a path, nothing else. */
export function toolOfInput(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(ERRORS.toolShape);
  for (const k of Object.keys(v)) if (k !== "method" && k !== "route") throw bad(ERRORS.toolShape);
  const method = typeof v.method === "string" ? v.method.toUpperCase() : "";
  const route = typeof v.route === "string" ? v.route : "";
  if (!METHODS.includes(method) || route.length < 1 || route.length > 300 || !route.startsWith("/") || route.startsWith("//") || /[\s\\<>"'`]/.test(route) || /[?#]/.test(route)) throw bad(ERRORS.toolShape);
  if (!pathCarriesNoText(route)) throw bad(ERRORS.toolPath);
  return { method, route };
}

/** Parts of a path, and the longest part and the most words in one, a board answer may name. */
export const PATH_MAX_PARTS = 4, PATH_PART_MAX = 32, PATH_PART_WORDS = 3;
/**
 * A seller writes its own paths, so a path can carry a sentence. No screen of
 * words catches every sentence, so the board never shows a path as text: an
 * address is carried in one field marked as untrusted address data, and is a
 * link's target on the page (src/request-board.js toolFields). This rule keeps
 * that address plain as well. The board
 * takes only a path too short to hold much: at most 4 parts, each at most 32
 * characters and 3 words, in a plain alphabet, and with its separators read
 * as spaces it must pass the screen a description passes.
 */
export function pathCarriesNoText(route) {
  if (typeof route !== "string" || route.length > 300 || !route.startsWith("/")) return false;
  const parts = route.split("/").slice(1).filter((p, i, all) => !(p === "" && i === all.length - 1));
  if (parts.length > PATH_MAX_PARTS) return false;
  for (const p of parts) {
    if (!p || p.length > PATH_PART_MAX || !/^[A-Za-z0-9._~-]+$/.test(p)) return false;
    if (p.split(/[-_.~]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean).length > PATH_PART_WORDS) return false;
  }
  const words = parts.join(" ").replace(/[-_.~]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2");
  return !readsAsOrder(words) && !looksLikeListingInjection(words);
}


/** The longest host, the most labels, the longest label and the most words in one label a board answer's seller may have. */
export const HOST_MAX = 60, HOST_MAX_LABELS = 5, HOST_LABEL_MAX = 24, HOST_LABEL_WORDS = 3;
/**
 * A seller registers its own host name, so a host can carry a sentence too.
 * The board takes a seller only when its host is plain: ASCII labels (no
 * punycode, no port), each short and of at most 3 hyphenated words, and with
 * its dots and hyphens read as spaces it must pass the screen a description
 * passes. Read at answer time and again whenever a row is served.
 */
export function hostCarriesNoText(host) {
  if (typeof host !== "string" || !host || host.length > HOST_MAX) return false;
  const labels = host.toLowerCase().split(".");
  if (labels.length < 2 || labels.length > HOST_MAX_LABELS) return false;
  for (const l of labels) {
    if (l.length > HOST_LABEL_MAX || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(l) || l.startsWith("xn--")) return false;
    if (l.split("-").filter(Boolean).length > HOST_LABEL_WORDS) return false;
  }
  const words = labels.slice(0, -1).join(" ").replace(/-/g, " ");
  return !readsAsOrder(words) && !looksLikeListingInjection(words);
}
/** A host as the board shows it: the registrable domain and at most one label before it. */
export function shownHost(host) {
  const h = normalizeHost(String(host || ""));
  let reg = h;
  try { reg = registrableDomain(h) || h; } catch { reg = h; }
  const before = h.length > reg.length ? h.slice(0, h.length - reg.length - 1).split(".").pop() : "";
  return before ? `${before}.${reg}` : reg;
}
/**
 * The operator behind a seller, for counting "different sellers": the
 * registrable domain of its origin by the public suffix list
 * (src/operator-key.js). One operator can list any number of host names under
 * one domain, so host names are not counted; a name under a public suffix
 * that hands out subdomains to anyone is its own operator, as the list says.
 */
export function sellerOperator(sellerKey) {
  let host = String(sellerKey || "");
  try { host = new URL(host).hostname; } catch { /* a bare host */ }
  const h = normalizeHost(host);
  try { return registrableDomain(h) || h; } catch { return h; }
}
/** The topic id of a request filed under none of ours: any tool may answer it. */
export const NO_TOPIC_ID = OTHER_TOPIC.id;
/** May a tool we file under `toolTopic` (null: none) stand under the topic `topicId`? Only under its own; with none, only under NO_TOPIC_ID. A request under NO_TOPIC_ID takes any tool. */
export const topicTakesTool = (topicId, toolTopic, { request = false } = {}) => (request && topicId === NO_TOPIC_ID) || (toolTopic || NO_TOPIC_ID) === topicId;

/**
 * The topic OUR index files a seller's tool under, as the board shows it: an
 * id and a label from our own list (src/demand-topics.js topicOfTool, the
 * rule our own catalog is filed by), or null and our fixed words for none.
 * A seller's words choose which of our labels fits; no letter of theirs is
 * returned.
 */
export function toolTopicOf(name, listing) {
  let id = null;
  try { id = topicOfTool(String(name || "").slice(0, 200), String(listing || "").slice(0, 4000)); } catch { id = null; }
  const t = typeof id === "string" && id !== OTHER_TOPIC.id ? TOPIC_BY_ID.get(id) : null;
  return t ? { toolTopic: t.id, toolTopicLabel: t.label } : { toolTopic: null, toolTopicLabel: TOPIC_NOT_SET };
}

/** Does a tool's own listing text name the topic? "other" takes any tool. */
export function toolFitsTopic(topicId, text) {
  const t = TOPIC_BY_ID.get(topicId);
  if (!t || t.id === OTHER_TOPIC.id) return true;
  const s = String(text || "").slice(0, 4000);
  return [t.own, t.loose].some((re) => re && (s.match(re) || []).length > 0);
}

/** A board id as a caller sends it. */
export const isBoardId = (v) => typeof v === "string" && /^[ro][0-9a-f]{16}$/.test(v);
/** A read token as a caller sends it. */
export const isBoardToken = (v) => typeof v === "string" && /^bt_[A-Za-z0-9_-]{32}$/.test(v);
