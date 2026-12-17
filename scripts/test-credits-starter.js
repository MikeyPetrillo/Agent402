// The starter balance (src/credits-starter.js), offline. Proves each bound on
// the grant with a control that is accepted (one per mailbox ever, spellings of
// one inbox counted as one; one per client address for 30 days; one per network
// a day; two a day per email domain outside the free mail providers and per
// provider-sized block; the service's day total), that a starter balance is promotional credit
// and never money (its debits book no sale, it is never refunded, topped up,
// wound down, moved to a campaign or counted in the prepaid balance), that the
// connector gives it only at a first email sign-in on the credits connector
// (never the directory connector, never to an email that holds a balance,
// never with the switch off or from a sanctioned country), and the dispute
// backstop for charge.dispute.funds_withdrawn.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { looseCreditsChecks } from "./lib/credits-loose-checks.js"; // wide purchase checks (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";

void looseCreditsChecks;
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log((c ? "ok" : "NOT OK") + " - " + m); };

process.env.CREDITS_SALES = "on"; process.env.MCP_OAUTH = "on";
delete process.env.CREDITS_STARTER_BALANCE;
const ROOT = mkdtempSync(join(tmpdir(), "test-credits-starter-"));

const starterMod = await import("../src/credits-starter.js");
const { starterMailboxKey, starterDomainKey, createStarterGrants, starterSwitchOn, starterOffered, STARTER_CENTS, STARTER_DAY_MAX_CENTS, STARTER_DOMAIN_DAY_GRANTS, STARTER_BLOCK_DAY_GRANTS, STARTER_OWN_DOMAIN_DAY_GRANTS, STARTER_NO_CASH_SENTENCE, STARTER_READY_TEXT } = starterMod;
const { SKIP_UPDATE } = await import("../src/json-document.js");
const { createCredits, isStarterRec } = await import("../src/credits.js");
const { paidShareOf, cashValueMicroOf } = await import("../src/credits-paid-share.js");
const { CREDITS_OPS_EVENTS } = await import("../src/credits-ops-counts.js");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function memStore() {
  const s = { body: {}, fail: false };
  s.read = async () => (s.fail ? { ok: false } : { ok: true, body: structuredClone(s.body) });
  s.update = async (fn) => {
    if (s.fail) throw new Error("store down");
    const r = fn(structuredClone(s.body));
    if (r === SKIP_UPDATE) return { ok: true };
    s.body = r;
    return { ok: true };
  };
  return s;
}

// ---- the switch -------------------------------------------------------------------------------
ok(starterSwitchOn() === true && starterOffered() === true, "the switch is on by default, and offered while credits and the connector are on");
process.env.CREDITS_STARTER_BALANCE = "off";
ok(starterSwitchOn() === false && starterOffered() === false, "CREDITS_STARTER_BALANCE=off turns it off");
delete process.env.CREDITS_STARTER_BALANCE;
process.env.MCP_OAUTH = "off";
ok(starterOffered() === false, "not offered while the connector sign-in is off");
process.env.MCP_OAUTH = "on"; process.env.CREDITS_SALES = "off";
ok(starterOffered() === false, "not offered while credits are not on sale");
process.env.CREDITS_SALES = "on";
ok(CREDITS_OPS_EVENTS.includes("starterGranted") && CREDITS_OPS_EVENTS.includes("starterCalls"), "the operator's credits counts take the starter events");

