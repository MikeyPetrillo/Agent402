// The strict sweep's upstream-refusal rule (scripts/test-non-metered-examples.js),
// on the real route. The rule excuses only an upstream on its list, and the
// list is empty, so a relayed upstream 5xx fails the sweep like our own:
//   - the classifier: with a list that names an upstream, the tool's own
//     "<Label> upstream error (HTTP 5xx)" 502 is a refusal; a 500, a 502 in
//     other words, an upstream 4xx and an unlisted upstream are not; with
//     the shipped (empty) list nothing is;
//   - the caller path: the server booted with the token report summary
//     answering 503 (stubbed at the fetch layer, the chain lane beside it
//     answering clean) answers POST /api/sol-token-safety with exactly the
//     shape the rule reads, and the shipped list does not excuse it; with the
//     summary answering garbage, the tool's own 502 is not that shape at all.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { upstreamRefusalOf, SHARED_IP_LIMITED_UPSTREAMS } from "./test-non-metered-examples.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const PRELOAD = fileURLToPath(new URL("./lib/stub-summary-refusal-fetch.mjs", import.meta.url));
const LISTED = new Set(["RugCheck"]);

ok(SHARED_IP_LIMITED_UPSTREAMS.size === 0, `the shipped list excuses no upstream (${[...SHARED_IP_LIMITED_UPSTREAMS].join(", ") || "empty"})`);
ok(upstreamRefusalOf(502, { error: "RugCheck upstream error (HTTP 503)" }, LISTED)?.upstreamStatus === 503, "a listed upstream's 503 relayed as the tool's 502 is a refusal");
ok(upstreamRefusalOf(502, { error: "RugCheck upstream error (HTTP 503)" }) === null, "the same answer under the shipped list is not");
ok(upstreamRefusalOf(500, { error: "internal" }, LISTED) === null, "our own 500 is not");
ok(upstreamRefusalOf(502, { error: "RugCheck returned non-JSON" }, LISTED) === null, "our own 502 in our words is not");
ok(upstreamRefusalOf(502, { error: "RugCheck upstream error (HTTP 404)" }, LISTED) === null, "an upstream 4xx is not");
ok(upstreamRefusalOf(502, { error: "DexScreener upstream error (HTTP 503)" }, LISTED) === null, "an unlisted upstream is not");

async function callWith(mode) {
  const srv = await bootServer({
    stores: "sweep-refusal",
    args: ["--import", PRELOAD],
    env: { FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", STATE_DATABASE_URL: "", STUB_SUMMARY_MODE: mode, SOLANA_RPC_URL: "", POSTHOG_API_KEY: "", RUGCHECK_TOOLS: "on" },
  });
  const base = srv.url;
  try {
    const res = await fetch(`${base}/api/sol-token-safety`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN" }) });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    await srv.stop();
  }
}

const refused = await callWith("503");
ok(refused.status === 502 && upstreamRefusalOf(refused.status, refused.body, LISTED)?.label === "RugCheck", `the route's answer to an upstream 503 has the shape the rule reads (${refused.status} ${JSON.stringify(refused.body).slice(0, 120)})`);
ok(upstreamRefusalOf(refused.status, refused.body) === null, "and the shipped list does not excuse it, so the sweep fails it");
const ours = await callWith("garbage");
ok(ours.status >= 500 && upstreamRefusalOf(ours.status, ours.body, LISTED) === null, `the route's own 5xx is not that shape under any list (${ours.status} ${JSON.stringify(ours.body).slice(0, 120)})`);

console.log(`\ntest-sweep-upstream-refusal: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
