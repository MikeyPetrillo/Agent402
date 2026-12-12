// A capped map or set that refuses a new key once full ("if (m.size >= MAX)
// return") is reviewed for how a full cap recovers before it ships.
//
// Why: the seller-fault map filled at its cap and never evicted, and its slots
// freed only after a day, so a few cheap fillers held every slot (2.27.3,
// 2.27.5). The fix (eviction of aged-out and lowest-spread sellers, a per-key
// share) is tested in scripts/test-seller-fault-spread.js; this scan holds the
// class: every refuse-when-full site in src/, mcp/ and services/ is named in
// SITES below with how a full cap recovers. A new site fails until its author
// says how a new key gets a slot once the cap is full (eviction, aging, a TTL,
// a restart-only bound that is safe, or a refusal that is the point) and adds
// it here with that sentence. A listed site that is gone fails too, so the
// list never names code that no longer exists. Entries marked BASELINE were
// present when the scan was added and wait for their own review; that set may
// only shrink.
//
//   node scripts/test-capped-maps.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const BASELINE = "BASELINE: present when the scan was added; recovery not yet stated";
/** "file map" -> how a full cap recovers. */
export const SITES = {
  "src/tool-failure-monitor.js sellerFaults": "at the cap a seller with no failure in the spread window, else the lowest-spread seller under the raise mark, gives up its slot; one buyer key holds at most MAX_SELLERS_PER_BUYER sellers (scripts/test-seller-fault-spread.js)",
  "src/x402-index.js submittedSeeds": "a submission slot frees a fixed number of days after its origin's last successful probe (fewer for a seller that settled payments or a quick tunnel), and the full answer says when",
  "src/verify-hint.js queue": BASELINE,
  "src/job-notify.js mails": BASELINE,
  "src/mpp-index.js submittedSeeds": BASELINE,
  "src/form-inbox.js inboxes": BASELINE,
  "src/seller-owner-proof.js inFlight": BASELINE,
  "src/tool-failure-monitor.js tools": BASELINE,
  "src/tool-failure-monitor.js answers": BASELINE,
  "src/tool-failure-monitor.js upstreams": BASELINE,
  "src/tool-failure-monitor.js replays": BASELINE,
  "src/tool-failure-monitor.js fundingRefusals": BASELINE,
  "src/x402-index.js goneRoutes": BASELINE,
  "src/x402-index.js successions": BASELINE,
  "src/x402-index.js removedOrigins": BASELINE,
  "src/unpaid-quote-budget.js settled": BASELINE,
  "src/router-purchases.js rows": BASELINE,
  "src/state-db.js QUERY_STATS": BASELINE,
  "src/returning-wallet.js seenProofs": BASELINE,
  "src/funding-runway.js trail": BASELINE,
  "src/mpp-sessions.js byChannel": BASELINE,
  "src/posthog-observability.js wbaCounts": BASELINE,
  "src/referral-gate.js payers": BASELINE,
  "src/posthog-proxy.js refusedSeen": BASELINE,
  "src/payer-checks.js seen": BASELINE,
  "src/human-checkout.js owedResolving": BASELINE,
  "src/web-bot-auth.js tapPending": BASELINE,
  "src/web-bot-auth.js pending": BASELINE,
  "src/egress-meter.js callers": BASELINE,
  "src/upstream-hard-caps.js byCaller": BASELINE,
  "src/tools/crawl-cursor.js read": BASELINE,
  "services/lightning-wallet/auth.js seen": BASELINE,
};
// The baseline may only shrink: raise this number never, lower it when an entry is reviewed.
const BASELINE_MAX = 30;

/** The refuse-when-full sites in one source text: [{ map, line }]. */
export function cappedSites(text) {
  const out = [];
  const re = /\b([A-Za-z_$][\w$]*)\.size\s*>=\s*[\w$.]+\s*\)?\s*\{?\s*return\b/g;
  for (const m of String(text).matchAll(re)) out.push({ map: m[1], line: text.slice(0, m.index).split("\n").length });
  return out;
}

// Controls: the reader finds the shapes that shipped, and not a bounded push.
ok(cappedSites("if (!m) { if (sellerFaults.size >= MAX_SELLERS) return; m = new Map(); }").map((s) => s.map).join() === "sellerFaults"
  && cappedSites("if (queue.size >= MAX_QUEUED) return null;").length === 1
  && cappedSites("if (a.size >= b.max) { return false; }").length === 1
  && cappedSites("if (slots.size >= 50) return false;").length === 1,
  "control: the scan reads a refuse-when-full site in each written form");
ok(cappedSites("if (m.size >= MAX) m.delete(m.keys().next().value);\nm.set(k, v);").length === 0, "control: an evicting insert is not a refuse-when-full site");

const files = execFileSync("git", ["ls-files", "src", "mcp", "services"], { cwd: ROOT, encoding: "utf8" })
  .split("\n").filter((f) => /\.(m?js)$/.test(f) && !/(^|\/)(generated|node_modules)\//.test(f) && !/(^|\/)test[^/]*\.m?js$/.test(f));
const found = new Map();
for (const f of files) {
  for (const s of cappedSites(readFileSync(join(ROOT, f), "utf8"))) {
    const key = `${f} ${s.map}`;
    if (!found.has(key)) found.set(key, []);
    found.get(key).push(s.line);
  }
}
ok(files.length > 300 && found.size >= 10, `the scan read the source trees (${files.length} files, ${found.size} capped sites)`);
const unlisted = [...found.keys()].filter((k) => !Object.hasOwn(SITES, k));
ok(unlisted.length === 0, `every refuse-when-full map is listed with how a full cap recovers${unlisted.length ? `; new: ${unlisted.map((k) => `${k} (line ${found.get(k).join(", ")})`).join(" | ")}: say how a new key gets a slot once the cap is full, test it, and add the site to SITES` : ""}`);
const gone = Object.keys(SITES).filter((k) => !found.has(k));
ok(gone.length === 0, `every listed site still exists${gone.length ? `; gone: ${gone.join(", ")} (take it off SITES)` : ""}`);
const baseline = Object.values(SITES).filter((v) => v === BASELINE).length;
ok(baseline <= BASELINE_MAX, `the unreviewed baseline only shrinks (${baseline} of at most ${BASELINE_MAX})`);
ok(Object.entries(SITES).every(([, v]) => v === BASELINE || v.length >= 40), "a reviewed site states its recovery in a sentence");

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed (capped maps)`);
process.exit(fail ? 1 : 0);
