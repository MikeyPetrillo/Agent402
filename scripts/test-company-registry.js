// company-registry (src/tools/company-registry-kit.js), offline: the two
// registers answered by a stubbed fetch. Pins that people never reach an
// answer (directors are not read; sole proprietorships are dropped and
// counted), the VAT numbers, the exact-number search, the licence fields each
// register's terms ask for, the source-shape refusals and the paced starts.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { COMPANY_REGISTRY_TOOLS, companyRegistry, frVatFromSiren, FR_HOST, NO_HOST, NO_ATTRIBUTION, NO_CHANGES, FR_LICENSE, PACE_GAP_MS, PACE_MAX_WAIT_MS, LIMIT_MAX, __resetPaceForTest } from "../src/tools/company-registry-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";
import { FREE_TIER_SLUGS } from "../src/free-tier.js";

let pass = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { console.error("FAIL:", m); process.exit(1); } };
const rejects = async (p, status, m) => { let e = null; try { await p; } catch (x) { e = x; } ok(e && Number(e.statusCode) === status, `${m} (got ${e?.statusCode}: ${e?.message})`); return e; };
console.warn = () => {};

const FR_COMPANY = {
  siren: "552081317", nom_complet: "ELECTRICITE DE FRANCE (EDF)", nom_raison_sociale: "ELECTRICITE DE FRANCE", sigle: "EDF",
  nombre_etablissements: 9159, nombre_etablissements_ouverts: 3489, activite_principale: "35.11Z", categorie_entreprise: "GE",
  date_creation: "1955-01-01", date_fermeture: null, date_mise_a_jour_insee: "2026-10-23T17:00:52", etat_administratif: "A",
  nature_juridique: "5599", tranche_effectif_salarie: "53", opposition_diffusion_commerciale: true, tva: ["FR03552081317"],
  siege: { siret: "55208131766522", adresse: "22-30 AVENUE DE WAGRAM 75008 PARIS", code_postal: "75008", libelle_commune: "PARIS" },
  dirigeants: [{ nom: "DURAND", prenoms: "CAMILLE", annee_de_naissance: "1968", qualite: "Président", type_dirigeant: "personne physique" }],
  finances: { "2023": { ca: 1, resultat_net: 2 }, "2024": { ca: 118690000000, resultat_net: 11854000000 } },
  complements: { est_entrepreneur_individuel: false },
};
const FR_SOLE = { siren: "123456789", nom_complet: "JEANNE MARTIN", nom_raison_sociale: null, nature_juridique: "1000", etat_administratif: "A", complements: { est_entrepreneur_individuel: true }, siege: {} };
const FR_OTHER = { ...FR_COMPANY, siren: "552081318", nom_raison_sociale: "EDF RENOUVELABLES", tva: null, dirigeants: [] };
const NO_ASA = {
  organisasjonsnummer: "923609016", navn: "EQUINOR ASA", organisasjonsform: { kode: "ASA", beskrivelse: "Allmennaksjeselskap" },
  naeringskode1: { kode: "06.100", beskrivelse: "Utvinning av råolje" }, stiftelsesdato: "1972-09-18", registreringsdatoEnhetsregisteret: "1995-03-12",
  forretningsadresse: { adresse: ["Forusbeen 50"], postnummer: "4035", poststed: "STAVANGER", kommune: "STAVANGER", landkode: "NO" },
  harRegistrertAntallAnsatte: true, antallAnsatte: 21182, hjemmeside: "www.equinor.com", registrertIMvaregisteret: true, erIKonsern: true,
  kapital: { belop: 5976872600, valuta: "NOK" }, konkurs: false, underAvvikling: false,
};
const NO_ENK = { organisasjonsnummer: "999888777", navn: "OLA NORDMANN", organisasjonsform: { kode: "ENK", beskrivelse: "Enkeltpersonforetak" }, registrertIMvaregisteret: false };
const NO_BANKRUPT = { ...NO_ASA, organisasjonsnummer: "911111111", navn: "EQUINOR TEST AS", konkurs: true, registrertIMvaregisteret: false };

const seen = [];
let reply = null;
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  seen.push({ host: u.host, url: String(url), at: Date.now() });
  const body = reply ? reply(u) : { status: 404, json: {} };
  return new Response(JSON.stringify(body.json), { status: body.status, headers: { "content-type": "application/json" } });
};
const call = async (input) => { __resetPaceForTest(); return companyRegistry(input); };