// ---- one inbox, one key ---------------------------------------------------------------------------
const same = [
  ["Jane.Doe+promo@gmail.com", "janedoe@googlemail.com"],
  ["j.a.n.e@GMAIL.com", "jane@gmail.com"],
  ["x.y+z@pm.me", "xy@protonmail.com"],
  ["x-y@proton.me", "xy@protonmail.ch"],
  ["bob-shopping@yahoo.com", "bob@yahoo.com"],
  ["ann@me.com", "ann@icloud.com"],
  ["ann+news@mac.com", "ann@icloud.com"],
  ["Bob+tag@Example.COM", "bob@example.com"],
  ["jd-a@yahoo.ca", "jd-b@yahoo.ca"], ["jd-a@yahoo.com.br", "jd@yahoo.com.br"], ["john.doe@gmail.com\u3002", "johndoe@gmail.com"], ["signup1@ann.fastmail.com", "ann@fastmail.com"], ["x@y.ann.fastmail.com", "ann@fastmail.com"], ["bob-1@yahoo.co.uk", "bob@yahoo.co.uk"], ["bob-1@yahoo.co.jp", "bob@yahoo.co.jp"], ["bob-1@yahoo.fr", "bob@yahoo.fr"], ["bob-1@yahoo.de", "bob@yahoo.de"],
  ["jo.hndoe@gmail.com.", "johndoe@gmail.com"], ["johndoe@googlemail.com..", "johndoe@gmail.com"], ["ann@me.com.", "ann@icloud.com"],
  ["signup1@ann.fastmail.fm", "ann@fastmail.fm"], ["a@ann.fastmail.co.uk", "ann@fastmail.co.uk"], ["a@ann.sent.com", "b@ann.sent.com"],
  ["jo@b\u00fccher.example", "jo@xn--bcher-kva.example"], ["JO+x@B\u00dcCHER.example.", "jo@xn--bcher-kva.example"],
];
for (const [a, b] of same) ok(starterMailboxKey(a) && starterMailboxKey(a) === starterMailboxKey(b), `one inbox, two spellings: ${a} = ${b}`);
const apart = [
  ["jane.doe@example.com", "janedoe@example.com"], // dots count outside the providers that ignore them
  ["bob-shopping@example.com", "bob@example.com"],
  ["jane@gmail.com", "jane@yahoo.com"],
  ["ann@icloud.com", "anne@icloud.com"], ["a-b@yahoo.example.com", "a-c@yahoo.example.com"],
  // one name at two domains of a provider can be two people
  ["jo@outlook.com", "jo@hotmail.com"], ["jo@live.com", "jo@outlook.com"], ["ann@fastmail.fm", "ann@fastmail.com"], ["bob@yahoo.co.uk", "bob@yahoo.com"],
  ["a@ann.example.com", "b@ann.example.com"], ["bob-1@yahoo.xyz", "bob@yahoo.xyz"], ["bob-1@yahoo.ar", "bob@yahoo.ar"], ["jo@b\u00fccher.example", "jo@bucher.example"],
];
for (const [a, b] of apart) ok(starterMailboxKey(a) !== starterMailboxKey(b), `control: two inboxes stay two: ${a} / ${b}`);
{
  // An invisible character in the name part is no second inbox: a soft
  // hyphen, a zero-width space, a word joiner, a joiner, a variation
  // selector, a Hangul filler and a blank braille cell.
  const { normEmail, validEmail } = await import("../src/credits-account.js");
  const hidden = ["\u00AD", "\u200B", "\u2060", "\u200D", "\uFE0F", "\u3164", "\uFFA0", "\u2800", "\u{E0061}"];
  ok(hidden.every((c) => starterMailboxKey(`jo${c}e@corp.example`) === "joe@corp.example"), "an invisible character in the name part makes no second starter mailbox");
  ok(hidden.every((c) => normEmail(`jo${c}e@corp.example`) === "joe@corp.example") && validEmail(normEmail("joe@corp.example\u200B")), "the sign-in address drops it too, so a pasted one is the same account and gets its mail");
  ok(normEmail(" J\u00F6rg@M\u00FCller.example ") === "j\u00F6rg@m\u00FCller.example" && starterMailboxKey("j\u00F6rg@corp.example") !== starterMailboxKey("jorg@corp.example"), "control: a visible letter outside ASCII is kept");
}
ok(starterMailboxKey("not-an-email") === null && starterMailboxKey("") === null && starterMailboxKey({ toString: 1 }) === null, "a value that is not an email has no mailbox");

