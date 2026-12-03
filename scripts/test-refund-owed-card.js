// An owed CARD refund (src/human-checkout.js: Stripe refused the refund of a
// failed report, the retries ran out) reads on the refundsOwed word of
// /api/gateway-status, the word the status Worker and the heartbeat page on,
// beside the refund ledger's rows: owed past the notice window, aging past
// the alarm hours, and the counts only for the operator. Boots the server on
// the file backends with a seeded report store (the store directory the
// server reads is fixed; an existing index file is kept and put back).
// Stripe never answers here (scripts/lib/stripe-hang-preload.js): a seeded
// record names no product, as one stored by an earlier build does, and the
// status read does not wait for the session read that would decide it. The
// word still reads owed, and reading the status again starts no second
// session read for the same record. The buyer's own poll of an owed refund
// (GET /api/r/<session>) retries the refund: with Stripe not answering, the
// poll is answered inside its bounded wait with the refund still owed, and a
// second poll starts no second refund call.
import "./lib/file-mode.js";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { ownStoreEnv } from "./lib/own-stores.js";
import { bootServer } from "./lib/boot-server.js";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

// The server's report store is this suite's own directory (HUMAN_CHECKOUT_DIR
// from ownStoreEnv), never the shared /tmp/human-checkout another run reads.
const STORES = ownStoreEnv("refund-owed-card");
const DIR = STORES.HUMAN_CHECKOUT_DIR;
const ISSUES = join(DIR, "_issues.json");
mkdirSync(DIR, { recursive: true });
const restore = () => { try { rmSync(dirname(DIR), { recursive: true, force: true }); } catch { /* best effort */ } };
const seed = (entries) => writeFileSync(ISSUES, JSON.stringify(entries));

