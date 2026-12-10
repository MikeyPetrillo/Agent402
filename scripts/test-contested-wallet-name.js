// A board row is named after the host our crawl verified for its wallet (an
// origin whose own 402 names the wallet). Any seller can name another's wallet
// in its own 402, so a wallet verified under more than one registrable domain
// is contested: it is served as its wallet, with no host, homepage or visible
// origin, on every serveSellerRow reader (boards, sellers.list, the market
// pulse, the HTML pages) and in the stdio copy alike. Several hosts of one
// domain name the row by that domain, with no homepage.
//   node scripts/test-contested-wallet-name.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import * as src from "../src/listing-text.js";
import * as pkg from "../mcp/listing-text.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const W = "0x" + "e1".repeat(20);
const row = (verifiedOrigins, extra = {}) => ({ wallet: W, name: "Rival Weather", homepage: "https://rival-seller.com", origins: ["https://rival-seller.com"], verifiedOrigins, totalUsd: 50, ...extra });
for (const [label, lib] of [["server", src], ["stdio copy", pkg]]) {
  const alone = lib.serveSellerRow(row(["https://rival-seller.com"]));
  ok(alone.name === "rival-seller.com" && alone.homepage === "https://rival-seller.com", `${label}: control: one verified origin names the row (${alone.name})`);
  const taken = lib.serveSellerRow(row(["https://aaa-impostor.example", "https://rival-seller.com"]));
  ok(taken.name === W && taken.homepage === null && JSON.stringify(taken.origins) === "[]" && taken.totalUsd === 50 && taken.sellerProvided?.name === "Rival Weather",
    `${label}: a wallet verified under two domains is served as its wallet, no host or homepage (${JSON.stringify({ name: taken.name, homepage: taken.homepage, origins: taken.origins })})`);
  ok(!JSON.stringify({ ...taken, sellerProvided: null, verifiedOrigins: null }).includes("impostor"), `${label}: the second claimant's host reaches no visible field`);
  const twoHosts = lib.serveSellerRow(row(["https://api.rival-seller.com", "https://www.rival-seller.com"]));
  ok(twoHosts.name === "rival-seller.com" && twoHosts.homepage === null, `${label}: hosts of one domain name the row by the domain, with no homepage (${twoHosts.name})`);
  const shared = lib.serveSellerRow(row(["https://rival.workers.dev", "https://impostor.workers.dev"]));
  ok(shared.name === "workers.dev" && shared.homepage === null && !JSON.stringify({ ...shared, sellerProvided: null, verifiedOrigins: null }).includes("impostor"), `${label}: two tenants of a shared host credit neither (${shared.name})`);
  const uk = lib.serveSellerRow(row(["https://a.rival.co.uk", "https://b.other.co.uk"]));
  ok(uk.name === W, `${label}: a country's second level is not one domain (${uk.name})`);
  ok(JSON.stringify(lib.serveSellerRow(taken)) === JSON.stringify(taken), `${label}: a served contested row comes back the same`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