// ---- the grant's bounds --------------------------------------------------------------------------
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 11, 14, 1, 0, 0);
{
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t });
  const a = await g.claim({ email: "first@example.com", ip: "198.51.100.10" });
  ok(a.ok === true && a.cents === STARTER_CENTS && STARTER_CENTS === 25, "a first claim is granted, $0.25");
  ok(!JSON.stringify(store.body).includes("first@example.com") && !JSON.stringify(store.body).includes("198.51.100.10"), "the store keeps keyed digests, never the email or the address");
  // per mailbox, ever (another address and network, years later)
  clock.t = T0 + 900 * DAY;
  const again = await g.claim({ email: "First+2@Example.com", ip: "203.0.113.50" });
  ok(again.ok === false && again.reason === "mailbox", `one grant per mailbox, ever: another spelling, address and network years later is refused (${again.reason})`);
  const ctl = await g.claim({ email: "second@example.com", ip: "203.0.113.51" });
  ok(ctl.ok === true, "control: another mailbox on a fresh address is granted");
}
{
  // per client address, 30 days
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t });
  await g.claim({ email: "a1@example.com", ip: "198.51.100.20" });
  clock.t = T0 + 2 * DAY;
  const r = await g.claim({ email: "a2@example.com", ip: "198.51.100.20" });
  ok(r.ok === false && r.reason === "address", `one grant per client address: a second email from it two days later is refused (${r.reason})`);
  clock.t = T0 + 31 * DAY;
  ok((await g.claim({ email: "a3@example.com", ip: "198.51.100.20" })).ok === true, "control: the same address after 30 days is granted");
  // IPv6 folds by /64
  clock.t = T0 + 40 * DAY;
  await g.claim({ email: "v6a@example.com", ip: "2001:db8:1:2::1" });
  const v6 = await g.claim({ email: "v6b@example.com", ip: "2001:db8:1:2::ffff" });
  ok(v6.ok === false && (v6.reason === "address" || v6.reason === "network"), `addresses in one IPv6 /64 are one address (${v6.reason})`);
}
{
  // per network, a UTC day
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t });
  await g.claim({ email: "n1@example.com", ip: "198.51.100.30" });
  const r = await g.claim({ email: "n2@example.com", ip: "198.51.100.31" });
  ok(r.ok === false && r.reason === "network", `one grant per network (/24) a day: a neighbor address the same day is refused (${r.reason})`);
  ok((await g.claim({ email: "n3@example.com", ip: "198.51.101.31" })).ok === true, "control: another network the same day is granted");
  clock.t = T0 + DAY;
  ok((await g.claim({ email: "n4@example.com", ip: "198.51.100.32" })).ok === true, "control: the first network the next UTC day is granted");
}
{
  // the service's day total
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t });
  const n = STARTER_DAY_MAX_CENTS / STARTER_CENTS;
  ok(STARTER_DAY_MAX_CENTS === 200 && n === 8, "the day total is $2, eight grants");
  const got = [];
  for (let i = 0; i < n + 2; i++) got.push(await g.claim({ email: `dperson${i}@gmail.com`, ip: `10.${i}.0.1` }));
  ok(got.slice(0, n).every((x) => x.ok) && got.slice(n).every((x) => !x.ok && x.reason === "daily"), `the first ${n} claims of a day are granted and the next are refused (${got.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
  ok((await g.open()) === false, "a day whose total is given reads closed, before any balance is looked up");
  const t = await g.today();
  ok(t.grants === n && t.givenUsd === 2 && t.dayMaxUsd === 2, `the operator's day figures read the grants (${JSON.stringify(t)})`);
  clock.t = T0 + DAY;
  ok((await g.open()) === true, "control: the next day reads open");
  ok((await g.claim({ email: "d-next@example99.org", ip: "10.99.0.1" })).ok === true, "control: the next UTC day starts a new total");
  // a refused day claim leaves nothing behind: the refused mailbox can claim tomorrow
  ok((await g.claim({ email: `dperson${n}@gmail.com`, ip: "10.98.0.1" })).ok === true, "a claim refused for the day total took no mailbox: it is granted the next day");
}
{
  // two a day per email domain (free mail counted per mailbox) and per provider-sized block
  ok(STARTER_DOMAIN_DAY_GRANTS === 2 && STARTER_BLOCK_DAY_GRANTS === 2 && STARTER_DOMAIN_DAY_GRANTS * 2 < STARTER_DAY_MAX_CENTS / STARTER_CENTS, "a domain or a block takes at most two of the day's eight grants");
  ok(starterDomainKey("a@mail.attacker.co.uk") === "attacker.co.uk" && starterDomainKey("a@Sub.Example.ORG") === "example.org" && starterDomainKey(starterMailboxKey("a@googlemail.com")) === null && starterDomainKey("a@outlook.com") === null,
    "a mailbox's domain is its registrable domain; a free mail provider's is none");
  ok(["yahoo.com", "yahoo.co.uk", "yahoo.fr", "yahoo.com.br", "ymail.com"].every((d) => starterDomainKey(`a@${d}`) === null) && ["yahoo.xyz", "yahoo.ar", "yahoo.zz.ai", "yahoo.io"].every((d) => starterDomainKey(`a@${d}`) !== null),
    "Yahoo's own mail domains are a list: a yahoo.<suffix> outside it is counted as one sender's domain");
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t, sweepEveryMs: 0 });
  const own = [];
  for (let i = 0; i < 8; i++) own.push(await g.claim({ email: `box${i}@mail.attacker-domain.example`, ip: `198.${18 + i}.${100 + i}.7` }));
  ok(own.slice(0, 2).every((x) => x.ok) && own.slice(2).every((x) => !x.ok && x.reason === "domain"), `eight mailboxes of one domain from eight networks take two grants, then "domain" (${own.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
  clock.t += DAY;
  const blk = [];
  for (let i = 0; i < 4; i++) blk.push(await g.claim({ email: `b@blk${i}.example`, ip: `203.0.${100 + i}.7` }));
  ok(blk.slice(0, 2).every((x) => x.ok) && blk.slice(2).every((x) => !x.ok && x.reason === "block"), `four domains from four /24s of one /16 take two grants, then "block" (${blk.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
  clock.t += DAY;
  const v6 = [];
  for (let i = 0; i < 3; i++) v6.push(await g.claim({ email: `v@v6-${i}.example`, ip: `2001:db8:${i + 1}::1` }));
  ok(v6[0].ok && v6[1].ok && v6[2].reason === "block", `three /48s of one IPv6 /32 take two grants (${v6.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
  const free = [];
  for (let i = 0; i < 2; i++) free.push(await g.claim({ email: `person${i}@gmail.com`, ip: `100.${64 + i}.0.9` }));
  ok(free.every((x) => x.ok), "control: free mail mailboxes are counted per mailbox, never by their domain");
  ok(starterDomainKey("signup1@someone.fastmail.com") === "someone.fastmail.com" && starterDomainKey("a@x.someone.fastmail.com") === "someone.fastmail.com" && starterDomainKey("ann@fastmail.com") === null,
    "an address on a host below a free mail domain is counted under that domain and the label below it; the domain itself is none");
  {
    const s3 = memStore();
    const g3 = createStarterGrants({ store: s3, secret: "s".repeat(32), now: () => T0, sweepEveryMs: 0 });
    const alias = [];
    for (let i = 0; i < 8; i++) alias.push(await g3.claim({ email: `signup${i}@someone.fastmail.com`, ip: `${[198, 203, 192, 100][i >> 1]}.${20 + (i >> 1)}.${10 + (i & 1)}.7` }));
    ok(alias[0].ok && alias.slice(1).every((x) => !x.ok && x.reason === "mailbox"), `one inbox's subdomain addresses at a free mail provider take one grant (${alias.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
    const people = [];
    for (let i = 0; i < 3; i++) people.push(await g3.claim({ email: `person${i}@fastmail.com`, ip: `${[45, 46, 47][i]}.1.1.7` }));
    ok(people.every((x) => x.ok), "control: three people at the free mail domain itself are each granted, never counted together");
    ok((await g3.claim({ email: "first.time.user@example.org", ip: "93.184.216.34" })).ok, "control: a newcomer is still granted after the alias run");
  }
  const t = await g.today();
  ok(t.grants === 4, `control: the last day's grants are the two blocks' and the two free mail senders' (${t.grants})`);
  clock.t += DAY;
  const next = await g.claim({ email: "box9@attacker-domain.example", ip: "198.40.1.7" });
  ok(next.ok === true, "control: the domain's count ends with the UTC day");
  {
    // one party with several domains and networks takes a share of the day, never all of it
    const g4 = createStarterGrants({ store: memStore(), secret: "s".repeat(32), now: () => T0, sweepEveryMs: 0 });
    const party = [];
    for (let i = 0; i < 8; i++) party.push(await g4.claim({ email: `u${i}@party${i >> 1}.example`, ip: `198.${10 + (i >> 1)}.${i}.7` }));
    ok(party.filter((x) => x.ok).length === STARTER_OWN_DOMAIN_DAY_GRANTS && party.slice(4).every((x) => x.reason === "daily"), `four domains on four blocks take ${STARTER_OWN_DOMAIN_DAY_GRANTS} of the day's eight grants (${party.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
    const mail = [];
    for (let i = 0; i < 4; i++) mail.push(await g4.claim({ email: `extra${i}@gmail.com`, ip: `198.${10 + (i >> 1)}.${50 + i}.7` }));
    ok(mail.every((x) => !x.ok && x.reason === "block"), `its free mail addresses on the same blocks are given none (${mail.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
    ok((await g4.claim({ email: "alice@gmail.com", ip: "192.0.2.80" })).ok && (await g4.claim({ email: "carol@outlook.com", ip: "203.0.113.80" })).ok, "newcomers at free mail providers on other networks still get the day's last two");
  }
  const s2 = memStore();
  const g2 = createStarterGrants({ store: s2, secret: "s".repeat(32), now: () => T0, sweepEveryMs: 0 });
  for (let i = 0; i < 12; i++) await g2.claim({ email: `box${i}@attacker-domain.example`, ip: `203.0.${100 + i}.7` });
  const newcomer = await g2.claim({ email: "first.time.user@example.org", ip: "198.51.100.23" });
  ok(newcomer.ok === true, "a newcomer from a fresh domain and network is granted after one party's twelve tries");
  const s5 = memStore(), g5 = createStarterGrants({ store: s5, secret: "s".repeat(32), now: () => T0, sweepEveryMs: 0 });
  const held = await g5.claim({ email: "c1@co.example", ip: "192.0.2.9" });
  ok(held.ok && (await g5.release(held.claim)) && !JSON.stringify(s5.body.domains).includes('"n":0') && (await g5.claim({ email: "c2@co.example", ip: "192.0.3.9" })).ok
    && (await g5.claim({ email: "c3@co.example", ip: "192.1.4.9" })).ok && (await g5.claim({ email: "c4@co.example", ip: "192.2.5.9" })).reason === "domain",
    "a released grant gives back its domain and block count");
  ok(!JSON.stringify(s2.body).includes("attacker-domain") && !JSON.stringify(s2.body).includes("203.0."), "the domain and block are kept as keyed digests");
}
{
  // The windows /privacy states hold with no later grant: a refused claim
  // writes what ended, and so does the sweep (no claim at all).
  const DIGESTS = (b) => ({ addresses: Object.keys(b.addresses || {}).length, networks: Object.keys(b.networks || {}).length, days: Object.keys(b.days || {}) });
  const store = memStore(); const clock = { t: T0 };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => clock.t, sweepEveryMs: 0 });
  await g.claim({ email: "keep@example.com", ip: "198.51.100.60" });
  clock.t = T0 + 45 * DAY;
  const refused = await g.claim({ email: "keep@example.com", ip: "203.0.113.60" });
  const after = DIGESTS(store.body);
  ok(refused.ok === false && refused.reason === "mailbox" && after.addresses === 0 && after.networks === 0 && after.days.length === 0, `a refused retry 45 days later still drops the address and network digests and the old day row (${JSON.stringify(after)})`);
  ok(Object.keys(store.body.mailboxes).length === 1, "control: the mailbox digest stays (kept as long as the service runs)");

  const s2 = memStore(); const c2 = { t: T0 };
  const g2 = createStarterGrants({ store: s2, secret: "s".repeat(32), now: () => c2.t, sweepEveryMs: 0 });
  await g2.claim({ email: "quiet@example.com", ip: "198.51.100.61" });
  c2.t = T0 + 2 * 3_600_000;
  ok((await g2.sweep()) === 0 && DIGESTS(s2.body).addresses === 1 && DIGESTS(s2.body).networks === 1, "control: a sweep the same UTC day removes nothing");
  c2.t = T0 + DAY;
  const n1 = await g2.sweep();
  ok(n1 === 4 && DIGESTS(s2.body).addresses === 1 && DIGESTS(s2.body).networks === 0 && DIGESTS(s2.body).days.length === 0 && Object.keys(s2.body.domains).length === 0 && Object.keys(s2.body.blocks).length === 0,
    `the next UTC day the sweep drops the network, domain and block digests and the day row, with no claim (${n1})`);
  c2.t = T0 + 31 * DAY;
  ok((await g2.sweep()) === 1 && DIGESTS(s2.body).addresses === 0, "past 30 days the sweep drops the address digest, with no claim");
  ok(typeof createStarterGrants({ store: memStore(), secret: "x", sweepEveryMs: 0 }).sweep === "function", "the grants expose the sweep the timer runs");
}
{
  // parallel claims for one mailbox: exactly one
  const store = memStore();
  let busy = Promise.resolve();
  const raw = store.update;
  store.update = (fn, o) => { const p = busy.then(() => sleep(2)).then(() => raw(fn, o)); busy = p.catch(() => {}); return p; };
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => T0 });
  const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => g.claim({ email: `race+${i}@example.com`, ip: `172.16.${i}.1` })));
  ok(rs.filter((x) => x.ok).length === 1, `parallel claims for one mailbox: one granted (${rs.map((x) => x.ok ? "ok" : x.reason).join(",")})`);
}
{
  // release, and a store that does not answer
  const store = memStore();
  const g = createStarterGrants({ store, secret: "s".repeat(32), now: () => T0 });
  const c = await g.claim({ email: "rel@example.com", ip: "192.0.2.10" });
  ok(c.ok && (await g.release(c.claim)) === true, "a claim whose key was not written is given back");
  ok((await g.claim({ email: "rel@example.com", ip: "192.0.2.10" })).ok === true && (await g.today()).grants === 1, "after the release the same email and address are granted, counted once");
  store.fail = true;
  const u = await g.claim({ email: "down@example.com", ip: "192.0.2.11" });
  ok(u.ok === false && u.reason === "unavailable", "a store that does not answer gives nothing");
  ok((await g.claim({ email: "x", ip: "192.0.2.12" })).reason === "email" && (await g.claim({ email: "y@example.com", ip: "" })).reason === "address", "no mailbox or no address gives nothing");
}

