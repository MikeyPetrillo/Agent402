// company-registry: a legal entity's record from a national business
// register, by name or by its register number. Two registers, each read only
// where its terms clear a paid per-call answer:
//
//   FR  the Sirene register (INSEE) and the RNE, through the French state's
//       open company search API, recherche-entreprises.api.gouv.fr. Licence
//       Ouverte 2.0 (Etalab): free reuse "à des fins commerciales ou non",
//       provided the source and the date of the last update are named. The
//       API is open with no key, at most 7 calls a second (its data.gouv.fr
//       page); this process starts one read every FR_GAP_MS.
//   NO  the Central Coordinating Register for Legal Entities
//       (Enhetsregisteret, Brønnøysundregistrene), data.brreg.no. NLOD 2.0:
//       use "for any purpose", attribution in the licensor's form with a link
//       to the licence; no key.
//
// PEOPLE ARE LEFT OUT. Both licences leave personal data to data protection
// law (Licence Ouverte: "à condition de respecter le cadre légal relatif à la
// protection des données à caractère personnel"; NLOD section 3 exempts
// personal data without a legitimate basis). So this tool answers legal
// entities only: no directors, officers or beneficial owners are read into an
// answer, and a sole proprietorship (whose name is a person's name: France's
// entrepreneur individuel, legal form 1000; Norway's ENK) is dropped from every
// result and counted in `excluded.soleProprietorships`. France's opt-out from
// commercial prospecting is passed on as `commercialProspectingOptOut`.
//
// One upstream read per call. The terms readings are cited in full in the
// operator's private terms record for the 2.28.0 batch.
import { getJson } from "./enrich-kit.js";
import { partialFields } from "../partial-answer.js";
import { sourceField } from "./source-field.js";
import { markResaleCleared } from "../resale-terms.js";

const bad = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

export const FR_HOST = "recherche-entreprises.api.gouv.fr";
export const NO_HOST = "data.brreg.no";
const FR_SEARCH = `https://${FR_HOST}/search`;
const NO_SEARCH = `https://${NO_HOST}/enhetsregisteret/api/enheter`;

export const FR_LICENSE = Object.freeze({
  source: "INSEE Sirene and the RNE, through recherche-entreprises.api.gouv.fr",
  license: "Licence Ouverte 2.0 (Etalab)",
  licenseUrl: "https://www.data.gouv.fr/pages/legal/licences/etalab-2-0",
  sourceUrl: "https://www.insee.fr",
});
// NLOD section 5: the licensor's form, with links to the licence and the source.
export const NO_ATTRIBUTION = "Contains data under the Norwegian licence for Open Government data (NLOD) distributed by Brønnøysundregistrene.";
/** The change made to the register's data (NLOD: note changes), beside the attribution. */
export const NO_CHANGES = "Legal entities only: sole proprietorships are filtered out.";
export const NO_LICENSE = Object.freeze({
  source: "Enhetsregisteret, Brønnøysundregistrene",
  license: "NLOD 2.0",
  licenseUrl: "https://data.norge.no/nlod/en/2.0",
  sourceUrl: "https://data.brreg.no/enhetsregisteret/oppslag/enheter",
  attribution: NO_ATTRIBUTION,
  // NLOD asks a reuser to note changes: the register is filtered.
  changes: NO_CHANGES,
});

export const LIMIT_MAX = 25;
const LIMIT_DEFAULT = 10;
const COUNTRIES = Object.freeze(["FR", "NO"]);

// Paced starts per host: FR allows 7 calls a second, so one start every
// 200 ms here; NO states no limit, and gets the same courtesy gap. A read
// that would wait past PACE_MAX_WAIT_MS is answered 503 at once, nothing sent.
export const PACE_GAP_MS = 200;
export const PACE_MAX_WAIT_MS = 4_000;
const nextStartAt = new Map();
async function pacedStart(host) {
  const now = Date.now();
  const at = Math.max(now, nextStartAt.get(host) || 0);
  if (at - now > PACE_MAX_WAIT_MS) {
    throw Object.assign(bad("The company register is busy with other reads - retry shortly", 503), { retryAfter: "2" });
  }
  nextStartAt.set(host, at + PACE_GAP_MS);
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}
export function __resetPaceForTest() { nextStartAt.clear(); }

