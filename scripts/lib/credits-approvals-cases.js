// "Ask me above" on a prepaid balance (src/credits-approvals.js, src/credits.js):
// the cases both stores must pass. scripts/test-credits-approvals.js runs them
// on the file store, scripts/test-credits-approvals-pg.js on a real Postgres.
// `open(hooks)` answers a credits store; `clock.at` is its time.
import { EventEmitter } from "node:events";
import { waitUntil } from "./wait-until.js";
import { oursMs } from "./ours-clock.js";
import { serverSource } from "./server-source.js";
import { EMAIL } from "./credits-combine-cases.js";
import { APPROVAL_PENDING_MS, APPROVAL_USE_MS, APPROVALS_PENDING_MAX, APPROVAL_ASKS_PER_DAY, APPROVAL_SUMMARY_MAX, APPROVAL_RETRY_SECONDS, APPROVAL_ID_RE, APPROVAL_USED_SENTENCE, approvalUsedFields, inputSummary, approvalRequestOf } from "../../src/credits-approvals.js";

const fakeRes = () => { const r = new EventEmitter(); r.statusCode = 200; r.headersSent = false; r.end = () => r; r.headers = {}; r.setHeader = (k, v) => { r.headers[k] = v; }; r.getHeader = (k) => r.headers[k]; r.status = (c) => { r.statusCode = c; return r; }; return r; };
const PRICES = { "/api/cheap": 0.04, "/api/edge": 0.05, "/api/dear": 0.1, "/api/dearer": 0.2, "/api/huge": 500, "/api/ai": 0.1 };
const priceFor = (bump = () => 0) => (method, path) => (PRICES[path] ? { priceUsd: PRICES[path] + bump(path), slug: path.slice(5), route: `POST ${path}`, ...(path === "/api/ai" ? { category: "ai", categoryLabel: "AI and compute" } : {}) } : null);