// ---- a starter balance is promotional credit, never money -------------------------------------
const DIR = join(ROOT, "credits");
const sessions = { cs_paid: { id: "cs_paid", mode: "payment", payment_status: "paid", payment_intent: "pi_bought", amount_total: 2000, customer_details: { email: "buyer@example.com" }, metadata: { credits_pack: "credits-20" } } };
const stripeCalls = [];
const stripe = {
  checkout: { sessions: { create: async (a) => { stripeCalls.push(["checkout", a]); return { id: "cs_new", url: "https://checkout.stripe.com/c/cs_new" }; }, retrieve: async (id) => { const s = sessions[id]; if (!s) throw new Error("no"); return s; } } },
  refunds: { create: async (a) => { stripeCalls.push(["refund", a]); return { id: "re_1", status: "succeeded", amount: a.amount }; } },
  paymentIntents: { retrieve: async (id) => ({ id, amount: 2000, amount_received: 2000, latest_charge: { id: "ch_1", amount_refunded: 0 } }) },
};
const debits = [];
const cr = createCredits({ stripe, baseUrl: "https://agent402.tools", storeDir: DIR, onDebit: (d) => debits.push(d), onLoad: () => {}, log: () => {} });
const made = await cr.issueStarter({ email: "promo@example.com", cents: STARTER_CENTS });
ok(made.status === "issued" && made.balanceUsd === 0.25 && !("key" in made), "issueStarter writes a $0.25 balance and never returns a key string");
ok((await cr.issueStarter({ email: "promo@example.com", cents: 0 })).status === "invalid" && (await cr.issueStarter({ email: "nope", cents: 25 })).status === "invalid", "no amount or no email writes nothing");
const listed = await cr.balancesForEmail("promo@example.com");
ok(await cr.inboxHoldsKey("Promo+again@example.com", starterMailboxKey) === true && await cr.inboxHoldsKey("promotion@example.com", starterMailboxKey) === false, "a key held under one spelling of an inbox is found from another (control: another inbox holds none)");
ok(listed.length === 1 && listed[0].starter === true && listed[0].roomUsd === 0 && listed[0].loadedUsd === 0 && listed[0].starterNote === STARTER_NO_CASH_SENTENCE, "the balance page lists it as a starter balance with no room to top up and the no-cash sentence");
const KEY = (await cr.issueNewKey(made.keyId, "promo@example.com")).key;
ok(typeof KEY === "string" && KEY.startsWith("a402_"), "its holder can issue a key for it from the balance page");
const a = cr.authorize(KEY, 0.01);
ok(a.ok && a.starter === true, "a starter key authorizes a call, marked starter");
cr.settle(a.hash, a.heldMicro, "weather-current");
ok(debits.length === 0, "NEVER A SALE: a starter debit calls no onDebit (no sales-ledger row, no revenue)");
ok(cr.balance(KEY).balanceUsd === 0.24 && cr.balance(KEY).spentUsd === 0.01, "the debit is taken from the balance like any credits call");
// control: a bought key's debit is booked
const bought = await cr.claim("cs_paid");
const b = cr.authorize(bought.key, 0.01);
cr.settle(b.hash, b.heldMicro, "weather-current");
ok(debits.length === 1 && debits[0].slug === "weather-current", "control: a bought key's debit is booked as a sale");
// the gate marks a starter call for the stats and sales readers
{
  const gate = cr.gate(() => ({ priceUsd: 0.01, slug: "weather-current" }));
  const res = new EventEmitter(); res.statusCode = 200; res.headers = {}; res.setHeader = (k, v) => { res.headers[k] = v; }; res.getHeader = (k) => res.headers[k]; res.end = () => res;
  const req = { method: "GET", path: "/api/weather", headers: { authorization: `Bearer ${KEY}` } };
  let nexted = false;
  await gate(req, res, () => { nexted = true; });
  await sleep(5);
  ok(nexted && req.creditsSettled === true && req.creditsStarter === true, "the gate marks a starter-paid request creditsStarter");
  const req2 = { method: "GET", path: "/api/weather", headers: { authorization: `Bearer ${bought.key}` } };
  const res2 = new EventEmitter(); res2.statusCode = 200; res2.headers = {}; res2.setHeader = (k, v) => { res2.headers[k] = v; }; res2.getHeader = (k) => res2.headers[k]; res2.end = () => res2;
  await gate(req2, res2, () => {});
  await sleep(5);
  ok(req2.creditsSettled === true && req2.creditsStarter !== true, "control: a bought key's request is not marked starter");
  res.emit("finish"); res2.emit("finish");
  await sleep(5);
}
// never refunded
const rf = await cr.requestRefund(KEY);
ok(rf.status === "promotional" && !stripeCalls.some(([k]) => k === "refund"), `NEVER CASH: a refund request answers promotional and sends nothing (${rf.status})`);
const rf2 = await cr.requestRefundFor(made.keyId, "promo@example.com");
ok(rf2.status === "promotional" && !stripeCalls.some(([k]) => k === "refund"), "the balance page's refund request answers the same");
ok(cr.authorize(KEY, 0.01).ok === true, "and the key keeps working after it");
// never topped up
let topErr = null; try { await cr.createTopupCheckout(made.keyId, "promo@example.com", "credits-20"); } catch (e) { topErr = e; }
ok(topErr && /starter balance cannot be topped up/.test(topErr.message) && topErr.message.includes(STARTER_NO_CASH_SENTENCE) && !stripeCalls.some(([k]) => k === "checkout"), `a starter balance cannot be topped up: no checkout is opened (${topErr?.message?.slice(0, 60)})`);
{
  // control: a bought balance on the same account opens its top-up checkout
  let ctlErr = null; try { await cr.createTopupCheckout(bought.keyId, "buyer@example.com", "credits-20"); } catch (e) { ctlErr = e; }
  ok(!ctlErr && stripeCalls.some(([k]) => k === "checkout"), `control: a bought balance's top-up opens a checkout (${ctlErr?.message?.slice(0, 60) || "opened"})`);
  // a paid top-up session that names a starter key (made before it was one, or forged) adds nothing and is refunded in full
  sessions.cs_topup_starter = { id: "cs_topup_starter", mode: "payment", payment_status: "paid", payment_intent: "pi_ts", amount_total: 2000, customer_details: { email: "promo@example.com" }, metadata: { credits_pack: "credits-20", credits_topup: made.keyId, credits_account: "promo@example.com" } };
  const before = cr.balance(KEY).balanceUsd;
  const t = await cr.claim("cs_topup_starter");
  ok(t.status !== "topped_up" && cr.balance(KEY).balanceUsd === before && stripeCalls.some(([k, a]) => k === "refund" && a.payment_intent === "pi_ts"), `a paid top-up of a starter balance adds nothing and is refunded in full (${t.status})`);
}
// never wound down, never paid share
const plan = await cr.windDownPlan();
ok(!plan.some((p) => p.keyId === made.keyId) && plan.some((p) => p.keyId === bought.keyId), "the wind-down plan never pays a starter balance (control: a bought balance is in it)");
const recs = (await cr.balanceRecords?.()) || [];
const sRec = Array.isArray(recs) ? recs.find((r) => r?.keyId === made.keyId)?.rec ?? recs.find((r) => r?.keyId === made.keyId) : null;
if (sRec) ok(isStarterRec(sRec) && paidShareOf(sRec) === 0 && cashValueMicroOf(sRec) === 0, "its paid share and cash value are zero");
ok(paidShareOf({ starter: { micro: 250000 }, balanceMicro: 250000, payments: [{ cents: 25 }] }) === 0 && cashValueMicroOf({ starter: { micro: 250000 }, balanceMicro: 250000 }) === 0, "a starter record's paid share and cash value are zero even if a payment were attached");
// never funds a campaign
const fc = await cr.fundCampaign(made.keyId, { campaign: "c1", usd: 0.1 });
ok(fc?.refused && /starter|promotional/i.test(fc.refused), `a starter balance never funds an advertising campaign (${fc?.refused})`);
// counted apart in the operator's status
const st = await cr.status();
ok(st.starterKeys === 1 && st.starterOutstandingUsd === cr.balance(KEY).balanceUsd && st.outstandingUsd === cr.balance(bought.key).balanceUsd, `the operator status counts starter balances apart from the prepaid balance (${st.starterKeys}, ${st.starterOutstandingUsd}, ${st.outstandingUsd})`);
// running out asks for a card
const out = cr.authorize(KEY, 5);
ok(out.ok === false && out.reason === "insufficient" && out.starter === true, "a call past the starter balance is refused, marked starter");

