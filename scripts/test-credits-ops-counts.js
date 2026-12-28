// The credits operator counts (src/credits-ops-counts.js) and the credits key's
// intake (src/credits-key-intake.js):
//
//   node scripts/test-credits-ops-counts.js     (offline, stubbed Stripe)
//
// Counts: a checkout started and completed, a calls refused at a connection's
// daily cap, read back from the stored document on the operator view's
// summary; an unknown event counts nothing; a failed write keeps its counts.
// Intake: a key sent with stray whitespace or quotes is the same key; any
// other Authorization is left exactly as sent; a malformed key is answered
// with the form a key takes and never with the value sent.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { oneUtcDay } from "./lib/one-utc-day.js";

// Its counts are read under the UTC day they were made in, by code whose
// clock this test does not pin: the run stays inside one UTC day.
await oneUtcDay(120_000);

const DIR = mkdtempSync(join(tmpdir(), "credits-ops-"));
process.env.CREDITS_OPS_COUNTS_FILE = join(DIR, "counts.json");
void looseCreditsChecks;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const I = await import("../src/credits-key-intake.js");
const O = await import("../src/credits-ops-counts.js");
const { createCredits } = await import("../src/credits.js");

// ---- intake -------------------------------------------------------------------
const K = `a402_ck_${"Ab3-_".repeat(9)}`;
for (const [sent, label] of [[`Bearer "${K}"`, "double quotes"], [`Bearer '${K}'`, "single quotes"], [`  bearer   ${K}  `, "whitespace and a lower-case scheme"], [`Bearer “${K}”`, "typographic quotes"], [`Bearer "${K}`, "one stray quote"], [`Bearer ${K}`, "the canonical form"]]) {
  ok(I.canonicalCreditsAuthorization(sent) === `Bearer ${K}`, `intake: ${label} reads as the key itself`);
}
for (const [sent, label] of [["Payment abc", "an MPP credential"], [`Bearer a402m_${"x".repeat(43)}`, "a connector access token"], ["Bearer sk-live-1", "another bearer token"], [`Bearer "a402_ab cd"`, "a value with a space inside"], [`Basic ${K}`, "another scheme"], ["x".repeat(600) + K, "a header past the bound"]]) {
  ok(I.canonicalCreditsAuthorization(sent) === null, `intake: ${label} is not a credits key and is left as sent`);
}
{
  const mw = I.creditsKeyIntake();
  const run = (auth) => { const req = { headers: auth === undefined ? {} : { authorization: auth } }; let n = 0; mw(req, {}, () => { n++; }); return { auth: req.headers.authorization, n }; };
  ok(run(`Bearer "${K}"`).auth === `Bearer ${K}` && run(`Bearer "${K}"`).n === 1, "intake middleware: a quoted key is rewritten to its canonical header, and the request goes on");
  ok(run("Payment abc").auth === "Payment abc" && run(undefined).auth === undefined && run(`Bearer a402m_${"x".repeat(43)}`).auth === `Bearer a402m_${"x".repeat(43)}`, "intake middleware: any other header (or none) is left exactly as sent");
}
ok(I.creditsKeyFromText(` "${K}" `) === K && I.creditsKeyFromText(null) === "" && I.creditsKeyFromText("x".repeat(600)) === "", "intake: a key given as text drops its whitespace and quotes; a non-string or an overlong value is empty");
ok(/a402_ followed by 32 to 64 letters, digits, hyphens or underscores/.test(I.MALFORMED_KEY_MESSAGE), "the malformed-key answer names the form a key takes");

