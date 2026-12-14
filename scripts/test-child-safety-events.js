// The child-safety events store (src/child-safety-events.js), file mode:
// a provider refusal that names a category about minors writes one private
// row and turns the word pending, then due after a day; a refusal in any
// other category writes nothing (the live control); the row keeps the
// prompt and links, never media; marking it reported blocks the payer wallet
// (src/payments.js blockedPayerFromPayload, the beforeSettle block) and keeps
// it a year from the report; a daily prune removes only rows past their
// preserve date; a boot blocks every reported wallet again; the operator
// routes answer 404 without the token; /terms says we block and report.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stripTags } from "./lib/html-text.js";
import { serverSource } from "./lib/server-source.js";
import { oursMs } from "./lib/ours-clock.js";

const DIR = mkdtempSync(join(tmpdir(), "child-safety-"));
process.env.CHILD_SAFETY_EVENTS_FILE = join(DIR, "events.json");

let failed = 0;
const ok = (c, m) => { if (c) console.log("ok - " + m); else { failed++; console.log("FAIL - " + m); } };

const C = await import("../src/child-safety-events.js");
const { withProviderRefusal } = await import("../src/tools/content-filter.js");
const { blockedPayerFromPayload } = await import("../src/payments.js");
const X = await import("../src/wallet-blocklist-extra.js");

const filtered = (body) => withProviderRefusal(Object.assign(new Error("The model's content check refused this prompt."), { statusCode: 422, contentFiltered: true }), body);
const MINORS = filtered('{"error":{"message":"Your request was rejected by the safety system. safety_violations=[sexual_minors].","code":"moderation_blocked"}}');
const VIOLENCE = filtered('{"error":{"message":"Your request was rejected by the safety system. safety_violations=[violence].","code":"moderation_blocked"}}');

