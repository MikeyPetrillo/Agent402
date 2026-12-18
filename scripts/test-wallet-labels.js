#!/usr/bin/env node
// Wallet labels for the operator's weekly count (src/wallet-labels.js,
// walletsByWeek and protectedSlugsAsync in src/sales-ledger.js), offline. The
// real rules are a private setting; every rule and figure here is made up.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import "./lib/file-mode.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";

delete process.env.WALLET_LABEL_RULES;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const TMP = mkdtempSync(join(tmpdir(), "wallet-labels-"));
process.env.SALES_LEDGER_DB = join(TMP, "sales.db");
const sl = await import("../src/sales-ledger.js");
const { OUR_EVM_WALLETS } = await import("../src/revenue-live.js");
const { labelWallets, parseWalletLabelRules } = await import("../src/wallet-labels.js");
const { buyerOriginFor } = await import("../src/buyer-origin.js");
const { composeScoreboard } = await import("../src/scoreboard.js");
const { markdownOf } = await import("./scoreboard.js");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 18, 12); // a Wednesday, noon UTC
const T = Math.floor(NOW / DAY);
const LAST = T - 9;                      // last week's Monday
const set = (...rules) => parseWalletLabelRules(JSON.stringify({ lookbackDays: 20, rules }));

// ---- the setting
{
  const refused = (v) => { try { parseWalletLabelRules(typeof v === "string" ? v : JSON.stringify(v)); return false; } catch (e) { return !/secret/.test(e.message); } };
  const none = parseWalletLabelRules("");
  ok(none.rules.length === 0 && none.stable === null, "unset: no rule at all");
  const good = { lookbackDays: 5, stable: { days: 4, minDays: 2 }, rules: [{ label: "x", note: "n", minWallets: 2 }] };
  ok(parseWalletLabelRules(Buffer.from(JSON.stringify(good)).toString("base64")).rules[0].label === "x", "raw or base64 JSON");
  ok([{ ...good, lookbackDays: 0 }, { ...good, more: 1 }, { ...good, stable: { days: 1, minDays: 2 } }, { ...good, rules: [{ label: "x" }] }, { ...good, rules: [{ label: "secret", minWallets: 2, odd: 1 }] }, { ...good, rules: [{ label: "x", minWallets: 2, sharedDays: 2 }] }, "secret"].every(refused), "anything else is refused, by position, with no value named");
}

// ---- the conditions
{
  const w = (firstDay, days, { tools = ["a"], network = "n1", calls = 1 } = {}) => ({ firstDay, days: new Map(days.map((d) => [d, { calls, tools: new Set(tools), networks: new Set([network]) }])) });
  const labels = (rows, ...rules) => { const m = new Map(rows.map((r, i) => [`w${i}`, r])); const g = labelWallets(m, { endDay: 100, settings: set(...rules) }); return rows.map((_, i) => g.get(`w${i}`) || "-").join(""); };
  ok(labels([w(95, [95]), w(95, [95])]) === "--", "no rule, no label");
  const span = { label: "x", minWallets: 3, firstDaySpan: 2, sameNetwork: true, sameTools: true, maxTools: 1 };
  ok(labels([w(95, [95]), w(95, [95]), w(96, [96]), w(90, [90])], span) === "xxx-", "firstDaySpan: the wallets that arrived together, not the earlier one");
  ok(labels([w(95, [95]), w(95, [95]), w(95, [95], { tools: ["b"] })], span) === "---" && labels([w(95, [95]), w(95, [95]), w(95, [95], { network: "n2" })], span) === "---" && labels([w(95, [95]), w(95, [95]), w(-Infinity, [95])], span) === "---", "another tool, another network or an earlier sale is not in the set");
  const shared = { label: "y", minWallets: 2, sharedDays: 0.5, minDays: 2 };
  ok(labels([w(90, [91, 93]), w(90, [91, 93, 95]), w(90, [92, 94]), w(90, [91])], shared) === "yy--", "sharedDays and minDays");
  ok(labels([w(85, [85, 95]), w(85, [86, 96]), w(85, [85, 87]), w(85, [85, 95], { calls: 2 })], { label: "z", minWallets: 2, minDays: 2, minGapDays: 5, maxCallsPerDay: 1 }) === "zz--", "minGapDays and maxCallsPerDay");
  ok(labels([w(99, [99], { tools: ["a", "b", "c"] }), w(99, [99])], { label: "t", minWallets: 1, minToolsInDay: 3 }, { label: "u", minWallets: 1 }) === "tu", "rules run in order; the first label stays");
}

