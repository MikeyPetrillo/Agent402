// The spend statement's public names (src/spend-statement.js): its route,
// document name, summary rail and the wallet-proof headers. Kept apart so a
// page or a policy text that names them never loads the statement's readers,
// which open the sales and refund ledgers at import.
export const SPEND_STATEMENT_PATH = "/api/spend-statement";
export const SPEND_STATEMENT_SLUG = "spend-statement";
export const SPEND_STATEMENT_DOCUMENT = "agent402-spend-statement";
/** The rail a statement's summary receipt names: a statement, not a payment. */
export const SPEND_STATEMENT_RAIL = "spend-statement";
export const STATEMENT_WALLET_HEADER = "X-Agent402-Statement-Wallet";
export const STATEMENT_PROOF_HEADER = "X-Agent402-Statement-Proof";
