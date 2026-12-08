// The business's public contact points, by role: the help address for
// support, billing, legal and abuse, the security address for vulnerability
// reports, the company mailbox for partnerships. Its own module, imported by
// src/company.js (which re-exports it) and by modules that src/company.js
// itself reaches, so the addresses are typed once.
export const COMPANY_MAILBOXES = Object.freeze({ operator: "help@agent402.tools", security: "security@agent402.tools", company: "hello@havok.holdings" });
