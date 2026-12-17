#!/usr/bin/env node
// One rule for whether an answer is charged (src/chargeable-answer.js): a
// success, any status from 200 to 399, the rule the installed x402 middleware
// settles by. The settlement-accounting review's INFO finding: the credits
// debit read exactly 200 while x402 settled any answer under 400, so a paid
// success that is not a plain 200 (a 2xx or 3xx a handler or a wrapper sets)
// would be charged on x402 and served free on credits. The rails now
// share x402's rule, in the direction that never serves a paid success free.
//
//   1. The predicate.
//   2. The guard: every rail that decides a charge from the answer reads the
//      predicate, none compares the status itself, and x402 is not narrowed.
//   3. Credits (the gate, in process): every success status is debited;
//      control: a 200 is debited, an error answer is released.
//   4. x402 and Tempo (a paid boot, scripts/lib/paid-wires-rig.js, with a
//      preload that answers the status a request names): every success status
//      is charged once, exactly as x402 charged it on main; controls: a 200 is
//      charged, a 400 is not; a conditional GET to a tool route is answered in
//      full (src/full-answer.js) and charged once.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { isChargeableAnswer, isBookedAnswer, CHARGEABLE_MIN, CHARGEABLE_END } from "../src/chargeable-answer.js";
import { createCredits } from "../src/credits.js";

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
// Every success status a response can carry: the 2xx a handler may set, a
// partial answer, the redirects and a 304.
const SUCCESS = [201, 202, 204, 206, 301, 302, 304];

// --- 1. the predicate ----------------------------------------------------------------
ok(CHARGEABLE_MIN === 200 && CHARGEABLE_END === 400 && [200, ...SUCCESS, 399].every(isChargeableAnswer), "every success from 200 to 399 is charged");
ok([undefined, null, NaN, "x", 199, 400, 402, 404, 499, 500, 503, 200.5].every((s) => !isChargeableAnswer(s)), "no error answer, and nothing unreadable, is charged");

// --- 2. the guard --------------------------------------------------------------------
const src = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
for (const f of ["src/credits.js", "src/mpp-sessions.js", "src/mpp-tempo.js", "src/mpp-stripe.js"]) {
  const s = src(f);
  const own = s.split("\n").map((l, i) => [l, i + 1]).filter(([l]) => !/^\s*(\/\/|\*)/.test(l) && /res\??\.statusCode\s*(===?\s*200|>=\s*400|<\s*400|!==?\s*200)\b/.test(l));
  ok(/from "\.\/chargeable-answer\.js"/.test(s) && own.length === 0, `${f} decides its charge by the shared rule (${own.map(([, n]) => n).join(", ") || "no status compared by hand"})`);
}
ok(/\(req\.tempoSettled \|\| req\.stripeSettled\) && !isChargeableAnswer\(res\.statusCode\)/.test(src("src/server.js")), "the debt a Tempo or card charge books for an error answer reads the same rule");
// The MPP session hold is the one narrower rule: kept on a final 200 only,
// the answer the sale booking books (a kept 3xx would be a charge no book reads).
ok(isBookedAnswer(200) && [201, 204, 206, 301, 302, 304, 399, 400, 500, undefined].every((s) => !isBookedAnswer(s)), "the booked answer is exactly 200");
ok(/isBookedAnswer\(res\?\.statusCode\)/.test(src("src/mpp-sessions.js")) && /isBookedAnswer\(res\.statusCode\) && !isStoredAnswer\(res\)\) \{/.test(src("src/mpp-sessions.js")) && !/isChargeableAnswer/.test(src("src/mpp-sessions.js")), "the MPP session hold is kept by the booked rule, not the wider charge rule");
ok(/if \(isBookedAnswer\(res\.statusCode\)\) \{\n\s+const powAccepted/.test(src("src/server.js")), "the server's sale booking reads the same booked rule");
ok(!/answer_not_chargeable|registerChargeableAnswerSettleHook/.test(src("src/payments.js")), "x402 settles by its own rule: no hook cancels the settle of a success");

// --- 3. credits ----------------------------------------------------------------------
{
  const DIR = join("/tmp", `test-chargeable-credits-${process.pid}`);
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* first run */ }
  const sessions = { cs_paid: { id: "cs_paid", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "c@x.com" }, metadata: { credits_pack: "credits-20" } } };
  const stripe = { checkout: { sessions: { create: async () => ({ id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } } };
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, onDebit: () => {}, onLoad: () => {}, log: () => {} });
  const { key } = await cr.claim("cs_paid");
  const gate = cr.gate((method, path) => (path === "/api/whois" ? { priceUsd: 0.001, slug: "whois" } : null));
  const fakeRes = () => { const r = new EventEmitter(); r.statusCode = 200; r.headersSent = false; r.end = () => r; r.headers = {}; r.setHeader = (k, v) => { r.headers[k] = v; }; r.getHeader = (k) => r.headers[k]; r.status = (c) => { r.statusCode = c; return r; }; return r; };
  const callAt = (status) => {
    const before = cr.balance(key);
    const res = fakeRes();
    let ran = false;
    gate({ method: "GET", path: "/api/whois", headers: { authorization: `Bearer ${key}` } }, res, () => { ran = true; });
    res.statusCode = status; res.headersSent = true; res.emit("finish");
    const after = cr.balance(key);
    return { ran, debited: Math.round((before.balanceUsd - after.balanceUsd) * 1e6), held: Math.round(after.heldUsd * 1e6), calls: after.calls - before.calls };
  };
  for (const s of SUCCESS) {
    const r = callAt(s);
    ok(r.ran && r.debited === 1000 && r.held === 0, `credits: a ${s} answer is debited once, as x402 settles it (${JSON.stringify(r)})`);
  }
  const c200 = callAt(200);
  ok(c200.ran && c200.debited === 1000 && c200.held === 0, `credits control: a 200 is debited (${JSON.stringify(c200)})`);
  for (const s of [400, 502]) {
    const r = callAt(s);
    ok(r.ran && r.debited === 0 && r.held === 0, `credits control: a ${s} is released, nothing debited (${JSON.stringify(r)})`);
  }
  try { rmSync(DIR, { recursive: true, force: true }); } catch { /* best effort */ }
}

