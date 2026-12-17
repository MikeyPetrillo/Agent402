// Form inbox webhooks (src/form-inbox-webhook.js, wired in src/form-inbox.js),
// offline. Every refusal has a control that is accepted beside it.
//
//   1. The URL: https only, no credentials, no fragment, a length bound; a
//      private address is refused at create (400, before anything is stored)
//      and a public one is kept; a documentation host is kept, never sent to.
//   2. The signature: the price webhooks' scheme, verified by their
//      verifySignature with the secret the create answer shows (and info
//      shows again to the key holder); the secret is never stored.
//   3. Delivery: the post is stored and answered first; the masked text never
//      leaves (the payload carries the mask and `removed`); a 2xx ends it.
//   4. Retries: no 2xx is retried by the sweep on RETRY_DELAYS_MS, then
//      dropped and counted; a 410 turns the webhook off; a deleted
//      submission is never sent; a taken-down inbox sends nothing; the
//      deletion-only sweep sends nothing.
//   5. Bounds: the queue keeps at most QUEUE_MAX; the in-flight cap defers;
//      the in-flight pool is shared out by owner, in posts and in the sweep.
//   6. The sender goes through the fetch guard (probePublicUrl, no redirect).
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync } from "node:fs";
import { waitUntil } from "./lib/wait-until.js";

const KEY = "5a".repeat(32);
const ENV = { FORM_INBOX: "on", FORM_INBOX_KEY: KEY };
process.env.FORM_INBOX = "on";
process.env.FORM_INBOX_KEY = KEY;
const fi = await import("../src/form-inbox.js");
const wh = await import("../src/form-inbox-webhook.js");
const { verifySignature } = await import("../src/price-webhooks.js");
const kit = await import("../src/tools/form-inbox-kit.js");

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const rejects = async (p) => { try { await p; return null; } catch (e) { return e; } };
const flush = () => new Promise((r) => setTimeout(r, 5));

const SPEC = {
  name: "Contact",
  fields: [{ name: "name", type: "text", required: true }, { name: "message", type: "text", maxLength: 2000 }],
  allowedOrigins: ["https://shop.test"],
};

// ---- 1. the URL ----
for (const bad of ["http://hooks.shop.test/x", "ftp://hooks.shop.test/x", "https://u:p@hooks.shop.test/x", "https://hooks.shop.test/x#frag", `https://hooks.shop.test/${"a".repeat(2100)}`, 42, "not a url"]) {
  ok((await rejects(Promise.resolve().then(() => fi.parseInboxSpec({ ...SPEC, webhookUrl: bad }))))?.statusCode === 400, `webhookUrl ${String(bad).slice(0, 40)} is refused 400`);
}
ok(fi.parseInboxSpec({ ...SPEC, webhookUrl: "https://hooks.shop.test/in" }).webhook?.url === "https://hooks.shop.test/in", "control: an https URL is kept");
ok(fi.parseInboxSpec(SPEC).webhook === null && fi.parseInboxSpec({ ...SPEC, webhookUrl: "" }).webhook === null, "control: no webhookUrl is no webhook");
ok(fi.parseInboxSpec({ ...SPEC, webhookUrl: "https://example.com/hook" }).webhook?.documentation === true, "a documentation host is marked as one");

let clock = Date.parse("2026-12-14T12:00:00Z");
const sends = [];
let answer = 200;
const checked = [];
const mk = (over = {}) => fi.createFormInboxes({
  store: fi.createMemoryStore(), env: ENV, now: () => clock, baseUrl: "https://agent402.test",
  ownerEmailOf: async () => "owner@shop.test", sendEmail: async () => true, log: () => {},
  checkWebhookUrl: async (url) => { checked.push(url); if (/internal/.test(url)) throw Object.assign(new Error("Host does not resolve or is not public"), { statusCode: 400 }); },
  sendWebhook: async (url, d) => { sends.push({ url, ...d }); return { status: typeof answer === "function" ? answer() : answer }; },
  ...over,
});

