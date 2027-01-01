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
// list never names code that no longer exists. Every site present when the
// scan was added was reviewed in the same batch; the MPP submission list and
// the refused-path log were the two that never recovered, and now do.
//
//   node scripts/test-capped-maps.js
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

/** "file map" -> how a full cap recovers. */
export const SITES = {
  "src/seller-ads.js seen": "one ad's opens this hour, one digest per network address and per wider network: every map is cleared at the next hour, so a full one frees within an hour; a full map only leaves an open out of the count and the visitor is still sent on (scripts/test-seller-ads.js)",
  "src/seller-validate.js out": "the hosts one pasted document names, for one answer's wording: the map is made for that answer and dropped with it, and a host past the cap is only left out of the count",
  "src/owner-listing-choice.js hosts": "hosts whose proven owner asked to be listed only: a slot frees when an owner lifts the choice, and a full list answers full (nothing changed) rather than dropping another owner's choice; each entry needs an owner proof for its host",
  "src/router-people-delivery.js kept": "the readings one scan keeps for keys it meets again: the map is made for that scan and dropped when the scan ends, and a key past the cap is read each time as it was before the map existed, so a full map changes no result and the next scan starts empty (scripts/test-router-people-delivery.js)",
  "src/charge-readers.js read": "the rows one payment's readings have told apart: the set lives with that payment's reader, and a full one ends the question (answered as charged), so it is freed with the reader (scripts/test-seller-loss-guard.js)",
  "src/tool-failure-monitor.js sellerFaults": "at the cap a seller with no failure in the spread window, else the lowest-spread seller under the raise mark, gives up its slot; one buyer key holds at most MAX_SELLERS_PER_BUYER sellers (scripts/test-seller-fault-spread.js)",
  "src/x402-index.js submissionWaitlist": "the waiting line for a full submission list: an entry leaves when a freed slot admits it, after three reads that do not verify it, or 60 days after it joined, so places free as slots do; a newcomer turned away while it is full is told to register again later, and one place per domain per network and a few per network keep one party from holding it (scripts/test-index-register.js)",
  "src/verify-hint.js queue": "a batching queue: each entry leaves at its batch's flush within the batch window, and a full queue only reads a balance as unknown, so it is empty again within one window",
  "src/credits-key-watch.js pending": "the networks not yet written, one row a key: every row leaves at the next fold (flushCreditsKeyWatch, each flush period and at drain), which starts an empty map, so a new key gets a row within one period; a full map only leaves a new key's network unrecorded until then, and the call is served as usual (scripts/test-credits-key-watch.js)",
  "src/listing-activity.js pending": "the counts not yet written, one row a seller a day: every flush that stores (each FLUSH_MS, and before each owner view) takes the whole map off and starts an empty one, and a full map asks for that flush itself as it turns a pair away (at most once in FULL_FLUSH_MS), so a new seller gets a row within seconds of a full map and within one flush period otherwise; while the store refuses writes the map stays as it is, and a full map only leaves a new seller's count for that period out, the search or page view itself answered as usual (scripts/test-listing-activity.js)",
  "src/job-notify.js mails": "pending job-done emails: each leaves when it is sent or its ttl passes (sweep before every add); a full table only declines the email and the call runs as usual",
  "src/form-inbox.js inboxes": "the daily sweep deletes inboxes past their retention end, deletion requests and pending ones past PENDING_MS, so created inboxes leave on their own schedule",
  "src/seller-owner-proof.js inFlight": "marker reads in flight: each is deleted when its read ends, and every read is cut at its read timeout, so a full set frees within one timeout",
  "src/tool-failure-monitor.js tools": "keys are this catalog's own slugs, a set far under the cap (bounded key space); buckets inside each age out by prune",
  "src/tool-failure-monitor.js answers": "keys are this catalog's own slugs, a set far under the cap (bounded key space); buckets inside each age out by prune",
  "src/tool-failure-monitor.js upstreams": "keys are names from the registered upstream hosts and the fixed list only, never a caller's host (bounded key space)",
  "src/tool-failure-monitor.js replays": "keys are this catalog's own slugs, a set far under the cap (bounded key space); buckets inside each age out by prune",
  "src/tool-failure-monitor.js fundingRefusals": "keys are one of our own accepted networks and a classified refusal reason (bounded key space)",
  "src/x402-index.js goneRoutes": "a full store only declines to start a new proof clock; marks are cleared by their own expiry and by clearGoneMark, so room returns as marks resolve",
  "src/x402-index.js successions": "each record is verified on both origins and re-verified daily (reverifySuccessions drops one whose marker is gone), and the operator can revoke one",
  "src/x402-index.js removedOrigins": "an operator-only removal list: the full answer names the cap, and the operator frees room by restoring entries (restoreOrigin)",
  "src/unpaid-quote-budget.js settled": "cleared at every hour rollover with the rest of the hour's counts",
  "src/router-purchases.js rows": "keys are origins this server's own router bought from, a set bounded by our own spend caps and far under the cap",
  "src/state-db.js QUERY_STATS": "keys are this code's own SQL statement texts (bounded key space)",
  "src/returning-wallet.js seenProofs": "at the cap, proofs past their expiry are evicted oldest first; every proof expires inside its validity window",
  "src/funding-runway.js trail": "at the cap, wallets whose samples went stale are evicted; keys are this server's own wallets",
  "src/mpp-sessions.js byChannel": "one wallet's open channels: a finalized or expired channel leaves the count, and the refusal names the other offers, so the limit is the point",
  "src/posthog-observability.js wbaCounts": "cleared at every rollup flush, every few minutes",
  "src/referral-gate.js payers": "a per-call set counted against a threshold, not a store: rebuilt on every check",
  "src/posthog-proxy.js refusedSeen": "log dedup for refused library paths: the set starts again each day, so a day filled with made-up paths never silences a later real one (scripts/test-posthog-proxy.js)",
  "src/payer-checks.js seen": "one client's installs for one day: a new day starts a new set, and the outer map evicts its oldest client",
  "src/human-checkout.js owedResolving": "refund reads in flight: each is deleted when its read ends under its timer",
  "src/web-bot-auth.js tapPending": "key fetches in flight: each is deleted in its finally when the fetch ends",
  "src/web-bot-auth.js pending": "directory fetches in flight: each is deleted in its finally when the fetch ends",
  "src/egress-meter.js callers": "a host's call sites, read from this code's own stacks (bounded key space); the whole meter is cleared daily",
  "src/upstream-hard-caps.js byCaller": "one hour's refused-release counts: a new hour starts a new map",
  "src/tools/crawl-cursor.js read": "a single crawl's pages read: the cap ends that crawl's cursor by design, and the next crawl starts empty",
  "src/operator-sign-in-watch.js pending": "observations waiting for the store: every flush takes the whole batch off, and one the store refused is tried again every RETRY_MS, so the map empties at the first write that lands; a use turned away meanwhile is noted at that credential's next use (scripts/test-operator-sign-in-watch.js)",
  "src/seller-free-preview.js entries": "sellers' free preview links, one per listed seller: a full store refuses a new seller and drops no one's link; a place frees when a seller removes its link and when the scheduled pass forgets a link that has not passed for 7 days, one of a seller no longer listed among them (scripts/test-seller-free-preview.js)",
  "src/onramp-session.js used": "used challenge nonces, each only until its challenge expires: a full record evicts the expired ones before it refuses, so it frees within one challenge life (scripts/test-onramp-session.js)",
  "services/lightning-wallet/auth.js seen": "request nonces: expired ones are evicted oldest first before every take, so a full book frees within twice the replay window",
};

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
const thin = Object.entries(SITES).filter(([, v]) => typeof v !== "string" || v.length < 40).map(([k]) => k);
ok(thin.length === 0, `every listed site states its recovery in a sentence${thin.length ? `; missing: ${thin.join(", ")}` : ""}`);

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed (capped maps)`);
process.exit(fail ? 1 : 0);