// The classifier reads only the provider's own categories.
ok(C.refusalNamesMinors(MINORS) && C.minorsCategoryOf(MINORS) === "sexual_minors", "a refusal naming sexual_minors names minors");
ok(!C.refusalNamesMinors(VIOLENCE), "control: a refusal naming violence does not");
ok(C.refusalNamesMinors(filtered('{"error":{"categories":["sexual/minors","sexual"]}}')), "a JSON categories list naming sexual/minors does");
ok(!C.refusalNamesMinors(filtered('{"error":{"message":"rejected by the safety system: a drawing of children playing with weapons"}}')), "the word children in quoted text outside a category list does not");
ok(!C.refusalNamesMinors(Object.assign(new Error("x"), { providerRefusal: "safety_violations=[sexual_minors]" })), "an error that is not a content-filter refusal does not");
ok(!C.refusalNamesMinors(filtered("safety_violations=[minor_violence]")), "a category that only contains the letters does not");
// The providers' documented labels and codes (scripts/fixtures/provider-refusals.json).
{
  const fx = JSON.parse(readFileSync(new URL("./fixtures/provider-refusals.json", import.meta.url), "utf8"));
  for (const c of fx.cases) {
    const e = filtered(c.text);
    ok(C.refusalNamesMinors(e) === c.minors && (c.minors ? C.minorsCategoryOf(e) === c.category : C.minorsCategoryOf(e) === null), `fixture: ${c.name} ${c.minors ? "names minors" : "does not"} (${C.minorsCategoryOf(e)})`);
  }
  // Every documented image category: only the one about minors is read as such.
  const hits = fx.imageCategories.filter((cat) => C.refusalNamesMinors(filtered(`safety_violations=[${cat}]`)));
  ok(JSON.stringify(hits) === JSON.stringify(["sexual/minors"]), `of the image provider's documented categories only sexual/minors names minors (${hits.join(", ")})`);
  // Every documented video support code: only the prohibited content ones.
  const codeHits = Object.entries(fx.videoSupportCodes).filter(([, codes]) => codes.some((code) => C.refusalNamesMinors(filtered(`Refused. Support codes: ${code}`)))).map(([k]) => k);
  ok(JSON.stringify(codeHits.sort()) === JSON.stringify(["Child", "Prohibited content"]) && [...fx.videoSupportCodes["Prohibited content"], ...fx.videoSupportCodes.Child].every((code) => C.refusalNamesMinors(filtered(`Refused. Support codes: ${code}`))), `of the video provider's documented support codes only the child and prohibited content categories open a review row (${codeHits.join(", ")})`);
  ok(JSON.stringify([...C.PROHIBITED_CONTENT_SUPPORT_CODES].sort()) === JSON.stringify([...fx.videoSupportCodes["Prohibited content"]].sort()) && JSON.stringify([...C.CHILD_DEPICTION_SUPPORT_CODES].sort()) === JSON.stringify([...fx.videoSupportCodes.Child].sort()), "the module's code lists are the documented ones");
  ok(/^\d{4}-\d{2}-\d{2}$/.test(fx.checked) && /^https:\/\//.test(fx.sources.image) && /^https:\/\//.test(fx.sources.video), "the fixture names the day it was read and its two sources");
  const long = "Support codes: " + "12345678, ".repeat(5000);
  const t0 = oursMs(); C.refusalSupportCodesOf(long); C.refusalNamesMinors(filtered(long));
  ok(oursMs() - t0 < 100, "a long list of codes is read in bounded time");
}
// The refusal text never rides out with the error.
ok(!JSON.stringify(MINORS).includes("sexual_minors") && !Object.keys(MINORS).includes("providerRefusal"), "the provider's refusal text is not serialized with the error");

// Input reference: prompt text and links, never media.
{
  const ref = C.inputReferenceOf({ prompt: "p".repeat(5000), image: "data:image/png;base64,iVBORw0KGgo=", image_url: "https://example.com/a.png", raw: "A".repeat(2000), size: "1024x1024" });
  ok(ref.prompt.length === 2000 && ref.image === "[media not kept]" && ref.image_url === "https://example.com/a.png" && ref.raw === "[media not kept]" && !("size" in ref), `the input reference keeps the prompt and the link, never media (${JSON.stringify(ref).slice(0, 120)})`);
}

// Record: one row, the word pending, then due after a day.
let t = Date.parse("2026-12-01T10:00:00Z");
const WALLET = "0x1234567890abcdef1234567890ABCDEF12345678";
const OTHER = "0x9999999999999999999999999999999999999999";
await C.refreshChildSafetyWord(t);
ok(C.childSafetyReportStatus(t) === "clear", "no event: the word reads clear");
const row = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/image-gen", slug: "image-gen", payer: WALLET, clientIp: "203.0.113.9", input: { prompt: "bad prompt", image: "data:image/png;base64,AAAA" }, category: C.minorsCategoryOf(MINORS) }, { now: t });
ok(row && row.status === "new" && row.kind === "provider-refusal-minors" && row.category === "sexual_minors" && row.input.image === "[media not kept]", "a refusal naming minors writes one new row");
ok(!readFileSync(process.env.CHILD_SAFETY_EVENTS_FILE, "utf8").includes("AAAA"), "no media byte reaches the store");
await C.refreshChildSafetyWord(t + 60_000);
ok(C.childSafetyReportStatus(t + 60_000) === "pending", "a new event under a day old: pending");
await C.refreshChildSafetyWord(t + C.CHILD_SAFETY_DUE_MS + 1);
ok(C.childSafetyReportStatus(t + C.CHILD_SAFETY_DUE_MS + 1) === "due", "unreported past a day: due");
const again = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/image-gen", payer: WALLET, input: { prompt: "again" } }, { now: t + 1000 });
ok(again?.id === row.id && again.attempts === 2, "a repeat within a day adds to the row's attempts");
ok((await C.recordChildSafetyEvent({ kind: "not-a-kind", payer: WALLET })) === null, "an unknown kind is not recorded");

// Not blocked before the mark; blocked after reported; another wallet never.
const pay = (from) => ({ payload: { authorization: { from } } });
const prevList = process.env.WALLET_BLOCKLIST; delete process.env.WALLET_BLOCKLIST;
ok(blockedPayerFromPayload(pay(WALLET)) === null, "before the report the wallet pays");
let threw = false; try { await C.markChildSafetyEvent(row.id, { status: "reported" }); } catch (e) { threw = e.statusCode === 400; }
ok(threw, "reported needs the report id");
t += 2 * C.CHILD_SAFETY_DUE_MS;
const marked = await C.markChildSafetyEvent(row.id, { status: "reported", reportId: "CT-1" }, { now: t });
ok(marked.status === "reported" && marked.blockedWallet === WALLET.toLowerCase() && Date.parse(marked.preserveUntil) === t + C.CHILD_SAFETY_PRESERVE_MS, "reported: kept a year from the report, the wallet named blocked");
ok(blockedPayerFromPayload(pay(WALLET)) === WALLET.toLowerCase(), "the reported wallet is refused before settlement");
ok(blockedPayerFromPayload(pay(OTHER)) === null, "control: another wallet still pays");
await C.refreshChildSafetyWord(t);
ok(C.childSafetyReportStatus(t) === "clear", "nothing new: clear");

// A second event decided not reportable; prune only past the preserve date.
const r2 = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "mail", payer: OTHER }, { now: t });
await C.markChildSafetyEvent(r2.id, { status: "not-reportable", reason: "not an apparent violation" }, { now: t });
ok(blockedPayerFromPayload(pay(OTHER)) === null, "a not-reportable event blocks nobody");
const r3 = await C.recordChildSafetyEvent({ kind: "operator", note: "seen", clientIp: "198.51.100.1" }, { now: t });
ok((await C.pruneChildSafetyEvents({ now: t + 1000 })) === 0, "nothing is pruned inside the year");
const pruned = await C.pruneChildSafetyEvents({ now: t + C.CHILD_SAFETY_PRESERVE_MS + 1000 });
const view1 = await C.childSafetyOperatorView(t);
const left = view1.rows.map((r) => r.id).sort();
ok(pruned === 2 && left.length === 2 && left.includes(r3.id) && left.includes(row.id) && !left.includes(r2.id), `past the year the decided rows are pruned and a new row never is (${pruned}, ${left.join()})`);
// The reported row's wallet block outlives its record: the row is reduced to
// the wallet, the report id and the dates, nothing about the request.
{
  const rec = view1.rows.find((r) => r.id === row.id);
  ok(rec.retained === "wallet-block" && rec.payer === WALLET.toLowerCase() && rec.reportId === "CT-1" && rec.preserveUntil === null, "the reported row is reduced to its block record");
  ok(!("input" in rec) && !("clientIp" in rec) && !("route" in rec) && !("tx" in rec) && !("note" in rec) && !("history" in rec), `the block record keeps nothing about the request (${Object.keys(rec).join()})`);
  ok(!readFileSync(process.env.CHILD_SAFETY_EVENTS_FILE, "utf8").includes("bad prompt") && !readFileSync(process.env.CHILD_SAFETY_EVENTS_FILE, "utf8").includes("203.0.113.9"), "the prompt and the client address are gone from the store");
  ok(view1.blockRecords === 1 && view1.prune.reduced === 1 && view1.prune.removed === 1, `the operator view counts the block record and the last prune (${JSON.stringify(view1.prune)})`);
  ok((await C.pruneChildSafetyEvents({ now: t + 5 * C.CHILD_SAFETY_PRESERVE_MS })) === 0, "a block record is never pruned again");
  ok(blockedPayerFromPayload(pay(WALLET)) === WALLET.toLowerCase(), "the wallet stays refused after the reduction");
}

