// The operator sign-in watch (src/operator-sign-in-watch.js) and the
// one-address burst word (src/server/operator-auth.js).
//   - it pages on a person's credential used for the first time, from a new
//     country, or typed at the sign-in form from a new network;
//   - it stays quiet for the owner's known places, for a passkey on a new
//     network, for automation (runners that change address, and a token's
//     first use), and for an expired session cookie sent many times;
//   - one event is raised once for two containers, survives a restart, and a
//     store that does not answer loses nothing;
//   - the words are for the operator and the status probe only, and nothing a
//     monitor or an issue reads holds an address, a country or a credential.
import "./lib/offline-stores.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "a402-signin-watch-"));
process.env.POW_SECRET = "sign-in-watch-test-secret";
process.env.OPERATOR_ACCESS_FILE = join(DIR, "access.json");
process.env.OPERATOR_SIGN_IN_WATCH_FILE = join(DIR, "watch.json");
const W = await import("../src/operator-sign-in-watch.js");
const A = await import("../src/operator-access-record.js");
const DAY = 86_400_000, T = Date.now();
const from = (c) => ({ viaCdn: true, headers: { "cf-ipcountry": c } });
const use = async (req, o) => { W.noteOperatorCredentialUse(req, o); await W.flushOperatorSignInWatch(); };
const word = (now) => W.operatorSignInStatus(now).status;
const events = () => W.operatorSignInEvents();

// ---- the baseline: what the access record already holds is known ---------------
A.noteOperatorAccess("sign-in", { ip: "198.51.100.7", actor: "legacy", now: T - 3 * DAY });
A.noteOperatorAccess("read", { ip: "192.0.2.9", actor: "canary", now: T - 3 * DAY });
await A.flushOperatorAccess();
ok(word() === "unknown", "before the store was read the word is unknown, never ok");
const home = { credential: "legacy", person: true, signIn: true, ip: "198.51.100.7", now: T };
await use(from("US"), home);
ok(word() === "ok" && events().length === 0, "the owner's sign-in from a client the record already holds raises nothing");
await use(from("US"), { ...home, ip: "198.51.200.80" });
ok(events().length === 0, "nor does another address of the same network");
for (const ip of ["20.1.2.3", "52.9.8.7", "13.64.1.1", "2603:1030::1"]) await use(from("US"), { credential: "legacy", person: true, ip, now: T });
ok(events().length === 0, "header use of the shared token from runners on many networks of a known country raises nothing");
for (const [c, ip] of [["US", "20.1.2.3"], ["NL", "51.1.1.1"], ["IE", "52.1.1.1"]]) await use(from(c), { credential: "heartbeat", person: false, ip, now: T });
ok(events().length === 0 && word() === "ok", "an automation's token raises nothing, on its first use or from a new country");

// ---- what pages ------------------------------------------------------------------
const warned = []; const warn = console.warn; console.warn = (...a) => warned.push(a.join(" "));
await use(from("US"), { ...home, ip: "203.0.113.5" });
ok(events().length === 1 && events()[0].why === "new-network" && word() === "unexpected", "a token typed at the sign-in form from a new network pages");
await use(from("US"), { ...home, ip: "203.0.113.9" });
ok(events().length === 1, "once: the place is known from then on");
await use(from("RO"), { credential: "legacy", person: true, ip: "20.1.2.3", now: T });
ok(events().length === 2 && events()[0].why === "new-country" && events()[0].country === "RO", "header use of the shared token from a new country pages");
await use({ headers: { "cf-ipcountry": "US" } }, { credential: "legacy", person: true, ip: "20.1.2.3", now: T });
ok(events().length === 3 && events()[0].country === "--", "a country header on a request not proven to come through the CDN is not believed: it is a place of its own");
await use(from("US"), { credential: "passkey:0123456789abcdef", person: true, signIn: true, ip: "198.51.100.7", now: T });
ok(events().length === 4 && events()[0].why === "first-use", "a passkey's first use pages (one somebody else enrolled shows here)");
await use(from("US"), { credential: "passkey:0123456789abcdef", person: true, signIn: true, ip: "8.8.4.4", now: T });
ok(events().length === 4, "the same passkey on another network raises nothing: the owner's phone");
await use(from("US"), { credential: "owner", person: true, ip: "198.51.100.7", now: T });
ok(events().length === 5 && events()[0].why === "first-use", "a person's actor token used for the first time pages");
console.warn = warn;
ok(warned.length === 5 && warned.every((l) => /\[operator-sign-in\] unexpected use/.test(l) && !/\d+\.\d+\.\d+\.\d+|\bRO\b/.test(l)), "each is one log line with no address and no country");
ok(word(T + W.HOLD_MS - 60_000) === "unexpected" && word(T + W.HOLD_MS + 60_000) === "ok", "the word holds 24 hours, then clears");
const stored = readFileSync(process.env.OPERATOR_SIGN_IN_WATCH_FILE, "utf8");
ok(!/198\.51|203\.0\.113|20\.1\.2|52\.9|8\.8\.4|2603/.test(stored), "the stored document holds no address");

