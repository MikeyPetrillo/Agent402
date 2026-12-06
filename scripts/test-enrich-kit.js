// scripts/test-enrich-kit.js
// Offline tests for src/tools/enrich-kit.js. No network required.
//
// Pattern matches scripts/test-contract-kit.js:
//   • Catalog envelope + input validation always run (deterministic).
//   • Live upstream calls (GLEIF, Wikidata, Software Heritage, favicon fetch)
//     are opt-in via ENRICH_LIVE_TEST=1.

import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { ENRICH_TOOLS } from "../src/tools/enrich-kit.js";
import { WALLET_ONLY_SLUGS } from "../src/pow.js";

const h = (slug) => ENRICH_TOOLS.find((t) => t.slug === slug).handler;
let fail = 0, pass = 0, liveOk = 0, liveErr = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };

// ----------------------------------------------------------------------------
// Catalog envelope
// ----------------------------------------------------------------------------
ok(ENRICH_TOOLS.length === 5, `5 tools exported (got ${ENRICH_TOOLS.length})`);
ok(!ENRICH_TOOLS.some((t) => t.slug === "gravatar-check"), "gravatar-check is retired (src/retired-tools.js), not served");
const SPEC = {
  "lei-lookup": { price: "$0.002", category: "data" },
  "wikidata-entity": { price: "$0.005", category: "data" },
  "name-records": { price: "$0.005", category: "data" },
  "github-repo": { price: "$0.005", category: "data" },
  "favicon-grab": { price: "$0.001", category: "web" },
};
for (const t of ENRICH_TOOLS) {
  const spec = SPEC[t.slug];
  ok(!!spec, `${t.slug}: is a shortlist slug`);
  if (!spec) continue;
  ok(t.route === `POST /api/${t.slug}`, `${t.slug}: POST /api/${t.slug} route`);
  ok(t.price === spec.price, `${t.slug}: priced ${spec.price} (got ${t.price})`);
  ok(t.category === spec.category, `${t.slug}: category=${spec.category} (got ${t.category})`);
  ok(typeof t.handler === "function", `${t.slug}: has handler`);
  const d = t.discovery;
  ok(d && d.input && d.inputSchema && d.output?.example, `${t.slug}: full discovery envelope`);
  // All five reach the network — they must be wallet-only (PoW can't farm egress).
  ok(WALLET_ONLY_SLUGS.has(t.slug), `${t.slug}: in WALLET_ONLY_SLUGS`);
}

// ----------------------------------------------------------------------------
async function throws(promise, status, label) {
  try { await promise; fail++; console.error(`ASSERT FAIL - ${label} (did not throw)`); }
  catch (e) {
    if (e.statusCode === status) { pass++; console.log(`ok - ${label} → ${status}`); }
    else { fail++; console.error(`ASSERT FAIL - ${label}: expected ${status}, got ${e.statusCode} (${e.message})`); }
  }
}

// ----------------------------------------------------------------------------
// Input validation — deterministic, no network
// ----------------------------------------------------------------------------
// lei-lookup
await throws(h("lei-lookup")({}), 400, "lei-lookup: neither lei nor name");
await throws(h("lei-lookup")({ lei: "short" }), 400, "lei-lookup: malformed LEI");
await throws(h("lei-lookup")({ lei: "HWUPKR0MPOU8FGXBT39!" }), 400, "lei-lookup: non-alphanumeric LEI");
await throws(h("lei-lookup")({ name: "x".repeat(201) }), 400, "lei-lookup: name over 200 chars");

// wikidata-entity
await throws(h("wikidata-entity")({}), 400, "wikidata-entity: neither id nor name");
await throws(h("wikidata-entity")({ id: "P31" }), 400, "wikidata-entity: property id rejected");
await throws(h("wikidata-entity")({ id: "Q" }), 400, "wikidata-entity: bare Q rejected");
await throws(h("wikidata-entity")({ id: "Q12345678901" }), 400, "wikidata-entity: overlong id rejected");
await throws(h("wikidata-entity")({ name: "x".repeat(201) }), 400, "wikidata-entity: name over 200 chars");


