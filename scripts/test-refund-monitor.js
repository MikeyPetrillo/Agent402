// Offline proof for the refund-ledger monitor.
//
// This alarm exists for the states nobody is watching: the executor is
// dispatch-only, so a human is present whenever it RUNS. What it must catch is
// a row STUCK in `sending` — where a send began and never resolved, so money
// may already be gone with no recorded tx and nothing will retry by design —
// and debts left OWED, each of which is a buyer who paid and got nothing.
//
// The failure mode being guarded against is the charged-failure alarm's: an
// alarm that reports "fine" because it could not look, or because its
// condition can never fire.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { classifyLedger } from "./refund-monitor.js";
import { readFileSync } from "node:fs";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const MIN = 60_000, HOUR = 3_600_000;
const NOW = Date.parse("2026-08-05T12:00:00Z");
const row = (o) => ({ id: 1, status: "owed", createdAt: NOW - HOUR, ...o });
const totals = (o = {}) => ({ owed: { n: 0, usd: 0 }, sending: { n: 0, usd: 0 }, paid: { n: 0, usd: 0 }, void: { n: 0, usd: 0 }, ...o });

// 1. An empty ledger is clean — the normal state, and it must not cry wolf.
{
  const v = classifyLedger({ totals: totals(), rows: [], now: NOW });
  ok(v.level === "clean", "an empty ledger is clean");
  ok(/owed 0/.test(v.summary) && /paid 0/.test(v.summary), "the summary still reports every bucket");
}

// 2. THE LOUD ONE. A row claimed and never resolved: the send began, and the
//    claim guard that prevents double-sends also prevents any retry.
{
  const v = classifyLedger({
    totals: totals({ sending: { n: 1, usd: 0.001 } }),
    rows: [row({ id: 7, status: "sending", createdAt: NOW - 2 * HOUR })], now: NOW,
  });
  ok(v.level === "attention", "a long-stuck sending row raises attention");
  ok(/STUCK/.test(v.reasons[0]) && /#7/.test(v.reasons[0]), "it names the id so a human can resolve it");
  ok(/may already have left/.test(v.reasons[0]), "and says plainly that money may already be gone");
}

// 3. A run IN FLIGHT is not a fault. Claim-then-send takes seconds; alarming on
//    it would page on every healthy live run.
{
  const v = classifyLedger({
    totals: totals({ sending: { n: 1 } }),
    rows: [row({ id: 8, status: "sending", createdAt: NOW - 30_000 })], now: NOW,
  });
  ok(v.level === "clean", "a freshly-claimed row (30s) is in flight, not stuck");
}
{
  const v = classifyLedger({
    totals: totals({ sending: { n: 1 } }),
    rows: [row({ id: 9, status: "sending", createdAt: NOW - 31 * MIN })], now: NOW, stuckAfterMin: 30,
  });
  ok(v.level === "attention", "past the grace window it IS stuck");
}

// 4. Debts left unpaid. Fresh ones are fine — the executor is dispatch-only, so
//    a debt legitimately waits for a human — but an ageing one is a buyer who
//    paid and got nothing.
{
  const fresh = classifyLedger({ totals: totals({ owed: { n: 3, usd: 0.01 } }), rows: [row({ createdAt: NOW - HOUR })], now: NOW });
  ok(fresh.level === "clean", "a debt owed for an hour does not page");
  const old = classifyLedger({
    totals: totals({ owed: { n: 3, usd: 0.01 } }),
    rows: [row({ id: 2, createdAt: NOW - 72 * HOUR }), row({ id: 3, createdAt: NOW - HOUR })],
    now: NOW, owedAgeHours: 48,
  });
  ok(old.level === "attention", "a debt older than the window does page");
  ok(/oldest 72h/.test(old.reasons[0]), `it reports the OLDEST age, not the newest (${old.reasons[0].slice(0, 60)})`);
}

// 4b. A debt to one of our own wallets (the server marks the row ownPayer: a
//     test purchase of ours, the CI burner) is nobody waiting: it never ages
//     into the alarm, however old, and a buyer's old debt beside it still does.
{
  const ours = classifyLedger({ totals: totals({ owed: { n: 2, usd: 0.01 } }), rows: [row({ id: 20, createdAt: NOW - 500 * HOUR, ownPayer: true }), row({ id: 21, createdAt: NOW - 90 * HOUR, ownPayer: true })], now: NOW, owedAgeHours: 48 });
  ok(ours.level === "clean" && ours.reasons.length === 0, "debts owed only to our own wallets do not page, however old");
  ok(/owed 2/.test(ours.summary) && /2 of the owed listed pay our own wallets \(not aged\)/.test(ours.summary), `they are still counted, and the summary says how many are ours (${ours.summary})`);
  const mixed = classifyLedger({ totals: totals({ owed: { n: 3, usd: 0.01 } }), rows: [row({ id: 20, createdAt: NOW - 500 * HOUR, ownPayer: true }), row({ id: 22, createdAt: NOW - 72 * HOUR }), row({ id: 23, createdAt: NOW - HOUR })], now: NOW, owedAgeHours: 48 });
  ok(mixed.level === "attention" && /^2 debt\(s\) owed, oldest 72h/.test(mixed.reasons[0]), `control: a buyer's old debt beside one of ours still pages, aged from the buyer's row (${mixed.reasons[0].slice(0, 40)})`);
  const unmarked = classifyLedger({ totals: totals({ owed: { n: 1 } }), rows: [row({ id: 24, createdAt: NOW - 500 * HOUR, ownPayer: "true" }), row({ id: 25, createdAt: NOW - 500 * HOUR, ownPayer: false })], now: NOW, owedAgeHours: 48 });
  ok(unmarked.level === "attention" && /^2 debt/.test(unmarked.reasons[0]), "control: only the server's own mark (true) leaves a row out");
  const stuckOurs = classifyLedger({ totals: totals({ sending: { n: 1 } }), rows: [row({ id: 26, status: "sending", createdAt: NOW - 2 * HOUR, ownPayer: true })], now: NOW });
  ok(stuckOurs.level === "attention" && /STUCK/.test(stuckOurs.reasons[0]), "a send stuck mid-way still pages, whoever it pays");
}

// 4c. Where the mark comes from: the server's own wallet sets and credits
//     keys (never a list this script keeps), on the operator listing the
//     monitor reads and on the status word the Worker pages from.
{
  const ops = readFileSync(new URL("../src/server/operator-ops.js", import.meta.url), "utf8");
  const server = serverSource();
  ok(/refunds: listRefunds\(\{ status, limit: [^}]+\}\)\.map\(\(r\) => \(isOwnWallet\(r\?\.payer\) \|\| isOwnCreditsKey\(r\?\.payer\) \? \{ \.\.\.r, ownPayer: true \} : r\)\)/.test(ops), "the operator listing marks a row whose payer is one of our own wallets or credits keys");
  ok(/refundAlarmStatus\(\{ owedHours, noticeMinutes, awaitingClaim, ownPayer: \(p\) => isOwnWallet\(p\) \|\| isOwnCreditsKey\(p\) \}\)/.test(server) && /function isOwnWallet\(payer\) \{[^}]*OUR_EVM_WALLETS\.has\(p\.toLowerCase\(\)\) \|\| OUR_SOLANA_WALLETS\.has\(p\) \|\| OUR_STELLAR_WALLETS\.has\(p\) \|\| OUR_ALGORAND_WALLETS\.has\(p\)/.test(server), "the refundsOwed word is read with the same own payers: our wallets on every rail (the CI burners among them) and our credits keys");
  const monitor = readFileSync(new URL("./refund-monitor.js", import.meta.url), "utf8");
  ok(!/0x[0-9a-fA-F]{40}|OWN_EVM_WALLETS|own-wallet-list/.test(monitor), "the monitor holds no wallet list of its own");
}

