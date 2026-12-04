// Offline tests for baseActivityViaSql — the guard/fail-safe paths that must
// hold without CDP credentials (the happy path is validated against prod CDP via
// railway run; ClickHouse isn't reachable from CI). Ensures a missing-creds or
// bad-input call returns a clean, well-shaped "empty" result so the marketplace
// panel falls back to the RPC scan instead of throwing.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { generateKeyPairSync } from "node:crypto";
import { baseActivityViaSql, baseActivitySqlStatus, _resetBaseActivitySqlForTest, BASE_SQL_HOLD_MS, BASE_SQL_FAIL_HOLD_MS } from "../src/revenue-live.js";
import { _resetSqlPacerForTest } from "../src/tools/cdp-kit.js";
import { activityAsOfNote } from "../src/market-page.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log("ok -", m); } else { fail++; console.log("NOT OK -", m); } };
const shapeOk = (a) =>
  a && typeof a === "object" && Array.isArray(a.buckets) && a.totals &&
  ["tx", "usd", "buyers", "internalTx", "internalUsd"].every((k) => typeof a.totals[k] === "number") &&
  typeof a.truncated === "boolean";

// Guard: CI has no CDP_API_KEY_* — every call must return a clean empty result,
// never throw, so getActivityForChain can fall back to evmActivity.
delete process.env.CDP_API_KEY_ID;
delete process.env.CDP_API_KEY_SECRET;

const good = await baseActivityViaSql("0x0E84dDEdAaE6A779c462C22a59F301EC31B6b808");
ok(shapeOk(good), "no creds: returns a well-shaped result object");
ok(good.error === "cdp not configured", "no creds: reports 'cdp not configured' so caller falls back");
ok(good.totals.tx === 0 && good.buckets.length === 0, "no creds: empty totals + buckets (never a partial number)");
ok(good.rail === "Base", "result is tagged rail=Base");

const bad = await baseActivityViaSql("not-an-address");
ok(shapeOk(bad) && bad.error === "invalid wallet", "invalid wallet: clean 'invalid wallet' error, no throw");

const empty = await baseActivityViaSql("");
ok(shapeOk(empty) && empty.error === "invalid wallet", "empty wallet: clean error, no throw");

// A checksummed wallet must still be accepted (regex is case-insensitive) — the
// guard rejects only genuinely malformed input, not valid mixed-case addresses.
const mixed = await baseActivityViaSql("0xAbCdef0123456789abcdef0123456789ABCDef01");
ok(mixed.error === "cdp not configured", "mixed-case valid address passes shape validation (fails only on creds)");

// ---- the hold: every query is metered upstream ----
// A stub query service in process (keys generated locally) counts each query.
// The two 30-day aggregates of one wallet are sent once and held at least an
// hour for every reader; concurrent readers share one refresh; the caller's
// budget (mayQuery) is asked only when queries would be sent; a failed read
// is held ten minutes.
{
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  process.env.CDP_API_KEY_ID = "organizations/test/apiKeys/test";
  process.env.CDP_API_KEY_SECRET = privateKey.export({ type: "pkcs8", format: "pem" });
  delete process.env.CDP_SQL_API_KEY_ID; delete process.env.CDP_SQL_API_KEY_SECRET;
  _resetSqlPacerForTest(0);
  _resetBaseActivitySqlForTest();
  const sent = [];
  let answer = 200;
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const sql = String(JSON.parse(init.body || "{}").sql || "");
    sent.push(sql);
    await new Promise((r) => setTimeout(r, 20));
    if (answer !== 200) return new Response(JSON.stringify({ errorMessage: "refused" }), { status: answer, headers: { "content-type": "application/json" } });
    const today = new Date().toISOString().slice(0, 10);
    const result = /GROUP BY d/.test(sql) ? [{ d: today, tx: 3, usd: 1.5, buyers: 2 }] : [{ tx: 3, usd: 1.5, buyers: 2, itx: 1, iusd: 0.5 }];
    return new Response(JSON.stringify({ result }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const W = "0x0E84dDEdAaE6A779c462C22a59F301EC31B6b808";
    const t0 = Date.now();
    let asked = 0;
    const budget = () => { asked++; return true; };
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => baseActivityViaSql(W, { now: t0, mayQuery: budget })));
    ok(sent.length === 2 && asked === 1, `three concurrent readers share one refresh: 2 queries sent (${sent.length}), budget asked once (${asked})`);
    ok(a === b && b === c && a.totals.tx === 3 && a.totals.internalTx === 1 && a.buckets.length === 30 && !a.error, "each reader gets the same figures");
    const later = await baseActivityViaSql(W, { now: t0 + 30 * 60_000, mayQuery: budget });
    const edge = await baseActivityViaSql(W.toLowerCase(), { now: t0 + BASE_SQL_HOLD_MS - 1, mayQuery: budget });
    ok(BASE_SQL_HOLD_MS >= 60 * 60_000 && sent.length === 2 && asked === 1 && later === a && edge === a,
      `inside the hour (${BASE_SQL_HOLD_MS} ms) the held answer is served, under any address case: no query, no budget (${sent.length} queries, budget asked ${asked})`);
    ok(a.asOf === new Date(t0).toISOString() && activityAsOfNote(later, t0 + 10 * 60_000) === "" && /^as of /.test(activityAsOfNote(later, t0 + 45 * 60_000)),
      "the held answer carries when it was read, and the page names that time once it is past the page's threshold");
    const fresh = await baseActivityViaSql(W, { now: t0 + BASE_SQL_HOLD_MS + 1, mayQuery: budget });
    ok(sent.length === 4 && asked === 2 && fresh !== a && fresh.totals.tx === 3, `past the hold one refresh is sent (${sent.length} queries, budget asked ${asked})`);
    ok(sent.length === 4 && baseActivitySqlStatus().sent === 2, "the status counts two query pairs sent");

    // A declined budget sends nothing and says so; the held wallet is unaffected.
    const W2 = "0x1111111111111111111111111111111111111111";
    const declined = await baseActivityViaSql(W2, { now: t0, mayQuery: () => false });
    ok(sent.length === 4 && declined.error === "paid scan declined" && declined.totals.tx === 0, "a declined budget sends no query and reports the decline (the caller falls back)");

    // A failed read is held ten minutes, then tried again.
    answer = 400;
    const W3 = "0x2222222222222222222222222222222222222222";
    const failedRead = await baseActivityViaSql(W3, { now: t0 });
    const n = sent.length;
    const again = await baseActivityViaSql(W3, { now: t0 + BASE_SQL_FAIL_HOLD_MS - 1 });
    ok(failedRead.error && again === failedRead && sent.length === n, `a failed read is not resent inside ${BASE_SQL_FAIL_HOLD_MS} ms (${sent.length - n} queries)`);
    answer = 200;
    const retried = await baseActivityViaSql(W3, { now: t0 + BASE_SQL_FAIL_HOLD_MS + 1 });
    ok(!retried.error && sent.length === n + 2, "after it, the read is sent again");
  } finally {
    globalThis.fetch = realFetch;
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