// ---- the gate: a quoted key pays, a malformed key is answered with the form --
const sessions = { cs_paid: { id: "cs_paid", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "c@x.com" }, metadata: { credits_pack: "credits-20" } } };
const stripe = { checkout: { sessions: { create: async () => ({ id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" }), retrieve: async (id) => { const s = sessions[id]; if (!s) throw new Error("no"); return s; } } } };
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "store"), onDebit: () => {}, onLoad: () => {}, log: () => {} });
const before = await O.creditsOpsSummary();
ok(before.today.checkoutsStarted === 0 && before.today.checkoutsCompleted === 0, "control: nothing is counted before a checkout");
await cr.createCheckout("credits-20");
const minted = await cr.claim("cs_paid");
await cr.claim("cs_paid"); // a second read of the same session is not a second completion
ok(minted.status === "minted", "a paid session mints a key");
const fakeRes = () => { const r = new EventEmitter(); r.statusCode = 200; r.headersSent = false; r.end = () => r; r.headers = {}; r.setHeader = (k, v) => { r.headers[k] = v; }; r.getHeader = (k) => r.headers[k]; r.status = (c) => { r.statusCode = c; return r; }; r.json = (j) => { r.body = j; r.emit("finish"); return r; }; return r; };
const priceFor = (m, p) => (p === "/api/whois" ? { priceUsd: 0.001, slug: "whois" } : null);
{
  const intake = I.creditsKeyIntake();
  const gate = cr.gate(priceFor);
  const call = (auth, grantOf = null) => { const g = grantOf ? cr.gate(priceFor, { grantOf }) : gate; const req = { method: "GET", path: "/api/whois", headers: { authorization: auth }, ip: "203.0.113.9" }; const res = fakeRes(); let nexted = false; intake(req, res, () => g(req, res, () => { nexted = true; })); return { req, res, get nexted() { return nexted; } }; };
  const quoted = call(`Bearer "${minted.key}"`);
  ok(quoted.nexted && quoted.res.headers["X-Credits-Balance"] === "19.999", "gate: a key sent in quotes pays like the key itself");
  quoted.res.statusCode = 200; quoted.res.emit("finish");
  const bad = `a402_${"z".repeat(8)}`;
  const m = call(`Bearer "${bad}"`);
  const text = JSON.stringify(m.res.body || {});
  ok(!m.nexted && m.res.statusCode === 402 && m.res.body?.reason === "malformed" && m.res.body?.error === `${I.MALFORMED_KEY_MESSAGE} ${I.CREDITS_NOT_CHARGED_SENTENCE}` && !text.includes(bad), `gate: a malformed key is answered with the form a key takes and never echoed (${m.res.body?.error})`);
  // A connector grant over its daily cap: refused, and counted.
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const capped = call(undefined, () => ({ id: "g1", keyId: minted.keyId, capUsd: 0.0001 }));
  await settle();
  ok(!capped.nexted && capped.res.body?.reason === "daily_cap", "gate: a connection past its daily cap is refused");
  const under = call(undefined, () => ({ id: "g2", keyId: minted.keyId, capUsd: 5 }));
  await settle();
  ok(under.nexted, `control: a connection under its cap is served (not counted)`);
  under.res.statusCode = 200; under.res.emit("finish");
}
{
  ok(O.noteCreditsOps("signInsGranted") && O.noteCreditsOps("signInsRevoked") && !O.noteCreditsOps("nope") && !O.noteCreditsOps("__proto__"), "an unknown event counts nothing");
  const live = await O.creditsOpsSummary();
  ok(live.today.checkoutsStarted === 1 && live.today.checkoutsCompleted === 1 && live.today.dailyCapRefusals === 1 && live.today.signInsGranted === 1 && live.today.signInsRevoked === 1, `the summary reads this process's counts before a flush (${JSON.stringify(live.today)})`);
  const f = await O.flushCreditsOps();
  ok(f.ok && f.flushed && existsSync(process.env.CREDITS_OPS_COUNTS_FILE), "a flush writes the document");
  const stored = JSON.parse(readFileSync(process.env.CREDITS_OPS_COUNTS_FILE, "utf8"));
  const today = new Date().toISOString().slice(0, 10);
  ok(stored.days?.[today]?.checkoutsCompleted === 1 && stored.days[today].dailyCapRefusals === 1, "the stored document holds the day's counts");
  ok(!/a402_|c@x\.com|203\.0\.113|keyId|pi_1/.test(JSON.stringify(stored)), "the stored document holds counts only: no key, email, client address or payment");
  const after = await O.creditsOpsSummary();
  ok(after.stored && after.today.checkoutsCompleted === 1 && after.last7Days.checkoutsStarted === 1 && after.last30Days.signInsGranted === 1 && after.kept.dailyCapRefusals === 1, "after the flush the counts are read from the document, not counted twice");
  // A day older than seven is in the 30-day and kept sums only.
  O.noteCreditsOps("checkoutsStarted", Date.now() - 10 * 86_400_000);
  const w = await O.creditsOpsSummary();
  ok(w.today.checkoutsStarted === 1 && w.last7Days.checkoutsStarted === 1 && w.last30Days.checkoutsStarted === 2, "each window sums only its own days");
}

// ---- the caller path: the operator view serves the summary ---------------------
{
  const src = readFileSync(new URL("../src/server/operator-credits.js", import.meta.url), "utf8");
  ok(/app\.get\("\/__operator\/credits\.json"[\s\S]{0,200}operatorAuthed\(req\)[\s\S]{0,600}counts: await creditsOpsSummary\(\)/.test(src), "the operator credits view (token-authed) serves the counts");
  const { serverSource } = await import("./lib/server-source.js");
  const server = serverSource();
  const at = server.indexOf("app.use(linkAttestationIntake());");
  ok(at > 0 && server.indexOf("app.use(creditsKeyIntake());") > at && server.indexOf("app.use(creditsKeyIntake());") < server.indexOf("const sanctionedRegionsGate = sanctionedRegionsMiddleware("), "the intake is mounted before every reader of the credits key");
  ok(/flushCreditsOps\(\)/.test(server), "the drain flushes the counts");
  const oauth = readFileSync(new URL("../src/mcp-oauth.js", import.meta.url), "utf8");
  ok((oauth.match(/noteCreditsOps\("signInsRevoked"\)/g) || []).length === 5 && (oauth.match(/noteCreditsOps\("signInsGranted"\)/g) || []).length === 1, "the connector counts a grant made and each way a grant ends (the owner, a reused code or token, the app, its credits key revoked, the operator)");
  // A revoked credits key ends every grant made from it: each one is counted.
  const byKey = /async function revokeForKey\([\s\S]*?\n  \}\n/.exec(oauth)?.[0] || "";
  // endedGrant forgets the kept copy, marks the grant out in the shared store and records it (src/mcp-oauth.js).
  const endedFn = /async function endedGrant\([\s\S]*?\n  \}\n/.exec(oauth)?.[0] || "";
  ok(/for \(const id of ended\) \{ await endedGrant\(id, "key-revoked", \{ keyId: k \}\); noteCreditsOps\("signInsRevoked"\); \}/.test(byKey) && /forgetGrant\(gid\)/.test(endedFn), "a credits key revoked counts one sign-in revoked per grant it ends");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
