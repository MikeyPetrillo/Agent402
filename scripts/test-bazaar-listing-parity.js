// Every route's 402 listing at this tree keeps what the same route listed at
// the base: its description is not shorter, each input field it listed keeps
// a description when it had one (shortened is allowed) and every bound
// (enum, lengths, range, format), and its sample output is not
// replaced by the /openapi.json pointer nor missing a field it had (the
// three constant licence fields of src/data-attribution.js aside, which the
// 402 sample never carries). A route the base listed is still listed, unless
// it is retired (src/retired-tools.js).
//
// Both trees boot in paid mode offline (a stub facilitator; no keys, no
// stores shared) and every route is called once without payment; the
// PAYMENT-REQUIRED header is decoded and compared.
//
// The base is BAZAAR_PARITY_BASE (any commit-ish), else the merge base with
// origin/main, else HEAD's first parent when HEAD is already on main. It
// needs git history (the lane checks out with fetch-depth 0); under CI a base
// that cannot be read fails.
//
//   node scripts/test-bazaar-listing-parity.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { withoutLicenseFields, REWORDED_ATTRIBUTIONS } from "../src/data-attribution.js";
import { WITHDRAWN_SOURCE_FIELDS } from "../src/resale-terms.js";
import { mainRefusal } from "./ci/run-test-job.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return ""; } };

/** The commit this tree's listings are held to. */
function baseRef() {
  if (process.env.BAZAAR_PARITY_BASE) return git("rev-parse", process.env.BAZAAR_PARITY_BASE);
  const head = git("rev-parse", "HEAD");
  for (const main of ["origin/main", "main"]) {
    const m = tryGit("rev-parse", "--verify", "--quiet", main);
    if (!m) continue;
    // HEAD already on main (a push to main): compare with the commit before it.
    if (execOk("merge-base", "--is-ancestor", head, m)) return tryGit("rev-parse", "HEAD^1") || null;
    return tryGit("merge-base", head, m) || null;
  }
  return null;
}
function execOk(...a) { try { execFileSync("git", a, { cwd: ROOT, stdio: "ignore" }); return true; } catch { return false; } }

/** The 402 of every catalog route of the server tree at `tree`. */
async function dump(tree, label) {
  const BASE_NET = "eip155:8453";
  const fac = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      if (req.url === "/supported") { res.writeHead(200, { "content-type": "application/json" }); return res.end(JSON.stringify({ kinds: [{ x402Version: 2, scheme: "exact", network: BASE_NET }], extensions: ["bazaar"], signers: {} })); }
      res.writeHead(404); res.end();
    });
  });
  await new Promise((r) => fac.listen(0, "127.0.0.1", r));
  const stub = `http://127.0.0.1:${fac.address().port}`;
  const env = { FREE_MODE: "", NODE_ENV: "test", NETWORK: "base", PAYMENT_NETWORKS: "base", WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD", FACILITATOR_URL: stub, CDP_API_KEY_ID: "", CDP_API_KEY_SECRET: "", PAYAI_API_KEY_ID: "", PAYAI_API_KEY_SECRET: "", FACILITATOR_GAS_CHECK: "off", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off", STATS_ALLOW_EPHEMERAL: "true", STATE_DATABASE_URL: "", REDIS_URL: "", UPSTREAM_COSTS_JSON: process.env.UPSTREAM_COSTS_JSON || "" };
  // Each tree boots through its own helper, which runs that tree's server.
  const { bootServer } = await import(pathToFileURL(join(tree, "scripts", "lib", "boot-server.js")).href);
  const srv = await bootServer({ stores: `listing-parity-${label}`, timeoutMs: 90_000, env });
  const out = new Map();
  try {
    const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
    const eps = pricing.endpoints || [];
    let i = 0;
    await Promise.all(Array.from({ length: 8 }, async () => {
      while (i < eps.length) {
        const e = eps[i++];
        const m = String(e.method || "GET").toUpperCase();
        const key = `${m} ${e.path}`;
        try {
          const r = await fetch(`${srv.url}${e.path}`, { method: m, headers: { "content-type": "application/json" }, body: ["POST", "PUT", "PATCH"].includes(m) ? "{}" : undefined, signal: AbortSignal.timeout(20_000) });
          const h = r.headers.get("payment-required");
          await r.arrayBuffer().catch(() => {});
          out.set(key, { slug: e.slug, status: r.status, pr: h ? JSON.parse(Buffer.from(h, "base64").toString("utf8")) : null });
        } catch (err) { out.set(key, { slug: e.slug, err: String(err?.message || err) }); }
      }
    }));
  } finally { await srv.stop(); fac.close(); }
  return out;
}