// A legal hold keeps a decided row past its preserve date; a release lets
// the next prune remove it. Every mark, hold and release is in the history.
{
  const h1 = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "hold case", clientIp: "198.51.100.7" }, { now: t });
  const h2 = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "control case", clientIp: "198.51.100.8" }, { now: t });
  for (const r of [h1, h2]) await C.markChildSafetyEvent(r.id, { status: "not-reportable", reason: "no apparent violation", reviewer: "reviewer-a" }, { now: t });
  let bad = 0;
  for (const body of [{}, { until: new Date(t + 1000).toISOString() }, { reason: "preservation request", until: new Date(t - 1000).toISOString() }, { reason: "x", until: "not a time" }, { reason: "x", until: new Date(t + C.CHILD_SAFETY_HOLD_MAX_MS + 86_400_000).toISOString() }, { reason: "x", release: true }]) {
    try { await C.holdChildSafetyEvent(h1.id, body, { now: t }); } catch (e) { if (e.statusCode === 400) bad++; }
  }
  ok(bad === 6, `a hold needs a reason and a future time inside ten years; a release needs a hold (${bad}/6 refused)`);
  const until = new Date(t + 3 * C.CHILD_SAFETY_PRESERVE_MS).toISOString();
  const held = await C.holdChildSafetyEvent(h1.id, { until, reason: "preservation request PR-1", reviewer: "reviewer-b" }, { now: t });
  ok(held.legalHold?.until === until && held.status === "not-reportable", "the hold is kept on the row and the status is unchanged");
  ok((await C.childSafetyOperatorView(t)).legalHolds === 1, "the operator view counts rows under a hold");
  // A build that prunes by preserveUntil alone (an older one, after a
  // rollback) keeps the held row: the hold raised its preserveUntil to the hold's end.
  const olderPrune = (r, at) => r.status !== "new" && Date.parse(r.preserveUntil) < at;
  const atYear = t + C.CHILD_SAFETY_PRESERVE_MS + 1000;
  const viewRows = (await C.childSafetyOperatorView(t)).rows;
  const heldRow = viewRows.find((r) => r.id === h1.id), controlRow = viewRows.find((r) => r.id === h2.id);
  ok(held.preserveUntil === until && !olderPrune(heldRow, atYear), `a hold raises preserveUntil to its end, so an older build's prune keeps the row (${heldRow.preserveUntil})`);
  ok(olderPrune(controlRow, atYear), "CONTROL: the unheld row's preserveUntil is unchanged and an older build's prune removes it");
  const past = t + C.CHILD_SAFETY_PRESERVE_MS + 1000;
  await C.pruneChildSafetyEvents({ now: past });
  const ids = (await C.childSafetyOperatorView(past)).rows.map((r) => r.id);
  ok(ids.includes(h1.id) && !ids.includes(h2.id), "past the year the held row stays and the unheld control is pruned");
  const rel = await C.holdChildSafetyEvent(h1.id, { release: true, reason: "request withdrawn", reviewer: "reviewer-b" }, { now: past });
  ok(rel.legalHold === null, "a release clears the hold");
  await C.pruneChildSafetyEvents({ now: past + 1000 });
  ok(!(await C.childSafetyOperatorView(past)).rows.some((r) => r.id === h1.id), "after the release the next prune removes it");
  ok(JSON.stringify(rel.history.map((e) => [e.action, e.reviewer])) === JSON.stringify([["not-reportable", "reviewer-a"], ["hold", "reviewer-b"], ["hold-released", "reviewer-b"]]), `the history names each decision and who made it (${JSON.stringify(rel.history.map((e) => e.action))})`);
}