// ---- create ----
const svc = mk();
{
  const refused = await rejects(svc.create({ ...SPEC, webhookUrl: "https://internal.shop.test/in" }, { owner: "k1", ownerEmail: "owner@shop.test" }));
  ok(refused?.statusCode === 400 && (await svc._store.listInboxes()).length === 0, "a webhook URL the fetch guard refuses is a 400 and stores nothing");
}
const made = await svc.create({ ...SPEC, webhookUrl: "https://hooks.shop.test/in" }, { owner: "k1", ownerEmail: "owner@shop.test" });
await made.settle(true);
const id = made.answer.id;
const secret = made.answer.webhook?.secret;
ok(checked.includes("https://hooks.shop.test/in") && made.answer.webhook?.url === "https://hooks.shop.test/in" && /^a402whsec_[0-9a-f]{64}$/.test(secret || ""), "control: a public URL is checked and kept; the answer shows the secret once with the read key");
ok(made.answer.webhook.signature?.header === "X-Agent402-Signature" && made.answer.webhook.event === "form.submitted", "the answer names the signature header and the event");
ok(!JSON.stringify(await svc._store.getInbox(id)).includes(secret), "the secret is never stored (derived from the form inbox key)");
ok((await svc.info(id, made.answer.readKey)).webhook?.secret === secret, "the read key's holder reads the same secret again");
ok(svc.shown(await svc._store.getInbox(id)).webhook?.secret === undefined, "the inbox view without the key shows no secret");
{
  const doc = await svc.create({ ...SPEC, allowedOrigins: ["https://example.com"], webhookUrl: "https://example.com/hook" }, { owner: null, ownerEmail: null });
  ok(doc.answer.registered === false && doc.answer.webhook?.url === "https://example.com/hook" && !checked.includes("https://example.com/hook"), "the documentation example is answered with its webhook and nothing is checked or stored");
}

// ---- 3. delivery ----
{
  const card = "4111 1111 1111 1111";
  const out = await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.7", body: { name: "Ann", message: `my card ${card} thanks` } });
  ok(out.ok && out.stored && out.masked, "the post is stored and answered (masked)");
  await flush();
  ok(sends.length === 1 && sends[0].url === "https://hooks.shop.test/in", "the first attempt starts right after the post");
  const s = sends[0];
  const body = JSON.parse(s.body);
  ok(verifySignature(secret, s.headers["X-Agent402-Signature"], s.body, { now: clock }), "the signature verifies with the shown secret (the price webhooks' scheme)");
  ok(!verifySignature(secret, s.headers["X-Agent402-Signature"], s.body.replace("Ann", "Bob"), { now: clock }), "control: a changed body does not verify");
  ok(body.type === "form.submitted" && body.inbox === id && body.submission.fields.name === "Ann" && body.untrustedContent === true && s.headers["X-Agent402-Event"] === "form.submitted" && s.headers["X-Agent402-Delivery"] === body.deliveryId, "the payload carries the submission, the inbox and untrustedContent");
  ok(!s.body.includes("4111") && body.submission.fields.message.includes(fi.MASKS.card_number) && body.removed?.includes("card_number"), "the removed text never leaves: the payload carries the mask and the kinds removed");
  ok(!(await svc._store.getInbox(id)).hookQueue, "a 2xx ends the delivery (nothing left queued)");
}