// The input fields a listing declares (a POST body or GET query parameters).
const inputFieldsOf = (pr) => {
  const inp = pr?.extensions?.bazaar?.schema?.properties?.input?.properties || {};
  const block = inp.body || inp.queryParams;
  return block && typeof block === "object" && block.properties && typeof block.properties === "object" ? block.properties : {};
};
// The bounds an input field carries that a buyer's value is held to.
const INPUT_CONSTRAINTS = ["enum", "const", "maxLength", "minLength", "maximum", "minimum", "maxItems", "minItems", "format"];
const isPointer = (ex) => !!ex && typeof ex === "object" && ex.truncated === true && /openapi\.json/.test(String(ex.note || ""));
const exampleOf = (pr) => pr?.extensions?.bazaar?.info?.output?.example;

// Sample fields an owner decision removed on purpose, by slug: the field is
// gone from the answer itself, so the sample must not keep it. token-safety
// dropped its verdict (2026-11-24: no answer may read as a statement that a
// token is fine); the named facts are listed in `flags` and `unknown` instead.
// coin-history answers what changed since a date from one read of the
// series (2026-11-27: computed answers, never the source's dated snapshot);
// that read carries no symbol or name, so the answer echoes the coin id only.
// Its source figures left through WITHDRAWN_SOURCE_FIELDS, not here.
export const REMOVED_SAMPLE_FIELDS = Object.freeze({
  "token-safety": Object.freeze(["verdict", "because", "blocking", "warnings"]),
  "coin-history": Object.freeze(["symbol", "name"]),
  // 2026-12-01: the market tools answer figures computed here. The fields
  // below held the source's own text, counts, shares or image and left with
  // that change (its market figures left through WITHDRAWN_SOURCE_FIELDS).
  "crypto-global": Object.freeze(["activeCryptocurrencies", "markets"]),
  "global-defi": Object.freeze(["defiDominancePct"]),
  "coin-profile": Object.freeze(["description", "sentimentUpPct", "watchlistUsers"]),
  "rwa-asset": Object.freeze(["image", "webSlug", "lastUpdated"]),
  "coin-categories": Object.freeze([]),
});

/** A base listing's text with each reworded source credit in its current
 *  wording (src/data-attribution.js REWORDED_ATTRIBUTIONS). */
export function withCurrentCredits(text) {
  let s = String(text || "");
  for (const [was, now] of REWORDED_ATTRIBUTIONS) s = s.split(was).join(now);
  return s;
}

// Routes whose source was replaced on terms grounds, by slug: the listing
// description may be shorter than the base's (it described facts the old
// source gave and the route no longer answers), and every other check still
// holds. github-repo (2026-12-05): GitHub's API terms bar resale, so it reads
// the Software Heritage archive (scripts/test-no-github-api-tools.js); stars,
// forks and the rest are null with a reason, and its 402 keeps that sample
// and its input field descriptions inside the byte budget. Reworded on
// purpose, shorter: favicon-grab (2026-12-14, 29e97443c: helper lines folded
// into its labels), onchain-sql-v2 and onchain-sql-lean-v2 (2026-12-14,
// e97496710: column types read with a zero-row type query). weather-current,
// weather-daily and weather-hourly (2026-12-16, c8f34964f): the field and unit list
// moved from the description into the listing's output schema, inside the
// listing byte budget.
export const RESOURCED_DESCRIPTIONS = Object.freeze({
  "github-repo": "2026-12-05",
  "favicon-grab": "2026-12-14 29e97443c",
  "onchain-sql-v2": "2026-12-14 e97496710",
  "onchain-sql-lean-v2": "2026-12-14 e97496710",
  "weather-current": "2026-12-16 c8f34964f",
  "weather-daily": "2026-12-16 c8f34964f",
  "weather-hourly": "2026-12-16 c8f34964f",
});

/** A base listing's text with each spaced dash closed up: the no-dash copy
 *  rule (d677a9fb6, enforced by 81251927d) rewrote " - " as ": ", ", " or "; "
 *  and "2^53 - 1" as "2^53-1", one or two characters shorter, with nothing lost.
 *  Read as "-" the base is never longer for that rewrite alone. */