// ---- catalog envelope ---------------------------------------------------------
const tool = COMPANY_REGISTRY_TOOLS[0];
ok(tool.slug === "company-registry" && tool.route === "GET /api/company-registry" && tool.category === "data", "one GET tool, company-registry");
ok(WALLET_ONLY_SLUGS.has("company-registry") && !FREE_TIER_SLUGS.has("company-registry"), "it reaches the network: wallet-only, never on the free tier");
ok(JSON.stringify(tool.upstreamHosts) === JSON.stringify([FR_HOST, NO_HOST]), "it declares both register hosts");
ok(tool.resaleCleared === true && /Licence Ouverte 2\.0/.test(tool.resaleClearedBy) && /NLOD 2\.0/.test(tool.resaleClearedBy), "cleared for resale on both registers' licences");
ok(/Etalab Open License 2\.0, source INSEE/.test(tool.description) && /Norwegian License for Open Government Data \(NLOD\) distributed by Brønnøysundregistrene/.test(tool.description), "the description names both sources and licences");
ok(!tool.modelBacked, "not model-backed");

// ---- France ----------------------------------------------------------------------
{
  reply = (u) => (u.host === FR_HOST ? { status: 200, json: { results: [FR_COMPANY, FR_SOLE, FR_OTHER], total_results: 3, page: 1, per_page: 10 } } : null);
  seen.length = 0;
  const r = await call({ country: "fr", q: "electricite de france", limit: 10 });
  ok(seen.length === 1 && seen[0].host === FR_HOST && /[?&]per_page=10(&|$)/.test(seen[0].url) && /[?&]q=electricite%20de%20france/.test(seen[0].url), "one read of the French search, the caller's limit as per_page");
  ok(r.country === "FR" && r.entities.length === 2 && r.entities.every((e) => e.idType === "SIREN"), "two legal entities answered");
  ok(r.excluded.soleProprietorships === 1 && !JSON.stringify(r).includes("JEANNE MARTIN"), "the sole proprietorship is dropped and counted; its name is nowhere in the answer");
  ok(!JSON.stringify(r).includes("DURAND") && !JSON.stringify(r).includes("dirigeants") && !JSON.stringify(r).includes("1968"), "no director is read into the answer");
  const e = r.entities[0];
  ok(e.id === "552081317" && e.name === "ELECTRICITE DE FRANCE" && e.acronym === "EDF" && e.status === "active" && e.legalForm.code === "5599" && e.legalForm.label, "the entity's register fields");
  ok(e.vatNumber === "FR03552081317" && r.entities[1].vatNumber === frVatFromSiren("552081318"), "VAT: the register's own, else derived from the SIREN");
  ok(e.latestAccounts.year === 2024 && e.latestAccounts.revenueEur === 118690000000, "the latest year of published accounts");
  ok(e.commercialProspectingOptOut === true && r.entities[1].commercialProspectingOptOut === true, "the prospecting opt-out is passed on");
  ok(FR_LICENSE.licenseUrl === "https://www.data.gouv.fr/pages/legal/licences/etalab-2-0" && r.licenseUrl === FR_LICENSE.licenseUrl, "the Licence Ouverte link is the licence's own page on data.gouv.fr");
  ok(r.license === "Licence Ouverte 2.0 (Etalab)" && /insee/.test(r.sourceUrl) && e.dataUpdatedAt === "2026-10-23T17:00:52", "source, licence and the date of the last update (Licence Ouverte's attribution)");
  ok(r.matched === 2 && r.complete === true, "matched counts legal entities only");
}
ok(frVatFromSiren("552081317") === "FR03552081317" && frVatFromSiren("404833048") === "FR83404833048" && frVatFromSiren("12345") === null, "FR VAT key from the SIREN");
{
  // A number search keeps only the exact SIREN (a SIRET is cut to its SIREN).
  reply = () => ({ status: 200, json: { results: [FR_OTHER, FR_COMPANY], total_results: 2 } });
  seen.length = 0;
  const r = await call({ country: "FR", q: "552 081 317 66522" });
  ok(/[?&]q=552081317(&|$)/.test(seen[0].url) && r.entities.length === 1 && r.entities[0].id === "552081317" && r.matched === 1, "a SIRET is searched as its SIREN and only the exact entity is kept");
}
{
  reply = () => ({ status: 200, json: { error: "maintenance" } });
  await rejects(call({ country: "FR", q: "edf" }), 502, "a French answer without its results list is a 502, never an empty result");
}

