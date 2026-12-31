// The request board on a REAL Postgres (src/request-board.js): two servers
// write one document and neither drops the other's change, the caps are
// counted across both, one server reads what the other posted and deleted, a
// new process reads what the last one stored, the sweep deletes what ended,
// the row holds no key, wallet or address, and both erase paths remove a
// poster's requests (scripts/erase-subject.js by email, src/subject-wallet.js
// by wallet). Requires STATE_DATABASE_URL (CI fails without it).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { requireTestPg } from "./lib/test-pg.js";
const { schema } = requireTestPg({ label: "test-request-board-pg" });

const sdb = await import("../src/state-db.js");
const { createRequestBoard, posterDigest, BOARD_DOC, MIRROR_MS } = await import("../src/request-board.js");
const sw = await import("../src/request-board-switch.js");
const { ERRORS } = await import("../src/request-board-copy.js");
const { walletSubjectRun } = await import("../src/subject-wallet.js");

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };
const DAY = 86_400_000, SECRET = "pg-board-secret";
let clock = Date.UTC(2026, 11, 29, 12);
const ENV = { REQUEST_BOARD: "on", REQUEST_BOARD_OFFERS: "on" };
const SELLER = "https://seller.example";
const sellers = { [SELLER]: { key: SELLER, host: "seller.example", verified: true, tools: [{ method: "POST", route: "/pdf", url: `${SELLER}/pdf`, name: "PDF reader", priceUsd: 0.01, text: "pdf invoices" }] } };
const known = () => true;
let oursOn = false;
const since = {};
const make = () => createRequestBoard({ env: ENV, now: () => clock, secret: SECRET, known, sellerRecord: (k) => sellers[k] || null, ownMatch: () => (oursOn ? { slug: "weather-now", method: "GET", route: "/api/weather-now", url: "https://agent402.test/api/weather-now", priceUsd: 0.01 } : null), payerSince: async ({ payer }) => since[payer] ?? clock - 90 * DAY });
const good = (i, topic = "documents") => ({ topic, has: "pdf", wants: "csv", maxUsd: 0.05, description: `Convert scanned invoices into CSV rows, batch ${"abcdefghijklmnopqrstuvwxyz"[i % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(i / 26) % 26]}` });
const poster = (i) => posterDigest(SECRET, "credits", `key${String(i).padStart(9, "0")}`);
const stored = async () => (await sdb.documents.get(BOARD_DOC))?.body ?? null;
const throws = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const WALLET = "0x52908400098527886E0F7030069857D2E4169EE7";