// github-repo
await throws(h("github-repo")({}), 400, "github-repo: missing owner+repo");
await throws(h("github-repo")({ owner: "MikeyPetrillo" }), 400, "github-repo: missing repo");
await throws(h("github-repo")({ owner: "a/b", repo: "Agent402" }), 400, "github-repo: slash in owner rejected");
await throws(h("github-repo")({ owner: "MikeyPetrillo", repo: "x?y" }), 400, "github-repo: bad repo charset rejected");
await throws(h("github-repo")({ owner: "..%2f..", repo: "x" }), 400, "github-repo: traversal-shaped owner rejected");
// Path traversal: owner ".." would URL-normalize /repos/../user into an
// arbitrary single-segment GitHub API endpoint — must 400 at validation.
await throws(h("github-repo")({ owner: "..", repo: "user" }), 400, "github-repo: owner '..' traversal rejected");
await throws(h("github-repo")({ owner: ".", repo: "x" }), 400, "github-repo: owner '.' rejected");
await throws(h("github-repo")({ owner: "dotted.owner", repo: "x" }), 400, "github-repo: dotted owner rejected (GitHub usernames have no dots)");
await throws(h("github-repo")({ owner: "-leadinghyphen", repo: "x" }), 400, "github-repo: hyphen-leading owner rejected");
await throws(h("github-repo")({ owner: "a".repeat(40), repo: "x" }), 400, "github-repo: owner over 39 chars rejected");
await throws(h("github-repo")({ owner: "MikeyPetrillo", repo: ".." }), 400, "github-repo: repo '..' rejected");
await throws(h("github-repo")({ owner: "MikeyPetrillo", repo: "." }), 400, "github-repo: repo '.' rejected");
await throws(h("github-repo")({ owner: "MikeyPetrillo", repo: "a..b" }), 400, "github-repo: '..' substring in repo rejected");
// Dotted REPO names are legit (.github, repo.js): validation passes and the
// handler reaches the archive (stubbed here: no egress), whose 404 for a
// repository it has not visited is the answer. Fuller cases are in
// scripts/test-github-repo-swh.js.
{
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => { seen.push(String(url)); return new Response(JSON.stringify({ exception: "NotFoundExc" }), { status: 404, headers: { "content-type": "application/json" } }); };
  try {
    let err = null;
    try { await h("github-repo")({ owner: "MikeyPetrillo", repo: "repo.js" }); } catch (e) { err = e; }
    ok(err?.statusCode === 404 && /not in the Software Heritage archive/.test(err.message), `github-repo: dotted repo passes validation and an unvisited repository answers 404 (${err?.statusCode} ${err?.message})`);
    ok(seen.length === 1 && seen[0].startsWith("https://archive.softwareheritage.org/api/1/origin/https://github.com/MikeyPetrillo/repo.js/visit/latest/"), `github-repo: the one read is the archive's, never the hosting site's API (${seen[0]})`);
  } finally { globalThis.fetch = realFetch; }
}

// favicon-grab
await throws(h("favicon-grab")({}), 400, "favicon-grab: missing url");
await throws(h("favicon-grab")({ url: "x".repeat(2049) }), 400, "favicon-grab: url over 2048 chars");
await throws(h("favicon-grab")({ url: "ftp://example.com" }), 400, "favicon-grab: non-http scheme rejected");
await throws(h("favicon-grab")({ url: "http://127.0.0.1/x" }), 400, "favicon-grab: loopback SSRF rejected");
await throws(h("favicon-grab")({ url: "http://169.254.169.254/latest/meta-data" }), 400, "favicon-grab: metadata IP SSRF rejected");
await throws(h("favicon-grab")({ url: "http://[::1]/" }), 400, "favicon-grab: IPv6 loopback SSRF rejected");

// ----------------------------------------------------------------------------
// Live upstream checks — opt-in (ENRICH_LIVE_TEST=1)
// ----------------------------------------------------------------------------
if (process.env.ENRICH_LIVE_TEST === "1") {
  const live = async (label, fn, check) => {
    try {
      const r = await fn();
      if (check(r)) { liveOk++; console.log(`live ok - ${label}: ${JSON.stringify(r).slice(0, 140)}`); }
      else { liveErr++; console.error(`LIVE FAIL - ${label}: unexpected shape ${JSON.stringify(r).slice(0, 200)}`); }
    } catch (e) {
      liveErr++; console.error(`LIVE FAIL - ${label}: threw ${e.statusCode} ${e.message}`);
    }
  };
  await live("lei-lookup Apple LEI", () => h("lei-lookup")({ lei: "HWUPKR0MPOU8FGXBT394" }),
    (r) => r.found === true && /APPLE/i.test(r.record.legalName));
  await live("lei-lookup name search", () => h("lei-lookup")({ name: "Apple Inc" }),
    (r) => r.found === true && r.matches.length > 0);
  await live("wikidata-entity Q312", () => h("wikidata-entity")({ id: "Q312" }),
    (r) => r.found === true && /Apple/i.test(r.label) && r.facts && Object.keys(r.facts).length > 0);
  await live("wikidata-entity name search", () => h("wikidata-entity")({ name: "Apple Inc" }),
    (r) => r.found === true && r.matches.some((m) => m.id === "Q312"));
  await live("github-repo express", () => h("github-repo")({ owner: "expressjs", repo: "express" }),
    (r) => r.fullName === "expressjs/express" && r.stars === null && typeof r.defaultBranch === "string" && r.source === "Software Heritage");
  await live("favicon-grab github.com", () => h("favicon-grab")({ url: "https://github.com" }),
    (r) => r.found === true && typeof r.dataUri === "string" && r.dataUri.startsWith("data:image"));
  console.log(`\nlive: ${liveOk} ok, ${liveErr} failed`);
}

// ----------------------------------------------------------------------------
console.log(`\n${pass} passed, ${fail} failed${process.env.ENRICH_LIVE_TEST === "1" ? ` (live: ${liveOk}/${liveOk + liveErr})` : " (live checks skipped — set ENRICH_LIVE_TEST=1)"}`);
if (fail > 0 || liveErr > 0) process.exit(1);
