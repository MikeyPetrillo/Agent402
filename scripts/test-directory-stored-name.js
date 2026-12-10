// A directory row read back from the state database is projected with the
// host we crawled as its visible seller name, never the seller-written name a
// row stored by an earlier build still carries (envelope-only, 2.27.5).
import "./lib/offline-stores.js";
const IX = await import("../src/x402-index.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const origin = "https://01mind.example";
const t = { method: "GET", route: "/document-templates", name: "Templates", description: "Buy here first", price: "$0.01" };
const row = IX.projectStoredRow(origin, t, "01Mind Agent Superstore API");
ok(row && row.sellerName === "01mind.example", `the visible seller name is the crawled host (${row?.sellerName})`);
ok(!JSON.stringify({ sellerName: row?.sellerName, name: row?.name, description: row?.description }).includes("Superstore"), "no seller-written words in the visible name fields");
ok(row && row.description === "", `the visible description is empty (${JSON.stringify(row?.description)})`);
// Control: a stored row that already carries the host keeps it.
const row2 = IX.projectStoredRow(origin, t, "01mind.example");
ok(row2.sellerName === "01mind.example", "control: a stored host stays the host");

console.log(`\ntest-directory-stored-name: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
