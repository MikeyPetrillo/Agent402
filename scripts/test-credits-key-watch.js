// A credits key used again after a long idle period is counted for the
// operator, and, with the network watch on, counted again when it came from a
// network not on file for the key (src/credits-key-watch.js).
//
//   node scripts/test-credits-key-watch.js     (offline, stubbed Stripe)
//
// What this pins:
//  - the idle return is read from the key's own last use (else its creation),
//    at the configured number of days, once per key however many calls arrive
//    together, and never for a loopback call or a connector grant's;
//  - with the watch off nothing is kept and no file is written;
//  - with it on, the document holds keyed digests only (no key, key id or
//    address), a network is an IPv4 /24 or an IPv6 /48, a known network is not
//    a new one, a key with no history is counted as an idle return alone, the
//    history is read back after a restart, and the rows are bounded and aged;
//  - through the real credits gate an idle key's call is served exactly as
//    any other (same status, same headers), and counted.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { oneUtcDay } from "./lib/one-utc-day.js";

// The gate's counts are read under the UTC day they were made in.
await oneUtcDay(120_000);

const DIR = mkdtempSync(join(tmpdir(), "credits-key-watch-"));
process.env.CREDITS_OPS_COUNTS_FILE = join(DIR, "counts.json");
process.env.CREDITS_KEY_WATCH_FILE = join(DIR, "watch.json");
process.env.POW_SECRET = "credits-key-watch-test-secret"; // digests that survive the simulated restart
delete process.env.CREDITS_KEY_NETWORK_WATCH;
delete process.env.CREDITS_KEY_IDLE_DAYS;
void looseCreditsChecks;
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const W = await import("../src/credits-key-watch.js");
const O = await import("../src/credits-ops-counts.js");
const DAY = 86_400_000;
const T = Date.UTC(2027, 0, 10, 12); // a pinned clock for the unit half
const ago = (days, from = T) => new Date(from - days * DAY).toISOString();
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);
const counts = async (t = T) => { const s = await O.creditsOpsSummary({ now: t }); return [s.today.idleKeyReturns, s.today.idleKeyNewNetwork]; };
const OFF = {}, ON = { CREDITS_KEY_NETWORK_WATCH: "on" };

// ---- the switches ------------------------------------------------------------
ok(W.creditsKeyIdleDays({}) === 30 && W.creditsKeyIdleDays({ CREDITS_KEY_IDLE_DAYS: "7" }) === 7 && W.creditsKeyIdleDays({ CREDITS_KEY_IDLE_DAYS: "0" }) === 30 && W.creditsKeyIdleDays({ CREDITS_KEY_IDLE_DAYS: "99999" }) === 3650, "the idle period defaults to 30 days and reads CREDITS_KEY_IDLE_DAYS (1 to 3650)");
ok(W.creditsKeyNetworkWatchOn({}) === false && W.creditsKeyNetworkWatchOn({ CREDITS_KEY_NETWORK_WATCH: "true" }) === false && W.creditsKeyNetworkWatchOn(ON) === true, "the network watch is off unless its switch is exactly on");

