// The EU's VAT register (VIES, the European Commission's service), asked one
// question for a seller ad (src/seller-ads.js): is this VAT number valid, and
// is it this business's? `readEuVat` answers
//   { outcome: "match" }      valid, and the register's name is the order's
//   { outcome: "name" }       valid, but the name differs or the country gives none
//   { outcome: "invalid" }    the register says the number is not valid
//   { outcome: "unread" }     no answer (a country's own register is often away)
//   { outcome: "outside" }    not a number of the order's own EU country: not asked
// with `at`, when it was read, and `name`, the register's, where it gives one.
// Only a "match" stands in for a person's check; every other valid number waits
// for one. Some countries (Spain) give no name but say whether ours is right.
//
// THE REGISTER'S TERMS, read EU_VAT_TERMS_READ in the site's own text (its
// "Specific disclaimer for this service" and its questions and answers):
//   - the site is for persons involved in the intra-Community supply of goods
//     or services to confirm that a given person's VAT number is valid, and it
//     forbids any other use of its data;
//   - it forbids retransmitting its contents, for a commercial purpose or not,
//     and copying or reproducing them, beyond what a legitimate user needs for
//     its own activity (its example: drawing up its own invoices);
//   - use it reads as abusive gets the requesting address blocked;
//   - the Commission takes no responsibility for the information;
//   - it offers SOAP and REST services with the function of the page.
// Whether our use fits them is the owner's decision (who may ask, and whether
// the register's name may be kept with an order and mailed to us), so the
// register is asked only with SELLER_AD_VAT_REGISTER=on (euVatRegisterOn).
// Unset, no order is sent to it: every VAT number waits for a person.
import { safeFetch } from "./tools/fetch-guard.js";
import { vatCode } from "./tools/vat-numbers.js";

/** The day the register's terms were last read (above). Read them again before turning the switch on. */
export const EU_VAT_TERMS_READ = "2026-12-23";
/** Whether a seller ad's VAT number may be sent to the register. Off unless SELLER_AD_VAT_REGISTER is `on`. */
export const euVatRegisterOn = (env = process.env) => String(env?.SELLER_AD_VAT_REGISTER ?? "").trim().toLowerCase() === "on";

export const EU_VAT_URL = "https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number";
/** Where a person looks a number up: the EU's register, and HM Revenue and Customs' for a UK one. */
export const VAT_LOOKUP_PAGES = Object.freeze({ eu: "https://ec.europa.eu/taxation_customs/vies/", uk: "https://www.gov.uk/check-uk-vat-number" });
export const EU_VAT_TIMEOUT_MS = 12_000;

// A company form written in full, as the short form a seller types. The form
// itself is never dropped: Acme GmbH and Acme AG are two businesses. The
// longest is read first.
const FORMS = Object.entries({
  "gesellschaft mit beschrankter haftung": "gmbh", "besloten vennootschap": "bv", "naamloze vennootschap": "nv",
  "spolka z ograniczona odpowiedzialnoscia": "sp zoo", "sp z o o": "sp zoo", "sp z oo": "sp zoo", "spolka akcyjna": "sa",
  "societa a responsabilita limitata": "srl", "societa per azioni": "spa", "societe a responsabilite limitee": "sarl",
  "societe par actions simplifiee": "sas", "societe anonyme": "sa", "sociedad limitada": "sl", "sociedad anonima": "sa",
  "sociedade anonima": "sa", "aktiengesellschaft": "ag", "aktiebolaget": "ab", "aktiebolag": "ab", "aktieselskab": "as",
  "anpartsselskab": "aps", "osakeyhtio": "oy", "public limited company": "plc", "limited": "ltd",
}).sort((a, b) => b[0].length - a[0].length);
// Letters that do not come apart into a plain letter and an accent.
const PLAIN = { "ß": "ss", "ł": "l", "ø": "o", "đ": "d", "æ": "ae", "œ": "oe", "ı": "i" };
/** A business name's words, sorted: no case, accents, punctuation or order ("SA Electrabel", "Electrabel S.A."). */
export function nameWords(name) {
  const plain = String(name ?? "").toLowerCase().replace(/[ßłøđæœı]/g, (c) => PLAIN[c]).replace(/&/g, " and ")
    .replace(/(?<![\p{L}\p{N}])(?:\p{L}\.){2,}(?:\p{L}(?![\p{L}\p{N}]))?/gu, (m) => ` ${m.replace(/\./g, "")} `); // "S.r.l.", "B.V."
  let s = ` ${plain.normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;
  for (const [long, short] of FORMS) s = s.replaceAll(` ${long} `, ` ${short} `);
  return s.trim().split(/\s+/).filter(Boolean).sort().join(" ");
}
/** Is the register's name ("||" parts a trading name) the order's, word for word? */
export function sameBusiness(registered, legalName) {
  const want = nameWords(legalName);
  return Boolean(want) && String(registered ?? "").split("||").some((n) => nameWords(n) === want);
}

/** The register's country code and national number, or null when it holds no such number for this order. */
export function euVatOf({ vatId, country }) {
  const code = vatCode(String(vatId).slice(0, 2));
  return code && code !== "XI" && code === vatCode(country) ? { code, number: String(vatId).slice(2) } : null;
}

export async function readEuVat(order, { read = safeFetch, now = Date.now } = {}) {
  const done = (outcome, name = null) => ({ outcome, at: new Date(now()).toISOString(), ...(name ? { name } : {}) });
  const of = euVatOf(order);
  if (!of) return done("outside");
  let r;
  try {
    const { html } = await read(EU_VAT_URL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify({ countryCode: of.code, vatNumber: of.number, traderName: order.legalName }), timeoutMs: EU_VAT_TIMEOUT_MS, maxBytes: 64 * 1024, ownUpstream: true });
    r = JSON.parse(html);
  } catch { return done("unread"); }
  if (r?.errorWrappers?.some?.((e) => e?.error === "INVALID_INPUT")) return done("invalid");
  // An answer about this number, with a yes or a no, or none at all.
  if (r?.countryCode !== of.code || r.vatNumber !== of.number || typeof r.valid !== "boolean") return done("unread");
  if (!r.valid) return done("invalid");
  const name = typeof r.name === "string" && /[\p{L}\p{N}]/u.test(r.name) ? r.name.slice(0, 300) : null;
  return done(name ? (sameBusiness(name, order.legalName) ? "match" : "name") : r.traderNameMatch === "VALID" ? "match" : "name", name);
}
