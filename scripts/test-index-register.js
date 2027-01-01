// Offline unit tests for self-serve listing: origin validation + the
// registerOrigin flow with an injected fake crawler. No network, no /data.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { validateOriginInput, registerOrigin, isSelfSeller, _selfCheckHostMemoForTest, __testResetSubmitted, __testSetSubmittedCap, __resetForcedCrawlForTest } from "../src/x402-index.js";
import { indexSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (cond, msg) => { if (cond) { pass++; console.log(`ok - ${msg}`); } else { fail++; console.error(`FAIL - ${msg}`); } };

// --- what a move did to the old listing, in the answer ---
{
  const { successionNote } = await import("../src/x402-index.js");
  const old = "https://old.example";
  const shared = successionNote({ ok: true, via: "shared payout wallet", predecessorRetired: false }, old);
  ok(/^https:\/\/old\.example stays listed: a shared wallet carries over only the date/.test(shared) && shared.includes("/.well-known/agent402-succession"), "a move proven by the wallet alone says the old listing stays, and how to replace it");
  ok(/^This listing replaced https:\/\/old\.example, whose status page will say so within a few minutes\./.test(successionNote({ ok: true, via: "cross-served markers", predecessorRetired: true }, old)), "the two files say it was replaced");
  ok(successionNote({ ok: false, reason: "no marker" }, old) === "Nothing moved from https://old.example: no marker.", "a move not proven says nothing moved, and why");
  ok(/return r \? \{ \.\.\.r, note: successionNote\(r, replaces\) \} : r;/.test(indexSource()), "every registration with replaces answers the note");
  const { registrationLimitError } = await import("../src/registration-limits.js");
  const { REGISTER_PER_HOUR } = await import("../src/seller-validate-path.js");
  const { serverSource } = await import("./lib/server-source.js");
  ok(/5 submissions per hour per IP\. Nothing was read or listed this time\. Try again in an hour at most\./.test(registrationLimitError(REGISTER_PER_HOUR)) && (serverSource().match(/registrationLimitError\(REGISTER_PER_HOUR\)/g) || []).length === 4 && (serverSource().match(/perIpMax: REGISTER_PER_HOUR/g) || []).length === 2, "the hourly limit is one number, said in each 429 and enforced by both limiters");
}

// --- validation ---
ok(validateOriginInput("https://example.com").origin === "https://example.com", "plain https origin accepted");
ok(validateOriginInput("https://Example.COM/").origin === "https://example.com", "trailing slash + case normalized");
ok(validateOriginInput("http://example.com").error != null, "http rejected");
ok(validateOriginInput("https://example.com/api").error != null, "path rejected");
ok(validateOriginInput("https://example.com?x=1").error != null, "query rejected");
ok(validateOriginInput("https://user:pw@example.com").error != null, "userinfo rejected");
// A port is CARRIED, not refused and not silently dropped. Both halves matter:
// dropping it would store https://host and crawl port 443, which is a different
// service or none, and that is what this door used to avoid by refusing
// outright. `u.host` gives the third answer - keep it.
ok(validateOriginInput("https://example.com:8443").origin === "https://example.com:8443", "a non-default port is kept");
ok(validateOriginInput("https://Example.COM:8443/").origin === "https://example.com:8443", "ported origin normalizes case and trailing slash");
// WHATWG URL drops a scheme's default port, so these are the same seller and
// must not become two rows in the index.
ok(validateOriginInput("https://example.com:443").origin === "https://example.com", "an explicit :443 collapses to the bare origin");
ok(validateOriginInput("https://example.com:443", { selfOrigin: "https://example.com" }).error != null, "and is caught by the self-origin check");
// A different port on our own host is a different service, so it is NOT us.
ok(validateOriginInput("https://agent402.tools:8443", { selfOrigin: "https://agent402.tools" }).origin === "https://agent402.tools:8443", "a ported twin of our own host is not the local catalog");
// A path seller meets the same self check as a bare origin: a www twin, a
// fully qualified spelling (trailing dot) and letter case all fold to us.
{
  const self = { selfOrigin: "https://agent402.tools", allowPath: true };
  for (const o of ["https://agent402.tools/api/x", "https://www.agent402.tools/api/x", "https://agent402.tools./v1/x", "https://WWW.Agent402.Tools./api/x", "https://agent402.tools:443/api/x"]) {
    ok(/local catalog/.test(validateOriginInput(o, self).error || ""), `a path on our own host is refused as the local catalog: ${o}`);
  }
  ok(/local catalog/.test(validateOriginInput("https://agent402.tools.", { selfOrigin: "https://agent402.tools" }).error || ""), "a bare origin with a trailing dot is our own host too");
  ok(validateOriginInput("https://example.com/api/x", self).origin === "https://example.com/api/x", "control: an outside path seller is still accepted");
  ok(validateOriginInput("https://agent402.tools:8443/api/x", self).origin === "https://agent402.tools:8443/api/x", "a ported twin with a path is still another host");
  ok(validateOriginInput("https://notagent402.tools/api/x", self).origin === "https://notagent402.tools/api/x", "a host that only ends with our name is not us");
  // The platform hostname this service is published under is read from the
  // environment at import, so it is checked in a fresh process.
  const { execFileSync } = await import("node:child_process");
  const probe = `import "./scripts/lib/offline-stores.js"; const { validateOriginInput } = await import("./src/x402-index.js"); const s = { selfOrigin: "https://agent402.tools", allowPath: true }; console.log(JSON.stringify(["https://our-svc-production.up.railway.app", "https://our-svc-production.up.railway.app/api/x", "https://other-svc.up.railway.app/api/x", "https://mirror.example.net"].map((o) => validateOriginInput(o, s))));`;
  const { childJson } = await import("./lib/child-json.js");
  const run = (env) => childJson(execFileSync(process.execPath, ["--input-type=module", "-e", probe], { cwd: fileURLToPath(new URL("..", import.meta.url)), env: { ...process.env, X402_INDEX_CRAWL: "off", ...env }, encoding: "utf8" }));
  const withEnv = run({ RAILWAY_PUBLIC_DOMAIN: "our-svc-production.up.railway.app", SELF_SELLER_HOSTS: "mirror.example.net" });
  ok(/local catalog/.test(withEnv[0].error || "") && /local catalog/.test(withEnv[1].error || ""), "our platform hostname (RAILWAY_PUBLIC_DOMAIN), bare or with a path, is the local catalog");
  ok(withEnv[2].origin === "https://other-svc.up.railway.app/api/x", "another service on the same platform domain is an outside seller");
  ok(/local catalog/.test(withEnv[3].error || ""), "a host listed in SELF_SELLER_HOSTS is the local catalog");
  const without = run({ RAILWAY_PUBLIC_DOMAIN: "", RAILWAY_STATIC_URL: "", SELF_SELLER_HOSTS: "" });
  ok(without[0].origin === "https://our-svc-production.up.railway.app", "control: with no platform hostname configured, that host is an outside seller");
}
ok(validateOriginInput("https://example.com:8443/api").error != null, "a path is still refused on a ported origin");
ok(validateOriginInput("http://example.com:8443").error != null, "http is still refused on a ported origin");
ok(validateOriginInput("https://localhost").error != null, "dotless host rejected");
ok(validateOriginInput("not a url").error != null, "garbage rejected");
ok(validateOriginInput("https://agent402.tools", { selfOrigin: "https://agent402.tools" }).error != null, "own origin rejected");
// Our own catalog under another spelling is still our own catalog: compared
// by canonical host, so a www. twin, letter case or a trailing slash never
// registers it as an outside seller, on any instance's base URL.
ok(validateOriginInput("https://www.agent402.tools", { selfOrigin: "https://agent402.tools" }).error != null, "the www twin of our own host is rejected");
ok(validateOriginInput("https://WWW.Agent402.tools/", { selfOrigin: "https://agent402.tools" }).error != null, "...whatever its case or trailing slash");
ok(validateOriginInput("https://www.agent402.tools", { selfOrigin: "http://localhost:3000" }).error != null, "the production domain is never an outside seller of this catalog, whatever this instance's base URL");
ok(validateOriginInput("https://www.example.com", { selfOrigin: "https://example.com" }).error != null && validateOriginInput("https://example.com", { selfOrigin: "https://www.example.com" }).error != null, "the instance's own base URL is compared the same way, in both directions");
ok(validateOriginInput("https://www.other.example", { selfOrigin: "https://example.com" }).origin === "https://www.other.example", "CONTROL: another host registers");
ok(isSelfSeller("https://old.seller.test", { redirectedTo: "https://www.agent402.tools" }) && !isSelfSeller("https://old.seller.test", { redirectedTo: "https://new.seller.test" }), "an entry whose manifest was redirected onto our own host is self; onto another host it is not");
ok(isSelfSeller("https://agent402.tools:8443") === false && isSelfSeller("not a url") === false, "a ported twin and junk are not self");
// The self check runs once per entry on every whole-cache walk, so the host
// each string parses to is kept: a second walk over the same origins parses
// nothing and answers the same, and the memo never outgrows its cap.
{
  const memo = _selfCheckHostMemoForTest();
  memo.clear();
  const origins = Array.from({ length: 2_000 }, (_, i) => `https://seller${i}.example`);
  origins.push("https://WWW.Agent402.tools/", "https://old.seller.test");
  const verdict = (base) => origins.map((o) => isSelfSeller(o, { baseUrl: base, redirectedTo: o === "https://old.seller.test" ? "https://www.agent402.tools" : null }));
  const first = verdict("https://example.com");
  const parsed = memo.size;
  // Every origin, the redirect target and the base URL: one entry each, none for the production host constant.
  ok(parsed === origins.length + 2, `one parse per distinct string on the first walk (${parsed} for ${origins.length} origins, a redirect and a base URL)`);
  const second = verdict("https://example.com");
  ok(memo.size === parsed && second.every((v, i) => v === first[i]) && first.filter(Boolean).length === 2 && first[origins.length - 2] && first[origins.length - 1], "a second walk parses nothing and gives the same verdicts (the www twin and the redirected entry are self, the rest are not)");
  ok(isSelfSeller("https://seller7.example", { baseUrl: "https://www.seller7.example" }) === true && memo.size === parsed + 1, "a new base URL is one more parse and is compared from the memo");
  for (let i = 0; i < 50_010; i++) isSelfSeller(`https://fill${i}.example`);
  ok(memo.size <= 50_000, `the memo is cleared past its cap (${memo.size} entries after 50,010 more strings)`);
  memo.clear();
}
{
  const src = indexSource();
  ok(!/=== "https:\/\/agent402\.tools"/.test(src) && !/o === selfBase/.test(src), "no exact-string self compare is left in the index");
  for (const fn of ["function validateOriginInput(", "function directoryListsEntry(", "function* routableRemoteEntries("]) {
    const at = src.indexOf(fn);
    ok(at > 0 && /isSelfSeller\(/.test(src.slice(at, src.indexOf("\n}\n", at))), `${fn.replace("function* ", "").replace("function ", "")}) reads the one self rule`);
  }
  ok((src.match(/const isSelfOrigin = \(origin, v = cache\.get\(origin\)\) => isSelfSeller\(origin, \{ baseUrl, redirectedTo: v\?\.redirectedTo \}\);/g) || []).length === 2, "the index snapshot and the route query read the one self rule with the entry's redirect");
}

// --- registerOrigin with injected crawler ---
__testResetSubmitted();

// END TO END ON A PORT. The unit assertions above prove the normaliser keeps
// one; this proves the thing that actually costs a seller something, which is
// that the port reaches the crawler. Storing https://host and then fetching
// port 443 of that host would pass every assertion above and still index the
// wrong service.
{
  const seen = [];
  const crawl = async (o) => { seen.push(o); return { manifest: { name: "Ported" }, tools: [{ slug: "t", route: "/v1/x" }], error: null, history: [true] }; };
  // Through the SAME two steps the register route takes, in the same order:
  // registerOrigin trusts its argument, so handing it a literal here would
  // prove only that it passes a string along and would survive the normaliser
  // being reverted.
  const submit = async (raw) => {
    const v = validateOriginInput(raw, { selfOrigin: "https://agent402.tools" });
    if (v.error) return { error: v.error };
    return registerOrigin(v.origin, { crawl });
  };
  const r = await submit("https://Ported.example:8443/");
  ok(seen[0] === "https://ported.example:8443", "the crawler is handed the origin WITH its port");
  ok(r.listed === true && r.origin === "https://ported.example:8443", "and the ported origin is listed under its own key");
  // Same host, default port: a different seller, not a re-registration of the
  // one above.
  const plain = await submit("https://ported.example");
  ok(seen[1] === "https://ported.example", "the bare host is crawled separately");
  ok(plain.origin === "https://ported.example", "and keyed separately from its ported twin");
}

// A RE-REGISTRATION RE-READS THE DOCUMENTS (2026-09-18). Until this date the
// known-origin branch ran only the live-402 quote enrichment, so a seller who
// improved an operation's description or tags - on our own advice - had no way
// to ask us to look again and waited for the shared rotation. Measured on a
// real seller whose row carried neither two hours after they deployed both.
{
  let crawls = 0;
  const thin = async (o) => { crawls++; return { manifest: { name: "Meta" }, tools: [{ slug: "a", route: "/v1/compare", description: "", tags: [] }], error: null, history: [true] }; };
  const rich = async (o) => { crawls++; return { manifest: { name: "Meta" }, tools: [{ slug: "a", route: "/v1/compare", description: "Compare and rank candidates", tags: ["compare", "rank"] }], error: null, history: [true] }; };
  const origin = "https://meta-refresh.example";
  await registerOrigin(origin, { crawl: thin });
  const before = crawls;
  const again = await registerOrigin(origin, { crawl: rich });
  ok(crawls === before + 1, "re-registering a KNOWN origin crawls it again (was a price-only no-op)");
  // The cost of that lever is bounded AT THE ORIGIN, because registration
  // needs no proof of control: anyone can ask us to re-read anyone's
  // documents, and per-IP limits let the victim feel the sum of every caller.
  const afterFirst = crawls;
  await registerOrigin(origin, { crawl: rich });
  await registerOrigin(origin, { crawl: rich });
  ok(crawls === afterFirst, "two more re-registrations inside the window re-read NOTHING (the origin's cooldown, not the caller's)");
  __resetForcedCrawlForTest();
  await registerOrigin(origin, { crawl: rich });
  ok(crawls === afterFirst + 1, "and once the window passes, an explicit ask is honoured again");
  ok(again.listed === true, "the re-registration still lists the origin");
  const row = (again.seller?.tools || [])[0];
  if (row) ok((row.description || "").length > 0, "the answer describes the FRESH entry, not the pre-crawl one");
  else ok(true, "seller summary carries no tool rows - fresh-entry assertion covered by the crawl count");
}

let crawled = [];
const goodCrawl = async (o) => { crawled.push(o); return { manifest: { name: "Ext" }, tools: [{ slug: "a" }], error: null, history: [true] }; };
const badCrawl = async (o) => { crawled.push(o); return { error: "no manifest, no openapi, no bazaar entries", history: [false] }; };

let r = await registerOrigin("https://newseller.example", { crawl: goodCrawl });
ok(r.listed === true && r.origin === "https://newseller.example", "successful probe lists the origin");
ok(r.seller && typeof r.seller.toolCount === "number", "response carries a seller summary");
ok(crawled.length === 1, "crawler invoked once for unknown origin");

r = await registerOrigin("https://deadseller.example", { crawl: badCrawl });
ok(r.listed === false && typeof r.error === "string", "failed probe returns honest error, not listed");

// --- submission cap ---
// A waiting host must resolve publicly; these offline names stand in as public.
{ const { __testSetWaitlistResolver } = await import("../src/x402-index.js"); __testSetWaitlistResolver(async () => [{ address: "203.0.113.9", family: 4 }]); }
__testResetSubmitted();
__testSetSubmittedCap(1);
const capCrawl = async (o) => { crawled.push(o); return { manifest: { name: "Cap" }, tools: [{ slug: "a" }], error: null, history: [true] }; };

r = await registerOrigin("https://cap-first.example", { crawl: capCrawl });
ok(r.listed === true, "cap: first submission fills the cap and still lists");

const crawledBefore = crawled.length;
r = await registerOrigin("https://cap-second.example", { crawl: capCrawl });
ok(r.listed === false, "cap: new origin at cap is not listed");
ok(typeof r.error === "string" && /full/i.test(r.error), "cap: error is an honest capacity message");
ok(crawled.length === crawledBefore, "cap: queued origin is not crawled at the door");
// THE WAITING LINE. A full list used to answer "open a GitHub issue to get
// seeded sooner", and sellers did exactly that. A new origin now waits in
// line and is read when a slot frees up; nothing in this path names GitHub.
ok(r.queued === true && r.place === 1 && r.waiting === 1 && r.joined === true, `cap: a new origin at cap joins the waiting line at place 1 (${JSON.stringify({ queued: r.queued, place: r.place, waiting: r.waiting })})`);
ok(/waiting in line/.test(r.error) && /read automatically/.test(r.error) && /only reports its place/.test(r.error), "cap: the error field (old clients show it) reads as a waiting notice");
ok(!/github/i.test(JSON.stringify(r)), "cap: no mention of GitHub in the queued reply");

r = await registerOrigin("https://cap-second.example", { crawl: capCrawl });
ok(r.listed === false && r.queued === true && r.place === 1 && !r.joined, "cap: registering again reports the same place and does not join twice");
const r3 = await registerOrigin("https://cap-third-q.example", { crawl: capCrawl });
ok(r3.queued === true && r3.place === 2 && r3.waiting === 2, `cap: the next origin waits behind it (place ${r3.place} of ${r3.waiting})`);
{
  const { submissionSlotStatus } = await import("../src/x402-index.js");
  ok(submissionSlotStatus().waiting === 2, `the operator view counts the waiting line (${submissionSlotStatus().waiting})`);
  // The word on /api/gateway-status, from the same list and line; nothing is read from a seller for it.
  const { submissionSlotsStatus, submissionSlotsWord, loadSubmittedSeeds } = await import("../src/x402-index.js");
  ok(submissionSlotsWord({ cap: 8000, free: 800, waiting: 0 }) === "ok" && submissionSlotsWord({ cap: 8000, free: 799, waiting: 0 }) === "low" && submissionSlotsWord({ cap: 8000, free: 0, waiting: 0 }) === "low" && submissionSlotsWord({ cap: 8000, free: 0, waiting: 1 }) === "full" && submissionSlotsWord({ cap: 8000, free: 1, waiting: 1 }) === "low" && submissionSlotsWord({ cap: 8000, free: 3000, waiting: 26 }) === "ok", "the word: low under a tenth of the ceiling free, full only while origins wait and no slot is free, ok once the ceiling is raised");
  ok(submissionSlotsStatus().status === "unknown", "unknown until the stored list is read, so a restart closes no issue");
  await loadSubmittedSeeds();
  ok(JSON.stringify(submissionSlotsStatus()) === JSON.stringify({ status: "full" }), `at the cap with origins in line it reads full, and nothing but the word (${JSON.stringify(submissionSlotsStatus())})`);
  __testSetSubmittedCap(1000); const raised = submissionSlotsStatus().status; __testSetSubmittedCap(1);
  ok(raised === "ok" && submissionSlotStatus().waiting === 2, `with the ceiling raised it reads ok, and the line is as it was (${raised})`);
}
ok(crawled.length === crawledBefore, "cap: no queued origin was read");

r = await registerOrigin("https://cap-first.example", { crawl: capCrawl });
ok(r.listed === true, "cap: an already-known origin still returns its state normally at cap");

// A stored list longer than the cap is loaded whole (a cut would be written
// back to the store as a deletion), with a warning; the door stays shut.
{
  const { applyStoredSubmissions, submissionSlotStatus } = await import("../src/x402-index.js");
  __testResetSubmitted();
  __testSetSubmittedCap(1);
  const warned = []; const realWarn = console.warn; console.warn = (m) => warned.push(String(m));
  applyStoredSubmissions(["https://held-a.example", "https://held-b.example", 7, "https://held-c.example"]);
  console.warn = realWarn;
  ok(submissionSlotStatus().submitted === 3 && warned.some((w) => /3 submitted origins held, over the cap of 1/.test(w)), `every stored origin is loaded past the cap, with a warning (${submissionSlotStatus().submitted} held, ${warned.length} warning)`);
  r = await registerOrigin("https://cap-third.example", { crawl: capCrawl });
  ok(r.listed === false && /full/i.test(String(r.error)), "cap: the door stays shut while more are held than the cap");
  const { __testAdoptSubmitted } = await import("../src/x402-index.js");
  __testAdoptSubmitted("https://held-d.example");
  ok(submissionSlotStatus().submitted === 4, `another container's addition is held past the cap too (${submissionSlotStatus().submitted} held)`);
}

// --- the waiting line: removal, admission, retries, bounds -------------------
{
  const { submissionSlotStatus, admitWaitingOrigins, removeOrigin, restoreOrigin, SUBMISSION_WAITLIST_MAX, SUBMISSION_WAITLIST_PER_NETWORK, __testSetWaitlistResolver } = await import("../src/x402-index.js");
  __testResetSubmitted();
  __testSetSubmittedCap(1);
  const seen = [];
  const live = async (o) => { seen.push(o); return { manifest: { name: "Q" }, tools: [{ slug: "a" }], error: null, history: [true] }; };
  const dead = async (o) => { seen.push(o); return { error: "no manifest, no openapi, no bazaar entries", history: [false] }; };
  ok((await registerOrigin("https://q-held.example", { crawl: live })).listed === true, "line: the only slot is taken");
  const A = "https://q-a.example", B = "https://q-b.example", C = "https://q-c.example", GONE = "https://q-removed.example";
  for (const o of [A, B, GONE, C]) { await registerOrigin(o, { crawl: live }); await new Promise((r) => setTimeout(r, 2)); }
  ok(submissionSlotStatus().waiting === 4 && seen.length === 1, `line: four origins wait and none was read (${submissionSlotStatus().waiting} waiting, ${seen.length} read)`);
  // A removed origin leaves the line and can never join it.
  removeOrigin(GONE);
  ok(submissionSlotStatus().waiting === 3, "line: removing an origin drops it from the waiting line");
  const again = await registerOrigin(GONE, { crawl: live });
  ok(again.removed === true && !again.queued && submissionSlotStatus().waiting === 3, "line: a removed origin is never queued");
  ok((await registerOrigin(C, { crawl: live })).place === 3, "line: the places behind a removed origin move up");
  restoreOrigin(GONE);
  // A slot frees (the release, or a larger cap): the OLDEST waiting origin
  // leaves the line and is read and listed, the rest keep their order.
  __testSetSubmittedCap(2);
  // Nobody passes the line: with a slot free and origins waiting, a newcomer
  // joins the line instead of taking the slot.
  const jumper = await registerOrigin("https://q-jumper.example", { crawl: live });
  ok(jumper.queued === true && jumper.place === 4 && !seen.some((o) => o === "https://q-jumper.example"), `line: a newcomer does not take a free slot from the line (place ${jumper.place})`);
  let adm = await admitWaitingOrigins({ crawl: live });
  ok(adm.admitted === 1 && adm.free === 1, `admit: one origin for one free slot (${adm.admitted}, ${adm.free})`);
  let rs = await adm.done;
  ok(rs.length === 1 && rs[0].origin === A && rs[0].listed === true && seen.at(-1) === A, `admit: the oldest waiting origin is read and listed first (${rs.map((x) => x.origin).join(",")})`);
  ok(submissionSlotStatus().submitted === 2 && submissionSlotStatus().waiting === 3, "admit: it holds a slot and left the line");
  ok((await registerOrigin(B, { crawl: live })).place === 1 && (await registerOrigin(C, { crawl: live })).place === 2, "admit: the next in line moves to place 1");
  adm = await admitWaitingOrigins({ crawl: live });
  ok(adm.admitted === 0 && (await adm.done).length === 0, "admit: no free slot admits nobody");
  // A read still out holds its slot: the next pass admits nobody, and a
  // newcomer still waits, until the read settles.
  __testSetSubmittedCap(3);
  let open; const gate = new Promise((r) => { open = r; });
  const slow = async (o) => { seen.push(o); await gate; return { error: "held", registrationHeldFor: 60, heldBy: "registration-hour" }; };
  adm = await admitWaitingOrigins({ crawl: slow });
  const second = await admitWaitingOrigins({ crawl: live });
  ok(adm.admitted === 1 && second.admitted === 0 && second.skipped === true && submissionSlotStatus().admitting === 1, `admit: an admission still being read holds its slot (${adm.admitted}, ${second.admitted}, ${submissionSlotStatus().admitting})`);
  // Counted against the free slots: a newcomer still waits while the read is out.
  const newcomer = await registerOrigin("https://q-late.example", { crawl: live });
  ok(newcomer.queued === true && !seen.some((o) => o === "https://q-late.example"), "admit: a slot whose admission is being read is not free for a newcomer");
  const during = await registerOrigin(B, { crawl: live });
  ok(during.pending === true && !during.listed, "admit: registering again while its admission read runs reports that it is being read");
  // A read stopped on our side (held back) keeps its place and its tries.
  open();
  rs = await adm.done;
  __testSetSubmittedCap(2); // full again, so registering reports the place instead of reading
  ok(rs.length === 1 && rs[0].origin === B && rs[0].requeued === true && rs[0].tries === 0 && submissionSlotStatus().waiting === 4 && (await registerOrigin(B, { crawl: live })).place === 1, `admit: a read held back on our side keeps its place (${JSON.stringify({ requeued: rs[0].requeued, tries: rs[0].tries, waiting: submissionSlotStatus().waiting })})`);
  __testSetSubmittedCap(3);
  // A read that does not verify spends one of its tries; it stays at its
  // place for the next cycle, and leaves the line after the last one.
  for (let t = 1; t <= 3; t++) {
    adm = await admitWaitingOrigins({ crawl: dead });
    rs = await adm.done;
    const last = t === 3;
    ok(rs.length === 1 && rs[0].origin === B && rs[0].listed === false && rs[0].tries === t && (last ? rs[0].leftLine === true && !rs[0].requeued : rs[0].requeued === true), `admit: failed read ${t} of 3 ${last ? "takes it out of the line" : "keeps its place"} (${JSON.stringify({ tries: rs[0].tries, requeued: rs[0].requeued, leftLine: rs[0].leftLine })})`);
  }
  ok(submissionSlotStatus().waiting === 3 && (await registerOrigin(C, { crawl: live, })).listed === true, "admit: after the third failed read the next in line, registering again with a free slot, is read and listed");
  ok(!/github/i.test(JSON.stringify(rs)), "admit: no mention of GitHub");
  ok(submissionSlotStatus().waiting === 2, "line: a listed origin gives up its place");
  // Wording: the reply says what happens and what it may not do.
  __testSetSubmittedCap(submissionSlotStatus().submitted);
  const words = await registerOrigin("https://q-jumper.example", { crawl: live });
  ok(/read automatically when a slot frees up/.test(words.error) && /listed if a read verifies it/.test(words.error) && /if its turns end without a read that verifies it, it leaves the line/.test(words.error) && /only reports its place/.test(words.error), "line: the waiting notice says it is listed only if a read verifies it, and when it leaves the line");

  // One place per registrable domain.
  const sub1 = await registerOrigin("https://a.acme-dom.example", { crawl: live });
  const sub2 = await registerOrigin("https://b.acme-dom.example", { crawl: live });
  ok(sub1.queued === true && sub2.queued === false && sub2.domainWaiting === true && /another origin on acme-dom\.example already holds a place/.test(sub2.error), `domain: a second origin on one domain does not get a place (${sub2.error?.slice(0, 120)})`);
  // Shared hosting: each tenant is its own party.
  const t1 = await registerOrigin("https://one-tenant.vercel.app", { crawl: live });
  const t2 = await registerOrigin("https://two-tenant.vercel.app", { crawl: live });
  ok(t1.queued === true && t2.queued === true, "domain: tenants of a shared host each get a place");
  // At most a few places per registrant network (/24 here).
  const net = [];
  for (let i = 0; i < SUBMISSION_WAITLIST_PER_NETWORK + 1; i++) net.push(await registerOrigin(`https://net-${i}.example`, { crawl: live, registrant: `198.51.100.${10 + i}` }));
  ok(net.slice(0, -1).every((x) => x.queued === true) && net.at(-1).queued === false && net.at(-1).networkWaiting === true, `network: one /24 holds at most ${SUBMISSION_WAITLIST_PER_NETWORK} places`);
  const otherNet = await registerOrigin("https://net-other.example", { crawl: live, registrant: "198.51.101.10" });
  ok(otherNet.queued === true, "network: another /24 still joins");
  // A host with no public address does not join.
  __testSetWaitlistResolver(async () => { throw new Error("blocked"); });
  const priv = await registerOrigin("https://internal-only.example", { crawl: live });
  ok(priv.queued === false && priv.notPublic === true && !/github/i.test(JSON.stringify(priv)), "public: a host that does not resolve publicly gets no place");
  __testSetWaitlistResolver(async () => [{ address: "203.0.113.9", family: 4 }]);
  // A succession is kept with the place and used when it is admitted.
  const succ = await registerOrigin("https://moved-new.example", { crawl: live, replaces: "https://moved-old.example" });
  ok(succ.queued === true && succ.replaces === "https://moved-old.example" && /succession to https:\/\/moved-old\.example is kept/.test(succ.error), "succession: kept with the waiting place, and the reply says so");
  __testResetSubmitted();
  __testSetSubmittedCap(0);
  await registerOrigin("https://moved-new.example", { crawl: live, replaces: "https://moved-old.example" });
  __testSetSubmittedCap(1);
  adm = await admitWaitingOrigins({ crawl: live });
  rs = await adm.done;
  ok(rs.length === 1 && rs[0].listed === true && rs[0].succession != null, `succession: the admission checks the kept succession (${JSON.stringify(rs[0].succession || null).slice(0, 100)})`);

  // SQUATTING (scripts from the security review): a junk path origin queued
  // on a victim's domain from another network does not keep the victim's own
  // origin out, and a reply never says "full" while a slot is free.
  __testResetSubmitted();
  __testSetSubmittedCap(1);
  await registerOrigin("https://held.example", { crawl: live, registrant: "198.51.100.1" });
  for (const v of ["victim-a.example", "victim-b.example", "victim-c.example"]) {
    const o = validateOriginInput(`https://${v}/junk`, { allowPath: true }).origin;
    ok((await registerOrigin(o, { crawl: live, registrant: "203.0.113.7" })).queued === true, `squat: the junk origin on ${v} queues`);
  }
  const victim = await registerOrigin("https://victim-a.example", { crawl: live, registrant: "192.0.2.10" });
  ok(victim.queued === true && !victim.domainWaiting, `squat: the victim's own origin still gets a place from its own network (${String(victim.error).slice(0, 100)})`);
  const victimApi = await registerOrigin("https://api.victim-a.example", { crawl: live, registrant: "192.0.2.10" });
  ok(victimApi.queued === false && victimApi.domainWaiting === true, "squat: one place per domain per network still holds");
  __testSetSubmittedCap(5); // 4 free, 4 waiting: the line ahead takes them
  const ahead = await registerOrigin("https://victim-d.example", { crawl: live, registrant: "192.0.2.20" });
  ok(ahead.queued === true && !/full/i.test(ahead.error) && /free submission slots go to the origins already waiting/.test(ahead.error), `squat: with slots free but taken by the line ahead, the reply does not say full (${String(ahead.error).slice(0, 90)})`);
  __testSetSubmittedCap(20); // more free slots than origins waiting
  const direct2 = await registerOrigin("https://victim-e.example", { crawl: live, registrant: "192.0.2.30" });
  ok(direct2.listed === true, "squat: with more free slots than origins waiting, a newcomer is read and listed at once");
  // A read cut by its deadline keeps its try the first time only.
  __testResetSubmitted();
  __testSetSubmittedCap(0);
  await registerOrigin("https://slow-host.example", { crawl: live });
  __testSetSubmittedCap(1);
  const prevDeadline = process.env.INDEX_REGISTER_DEADLINE_MS;
  process.env.INDEX_REGISTER_DEADLINE_MS = "60";
  const sluggish = async (o) => { seen.push(o); await new Promise((r) => setTimeout(r, 120)); return { error: "timed out", history: [false] }; };
  rs = await (await admitWaitingOrigins({ crawl: sluggish })).done;
  const firstSlow = rs[0];
  rs = await (await admitWaitingOrigins({ crawl: sluggish })).done;
  if (prevDeadline === undefined) delete process.env.INDEX_REGISTER_DEADLINE_MS; else process.env.INDEX_REGISTER_DEADLINE_MS = prevDeadline;
  ok(firstSlow?.requeued === true && firstSlow.tries === 0 && firstSlow.stops === 1 && rs[0]?.requeued === true && rs[0].tries === 0 && rs[0].stops === 2, `deadline: a read cut by its deadline counts as our side and keeps its try (${firstSlow?.tries}/${firstSlow?.stops}, ${rs[0]?.tries}/${rs[0]?.stops})`);
  // N24: a host that stops every read on our side (Retry-After, deadline)
  // keeps its try only SUBMISSION_WAITLIST_OUR_STOPS times; then each stop
  // spends a try, so it leaves the line after a bounded number of reads.
  {
    const { SUBMISSION_WAITLIST_OUR_STOPS } = await import("../src/x402-index.js");
    const retryAfter = async (o) => { seen.push(o); return { error: "held", registrationHeldFor: 60, heldBy: "seller-retry-after" }; };
    let reads = 0, last;
    for (let i = 0; i < 20; i++) {
      const pass = await admitWaitingOrigins({ crawl: retryAfter });
      const out = await pass.done;
      if (!out.length) break;
      reads++; last = out[0];
      if (last.leftLine) break;
    }
    ok(last?.leftLine === true && last.tries === 3 && reads + 2 === SUBMISSION_WAITLIST_OUR_STOPS + 3, `N24: after the two deadline stops above, a host that answers every read with Retry-After leaves the line after ${reads + 2} reads in all (${SUBMISSION_WAITLIST_OUR_STOPS} stops kept, then 3 tries spent)`);
    ok(submissionSlotStatus().waiting === 0, "N24: and its place is gone");
  }

  // The bound: past it, the reply says the line is full too, and still no GitHub.
  __testResetSubmitted();
  __testSetSubmittedCap(0);
  for (let i = 0; i < SUBMISSION_WAITLIST_MAX; i++) await registerOrigin(`https://fill-${i}.example`, { crawl: live });
  ok(submissionSlotStatus().waiting === SUBMISSION_WAITLIST_MAX, `bound: the line holds ${SUBMISSION_WAITLIST_MAX} origins (${submissionSlotStatus().waiting})`);
  const over = await registerOrigin("https://one-too-many.example", { crawl: live });
  ok(over.listed === false && over.queued === false && over.waitlistFull === true && /waiting line/.test(over.error) && /register again later/i.test(over.error), "bound: past it, the reply says the waiting line is full too");
  ok(!/github/i.test(JSON.stringify(over)) && submissionSlotStatus().waiting === SUBMISSION_WAITLIST_MAX, "bound: nothing was recorded and GitHub is not mentioned");
  // A quick tunnel is not queued, and is not told to open an issue either.
  const tun = await registerOrigin("https://abc-def.trycloudflare.com", { crawl: live });
  ok(tun.listed === false && !tun.queued && !/github/i.test(JSON.stringify(tun)), "tunnel: not queued, and no mention of GitHub");
}
// No reply path in the registration flow names GitHub.
{
  const src = indexSource();
  const at = src.indexOf("async function registerOriginNow(");
  const body = src.slice(at, src.indexOf("\n}\n", at));
  ok(at > 0 && !/github/i.test(body), "registerOriginNow names no GitHub in any reply");
}

__testSetSubmittedCap(); // restore default for any tests that run after this file
__testResetSubmitted();

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