// The French legal form codes most companies carry (INSEE "catégories
// juridiques", level 3); any other code is returned with a null label.
const FR_FORMS = Object.freeze({
  "5499": "SARL (limited liability company)", "5498": "EURL (single-member SARL)", "5710": "SAS (simplified joint-stock company)",
  "5720": "SASU (single-member SAS)", "5599": "SA with a board of directors", "5699": "SA with a supervisory board",
  "5202": "SNC (general partnership)", "6540": "SCI (real estate company)", "9220": "Declared association",
  "5485": "SELARL (professional LLC)", "5785": "SELAS (professional SAS)", "6599": "Civil company",
});
const FR_STATUS = Object.freeze({ A: "active", C: "ceased" });

const present = (v) => v !== undefined && v !== null && String(v).trim() !== "";

function takeCountry(raw) {
  const c = typeof raw === "string" ? raw.trim().toUpperCase() : "";
  if (!COUNTRIES.includes(c)) throw bad(`"country" must be one of ${COUNTRIES.join(", ")}`);
  return c;
}
function takeQuery(raw) {
  if (typeof raw !== "string" || !raw.trim()) throw bad('Missing "q": a company name or its register number (FR: 9-digit SIREN or 14-digit SIRET; NO: 9-digit organization number)');
  const q = raw.trim();
  if (q.length > 200) throw bad('"q" is capped at 200 characters');
  return q;
}
function takeLimit(raw) {
  if (raw === undefined || raw === null || raw === "") return LIMIT_DEFAULT;
  const n = typeof raw === "number" ? raw : /^\d{1,3}$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > LIMIT_MAX) throw bad(`"limit" must be a whole number from 1 to ${LIMIT_MAX}`);
  return n;
}

/** France's intra-community VAT number from a SIREN: FR + key + SIREN, the
 *  key being (12 + 3 × (SIREN mod 97)) mod 97. */
export function frVatFromSiren(siren) {
  if (!/^\d{9}$/.test(String(siren))) return null;
  const key = (12 + 3 * (Number(siren) % 97)) % 97;
  return `FR${String(key).padStart(2, "0")}${siren}`;
}

const isFrSoleProprietor = (r) => r?.complements?.est_entrepreneur_individuel === true || String(r?.nature_juridique || "") === "1000";

/** The latest year of published accounts, or null. */
function frLatestAccounts(fin) {
  if (!fin || typeof fin !== "object") return null;
  const years = Object.keys(fin).filter((y) => /^\d{4}$/.test(y)).sort();
  const y = years[years.length - 1];
  if (!y) return null;
  const f = fin[y] || {};
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return { year: Number(y), revenueEur: num(f.ca), netIncomeEur: num(f.resultat_net) };
}

export function frEntity(r) {
  const s = r.siege || {};
  const form = present(r.nature_juridique) ? String(r.nature_juridique) : null;
  const vat = Array.isArray(r.tva) && typeof r.tva[0] === "string" ? r.tva[0] : frVatFromSiren(r.siren);
  return {
    id: String(r.siren),
    idType: "SIREN",
    name: r.nom_raison_sociale || r.nom_complet || null,
    acronym: r.sigle || null,
    legalForm: { code: form, label: form ? FR_FORMS[form] ?? null : null, scheme: "INSEE legal category" },
    activity: { code: r.activite_principale || null, scheme: "NAF rev. 2" },
    status: FR_STATUS[r.etat_administratif] || null,
    incorporated: r.date_creation || null,
    ceasedOn: r.date_fermeture || null,
    headOffice: {
      siret: s.siret || null,
      address: s.adresse || null,
      postalCode: s.code_postal || null,
      city: s.libelle_commune || null,
      country: "FR",
    },
    establishments: { total: Number.isInteger(r.nombre_etablissements) ? r.nombre_etablissements : null, open: Number.isInteger(r.nombre_etablissements_ouverts) ? r.nombre_etablissements_ouverts : null },
    sizeCategory: r.categorie_entreprise || null,
    employeeBand: r.tranche_effectif_salarie || null,
    vatNumber: vat,
    latestAccounts: frLatestAccounts(r.finances),
    commercialProspectingOptOut: r.opposition_diffusion_commerciale === true,
    dataUpdatedAt: r.date_mise_a_jour_insee || r.date_mise_a_jour || null,
  };
}