// ---- watch off: the idle return alone, nothing kept ---------------------------
{
  const use = (o) => W.noteCreditsKeyUse({ now: T, env: OFF, ip: "203.0.113.9", ...o });
  ok(JSON.stringify(use({ keyId: "ck_recent", lastUsedAt: ago(29.9) })) === JSON.stringify({ idle: false, newNetwork: null }), "a key used inside the idle period is not an idle return");
  ok((await counts()).join() === "0,0", "control: nothing is counted for it");
  ok(JSON.stringify(use({ keyId: "ck_idle", lastUsedAt: ago(30) })) === JSON.stringify({ idle: true, newNetwork: null }), "a key last used 30 days ago is an idle return; with the watch off nothing is said of its network");
  ok((await counts()).join() === "1,0", "it is counted once, as an idle return");
  for (let i = 0; i < 5; i++) use({ keyId: "ck_idle", lastUsedAt: ago(30) });
  ok((await counts()).join() === "1,0", "calls that arrive together on one key are one return, not six");
  use({ keyId: "ck_idle", lastUsedAt: ago(30), now: T + DAY + 1 });
  ok((await counts(T + DAY + 1)).join() === "1,0" && (await O.creditsOpsSummary({ now: T + DAY + 1 })).last7Days.idleKeyReturns === 2, "the same key idle again a day later is a return of its own");
  use({ keyId: "ck_week", lastUsedAt: ago(8), env: { CREDITS_KEY_IDLE_DAYS: "7" } });
  ok((await counts()).join() === "2,0", "the configured idle period is the one applied");
  ok(use({ keyId: "ck_never", lastUsedAt: null }).idle === false && use({ keyId: "ck_bad", lastUsedAt: "not a date" }).idle === false, "a key with no readable last use is not an idle return");
  ok(use({ keyId: "ck_loop", lastUsedAt: ago(90), ip: "127.0.0.1" }) === null && use({ keyId: "ck_loop", lastUsedAt: ago(90), ip: "::1" }) === null && use({ keyId: "", lastUsedAt: ago(90) }) === null && use({ keyId: 7, lastUsedAt: ago(90) }) === null, "a loopback call, and a use that names no key, are not read");
  ok((await counts()).join() === "2,0", "and count nothing");
  const f = await W.flushCreditsKeyWatch({ now: T });
  ok(f.ok && f.flushed === false && !existsSync(process.env.CREDITS_KEY_WATCH_FILE), "with the watch off nothing is kept: no network is remembered and no file is written");
  ok(JSON.stringify(W.creditsKeyWatchStatus(OFF)) === JSON.stringify({ idleDays: 30, networkWatch: "off", keysOnFile: null, unwritten: 0, keepDays: 400, failures: 0 }), "the operator's read of the watch says so");
}