// ---- 4. retries, 410, deletion, takedown ----
{
  sends.length = 0;
  answer = 500;
  await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.8", body: { name: "Bo" } });
  await flush();
  let rec = await svc._store.getInbox(id);
  ok(sends.length === 1 && rec.hookQueue?.length === 1 && rec.hookQueue[0].tries === 1 && rec.webhook.failing === true, "no 2xx: kept for a retry and the webhook reads failing");
  const s0 = await svc.sweep();
  ok(sends.length === 1 && s0.hookDeliveries === 0, "the sweep sends nothing before the retry's time");
  const deliveryIds = new Set([JSON.parse(sends[0].body).deliveryId]);
  for (let i = 0; i < wh.RETRY_DELAYS_MS.length; i++) {
    clock += wh.RETRY_DELAYS_MS[i] + 1000;
    await svc.sweep();
    deliveryIds.add(JSON.parse(sends[sends.length - 1].body).deliveryId);
  }
  rec = await svc._store.getInbox(id);
  ok(sends.length === 1 + wh.RETRY_DELAYS_MS.length && !rec.hookQueue && rec.webhook.dropped === 1, `retried ${wh.RETRY_DELAYS_MS.length} times by the sweep, then dropped and counted (${sends.length} sends)`);
  ok(deliveryIds.size === 1 && JSON.parse(sends[sends.length - 1].body).attempt === 1 + wh.RETRY_DELAYS_MS.length, "every attempt carries the same delivery id and its attempt number");
  ok((await svc.read(id, made.answer.readKey)).submissions.some((x) => x.fields.name === "Bo"), "control: a dropped delivery's submission stays in the inbox");

  sends.length = 0;
  answer = 200;
  await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.9", body: { name: "Cy" } });
  await flush();
  ok(sends.length === 1 && !(await svc._store.getInbox(id)).webhook.failing, "control: the next 2xx clears failing");

  // A deleted submission is never sent.
  answer = 503;
  sends.length = 0;
  await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.10", body: { name: "Di" } });
  await flush();
  const di = (await svc.read(id, made.answer.readKey)).submissions.find((x) => x.fields.name === "Di");
  await svc.deleteSubmission(id, made.answer.readKey, di.id);
  clock += wh.RETRY_DELAYS_MS[0] + 1000;
  await svc.sweep();
  ok(sends.length === 1 && !(await svc._store.getInbox(id)).hookQueue, "a submission deleted before its retry is never sent again, and leaves the queue");

  // The deletion-only sweep and a takedown send nothing.
  sends.length = 0;
  await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.11", body: { name: "Ed" } });
  await flush();
  clock += wh.RETRY_DELAYS_MS[0] + 1000;
  await svc.sweep({ deletionOnly: true });
  ok(sends.length === 1, "the deletion-only sweep sends no retry");
  await svc.operatorSet(id, { takedown: true, note: "test" });
  await svc.sweep();
  ok(sends.length === 1, "a taken-down inbox sends nothing");
  await svc.operatorSet(id, { takedown: false, note: "test" });
  await svc.sweep();
  ok(sends.length === 2, "control: lifted, the retry is sent");

  // A 410 turns the webhook off.
  answer = 410;
  clock += wh.RETRY_DELAYS_MS[1] + 1000;
  await svc.sweep();
  rec = await svc._store.getInbox(id);
  ok(rec.webhook.off && !rec.hookQueue && svc.shown(rec).webhook.status === "off", "a 410 turns the webhook off and clears its queue");
  sends.length = 0;
  await svc.post(id, { origin: "https://shop.test", ip: "198.51.100.12", body: { name: "Fy" } });
  await flush();
  ok(sends.length === 0 && (await svc.read(id, made.answer.readKey)).submissions.some((x) => x.fields.name === "Fy"), "off: posts are stored and nothing is sent");
}

// ---- documentation host on a real inbox: kept, never sent ----
{
  sends.length = 0;
  const d = await svc.create({ ...SPEC, webhookUrl: "https://example.com/hook" }, { owner: "k2", ownerEmail: "owner@shop.test" });
  await d.settle(true);
  await svc.post(d.answer.id, { origin: "https://shop.test", ip: "198.51.100.20", body: { name: "Gu" } });
  await flush();
  ok(sends.length === 0 && !(await svc._store.getInbox(d.answer.id)).hookQueue, "a documentation-host webhook is kept and never sent to");
}