// 5. NEVER ADDRESSES. This writes to a public issue; a roster of who we owe is
//    a customer list — the rule that retired the revenue digest.
{
  const v = classifyLedger({
    totals: totals({ sending: { n: 1 }, owed: { n: 1 } }),
    rows: [
      row({ id: 5, status: "sending", createdAt: NOW - 2 * HOUR, payer: "0xVICTIM0000000000000000000000000000000001" }),
      row({ id: 6, status: "owed", createdAt: NOW - 99 * HOUR, payer: "C7IIHG7SPLPZ5H7ZT6HW3UV2OQMQQE6Y2HBNGZXSLRJULE42BEE2OY2XIE" }),
    ], now: NOW,
  });
  const text = [v.summary, ...v.reasons].join(" ");
  ok(!/0xVICTIM/i.test(text), "no EVM address reaches the issue body");
  ok(!/C7IIHG7SPL/i.test(text), "no base32 address reaches the issue body");
  ok(/#5/.test(text), "ids ARE included - they are the operator's private lookup key");
}

// 6. Paid rows are reported, never alarmed — that is the pipeline working.
{
  const v = classifyLedger({ totals: totals({ paid: { n: 4, usd: 0.02 } }), rows: [row({ status: "paid" })], now: NOW });
  ok(v.level === "clean", "successful refunds do not raise an alarm");
  ok(/paid 4/.test(v.summary), "but they ARE surfaced in the summary");
}

// 7. Resolved rows never trigger anything, however old.
{
  const v = classifyLedger({
    totals: totals({ paid: { n: 1 }, void: { n: 1 } }),
    rows: [row({ status: "paid", createdAt: NOW - 999 * HOUR }), row({ status: "void", createdAt: NOW - 999 * HOUR })],
    now: NOW,
  });
  ok(v.level === "clean", "ancient paid/void rows are settled history, not a fault");
}

// 8. NEVER AMOUNTS. The workflow quotes this script's whole output into a
//    public issue, so the summary and the reasons carry counts and ids only;
//    the dollar totals stay on the operator read of the ledger.
{
  const v = classifyLedger({
    totals: totals({ owed: { n: 2, usd: 1.25 }, sending: { n: 1, usd: 0.5 }, paid: { n: 4, usd: 3.75 }, void: { n: 1, usd: 0.1 } }),
    rows: [row({ id: 11, status: "sending", createdAt: NOW - 2 * HOUR }), row({ id: 12, createdAt: NOW - 99 * HOUR })],
    now: NOW,
  });
  const text = [v.summary, ...v.reasons].join(" ");
  ok(!/\$\s*\d|\d\.\d\d|usd/i.test(text), `no dollar figure reaches the issue body (${v.summary})`);
  ok(/owed 2/.test(v.summary) && /sending 1/.test(v.summary) && /paid 4/.test(v.summary) && /void 1/.test(v.summary), "every bucket is still counted");
  ok(/#11/.test(text), "ids remain the operator's lookup key");
}

console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