// Booted on PORT=0 with the port read back from its listening line: the port
// the suite addresses is the one the child bound, never one picked earlier
// and released for the child to take later (scripts/lib/boot-server.js).
const TOKEN = "owed-card-test-operator-token-0123456789";
let srv;
try {
  srv = await bootServer({
    stores: false,
    args: ["--import", "./scripts/lib/stripe-hang-preload.js"],
    env: { ...STORES, FREE_MODE: "true", X402_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false",
           AGENT402_OPERATOR_TOKEN: TOKEN, STRIPE_SECRET_KEY: "sk_test_offline_never_called" },
  });
} catch (e) {
  restore();
  console.error(`FAIL - the server did not boot: ${e.message}`);
  process.exit(1);
}
const log = () => srv.log();
// A failed request names its cause and whether the server is still running.
const why = (e) => [e?.name, e?.cause?.code, srv.exited() ? `server exited ${JSON.stringify(srv.exited())}` : ""].filter(Boolean).join(" ");
const base = srv.url;
try {
  // A status read is given READ_BOUND_MS: one held by a call that never
  // answers fails here instead of holding the suite.
  const READ_BOUND_MS = 10_000;
  let slowest = 0;
  const read = async (operator) => {
    const t0 = Date.now();
    try {
      const r = await fetch(`${base}/api/gateway-status`, { headers: operator ? { "X-Operator-Token": TOKEN } : {}, signal: AbortSignal.timeout(READ_BOUND_MS) });
      return (await r.json()).refundsOwed;
    } catch (e) { return { status: `no answer inside ${READ_BOUND_MS} ms (${why(e)})` }; } finally { slowest = Math.max(slowest, Date.now() - t0); }
  };
  const sessionReads = (id) => log().split("\n").filter((l) => l.startsWith("[stripe-hang-preload] request ") && l.endsWith(` GET /v1/checkout/sessions/${id}`)).length;
  const MIN = 60_000, HOUR = 3600_000;
  const iso = (ago) => new Date(Date.now() - ago).toISOString();

  seed({});
  ok((await read(false)).status === "ok", "control: no owed card refund reads ok");

  seed({ cs_test_fresh: { kind: "refund-owed", at: iso(2 * MIN), attempts: 1 } });
  ok((await read(false)).status === "ok", "a card refund owed inside the notice window (a retry is due) does not page yet");

  seed({ cs_test_owed: { kind: "refund-owed", at: iso(20 * MIN), attempts: 6 } });
  const pub = await read(false);
  ok(pub.status === "owed" && Object.keys(pub).sort().join() === "card,ledger,status" && Object.values(pub).every((v) => typeof v === "string" && !/\d/.test(v)), `a card refund owed past the notice window reads owed; publicly three words and no figure (${JSON.stringify(pub)})`);
  ok(pub.ledger === "ok" && pub.card === "refused", `the words say the debt is a card refund that needs a hand, not the ledger (${JSON.stringify(pub)})`);
  const op = await read(true);
  ok(op.status === "owed" && op.cardOwedCount === 1 && op.cardAgingCount === 0, `the operator view counts it (${JSON.stringify(op)})`);
  // That record names no product, so its session read was started; Stripe
  // has not answered and will not. Two more reads of the word start none.
  await waitUntil(() => sessionReads("cs_test_owed") > 0, { stepMs: 50 });
  ok(sessionReads("cs_test_owed") === 1, `CONTROL: the record's session read was started and Stripe holds it unanswered (${sessionReads("cs_test_owed")} request)`);
  const again = [await read(false), await read(false)];
  await new Promise((r) => setTimeout(r, 300));
  ok(again.every((x) => x.status === "owed") && sessionReads("cs_test_owed") === 1, `the word reads owed while Stripe does not answer, and two more reads start no second session read (${sessionReads("cs_test_owed")} request, words ${again.map((x) => x.status).join(",")})`);

  seed({ cs_test_owed: { kind: "refund-owed", at: iso(20 * MIN), attempts: 6 }, cs_test_old: { kind: "refund-owed", at: iso(50 * HOUR), attempts: 6 } });
  const aging = await read(true);
  ok(aging.status === "aging" && aging.cardOwedCount === 2 && aging.cardAgingCount === 1, `one owed past the alarm hours reads aging (${JSON.stringify(aging)})`);

  // A card refund Stripe holds and has not finished is still owed (the money
  // has not reached the buyer), but card=pending tells the pagers nothing is
  // needed; one that is not pending beside it reads refused.
  seed({ cs_test_pend: { kind: "refund-owed", at: iso(20 * MIN), attempts: 6, product: "research", pending: true } });
  const pend = await read(false);
  ok(pend.status === "owed" && pend.card === "pending" && pend.ledger === "ok", `a pending card refund reads owed with card=pending (${JSON.stringify(pend)})`);
  const pendOp = await read(true);
  ok(pendOp.card === "pending" && pendOp.cardOwedCount === 1 && pendOp.cardPendingCount === 1, `the operator view counts it as pending (${JSON.stringify(pendOp)})`);
  seed({ cs_test_pend: { kind: "refund-owed", at: iso(20 * MIN), attempts: 6, product: "research", pending: true }, cs_test_refused: { kind: "refund-owed", at: iso(20 * MIN), attempts: 6, product: "research", pending: false } });
  ok((await read(false)).card === "refused", "one refused beside a pending one reads card=refused");
  seed({ cs_test_new: { kind: "refund-owed", at: iso(2 * MIN), attempts: 1, product: "research", pending: false } });
  const fresh = await read(false);
  ok(fresh.status === "ok" && fresh.card === "none", `inside the notice window nothing is owed yet: card=none (${JSON.stringify(fresh)})`);

  // The buyer's poll, through the real Stripe client: its refund call is held
  // open and never answered.
  {
    const REC = join(DIR, "cs_test_poll.json");
    writeFileSync(REC, JSON.stringify({ status: "error", refundId: null, error: "We couldn't complete this report. Your refund is being processed.", refundOwed: true, refundAttempts: 1, lastRefundAttemptAt: 0, paymentIntent: "pi_test_poll", product: "research", at: iso(20 * MIN) }));
    try {
      const refundCalls = () => log().split("\n").filter((l) => l.startsWith("[stripe-hang-preload] request ") && l.endsWith(" POST /v1/refunds")).length;
      const POLL_BOUND_MS = 30_000; // the poll's own wait is far inside this; the Stripe client's is far past it
      const poll = async () => {
        try { const r = await fetch(`${base}/api/r/cs_test_poll`, { signal: AbortSignal.timeout(POLL_BOUND_MS) }); return { status: r.status, body: await r.json() }; }
        catch (e) { return { status: 0, body: { error: `no answer inside ${POLL_BOUND_MS} ms (${why(e)})` } }; }
      };
      const first = await poll();
      ok(first.status === 200 && first.body.status === "error" && first.body.refundOwed === true && !first.body.refundId && /Your refund is being processed\.$/.test(first.body.error || ""), `buyer poll: with Stripe not answering the poll is answered, the refund still owed and not reported as sent (${first.status} ${String(first.body.error).slice(0, 80)})`);
      ok(refundCalls() === 1, `buyer poll: CONTROL: its refund call was sent and Stripe holds it unanswered (${refundCalls()} request)`);
      const second = await poll();
      ok(second.status === 200 && second.body.refundOwed === true && refundCalls() === 1, `buyer poll: a second poll is answered from the record and starts no second refund call (${refundCalls()} request)`);
    } finally { rmSync(REC, { force: true }); }
  }

  rmSync(ISSUES, { force: true });
  ok((await read(false)).status === "ok", "control: once nothing is owed the word reads ok again");
  ok(slowest < READ_BOUND_MS / 2, `no status read waited on Stripe (slowest ${slowest} ms of ${READ_BOUND_MS} ms)`);
} finally {
  await srv.stop();
  restore();
}
if (fail) console.error(log().slice(-3000));
console.log(`\ntest-refund-owed-card: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
