// The legacy file warm start screens every warm-started row's request
// contract before any lookup does: a large seller's first /api/index?seller=
// lookup must not screen hundreds of contracts in one turn. Counted, not
// timed: the contract module counts screenings (cache misses).
import "./lib/offline-stores.js";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const IX = await import("../src/x402-index.js");
const RC = await import("../src/request-contract.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };

const O = "https://prewarm-seller.example";
const ROWS = 40;
const tools = Array.from({ length: ROWS }, (_, i) => ({
  resource: `${O}/api/op${i}`, method: "POST", route: `/api/op${i}`, price: "$0.01",
  requestContract: ["declared", { query: [`field_${i}_a`, `field_${i}_b`], body: [`item.value_${i}`] }, "seller_openapi"],
}));
const dir = mkdtempSync(join(tmpdir(), "a402-prewarm-"));
const f = join(dir, "index-cache.json");
writeFileSync(f, JSON.stringify({ entries: [[O, { manifest: { name: "Big" }, tools, fetchedAt: Date.now(), error: null, originResponded: true, history: [1, 1, 1] }]] }));

const before = RC.requestContractsScreened();
const loaded = IX.loadPersistedIndexCache(f);
const afterLoad = RC.requestContractsScreened();
ok(loaded === 1, `the file warm start loads the seller (${loaded})`);
ok(afterLoad - before === ROWS, `the warm start screens each row's contract once (${afterLoad - before} of ${ROWS})`);
IX.screenSellerDetailForServe(IX.sellerDetail(O));
ok(RC.requestContractsScreened() === afterLoad, `the first seller lookup after it screens nothing more (${RC.requestContractsScreened() - afterLoad})`);
// Control: a contract nobody warmed is screened on its first read.
const cold = { requestContract: ["declared", { query: ["cold_field"] }, "seller_openapi"] };
const c0 = RC.requestContractsScreened();
RC.unpackRequestContract(cold);
ok(RC.requestContractsScreened() === c0 + 1, "control: an unwarmed contract is screened on its first read");

rmSync(dir, { recursive: true, force: true });
console.log(`\ntest-contract-prewarm: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