export function withoutSpacedDashes(text) {
  return String(text || "").replace(/ - /g, "-");
}

/** What `now` lost against `then` for one route ([] when nothing). A
 *  sample field named for the route's slug in `withdrawn` (a source figure a
 *  tool stopped answering, src/resale-terms.js WITHDRAWN_SOURCE_FIELDS) may
 *  leave the sample; one still in the sample is a loss of its own (the
 *  withdrawal did not happen). */
export function listingLosses(then, now, withdrawn = WITHDRAWN_SOURCE_FIELDS, resourced = RESOURCED_DESCRIPTIONS) {
  const lost = [];
  if (!then?.pr) return lost;
  if (!now?.pr) return [`no 402 listing (status ${now?.status ?? now?.err})`];
  // A source's credit is the source's wording (it may change with its terms):
  // the base is read with each reworded credit in its current wording.
  // The no-dash rule's rewrites are read the same way (withoutSpacedDashes).
  const da = withoutSpacedDashes(withCurrentCredits(then.pr.resource?.description)), db = String(now.pr.resource?.description || "");
  if (db.length < da.length && !Object.hasOwn(resourced, then.slug ?? "")) lost.push(`description ${da.length} -> ${db.length} chars`);
  const ea = exampleOf(then.pr), eb = exampleOf(now.pr);
  if (ea !== undefined && eb === undefined) lost.push("sample output dropped");
  else if (ea !== undefined && !isPointer(ea) && isPointer(eb)) lost.push("sample output became the /openapi.json pointer");
  else if (ea && eb && typeof ea === "object" && typeof eb === "object" && !Array.isArray(ea) && !isPointer(ea)) {
    const removed = REMOVED_SAMPLE_FIELDS[then.slug] || [];
    const out = Object.hasOwn(withdrawn || {}, then.slug) ? withdrawn[then.slug] : [];
    const gone = Object.keys(withoutLicenseFields(ea)).filter((k) => !(k in eb) && !removed.includes(k) && !out.includes(k));
    if (gone.length) lost.push(`sample output lost ${gone.join(", ")}`);
    const kept = out.filter((k) => k in eb);
    if (kept.length) lost.push(`sample output still carries withdrawn source field ${kept.join(", ")}`);
  }
  // Input fields: each field the base listed is still listed, keeps a
  // description when it had one (it may be shortened), and keeps every bound.
  const fa = inputFieldsOf(then.pr), fb = inputFieldsOf(now.pr);
  for (const [name, pa] of Object.entries(fa)) {
    const pb = fb[name];
    if (!pb || typeof pb !== "object") { lost.push(`input field ${name} dropped`); continue; }
    if (typeof pa?.description === "string" && pa.description.trim() && !(typeof pb.description === "string" && pb.description.trim())) lost.push(`input field ${name} lost its description`);
    for (const k of INPUT_CONSTRAINTS) {
      if (pa?.[k] === undefined) continue;
      // An enum that still lists every value it listed (and adds some) lost
      // none: a route that takes more values says so. A value gone is a loss.
      if (k === "enum" && Array.isArray(pa.enum) && Array.isArray(pb.enum) && pa.enum.every((v) => pb.enum.some((w) => JSON.stringify(w) === JSON.stringify(v)))) continue;
      if (JSON.stringify(pb[k]) !== JSON.stringify(pa[k])) lost.push(`input field ${name} lost ${k} ${JSON.stringify(pa[k])}`);
    }
  }
  return lost;
}