// ---- no webhook: unchanged ----
{
  sends.length = 0;
  const n = await svc.create(SPEC, { owner: "k3", ownerEmail: "owner@shop.test" });
  await n.settle(true);
  await svc.post(n.answer.id, { origin: "https://shop.test", ip: "198.51.100.21", body: { name: "Hal" } });
  await flush();
  const rec = await svc._store.getInbox(n.answer.id);
  ok(sends.length === 0 && !rec.hookQueue && !rec.webhook && n.answer.webhook === null, "control: an inbox with no webhook sends nothing and stores no queue");
}

// ---- 5. bounds ----
{
  sends.length = 0;
  const busy = wh.createInflight(0);
  const b = mk({ hookInflight: busy, sendWebhook: async () => { throw new Error("must not send"); } });
  const m = await b.create({ ...SPEC, webhookUrl: "https://hooks.shop.test/b" }, { owner: "k4", ownerEmail: "owner@shop.test" });
  await m.settle(true);
  await b.post(m.answer.id, { origin: "https://shop.test", ip: "198.51.100.30", body: { name: "Iv" } });
  await flush();
  const rec = await b._store.getInbox(m.answer.id);
  ok(rec.hookQueue?.length === 1 && rec.hookQueue[0].tries === 0 && (await b.status()).counts.hookDeferred === 1, "past the in-flight cap a delivery waits for the sweep, its tries untouched");
  // The queue keeps at most QUEUE_MAX: fill it past the bound directly.
  rec.hookQueue = Array.from({ length: wh.QUEUE_MAX }, (_, i) => ({ sid: `zz${String(i).padStart(8, "0")}000000000000`, tries: 0, next: clock + 1e9 }));
  await b._store.putInbox(rec);
  await b.post(m.answer.id, { origin: "https://shop.test", ip: "198.51.100.31", body: { name: "Jo" } });
  const after = await b._store.getInbox(m.answer.id);
  ok(after.hookQueue.length === wh.QUEUE_MAX && after.webhook.dropped === 1, `the queue holds at most ${wh.QUEUE_MAX}; the oldest is dropped and counted`);
}