// ---- the week, from a ledger
{
  const raw = new Database(process.env.SALES_LEDGER_DB);
  const ins = raw.prepare("INSERT INTO sales (ts, slug, price_usd, rail, network, payer, tx, internal, buyer_origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let n = 0;
  const addr = (i) => `0x${String(i).padStart(40, "0")}`;
  const sale = (payer, day, { slug = "tool-a", origin = "direct", internal = 0, rail = "usdc" } = {}) => ins.run(day * DAY + 36_000_000 + n, slug, 0.002, rail, "eip155:8453", payer, `0xtx${++n}`, internal, origin);
  sale(addr(1), LAST); sale(addr(1), LAST + 2); sale(addr(1), LAST + 2);
  sale(addr(2), LAST + 1, { slug: "tool-b" });
  sale(addr(3), LAST, { origin: "checker" }); sale(addr(3), LAST + 1);
  for (let i = 10; i < 13; i++) sale(addr(i), LAST + 3, { slug: "tool-c" });
  sale(addr(4), LAST, { internal: 1 });
  const ours = [...OUR_EVM_WALLETS].at(-1);
  sale(ours, LAST); sale(ours, LAST + 1);
  sale(addr(5), LAST, { rail: "pow" });
  sale(addr(1), T - 2);
  raw.close();

  const settings = parseWalletLabelRules(JSON.stringify({ lookbackDays: 10, stable: { days: 12, minDays: 2 }, rules: [{ label: "example", note: "a made-up note", minWallets: 3, sameTools: true, firstDaySpan: 1 }] }));
  const out = sl.walletsByWeek({ weeks: 3, now: NOW, settings });
  const [cur, prev] = out.weeks;
  ok(out.weeks.length === 3 && cur.partial && !prev.partial && cur.week === "2026-11-16" && prev.week === "2026-11-09", "weeks run from Monday, the current one marked");
  ok(prev.wallets === 6 && prev.repeatWallets === 2, `our own wallets, by address too, and free calls are nowhere (${JSON.stringify(prev)})`);
  ok(prev.unlabeled.wallets === 2 && prev.unlabeled.repeatWallets === 1 && prev.checkers.wallets === 1 && prev.labels.example.wallets === 3, "each wallet is counted once: checker, label or neither");
  ok(cur.unlabeled.wallets === 1 && JSON.stringify(await sl.walletsByWeekAsync({ weeks: 3, now: NOW, settings })) === JSON.stringify(out), "this week so far; the spread read answers the same");
  const plain = sl.walletsByWeek({ weeks: 3, now: NOW }).weeks[1];
  ok(plain.unlabeled.wallets === 5 && Object.keys(plain.labels).length === 0, "with no setting every wallet but the checker is unlabeled");
  ok(!/0x[0-9a-f]{40}/i.test(JSON.stringify(out)), "no wallet address in the answer");
  const md = markdownOf(composeScoreboard({ now: NOW, buyersByWeek: out }));
  ok(/\| 2026-11-09 \| 2 \(1 on 2\+ days\) \| 1 \(1 on 2\+ days\) \| 3 \(0 on 2\+ days\) \| 6 \(2 on 2\+ days\) \|/.test(md) && md.includes("- example: a made-up note") && md.indexOf("Wallets by week") < md.indexOf("## Buyers"), "the private report leads with the weeks and prints the setting's own notes");
  ok(JSON.stringify(await sl.protectedSlugsAsync({ now: NOW, settings })) === '["tool-a"]' && (await sl.protectedSlugsAsync({ now: NOW })).length === 0, "protectedSlugs follow the setting; none without it");
}

// ---- the word a sale keeps
{
  const S = [{ label: "dir-one", hosts: ["example.test"], userAgents: [] }];
  const of = (headers) => buyerOriginFor({ headers }, S);
  ok(of({ "user-agent": "x402-uptime-monitor/2.0" }) === "checker" && of({ "user-agent": "node" }) === "direct" && of({ "user-agent": "x402-uptime-monitor/2.0", referer: "https://example.test/" }) === "dir-one", "a User-Agent that says it checks services reads checker, after the listed sources; any other direct");
}
rmSync(TMP, { recursive: true, force: true });
console.log(`\ntest-wallet-labels: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