// Offline controls of the comparison.
{
  const pr = (d, ex) => ({ pr: { resource: { description: d }, extensions: { bazaar: { info: { output: { example: ex } } } } } });
  ok(listingLosses(pr("abcdef", { a: 1 }), pr("abcdef", { a: 1, b: 2 })).length === 0, "control: an unchanged or grown listing loses nothing");
  ok(listingLosses(pr("abcdef", { a: 1 }), pr("abc", { a: 1 }))[0]?.startsWith("description"), "control: a shorter description is a loss");
  ok(listingLosses(pr("Hash text - fast. Max 2^53 - 1.", { a: 1 }), pr("Hash text: fast. Max 2^53-1.", { a: 1 })).length === 0 && listingLosses(pr("Hash text - fast.", { a: 1 }), pr("Hash text; fast.", { a: 1 })).length === 0, "control: a spaced dash the no-dash rule rewrote (to \": \", \"; \" or closed up) is not a loss");
  ok(/description/.test(listingLosses(pr("Hash any text - fast.", { a: 1 }), pr("Hash text: fast.", { a: 1 }))[0] || ""), "control: a shorter lead beside a rewritten dash is still a loss");
  ok(/pointer/.test(listingLosses(pr("a", { a: 1 }), pr("a", { truncated: true, note: "full example in /openapi.json" }))[0] || ""), "control: a sample that became the pointer is a loss");
  ok(/lost a/.test(listingLosses(pr("a", { a: 1, b: 2 }), pr("a", { b: 2 }))[0] || ""), "control: a sample missing a field is a loss");
  ok(listingLosses({ slug: "token-safety", ...pr("a", { verdict: "x", flags: [] }) }, pr("a", { flags: [] })).length === 0 && /lost verdict/.test(listingLosses({ slug: "other", ...pr("a", { verdict: "x" }) }, pr("a", {}))[0] || ""), "control: a field an owner decision removed is excused for its slug only");
  const slugged = (d, ex) => ({ slug: "z-tool", ...pr(d, ex) });
  ok(listingLosses(slugged("a", { a: 1, rawUsd: 2 }), slugged("a", { a: 1, rawShare: 3 }), { "z-tool": ["rawUsd"] }).length === 0, "control: a withdrawn source field may leave the sample");
  ok(listingLosses(slugged("abcdef", { a: 1 }), slugged("abc", { a: 1 }), {}, { "z-tool": "2026-12-05" }).length === 0 && /description/.test(listingLosses(slugged("abcdef", { a: 1 }), slugged("abc", { a: 1 }), {}, { "other-tool": "2026-12-05" })[0] || "") && /lost a/.test(listingLosses(slugged("abc", { a: 1 }), slugged("a", {}), {}, { "z-tool": "2026-12-05" }).join()), "control: a re-sourced route may list a shorter description, for its slug only, and loses nothing else");
  ok(/lost rawUsd/.test(listingLosses(slugged("a", { a: 1, rawUsd: 2 }), slugged("a", { a: 1 }), { "other-tool": ["rawUsd"] })[0] || ""), "control: a field withdrawn for another slug is still a loss");
  ok(/still carries withdrawn source field rawUsd/.test(listingLosses(slugged("a", { a: 1, rawUsd: 2 }), slugged("a", { a: 1, rawUsd: 2 }), { "z-tool": ["rawUsd"] }).join() || ""), "control: a withdrawn field left in the sample is a loss");
  const [was, now] = REWORDED_ATTRIBUTIONS[0];
  ok(listingLosses(pr(`Prices. ${was}`, { a: 1 }), pr(`Prices. ${now}`, { a: 1 })).length === 0 && /description/.test(listingLosses(pr(`Prices and more. ${was}`, { a: 1 }), pr(`Prices. ${now}`, { a: 1 }))[0] || "") && /description/.test(listingLosses(pr("Prices and a long lead text.", { a: 1 }), pr(`Prices. ${now}`.slice(0, 20), { a: 1 }))[0] || ""), "control: a reworded source credit is not a lost description; a shorter text before it still is");
  // The five history routes: each withdrawn series field is named for its slug, and nothing else may leave.
  ok(["crypto-history", "coin-history", "coin-ohlc", "coin-market-chart-range", "token-price-history"].every((x) => Array.isArray(WITHDRAWN_SOURCE_FIELDS[x]) && WITHDRAWN_SOURCE_FIELDS[x].length > 0) && listingLosses({ slug: "crypto-history", ...pr("a", { coin: "x", summary: {}, bars: [] }) }, pr("a", { coin: "x", summary: {} })).length === 0 && /lost summary/.test(listingLosses({ slug: "crypto-history", ...pr("a", { coin: "x", summary: {}, bars: [] }) }, pr("a", { coin: "x" }))[0] || "") && /still carries withdrawn source field bars/.test(listingLosses({ slug: "coin-ohlc", ...pr("a", { bars: [] }) }, pr("a", { bars: [] })).join()), "control: a history route may drop its series from the sample, must drop it, and keeps every other field");
  ok(listingLosses({ pr: null }, pr("a", {})).length === 0 && /no 402/.test(listingLosses(pr("a", {}), { status: 410 })[0] || ""), "control: a route the base did not list is not compared; one that stopped listing is a loss");
  const withInput = (props, where = "body") => ({ pr: { resource: { description: "a" }, extensions: { bazaar: { info: {}, schema: { properties: { input: { properties: { [where]: { properties: props } } } } } } } } });
  const full = { url: { type: "string", maxLength: 2048, description: "The URL to look up" }, mode: { type: "string", enum: ["a", "b"] } };
  ok(listingLosses(withInput(full), withInput(full)).length === 0, "control: the same input fields lose nothing");
  ok(listingLosses(withInput(full), withInput({ ...full, url: { type: "string", maxLength: 2048, description: "The URL" } })).length === 0, "control: a shortened field description is not a loss");
  ok(/url lost its description/.test(listingLosses(withInput(full), withInput({ ...full, url: { type: "string", maxLength: 2048 } })).join()), "control: a field that lost its description is a loss");
  ok(/url lost maxLength/.test(listingLosses(withInput(full), withInput({ ...full, url: { type: "string", description: "x" } })).join()), "control: a field that lost its maxLength is a loss");
  ok(/mode lost enum/.test(listingLosses(withInput(full, "queryParams"), withInput({ ...full, mode: { type: "string" } }, "queryParams")).join()), "control: a query parameter that lost its enum is a loss");
  ok(listingLosses(withInput(full), withInput({ ...full, mode: { type: "string", enum: ["a", "b", "c"] } })).length === 0 && /mode lost enum/.test(listingLosses(withInput(full), withInput({ ...full, mode: { type: "string", enum: ["a", "c"] } })).join()), "control: an enum that gained a value lost nothing; one that dropped a value is a loss");
  ok(/mode dropped/.test(listingLosses(withInput(full), withInput({ url: full.url })).join()), "control: a dropped input field is a loss");
}

