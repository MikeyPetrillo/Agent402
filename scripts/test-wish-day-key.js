// The demand board's caller codes (src/wish-day-key.js), file mode: a random key
// for each UTC day, kept across a restart that day and gone once the day is over;
// no code without it; separate callers and the once-a-day rule as before; the
// codes an earlier permanent key made replaced at random with every count kept.
// The database side: scripts/test-wish-day-key-pg.js.
import "./lib/offline-stores.js";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";

process.env.WISH_CALLER_SALT = "a-permanent-key";
process.env.POW_SECRET = "another-permanent-key";
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const logged = [];
for (const k of ["log", "warn", "error"]) { const real = console[k]; console[k] = (...a) => { logged.push(a.join(" ")); real(...a); }; }

const DAY = 86_400_000, MIN = 60_000;
const real = Date.now;
let clock = Date.parse("2027-02-10T12:00:00Z");
Date.now = () => clock;
const dir = mkdtempSync(join(tmpdir(), "wish-day-key-"));
const file = join(dir, "wishes.jsonl");
process.env.WISH_FILE = file;
const wish = await import("../src/wish.js");
const { callerCode, tickDayKeys, __forgetDayKeysForTest, DAY_KEY_FILE, DAY_KEY_GONE_MINUTES, DAY_KEY_GRACE_MS, DAY_KEY_TICK_MS, isOldCode } = await import("../src/wish-day-key.js");
const keyFile = join(dir, DAY_KEY_FILE);
const heldKeys = () => (existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : {});
const ip = "203.0.113.9";
const permanent = (salt, at) => createHmac("sha256", salt).update(`${ip}|${new Date(at).toISOString().slice(0, 10)}`).digest("hex").slice(0, 12);

// --- the key ---
const first = callerCode(ip);
ok(/^[0-9a-f]{16}$/.test(first) && first === callerCode(ip) && first !== callerCode("203.0.113.10"), "one address has one code all day, another address another");
ok(![process.env.WISH_CALLER_SALT, process.env.POW_SECRET].some((s) => first.startsWith(permanent(s, clock))), "no permanent key makes it");
const key10 = heldKeys()["20270210"];
ok(/^[0-9a-f]{64}$/.test(key10), "the day's key is a 256-bit value in its own private file");
__forgetDayKeysForTest();
ok(callerCode(ip) === first, "a restart the same day keeps the code");
ok(callerCode(ip, clock - 2 * DAY) === null && callerCode(ip, clock + 2 * DAY) === null, "a day whose key is not held has no code, and no permanent key stands in");

// --- the day change ---
clock = Date.parse("2027-02-10T23:56:00Z"); await tickDayKeys();
ok("20270211" in heldKeys(), "the next day's key is read before midnight");
clock = Date.parse("2027-02-11T00:01:00Z"); await tickDayKeys();
const second = callerCode(ip);
ok(second && second !== first, "after midnight the same address has a new code");
clock = Date.parse("2027-02-11T00:00:00Z") + DAY_KEY_GRACE_MS + DAY_KEY_TICK_MS; await tickDayKeys();
ok(!("20270210" in heldKeys()) && !readFileSync(keyFile, "utf8").includes(key10), "the key of the day that ended is gone from the file at the first tick after the few minutes allowed");
ok(DAY_KEY_GRACE_MS + DAY_KEY_TICK_MS < DAY_KEY_GONE_MINUTES * MIN, `within the ${DAY_KEY_GONE_MINUTES} minutes /privacy states`);
ok(callerCode(ip, clock - DAY) === null, "and no code of that day can be made again");
clock += 3 * DAY; __forgetDayKeysForTest(); callerCode(ip);
ok(Object.keys(heldKeys()).join() === "20270214", "a server that was down deletes the past keys as it starts");
ok(!logged.some((l) => l.includes(key10) || Object.values(heldKeys()).some((k) => l.includes(k))), "no key is logged");
const { backupPlan } = await import("../src/backup.js");
{
  const saved = { ...process.env };
  process.env.DATA_DIR = dir; process.env.BACKUP_DATA_DIR = dir;
  const plan = backupPlan();
  const row = (plan.files || []).find((f) => f.name === DAY_KEY_FILE);
  if (plan.dataDir === dir) ok(row?.excluded === true, "the nightly backup leaves the key file out");
  else ok(/wish-day-key/.test(readFileSync(new URL("../src/backup.js", import.meta.url), "utf8").match(/const EXCLUDE = .*/)[0]), "the nightly backup leaves the key file out");
  for (const k of ["DATA_DIR", "BACKUP_DATA_DIR"]) if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
}

// --- counting, as before ---
{
  wish.__testSetFilePath(file);
  const miss = (need, from) => wish.recordWish({ need, source: "find-miss", ip: from });
  ok(miss("fold a paper crane", ip).recorded && miss("fold a paper crane", ip).recorded === false && miss("fold a paper crane", "198.51.100.4").recorded, "one search a day for one caller, one more for another");
  wish.__testReset();
  ok(miss("fold a paper crane", ip).recorded === false, "still one after a restart that day");
  clock += DAY;
  ok(miss("fold a paper crane", ip).recorded === true, "and one the next day");
  const row = wish.getWishesAggregate({ detailed: true }).clusters.find((c) => c.text === "fold a paper crane");
  ok(row.count === 3 && row.callers === 3, `three signals from three day-scoped callers (${row.count}/${row.callers})`);
  ok(!readFileSync(file, "utf8").includes(ip), "no address is in the record");
}

