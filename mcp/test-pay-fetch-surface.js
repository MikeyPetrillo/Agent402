// pay.fetch's own surface and the holds two servers share:
//   - its tool description names every way it pays, as the code pays it: x402
//     exact (EVM or Solana) and upto (EVM), an MPP Tempo charge, an MPP
//     session unless AGENT402_OUTSIDE_SESSIONS=off, and a card through Link
//     only while AGENT402_LINK_PAY=on;
//   - a session deposit another live server on this computer holds in an
//     open channel (its row in sessions.json) is counted against the outside
//     caps here, so two servers on one wallet never spend one remainder
//     twice; a stopped server's row, this process's own row and a channel to
//     Agent402's own host are not (controls).
// Offline: temp config folders, no network.
//
//   node mcp/test-pay-fetch-surface.js   (also run by mcp/test.js)
import { join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { payFetchDescription } from "./pay-any.js";
import { otherServersHeld, createSessionStore, SESSION_RUN, SESSIONS_FILE } from "./mpp-session-pay.js";
import { outsideCapsFromEnv } from "./outside-caps.js";

let pass = 0;
const fail = (msg) => { console.error("FAIL:", msg); process.exit(1); };
const ok = (cond, msg) => { if (!cond) fail(msg); pass++; };
const dirs = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "a402-surface-")); dirs.push(d); return d; };

