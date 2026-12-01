#!/usr/bin/env node
// The free-alert ROUTES on a booted server (the engine has its own test).
// Found 2026-08-28 by the first live signup: the confirmation page 500'd on
// prod ("esc is not defined") while the record activated - the engine test
// could not see it and the route test only covered the bad-link 400. Boots a
// FREE_MODE server with a known secret, plants a pending record in the same
// store the server reads, and drives confirm / unsubscribe / stop end to end.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { bootServer } from "./lib/boot-server.js";
import { createFreeAlerts, defaultStorePath } from "../src/free-alerts.js";
import { createFollowups } from "../src/followups.js";
import { createHmac } from "node:crypto";
import { waitUntil } from "./lib/wait-until.js";

let pass = 0; let proc = null;
const fail = (m) => { console.error("FAIL:", m); proc?.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else fail(m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SECRET = "alerts-routes-test-secret";
const STORE = defaultStorePath();
ok(!existsSync("/data") || STORE.startsWith("/data"), `store path is the server's own (${STORE})`);

// Plant a pending record with the engine (same store, same secret => same links).
const mail = [];
const fa = createFreeAlerts({ storePath: STORE, probes: { insider: async () => ({ ids: ["x"] }) }, validators: { insider: (t) => String(t).toUpperCase() }, sendEmail: async (m) => { mail.push(m); return true; }, secret: SECRET, baseUrl: "http://x.test", log: () => {} });
const email = `routes-${Date.now().toString(36)}@example.com`;
await fa.signup({ email, kind: "insider", target: "TSTX", source: "test" });
const id = Object.keys(fa._store().alerts).find((k) => fa._store().alerts[k].email === email);
ok(id && mail.length === 1, "pending record planted, confirmation captured");
const confirmK = fa.sign(id, "confirm"), unsubK = fa.sign(id, "unsubscribe");
// A follow-up sequence in the store the server reads at boot, for its stop link.
const fu = createFollowups({ sendEmail: async () => true, secret: SECRET, log: () => {} });
await fu.ready();
const fuId = `cs_routes_${Date.now().toString(36)}`;
fu.enqueue({ sessionId: fuId, email: `fu-${email}`, product: "p", kind: "k", label: "l", input: "i" });
await fu.flush();
const fuK = createHmac("sha256", SECRET).update(`stop:${fuId}`).digest("base64url").slice(0, 32);
const fuStopped = () => { try { return Boolean(JSON.parse(readFileSync(fu.stats().storePath, "utf8")).seqs?.[fuId]?.stopped); } catch { return false; } };

// Port 0, read back from the listening line (scripts/lib/boot-server.js). The
// caller's stores are kept: the record planted above is in the store the
// server reads.
const srv = await bootServer({ stores: false, env: { FREE_MODE: "true", POW_SECRET: SECRET, FREE_ALERTS_SECRET: "", MPP_SECRET_KEY: "", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", FREE_ALERTS: "off" } });
proc = srv.child;
const B = srv.url;
try {
  ok((await fetch(`${B}/health`)).ok, "server booted with the test secret");
  const forged = await fetch(`${B}/alerts/confirm?id=${id}&k=forged`);
  ok(forged.status === 400, `forged confirmation -> 400 (got ${forged.status})`);
  const conf = await fetch(`${B}/alerts/confirm?id=${id}&k=${confirmK}`);
  const confHtml = await conf.text();
  ok(conf.status === 200 && /Alert confirmed/.test(confHtml) && /TSTX/.test(confHtml) && /monitors\?product=insider-monitor/.test(confHtml), `the signed confirmation link renders the confirmed page with the monitor offer (got ${conf.status})`);
  const rec = JSON.parse(readFileSync(STORE, "utf8")).alerts[id];
  ok(rec.status === "active", "the record is active after the click");
  const again = await fetch(`${B}/alerts/confirm?id=${id}&k=${confirmK}`);
  ok(again.status === 200, "confirming twice is a 200, not an error");
  // A GET on the signed link (a mail scanner opening it) unsubscribes nothing:
  // it shows a button that POSTs.
  const look = await fetch(`${B}/alerts/unsubscribe?id=${id}&k=${unsubK}`);
  const lookHtml = await look.text();
  ok(look.status === 200 && /<form method="post" action="\/alerts\/unsubscribe\?id=[^"]+&amp;page=1">/.test(lookHtml) && /<button[^>]*type="submit"/.test(lookHtml), `the signed unsubscribe link shows a confirm button that POSTs (got ${look.status})`);
  await sleep(150);
  ok(JSON.parse(readFileSync(STORE, "utf8")).alerts[id].status === "active", "...and the GET unsubscribed nothing");
  const forgedLook = await fetch(`${B}/alerts/unsubscribe?id=${id}&k=forged`);
  ok(forgedLook.status === 400 && /did not work/.test(await forgedLook.text()), "a forged unsubscribe link is the 400 page");
  const unsub = await fetch(`${B}/alerts/unsubscribe?id=${id}&k=${unsubK}&page=1`, { method: "POST" });
  const unsubHtml = await unsub.text();
  ok(unsub.status === 200 && /Unsubscribed/.test(unsubHtml) && /TSTX/.test(unsubHtml), `the button's POST renders the unsubscribed page (got ${unsub.status})`);
  const rec2 = JSON.parse(readFileSync(STORE, "utf8")).alerts[id];
  ok(rec2.status === "unsubscribed" && rec2.email === null, "the record is unsubscribed and the address is dropped");
  const post = await fetch(`${B}/alerts/unsubscribe?id=${id}&k=${unsubK}`, { method: "POST" });
  ok(post.status === 200, "RFC 8058 one-click POST unsubscribe answers 200");
  const stopBad = await fetch(`${B}/followups/stop?id=cs_x&k=forged`);
  ok(stopBad.status === 400 && /did not work/.test(await stopBad.text()), "a forged follow-up stop link renders the 400 page (no 500)");
  // A GET on the signed stop link (a mail scanner opening it) changes nothing:
  // it shows a button that POSTs the stop.
  const fuGet = await fetch(`${B}/followups/stop?id=${fuId}&k=${fuK}`);
  const fuHtml = await fuGet.text();
  ok(fuGet.status === 200 && /<form method="post" action="\/followups\/stop\?id=[^"]+&amp;page=1">/.test(fuHtml) && /<button[^>]*type="submit"/.test(fuHtml), `the signed follow-up stop link shows a confirm button that POSTs (got ${fuGet.status})`);
  await sleep(150);
  ok(!fuStopped(), "...and the GET stopped nothing");
  const fuPost = await fetch(`${B}/followups/stop?id=${fuId}&k=${fuK}&page=1`, { method: "POST" });
  ok(fuPost.status === 200 && /No more follow-up emails/.test(await fuPost.text()), `the button's POST stops the follow-ups and shows the done page (got ${fuPost.status})`);
  await waitUntil(() => fuStopped(), { stepMs: 40 });
  ok(fuStopped(), "...and the sequence is stopped in the store inside the 60 s deadline");
  const fuOne = await fetch(`${B}/followups/stop?id=${fuId}&k=${fuK}`, { method: "POST" });
  ok(fuOne.status === 200 && (await fuOne.json()).ok === true, "the one-click POST (RFC 8058) still answers JSON");
  const hostile = await fetch(`${B}/alerts/confirm?id=__proto__&k=${confirmK}`);
  ok(hostile.status === 400, "a prototype-name id is refused");
  // The server's recall validator (shared with the card and wallet monitor
  // subscriptions) refuses a target shaped like a host name itself, before the
  // engine's own check: its refusal names the allowed characters.
  const host = await fetch(`${B}/api/alerts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: `host-${Date.now().toString(36)}@example.com`, kind: "recall", target: "Recall at www.example.org" }) });
  const hostBody = await host.json().catch(() => ({}));
  ok(host.status === 400 && /basic punctuation\), not a web address/.test(String(hostBody.error)), `the server's recall validator refuses a host-shaped target (got ${host.status} ${String(hostBody.error).slice(0, 90)})`);
  console.log(`\nPASS - ${pass} checks (alert routes end to end on a booted server)`);
  proc.kill("SIGKILL"); process.exit(0);
} catch (e) { fail(e?.stack || String(e)); }
