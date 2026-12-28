#!/usr/bin/env node
// The bring-your-own-key test fixture (src/tools/upstream-key-fixture-kit.js,
// src/upstream-key.js) is never served in production, and no served tool
// takes a buyer's key.
//
// Two boots of this tree, each with UPSTREAM_KEY=on and the fixture seams set:
//   - NODE_ENV=production: the fixture route answers 404, the catalog
//     (/api/pricing) and /openapi.json list no fixture and no route that takes
//     X-Agent402-Upstream-Key, and github-repo (the tool that took a GitHub
//     token) takes none;
//   - the CONTROL, NODE_ENV=test: the same seams mount the fixture, the
//     catalog lists it and /openapi.json gives it the header, so the first
//     boot's absences are the seam being refused, not a route that never
//     existed.
// Offline: a paid boot on the paid-wires rig's stubs (a free-mode boot is never
// production, src/production-env.js), no upstream read.
//
//   node scripts/test-upstream-key-fixture-off.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { bootPaidWires } from "./lib/paid-wires-rig.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const SLUG = "key-fixture";
const HEADER = "X-Agent402-Upstream-Key";

async function read(nodeEnv) {
  const srv = await bootPaidWires({ label: `byok-fixture-${nodeEnv}`, env: {
    NODE_ENV: nodeEnv, UPSTREAM_KEY: "on", UPSTREAM_KEY_TEST_FIXTURE: "1", UPSTREAM_KEY_FIXTURE_OWN_KEY: "fxk_" + "o".repeat(36),
    RAILWAY_ENVIRONMENT_NAME: "", RAILWAY_ENVIRONMENT: "", TWEET_QUEUE: "", POW_ALLOW_EPHEMERAL: "true",
  } });
  try {
    const route = await fetch(`${srv.url}/api/${SLUG}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ item: "alpha" }) });
    await route.text();
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const api = await (await fetch(`${srv.url}/openapi-full.json`)).json();
    const keyed = Object.entries(api.paths || {}).filter(([, ops]) => Object.values(ops || {}).some((op) => (op?.parameters || []).some((p) => p?.in === "header" && p?.name === HEADER))).map(([p]) => p);
    const row = (slug) => (pricing.endpoints || []).find((e) => e.slug === slug);
    return { status: route.status, listed: !!row(SLUG), github: row("github-repo"), keyed, count: (pricing.endpoints || []).length };
  } finally { await srv.stop(); }
}

const prod = await read("production");
ok(prod.count > 400, `the production boot serves the catalog (${prod.count} endpoints)`);
ok(prod.status === 404 || prod.status === 410, `production: the fixture route answers ${prod.status}`);
ok(!prod.listed, "production: the catalog lists no fixture");
ok(prod.keyed.length === 0, `production: no route takes ${HEADER} (${prod.keyed.join(", ") || "none"})`);
ok(prod.github && !/Bring your own|own-key price|Upstream-Key/i.test(prod.github.description || ""), "production: github-repo is listed and offers no own key");

const test = await read("test");
ok(test.status !== 404 && test.listed, `CONTROL: outside production the same seams mount the fixture (${test.status})`);
ok(test.keyed.length === 1 && test.keyed[0] === `/api/${SLUG}`, `CONTROL: and only the fixture takes ${HEADER} (${test.keyed.join(", ")})`);

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
