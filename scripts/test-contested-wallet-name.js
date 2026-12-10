// A board row is named by its wallet. An origin is tied to a wallet when its
// own manifest or 402 names the wallet, which any seller can write for
// another's: so no origin, verified, crawled or listed, one or several, names
// or links an outside row. The row is served with no host, homepage or visible
// origin, on every serveSellerRow reader (boards, sellers.list, the market
// pulse, the HTML pages) and in the stdio copy alike; the origins ride in the
// envelope.
//   node scripts/test-contested-wallet-name.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import * as src from "../src/listing-text.js";
import * as pkg from "../mcp/listing-text.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const W = "0x" + "e1".repeat(20);
const row = (verifiedOrigins, extra = {}) => ({ wallet: W, name: "Rival Weather", homepage: "https://rival-seller.com", origins: ["https://rival-seller.com"], verifiedOrigins, totalUsd: 50, ...extra });
const visible = (r) => JSON.stringify({ ...r, sellerProvided: null });
for (const [label, lib] of [["server", src], ["stdio copy", pkg]]) {
  const cases = [
    ["the only origin naming the wallet is an impostor's", ["https://impostor.example"]],
    ["one verified origin", ["https://rival-seller.com"]],
    ["two domains", ["https://aaa-impostor.example", "https://rival-seller.com"]],
    ["hosts of one domain", ["https://api.rival-seller.com", "https://www.rival-seller.com"]],
    ["two tenants of a shared host", ["https://rival.workers.dev", "https://impostor.workers.dev"]],
    ["a crawled origin", undefined, { origin: "https://impostor.example" }],
  ];
  for (const [what, verified, extra] of cases) {
    const r = lib.serveSellerRow(row(verified, extra));
    ok(r.name === W && r.homepage === null && JSON.stringify(r.origins) === "[]" && !("verifiedOrigins" in r) && r.totalUsd === 50 && r.sellerProvided?.name === "Rival Weather"
      && !/impostor|rival-seller|workers\.dev/.test(visible(r)) && (r.sellerProvided.origins || []).length >= 1,
      `${label}: ${what}: the row is served as its wallet, no host, homepage or origin visible; the origins ride in the envelope (${visible(r)})`);
    ok(JSON.stringify(lib.serveSellerRow(r)) === JSON.stringify(r), `${label}: ${what}: a served row comes back the same`);
  }
  // Control: our own row is named by us, not by its wallet.
  ok(lib.serveSellerRow(row(["https://impostor.example"], { self: true })).name === lib.SELF_ROW_NAME, `${label}: control: our own row is named by us`);
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
