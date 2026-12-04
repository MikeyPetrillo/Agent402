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
import { bootServer } from "./lib/boot-server.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const MIN = 60_000, H = 60 * MIN, DAY = 24 * H;
const T0 = Date.UTC(2026, 0, 5, 10);
const when = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const text = (n) => `PLACEHOLDER COPY ${n}`;
const CREDS = { consumerKey: "ck", consumerSecret: "cs", accessToken: "777-at", accessSecret: "as" };
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 7)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 9)]);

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
    pic("good", { alt: "a chart" }), pic("empty", { image: "" }), pic("path", { image: "../x" }), pic("long", { alt: "a".repeat(1001) }),
    plain("alt", { alt: "no image" }), pic("ai", { madeWithAi: "yes" }), plain("text"),
  ]));
  ok(p.items.map((i) => i.id).join() === "good,text", "an item with an image and one without are postable");
  ok(p.refused.map((r) => r.reason).join() === "bad_image_id,bad_image_id,bad_alt,alt_without_image,bad_made_with_ai", "a malformed image id, alt text or disclosure, and alt text with no image, are refused (never posted without the picture)");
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

  for (const [name, script, sent] of [
    ["the upload", { [V2]: [errorOf(400)], [V1]: [errorOf(400)] }, 0],
    ["the post for its media", { [POSTS]: [errorOf(400, "Your media IDs are invalid.")] }, 1],
  ]) {
    const f = mk([pic("a"), plain("b")], { script });
    await f.q.storeImage("pic", PNG);
    await f.q.tick();
    ok(f.posts().at(-1).text === text("b") && f.posts().length === sent + 1 && f.record("a") === null && f.q.alarmStatus().status === "held", `X refusing ${name}: held, the other item posts`);
    const uploads = f.x.at(V2).length;
    f.set(T0 + H + MIN); await f.q.tick();
    ok(f.x.at(V2).length === uploads && f.q.status().images[0].state === "refused", `X refusing ${name}: the same bytes are not sent again`);
    await f.q.storeImage("pic", JPEG); await f.q.tick();
    ok(f.posts().at(-1).text === text("a") && f.posts().at(-1).media, `X refusing ${name}: a newly stored image is posted`);
  }
  const old = mk([pic("a")], { clock: T0 + 13 * H });
  await old.q.tick();
  ok(old.record("a")?.state === "dropped" && old.q.alarmStatus().status === "ok", "a held item ages out of its window like any other");
}

// ---- 4. an upload that fails is tried again; nothing was posted ----------------------
{
  const down = () => [errorOf(503), errorOf(503), errorOf(503)];
  const s = mk([pic("a"), plain("b")], { script: { [V2]: [timeoutError(), ...down()], [V1]: down() } });
  await s.q.storeImage("pic", PNG);
  await s.q.tick();
  ok(s.record("a") === null && s.posts().length === 1 && s.posts()[0].text === text("b"), "an upload that times out records nothing and leaves the hour to the next item");
  ok(s.q.alarmStatus().status === "retrying", "the word says it is being tried again");
  s.set(T0 + H + MIN); await s.q.tick(); s.set(T0 + H + 2 * MIN); await s.q.tick();
  ok(s.x.at(V2).length === 2, "the next upload waits for the pause");
  s.set(T0 + 2 * H); await s.q.tick();
  ok(s.q.alarmStatus().status === "held", "several failures in a row read held");
  s.set(T0 + 3 * H); await s.q.tick(); s.set(T0 + 3 * H + 6 * MIN); await s.q.tick();
  ok(s.posts().length === 2 && s.posts()[1].media && s.q.alarmStatus().status === "ok", "the upload that goes through posts it, once");

  const alt = mk([pic("a", { alt: "x" })], { script: { [V2_ALT]: [errorOf(503)], [V1_ALT]: [errorOf(503)] } });
  await alt.q.storeImage("pic", PNG); await alt.q.tick();
  ok(alt.posts().length === 0 && alt.record("a") === null, "a post whose alt text could not be set is not sent without it");
  alt.set(T0 + 10 * MIN); await alt.q.tick();
  ok(alt.posts().length === 1, "and is tried again");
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
for (const [name, answer, posts, state] of [
  ["absent from the timeline", { status: 200, body: { meta: { result_count: 1 }, data: [{ id: "1" }] } }, 2, "posted"],
  ["on the timeline", { status: 200, body: { meta: { result_count: 1 }, data: [{ id: "1", attachments: { media_keys: ["3_501"] } }] } }, 1, "posted"],
  ["next to another image", { status: 200, body: { meta: { result_count: 1 }, data: [{ id: "1", attachments: { media_keys: ["3_9"] } }] } }, 1, "in_doubt"],
  ["not readable", errorOf(403), 1, "in_doubt"],
]) {
  const s = mk([pic("a")], { script: { [POSTS]: [timeoutError()], [TIMELINE]: [answer] } });
  await s.q.storeImage("pic", PNG);
  await s.q.tick();
  ok(s.record("a")?.state === "in_doubt" && s.record("a").media === "501", `${name}: a post that timed out is in doubt, with its media id`);
  s.set(T0 + 5 * MIN); await s.q.tick();
  for (const m of [12, 20, 30, 75]) { s.set(T0 + m * MIN); await s.q.tick(); }
  ok(s.posts().length === posts && s.record("a").state === state && s.x.at(TIMELINE).length === 1, `${name}: ${posts === 2 ? "retried once" : "never sent again"}, recorded ${state}`);
  ok(s.q.alarmStatus().status === (state === "posted" ? "ok" : "in_doubt"), `${name}: the word reads ${state === "posted" ? "ok" : "in_doubt"}`);
}
ok(await findPostWithMedia("5", T0, { creds: { ...CREDS, accessToken: "odd" }, fetchImpl: () => { throw new Error("asked"); } }) === "unknown", "a token that names no account reads unknown");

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
  ok(await st("pic", Buffer.concat([PNG, Buffer.alloc(MAX_IMAGE_BYTES)])) === 413 && await st("pic", Buffer.alloc(0)) === 400 && await st("../x", PNG) === 400 && await st("__proto__", PNG) === 400, "an oversized file, an empty one and a malformed id are refused");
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
    const big = Buffer.concat([PNG, Buffer.alloc(4_500_000, 1)]);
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