// ---- Norway ----------------------------------------------------------------------
{
  reply = (u) => (u.host === NO_HOST ? { status: 200, json: { _embedded: { enheter: [NO_ASA, NO_ENK, NO_BANKRUPT] }, page: { size: 10, totalElements: 3, totalPages: 1, number: 0 } } } : null);
  seen.length = 0;
  const r = await call({ country: "NO", q: "equinor" });
  ok(seen.length === 1 && seen[0].host === NO_HOST && /[?&]navn=equinor/.test(seen[0].url) && /[?&]size=10/.test(seen[0].url), "one read of the Norwegian search by name");
  ok(r.entities.length === 2 && r.excluded.soleProprietorships === 1 && !JSON.stringify(r).includes("OLA NORDMANN"), "the ENK is dropped, counted and not named");
  const e = r.entities[0];
  ok(e.id === "923609016" && e.vatNumber === "NO923609016MVA" && e.vatRegistered === true && e.employees === 21182 && e.shareCapital.amount === 5976872600, "the entity's register fields and VAT number");
  ok(r.entities[1].status === "bankrupt" && r.entities[1].vatNumber === null, "bankruptcy read from the register; no VAT number when not VAT-registered");
  ok(r.attribution === NO_ATTRIBUTION && /nlod/.test(r.licenseUrl) && /brreg/.test(r.sourceUrl), "NLOD attribution in the licensor's form, with links to the licence and the source");
  ok(r.changes === NO_CHANGES && /^Legal entities only/.test(r.changes), "beside the attribution, the change made to the data is noted: legal entities only");
}
{
  seen.length = 0;
  reply = () => ({ status: 200, json: { _embedded: { enheter: [NO_ASA] }, page: { totalElements: 1 } } });
  await call({ country: "NO", q: "923 609 016" });
  ok(/[?&]organisasjonsnummer=923609016(&|$)/.test(seen[0].url), "a 9-digit number is looked up as the organization number");
  reply = () => ({ status: 200, json: { page: { size: 10, totalElements: 0, totalPages: 0, number: 0 } } });
  const none = await call({ country: "NO", q: "no such company" });
  ok(none.found === false && none.entities.length === 0 && none.matched === 0 && none.complete === true, "no match: found false, an empty list, complete");
  reply = () => ({ status: 200, json: { message: "error" } });
  await rejects(call({ country: "NO", q: "equinor" }), 502, "a Norwegian answer without its page block is a 502");
  reply = () => ({ status: 429, json: {} });
  await rejects(call({ country: "NO", q: "equinor" }), 503, "the register's rate limit is a retryable 503");
}

// ---- input checks, before any read ------------------------------------------------
{
  seen.length = 0;
  await rejects(call({ country: "DE", q: "x" }), 400, "an unlisted country is a 400");
  await rejects(call({ country: "FR" }), 400, "a missing q is a 400");
  await rejects(call({ country: "FR", q: "x".repeat(201) }), 400, "q over 200 characters is a 400");
  await rejects(call({ country: "FR", q: "x", limit: LIMIT_MAX + 1 }), 400, "a limit over the most is a 400");
  await rejects(call({ country: "FR", q: { toString: 1 } }), 400, "a non-string q is a 400");
  ok(seen.length === 0, "no refused input reached a register");
}

// ---- paced starts ----------------------------------------------------------------
{
  __resetPaceForTest();
  reply = () => ({ status: 200, json: { results: [], total_results: 0 } });
  seen.length = 0;
  await Promise.all([companyRegistry({ country: "FR", q: "a" }), companyRegistry({ country: "FR", q: "b" }), companyRegistry({ country: "FR", q: "c" })]);
  const gaps = seen.slice(1).map((s, i) => s.at - seen[i].at);
  ok(gaps.every((g) => g >= PACE_GAP_MS - 15), `starts on one register are paced ${PACE_GAP_MS} ms apart (gaps ${gaps.join(", ")})`);
  __resetPaceForTest();
  const many = Math.ceil(PACE_MAX_WAIT_MS / PACE_GAP_MS) + 3;
  const outs = await Promise.allSettled(Array.from({ length: many }, (_, i) => companyRegistry({ country: "FR", q: `q${i}` })));
  const busy = outs.filter((o) => o.status === "rejected" && o.reason.statusCode === 503 && o.reason.retryAfter);
  ok(busy.length >= 1 && outs.filter((o) => o.status === "fulfilled").length >= PACE_MAX_WAIT_MS / PACE_GAP_MS, `a read that would wait past ${PACE_MAX_WAIT_MS} ms is a 503 with Retry-After at once (${busy.length} of ${many})`);
}

console.log(`\n${pass} checks passed`);
process.exit(0);
