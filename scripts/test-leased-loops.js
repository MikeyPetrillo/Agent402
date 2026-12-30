// Every scheduled loop runs under a lease (src/state-db.js leased): while
// another container holds the lease, the tick answers { skipped: "leased" }
// and does nothing. This drives the real wrapped ticks of three stores against
// a Postgres (required under CI) and checks the lease names the modules use.
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
import { srcFiles } from "./lib/src-files.js";
requireTestPg({ label: "test-leased-loops" });
const sdb = await import("../src/state-db.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "leased-"));
const quiet = () => {};
try {
  const { createFollowups } = await import("../src/followups.js");
  let sends = 0;
  const fu = createFollowups({ storePath: join(DIR, "followups.json"), sendEmail: async () => { sends++; return true; }, secret: "s", monitorFor: () => ({ product: "p", label: "l", priceUsd: "$1" }), log: quiet, now: () => Date.now() });
  await fu.ready();
  fu.enqueue({ sessionId: "cs_1", email: "a@x.test", product: "p", kind: "k", label: "l", input: "i" });
  await fu.flush();
  await sdb.leases.acquire("followups-tick", { owner: "other-container", ttlMs: 60_000 });
  const r1 = await fu.tick();
  ok(r1.skipped === "leased" && sends === 0, "followups: the tick is skipped while another container holds its lease");
  await sdb.leases.release("followups-tick", { owner: "other-container" });
  const r2 = await fu.tick();
  ok(r2.skipped !== "leased" && typeof r2.monitor === "number" && (await sdb.leases.holder("followups-tick")) === null, "followups: the tick runs under the lease and releases it");

  const { createFreeAlerts } = await import("../src/free-alerts.js");
  const fa = createFreeAlerts({ storePath: join(DIR, "free-alerts.json"), probes: {}, validators: {}, sendEmail: async () => true, secret: "s", log: quiet });
  await fa.ready();
  await sdb.leases.acquire("free-alerts-tick", { owner: "other-container", ttlMs: 60_000 });
  ok((await fa.tick()).skipped === "leased", "free-alerts: skipped under another holder");
  await sdb.leases.release("free-alerts-tick", { owner: "other-container" });
  ok((await fa.tick()).skipped !== "leased", "free-alerts: runs once the lease is free");

  // Every loop the volume made single-writer names a lease (source check, so
  // a loop added later without one fails here).
  const expect = {
    "src/tweet-queue.js": "tweet-queue-tick", "src/mpp-reconcile.js": "mpp-reconcile-run",
    "src/leaderboard.js": "leaderboard-refresh", "src/mpp-leaderboard.js": "mpp-leaderboard-refresh", "src/solana-leaderboard.js": "solana-leaderboard-refresh",
    "src/mpp-index.js": "mpp-index-crawl", "src/x402-index.js": "x402-index-crawl", "src/revenue-ledger.js": "revenue-ledger-tick",
    "src/backup.js": "backup-nightly", "src/monitor-scheduler.js": "monitor-scheduler",
    "src/mpp-subscriptions.js": "mpp-subscription-ended-sweep",
    "src/human-checkout.js": "human-checkout-refund-readback",
    "src/stripe-unconfirmed-readback.js": "stripe-unconfirmed-readback",
  };
  for (const [file, name] of Object.entries(expect)) {
    const src = readFileSync(new URL("../" + file, import.meta.url), "utf8");
    ok(src.includes(`"${name}"`), `${file} names its lease ${name}`);
  }
  // That the server starts the owed card refund read-back is checked offline,
  // in scripts/test-human-checkout.js, so a run without Postgres checks it too.
  // Fail-open (running without the lease when the database cannot answer) is
  // opt-in, and only loops whose effects stay inside our own state take it:
  // a loop that mails, posts, charges or reports never does.
  const failOpenOk = new Set(["x402-index-crawl", "x402-index-discovery", "mpp-index-crawl", "mpp-index-discover-registry", "mpp-index-discover-scan",
    "leaderboard-refresh", "solana-leaderboard-refresh", "mpp-leaderboard-refresh", "mpp-reconcile-run", "backup-nightly", "revenue-ledger-tick",
    // Reads the published sanctions list into our own store; a second container
    // refreshing it at the same time only downloads the same public file twice.
    "sanctions-screen-refresh",
    // Deletes request-board rows that have ended, in our own store, inside one
    // store change; a second container sweeping at the same time finds the
    // same rows already gone. It mails, posts, charges and reports nothing.
    "request-board-sweep",
    // Pre-reads end-of-day bars into the cache under its own daily call ceiling;
    // a second container warming at the same time reads the same bars twice.
    "databento-quote-warmer",
    // Reads the settlement signers' gas balances into our own alarm store; a
    // second container reading at the same time reads the same balances twice.
    "facilitator-gas-${network}",
    // The same for the Solana fee payers' SOL balances: read into the alarm
    // store only, so a second container reads the same balances twice.
    "facilitator-gas-${SVM_SPLIT_NETWORK}",
    // The shared live rail scan; without the lease each container scans for
    // itself, which is how every container worked before the scan was shared.
    "revenue-snapshot-refresh"]);
  const { readdirSync } = await import("node:fs");
  const leasedCall = /\b(?:leased|withLease)\(\s*([`"][^`"]+[`"])\s*,\s*\{([^}]*)\}/g;
  let sites = 0;
  const files = [...srcFiles().filter((x) => x.endsWith(".js") && x !== "state-db.js"),
    ...readdirSync(new URL("../src/tools/", import.meta.url)).filter((x) => x.endsWith(".js")).map((x) => `tools/${x}`)];
  for (const f of files) {
    const src = readFileSync(new URL("../src/" + f, import.meta.url), "utf8");
    for (const m of src.matchAll(leasedCall)) {
      sites++;
      const name = m[1].slice(1, -1).replace(/\$\{[^}]*$/, "");
      const opens = /failOpen:\s*true/.test(m[2]);
      if (opens !== failOpenOk.has(name)) ok(false, `src/${f}: lease ${name} ${opens ? "fails open but is not an internal-only loop" : "is internal-only and should fail open"}`);
    }
  }
  ok(sites >= 16, `every leased loop's fail-open choice matches its kind (${sites} call sites)`);
  ok(/leased\("followups-tick", \{ ttlMs: \d+, log: log \}/.test(readFileSync(new URL("../src/followups.js", import.meta.url), "utf8")), "followups (mail) keeps the safe default");

  // The helper itself without a database runs the function.
  const r = await sdb.withLease("any", { ttlMs: 1000 }, async () => 1);
  ok(r.ran && r.result === 1, "withLease with a database acquires and runs");
} finally {
  await sdb.__dropStateSchema();
  await sdb.closeStateDb();
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