// ---- the dispute backstop: charge.dispute.funds_withdrawn -------------------------------------
{
  const k1 = await cr.disputeFundsWithdrawn("pi_bought", { disputeId: "dp_w1" });
  ok(k1 === bought.keyId && cr.authorize(bought.key, 0.01).ok === false, "funds withdrawn with no dispute on record freezes the key it loaded");
  const k2 = await cr.disputeFundsWithdrawn("pi_bought", { disputeId: "dp_w1" });
  ok(k2 === null, "a second delivery changes nothing");
  await cr.disputeClosed("pi_bought", { won: true, status: "won", amountCents: 2000, disputeId: "dp_w1" });
  ok(cr.authorize(bought.key, 0.01).ok === true, "a won dispute brings the key back");
  const k3 = await cr.disputeFundsWithdrawn("pi_bought", { disputeId: "dp_w1" });
  ok(k3 === null && cr.authorize(bought.key, 0.01).ok === true, "a late funds_withdrawn for a decided dispute never freezes the key again");
  ok((await cr.disputeFundsWithdrawn("pi_unknown", {})) === null, "an unknown payment changes nothing");
}
{
  const { createStripeSubscriptions } = await import("../src/stripe-subscriptions.js");
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_test";
  const seen = [];
  const subs = createStripeSubscriptions({ stripe: { webhooks: { constructEvent: (body, sig, secret) => { if (sig !== "goodsig" || secret !== "whsec_test") throw new Error("bad"); return JSON.parse(body.toString()); } } }, baseUrl: "https://agent402.tools", storePath: join(ROOT, "subs.json"), onInvoicePaid: () => {}, onDisputeFundsWithdrawn: (pi, o) => { seen.push({ pi, ...o }); } });
  await subs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_fw1", type: "charge.dispute.funds_withdrawn", data: { object: { id: "dp_x", payment_intent: "pi_x", amount: 500 } } })), "goodsig");
  ok(seen.length === 1 && seen[0].pi === "pi_x" && seen[0].disputeId === "dp_x", "the webhook routes charge.dispute.funds_withdrawn to its hook");
  await subs.handleWebhook(Buffer.from(JSON.stringify({ id: "evt_fw2", type: "charge.dispute.funds_reinstated", data: { object: { id: "dp_x", payment_intent: "pi_x" } } })), "goodsig");
  ok(seen.length === 1, "control: another dispute event does not reach it");
  delete process.env.STRIPE_WEBHOOK_SECRET;
}