// ---- a restart, another container, a store that is down -------------------------------
W._resetOperatorSignInWatchForTests();
await W.refreshOperatorSignInWatch();
ok(word() === "unexpected" && events().length === 5, "a restarted process reads what was raised");
await use(from("RO"), { credential: "legacy", person: true, ip: "20.1.2.3", now: T });
ok(events().length === 5, "and does not raise a known place again");
W._resetOperatorSignInWatchForTests();
const saved = process.env.OPERATOR_SIGN_IN_WATCH_FILE;
process.env.OPERATOR_SIGN_IN_WATCH_FILE = join(saved, "not-a-directory.json");
await use(from("BR"), { credential: "legacy", person: true, ip: "20.1.2.3", now: T });
ok(word() === "unknown", "a store that does not answer never reads ok");
process.env.OPERATOR_SIGN_IN_WATCH_FILE = saved;
// The kept observation is judged once the store answers (the handle is opened again, as a new process would).
W._reopenOperatorSignInWatchForTests();
await W.flushOperatorSignInWatch();
ok(events()[0]?.country === "BR" && word() === "unexpected", "the observation it did not take is judged when it answers again");
// 90 days unused is unknown again.
const b = { credentials: { owner: { last: "2026-01-01", places: { US: "2026-01-01" }, nets: {} } }, events: [] };
ok(W.judgeOperatorUse(b, { at: T, credential: "owner", person: true, signIn: false, country: "US", net: "n", client: "c" }) === null, "control: a credential on file in a known country is judged quiet");

// ---- booted: the words, who reads them, and the burst -----------------------------------
const TOKEN = "op_" + "a".repeat(40), PROBE = "probe_" + "b".repeat(40), AUTO = "auto_" + "c".repeat(40);
const sha = (s) => createHash("sha256").update(s).digest("hex");
const srv = await bootServer({ stores: "sign-in-watch", env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, STATUS_PROBE_TOKEN: PROBE, TRUST_PROXY_HOPS: "1", OPERATOR_ACCESS_FILE: join(DIR, "boot-access.json"), OPERATOR_SIGN_IN_WATCH_FILE: join(DIR, "boot-watch.json"),
  OPERATOR_ACTOR_TOKENS: JSON.stringify({ runner: { sha256: sha(AUTO), paths: ["GET /__operator/stats"] } }) } });
try {
  const xff = (ip) => ({ "x-forwarded-for": ip });
  const gs = async (headers = {}) => (await fetch(`${srv.url}/api/gateway-status`, { headers })).json();
  const probe = () => gs({ "X-Operator-Token": PROBE, ...xff("192.0.2.200") });
  const login = (ip, token = TOKEN) => fetch(`${srv.url}/__operator/login`, { method: "POST", headers: { "content-type": "application/json", ...xff(ip) }, body: JSON.stringify({ token }) });
  await login("198.51.100.7");
  let p = await probe();
  ok(p.operatorSignIn?.status === "ok" && p.operatorGuessing?.status === "ok", `the owner's first sign-in is the baseline (${JSON.stringify([p.operatorSignIn, p.operatorGuessing])})`);
  const pub = await gs(xff("192.0.2.201"));
  ok(!("operatorSignIn" in pub) && !("operatorGuessing" in pub), "the public answer carries neither word");
  for (let i = 0; i < 12; i++) await fetch(`${srv.url}/__operator/stats`, { headers: { ...xff("198.51.100.7"), cookie: `a402_op=${"ab".repeat(32)}` } });
  p = await probe();
  ok(p.operatorGuessing?.status === "ok", "a browser sending an expired session cookie twelve times is no burst");
  for (const ip of ["20.1.1.1", "52.2.2.2"]) await fetch(`${srv.url}/__operator/stats`, { headers: { ...xff(ip), "x-operator-token": AUTO } });
  p = await probe();
  ok(p.operatorSignIn?.status === "ok", "the automation's own token, first used now from two networks, raises nothing");
  for (let i = 0; i < 9; i++) await fetch(`${srv.url}/__operator/stats`, { headers: { ...xff("203.0.113.66"), "x-operator-token": `wrong-${i}` } });
  p = await probe();
  ok(p.operatorGuessing?.status === "ok" && p.operatorAuth?.status === "ok", "nine wrong credentials from one address are no burst");
  await fetch(`${srv.url}/__operator/stats`, { headers: { ...xff("203.0.113.66"), "x-operator-token": "wrong-9" } });
  p = await probe();
  ok(p.operatorGuessing?.status === "burst" && p.operatorAuth?.status === "ok", "the tenth is, long before the service-wide alarm");
  await login("203.0.113.5");
  p = await probe();
  ok(p.operatorSignIn?.status === "unexpected", "a sign-in with the right token from another network pages");
  const rec = await (await fetch(`${srv.url}/__operator/access-record.json`, { headers: { "x-operator-token": TOKEN, ...xff("192.0.2.202") } })).json();
  const ev = rec.unexpected?.[0];
  ok(ev?.why === "new-network" && ev.credential === "legacy" && rec.rows.some((r) => r.client === ev.client && r.kind === "sign-in"), `the operator reads what it was, and its client digest finds the rows of the record (${JSON.stringify([rec.unexpected, rec.rows?.length])})`);
  ok(!/203\.0\.113|198\.51\.100/.test(JSON.stringify(rec) + JSON.stringify(p)), "neither answer holds an address");
} finally { await srv.stop(); }