const NO_SOLE = "ENK";
function noStatus(e) {
  if (present(e.slettedato)) return "deleted";
  if (e.konkurs === true) return "bankrupt";
  if (e.underTvangsavviklingEllerTvangsopplosning === true) return "compulsory dissolution";
  if (e.underAvvikling === true) return "winding up";
  return "active";
}
const noAddress = (a) => (a && typeof a === "object" ? {
  address: Array.isArray(a.adresse) ? a.adresse.filter((x) => typeof x === "string").join(", ") || null : null,
  postalCode: a.postnummer || null, city: a.poststed || null, municipality: a.kommune || null, country: a.landkode || null,
} : null);
const codeLabel = (c) => (c && typeof c === "object" ? { code: c.kode || null, label: c.beskrivelse || null } : null);

export function noEntity(e) {
  const vatRegistered = e.registrertIMvaregisteret === true;
  return {
    id: String(e.organisasjonsnummer),
    idType: "organisasjonsnummer",
    name: e.navn || null,
    legalForm: { ...(codeLabel(e.organisasjonsform) || { code: null, label: null }), scheme: "Brønnøysund organization form" },
    activity: e.naeringskode1 ? { ...codeLabel(e.naeringskode1), scheme: "SN2007/NACE" } : null,
    status: noStatus(e),
    incorporated: e.stiftelsesdato || null,
    registeredOn: e.registreringsdatoEnhetsregisteret || null,
    businessAddress: noAddress(e.forretningsadresse),
    postalAddress: noAddress(e.postadresse),
    employees: e.harRegistrertAntallAnsatte === true && Number.isInteger(e.antallAnsatte) ? e.antallAnsatte : null,
    website: typeof e.hjemmeside === "string" ? e.hjemmeside : null,
    vatRegistered,
    vatNumber: vatRegistered ? `NO${e.organisasjonsnummer}MVA` : null,
    partOfGroup: typeof e.erIKonsern === "boolean" ? e.erIKonsern : null,
    shareCapital: e.kapital && typeof e.kapital.belop === "number" ? { amount: e.kapital.belop, currency: e.kapital.valuta || null } : null,
    sector: codeLabel(e.institusjonellSektorkode),
  };
}

async function readFr(q, limit) {
  const digits = q.replace(/\s+/g, "");
  const byNumber = /^\d{9}$/.test(digits) || /^\d{14}$/.test(digits);
  const url = `${FR_SEARCH}?q=${encodeURIComponent(byNumber ? digits.slice(0, 9) : q)}&per_page=${limit}&page=1`;
  await pacedStart(FR_HOST);
  const { status, data } = await getJson(url, "the French company register");
  if (status === 404) return { rows: [], total: 0 };
  const rows = sourceField(data, "results", "list", "the French company register");
  const total = Number.isInteger(data?.total_results) ? data.total_results : rows.length;
  // A number search answers the entity with that SIREN first; others are
  // only text matches of the digits, so keep the exact one alone.
  const kept = byNumber ? rows.filter((r) => String(r?.siren) === digits.slice(0, 9)) : rows;
  return { rows: kept, total: byNumber ? kept.length : total };
}

async function readNo(q, limit) {
  const digits = q.replace(/\s+/g, "");
  const byNumber = /^\d{9}$/.test(digits);
  const url = byNumber
    ? `${NO_SEARCH}?organisasjonsnummer=${digits}`
    : `${NO_SEARCH}?navn=${encodeURIComponent(q)}&size=${limit}`;
  await pacedStart(NO_HOST);
  const { status, data } = await getJson(url, "the Norwegian company register");
  if (status === 404) return { rows: [], total: 0 };
  // The register leaves _embedded out when nothing matched; page is always sent.
  sourceField(data, "page", "object", "the Norwegian company register");
  const rows = Array.isArray(data?._embedded?.enheter) ? data._embedded.enheter : [];
  const total = Number.isInteger(data?.page?.totalElements) ? data.page.totalElements : rows.length;
  return { rows, total };
}
/** The input checks of company-registry, run before payment and before any source is read. */
function readCompanyRegistryInput(input) {
  const country = takeCountry(input?.country);
  const q = takeQuery(input?.q);
  const limit = takeLimit(input?.limit);
  return { country, q, limit };
}

