// The legal entity that operates the service, in one place. Every page that
// names the contracting party, the copyright agent's principal or the owner of
// the marks reads these values, so a correction to the registered spelling is
// one edit here (scripts/test-legal-entity-name.js fails on any other casing
// of the name in the repository's public text). Files that cannot import a
// module (LICENSE, NOTICE, package.json, markdown) carry the same spelling and
// are read by the same test.
//
// The company's North Carolina legal name is Havok Holdings LLC; its previous
// legal name, kept beside it so a reader holding an older record (a license,
// a registration, an invoice) knows it is the same company, is CardHavok LLC.
export const LEGAL_ENTITY_NAME = "Havok Holdings LLC";
export const FORMER_LEGAL_NAME = "CardHavok LLC";
// The name the company trades under: the legal name itself.
export const TRADE_NAME = LEGAL_ENTITY_NAME;
export const LEGAL_ENTITY_SENTENCE = `${LEGAL_ENTITY_NAME} (formerly ${FORMER_LEGAL_NAME})`;