// ---- 5b. the in-flight pool is shared out by owner ----
{
  const hang = [];
  const reached = [];
  const slow = /slow/;
  const s = mk({ sendWebhook: async (url) => { reached.push(url); if (slow.test(url)) await new Promise((r) => hang.push(r)); return { status: slow.test(url) ? 500 : 200 }; } });
  const inbox = async (owner, host) => { const m = await s.create({ ...SPEC, webhookUrl: `https://${host}/in` }, { owner, ownerEmail: "owner@shop.test" }); await m.settle(true); return m.answer.id; };
  let n = 0;
  const postTo = (id) => s.post(id, { origin: "https://shop.test", ip: `198.51.${100 + (n >> 8)}.${++n & 255}`, body: { name: "Al" } });
  // One owner, six inboxes, every receiver hanging: twenty-four posts.
  const bad = [];
  for (let i = 0; i < 6; i++) bad.push(await inbox("k_slow", `slow${i}.shop.test`));
  for (let i = 0; i < 24; i++) { clock += 61_000; await postTo(bad[i % 6]); await flush(); }
  const held = reached.length;
  ok(held === wh.INFLIGHT_PER_OWNER && held < wh.INFLIGHT_MAX, `one owner's hanging receivers hold ${held} of the ${wh.INFLIGHT_MAX} places, whatever its inboxes`);
  const good = await inbox("k_good", "fast.shop.test");
  await postTo(good);
  await flush();
  ok(reached.filter((u) => /fast/.test(u)).length === 1, "another owner's delivery goes out while they hang");
  // The sweep: the slow owner's inboxes are due too, and the other owner's
  // retry is sent before any of them answers.
  const rec = await s._store.getInbox(good);
  rec.hookQueue = [{ sid: "zz00000001000000000001", tries: 0, next: clock }];
  await s._store.putInbox(rec);
  const gets = s._store.getSub;
  s._store.getSub = async (id, sid) => (sid === "zz00000001000000000001" ? { id: sid, at: clock, fields: { name: "Al" } } : gets.call(s._store, id, sid));
  clock += 60_000;
  const swept = s.sweep();
  await waitUntil(() => reached.filter((u) => /fast/.test(u)).length === 2, { deadlineMs: 5_000 }).catch(() => null);
  ok(reached.filter((u) => /fast/.test(u)).length === 2, "a sweep sends the other owner's retry while the slow owner's receivers hang");
  const free = setInterval(() => { while (hang.length) hang.pop()(); }, 1);
  await swept; clearInterval(free); while (hang.length) hang.pop()();
  // A burst to one honest owner past its share: what waited follows the first answers.
  const got = []; const open = [];
  const b = mk({ sendWebhook: async (_u, d) => { got.push(d.headers[wh.DELIVERY_HEADER]); if (got.length <= wh.INFLIGHT_PER_OWNER) await new Promise((r) => open.push(r)); return { status: 200 }; } });
  const m = await b.create({ ...SPEC, webhookUrl: "https://burst.shop.test/in" }, { owner: "k_burst", ownerEmail: "owner@shop.test" });
  await m.settle(true);
  for (let i = 0; i < 10; i++) { await b.post(m.answer.id, { origin: "https://shop.test", ip: `203.0.${100 + i}.7`, body: { name: "Al" } }); await flush(); }
  const first = got.length;
  for (const r of open) r();
  await waitUntil(() => new Set(got).size === 10, { deadlineMs: 5_000 }).catch(() => null);
  ok(first === wh.INFLIGHT_PER_OWNER && new Set(got).size === 10 && got.length === 10, `a burst of ten posts is delivered in full with no sweep, each once (${first} at once, ${got.length} sent)`);
  // Many owners: a newcomer's first attempt still finds a place past half the pool.
  const pool = wh.createInflight();
  let two = 0;
  for (const o of ["a", "b", "c"]) while (pool.take(o)) two++;
  ok(two <= wh.INFLIGHT_MAX / 2 + 1 && pool.take("d") && !pool.take("d"), `three busy owners leave half the pool to others' first attempts (${two} held)`);
  for (let i = 0; i < 20; i++) for (const o of ["a", "b", "c", "d"]) pool.give(o);
  ok(pool.count === 0 && pool.take("a"), "every place comes back once given, none twice");
}

// ---- 6. the sender and the catalog ----
{
  const src = readFileSync(new URL("../src/form-inbox-webhook.js", import.meta.url), "utf8");
  ok(/probePublicUrl\(url, \{ method: "POST"/.test(src) && /timeoutMs: DELIVERY_TIMEOUT_MS/.test(src), "the default sender is the fetch guard's probePublicUrl (no redirect followed) with a bounded attempt");
  const fiSrc = readFileSync(new URL("../src/form-inbox.js", import.meta.url), "utf8");
  ok(/checkWebhookUrl = \(url\) => assertPublicUrl\(url\)/.test(fiSrc), "the create-time check is the fetch guard's assertPublicUrl");
  const def = kit.FORM_INBOX_TOOLS_ALL[0];
  ok(def.discovery.inputSchema.properties.webhookUrl?.type === "string" && def.price === "$0.25", "the catalog entry takes webhookUrl at the inbox's own price");
}

// ---- 7. the legal copy names the webhook while inboxes hold data ----
{
  const copy = await import("../src/form-inbox-copy.js");
  ok(/webhook address/.test(copy.formInboxPrivacyItem(ENV)) && /webhook/.test(copy.formInboxDpaRecipient(ENV)) && /webhook/.test(copy.formInboxDpaSubject(ENV)), "/privacy and /dpa name the owner's webhook as a place submissions are sent");
  ok(copy.formInboxPrivacyItem({}) === "" && copy.formInboxDpaRecipient({}) === "", "control: off, no legal text names it");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