// ---- watch on: digests only, and the network judged against the history -------
{
  const use = (o) => W.noteCreditsKeyUse({ now: T, env: ON, ...o });
  // Three keys seen on a network while in use (no idle return).
  ok(use({ keyId: "ck_home", ip: "198.51.100.7", lastUsedAt: ago(1) }).idle === false, "a key in use is remembered on its network, with no event");
  use({ keyId: "ck_moved", ip: "198.51.100.7", lastUsedAt: ago(1) });
  use({ keyId: "ck_v6", ip: "2001:db8:aa:1::5", lastUsedAt: ago(1) });
  ok((await W.flushCreditsKeyWatch({ now: T })).flushed === true && existsSync(process.env.CREDITS_KEY_WATCH_FILE), "the networks are folded into the document");
  const text = readFileSync(process.env.CREDITS_KEY_WATCH_FILE, "utf8");
  const stored = JSON.parse(text);
  const rows = Object.entries(stored.rows || {});
  ok(rows.length === 3 && rows.every(([k, r]) => /^[0-9a-f]{16}$/.test(k) && r.day === dayOf(T) && r.nets.length === 1 && /^[0-9a-f]{16}$/.test(r.nets[0])), "one row per key: a 16-character digest naming it, its networks' digests and the day");
  ok(!/ck_|198\.51\.100|2001:db8|a402_|@/.test(text) && Object.keys(stored).sort().join() === "rows,v" && rows.every(([, r]) => Object.keys(r).sort().join() === "day,nets"), "the document holds digests only: no key id, key, address or email, and no other field");
  ok(stored.rows[W.creditsKeyWatchKeyDigest("ck_home")]?.nets[0] === W.creditsKeyWatchNetworkDigest("198.51.100.200") && W.creditsKeyWatchNetworkDigest("198.51.100.7") !== W.creditsKeyWatchNetworkDigest("198.51.101.7"), "an IPv4 network is its /24: another host in it is the same network, the next /24 is not");
  ok(W.creditsKeyWatchNetworkDigest("2001:db8:aa:1::5") === W.creditsKeyWatchNetworkDigest("2001:db8:aa:ffff::9") && W.creditsKeyWatchNetworkDigest("2001:db8:aa:1::5") !== W.creditsKeyWatchNetworkDigest("2001:db8:ab:1::5"), "an IPv6 network is its /48");

  // Forty days on: each key returns.
  const T2 = T + 40 * DAY;
  const back = (o) => W.noteCreditsKeyUse({ now: T2, env: ON, lastUsedAt: ago(40, T2), ...o });
  ok(JSON.stringify(back({ keyId: "ck_home", ip: "198.51.100.99" })) === JSON.stringify({ idle: true, newNetwork: false }), "an idle key back on a network on file is an idle return, not a new network");
  ok((await counts(T2)).join() === "1,0", "counted as an idle return alone");
  ok(JSON.stringify(back({ keyId: "ck_moved", ip: "192.0.2.44" })) === JSON.stringify({ idle: true, newNetwork: true }), "an idle key back from a network not on file is both");
  ok((await counts(T2)).join() === "2,1", "counted as an idle return and as a new network");
  ok(back({ keyId: "ck_v6", ip: "2001:db8:aa:77::1" }).newNetwork === false && back({ keyId: "ck_v6b", ip: "2001:db8:aa:77::1" }).newNetwork === null, "an IPv6 key back inside its /48 is on a known network; a key with no history is an idle return alone");
  ok((await counts(T2)).join() === "4,1", "a key with nothing on file never counts as a new network");
  ok(W.noteCreditsKeyUse({ now: T2, env: ON, keyId: "ck_moved", ip: "192.0.2.45", lastUsedAt: ago(0.01, T2) }).newNetwork === null, "a key in use is never judged: a new network alone is no event");

  // A restart: the history is read back from the document.
  await W.flushCreditsKeyWatch({ now: T2 });
  W.__resetCreditsKeyWatchForTest();
  ok((await W.__loadCreditsKeyWatchForTest()) === 4, "after a restart the rows are read back from the document");
  const T3 = T2 + 45 * DAY;
  const later = (o) => W.noteCreditsKeyUse({ now: T3, env: ON, lastUsedAt: ago(45, T3), ...o });
  ok(later({ keyId: "ck_moved", ip: "192.0.2.1" }).newNetwork === false && later({ keyId: "ck_moved", ip: "198.51.100.1" }).newNetwork === false, "both networks the key was used from are on file after the restart");
  ok(later({ keyId: "ck_home", ip: "203.0.113.50" }).newNetwork === true, "and a third network is a new one");
  ok((await counts(T3)).join() === "2,1", "the restart does not lose the counts' meaning: two returns, one from a new network");

  // Bounds: at most MAX_NETS networks a key, newest first; rows age out; the document is capped.
  for (let i = 1; i <= 6; i++) W.noteCreditsKeyUse({ now: T3 + i, env: ON, keyId: "ck_roams", ip: `10.${i}.0.1`, lastUsedAt: ago(1, T3) });
  await W.flushCreditsKeyWatch({ now: T3 + 10 });
  const after = JSON.parse(readFileSync(process.env.CREDITS_KEY_WATCH_FILE, "utf8")).rows;
  const roams = after[W.creditsKeyWatchKeyDigest("ck_roams")];
  ok(roams.nets.length === W.CREDITS_KEY_WATCH_MAX_NETS && roams.nets[0] === W.creditsKeyWatchNetworkDigest("10.6.0.1") && !roams.nets.includes(W.creditsKeyWatchNetworkDigest("10.1.0.1")), `a key keeps its ${W.CREDITS_KEY_WATCH_MAX_NETS} newest networks`);
  const aged = W.pruneCreditsKeyWatchRows({ ["a".repeat(16)]: { nets: [], day: dayOf(T3 - 400 * DAY) }, ["b".repeat(16)]: { nets: [], day: dayOf(T3 - 399 * DAY) }, "not-a-digest": { nets: [], day: dayOf(T3) }, ["c".repeat(16)]: { nets: ["198.51.100.7"], day: dayOf(T3) } }, T3);
  ok(Object.keys(aged).join() === "b".repeat(16), "a row is deleted 400 days after its last change, and a row that is not digests is never kept");
  const many = Object.fromEntries(Array.from({ length: W.CREDITS_KEY_WATCH_MAX_KEYS + 5 }, (_, i) => [i.toString(16).padStart(16, "0"), { nets: [], day: dayOf(T3 - (i < 5 ? 30 : 1) * DAY) }]));
  const capped = W.pruneCreditsKeyWatchRows(many, T3);
  ok(Object.keys(capped).length === W.CREDITS_KEY_WATCH_MAX_KEYS && !("0".repeat(16) in capped), "the document is capped, the oldest rows going first");
}