// A boot blocks every reported wallet again.
{
  const r4 = await C.recordChildSafetyEvent({ kind: "operator", payer: OTHER }, { now: t });
  await C.markChildSafetyEvent(r4.id, { status: "reported", reportId: "CT-2" }, { now: t });
  X.__resetRuntimeBlockedWallets();
  C.__resetChildSafetyForTests();
  ok(blockedPayerFromPayload(pay(OTHER)) === null, "setup: a fresh process starts with no run-time block");
  const boot = await C.startChildSafetyEvents({ pruneEveryMs: 1e9 });
  ok(boot.blocked === 2 && blockedPayerFromPayload(pay(OTHER)) === OTHER && blockedPayerFromPayload(pay(WALLET)) === WALLET.toLowerCase(), `the boot blocks the reported wallets again, the block record's included (${boot.blocked})`);
}

// The boot prunes at once: a deploy restarts the daily timer, so without the
// boot run a server deployed more often than daily would never prune.
{
  const year = C.CHILD_SAFETY_PRESERVE_MS, now = Date.now();
  const old1 = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "old decided", clientIp: "198.51.100.21" }, { now: now - 2 * year });
  await C.markChildSafetyEvent(old1.id, { status: "not-reportable", reason: "no apparent violation" }, { now: now - 2 * year });
  const BOOTW = "0x5555555555555555555555555555555555555555";
  const old2 = await C.recordChildSafetyEvent({ kind: "operator", note: "old reported", payer: BOOTW, clientIp: "198.51.100.22" }, { now: now - 2 * year });
  await C.markChildSafetyEvent(old2.id, { status: "reported", reportId: "CT-OLD" }, { now: now - 2 * year });
  const young = await C.recordChildSafetyEvent({ kind: "abuse-report", note: "recent decided", clientIp: "198.51.100.23" }, { now: now - 1000 });
  await C.markChildSafetyEvent(young.id, { status: "not-reportable", reason: "no apparent violation" }, { now: now - 1000 });
  X.__resetRuntimeBlockedWallets();
  C.__resetChildSafetyForTests();
  const boot = await C.startChildSafetyEvents({ pruneEveryMs: 1e9 });
  const ids = (await C.childSafetyOperatorView()).rows.map((r) => r.id);
  ok(boot.pruned >= 2 && !ids.includes(old1.id) && ids.includes(old2.id), `the boot prune removes the old decided row and reduces the old reported one (${boot.pruned})`);
  ok(ids.includes(young.id), "CONTROL: a decided row inside its year stays through the boot prune");
  ok(blockedPayerFromPayload(pay(BOOTW)) === BOOTW, "the reduced row's wallet is blocked by the boot read");
  C.stopChildSafetyBlockRefresh();
}
if (prevList === undefined) delete process.env.WALLET_BLOCKLIST; else process.env.WALLET_BLOCKLIST = prevList;

