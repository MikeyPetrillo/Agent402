#!/usr/bin/env node
// Images in the server's post queue (src/tweet-queue.js, src/tweet-images.js,
// src/x-media.js) and the operator route that stores them. Offline: X is a stub
// fetch that fails the suite on any address it does not know, the clock is a
// stub, every store is a temp directory, and the booted server is a FREE_MODE
// one that posts nothing. The Postgres store is in test-tweet-queue-pg.js.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTweetQueue, parseTweetQueue } from "../src/tweet-queue.js";
import { MAX_IMAGES, MAX_IMAGE_BYTES, createTweetImages } from "../src/tweet-images.js";
import { findPostWithMedia, uploadXImage } from "../src/x-media.js";
import { JPEG, PNG, paddedPng } from "./lib/queue-images.js";
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
const T0 = Date.UTC(2026, 0, 5, 10);
const when = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const text = (n) => `PLACEHOLDER COPY ${n}`;
const CREDS = { consumerKey: "ck", consumerSecret: "cs", accessToken: "777-at", accessSecret: "as" };

const V2 = "https://api.x.com/2/media/upload", V2_ALT = "https://api.x.com/2/media/metadata";
const V1 = "https://upload.twitter.com/1.1/media/upload.json", V1_ALT = "https://upload.twitter.com/1.1/media/metadata/create.json";
const POSTS = "https://api.twitter.com/2/tweets", TIMELINE = "https://api.twitter.com/2/users/777/tweets";
// Each address answers from its own script: a function, a { status, body } or
// an Error to throw; with none left, the answer X gives when all is well.
function stubX(script = {}) {
  const calls = [];
  let media = 500;
  const good = {
    [V2]: () => ({ status: 200, body: { data: { id: String(++media) } } }), [V1]: () => ({ status: 200, body: { media_id_string: String(++media) } }),
    [V2_ALT]: () => ({ status: 200, body: { data: { id: "1" } } }), [V1_ALT]: () => ({ status: 200 }),
    [POSTS]: () => ({ status: 201, body: { data: { id: "19" } } }), [TIMELINE]: () => ({ status: 200, body: { meta: { result_count: 0 } } }),
  };
  const fetchImpl = async (url, init = {}) => {
    const u = String(url).split("?")[0];
    if (!good[u]) { ok(false, `a request to an address the stub does not know: ${u}`); throw new Error("unknown address"); }
    calls.push({ u, url: String(url), body: init.body, auth: init.headers?.Authorization });
    let step = script[u]?.length ? script[u].shift() : good[u];
    if (typeof step === "function") step = await step();
    if (step instanceof Error) throw step;
    return new Response(step.body ? JSON.stringify(step.body) : null, { status: step.status });
  };
  return { calls, fetchImpl, at: (u) => calls.filter((c) => c.u === u) };
}
const timeoutError = () => Object.assign(new Error("late"), { name: "TimeoutError" });
const errorOf = (status, detail = "refused") => ({ status, body: { detail } });

function mk(items, { clock = T0 + MIN, script, dir = mkdtempSync(join(tmpdir(), "tweetimg-")), ...extra } = {}) {
  const storePath = join(dir, "state.json"), logs = [];
  let t = clock;
  const x = stubX(script);
  const q = createTweetQueue({ queueJson: JSON.stringify(items), creds: CREDS, storePath, fetchImpl: x.fetchImpl, now: () => t, log: (l) => logs.push(String(l)), firstRunPostAfter: 0, ...extra });
  return { q, x, logs, dir, storePath, set: (ms) => { t = ms; }, posts: () => x.at(POSTS).map((c) => JSON.parse(c.body)), record: (id) => { try { return JSON.parse(readFileSync(storePath, "utf8")).records.find((r) => r.id === id) ?? null; } catch { return null; } } };
}
const pic = (id, o = {}) => ({ id, when: when(T0), text: text(id), image: "pic", ...o });
const plain = (id, o = {}) => ({ id, when: when(T0), text: text(id), ...o });