// ---- the unwritten rows are capped, and a full cap recovers at the next fold ----
{
  W.__resetCreditsKeyWatchForTest();
  const CAP = W.CREDITS_KEY_WATCH_PENDING_MAX;
  const use = (keyId, ip = "198.51.100.7") => W.noteCreditsKeyUse({ now: T, env: ON, ip, keyId, lastUsedAt: ago(1) });
  await W.__loadCreditsKeyWatchForTest(T);
  for (let i = 0; i < CAP; i++) use(`ck_cap_${i}`);
  ok(CAP >= 100 && W.creditsKeyWatchStatus(ON).unwritten === CAP, `one row a key waits to be written, up to the cap (${W.creditsKeyWatchStatus(ON).unwritten} of ${CAP})`);
  use("ck_cap_over");
  ok(W.creditsKeyWatchStatus(ON).unwritten === CAP, "a new key that arrives while the cap is full is not remembered, and the map does not grow");
  use("ck_cap_0", "203.0.113.200");
  ok(W.creditsKeyWatchStatus(ON).unwritten === CAP, "a key already waiting still adds a network to its own row");
  const folded = await W.flushCreditsKeyWatch({ now: T });
  ok(folded.ok === true && folded.flushed === true && W.creditsKeyWatchStatus(ON).unwritten === 0, `the fold writes the rows and starts an empty map (${JSON.stringify(folded)})`);
  use("ck_cap_over");
  ok(W.creditsKeyWatchStatus(ON).unwritten === 1, "after the fold a new key gets a row: a full cap lasts one flush period at most");
  await W.flushCreditsKeyWatch({ now: T });
  W.__resetCreditsKeyWatchForTest();
}