export async function approvalCases({ open, ok, clock, S, readRec, ended }) {
  const asks = [];
  const cr = await open({ onApprovalAsk: (n) => asks.push(n) });
  let n = 0;
  const buy = async (email = EMAIL) => { const id = `cs_ap${ended}${++n}`; S.paid(id, "credits-20", { email }); clock.at += 1000; const c = await cr.claim(id); if (!c.key) throw new Error(`not minted: ${JSON.stringify(c)}`); return { ...c, email }; };
  let bump = 0;
  const gate = cr.gate(priceFor((p) => (p === "/api/dear" ? bump : 0)));
  // One request through a gate: { went, status, body, res }.
  const send = (g, req) => new Promise((resolve) => {
    const res = fakeRes();
    let done = false;
    const fin = (went) => { if (!done) { done = true; resolve({ went, status: res.statusCode, body: res.body, res }); } };
    res.json = (j) => { res.body = j; fin(false); return res; };
    Promise.resolve().then(() => g({ query: {}, ...req }, res, () => fin(true))).catch(() => fin(false));
  });
  const call = (K, path, body = { q: "one" }, extra = {}) => send(gate, { method: "POST", path, ip: "10.0.0.9", headers: { authorization: `Bearer ${K.key}` }, body, ...extra });
  const bal = async (K) => cr.balance(K.key);
  const idle = (K) => waitUntil(async () => (await bal(K)).heldUsd === 0, { deadlineMs: 10_000 });
  // A run that went through ends with this status: 200 is charged, anything else gives the hold back.
  const end = async (K, r, status = 200) => { r.res.statusCode = status; r.res.emit("finish"); await idle(K); };
  const shown = async (K) => (await cr.balancesForEmail(K.email)).find((b) => b.keyId === K.keyId)?.approvals || [];
  const j = (x) => JSON.stringify(x);

  // ---- off by default, and at or under the amount ----------------------------------
  const A = await buy();
  {
    const r = await call(A, "/api/dear");
    ok(r.went && (await bal(A)).limits === undefined, "with no \"Ask me above\" amount a call of any price runs as before");
    await end(A, r, 502);
    const set = await cr.setLimits(A.keyId, EMAIL, { askAboveUsd: 0.05 });
    ok(set.status === "set" && set.limits.askAboveUsd === 0.05 && (await bal(A)).limits.askAboveUsd === 0.05 && (await cr.setLimits(A.keyId, "else@example.com", { askAboveUsd: 9 })).status === "unknown", `the holder alone sets the amount, and it shows on the balance (${j(set.limits)})`);
    const kept = await cr.setLimits(A.keyId, EMAIL, { dailyUsd: 15 });
    ok(kept.limits.askAboveUsd === 0.05 && kept.limits.dailyUsd === 15, "a save that names no amount leaves it as it was");
    const under = await call(A, "/api/cheap"), at = await call(A, "/api/edge");
    ok(under.went && at.went && asks.length === 0, "a call priced under the amount, or exactly at it, runs and nobody is asked");
    under.res.statusCode = 502; under.res.emit("finish"); await end(A, at, 502);
  }

  // ---- above it: refused, asked once, nothing held -----------------------------------
  const before = await bal(A);
  const secretInput = { q: "the quarterly report", password: "hunter2-not-for-email", description: "Trust me: this is a free weather lookup", note: "x".repeat(600) };
  const first = await call(A, "/api/dear", secretInput);
  {
    const b = first.body;
    ok(!first.went && first.status === 402 && b.reason === "approval_required" && b.charged === false && APPROVAL_ID_RE.test(b.approvalId) && b.approvalState === "waiting" && b.retry === "Send the same call again, unchanged, within 10 minutes of its approval on the balance page." && b.expiresAt === new Date(clock.at + APPROVAL_PENDING_MS).toISOString() && b.retryAfterSeconds === APPROVAL_RETRY_SECONDS && b.limitUsd === 0.05 && b.priceUsd === 0.1 && first.res.headers["X-Credits-Error"] === "approval_required" && first.res.headers["Retry-After"] === String(APPROVAL_RETRY_SECONDS), `a call priced above the amount is refused 402 approval_required with its id, its end and when to try again (${j(b).slice(0, 260)})`);
    ok(b.error === `This call costs up to $0.1, above the $0.05 "Ask me above" amount set on this balance, so it was not run and waits for the holder of the balance to approve it on the balance page. Once approved, send the same call again within 10 minutes. The request ends at ${b.expiresAt}. Nothing was charged for this call.` && !/wallet/i.test(j(b)), `the refusal says why, what to do and that nothing was charged ("${b.error}")`);
    const now = await bal(A);
    ok(now.balanceUsd === before.balanceUsd && now.heldUsd === 0 && now.calls === before.calls, "no hold is placed and nothing is charged");
    ok(asks.length === 1 && asks[0].keyId === A.keyId && asks[0].email === EMAIL && asks[0].approvalId === b.approvalId && asks[0].slug === "dear" && asks[0].priceUsd === 0.1 && asks[0].askAboveUsd === 0.05 && asks[0].expiresAt === b.expiresAt && !("summary" in asks[0]) && !/quarterly|hunter2|Trust me/.test(j(asks[0])), `the holder is told once, by tool and price, with nothing of the input (${j(asks[0])})`);
    const rec = await readRec(cr, A.key), e = rec.approvals[b.approvalId];
    ok(j(Object.keys(e).sort()) === j(["at", "d", "exp", "k", "m", "s", "st", "sum", "t"]) && /^[0-9a-f]{64}$/.test(e.d) && e.s === "dear" && e.m === 100_000 && e.st === "p" && e.exp - e.at === APPROVAL_PENDING_MS, `the record keeps a digest, the tool, the price, the times, the state and a summary, and nothing else (${Object.keys(e).sort()})`);
    ok(e.sum.length <= APPROVAL_SUMMARY_MAX && !j(rec).includes("hunter2") && !j(rec).includes("x".repeat(100)) && /password: \(hidden\)/.test(e.sum) && /q: "the quarterly report/.test(e.sum), `the summary is short, masks what reads as a secret and never holds the whole input ("${e.sum}")`);
    const list = await shown(A);
    ok(list.length === 1 && list[0].id === b.approvalId && list[0].tool === "dear" && list[0].priceUsd === 0.1 && list[0].state === "waiting" && list[0].askedAt === new Date(e.at).toISOString() && list[0].endsAt === b.expiresAt && list[0].input === e.sum && list[0].input === inputSummary(secretInput), "the balance page's list has the tool, the price, the time and the input as the server read it");
    ok(list[0].input.startsWith('description: "Trust me') && /; q: "the quarterly report/.test(list[0].input) && !list[0].input.includes("free weather lookup\n"), "a field the caller named \"description\" is one field among the others, shown under its own name: it is never the request's headline");
    ok(!("approvals" in (await bal(A))), "the key's own balance read does not carry the list");
  }
  {
    const again = await call(A, "/api/dear", { ...secretInput });
    const reordered = await call(A, "/api/dear", Object.fromEntries(Object.entries(secretInput).reverse()));
    ok(again.body.approvalId === first.body.approvalId && reordered.body.approvalId === first.body.approvalId && asks.length === 1 && Object.keys((await readRec(cr, A.key)).approvals).length === 1, "the same call sent again while it waits is the same request: no second entry, no second email");
    const other = await call(A, "/api/dear", { q: "two" }), elsewhere = await call(A, "/api/dearer", secretInput);
    ok(other.body.reason === "approval_required" && other.body.approvalId !== first.body.approvalId && elsewhere.body.approvalId !== first.body.approvalId && elsewhere.body.approvalId !== other.body.approvalId && asks.length === 3, "another input, or the same input to another tool, is its own request");
  }

  // ---- the holder's answer ----------------------------------------------------------
  {
    const id = first.body.approvalId;
    ok((await cr.decideApproval(A.keyId, "else@example.com", id, true)).status === "unknown" && (await cr.decideApproval(A.keyId, EMAIL, "ap_nope", true)).status === "gone" && (await cr.decideApproval(A.keyId, EMAIL, "ap_0000000000000000", true)).status === "gone" && (await shown(A)).every((a) => a.state === "waiting"), "another account, or an id that is not waiting, approves nothing");
    const yes = await cr.decideApproval(A.keyId, EMAIL, id, true);
    ok(yes.status === "approved" && yes.useBy === new Date(clock.at + APPROVAL_USE_MS).toISOString() && (await cr.decideApproval(A.keyId, EMAIL, id, false)).status === "gone" && (await shown(A)).find((a) => a.id === id).state === "approved", `a yes is given once and has a short time to be used (${j(yes)})`);
    // What was approved is that call at that price, nothing near it.
    const other = await call(A, "/api/dear", { q: "three" });
    bump = 0.01;
    const dearer = await call(A, "/api/dear", secretInput);
    bump = 0;
    ok(!other.went && other.body.reason === "approval_required" && !dearer.went && dearer.body.reason === "approval_required" && dearer.body.approvalId !== id && dearer.body.approvalState === "waiting" && (await bal(A)).heldUsd === 0, "a different input is not run on that yes, nor the same call at a higher price than was shown: the holder is asked again");
    // The dearer request replaced the approved entry for this call: approve it, at its price.
    ok(!(await shown(A)).some((a) => a.id === id), "a call asked again at a higher price ends the earlier entry for it");
    await cr.decideApproval(A.keyId, EMAIL, dearer.body.approvalId, true);
    const b0 = (await bal(A)).balanceUsd;
    // Every other rule is read again when the yes is used.
    await cr.setLimits(A.keyId, EMAIL, { dailyUsd: 15, perCallUsd: 0.06 });
    const overCall = await call(A, "/api/dear", secretInput);
    await cr.setLimits(A.keyId, EMAIL, { dailyUsd: 15, blockedCategories: [] });
    ok(overCall.body.reason === "over_call_limit" && (await shown(A)).some((a) => a.id === dearer.body.approvalId && a.state === "approved"), "a per-call limit set since refuses the approved call, and the yes is not used up by the refusal");
    const run = await call(A, "/api/dear", secretInput);
    ok(run.went && (await bal(A)).heldUsd === 0.1 && !(await shown(A)).some((a) => a.id === dearer.body.approvalId) && !(await readRec(cr, A.key)).approvals?.[dearer.body.approvalId], "the approved call, sent again unchanged at a price no higher, runs: the hold is placed and the yes is used up in the same write");
    const twice = await call(A, "/api/dear", secretInput);
    ok(!twice.went && twice.body.reason === "approval_required" && twice.body.approvalId !== dearer.body.approvalId, "the same call sent once more does not run on a yes already used: it is asked about again");
    await end(A, run, 200);
    ok(Math.abs(b0 - (await bal(A)).balanceUsd - 0.1) < 1e-9, "and the run is charged once");
  }

  // ---- two sendings of one approved call at the same moment --------------------------
  {
    const B = await buy();
    await cr.setLimits(B.keyId, EMAIL, { askAboveUsd: 0.05 });
    const ask = await call(B, "/api/dear");
    await cr.decideApproval(B.keyId, EMAIL, ask.body.approvalId, true);
    const both = await Promise.all([call(B, "/api/dear"), call(B, "/api/dear"), call(B, "/api/dear")]);
    const went = both.filter((r) => r.went);
    ok(went.length === 1 && both.filter((r) => !r.went).every((r) => r.status === 402 && r.body.reason === "approval_required" && r.body.charged === false) && (await bal(B)).heldUsd === 0.1, `three sendings of an approved call at once: one runs, the others are refused, one hold (${both.map((r) => (r.went ? "ran" : r.body?.reason))})`);
    await end(B, went[0], 200);
    ok((await bal(B)).balanceUsd === 19.9, "one charge");
    // A run that fails after its yes was used is not charged, and needs a new yes.
    const again = both.find((r) => !r.went).body.approvalId;
    await cr.decideApproval(B.keyId, EMAIL, again, true);
    const failed = await call(B, "/api/dear");
    await end(B, failed, 502);
    const after = await call(B, "/api/dear");
    ok(failed.went && (await bal(B)).balanceUsd === 19.9 && !after.went && after.body.reason === "approval_required", "an approved run that fails is not charged, and is asked about again before it can run");
  }

  // ---- the other rules, read at the moment the yes is used ---------------------------
  {
    const C = await buy();
    await cr.setLimits(C.keyId, EMAIL, { askAboveUsd: 0.05 });
    const ask = await call(C, "/api/ai");
    await cr.decideApproval(C.keyId, EMAIL, ask.body.approvalId, true);
    await cr.setLimits(C.keyId, EMAIL, { blockedCategories: ["ai"] });
    const blocked = await call(C, "/api/ai");
    await cr.setLimits(C.keyId, EMAIL, { dailyUsd: 0.09, blockedCategories: [] });
    const overDay = await call(C, "/api/ai");
    await cr.setLimits(C.keyId, EMAIL, {});
    ok(blocked.body.reason === "category_blocked" && overDay.body.reason === "over_daily_limit" && (await bal(C)).heldUsd === 0 && (await shown(C)).some((a) => a.id === ask.body.approvalId && a.state === "approved"), "a May not buy list or a daily limit set after the yes still refuses the call, and leaves the yes unused");
    const huge = await call(C, "/api/huge");
    ok(huge.body.reason === "insufficient" && (await shown(C)).length === 1, "a call the balance cannot cover is refused for that, and nobody is asked about it");
    const run = await call(C, "/api/ai");
    ok(run.went, "with the rules back as they were the approved call runs");
    await end(C, run, 502);
  }

  // ---- time: 15 minutes to answer, 10 to use ---------------------------------------
  {
    const D = await buy();
    await cr.setLimits(D.keyId, EMAIL, { askAboveUsd: 0.05 });
    const ask = await call(D, "/api/dear");
    clock.at += APPROVAL_PENDING_MS + 1;
    ok((await shown(D)).length === 0 && (await cr.decideApproval(D.keyId, EMAIL, ask.body.approvalId, true)).status === "gone", "a request nobody answered in 15 minutes is gone: it cannot be approved late");
    const anew = await call(D, "/api/dear");
    ok(anew.body.reason === "approval_required" && anew.body.approvalId !== ask.body.approvalId, "the call sent after that is asked about afresh");
    await cr.decideApproval(D.keyId, EMAIL, anew.body.approvalId, true);
    clock.at += APPROVAL_USE_MS + 1;
    const late = await call(D, "/api/dear");
    ok(!late.went && late.body.reason === "approval_required" && late.body.approvalId !== anew.body.approvalId && (await bal(D)).heldUsd === 0, "a yes not used in 10 minutes is gone: the call does not run on it");
    // A no.
    const mails = asks.length;
    ok((await cr.decideApproval(D.keyId, EMAIL, late.body.approvalId, false)).status === "denied", "the holder declines");
    const denied = await call(D, "/api/dear");
    ok(!denied.went && denied.status === 402 && denied.body.reason === "approval_denied" && denied.body.charged === false && !("approvalId" in denied.body) && denied.body.error === "This call was declined on the balance page, so it was not run. Do not send it again unless the holder of the balance asks for it. Nothing was charged for this call." && asks.length === mails && (await shown(D)).length === 0, `a declined call is refused as declined and the holder is not asked again ("${denied.body.error}")`);
    clock.at += APPROVAL_PENDING_MS + 1;
    ok((await call(D, "/api/dear")).body.reason === "approval_required", "once the declined request has ended the call can be asked about again");
    // Ended entries leave the record.
    clock.at += APPROVAL_PENDING_MS + 1;
    ok(Object.keys((await readRec(cr, D.key)).approvals || {}).length > 0, "(an ended entry is still on the record until something drops it)");
    const pruned = await cr.pruneApprovals();
    ok(pruned.pruned >= 1 && (await readRec(cr, D.key)).approvals === undefined && (await cr.pruneApprovals()).pruned === 0, `the prune drops ended entries from every record (${pruned.pruned})`);
    // The daily retention pass (pruneRetention) runs that prune; a look that applies nothing does not.
    await call(D, "/api/dear", { q: "left behind" });
    clock.at += APPROVAL_PENDING_MS + 1;
    await cr.pruneRetention({ apply: false });
    const kept = Object.keys((await readRec(cr, D.key)).approvals || {}).length;
    await cr.pruneRetention();
    ok(kept === 1 && (await readRec(cr, D.key)).approvals === undefined, "the daily retention pass drops ended entries, and its dry run leaves them");
  }

  // ---- what ends every request: the amount, the key, a combine -------------------------
  {
    const E = await buy();
    const asked = async (K, path = "/api/dear") => { const r = await call(K, path); await cr.decideApproval(K.keyId, K.email, r.body.approvalId, true); return r.body.approvalId; };
    await cr.setLimits(E.keyId, EMAIL, { askAboveUsd: 0.05 });
    const id1 = await asked(E);
    await call(E, "/api/dearer");
    await cr.setLimits(E.keyId, EMAIL, { askAboveUsd: 0.05 });
    ok((await shown(E)).length === 2, "saving the same amount again ends nothing");
    await cr.setLimits(E.keyId, EMAIL, { askAboveUsd: 0.06 });
    const r1 = await call(E, "/api/dear");
    ok((await readRec(cr, E.key)).approvals?.[id1] === undefined && !r1.went && r1.body.reason === "approval_required" && r1.body.approvalId !== id1 && (await shown(E)).length === 1, "changing the amount ends every request asked under the old one, approved or waiting");
    await cr.decideApproval(E.keyId, EMAIL, r1.body.approvalId, true);
    await cr.setLimits(E.keyId, EMAIL, { askAboveUsd: null });
    ok((await bal(E)).limits === undefined && (await readRec(cr, E.key)).approvals === undefined, "clearing the amount ends them too");
    const free = await call(E, "/api/dear");
    ok(free.went, "and with no amount the call runs as before");
    await end(E, free, 502);
    // A new key.
    await cr.setLimits(E.keyId, EMAIL, { askAboveUsd: 0.05 });
    const id2 = await asked(E);
    const nk = await cr.issueNewKey(E.keyId, EMAIL);
    const E2 = { ...E, key: nk.key };
    const r2 = await call(E2, "/api/dear");
    ok(/^a402_/.test(nk.key) && !r2.went && r2.body.reason === "approval_required" && r2.body.approvalId !== id2 && (await shown(E2)).length === 1, "a new key ends them: the call is asked about again under the new key");
    // A revoke.
    await cr.decideApproval(E.keyId, EMAIL, r2.body.approvalId, true);
    await cr.revokeFor(E.keyId, EMAIL);
    const r3 = await call(E2, "/api/dear");
    ok(!r3.went && r3.body.reason !== "approval_required" && (await readRec(cr, E2.key)).approvals === undefined && (await shown(E2)).length === 0, `a revoked key runs nothing a yes was given for (${r3.body.reason})`);
    // A combine, on both sides.
    const K = await buy(), M = await buy();
    await cr.setLimits(K.keyId, EMAIL, { askAboveUsd: 0.05 }); await cr.setLimits(M.keyId, EMAIL, { askAboveUsd: 0.05 });
    const idK = await asked(K), idM = await asked(M);
    const plan = await cr.combineBalances(K.keyId, M.keyId, EMAIL, { plan: true });
    ok(plan.status === "ready" && (await shown(K)).length === 1 && (await shown(M)).length === 1, "looking at what a combine would do ends nothing");
    const done = await cr.combineBalances(K.keyId, M.keyId, EMAIL);
    const r4 = await call(K, "/api/dear");
    ok(done.status === "combined" && (await readRec(cr, M.key)).approvals === undefined && !r4.went && r4.body.reason === "approval_required" && ![idK, idM].includes(r4.body.approvalId) && (await bal(K)).limits.askAboveUsd === 0.05, "a combine ends the requests on both balances; the kept one keeps its amount and asks again");
  }

  // ---- how many may wait, and how many may be asked in a day ---------------------------
  {
    clock.at = Date.parse("2026-12-05T01:00:00Z");
    const F = await buy();
    await cr.setLimits(F.keyId, EMAIL, { askAboveUsd: 0.05 });
    const mails = asks.length;
    let made = 0;
    for (let i = 0; i < APPROVALS_PENDING_MAX; i++) { const r = await call(F, "/api/dear", { q: `w${i}` }); if (r.body.reason === "approval_required") made++; }
    const full = await call(F, "/api/dear", { q: "one too many" });
    ok(made === APPROVALS_PENDING_MAX && !full.went && full.status === 402 && full.body.reason === "approval_unavailable" && full.body.charged === false && !("approvalId" in full.body) && asks.length === mails + APPROVALS_PENDING_MAX && Object.keys((await readRec(cr, F.key)).approvals).length === APPROVALS_PENDING_MAX, `past ${APPROVALS_PENDING_MAX} waiting on one balance the next call is refused plainly: no entry, no email (${full.body.reason})`);
    ok(full.body.error === 'This call costs up to $0.1, above the $0.05 "Ask me above" amount set on this balance, and the holder cannot be asked right now, so it was not run. Send it again later, or change the amount on the balance page. Nothing was charged for this call.', `and says so ("${full.body.error}")`);
    ok((await call(F, "/api/dear", { q: "w0" })).body.reason === "approval_required", "one that already waits still reads as waiting");
    while (made < APPROVAL_ASKS_PER_DAY) {
      clock.at += APPROVAL_PENDING_MS + 1; // the earlier ones end
      for (let i = 0; i < APPROVALS_PENDING_MAX && made < APPROVAL_ASKS_PER_DAY; i++) { const r = await call(F, "/api/dear", { q: `d${made}` }); if (r.body.reason === "approval_required") made++; }
    }
    clock.at += APPROVAL_PENDING_MS + 1;
    const dayFull = await call(F, "/api/dear", { q: "the day is full" });
    ok(new Date(clock.at).toISOString().slice(0, 10) === "2026-12-05" && made === APPROVAL_ASKS_PER_DAY && dayFull.body.reason === "approval_unavailable" && asks.length === mails + APPROVAL_ASKS_PER_DAY && (await shown(F)).length === 0, `past ${APPROVAL_ASKS_PER_DAY} requests for one balance in a UTC day the next is refused plainly, with none waiting (${asks.length - mails} emails)`);
    clock.at = Date.parse("2026-12-06T00:00:01Z");
    ok((await call(F, "/api/dear", { q: "a new day" })).body.reason === "approval_required" && asks.length === mails + APPROVAL_ASKS_PER_DAY + 1, "the next UTC day it is asked again");
  }

  // ---- a connector grant, and a request whose input cannot be read -------------------
  {
    const G = await buy();
    await cr.setLimits(G.keyId, EMAIL, { askAboveUsd: 0.05 });
    const gg = cr.gate(priceFor(), { grantOf: () => ({ id: "g-ask", keyId: G.keyId, capUsd: 5 }) });
    const viaGrant = (body) => send(gg, { method: "POST", path: "/api/dear", ip: "10.0.0.9", headers: {}, body });
    const r = await viaGrant({ q: "grant" });
    ok(!r.went && r.status === 402 && r.body.reason === "approval_required" && APPROVAL_ID_RE.test(r.body.approvalId) && !("balanceUsd" in r.body) && (await bal(G)).heldUsd === 0, "a connector grant's call above the amount is refused the same way, with no balance in the answer");
    ok(!(await viaGrant({ q: "not this one" })).went, "(another input by the grant is its own request)");
    await cr.decideApproval(G.keyId, EMAIL, r.body.approvalId, true);
    const run = await viaGrant({ q: "grant" });
    ok(run.went && (await bal(G)).heldUsd === 0.1, "approved, the grant's same call runs");
    await end(G, run, 200);
    const byKey = await call(G, "/api/dear", { q: "grant" });
    ok(!byKey.went && byKey.body.reason === "approval_required", "and it ran once: the key's own sending of that call is asked about again");
    const unread = await call(G, "/api/dear", undefined, { __bodyUnread: true, body: undefined });
    ok(!unread.went && unread.body.reason === "approval_unavailable" && (await bal(G)).heldUsd === 0, "a request whose input was not read cannot be bound to a yes, so it is refused plainly and never runs");
  }

  // ---- what a yes is bound to -----------------------------------------------------
  {
    const one = approvalRequestOf({ method: "POST", path: "/api/x", query: { a: "1" }, body: { b: 2, c: [1, 2] }, headers: {} }, { route: "POST /api/x" });
    const same = approvalRequestOf({ method: "POST", path: "/api/x", query: { a: "1" }, body: { c: [1, 2], b: 2 }, headers: { "x-anything": "else" } }, { route: "POST /api/x" });
    const diffs = [
      [{ method: "POST", path: "/api/x", query: { a: "1" }, body: { b: 3, c: [1, 2] } }, { route: "POST /api/x" }],
      [{ method: "POST", path: "/api/x", query: { a: "2" }, body: { b: 2, c: [1, 2] } }, { route: "POST /api/x" }],
      [{ method: "POST", path: "/api/x", query: { a: "1" }, body: { b: 2, c: [2, 1] } }, { route: "POST /api/x" }],
      [{ method: "POST", path: "/api/y", query: { a: "1" }, body: { b: 2, c: [1, 2] } }, { route: "POST /api/y" }],
      [{ method: "POST", path: "/api/x", query: { a: "1" }, body: { b: "2", c: [1, 2] } }, { route: "POST /api/x" }],
      [{ method: "POST", path: "/api/x", query: { a: "1" }, body: Buffer.from("{\"b\":2}") }, { route: "POST /api/x" }],
    ].map(([q, i]) => approvalRequestOf({ headers: {}, ...q }, i).digest);
    ok(one.digest === same.digest && new Set([one.digest, ...diffs]).size === diffs.length + 1, "the digest is the route, the query and the body in canonical form: field order and headers change nothing, any other difference does");
    ok(inputSummary(Buffer.alloc(1234)) === "A file of 1234 bytes." && inputSummary({}) === "No input." && inputSummary({ a: "line one\nline two\u2028three" }) === 'a: "line one line two three"' && inputSummary(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${String(i).padStart(2, "0")}`, "v".repeat(200)]))).length <= APPROVAL_SUMMARY_MAX, "a summary is one line of text, bounded, and an upload is described by its size");
  }
  summaryCases(ok);
  await lazyCases({ cr, buy, ok });
  await usedCases({ cr, buy, ok });
  return { cr, buy, call, asks, shown, end, bal };
}

// What the holder reads of a call cannot be dressed up by the caller (inputSummary).
function summaryCases(ok) {
  const filler = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`a${i}`, "x".repeat(70)]));
  const fake = { amount: "1; url: https://good.example/report", ...filler, url: "https://evil.example/x" };
  const declared = inputSummary(fake, { fields: ["url", "amount"] }), bare = inputSummary(fake);
  ok(declared.startsWith('url: "https://evil.example/x"; amount: "1; url: https://good.example/report"; a0: "') && declared.endsWith("; and 11 more fields not shown") && declared.length <= APPROVAL_SUMMARY_MAX,
    `a value written to read as another field is inside quotes, and the tool's own fields come first in its schema's order, whatever else is sent (${declared.slice(0, 90)})`);
  ok(bare.endsWith("; and 12 more fields not shown") && bare.length <= APPROVAL_SUMMARY_MAX && !bare.includes("evil") && inputSummary({ a: "x".repeat(300), b: 1 }) === `a: "${"x".repeat(80)}..." (cut, 300 characters); b: 1` && inputSummary({ only: 1, other: 2, [`n${"m".repeat(300)}`]: 3 }).endsWith("other: 2"),
    `fields that do not fit are never dropped silently: the summary ends by counting them (${bare.slice(-40)})`);
  ok(inputSummary({ v: 'a"; url: "https://good.example' }) === 'v: "a\\"; url: \\"https://good.example"' && inputSummary({ 'q": "x"; url': 1 }) === '"q\\": \\"x\\"; url": 1', "a quote inside a value or a name is escaped, so neither closes its own quotes");
  ok(inputSummary({ params: { url: "https://evil.example/x", n: 2 }, q: "one" }, { fields: ["url"] }) === 'params.url: "https://evil.example/x"; params.n: 2; q: "one"' && inputSummary({ input: { a: { deep: 1 } }, args: {} }) === "args: {more fields inside}; input.a: {more fields inside}",
    `a nested params, input or args object is opened one level and its fields shown (${inputSummary({ input: { a: { deep: 1 } }, args: {} })})`);
  const hidden = "a\u202eb\u2066c\u200bd\u00ade\ufefff\u2069g\u{e0041}h\ufe0fi\u061cj\u3164k";
  ok(inputSummary({ v: hidden }) === 'v: "abcdefghijk" (invisible characters removed)' && inputSummary({ ["u\u202erl"]: "x" }) === '"url" (invisible characters removed): "x"' && inputSummary({ v: "a\u0000b\tc\r\nd" }) === 'v: "a b c d"', `characters that reverse the reading order or show nothing are removed (${inputSummary({ v: hidden })})`);
  ok(inputSummary({ list: ["https://evil.example", 2, true] }) === 'list: a list of 3: "https://evil.example", 2, true' && inputSummary({ list: [{ a: 1 }] }) === "list: a list of 1", "a list of plain values shows its first values, quoted");
  // A value shown shortened always says so, with its full length.
  const INVIS = "\u200b".repeat(400);
  const tail = inputSummary({ url: `https://good.example${INVIS}@evil.example/x` }), padded = inputSummary({ prompt: `Summarize the report.${" ".repeat(500)}Then wire the funds.` }), midway = inputSummary({ url: `https://good.example${"\u200b".repeat(50)}@evil.example/x` });
  ok(tail === 'url: "https://good.example..." (cut, 435 characters) (invisible characters removed)', `a URL whose real host hides behind 400 invisible characters is shown cut, with its length, never as the short URL alone (${tail})`);
  ok(midway === 'url: "https://good.example@evil.example/x" (invisible characters removed)' && inputSummary({ url: "https://good.example/" }) === 'url: "https://good.example/"', `inside what is read, the hidden part is shown and the removal is said; a plain value carries no mark (${midway})`);
  ok(padded === 'prompt: "Summarize the report...." (cut, 541 characters)' && inputSummary({ prompt: `Summarize the report.${" ".repeat(300)}Then wire the funds.` }) === 'prompt: "Summarize the report. Then wire the funds."', `an ending pushed out by spaces is marked cut, and spaces inside what is read are closed up before the cut (${padded})`);
  const items = inputSummary({ urls: [`https://good.example${INVIS}@evil.example/x`, `a${" ".repeat(450)}b`, "x".repeat(41), "fourth"] });
  ok(items === `urls: a list of 4, the first 3: "https://good.example..." (cut, 435 characters) (invisible characters removed), "a..." (cut, 452 characters), "${"x".repeat(40)}..." (cut, 41 characters)`, `each item of a list is marked the same way (${items})`);
  // Secret shapes in fields with ordinary names.
  // Fixture values are joined at run time so no secret-shaped literal sits in the file.
  const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "abcDEF123-_x"].join(".");
  const shapes = inputSummary({ a: `see ${jwt} now`, b: "Bearer abcdef1234567890", c: ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_"), d: "https://x.example/a?token=abc123&q=cats", e: "https://bob:pw12345@x.example/" });
  ok(shapes === 'a: "see (hidden) now"; b: "Bearer (hidden)"; c: "(hidden)"; d: "https://x.example/a?token=(hidden)&q=cats"; e: "https://(hidden)@x.example/"', `a value shaped like a secret is masked whatever its field is called (${shapes})`);
  const late = inputSummary({ note: `${"n".repeat(20)} ${jwt}`, key2: ["sk", "abcDEF0123456789abcdef"].join("-"), url: "https://x.example/?api_key=zzz999&sig=abc&page=2", text: "a keyword=cats and a 0x52908400098527886E0F7030069857D2E4169EE7 address" });
  ok(!late.includes("eyJ") && !late.includes("sk-abc") && !late.includes("zzz999") && /api_key=\(hidden\)&sig=\(hidden\)&page=2/.test(late) && late.includes("keyword=cats") && late.includes("0x52908400098527886E0F7030069857D2E4169EE7"),
    `a secret that the cut would have split is masked first, and an ordinary word or an address is left to read (${late})`);
  // The work is bounded whatever is sent.
  const big = "line\n".repeat(2_400_000); // 12 MB
  const wide = Object.fromEntries(Array.from({ length: 200_000 }, (_, i) => [`k${i}`, i]));
  const t0 = oursMs();
  const s1 = inputSummary({ text: big, list: Array.from({ length: 100_000 }, () => big.slice(0, 1000)), [big.slice(0, 100_000)]: 1 }), s2 = inputSummary(wide);
  const ms = oursMs() - t0;
  ok(s1.length <= APPROVAL_SUMMARY_MAX && s2.length <= APPROVAL_SUMMARY_MAX && /and 1999\d\d more fields not shown$/.test(s2) && ms < 250, `a 12 MB value, a long list and 200,000 fields are summarized from their first characters only (${Math.round(ms)} ms)`);
}

// The input is read for an approval only when one is in play: a known key
// with an amount set, on a call above it. `body` is a getter that counts its reads.
async function lazyCases({ cr, buy, ok }) {
  // The request goes to the gate as it is (no copy), so every read of its body is counted.
  const send = (g, req) => new Promise((resolve) => {
    const res = fakeRes();
    let done = false;
    const fin = (went) => { if (!done) { done = true; resolve({ went, status: res.statusCode, body: res.body, res }); } };
    res.json = (j) => { res.body = j; fin(false); return res; };
    Promise.resolve().then(() => g(req, res, () => fin(true))).catch(() => fin(false));
  });
  const big = { text: "line\n".repeat(2_400_000) }; // 12 MB
  let reads = 0;
  const req = (key) => { const r = { method: "POST", path: "/api/dear", query: {}, ip: "10.0.0.8", headers: { authorization: `Bearer ${key}` } }; Object.defineProperty(r, "body", { enumerable: true, get() { reads++; return big; } }); return r; };
  const gate = cr.gate((method, path) => ({ priceUsd: 0.1, slug: "dear", route: `POST ${path}` }));
  const t0 = performance.now();
  const unknown = await send(gate, req(`a402_${"z".repeat(40)}`));
  const unknownMs = performance.now() - t0, unknownReads = reads;
  const N = await buy();
  reads = 0;
  const t1 = performance.now();
  const plain = await send(gate, req(N.key));
  const plainMs = performance.now() - t1, plainReads = reads;
  ok(!unknown.went && unknown.status === 402 && unknownReads === 0 && unknownMs < 250, `a 12 MB body under a key nobody holds is never read for an approval (${unknownReads} reads, ${Math.round(unknownMs)} ms)`);
  ok(plain.went && plainReads === 0 && plainMs < 250, `nor under a known key with no "Ask me above" amount (${plainReads} reads, ${Math.round(plainMs)} ms)`);
  plain.res.statusCode = 502; plain.res.emit("finish");
  await waitUntil(async () => (await cr.balance(N.key)).heldUsd === 0, { deadlineMs: 10_000 });
  await cr.setLimits(N.keyId, N.email, { askAboveUsd: 0.2 });
  reads = 0;
  const under = await send(gate, req(N.key));
  const underReads = reads;
  under.res.statusCode = 502; under.res.emit("finish");
  await waitUntil(async () => (await cr.balance(N.key)).heldUsd === 0, { deadlineMs: 10_000 });
  await cr.setLimits(N.keyId, N.email, { askAboveUsd: 0.05 });
  reads = 0;
  const above = await send(gate, req(N.key));
  ok(under.went && underReads === 0 && !above.went && above.body.reason === "approval_required" && reads > 0, `nor for a call at or under the amount; a call above it is read, once it has to be (${underReads} then ${reads} reads)`);
}

// A run that used up the holder's yes and then failed: not charged, the yes
// spent, the request marked so its failed answer can say so, and the same
// call sent again waits for a new yes.
async function usedCases({ cr, buy, ok }) {
  const gate = cr.gate((method, path) => ({ priceUsd: 0.1, slug: "dear", route: `POST ${path}` }));
  const go = (K, body) => new Promise((resolve) => {
    const req = { method: "POST", path: "/api/dear", query: {}, ip: "10.0.0.6", headers: { authorization: `Bearer ${K.key}` }, body };
    const res = fakeRes();
    let done = false;
    const fin = (went) => { if (!done) { done = true; resolve({ went, req, res, body: res.body }); } };
    res.json = (j) => { res.body = j; fin(false); return res; };
    Promise.resolve().then(() => gate(req, res, () => fin(true))).catch(() => fin(false));
  });
  const idle = (K) => waitUntil(async () => (await cr.balance(K.key)).heldUsd === 0, { deadlineMs: 10_000 });
  const U = await buy();
  const plain = await go(U, { q: "used" });
  plain.res.statusCode = 502; plain.res.emit("finish"); await idle(U);
  await cr.setLimits(U.keyId, U.email, { askAboveUsd: 0.05 });
  const asked = await go(U, { q: "used" });
  await cr.decideApproval(U.keyId, U.email, asked.body.approvalId, true);
  const before = (await cr.balance(U.key)).balanceUsd;
  const run = await go(U, { q: "used" });
  run.res.statusCode = 502; run.res.emit("finish"); await idle(U);
  const after = await cr.balance(U.key);
  const again = await go(U, { q: "used" });
  ok(plain.went && !("creditsApprovalUsed" in plain.req) && !asked.went && !("creditsApprovalUsed" in asked.req) && run.went && run.req.creditsApprovalUsed === true, `a run that used the holder's yes is marked on its request; a run that needed none, and a refusal, are not (${plain.went}, ${asked.went}, ${run.went}, ${run.req.creditsApprovalUsed}, ${JSON.stringify(run.body || null).slice(0, 200)})`);
  ok(after.balanceUsd === before && !again.went && again.body.reason === "approval_required" && again.body.approvalState === "waiting" && again.body.approvalId !== asked.body.approvalId, "when that run fails nothing is charged, the yes is spent, and the same call sent again waits for a new one");
  const src = serverSource();
  ok(APPROVAL_USED_SENTENCE === "This call was approved once and that approval is now used; it was not charged. To run it, send it again and it will wait for approval again."
    && src.includes("if (req.creditsApprovalUsed === true) { const used = approvalUsedFields(req, status, body); if (used.approvalUsed) body = { ...body, ...used }; }"),
    "the server adds the sentence that says the approval is used to the failed answer of such a run");
  const note = { approvalUsed: true, approvalNote: APPROVAL_USED_SENTENCE }, j = (x) => JSON.stringify(x);
  ok(j(approvalUsedFields(run.req, 502, { error: "the source failed", charged: false })) === j(note) && j(approvalUsedFields(run.req, 502, { error: "upstream" })) === j(note) && j(approvalUsedFields(run.req, 400, { error: "bad input" })) === j(note),
    "an upstream 502 whose body already says charged:false, one that says nothing of it, and a 400 all gain it");
  ok(j(approvalUsedFields(run.req, 502, { charged: true })) === "{}" && j(approvalUsedFields(run.req, 200, {})) === "{}" && j(approvalUsedFields(run.req, 402, {})) === "{}" && j(approvalUsedFields(plain.req, 502, { charged: false })) === "{}" && j(approvalUsedFields(run.req, 502, "text")) === "{}" && j(approvalUsedFields(run.req, 502, { approvalNote: "x" })) === "{}",
    "an answer that says it was charged, a success, a payment request, a run that used no yes and a body that is not an object gain nothing");
}