// ---- the page is private: a mail, never a public issue -------------------------------------
{
  const root = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
  const pub = [".github/workflows/heartbeat.yml", "workers/status-probe/src/index.js", "workers/status-probe/src/previous-issue-titles.js"].filter((f) => /operatorSignIn|operatorGuessing|operator-sign-in|credential-burst/.test(root(f)));
  ok(pub.length === 0, `no public issue or workflow log says a credential's use was noticed${pub.length ? `: ${pub.join(", ")}` : ""}`);
  W._resetOperatorSignInWatchForTests();
  process.env.OPERATOR_SIGN_IN_WATCH_FILE = join(DIR, "mail-watch.json");
  const mails = []; let works = false;
  W._setOperatorNoticeForTests({ enabled: () => true, send: async (m) => { mails.push(m); return works; } });
  await use(from("US"), home);
  await W.sendOperatorNotice();
  ok(mails.length === 0, "the owner's known sign-in mails nothing");
  await use(from("RO"), { credential: "legacy", person: true, ip: "203.0.113.5", now: Date.now() });
  await W.sendOperatorNotice();
  const tried = mails.length;
  works = true;
  await W.refreshOperatorSignInWatch(); await W.sendOperatorNotice();
  ok(tried >= 1 && mails.length === tried + 1 && events()[0].mailedAt, "an event is mailed to the operator, and a failed send is tried again by the next status read");
  await W.refreshOperatorSignInWatch(); await W.sendOperatorNotice();
  W._resetOperatorSignInWatchForTests(); await W.refreshOperatorSignInWatch(); await W.sendOperatorNotice();
  ok(mails.length === tried + 1, "and once only, after a restart or on another container too");
  const m = mails.at(-1);
  ok(/"legacy" was used from a country it was never used from/.test(m.text) && /country RO/.test(m.text) && !/203\.0\.113/.test(m.text + m.html + m.subject), "the mail says which credential and why, and holds no address");
  for (let i = 0; i < 3; i++) { W.noteOperatorBurst(from("US"), { ip: "203.0.113.66" }); await W.flushOperatorSignInWatch(); await W.sendOperatorNotice(); }
  ok(mails.length === tried + 2 && /Ten or more wrong operator credentials/.test(mails.at(-1).text), "a burst is mailed once, however often it is raised");
  const auth = root("src/server/operator-auth.js");
  ok(/function markOperatorBurst\(req, now\) \{\s*raiseOperatorBurst\(req,/.test(auth), "and the burst the operator gate counts is the one raised");
}

// ---- the waiting map at its cap: it empties at the first write that lands -------------
{
  const dir = mkdtempSync(join(tmpdir(), "a402-signin-cap-"));
  W._resetOperatorSignInWatchForTests();
  process.env.OPERATOR_SIGN_IN_WATCH_FILE = dir; // a folder: every read and write of the store fails
  const quiet = console.warn; console.warn = () => {};
  for (let i = 0; i < 230; i++) W.noteOperatorCredentialUse(from("US"), { credential: `cap-${i}`, now: T });
  await W.flushOperatorSignInWatch();
  process.env.OPERATOR_SIGN_IN_WATCH_FILE = join(dir, "watch.json");
  W._reopenOperatorSignInWatchForTests();
  await W.flushOperatorSignInWatch();
  const kept = () => Object.keys(JSON.parse(readFileSync(join(dir, "watch.json"), "utf8")).credentials);
  ok(kept().includes("cap-1") && kept().includes("cap-198") && !kept().includes("cap-229"), `a store that failed kept what waited up to the cap, and the first write that landed took it all (${kept().length})`);
  W.noteOperatorCredentialUse(from("US"), { credential: "cap-229", now: T });
  await W.flushOperatorSignInWatch();
  console.warn = quiet;
  ok(kept().includes("cap-229"), "and a use turned away at the cap is noted at its next use");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
