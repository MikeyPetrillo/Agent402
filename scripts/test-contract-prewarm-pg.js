// The state database's two fold paths screen each folded row's request
// contracts before any lookup does, as the file warm starts do
// (scripts/test-contract-prewarm.js): the boot's paged warm start and the
// pull of rows another container wrote (pullIndexChanges). A large seller's
// first /api/index?seller= lookup must not screen its contracts in one turn.
// Counted, not timed: the contract module counts screenings (cache misses).
// A fold path that drops its prewarm call fails its own line here.
//   STATE_DATABASE_URL=postgres://... node scripts/test-contract-prewarm-pg.js
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";

requireTestPg({ label: "test-contract-prewarm-pg" });
process.env.X402_INDEX_CRAWL = "off";
const DIR = mkdtempSync(join(tmpdir(), "contract-prewarm-pg-"));
process.env.INDEX_CACHE_FILE = join(DIR, "absent", "x402-index-cache.json");
process.env.REMOVED_ORIGINS_FILE = join(DIR, "removed-origins.json");

const sdb = await import("../src/state-db.js");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const ROWS = 40;
const seller = (origin, tag, at) => [origin, {
  manifest: { name: tag, x402Version: 2, network: "base" }, fetchedAt: at, error: null, source: "crawl", history: [{ at: 1, ok: true }], paywall: null, discoveryPath: "/.well-known/x402",
  tools: Array.from({ length: ROWS }, (_, i) => ({
    resource: `${origin}/api/op${i}`, route: `/api/op${i}`, method: "POST", name: `op ${i}`, price: "$0.01", network: "eip155:8453",
    payTo: "0x" + "ab".repeat(20), asset: "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
    requestContract: ["declared", { query: [`${tag}_${i}_a`], body: [`${tag}.value_${i}`] }, "seller_openapi"],
  })),
}];

try {
  const idx = await import("../src/x402-index.js");
  const RC = await import("../src/request-contract.js");

  // The boot's warm start from the table.
  const A = "https://prewarm-warm.example";
  const AT = Date.now();
  ok(await idx.__testPersistToStateDb([seller(A, "warm", AT)]) === true, "the seller row is stored");
  idx._cacheForTests().clear();
  const b0 = RC.requestContractsScreened();
  const n = await idx.warmStartIndexFromStateDb();
  const b1 = RC.requestContractsScreened();
  ok(n === 1 && b1 - b0 === ROWS, `the state database warm start screens each row's contract once (${b1 - b0} of ${ROWS}, ${n} loaded)`);
  idx.screenSellerDetailForServe(idx.sellerDetail(A));
  ok(RC.requestContractsScreened() === b1, `the first lookup after it screens nothing more (${RC.requestContractsScreened() - b1})`);

  // A row another container wrote, folded in by the pull.
  const B = "https://prewarm-pull.example";
  ok(await idx.__testPersistToStateDb([seller(A, "warm", AT), seller(B, "pull", AT + 1)]) === true, "a second seller row is stored, as a peer's write");
  idx._cacheForTests().delete(B);
  const p0 = RC.requestContractsScreened();
  const folded = await idx.pullIndexChanges();
  const p1 = RC.requestContractsScreened();
  ok(folded === 1 && idx._cacheForTests().has(B), `the pull folds the peer's row alone (${folded} folded)`);
  ok(p1 - p0 === ROWS, `the pull screens each folded row's contract once (${p1 - p0} of ${ROWS})`);
  idx.screenSellerDetailForServe(idx.sellerDetail(B));
  ok(RC.requestContractsScreened() === p1, `the first lookup after the pull screens nothing more (${RC.requestContractsScreened() - p1})`);
} catch (e) {
  fail++; console.error("FAIL - threw:", e?.stack || e);
} finally {
  await sdb.__dropStateSchema().catch(() => {});
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\ntest-contract-prewarm-pg: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
