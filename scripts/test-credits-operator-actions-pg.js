// Two operator actions on prepaid credits (src/server/operator-index.js), on the
// file stores and on a REAL Postgres:
//  - POST /__operator/credits/repay puts an owed credits debt back on its key's
//    balance exactly once: two requests and two processes at once, a retry after
//    a crash between the two writes, a key replaced in between. Other rails and
//    refunded, frozen or unknown keys are refused, and a dry run changes nothing.
//  - POST /__operator/credits/remove-result deletes a finished run's result: the
//    page and file answer 410 here and in another process.
// Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { fork, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireTestPg } from "./lib/test-pg.js";

const ME = fileURLToPath(import.meta.url);
const ROLE = process.argv[2];
if (!ROLE) {
  requireTestPg({ label: "test-credits-operator-actions-pg" });
  const results = ["file", "pg"].map((backend) => {
    const DIR = mkdtempSync(join(tmpdir(), `credits-actions-${backend}-`));
    const r = spawnSync(process.execPath, [ME, "suite"], {
      stdio: "inherit", timeout: 180_000,
      env: { ...process.env, REDIS_URL: "", ACTIONS_DIR: DIR, REFUND_DB_DIR: DIR, CREDITS_DIR: join(DIR, "credits"), ...(backend === "file" ? { STATE_DATABASE_URL: "" } : {}) },
    });
    rmSync(DIR, { recursive: true, force: true });
    return r.status;
  });
  process.exit(results.every((s) => s === 0) ? 0 : 1);
}

const DIR = process.env.ACTIONS_DIR;
const sdb = await import("../src/state-db.js");
const ledger = await import("../src/refund-ledger.js");
const { createCredits } = await import("../src/credits.js");
const { createTaskStore } = await import("../src/mcp-tasks.js");
const { createCreditsJobs } = await import("../src/credits-jobs.js");
const { repayCreditsDebt, REPAY_CLAIM_NOTE } = await import("../src/credits-repay.js");
const { default: express } = await import("express");
const stripe = { checkout: { sessions: { retrieve: async (id) => ({ id, mode: "payment", payment_status: "paid", payment_intent: `pi_${id}`, customer_details: { email: "a@x.example" }, metadata: { credits_pack: "credits-20" } }) } } };
const credits = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "credits"), log: () => {} });
await credits.ready();
await ledger.refundLedgerReady();
const store = createTaskStore({ dir: join(DIR, "jobs"), label: "jobs", log: () => {} });
await store.ready();
const jobs = createCreditsJobs({ store: () => store, loopback: null, baseUrl: "https://agent402.tools", log: () => {} });