// ---- 1. the item's fields ------------------------------------------------------
{
  const p = parseTweetQueue(JSON.stringify([
    pic("good", { alt: "a chart" }), pic("empty", { image: "" }), pic("null", { image: null }), pic("number", { image: 7 }), pic("list", { image: ["pic"] }), pic("false", { image: false }), pic("path", { image: "../x" }), pic("long", { alt: "a".repeat(1001) }),
    plain("alt", { alt: "no image" }), pic("ai", { madeWithAi: "yes" }), plain("text"),
  ]));
  ok(p.items.map((i) => i.id).join() === "good,text", "an item with an image and one without are postable");
  ok(p.refused.map((r) => r.reason).join() === "bad_image_id,bad_image_id,bad_image_id,bad_image_id,bad_image_id,bad_image_id,bad_alt,alt_without_image,bad_made_with_ai", "an image that is null, empty, not a string or malformed, bad alt text or disclosure, and alt text with no image, are refused (never posted without the picture)");
}

// ---- 2. upload, alt text, then the post ------------------------------------------
{
  const s = mk([pic("a", { alt: "a chart", madeWithAi: true })]);
  ok((await s.q.storeImage("pic", PNG)).ok, "a PNG is stored");
  ok(s.q.status().images[0].stored === true && s.q.status().images[0].state === "stored", "the operator read says the item's image is stored");
  let atUpload = "unset";
  const s2 = mk([pic("a", { alt: "a chart", madeWithAi: true })], { dir: s.dir, script: { [V2]: [() => { atUpload = s2.record("a"); return { status: 200, body: { data: { id: "77" } } }; }] } });
  const r = await s2.q.tick();
  ok(r.posted === 1 && s2.x.calls.map((c) => c.u).join() === [V2, V2_ALT, POSTS].join(), "the image is uploaded, its alt text set, then the post sent");
  ok(atUpload === null, "nothing is recorded while the image uploads");
  const form = s2.x.at(V2)[0].body;
  ok(form.get("media_category") === "tweet_image" && Buffer.from(await form.get("media").arrayBuffer()).equals(PNG), "the upload carries the stored bytes");
  ok(s2.x.at(V2_ALT)[0].body === JSON.stringify({ id: "77", metadata: { alt_text: { text: "a chart" } } }), "the alt text is set on that media id");
  ok(s2.x.at(POSTS)[0].body === JSON.stringify({ text: text("a"), media: { media_ids: ["77"] }, made_with_ai: true }), "the post carries the media id, and made_with_ai when the item sets it");
  ok(s2.x.calls.every((c) => /^OAuth .*oauth_signature="/.test(c.auth)), "every request is signed with the user keys");
  const n = mk([pic("b"), plain("c", { when: when(T0 + H), madeWithAi: true }), plain("d", { when: when(T0 + 2 * H) })], { dir: mkdtempSync(join(tmpdir(), "tweetimg-")) });
  await n.q.storeImage("pic", JPEG);
  for (const k of [0, 1, 2]) { n.set(T0 + k * H + MIN); await n.q.tick(); }
  const bodies = n.x.at(POSTS).map((c) => c.body);
  ok(bodies[0] === JSON.stringify({ text: text("b"), media: { media_ids: ["501"] } }) && n.x.at(V2_ALT).length === 0, "an item that does not set madeWithAi or alt sends neither");
  ok(bodies[1] === JSON.stringify({ text: text("c") }) && bodies[2] === JSON.stringify({ text: text("d") }), "an item without an image sends the text alone, madeWithAi or not");
}

// ---- 3. a missing or refused image holds its post, never the others ----------------
{
  const s = mk([pic("a"), plain("b")]);
  await s.q.refreshImages();
  ok(s.q.alarmStatus().status === "held", "a due post whose image is not stored: the word is held");
  ok(s.q.status().images[0].stored === false, "and the operator read says it is not stored");
  await s.q.tick();
  ok(s.posts().length === 1 && s.posts()[0].text === text("b") && s.record("a") === null, "it is held with nothing recorded, and the next item posts");
  s.set(T0 + H + MIN); await s.q.tick();
  ok(s.posts().length === 1 && s.q.alarmStatus().status === "held", "it never goes out without its picture");
  await s.q.storeImage("pic", PNG);
  ok(s.q.alarmStatus().status === "ok", "storing the image clears the word");
  await s.q.tick();
  ok(s.posts().length === 2 && s.posts()[1].media, "and the post goes out with it");

  const old = mk([pic("a")], { clock: T0 + 13 * H });
  await old.q.tick();
  ok(old.record("a")?.state === "dropped" && old.q.alarmStatus().status === "lost", "a held item ages out of its window like any other, and the word reads lost");
}

// Ticks every three minutes from T0 + `from` to T0 + `to`, as the server does.
const run3 = async (s, from, to) => { for (let m = from; m <= to; m += 3 * MIN) { s.set(T0 + m); await s.q.tick(); } };

// ---- 4. a failed try is tried again with a fresh upload; one item waits alone ---------
{
  // One brief refusal, in each place it can come from.
  for (const [name, script, first] of [
    ["an upload refused once", { [V2]: [errorOf(400)], [V1]: [errorOf(400)] }, 0],
    ["an upload answered 403, then 400 by the endpoint behind it", { [V2]: [errorOf(403)], [V1]: [errorOf(400)] }, 0],
    ["an upload that timed out", { [V2]: [timeoutError()] }, 0],
    ["a post refused for its media id", { [POSTS]: [errorOf(400, "Your media IDs are invalid.")] }, 1],
    ["a post with an image answered 403", { [POSTS]: [errorOf(403)] }, 1],
    ["an alt text call answered 400, then 404", { [V2_ALT]: [errorOf(400)], [V1_ALT]: [errorOf(404)] }, 0],
  ]) {
    const s = mk([pic("a", { alt: "x" }), plain("b"), plain("c", { when: when(T0 + H) })], { script });
    await s.q.storeImage("pic", PNG);
    await s.q.tick();
    ok(s.record("a") === null && s.posts().length === first + 1 && s.posts().at(-1).text === text("b") && s.q.alarmStatus().status === "retrying", `${name}: nothing recorded, and the text post goes out in the same hour`);
    await run3(s, H, 3 * H);
    const sent = s.x.at(POSTS).slice(first).map((c) => JSON.parse(c.body));
    ok(sent.length === 3 && sent.filter((x) => x.media).length === 1 && s.record("a")?.state === "posted" && s.q.alarmStatus().status === "ok", `${name}: posted later with its picture, once`);
    const ids = s.x.at(POSTS).map((c) => JSON.parse(c.body).media?.media_ids[0]).filter(Boolean);
    ok(new Set(ids).size === ids.length && s.x.at(V2).length === 2, `${name}: by a fresh upload`);
  }

  // A post with an image X keeps refusing never holds the text posts back.
  const many = (n, f) => Array.from({ length: n }, f);
  const s = mk([pic("a"), ...[0, 1, 2, 3].map((k) => plain(`t${k}`, { when: when(T0 + k * H) }))], { script: { [POSTS]: [] } });
  await s.q.storeImage("pic", PNG);
  const byBody = s.x.fetchImpl; let forbidden = 0; const at = [];
  let clock = 0;
  const q = createTweetQueue({ queueJson: JSON.stringify([pic("a"), ...[0, 1, 2, 3].map((k) => plain(`t${k}`, { when: when(T0 + k * H) }))]), creds: CREDS, storePath: s.storePath, now: () => T0 + clock, log: () => {}, firstRunPostAfter: 0, fetchImpl: async (u, i) => {
    if (u === POSTS && JSON.parse(i.body).media) { forbidden++; return new Response("{}", { status: 403 }); }
    if (u === POSTS) at.push(`${JSON.parse(i.body).text.slice(-2)}@${Math.floor(clock / H)}`);
    return byBody(u, i);
  } });
  await q.refreshImages();
  for (clock = MIN; clock < 4 * H; clock += 3 * MIN) await q.tick();
  ok(at.join() === "t0@0,t1@1,t2@2,t3@3" && forbidden > 1, `text posts keep their own hours while one with an image is refused ${forbidden} times (${at.join()})`);
  ok(q.alarmStatus().status === "held", "and the word reads held");
  const acct = mk([plain("a"), plain("b")], { script: { [POSTS]: [errorOf(403)] } });
  await acct.q.tick(); acct.set(T0 + 10 * MIN);
  ok((await acct.q.tick()).skipped === "backoff" && acct.posts().length === 1 && acct.q.alarmStatus().status === "refused", "a 403 on a text post still pauses the queue");

  // The same bytes refused again and again are not sent for ever.
  const bad = mk([pic("a")], { script: { [V2]: many(50, () => errorOf(400)), [V1]: many(50, () => errorOf(400)) } });
  await bad.q.storeImage("pic", PNG);
  await run3(bad, 0, 5 * H);
  ok(bad.x.at(V2).length === 4 && bad.q.status().images[0].state === "refused" && bad.q.alarmStatus().status === "held", `an upload refused every time is sent ${bad.x.at(V2).length} times, then held`);
  const again = mk([pic("a")], { dir: bad.dir, clock: T0 + 6 * H });
  await again.q.storeImage("pic", JPEG); await again.q.tick();
  ok(again.posts().length === 1 && again.posts()[0].media, "a newly stored image is posted");

  // Alt text that keeps failing does not stop the post, at the end of its window either.
  const alt = () => ({ [V2_ALT]: many(9, () => errorOf(503)), [V1_ALT]: many(9, () => errorOf(503)) });
  const a1 = mk([pic("a", { alt: "x" })], { script: alt() });
  await a1.q.storeImage("pic", PNG); await run3(a1, 0, 2 * H);
  ok(a1.posts().length === 1 && a1.posts()[0].media && a1.x.at(V2_ALT).length === 3, "after three failed alt text calls the post goes out with its picture");
  const a2 = mk([pic("a", { alt: "x" })], { clock: T0 + 12 * H - MIN, script: alt() });
  await a2.q.storeImage("pic", PNG); await a2.q.tick();
  ok(a2.posts().length === 1, "and at once when its window is about to close");
}

// ---- 4b. a post X rejects outright pages -------------------------------------------------
{
  const s = mk([plain("a")], { script: { [POSTS]: [errorOf(400, "bad text")] } });
  await s.q.tick();
  ok(s.record("a").state === "rejected" && s.q.alarmStatus().status === "lost", "a text post dropped on a 400: the word reads lost");
  const p = mk([pic("a")], { script: { [POSTS]: [errorOf(400, "bad text")] } });
  await p.q.storeImage("pic", PNG); await p.q.tick();
  ok(p.record("a").state === "rejected" && p.q.alarmStatus().status === "lost", "and so does one with an image");
}

// ---- 5. a restart between the upload and the post; two containers at one slot ---------
{
  let draining = false;
  const s = mk([pic("a")], { isDraining: () => draining, script: { [V2]: [() => { draining = true; return { status: 200, body: { data: { id: "9" } } }; }] } });
  await s.q.storeImage("pic", PNG);
  await s.q.tick();
  ok(s.x.at(V2).length === 1 && s.posts().length === 0 && s.record("a") === null, "a process that stops after the upload posts nothing and records nothing");
  const next = mk([pic("a")], { dir: s.dir });
  await next.q.tick(); await next.q.tick();
  ok(next.posts().length === 1 && next.record("a").state === "posted", "the next process uploads again and posts once");

  // Another container (a real process: one process never runs two ticks at
  // once) uploads and posts the same item while this one is uploading it.
  const dir = mkdtempSync(join(tmpdir(), "tweetimg-two-"));
  const child = join(dir, "other.mjs");
  writeFileSync(child, `
    import { createTweetQueue } from ${JSON.stringify(new URL("../src/tweet-queue.js", import.meta.url).href)};
    const sent = [];
    const fetchImpl = async (u) => { sent.push(String(u)); return new Response(JSON.stringify({ data: { id: "88" } }), { status: 200 }); };
    const q = createTweetQueue({ queueJson: process.env.Q, creds: ${JSON.stringify(CREDS)}, storePath: process.argv[2], fetchImpl, now: () => ${T0 + MIN}, log: () => {}, firstRunPostAfter: 0 });
    await q.tick();
    process.stdout.write(sent.join());
    process.exit(0);
  `);
  let other = "";
  const here = mk([pic("a")], { dir, script: { [V2]: [async () => {
    other = await new Promise((res) => { const c = spawn(process.execPath, [child, join(dir, "state.json")], { env: { PATH: process.env.PATH, Q: JSON.stringify([pic("a")]) } }); let out = ""; c.stdout.on("data", (d) => { out += d; }); c.on("close", () => res(out)); });
    return { status: 200, body: { data: { id: "9" } } };
  }] } });
  await here.q.storeImage("pic", PNG);
  await here.q.tick();
  ok(other === [V2, POSTS].join() && here.x.at(V2).length === 1 && here.posts().length === 0 && here.record("a").state === "posted", `two containers that both uploaded for one slot post once (${other})`);
}

// ---- 6. the one retry of a post in doubt --------------------------------------------
const timeline = (data) => ({ status: 200, body: { meta: { result_count: data.length }, data } });
for (const [name, answers, posts, state, word] of [
  ["absent from the timeline", [timeline([{ id: "1" }])], 2, "posted", "ok"],
  ["on the timeline", [timeline([{ id: "1", attachments: { media_keys: ["3_501"] } }])], 1, "posted", "ok"],
  ["not readable twice, then absent", [errorOf(503), errorOf(403), timeline([])], 2, "posted", "ok"],
  ["not readable, then on the timeline", [timeoutError(), timeline([{ id: "1", attachments: { media_keys: ["3_501"] } }])], 1, "posted", "ok"],
  ["next to another image every time", Array.from({ length: 60 }, () => timeline([{ id: "1", attachments: { media_keys: ["3_9"] } }])), 1, "in_doubt", "held"],
]) {
  const s = mk([pic("a")], { script: { [POSTS]: [timeoutError()], [TIMELINE]: answers } });
  await s.q.storeImage("pic", PNG);
  await s.q.tick();
  ok(s.record("a")?.state === "in_doubt" && s.record("a").media === "501" && s.x.at(TIMELINE).length === 0, `${name}: a post that timed out is in doubt, with its media id`);
  await run3(s, 3 * MIN, 5 * H);
  ok(s.posts().length === posts && s.record("a").state === state && s.q.alarmStatus().status === word, `${name}: ${posts === 2 ? "retried once" : "never sent again"}, recorded ${state}, the word ${word}`);
  const q = new URL(s.x.at(TIMELINE)[0].url).searchParams;
  ok(Date.parse(q.get("start_time")) < T0 && Date.parse(q.get("end_time")) > T0 + MIN && Date.parse(q.get("end_time")) < T0 + 11 * MIN, `${name}: the read covers the first attempt and ends before the retry is due`);
  if (state === "in_doubt") { s.set(T0 + 13 * H); await s.q.tick(); ok(s.posts().length === 1 && s.q.alarmStatus().status === "in_doubt", `${name}: final once its window closes`); }
}
ok(await findPostWithMedia("5", T0, T0 + MIN, { creds: { ...CREDS, accessToken: "odd" }, fetchImpl: () => { throw new Error("asked"); } }) === "unknown", "a token that names no account reads unknown");

// ---- 7. the endpoint behind the documented one ------------------------------------------
{
  const x = stubX({ [V2]: [errorOf(403)] });
  ok((await uploadXImage(PNG, { creds: CREDS, fetchImpl: x.fetchImpl })).mediaId === "501" && x.at(V1)[0].body === `media_data=${encodeURIComponent(PNG.toString("base64"))}`, "an upload the v2 endpoint does not take goes to the v1.1 one");
  const limited = stubX({ [V2]: [errorOf(429)] });
  const r = await uploadXImage(PNG, { creds: CREDS, fetchImpl: limited.fetchImpl });
  ok(!r.ok && !r.refused && r.status === 429 && limited.calls.length === 1, "a rate limit is not asked around");
}

// ---- 8. the store: types, size, number, age, and one that cannot be read ------------------
{
  const s = mk([pic("a"), plain("b")]);
  const st = async (id, b) => (await s.q.storeImage(id, b)).status;
  ok(await st("pic", Buffer.from("GIF89a.......")) === 415 && await st("pic", Buffer.from("<svg/>")) === 415, "a file that is not a PNG or JPEG by its bytes: 415");
  const flipped = Buffer.from(PNG); flipped[PNG.length >> 1] ^= 1;
  const bare = Buffer.concat([PNG.subarray(0, 33), PNG.subarray(PNG.length - 12)]); // a header and an end, no picture
  for (const [what, b] of [["a truncated PNG", PNG.subarray(0, PNG.length - 20)], ["a PNG missing its last byte", PNG.subarray(0, -1)], ["a damaged PNG", flipped], ["a PNG with no picture", bare], ["a PNG followed by other data", Buffer.concat([PNG, Buffer.from("PK\x03\x04")])],
    ["a script behind a PNG signature", Buffer.concat([PNG.subarray(0, 8), Buffer.from("<script>".repeat(20))])], ["a truncated JPEG", JPEG.subarray(0, JPEG.length >> 1)], ["a JPEG followed by other data", Buffer.concat([JPEG, Buffer.from("PK")])], ["text behind a JPEG signature", Buffer.concat([JPEG.subarray(0, 4), Buffer.alloc(200, 65), Buffer.from([0xff, 0xd9])])]]) {
    ok(await st("pic", b) === 415, `${what}: 415`);
  }
  ok(await st("pic", paddedPng(MAX_IMAGE_BYTES)) === 413 && await st("pic", Buffer.alloc(0)) === 400 && await st("../x", PNG) === 400 && await st("__proto__", PNG) === 400, "an oversized file, an empty one and a malformed id are refused");
  ok(readdirSync(s.dir).length === 0, "a refused image writes nothing");
  for (let i = 0; i < MAX_IMAGES; i++) await s.q.storeImage(`n${i}`, PNG);
  ok(await st("pic", PNG) === 409 && await st("n0", JPEG) === 200, `${MAX_IMAGES} images are kept: one more is refused, a replacement is not`);
  s.set(T0 + 15 * DAY);
  ok(await st("pic", PNG) === 200 && readdirSync(s.dir).filter((f) => f.startsWith("tweet-image-")).length === 1, "images no item names are removed after two weeks, bytes included");

  const d = mk([pic("a")]);
  await d.q.storeImage("pic", PNG); await d.q.tick();
  const blob = join(d.dir, "tweet-image-pic.json");
  d.set(T0 + 2 * DAY); await d.q.tick();
  ok(existsSync(blob), "an image is kept for some days after its post is sent");
  d.set(T0 + 4 * DAY); await d.q.tick();
  ok(!existsSync(blob) && d.q.status().images[0].stored === false && d.q.alarmStatus().status === "ok", "then removed, with no alarm");

  const u = mk([pic("a"), plain("b")]);
  await u.q.storeImage("pic", PNG);
  const index = join(u.dir, "tweet-images.json"), good = readFileSync(index, "utf8");
  writeFileSync(index, "{corrupt");
  await u.q.tick();
  ok(u.posts().length === 1 && u.posts()[0].text === text("b") && u.record("a") === null && u.q.alarmStatus().status === "held" && u.q.status().images[0].stored === null, "an image store that cannot be read holds its item; the others post");
  ok((await u.q.storeImage("pic", PNG)).status === 503 && readFileSync(index, "utf8") === "{corrupt", "storing answers 503 and overwrites nothing");
  writeFileSync(index, good);
  writeFileSync(join(u.dir, "tweet-image-pic.json"), JPEG.toString("base64"));
  u.set(T0 + H + MIN); await u.q.tick();
  ok(u.posts().length === 1, "bytes that do not match their hash are never posted");
  ok(createTweetImages({ storePath: null }) === null && (await createTweetQueue({ storePath: null }).storeImage("pic", PNG)).status === 503, "with no durable store nothing is stored");
}

// ---- 9. the operator route and the command ------------------------------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "tweetimg-boot-"));
  const TOKEN = "operator-test-secret-tweetimg";
  const srv = await bootServer({
    stores: "tweet-images", args: ["--import", "./scripts/lib/loopback-only-preload.js"],
    env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: TOKEN, TWEET_QUEUE: JSON.stringify([pic("a")]), TWEET_QUEUE_STATE_FILE: join(dir, "state.json"), X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", X402_SYNC_ON_START: "false", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off" },
  });
  try {
    const send = (body, headers = { "x-operator-token": TOKEN }) => fetch(`${srv.url}/__operator/tweet-images/pic`, { method: "POST", body, headers });
    const queue = async () => (await (await fetch(`${srv.url}/__operator/tweet-queue.json`, { headers: { "x-operator-token": TOKEN } })).json()).images[0];
    ok((await send(PNG, {})).status === 404 && (await queue()).stored === false, "without the token: 404, nothing stored");
    const big = paddedPng(4_500_000);
    const r = await send(big);
    const j = await r.json();
    ok(r.status === 200 && j.ok && j.bytes === big.length && j.type === "image/png" && /private/.test(r.headers.get("cache-control")) && /no-store/.test(r.headers.get("cache-control")), `a large PNG is stored, private and never cached (${r.status})`);
    ok((await queue()).stored === true, "the queue read says it is stored");
    ok((await send(Buffer.from("not an image"))).status === 415 && (await send(Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)]))).status === 413, "a wrong type answers 415, an oversized body 413");
    const file = join(dir, "card.jpg");
    writeFileSync(file, JPEG);
    const run = (env) => new Promise((res) => {
      const c = spawn(process.execPath, ["scripts/tweet-image.js", file, "pic"], { env: { PATH: process.env.PATH, TARGET_URL: srv.url, ...env } });
      let out = ""; c.stdout.on("data", (d) => { out += d; }); c.stderr.on("data", (d) => { out += d; });
      c.on("close", (code) => res({ code, out }));
    });
    const good = await run({ AGENT402_OPERATOR_TOKEN: TOKEN }), bad = await run({ AGENT402_OPERATOR_TOKEN: `${TOKEN}x` }), none = await run({});
    ok(good.code === 0 && /stored pic: image\/jpeg/.test(good.out), `the command stores a local file (${good.out.trim()})`);
    ok(bad.code === 1 && none.code === 1 && ![good, bad, none].some((x) => x.out.includes(TOKEN)), "it fails on a wrong or missing token and never prints it");
    const http = await run({ AGENT402_OPERATOR_TOKEN: TOKEN, TARGET_URL: "http://example.com" });
    ok(http.code === 1 && /https only/.test(http.out), "it sends the token over https only, or to this machine");
  } finally { await srv.stop(); }
}

console.log(`\ntest-tweet-queue-images: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
