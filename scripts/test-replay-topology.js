#!/usr/bin/env node
// When the shared replay claim is required (src/replay-topology.js): more
// than one replica configured, inside the deploy overlap window, draining,
// a long-running route, or a route whose run costs something real upstream
// (src/upstream-cost-class.js, read from the tool's own definition). Otherwise one container's per-process claim is
// the guarantee and a shared-store outage does not stop sales. The window is
// counted from the listen mark when the server makes one, else from import.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { mayHaveSiblings, sharedClaimRequired, deployOverlapMs, markListening, windowStartedAt } from "../src/replay-topology.js";
import { serverSource } from "./lib/server-source.js";
import { upstreamCostReasons, hasUpstreamCostPerCall } from "../src/upstream-cost-class.js";
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const t0 = 1_000_000_000_000;
const one = { RATE_LIMIT_REPLICAS: "1" };
const two = { RATE_LIMIT_REPLICAS: "2" };
ok(deployOverlapMs({}) === 120_000 && deployOverlapMs({ DEPLOY_OVERLAP_SECONDS: "30" }) === 30_000, "the overlap window defaults to 120 s and reads DEPLOY_OVERLAP_SECONDS");
ok(mayHaveSiblings({ env: one, startedAt: t0, now: t0 + 60_000 }) === true, "one replica, 60 s after boot (a deploy's old container may still serve): siblings possible");
ok(mayHaveSiblings({ env: one, startedAt: t0, now: t0 + 121_000 }) === false, "one replica past the window: alone");
ok(mayHaveSiblings({ env: two, startedAt: t0, now: t0 + 3_600_000 }) === true, "two replicas configured: siblings always possible");
ok(mayHaveSiblings({ env: { STATE_DB_REPLICAS: "3", RATE_LIMIT_REPLICAS: "1" }, startedAt: t0, now: t0 + 3_600_000 }) === true, "STATE_DB_REPLICAS wins over RATE_LIMIT_REPLICAS, as for leases");
ok(mayHaveSiblings({ env: one, startedAt: t0, now: t0 + 3_600_000, draining: true }) === true, "draining (the replacement is live): siblings");
ok(sharedClaimRequired({ longRunning: true, env: one, startedAt: t0, now: t0 + 3_600_000 }) === true, "a long-running route always requires the shared claim");
ok(sharedClaimRequired({ env: one, startedAt: t0, now: t0 + 3_600_000 }) === false, "a fast route on a lone container past its window does not");
ok(sharedClaimRequired({ env: two, startedAt: t0, now: t0 + 3_600_000 }) === true, "a fast route with two replicas configured requires the shared claim");
ok(sharedClaimRequired({ env: one, startedAt: t0, now: t0 + 60_000 }) === true, "a fast route on a lone container inside its window requires the shared claim");
ok(sharedClaimRequired({ env: one, startedAt: t0, now: t0 + 3_600_000, draining: true }) === true, "a fast route on a draining container requires the shared claim");

ok(sharedClaimRequired({ costly: true, env: one, startedAt: t0, now: t0 + 3_600_000 }) === true, "a route with a real upstream cost per call always requires the shared claim");
ok(sharedClaimRequired({ costly: false, env: one, startedAt: t0, now: t0 + 3_600_000 }) === false, "control: without the mark a fast route on a lone container past its window does not");

// The cost class is read from each tool's own definition.
{
  const r = (def, o) => upstreamCostReasons(def, o).join(",");
  ok(r({ slug: "a" }) === "" && hasUpstreamCostPerCall({ slug: "a", upstreamHosts: ["example.org"] }) === false, "a tool with no mark, or only a public source it reads, is not in the class");
  ok(r({ slug: "a", modelBacked: true }) === "model" && r({ slug: "a" }, { modelBacked: true }) === "model" && r({ slug: "a", modelBacked: true }, { modelBacked: false }) === "", "model-backed: the definition's mark, or the catalog's derived answer when the caller passes it");
  ok(r({ slug: "a", spendsOwnWallet: true }) === "own-wallet,outside-seller" && r({ slug: "attest", spendsOwnWallet: true }) === "own-wallet", "a tool that spends our wallet is in the class, whether it pays a seller or network gas");
  ok(r({ slug: "a", paysThirdPartySeller: true }) === "outside-seller", "a tool that buys its answer from an outside seller is in the class");
  ok(r({ slug: "a", quote: () => 1 }) === "metered" && r({ slug: "a", tierQuote: () => 1 }) === "metered" && r({ slug: "a", quote: "x" }) === "", "a tool priced per request by its own quote is in the class");
  ok(r(null) === "" && r("x") === "", "anything that is not a definition is not in the class");
  // Real definitions, from their kits.
  const { ATTEST_TOOLS } = await import("../src/tools/attest-kit.js");
  const { LLM_GATEWAY_TOOLS } = await import("../src/tools/llm-gateway-kit.js");
  ok(ATTEST_TOOLS.length > 0 && ATTEST_TOOLS.every((t) => r(t) === "own-wallet"), "the attestation tool (network gas from our wallet) is in the class");
  const metered = LLM_GATEWAY_TOOLS.filter((t) => typeof t.quote === "function");
  ok(metered.length > 0 && metered.every((t) => upstreamCostReasons(t).includes("metered")), `the gateway's quoted tiers are in the class (${metered.length})`);
}