// A local clone's origin/main is fetched first; one that cannot be is refused.
const stale = process.env.BAZAAR_PARITY_BASE ? null : mainRefusal();
const ref = stale ? null : baseRef();
if (stale) ok(false, `${stale} (name the base with BAZAAR_PARITY_BASE to compare without a remote)`);
else if (!ref) {
  ok(!process.env.CI, "a base commit to compare with (origin/main, main or BAZAAR_PARITY_BASE) is readable");
  if (!process.env.CI) console.log("SKIP - no base commit readable (set BAZAAR_PARITY_BASE)");
} else {
  const baseDir = mkdtempSync(join(tmpdir(), "a402-listing-parity-"));
  try {
    execFileSync("sh", ["-c", `git archive ${ref} | tar -x -C "${baseDir}"`], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
    // The base boots on its own dependencies: the head's node_modules only when
    // both lockfiles are the same, else a clean install of the base lockfile
    // (a dependency move can drop an export the base imports, so the head's
    // packages would not boot the base at all).
    const sameLock = existsSync(join(baseDir, "package-lock.json")) && readFileSync(join(baseDir, "package-lock.json"), "utf8") === readFileSync(join(ROOT, "package-lock.json"), "utf8");
    if (sameLock && existsSync(join(ROOT, "node_modules"))) symlinkSync(join(ROOT, "node_modules"), join(baseDir, "node_modules"), "dir");
    else {
      console.log("base lockfile differs from the head's: installing the base's dependencies");
      execFileSync("npm", ["ci", "--no-audit", "--no-fund"], { cwd: baseDir, stdio: ["ignore", "ignore", "inherit"], env: { ...process.env, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" } });
    }
    console.log(`base ${ref.slice(0, 9)}; head ${git("rev-parse", "--short", "HEAD")} (working tree)`);
    const then = await dump(baseDir, "base");
    const now = await dump(ROOT, "head");
    ok(then.size > 400 && now.size > 400, `both trees listed their catalog (${then.size} base, ${now.size} head)`);
    const { retiredEntryForSlug, retiredEntryFor } = await import("../src/retired-tools.js");
    const losses = [];
    for (const [key, a] of then) {
      if (!a.pr) continue;
      const b = now.get(key);
      if (!b && (retiredEntryForSlug(a.slug) || retiredEntryFor(key.slice(key.indexOf(" ") + 1)))) continue;
      const l = listingLosses(a, b || { status: "unlisted" });
      if (l.length) losses.push(`${key}: ${l.join("; ")}`);
    }
    ok(losses.length === 0, `no route's 402 listing lost description or sample output against the base (${then.size} compared)${losses.length ? `:\n  ${losses.join("\n  ")}` : ""}`);
  } finally { rmSync(baseDir, { recursive: true, force: true }); }
}

console.log(`\ntest-bazaar-listing-parity: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