// ---- stats and funnel readers ----------------------------------------------------------------------
{
  const { recordServedCall, getStats, getDailyCalls } = await import("../src/stats.js");
  const before = getStats({ wallet: "0x0", network: "base", toolCount: 1, baseUrl: "", prices: {} }).toolCallsServed;
  const daily0 = getDailyCalls().reduce((s, d) => s + d.usdc, 0);
  recordServedCall("weather-current", "starter");
  const after = getStats({ wallet: "0x0", network: "base", toolCount: 1, baseUrl: "", prices: {} }).toolCallsServed;
  ok(after.viaCredits === before.viaCredits && after.viaUSDC === before.viaUSDC && getDailyCalls().reduce((s, d) => s + d.usdc, 0) === daily0, "NEVER A SALE: a starter call is not a credits or USDC paid call, nor in the paid daily series");
  ok(after.total === before.total + 1, "a starter call is still a call served");
  recordServedCall("weather-current", "usdc");
  const ctl = getStats({ wallet: "0x0", network: "base", toolCount: 1, baseUrl: "", prices: {} }).toolCallsServed;
  ok(ctl.viaUSDC === before.viaUSDC + 1 && getDailyCalls().reduce((s, d) => s + d.usdc, 0) === daily0 + 1, "control: the counters read here do move for a paid call (the method before this change fell through to viaUSDC)");
  // The server's own path (the sale and PostHog skip in server.js, the
  // traffic classifier, the funnel) is proven on a booted server with a real
  // starter-paid call and a bought control: scripts/test-credits-starter-boot.js.
  const { settledResponse } = await import("../src/funnel.js");
  const res = { statusCode: 200, getHeader: (k) => (k === "x-credits-balance" ? "0.24" : null) };
  ok(settledResponse({ creditsSettled: true, creditsStarter: true }, res) === false && settledResponse({ creditsSettled: true }, res) === true, "the funnel never reads a starter call as settled (control: a bought one is)");
  const { funnelEventOf } = await import("../src/funnel.js");
  const fe = (starter) => funnelEventOf({ headers: { authorization: "Bearer a402_x" }, creditsSettled: true, ...(starter ? { creditsStarter: true } : {}) }, { ...res, headersSent: true });
  ok(fe(true).outcome === "free" && fe(false).outcome === "attempt" && fe(false).settled === true, "the funnel files a served starter call as free, never an unsettled attempt (control: a bought one is a settled attempt)");
}