try {
  // ---- the description ------------------------------------------------------
  {
    const d = payFetchDescription({ env: {}, autoUsd: 0.05 });
    ok(/x402 exact \(EVM, Solana\)/.test(d) && /upto \(EVM, a signed ceiling\)/.test(d), `the description names x402 exact and upto (${d})`);
    ok(/MPP Tempo charge \(USDC\.e\/pathUSD\/OUSD\) or session/.test(d), "the description names the Tempo tokens a charge is paid in, and the MPP session by default");
    ok(/under \$0\.05/.test(d) && !/Link/.test(d), "the auto-pay threshold is read from the caps, and Link is not named while it is off");
    const off = payFetchDescription({ env: { AGENT402_OUTSIDE_SESSIONS: "off" }, autoUsd: 0.05 });
    ok(/MPP Tempo charge \(USDC\.e\/pathUSD\/OUSD\)\./.test(off) && !/session/.test(off), "control: with sessions off, the description names the Tempo charge only");
    const withLink = payFetchDescription({ env: {}, autoUsd: 0.05, linkPay: true });
    ok(/Link account/.test(withLink), "with Link on, the card seller is named");
    ok(d.length <= 400, `the default description fits the 400-character listing limit (${d.length})`);
    // Every option on at once (sessions, Link) with a long threshold still fits.
    for (const autoUsd of [0.05, 10.25, 0.0001, 999.99]) {
      const all = payFetchDescription({ env: { AGENT402_OUTSIDE_SESSIONS: "prefer" }, autoUsd, linkPay: true });
      ok(all.length <= 400 && /Link account/.test(all) && /or session/.test(all), `with sessions and Link on and a $${autoUsd} threshold, the description fits the 400-character limit (${all.length})`);
    }
  }

  // ---- other servers' session holds -----------------------------------------
  const PAYEE = "0x" + "ab".repeat(20);
  const HOST = "seller.example";
  const row = (over) => ({ key: `k-${Math.random()}`, pid: process.ppid, own: false, recipient: PAYEE, host: HOST, heldRaw: "1500000", ...over });
  const withRows = (rows) => { const dir = tmp(); writeFileSync(join(dir, SESSIONS_FILE), JSON.stringify({ version: 1, unit: "base units", channels: rows })); return dir; };
  const env = { AGENT402_OUTSIDE_MAX_PER_CALL: "off", AGENT402_OUTSIDE_MAX_PER_DAY: "5", AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "2" };
  const seller = { payTo: PAYEE, host: HOST };
  {
    const live = withRows([row()]);
    ok(otherServersHeld({ dir: live }).length === 1 && otherServersHeld({ dir: live })[0].usd === 1.5, "a live server's open channel is read with its held amount");
    const caps = outsideCapsFromEnv({ env, dir: live });
    ok(Math.abs(caps.leftFor(seller) - 0.5) < 1e-9, `the seller's day cap counts the $1.50 another live server holds (left ${caps.leftFor(seller)})`);
    const r = caps.reserve(1, seller);
    ok(r.refusal && /AGENT402_OUTSIDE_MAX_PER_SELLER_DAY/.test(r.refusal.setting), `a $1 payment over what is left is refused (${r.refusal?.text})`);
    ok(caps.reserve(0.4, seller).hold, "control: a payment inside what is left is held");
    ok(Math.abs(caps.leftFor({ payTo: "0x" + "cd".repeat(20), host: "other.example" }) - 2) < 1e-9, "another seller keeps its own day cap");
    const dayOnly = outsideCapsFromEnv({ env: { ...env, AGENT402_OUTSIDE_MAX_PER_SELLER_DAY: "off" }, dir: live });
    ok(Math.abs(dayOnly.leftFor({ payTo: "0x" + "cd".repeat(20), host: "other.example" }) - 3.5) < 1e-9, `and the day total counts the other server's hold for every seller (left ${dayOnly.leftFor({ payTo: "0x" + "cd".repeat(20), host: "other.example" })})`);
  }
  for (const [label, over] of [["a stopped server's row", { pid: 2 ** 31 - 2 }], ["this process's own row", { pid: process.pid }], ["a channel to Agent402's own host", { own: true }], ["a row holding nothing", { heldRaw: "0" }]]) {
    const dir = withRows([row(over)]);
    const caps = outsideCapsFromEnv({ env, dir });
    ok(otherServersHeld({ dir }).length === 0 && Math.abs(caps.leftFor(seller) - 2) < 1e-9, `control: ${label} is not counted (left ${caps.leftFor(seller)})`);
  }
  {
    // A stopped server's row for this wallet stays held until a server takes
    // it over; another wallet's is not this wallet's money (control).
    const WALLET = "0x" + "12".repeat(20);
    const dir = withRows([row({ pid: 2 ** 31 - 2, payer: WALLET.toUpperCase().replace("0X", "0x") })]);
    ok(otherServersHeld({ dir, payer: WALLET }).length === 1, "a stopped server's row naming this wallet is counted");
    ok(Math.abs(outsideCapsFromEnv({ env, dir, payer: () => WALLET }).leftFor(seller) - 0.5) < 1e-9, "and the outside caps hold it");
    ok(otherServersHeld({ dir, payer: "0x" + "34".repeat(20) }).length === 0, "control: another wallet's stopped row is not counted");
    // A row under this process's pid from another run is a stopped server's
    // whose pid this process now has: counted for this wallet; this run's own
    // row is held in memory and is not read here (control).
    const reused = withRows([row({ pid: process.pid, payer: WALLET })]);
    ok(otherServersHeld({ dir: reused, payer: WALLET }).length === 1, "a row under this pid written by another run (a reused pid) is counted for this wallet");
    const mineNow = withRows([row({ pid: process.pid, run: SESSION_RUN, payer: WALLET })]);
    ok(otherServersHeld({ dir: mineNow, payer: WALLET }).length === 0, "control: this run's own row is not counted as another's");
    const store = createSessionStore({ dir: reused });
    ok(store.hasOrphans(WALLET) === true && createSessionStore({ dir: mineNow }).hasOrphans(WALLET) === false, "the reused pid's row is an orphan to take over; this run's own row is not");
    const own = withRows([row({ own: true })]);
    ok(otherServersHeld({ dir: own }).length === 0 && otherServersHeld({ dir: own, includeOwn: true }).length === 1, "a live server's own-host channel counts only where asked (the daily cap), never against the outside caps");
  }
  {
    const dir = tmp();
    ok(otherServersHeld({ dir }).length === 0 && Math.abs(outsideCapsFromEnv({ env, dir }).leftFor(seller) - 2) < 1e-9, "control: no sessions file, nothing held");
    writeFileSync(join(dir, SESSIONS_FILE), "{ not json");
    ok(otherServersHeld({ dir }).length === 0, "an unreadable sessions file reads as nothing held (the session store keeps it aside)");
  }
  console.log(`pay.fetch description and shared session holds ✓ (${pass} checks)`);
} finally {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}