// --- the earlier codes ---
{
  const old = ["a1", "b2", "c3"].map((x) => x.repeat(6));
  const lines = [];
  const at = clock - 200 * DAY;
  for (const [i, c] of [0, 0, 1, 2].entries()) lines.push({ need: "sharpen a pencil", source: ["api", "mcp", "find-miss", "api"][i], ts: clock - (i + 1) * 3_600_000, caller: old[c] });
  lines.push({ need: "sharpen a knife", source: "api", ts: clock - DAY, caller: old[1] }, { need: "no caller here", source: "api", ts: clock - DAY });
  lines.push({ type: "rollup", ts: at, before: at, clusters: { [wish.clusterHash("sharpen a pencil")]: { count: 7, firstSeen: at, lastSeen: at, sources: { api: 7 }, callerCount: 4 } } });
  // Every caller count is taken with codes that need no change, then with the earlier ones.
  const f2 = join(mkdtempSync(join(tmpdir(), "wish-day-key-")), "wishes.jsonl");
  const longer = (l) => (l.caller ? { ...l, caller: l.caller + "ffff" } : l);
  writeFileSync(f2, lines.map((l) => JSON.stringify(longer(l))).join("\n") + "\n");
  wish.__testSetFilePath(f2);
  const want = JSON.stringify([wish.getWishesAggregate({ detailed: true }), wish.asksOf(["sharpen a pencil", "sharpen a knife"])]);
  writeFileSync(f2, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  wish.__testSetFilePath(f2);
  const text = readFileSync(f2, "utf8");
  const now2 = text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  ok(!old.some((c) => text.includes(c)) && !now2.some((l) => isOldCode(l.caller)), "every code the permanent key made is replaced in the record");
  ok(now2[0].caller === now2[1].caller && now2[2].caller === now2[4].caller && new Set(now2.map((l) => l.caller).filter(Boolean)).size === 3, "the same caller keeps one new code wherever it stood, and different callers differ");
  ok(JSON.stringify([wish.getWishesAggregate({ detailed: true }), wish.asksOf(["sharpen a pencil", "sharpen a knife"])]) === want, "every count, rolled-up ones too, is what it was");
  const again = readFileSync(f2, "utf8");
  wish.__testReset();
  ok(readFileSync(f2, "utf8") === again, "a second start changes nothing");
  writeFileSync(f2, again + JSON.stringify(lines[0]) + "\n");
  await wish.rotateWishes({ now: clock });
  ok(!readFileSync(f2, "utf8").includes(old[0]), "a line an earlier build still writes is replaced at the next rotation");
  ok(readdirSync(join(f2, "..")).every((n) => !/codes-/.test(n)), "no working copy is left behind");
}

// --- a program on a timer ---
{
  const f3 = join(mkdtempSync(join(tmpdir(), "wish-day-key-")), "wishes.jsonl");
  const code = (n) => n.toString(16).padStart(16, "0");
  const asked = (need, gaps) => { let ts = clock - 20 * DAY; return gaps.map((g, i) => ({ need, source: "find-miss", ts: (ts += g * 3_600_000), caller: code(i + 1) })); };
  writeFileSync(f3, [...asked("water the garden", [0, 24.1, 24.1, 24.1, 24.1, 24.1]), ...asked("water the roof", [0, 20, 27, 25, 23, 30])].map((l) => JSON.stringify(l)).join("\n") + "\n");
  wish.__testSetFilePath(f3);
  const timer = wish.asksOf(["water the garden"]), people = wish.asksOf(["water the roof"]);
  ok(timer.count === 6 && timer.callers === 1, `six asks at one interval under six codes are one caller (${timer.callers} of ${timer.count})`);
  ok(people.count === 6 && people.callers === 6, `the same at uneven times are six (${people.callers})`);
  // The strict count behind "separate callers": an hour apart, a new code, no timer.
  const f4 = join(mkdtempSync(join(tmpdir(), "wish-day-key-")), "wishes.jsonl");
  const at = (need, hours, n) => ({ need, source: "find-miss", ts: clock - 40 * DAY + hours * 3_600_000, caller: code(n) });
  writeFileSync(f4, [at("oil the gate", 0, 1), at("oil a gate", 0.5, 2), at("oil the gate", 5, 3), at("oil a gate", 9, 1), at("oil a gate", 24 * 35, 4)].map((l) => JSON.stringify(l)).join("\n") + "\n");
  wish.__testSetFilePath(f4);
  const strict = wish.separateCallers(["oil the gate", "oil a gate"], { now: clock });
  ok(wish.asksOf(["oil the gate", "oil a gate"], { now: clock }).callers === 4 && strict.callers === 3 && strict.last30 === 1 && strict.last === clock - 5 * DAY, `requests half an hour apart, or under a code seen before, are not another caller (${JSON.stringify(strict)})`);
  wish.__testSetFilePath(f3);
  ok(wish.separateCallers(["water the garden"], { now: clock }).callers === 1, "and one on a timer is one");
}
Date.now = real;
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