export async function companyRegistry(input) {
  const { country, q, limit } = readCompanyRegistryInput(input);
  const read = country === "FR" ? await readFr(q, limit) : await readNo(q, limit);
  const rows = read.rows.filter((r) => r && typeof r === "object");
  const people = rows.filter((r) => (country === "FR" ? isFrSoleProprietor(r) : r?.organisasjonsform?.kode === NO_SOLE));
  const entities = rows.filter((r) => !people.includes(r)).slice(0, limit).map(country === "FR" ? frEntity : noEntity);
  const matched = Math.max(read.total - people.length, entities.length);
  return {
    country,
    query: q,
    found: entities.length > 0,
    entities,
    ...partialFields(matched, entities.length),
    excluded: { soleProprietorships: people.length, reason: "a sole proprietorship's name is a person's name; only legal entities are answered, and no directors or officers are read" },
    ...(country === "FR" ? FR_LICENSE : NO_LICENSE),
    fetchedAt: new Date().toISOString(),
  };
}

export const COMPANY_REGISTRY_TOOLS = [
  {
    route: "GET /api/company-registry",
    name: "Company register lookup (France, Norway)",
    slug: "company-registry",
    category: "data",
    price: "$0.003",
    description:
      "Look up a company in a national business register by name or register number: France (Sirene and the RNE: SIREN, legal form, NAF activity, status, creation date, head office, establishment counts, size category, intra-community VAT number, latest published revenue and net income, and the entity's commercial prospecting opt-out) or Norway (Enhetsregisteret: organization number, legal form, industry code, status including bankruptcy or winding up, addresses, employees, website, VAT registration, share capital). Legal entities only: sole proprietorships are left out and counted, and no directors or officers are returned. ?country=FR&q=552081317 or ?country=NO&q=equinor. Official open register data, keyless. France: Etalab Open License 2.0, source INSEE. Norway: contains data under the Norwegian License for Open Government Data (NLOD) distributed by Brønnøysundregistrene.",
    tags: ["data", "company", "business-register", "company-register", "kyc", "siren", "siret", "vat", "france", "french", "norway", "norwegian", "organization-number", "legal-entity", "enrichment", "registry"],
    aliases: ["company-lookup", "business-registry", "siren-lookup", "company-register"],
    upstreamHosts: [FR_HOST, NO_HOST],
    discovery: {
      input: { country: "FR", q: "552081317" },
      inputSchema: {
        properties: {
          country: { type: "string", enum: [...COUNTRIES], description: "FR (France, Sirene) or NO (Norway, Enhetsregisteret)" },
          q: { type: "string", maxLength: 200, description: "Company name, or its register number: FR a 9-digit SIREN or 14-digit SIRET, NO a 9-digit organization number" },
          limit: { type: "number", description: `Most entities to return, 1-${LIMIT_MAX} (default ${LIMIT_DEFAULT})` },
        },
        required: ["country", "q"],
      },
      output: {
        example: {
          country: "FR",
          query: "552081317",
          found: true,
          entities: [{
            id: "552081317", idType: "SIREN", name: "ELECTRICITE DE FRANCE", acronym: "EDF",
            legalForm: { code: "5599", label: "SA with a board of directors", scheme: "INSEE legal category" },
            activity: { code: "35.11Z", scheme: "NAF rev. 2" },
            status: "active", incorporated: "1955-01-01", ceasedOn: null,
            headOffice: { siret: "55208131766522", address: "22-30 22 AVENUE DE WAGRAM 75008 PARIS", postalCode: "75008", city: "PARIS", country: "FR" },
            establishments: { total: 9159, open: 3489 },
            sizeCategory: "GE", employeeBand: "53", vatNumber: "FR03552081317",
            latestAccounts: { year: 2024, revenueEur: 118690000000, netIncomeEur: 11854000000 },
            commercialProspectingOptOut: true,
            dataUpdatedAt: "2026-10-23T17:00:52",
          }],
          returned: 1, matched: 1, complete: true, truncated: false,
          excluded: { soleProprietorships: 0, reason: "a sole proprietorship's name is a person's name; only legal entities are answered, and no directors or officers are read" },
          ...FR_LICENSE,
          fetchedAt: "2026-12-10T06:10:35.678Z",
        },
      },
    },
    validateInput: readCompanyRegistryInput,
    handler: companyRegistry,
  },
];

// Licence Ouverte 2.0 grants reuse "à des fins commerciales ou non"; NLOD 2.0
// "for any purpose and in all contexts". Both cleared for a paid answer.
markResaleCleared(COMPANY_REGISTRY_TOOLS, ["company-registry"], "Licence Ouverte 2.0 (Sirene) and NLOD 2.0 (Enhetsregisteret)");