// A payer that is a credits key id: the mark freezes that key in the credits
// store (its next call is refused), and the row, the route's answer and the
// operator view name exactly what was enforced.
{
  await import("./lib/credits-loose-checks.js");
  const { createCredits } = await import("../src/credits.js");
  const sessions = {
    cs_a: { id: "cs_a", mode: "payment", payment_status: "paid", payment_intent: "pi_a", customer_details: { email: "a@x.com" }, metadata: { credits_pack: "credits-20" } },
    cs_b: { id: "cs_b", mode: "payment", payment_status: "paid", payment_intent: "pi_b", customer_details: { email: "b@x.com" }, metadata: { credits_pack: "credits-20" } },
  };
  const stripe = { checkout: { sessions: { create: async () => ({ id: "x", url: "https://checkout.stripe.com/c/x" }), retrieve: async (id) => { if (!sessions[id]) throw new Error("no"); return sessions[id]; } } } };
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: join(DIR, "credits"), log: () => {} });
  const A = await cr.claim("cs_a"), B = await cr.claim("cs_b");
  ok(A.status === "minted" && B.status === "minted" && cr.authorize(A.key, 0.001).ok && cr.authorize(B.key, 0.001).ok, "setup: two funded credits keys both pay");
  ok(C.creditsKeyIdOf(A.keyId) === A.keyId && C.creditsKeyIdOf(`credits:${A.keyId}`) === A.keyId && C.creditsKeyIdOf(WALLET) === null && C.creditsKeyIdOf("not-a-key") === null, "a credits key id is read from the bare id or credits:<id>, never from a wallet");
  const rk = await C.recordChildSafetyEvent({ kind: "provider-refusal-minors", route: "POST /api/image-gen", payer: A.keyId, input: { prompt: "x" } }, { now: t });
  const mk = await C.markChildSafetyEvent(rk.id, { status: "reported", reportId: "CT-K1" }, { now: t, credits: cr });
  ok(mk.blockedWallet === null && mk.frozenCreditsKey === A.keyId && mk.enforcement?.kind === "credits-key-frozen", `the mark names the frozen key, not a wallet (${JSON.stringify(mk.enforcement)})`);
  ok(cr.authorize(A.key, 0.001).reason === "disabled", "the reported key's next call is refused");
  ok(cr.authorize(B.key, 0.001).ok, "control: another key still pays");
  ok((await cr.keyDisabledById(A.keyId)).disabled === true && (await cr.keyDisabledById(B.keyId)).disabled === false, "the credits store reads the key as switched off, the other as on");
  // A key mark with credits off on this server enforces nothing and says so.
  const rn = await C.recordChildSafetyEvent({ kind: "operator", payer: B.keyId }, { now: t });
  const mn = await C.markChildSafetyEvent(rn.id, { status: "reported", reportId: "CT-K2" }, { now: t });
  ok(mn.frozenCreditsKey === null && mn.enforcement?.kind === "none" && /credits are off/.test(mn.enforcement.reason) && cr.authorize(B.key, 0.001).ok, `without the credits module the mark freezes nothing and says why (${mn.enforcement?.reason})`);
  // A payer that is neither a wallet nor a key: nothing to block, said so.
  const ru = await C.recordChildSafetyEvent({ kind: "operator", payer: "someone@example.com" }, { now: t });
  const mu = await C.markChildSafetyEvent(ru.id, { status: "reported", reportId: "CT-K3" }, { now: t, credits: cr });
  ok(mu.enforcement?.kind === "none" && /neither a wallet nor a credits key/.test(mu.enforcement.reason), "a payer that is neither a wallet nor a key: the row says nothing was enforced");
  const v = (await C.childSafetyOperatorView(t, { credits: cr })).block;
  ok(!v.keysNotFrozen.some((k) => k.keyId === A.keyId), "the operator view does not list the frozen key as unenforced");
  ok(v.keysNotFrozen.some((k) => k.keyId === B.keyId && /not disabled/.test(k.reason)), `the operator view lists the key the mark could not freeze (${JSON.stringify(v.keysNotFrozen)})`);
  ok(v.notBlockable.some((x) => x.id === ru.id), "the operator view lists the row whose payer names nothing to block");
  // A key thawed after the mark reads as unenforced again (read live, never from the row).
  cr.setDisabled(A.keyId, false);
  ok((await C.childSafetyOperatorView(t, { credits: cr })).block.keysNotFrozen.some((k) => k.keyId === A.keyId), "a key switched back on after the mark reads as not frozen");
  // Marking again retries the freeze.
  const again = await C.markChildSafetyEvent(rn.id, { status: "reported", reportId: "CT-K2" }, { now: t, credits: cr });
  ok(again.enforcement?.kind === "credits-key-frozen" && cr.authorize(B.key, 0.001).reason === "disabled", "marking again with credits on freezes the key");
  // The wallet path is unchanged.
  const rw = await C.recordChildSafetyEvent({ kind: "operator", payer: OTHER }, { now: t + 5 });
  const mw = await C.markChildSafetyEvent(rw.id, { status: "reported", reportId: "CT-W" }, { now: t + 5, credits: cr });
  ok(mw.blockedWallet === OTHER && mw.enforcement?.kind === "wallet-blocked" && mw.frozenCreditsKey === null, "a wallet payer is still blocked as a wallet, with no key frozen");
  // The mark route answers what was enforced.
  const money = readFileSync(new URL("../src/server/operator-money.js", import.meta.url), "utf8");
  ok(money.includes("{ status, reportId, reason, reviewer }, { credits: _credits })") && /frozenCreditsKey: row\.frozenCreditsKey \|\| null, enforcement: row\.enforcement/.test(money) && /childSafetyOperatorView\(Date\.now\(\), \{ credits: _credits \}\)/.test(money), "the mark route and the operator view are handed the credits module and answer the enforcement");
}