try {
  await sdb.stateDb();
  const one = make(), two = make();
  // two servers post at once
  const posts = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? one : two).post({ poster: poster(i), network: `net${i}`, input: good(i) })));
  const body = await stored();
  ok(posts.every((p) => p.ok) && Object.keys(body.requests).length === 20 && body.days["2026-12-29"].documents === 20, "two servers posting at once lose no request and no count");
  ok(!/key0000|a402_|0x[0-9a-f]{40}/i.test(JSON.stringify(body)) && Object.values(body.requests).every((r) => /^[0-9a-f]{40}$/.test(r.poster) && /^[0-9a-f]{40}$/.test(r.token)), "the row holds posters and tokens as keyed digests, and no key or wallet");
  ok(!JSON.stringify(body).includes(posts[0].readToken), "and no read token");

  // one server reads what the other wrote
  clock += MIRROR_MS + 1;
  ok((await one.mine({ token: posts[0].readToken })).length === 1 && (await two.mine({ token: posts[1].readToken })).length === 1, "each server reads a request the other stored");
  await one.answer({ sellerKey: SELLER, requestId: posts[0].id, input: { seller: "s", tool: { method: "POST", route: "/pdf" } } });
  clock += MIRROR_MS + 1;
  ok((await two.mine({ token: posts[0].readToken }))[0].answers.length === 1, "an answer taken by one server is read on the other");
  await two.remove({ id: posts[0].id, token: posts[0].readToken });
  clock += MIRROR_MS + 1;
  await one.fresh();
  ok(!one.feed().open.concat(one.feed().answered).some((r) => r.id === posts[0].id), "a request deleted on one server leaves the other's feed at its next read");

  // caps counted across servers
  const p = poster(900);
  const made = await Promise.all(Array.from({ length: sw.MAX_OPEN_PER_POSTER + 3 }, (_, i) => throws(() => (i % 2 ? one : two).post({ poster: p, network: `capnet${i}`, input: good(100 + i, ["documents", "jobs", "travel", "other", "shopping", "math-statistics"][i]) }))));
  const opened = Object.values((await stored()).requests).filter((r) => r.poster === p).length;
  ok(opened === sw.MAX_OPEN_PER_POSTER && made.filter((e) => e?.statusCode === 429 && e.message === ERRORS.tooManyOpen).length === 3, `one poster's open requests are capped across both servers (${opened} open)`);

  // the board record across servers
  const buyer = "cardbuyer001";
  const r = await one.post({ poster: posterDigest(SECRET, "credits", buyer), network: "buynet", input: good(300) });
  await two.answer({ sellerKey: SELLER, requestId: r.id, input: { seller: "s", tool: { method: "POST", route: "/pdf" } } });
  const counted = await Promise.all([one.noteRouterBuy({ kind: "credits", payer: buyer, seller: SELLER, target: `${SELLER}/pdf` }), two.noteRouterBuy({ kind: "credits", payer: buyer, seller: SELLER, target: `${SELLER}/pdf` })]);
  ok(counted.filter(Boolean).length === 1 && (await stored()).wins[SELLER].n === 1, "a purchase noted on both servers at once is counted once");
  ok(make().recordOf(SELLER) === null && (await (async () => { const n = make(); await n.fresh(); return n.recordOf(SELLER).answersBought; })()) === "1 to 4", "a new process reads the record once it has read the row, and serves none before");

  // a full topic across two servers: requests whose only answer is ours give way, the topic stays at its cap, and each poster is told
  {
    const cap = sw.MAX_OPEN_PER_TOPIC, HOUR = 3_600_000;
    oursOn = true;
    const filled = [];
    for (let i = 0; i < cap; i += 2) for (const made of await Promise.all([one.post({ poster: poster(2000 + i), network: `w${i}`, input: good(i, "weather") }), two.post({ poster: poster(2001 + i), network: `w${i + 1}`, input: good(i + 1, "weather") })])) filled.push(made);
    const inTopic = async () => Object.values((await stored()).requests).filter((r) => r.topic === "weather");
    ok((await inTopic()).length === cap && (await inTopic()).every((r) => r.answers.length === 1 && r.answers[0].ours === true), "a topic filled from two servers, every request with an answer of our own");
    const full = await throws(() => one.post({ poster: poster(2900), network: "w900", input: good(900, "weather") }));
    ok(full?.statusCode === 503 && typeof full.nextSlotAt === "string" && full.message.includes(full.nextSlotAt), `the full topic refuses a post and says when a place opens (${full?.message})`);
    clock += sw.EVICT_MIN_HOURS * HOUR + 60_000;
    const late = await Promise.all([throws(() => one.post({ poster: poster(2901), network: "w901", input: good(901, "weather") })), throws(() => two.post({ poster: poster(2902), network: "w902", input: good(902, "weather") }))]);
    const body2 = await stored();
    ok(late.every((e) => e === null) && (await inTopic()).length === cap && Object.keys(body2.removed || {}).length === 2, `two servers posting at once into the full topic each remove one old request and the topic stays at its cap (${late.map((e) => e?.message || "posted")}; ${(await inTopic()).length} open, ${Object.keys(body2.removed || {}).length} removed)`);
    const gone = filled.filter((p) => !body2.requests[p.id]);
    clock += MIRROR_MS + 1;
    const told = gone.length ? await two.removed?.({ token: gone[0].readToken }) : null;
    ok(gone.length === 2 && Array.isArray(told) && told.length === 1 && told[0].id === gone[0].id && typeof told[0].why === "string", "the other server tells the poster its request was removed and why");
    ok(Object.values(body2.removed || {}).every((n) => !("text" in n) && /^[0-9a-f]{40}$/.test(n.poster) && n.kid), "the stored note holds no description, and its codes carry their key id");
    oursOn = false;
    // a buyer whose paying history is newer than the answer is not counted, on either server
    const young = "youngbuyer01", old = "oldbuyer0001";
    const ry = await one.post({ poster: posterDigest(SECRET, "credits", young), network: "ynet", input: good(950) });
    const ro = await two.post({ poster: posterDigest(SECRET, "credits", old), network: "onet", input: good(951) });
    for (const x of [ry, ro]) await one.answer({ sellerKey: SELLER, requestId: x.id, input: { seller: "s", tool: { method: "POST", route: "/pdf" } } });
    since[young] = clock - HOUR; since[old] = clock - 60 * DAY;
    clock += 1000;
    const before = (await stored()).wins[SELLER]?.n || 0;
    const c2 = [await two.noteRouterBuy({ kind: "credits", payer: young, seller: SELLER, target: `${SELLER}/pdf` }), await one.noteRouterBuy({ kind: "credits", payer: old, seller: SELLER, target: `${SELLER}/pdf` })];
    ok(c2[0] === false && c2[1] === true && (await stored()).wins[SELLER].n === before + 1, `a buyer with no paying history before the answer is not counted; one with it is (${c2})`);
    ok((await stored()).requests[ro.id].bought === true && !(await stored()).requests[ry.id].bought, "the row marks the bought request, which a full topic then keeps, and not the other");
    clock += MIRROR_MS + 1; await two.fresh({ force: true });
    const shown = two.feed().answered.find((x) => x.id === ro.id)?.answers?.[0];
    ok(shown && !("seller" in shown) && shown.untrustedAddress.host === "seller.example" && shown.toolTopic === "documents", "the other server shows the answer with the host inside the untrusted address field and our own topic");
    ok(!/"(?:tool|name|url|route)":"[^"]*(?:PDF to CSV)/.test(JSON.stringify(one.feed())) && !JSON.stringify(one.feed()).includes("PDF reader"), "the feed read from the row shows no seller-written tool name");
  }

  // erase by wallet
  const w = await one.post({ poster: posterDigest(SECRET, "wallet", WALLET), network: "wnet", input: good(400) });
  process.env.REQUEST_BOARD_SALT = SECRET;
  const q = (t, a) => sdb.stateQuery(t, a);
  // Under another secret the wallet's digest is not the stored one: the run must say it could not look, not "0 deleted".
  process.env.REQUEST_BOARD_SALT = "some-other-secret";
  const wrong = await walletSubjectRun({ query: (t, a) => sdb.stateQuery(t, a), schema: sdb.stateDbSchema(), wallet: WALLET, action: "erase" });
  const wrongRow = wrong.report.find((x) => x.store === "request-board");
  ok(wrongRow?.failed === true && wrongRow.count === null && /another secret/.test(wrongRow.note) && (await stored()).requests[w.id], `a wallet erase under another secret fails loudly and deletes nothing (${JSON.stringify(wrongRow)})`);
  process.env.REQUEST_BOARD_SALT = SECRET;
  const exp = await walletSubjectRun({ query: q, schema: sdb.stateDbSchema(), wallet: WALLET, action: "export" });
  ok(exp.data["request-board"]?.length === 1 && exp.data["request-board"][0].id === w.id && !("poster" in exp.data["request-board"][0]) && !("token" in exp.data["request-board"][0]), "a wallet's export holds its open request, without the digests");
  const dry = await walletSubjectRun({ query: q, schema: sdb.stateDbSchema(), wallet: WALLET.toLowerCase(), action: "erase", dry: true });
  ok(dry.report.find((x) => x.store === "request-board")?.count === 1 && (await stored()).requests[w.id], "a dry wallet erase counts it and changes nothing");
  const er = await walletSubjectRun({ query: q, schema: sdb.stateDbSchema(), wallet: WALLET, action: "erase" });
  ok(er.report.find((x) => x.store === "request-board")?.count === 1 && !(await stored()).requests[w.id] && Object.keys((await stored()).requests).length > 20, "a wallet erase deletes that wallet's requests and no other");
  clock += MIRROR_MS + 1;
  ok((await one.mine({ token: w.readToken })).length === 0, "and the server stops serving it at its next read");

  // erase by email (the script, against the same schema)
  await sdb.stateQuery(`INSERT INTO ${sdb.stateDbSchema()}.records (collection, id, body) VALUES ('credits', 'k_board1', $1::jsonb)`, [JSON.stringify({ keyId: buyer, balanceMicro: 5, email: "Erase.Board@example.com" })]);
  const script = join(dirname(fileURLToPath(import.meta.url)), "erase-subject.js");
  const run = (...extra) => spawnSync(process.execPath, [script, "erase.board@example.com", ...extra], { encoding: "utf8", env: { ...process.env, STATE_DB_SCHEMA: schema, REQUEST_BOARD_SALT: SECRET }, timeout: 60_000 });
  const bad = spawnSync(process.execPath, [script, "erase.board@example.com"], { encoding: "utf8", env: { ...process.env, STATE_DB_SCHEMA: schema, REQUEST_BOARD_SALT: "some-other-secret" }, timeout: 60_000 });
  ok(bad.status !== 0 && /request-board: FAILED/.test(bad.stdout) && /another secret/.test(bad.stdout) && !/request-board: 0 request/.test(bad.stdout) && (await stored()).requests[r.id] && /credits: FAILED \(kept/.test(bad.stdout) && (await sdb.stateQuery(`SELECT body ->> 'email' AS e FROM ${sdb.stateDbSchema()}.records WHERE id = 'k_board1'`)).rows[0]?.e === "Erase.Board@example.com", `an erase by email under another secret exits non-zero, keeps the address a second run needs, says why, and deletes nothing (${bad.status}: ${bad.stdout.split("\n").find((l) => /request-board/.test(l))})`);
  const d = run("--dry");
  ok(d.status === 0 && /request-board: 2 record\(s\) would be deleted/.test(d.stdout) && (await stored()).requests[r.id], `a dry erase by email counts the key's request and changes nothing (${d.stdout.split("\n").find((l) => /request-board/.test(l))})`);
  const e = run();
  ok(e.status === 0 && /request-board: 2 record\(s\) deleted/.test(e.stdout) && !(await stored()).requests[r.id] && !JSON.stringify((await stored()).bought).includes(posterDigest(SECRET, "credits", buyer)), `an erase by email deletes the request its credits key posted and the mark that it was counted as a buyer (${e.status})`);
  ok((await stored()).wins[SELLER].n === 2 && (await stored()).days["2026-12-29"].documents >= 20, "the seller's count and the topic counts name nobody and stay");
  const noSalt = spawnSync(process.execPath, [script, "nobody@example.com"], { encoding: "utf8", env: { ...process.env, STATE_DB_SCHEMA: schema }, timeout: 60_000 });
  ok(noSalt.status === 0 && /request-board: 0 request\(s\) \(no credits key holds this address\)/.test(noSalt.stdout), "an address no key holds erases nothing and is no failure");

  // expiry and the sweep
  clock += sw.REQUEST_DAYS * DAY + 1;
  await one.fresh({ force: true });
  ok(one.feed().open.length === 0 && one.feed().answered.length === 0, "nothing that ended is served");
  const swept = await one.sweep();
  ok(swept.removed > 0 && Object.keys((await stored()).requests).length === 0 && Object.keys((await stored()).removed).length === 0 && Object.keys((await stored()).days).length === 2, `the sweep deletes every ended request and every note of a removed one, and keeps the days' topic counts (${JSON.stringify(swept)})`);
  clock += sw.COUNT_DAYS * DAY;
  await two.sweep();
  ok(Object.keys((await stored()).days).length === 0, `the topic counts leave after ${sw.COUNT_DAYS} days`);
} catch (e) { ok(false, `the run failed: ${String(e?.stack || e).slice(0, 600)}`); } finally {
  await sdb.stateQuery(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
  await sdb.closeStateDb().catch(() => {});
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