// Every gate that takes the replay claim passes the route's cost class.
{
  const src = serverSource();
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  ok(/const costsPerCall = \(def\) => !!def && hasUpstreamCostPerCall\(def, \{ modelBacked: isModelBacked\(def\) \}\);/.test(src), "src/server.js derives the class from the definition and the catalog's model-backed set");
  const x402 = src.match(/sharedClaimRequired\(\{[^}]*\}\)/g) || [];
  ok(x402.length === 2 && x402.every((c) => /costly: costsPerCall\(/.test(c)), `the x402 dispatcher and the referral gate pass the class (${x402.length} call sites)`);
  ok((src.match(/sharedClaim: costsPerCall\(def\)/g) || []).length === 2, "the Tempo and card gates' route items carry it");
  const tempo = read("mpp-tempo.js").match(/sharedClaimRequired\(\{[^}]*\}\)/g) || [];
  const card = read("mpp-stripe.js").match(/sharedClaimRequired\(\{[^}]*\}\)/g) || [];
  ok(tempo.length === 3 && tempo.every((c) => /costly: binding\.sharedClaim === true/.test(c)), `every Tempo claim reads it from the credential's binding (${tempo.length})`);
  ok(card.length === 1 && card.every((c) => /costly: binding\.sharedClaim === true/.test(c)), "the card gate's claim reads it from the binding");
  ok(/sharedClaim: item\.sharedClaim === true/.test(read("mpp-tempo.js")) && /sharedClaim: item\.sharedClaim === true/.test(read("mpp-stripe.js")), "and both bindings copy it from the route item");
  ok(/POW_FAIL_CLOSED_SLUGS\.add\(def\.slug\)/.test(src) && /claimSolution\(solution, slug, \{ failClosed: POW_FAIL_CLOSED_SLUGS\.has\(slug\) \}\)/.test(src), "the proof-of-work gate refuses a free tool of the class when the shared table does not answer");
}

// The window is counted from listen when the server marks it: a boot that
// spent 100 s loading stores before listen is still inside its window 30 s
// after listen (130 s after import), and leaves it 120 s after listen.
{
  const imported = windowStartedAt();
  ok(Number.isFinite(imported) && imported > 0 && Math.abs(Date.now() - imported) < 60_000, "before any mark the window starts at import time");
  const listen = t0 + 100_000;
  ok(markListening(listen) === listen && windowStartedAt() === listen, "markListening anchors the window at the listen time and returns it");
  ok(mayHaveSiblings({ env: one, now: listen + 30_000 }) === true, "30 s after listen (130 s after a slow import) siblings are still possible");
  ok(mayHaveSiblings({ env: one, now: listen + 120_000 }) === false, "120 s after listen the lone container is alone");
  ok(sharedClaimRequired({ env: one, now: listen + 119_000 }) === true && sharedClaimRequired({ env: one, now: listen + 120_000 }) === false, "sharedClaimRequired reads the same anchor");
  ok(mayHaveSiblings({ env: one, now: listen + 30_000, startedAt: t0 }) === false, "an explicit startedAt still wins over the mark");
}

// The server makes the mark from its listen callback (the caller path: a
// module that exports markListening and a server that never calls it would
// still count from import).
{
  const src = serverSource();
  const cb = /app\.listen\(PORT, \(\w*\) => \{([\s\S]*?)\n\}\);/.exec(src);
  ok(!!cb && /markListening\(listenedAt\)/.test(cb[1]), "src/server.js calls markListening(listenedAt) inside its app.listen callback");
  ok(/import \{[^}]*\bmarkListening\b[^}]*\} from "\.\/replay-topology\.js"/.test(src), "src/server.js imports markListening from replay-topology.js");
}
console.log(`\ntest-replay-topology: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