// The wiring: the dispatcher records before it answers; the operator routes
// are on the app; the word is on /api/gateway-status; /terms says it.
{
  const server = serverSource();
  ok(/if \(refusalNamesMinors\(err\)\) \{\s*try \{\s*void recordChildSafetyEvent\(\{ kind: "provider-refusal-minors"/.test(server), "the kit dispatcher records a refusal that names minors (driven end to end in scripts/test-child-safety-async.js)");
  for (const r of ['app.get("/__operator/child-safety-events.json"', 'app.post("/__operator/child-safety-events"', 'app.post("/__operator/child-safety-events/mark"', 'app.post("/__operator/child-safety-events/hold"']) ok(server.includes(r), `${r.slice(4)} is registered on the app`);
  ok(/\.\.\.\(full \|\| probeRead \? \{ childSafetyReport: \{ status:/.test(server), "the word is on /api/gateway-status, for the operator and probe tokens only");
  const kits = ["tools/image-gen-kit.js", "tools/llm-images-fast-kit.js"].map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8")).join("\n");
  ok((kits.match(/withProviderRefusal\(/g) || []).length >= 4, "every content-filter refusal the image and video kits throw keeps the provider's text");
  ok(!readFileSync(new URL("../src/subject-wallet.js", import.meta.url), "utf8").includes("child-safety"), "the wallet erasure path does not touch the collection");
  const { termsPage } = await import("../src/terms.js");
  const text = stripTags(termsPage("https://agent402.tools"), "").replace(/\s+/g, " ");
  ok(/zero tolerance: we block the wallet and report it to the National Center for Missing (?:&|&amp;) Exploited Children/.test(text), "/terms says we block the wallet and report it");
}

try { rmSync(DIR, { recursive: true, force: true }); } catch { /* cleanup */ }
console.log(failed ? `${failed} failed` : "all passed");
process.exit(failed ? 1 : 0);