if (ROLE === "replica") {
  // Another process on the same stores.
  process.on("message", async (m) => {
    if (m.repay) process.send(await repayCreditsDebt({ id: m.repay, live: true, credits }).catch((e) => ({ code: 0, body: String(e) })));
    else if (m.get) process.send({ got: await store.get(m.get) });
    else process.exit(0);
  });
  process.send({ ready: true });
} else {
  let pass = 0, fail = 0;
  const B = credits.backend;
  const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${B}: ${m}`); } else { fail++; console.error(`FAIL - ${B}: ${m}`); } };
  const { registerOperatorIndex } = await import("../src/server/operator-index.js");
  const app = express();
  const never = () => false;
  let repayer = credits;
  registerOperatorIndex(app, {
    BASE_URL: "https://agent402.tools", operatorAuthed: (req) => req.headers["x-operator-token"] === "t", operatorNotFound: (_q, res) => res.status(404).json({}),
    operatorDossier: null, operatorHeavyLimited: never, operatorLedgerLimited: never, creditsStore: () => repayer, creditsJobs: () => jobs,
  });
  jobs.mount(app);
  const server = await new Promise((r) => { const s = app.listen(0, "127.0.0.1", () => r(s)); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = async (path, body, token = "t") => { const r = await fetch(`${url}/__operator/credits/${path}`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": token }, body: JSON.stringify(body) }); return { code: r.status, ...(await r.json()) }; };
  const repay = (id, live = true) => post("repay", { id, live });
  const replica = fork(ME, ["replica"], { env: process.env });
  const said = () => new Promise((r) => replica.once("message", r));
  await said();

  let n = 0;
  const K = await credits.claim("cs_one");
  const owe = async (o = {}) => {
    const tx = `credits-hangup:${++n}`;
    await ledger.recordRefundOwed({ slug: "slow-video", network: "credits", wire: "credits", payer: K.keyId, priceUsd: 0.25, tx, httpStatus: 499, ...o });
    return ledger.refundByEvidence(tx).id;
  };
  const charge = async (k = K) => { const a = await credits.authorize(k.key, 0.25); await credits.settle(a.hash, a.heldMicro, "slow-video", null, a.holdId); };
  const row = (id) => ledger.refundRowFresh(id);
  // From the store itself: the file store's balance() may answer this process's copy.
  const bal = async () => { const r = (await credits.balanceRecords()).find((x) => x.keyId === K.keyId); return `${r.balanceMicro / 1e6}/${r.spentMicro / 1e6}`; };
  const history = async () => (await credits.historyFor(K.keyId, "a@x.example"));
  try {
    for (let i = 0; i < 8; i++) await charge();
    ok(await bal() === "18/2", `control: eight calls were charged (${await bal()})`);
    {
      const id = await owe();
      ok((await post("repay", { id, live: true }, "wrong")).code === 404 && (await repay("1")).code === 400 && (await repay(999)).code === 404, "no token, a malformed id and an unknown id are refused");
      const dry = await post("repay", { id });
      ok(dry.code === 200 && dry.live === false && dry.amountUsd === 0.25 && dry.balanceUsd === 18.25 && await bal() === "18/2" && (await row(id)).status === "owed", `a dry run says what it would do and changes nothing (${JSON.stringify(dry)})`);
      const from = Date.now() - 60_000, sales = (await credits.chargesBetween(from, Date.now() + 1)).length;
      const active = (await credits.balance(K.key)).lastUsedAt;
      const r = await repay(id), h = await history();
      ok(r.code === 200 && r.balanceUsd === 18.25 && await bal() === "18.25/1.75", `the owed amount is back on the balance and off the spend (${await bal()})`);
      ok((await row(id)).status === "paid" && h.rows[0].type === "repaid" && h.rows[0].amountUsd === 0.25 && h.byTool[0].spentUsd === 1.75, "the row is paid and the history says so");
      ok((await credits.chargesBetween(from, Date.now() + 1)).length === sales && sales === 8 && (await credits.balance(K.key)).lastUsedAt === active, "the charges tax is sourced by, and the owner's last activity, are as they were");
      ok((await repay(id)).code === 409 && await bal() === "18.25/1.75", "a paid row is never paid again");
    }
    {
      const id = await owe();
      const rs = await Promise.all([repay(id), repay(id), repay(id)]);
      ok(rs.some((r) => r.code === 200) && await bal() === "18.5/1.5" && (await row(id)).status === "paid", `three requests at once pay once (${rs.map((r) => r.code)}, ${await bal()})`);
    }
    for (let i = 0; i < 2; i++) {
      // Both processes past the claim: a request cut off after it, retried on two servers.
      const id = await owe();
      await ledger.claimRefundForSend(id, REPAY_CLAIM_NOTE);
      const other = said();
      replica.send({ repay: id });
      const rs = [await repay(id), await other];
      // The later one finds the row finished (200) or already paid (409).
      ok(rs.some((r) => r.code === 200) && rs.every((r) => [200, 409].includes(r.code)) && await bal() === (i ? "19/1" : "18.75/1.25") && (await row(id)).status === "paid", `two processes at once pay once (${rs.map((r) => r.code)}, ${await bal()})`);
    }
    {
      const id = await owe();
      repayer = { repayDebt: async (k, o) => { const r = await credits.repayDebt(k, o); if (o.write) throw new Error("the process died here"); return r; } };
      const cut = await repay(id);
      repayer = credits;
      ok(cut.code === 503 && await bal() === "19.25/0.75" && (await row(id)).status === "sending", "control: a crash after the money moved leaves the row unfinished");
      // The same debt, put back as owed by a person, on a key replaced since.
      await ledger.releaseStuckSend(id, "checked");
      const next = await credits.issueNewKey(K.keyId, "a@x.example");
      K.key = next.key;
      const r = await repay(id);
      ok(r.code === 200 && r.alreadyOnBalance === true && await bal() === "19.25/0.75" && (await row(id)).status === "paid", `the retry finishes the row and adds nothing (${JSON.stringify(r)})`);
    }
    {
      const tx = await owe({ network: "eip155:8453", wire: "x402" });
      const gone = await owe({ payer: "0123456789ab" });
      const old = await owe();
      const voided = await owe();
      await ledger.markRefundVoid(voided, "served on a resend");
      const sent = await owe();
      await ledger.claimRefundForSend(sent, "refund-run: claimed before broadcast");
      const year = 366 * 86_400_000;
      if (B === "pg") await sdb.stateQuery(`UPDATE ${sdb.stateDbSchema()}.refunds SET created_at = created_at - $2 WHERE id = $1`, [old, 5 * year]);
      else { const { default: Database } = await import("better-sqlite3"); const d = new Database(join(DIR, "agent402-refunds.db")); d.prepare("UPDATE refunds SET createdAt = createdAt - ? WHERE id = ?").run(5 * year, old); d.close(); }
      const rs = [];
      for (const id of [tx, gone, old, voided, sent]) rs.push(await repay(id));
      ok(rs.every((r) => r.code === 409 && r.error) && /not a credits debt/.test(rs[0].error) && /no key/.test(rs[1].error) && /unclaimed-property/.test(rs[2].error) && await bal() === "19.25/0.75", `another rail, an unknown key, a reported debt, a void one and one being sent are refused (${rs.map((r) => r.error).join("; ")})`);
      ok((await row(gone)).status === "owed" && (await row(sent)).status === "sending", "and their rows stay as they were");
    }
    {
      const F = await credits.claim("cs_two");
      await charge(F);
      const id = await owe({ payer: F.keyId });
      await ledger.claimRefundForSend(id, REPAY_CLAIM_NOTE);
      await credits.disableByPaymentIntent("pi_cs_two", "disputed", { disputeId: "dp_1" });
      const frozen = await repay(id);
      ok(frozen.code === 409 && /disputed/.test(frozen.error) && (await row(id)).status === "owed", `a frozen key is refused and its row is owed again (${frozen.error})`);
      const R = await credits.claim("cs_three");
      await charge(R);
      const rid = await owe({ payer: R.keyId });
      await credits.disableByPaymentIntent("pi_cs_three", "refunded", { amountRefundedCents: 2000, fullyRefunded: true });
      const back = await repay(rid);
      ok(back.code === 409 && /refunded/.test(back.error) && (await row(rid)).status === "owed", `so is a refunded key (${back.error})`);
    }

    // ---- a result taken down early -------------------------------------------------
    {
      const mk = async (extra) => (await store.create({ slug: "slow-video", extra })).taskId;
      const id = await mk({ paidFrom: "credits" }), other = await mk(null);
      const get = async (tail = "") => { const r = await fetch(`${url}/r/job/${id}${tail}`); return { code: r.status, text: await r.text() }; };
      ok((await post("remove-result", { id })).code === 409, "a run in progress has no result to remove");
      await store.complete(id, { httpStatus: 200, headers: {}, body: { text: "the private answer" } });
      await store.complete(other, { httpStatus: 200, headers: {}, body: { text: "x" } });
      const page = await get();
      const link = /<a href="(mailto:[^"]*)">Report this<\/a>/.exec(page.text)?.[1] || "";
      ok(page.code === 200 && /^mailto:help@agent402\.tools\?subject=Report%20a%20result&amp;body=/.test(link) && !link.includes(id) && !/googletagmanager|posthog/i.test(page.text), `the page has a report link that carries no id, and no analytics (${link})`);
      ok((await post("remove-result", { id }, "wrong")).code === 404 && (await get("/file")).code === 200, "without the token nothing is removed");
      ok((await post("remove-result", { id: other })).code === 404 && (await store.get(other))?.status === "completed", "a job of the same store that is not a credits result is left alone");
      ok((await post("remove-result", { id })).removed === true, "the result is removed");
      const p = await get(), f = await get("/file");
      ok(p.code === 410 && f.code === 410 && !/private answer/.test(p.text + f.text) && (await get()).code === 410, `the page and file answer 410 (${p.code}, ${f.code})`);
      const there = said();
      replica.send({ get: id });
      ok((await there).got === "expired", "and so it reads in another process");
      const left = B === "pg" ? JSON.stringify((await sdb.stateQuery(`SELECT body FROM ${sdb.stateDbSchema()}.records WHERE id = $1`, [id])).rows) : (await import("node:fs")).readFileSync(join(DIR, "jobs", `${id}.json`), "utf8");
      ok(left.includes(id) && !left.includes("private answer"), "its content is gone from the store");
      ok((await post("remove-result", { id })).code === 200 && (await post("remove-result", { id: "a".repeat(48) })).code === 404, "removing it again is harmless, and an unknown id is refused");
    }
  } catch (e) { fail++; console.error(`FAIL - ${B}: threw: ${e?.stack || e}`); }
  replica.send({ stop: true });
  if (B === "pg") await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${sdb.stateDbSchema()} CASCADE`).catch(() => {});
  console.log(`${B}: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