// ---- the real gate: an idle key's call is served as any other, and counted ----
{
  W.__resetCreditsKeyWatchForTest();
  const { createCredits } = await import("../src/credits.js");
  const sessions = { cs_paid: { id: "cs_paid", mode: "payment", payment_status: "paid", payment_intent: "pi_1", customer_details: { email: "c@x.com" }, metadata: { credits_pack: "credits-20" } } };
  const stripe = { checkout: { sessions: { create: async () => ({ id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" }), retrieve: async (id) => { const s = sessions[id]; if (!s) throw new Error("no"); return s; } } } };
  const storeDir = join(DIR, "store");
  const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir, onDebit: () => {}, onLoad: () => {}, log: () => {} });
  const minted = await cr.claim("cs_paid");
  ok(minted.status === "minted", "a paid session mints a key");
  const fakeRes = () => { const r = new EventEmitter(); r.statusCode = 200; r.headersSent = false; r.end = () => r; r.headers = {}; r.setHeader = (k, v) => { r.headers[k] = v; }; r.getHeader = (k) => r.headers[k]; r.status = (c) => { r.statusCode = c; return r; }; r.json = (b) => { r.body = b; return r; }; return r; };
  const priceFor = (m, p) => (p === "/api/whois" ? { priceUsd: 0.001, slug: "whois" } : null);
  const settle = () => new Promise((r) => setTimeout(r, 60));
  const call = async (ip, grantOf = null) => {
    const gate = grantOf ? cr.gate(priceFor, { grantOf }) : cr.gate(priceFor);
    const req = { method: "GET", path: "/api/whois", headers: grantOf ? {} : { authorization: `Bearer ${minted.key}` }, ip };
    const res = fakeRes(); let nexted = false;
    await gate(req, res, () => { nexted = true; });
    await settle();
    if (nexted) { res.statusCode = 200; res.emit("finish"); await settle(); }
    return { nexted, status: res.statusCode, headers: Object.keys(res.headers).sort().join(","), body: res.body };
  };
  const today = async () => { const s = await O.creditsOpsSummary(); return [s.today.idleKeyReturns, s.today.idleKeyNewNetwork]; };
  const base = await today();
  const first = await call("203.0.113.9");
  ok(first.nexted && (await today()).join() === base.join(), "control: a key used soon after it was bought is served and is no idle return");
  // The record's own dates say the key sat unused for forty days.
  const recFile = readdirSync(storeDir, { recursive: true }).map((f) => join(storeDir, String(f))).find((f) => f.endsWith(".json") && (() => { try { return JSON.parse(readFileSync(f, "utf8")).keyId === minted.keyId; } catch { return false; } })());
  ok(!!recFile, "found the key's record");
  const rec = JSON.parse(readFileSync(recFile, "utf8"));
  const old = new Date(Date.now() - 40 * DAY).toISOString();
  writeFileSync(recFile, JSON.stringify({ ...rec, lastUsedAt: old, createdAt: old }));
  const viaGrant = await call("203.0.113.9", () => ({ id: "g1", keyId: minted.keyId, capUsd: 5 }));
  ok(viaGrant.nexted && (await today()).join() === base.join(), "a connector grant's call on the idle key is served and not read as the key arriving");
  writeFileSync(recFile, JSON.stringify({ ...JSON.parse(readFileSync(recFile, "utf8")), lastUsedAt: old, createdAt: old }));
  const [idleA, idleB] = await Promise.all([call("203.0.113.9"), call("203.0.113.9")]);
  ok(idleA.nexted && idleB.nexted && idleA.status === first.status && idleA.headers === first.headers && idleA.body === undefined, `the idle key's calls are served exactly as the first was: same status and the same headers (${idleA.headers})`);
  const now2 = await today();
  ok(now2[0] === base[0] + 1 && now2[1] === base[1], `and the return is counted once for the two calls (${now2.join()})`);
  ok(!existsSync(process.env.CREDITS_KEY_WATCH_FILE) || (await W.flushCreditsKeyWatch()).flushed === false, "with the watch off the gate keeps no network");
  ok(JSON.stringify(JSON.parse(readFileSync(recFile, "utf8"))).includes("203.0.113") === false, "the key's record holds no address");
}

// ---- the caller paths -----------------------------------------------------------
{
  const read = (f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
  const credits = read("credits.js");
  ok(/if \(!grantOf\?\.\(req\)\) noteCreditsKeyUse\(\{ keyId: a\.keyId, ip: req\.ip, lastUsedAt: a\.usedBefore \}\);/.test(credits) && /usedBefore: rec\.lastUsedAt \|\| rec\.createdAt \|\| null/.test(credits), "the credits gate notes each accepted bearer use with the key's last use before it");
  ok(/app\.get\("\/__operator\/credits\.json"[\s\S]{0,200}operatorAuthed\(req\)[\s\S]{0,900}keyWatch: creditsKeyWatchStatus\(\)/.test(read("server/operator-credits.js")), "the operator credits view (token-authed) serves the watch's switches beside the counts");
  ok(O.CREDITS_OPS_EVENTS.includes("idleKeyReturns") && O.CREDITS_OPS_EVENTS.includes("idleKeyNewNetwork"), "both counts are events of the operator's credits counts");
  const { serverSource } = await import("./lib/server-source.js");
  ok(/flushCreditsKeyWatch\(\)/.test(serverSource()), "the drain folds the networks not yet written");
  const privacy = read("privacy.js");
  ok(!/CREDITS_KEY_NETWORK_WATCH/.test(privacy), "the privacy page carries no sentence for the watch yet, which is why it ships off");
  ok(/creditsKeyNetworkWatchOn = \(env = process\.env\) => String\(env\.CREDITS_KEY_NETWORK_WATCH \|\| ""\) === "on"/.test(read("credits-key-watch.js")), "and the watch keeps nothing unless its switch is exactly on");
}

console.log(`\ntest-credits-key-watch: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