// ---- the connector gives it at a first email sign-in ---------------------------------------------
{
  const { createMcpOAuth } = await import("../src/mcp-oauth.js");
  const { createMemoryLimits } = await import("../src/shared-limits.js");
  const { default: express } = await import("express");
  async function harness({ balancesFor = () => [], resource = null } = {}) {
    const grantStore = memStore();
    const issued = [];
    const credits = {
      balancesForEmail: async (e) => balancesFor(e, issued),
      grantSpentToday: async () => 0,
      issueStarter: async ({ email, cents }) => { issued.push({ email, cents }); return { status: "issued", keyId: `k${issued.length}`, balanceUsd: cents / 100 }; },
    };
    const starter = createStarterGrants({ store: grantStore, secret: "t".repeat(32), now: () => Date.now() });
    const sent = [];
    const stores = { grants: memStore(), clients: memStore(), reqs: memStore() };
    const oa = createMcpOAuth({ credits, store: stores.grants, clientStore: stores.clients, requestStore: stores.reqs, starter, secret: "s".repeat(32), baseUrl: "https://agent402.tools", limits: createMemoryLimits(), sendEmail: async (m) => { sent.push((/\b(\d{6})\b/.exec(m.text) || [])[1]); return true; }, log: () => {} });
    const app = express();
    app.use((req, _res, next) => { if (req.headers["x-test-country"]) req.viaCdn = true; if (req.headers["x-test-country"]) req.headers["cf-ipcountry"] = req.headers["x-test-country"]; next(); });
    oa.mount(app, { express, clientIp: (r) => String(r.headers["x-test-ip"] || "127.0.0.1") });
    const server = await new Promise((r) => { const x = app.listen(0, "127.0.0.1", () => r(x)); });
    const U = `http://127.0.0.1:${server.address().port}`;
    const signIn = async (email, ip, { country = null } = {}) => {
      const hdr = { "x-test-ip": ip, ...(country ? { "x-test-country": country } : {}) };
      const reg = await (await fetch(`${U}/oauth/register`, { method: "POST", headers: { "content-type": "application/json", ...hdr }, body: JSON.stringify({ redirect_uris: ["https://claude.ai/cb"] }) })).json();
      const q = { response_type: "code", client_id: reg.client_id, redirect_uri: "https://claude.ai/cb", state: "s", code_challenge_method: "S256", code_challenge: "A".repeat(43), ...(resource ? { resource } : {}) };
      const az = await fetch(`${U}/oauth/authorize?${new URLSearchParams(q)}`, { redirect: "manual", headers: hdr });
      const rid = new URL(az.headers.get("location"), U).searchParams.get("rid");
      const cookie = (az.headers.get("set-cookie") || "").split(";")[0];
      const html = await (await fetch(`${U}/oauth/consent?rid=${rid}`, { headers: { cookie, ...hdr } })).text();
      const csrf = (/name="csrf" value="([^"]+)"/.exec(html) || [])[1];
      const post = (f) => fetch(`${U}/oauth/consent`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded", cookie, "sec-fetch-site": "same-origin", ...hdr }, body: new URLSearchParams({ rid, csrf, ...f }).toString() });
      await (await post({ action: "email", email })).text();
      return (await post({ action: "code", code: sent.at(-1) })).text();
    };
    return { issued, signIn, close: () => server.close() };
  }
  const READY = STARTER_READY_TEXT.slice(0, 30);
  {
    const h = await harness();
    try {
      const page = await h.signIn("new@example.com", "198.51.100.70");
      ok(page.includes(READY) && h.issued.length === 1 && h.issued[0].cents === 25, "a first email sign-in at the credits connector is given a starter balance, and told to try the weather");
      const page2 = await h.signIn("new+again@example.com", "203.0.113.70");
      ok(!page2.includes(READY) && h.issued.length === 1, "a second sign-in with another spelling of the same inbox is given nothing");
      const page3 = await h.signIn("other@example.com", "203.0.114.70");
      ok(page3.includes(READY) && h.issued.length === 2, "control: another inbox on another network is given one");
    } finally { h.close(); }
  }
  {
    const h = await harness({ balancesFor: (e) => (e === "holder@example.com" ? [{ keyId: "abc", balanceUsd: 1 }] : []) });
    try {
      const page = await h.signIn("holder@example.com", "198.51.100.71");
      ok(!page.includes(READY) && h.issued.length === 0, "an email that already holds a credits balance is given nothing");
    } finally { h.close(); }
  }
  {
    const h = await harness({ resource: "https://agent402.tools/mcp/claude" });
    try {
      const page = await h.signIn("dir@example.com", "198.51.100.72");
      ok(!page.includes(READY) && h.issued.length === 0, "the directory connector never gives a starter balance");
    } finally { h.close(); }
  }
  {
    const h = await harness();
    try {
      const page = await h.signIn("sanctioned@example.com", "198.51.100.73", { country: "IR" });
      ok(!page.includes(READY) && h.issued.length === 0, "a sign-in from a sanctioned country is given nothing");
      const ctl = await h.signIn("allowed@example.com", "203.0.115.73", { country: "US" });
      ok(ctl.includes(READY) && h.issued.length === 1, "control: a sign-in from the US is given one");
    } finally { h.close(); }
  }
  {
    process.env.CREDITS_STARTER_BALANCE = "off";
    const h = await harness();
    try {
      const page = await h.signIn("switchoff@example.com", "198.51.100.74");
      ok(!page.includes(READY) && h.issued.length === 0, "with the switch off nothing is given");
    } finally { h.close(); delete process.env.CREDITS_STARTER_BALANCE; }
  }
}

try { rmSync(ROOT, { recursive: true, force: true }); } catch { /* temp */ }
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