// --- 4. x402 and Tempo on a paid boot -----------------------------------------------------
{
  const { bootPaidWires } = await import("./lib/paid-wires-rig.js");
  const rig = await bootPaidWires({
    label: "chargeable-answer",
    env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS || ""} --import=./scripts/lib/answer-status-preload.js`.trim() },
  });
  try {
    const SQL = { method: "POST", path: "/api/sql-guard", body: { sql: "select 1" } };
    const BAD = { method: "POST", path: "/api/sql-guard", body: {} };
    for (const wire of ["evm", "tempo"]) {
      for (const s of SUCCESS) {
        const w = await rig.wallet(wire);
        const r = await rig.send(SQL, { ...(await rig.credentialFor(w, SQL)), "x-test-answer-status": String(s) });
        ok(r.status === s && rig.outcomesOf(w).settled === 1, `${wire}: a paid success answered ${s} is charged once (${r.status}, ${JSON.stringify(rig.outcomesOf(w))})`);
      }
      const w = await rig.wallet(wire);
      const r = await rig.send(SQL, await rig.credentialFor(w, SQL));
      ok(r.status === 200 && rig.outcomesOf(w).settled === 1, `${wire} control: a 200 is charged once (${r.status})`);
      const b = await rig.wallet(wire);
      const rb = await rig.send(BAD, await rig.credentialFor(b, BAD));
      ok(rb.status === 400 && rig.outcomesOf(b).settled === 0, `${wire} control: a 400 is not charged (${rb.status}, ${JSON.stringify(rig.outcomesOf(b))})`);
    }
    // A conditional GET to a tool route: the route's answer carries Express's
    // ETag, but the conditional and range headers are removed before any gate
    // (src/full-answer.js), so the same request sent with If-None-Match is
    // answered in full, 200, and charged once: no paid route answers a 304
    // or a 206 of its own.
    {
      const R = { method: "GET", path: "/api/hash?text=etag-probe" };
      const w1 = await rig.wallet("evm");
      const first = await rig.send(R, await rig.credentialFor(w1, R));
      const etag = first.headers.get("etag");
      const w2 = await rig.wallet("evm");
      const again = etag ? await rig.send(R, { ...(await rig.credentialFor(w2, R)), "if-none-match": etag, range: "bytes=0-3" }) : null;
      ok(first.status === 200 && !!etag && again?.status === 200 && again.text === first.text && rig.outcomesOf(w2).settled === 1, `a conditional or range GET to a tool route is answered in full and charged once (${first.status} ${etag ? "with" : "no"} ETag; then ${again?.status}, ${JSON.stringify(rig.outcomesOf(w2))})`);
    }
  } catch (e) {
    ok(false, `unexpected error: ${e?.stack || e}`);
  } finally {
    await rig.stop().catch(() => {});
  }
}

// Public copy names a charged answer with the shared phrase (SUCCESS_ANSWER):
// x402 settles every answer under 400, so no surface promises a charge "only on
// a (final) 200". Read: every page module's code lines (comments are not copy),
// the wiki, the docs and the package READMEs (the root one, every package and
// adapter), in both the prose form and the code-set or bracketed one ("a
// successful (200) call", "a final `200`"). One line of the card post
// (src/blog.js) is exempt by its text: it describes an MPP session, which keeps
// a call only on a final 200.
{
  const { readdirSync } = await import("node:fs");
  const { SUCCESS_ANSWER } = await import("../src/chargeable-answer.js");
  const CLAIM = /\b(charged|debited|debits it|counted|kept|captured|settles|settled|takes its price)( to the channel)?( only)? (on|after|when it answers) (a |its )?(final )?200\b/i;
  // The same claim with the status code-set or in brackets.
  const SET_200 = /\b(successful \(200\)|(final response is|on a final|only a) `200`)/i;
  const OWNER_APPROVED = ["counted only when the call answers 200"];
  // A comment line opens with // or /*, or with a JSDoc star and a space; a line
  // of a template that opens with markdown bold ("**Pay with ...") is copy.
  const isComment = (l) => /^\s*(\/\/|\/\*|\*(\s|\/|$))/.test(l);
  const hits = [];
  const scan = (rel, md) => src(rel).split("\n").forEach((l, i) => {
    if ((!md && isComment(l)) || !(CLAIM.test(l) || SET_200.test(l))) return;
    if (rel === "src/blog.js" && OWNER_APPROVED.some((t) => l.includes(t))) return;
    hits.push(`${rel}:${i + 1}`);
  });
  for (const f of readdirSync(new URL("../src/", import.meta.url))) if (f.endsWith(".js") && f !== "changelog.js") scan(`src/${f}`, false);
  for (const dir of ["wiki", "docs"]) for (const f of readdirSync(new URL(`../${dir}/`, import.meta.url))) if (f.endsWith(".md")) scan(`${dir}/${f}`, true);
  const { existsSync } = await import("node:fs");
  const readmes = ["README.md"];
  for (const d of readdirSync(new URL("../", import.meta.url), { withFileTypes: true })) if (d.isDirectory() && existsSync(new URL(`../${d.name}/README.md`, import.meta.url))) readmes.push(`${d.name}/README.md`);
  for (const d of readdirSync(new URL("../adapters/", import.meta.url), { withFileTypes: true })) if (d.isDirectory() && existsSync(new URL(`../adapters/${d.name}/README.md`, import.meta.url))) readmes.push(`adapters/${d.name}/README.md`);
  ok(["README.md", "mcp/README.md", "client/README.md", "tollbooth/README.md"].every((p) => readmes.includes(p)) && readmes.some((p) => p.startsWith("adapters/")), `the scan reads the package READMEs (${readmes.length})`);
  for (const p of readmes) scan(p, true);
  ok(SUCCESS_ANSWER === "a successful answer" && hits.length === 0, `public copy names a charged answer as "${SUCCESS_ANSWER}", never "only on a final 200" (${hits.join(", ") || "none"})`);
  ok(!isComment("**Pay with a prepaid credits key.** debited") && isComment(" * a comment") && isComment(" */") && isComment("// note"), "control: a template line that opens with markdown bold is read as copy, a comment is not");
  ok(CLAIM.test("each call is debited only on a final 200.") && CLAIM.test("counted only when it answers 200") && !CLAIM.test(`debited only on ${SUCCESS_ANSWER}`), "control: the scan reads the old claim and passes the shared phrase");
  ok(["debited only on a successful (200) response", "debits the hold only when the final response is `200`", "a debit only on a final `200`", "Only a `200` that then settles is billed."].every((t) => SET_200.test(t)) && !SET_200.test(`debits only on ${SUCCESS_ANSWER}`) && !SET_200.test("answers `200` with the rows"), "control: the scan reads the code-set and bracketed forms and passes the shared phrase and a plain status");
}

console.log(`\n${pass} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
