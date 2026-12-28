#!/usr/bin/env node
// The newsletter on the state database with two servers at once (a deploy's
// overlap): one signup is stored once and mailed once, one issue reaches each
// reader once whichever server sends it, an unsubscribe on one is seen by the
// other, and an erased address stays gone. Needs a Postgres (required under CI).
import "./lib/own-stats.js"; // a stats store of this suite's own (see the file)
import { mkdtempSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { requireTestPg } from "./lib/test-pg.js";
const { schema } = requireTestPg({ label: "test-newsletter-pg" });
const sdb = await import("../src/state-db.js");
const { createNewsletter } = await import("../src/newsletter.js");

let pass = 0, failed = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { failed++; console.error(`FAIL - ${m}`); } };
const DIR = mkdtempSync(join(tmpdir(), "a402-newsletter-pg-"));
const mail = [], logs = [];
const make = (n) => createNewsletter({ dir: join(DIR, n), secret: "pg-secret", baseUrl: "https://site.test", on: () => true, log: (m) => logs.push(m), dailyMax: () => 1000, confirmMax: () => 100_000, gapMs: 1, send: async (m) => { mail.push(m); return { ok: true, status: 200, code: null }; } });
const idk = (u) => { const p = new URL(u).searchParams; return [p.get("id"), p.get("k")]; };
const confirmUrl = (m) => /https:\S+/.exec(m.text)[0];
try {
  const a = make("a"), b = make("b");
  await Promise.all([a.signup({ email: "one@example.com" }), b.signup({ email: "one@example.com" })]); await a.idle(); await b.idle();
  ok(mail.length === 1, `two servers, one address, one confirm email (${mail.length})`);
  ok((await b.confirm(...idk(confirmUrl(mail[0])))).ok, "a link from either server confirms on the other");
  for (let i = 0; i < 24; i++) { await a.signup({ email: `r${i}@example.com` }); await a.idle(); await b.confirm(...idk(confirmUrl(mail.at(-1)))); }
  const gone = mail.find((m) => m.to === "r3@example.com"), id = idk(confirmUrl(gone))[0];
  ok((await b.unsubscribe(...idk(b.unsubscribeLink("r3@example.com")))).ok && (await a.stats()).active === 24, "an unsubscribe on one is read by the other");
  mail.length = 0;
  const d = await a.saveDraft({ subject: "S", body: "B" });
  await Promise.all([a.approve(d.id, d.code), b.approve(d.id, d.code)]); await a.idle(); await b.idle();
  await Promise.all([a.tick(), b.tick()]);
  const v = (await b.stats()).issues[0];
  ok(v.status === "sent" && v.sent === 24 && mail.length === 24 && new Set(mail.map((m) => m.to)).size === 24 && !mail.some((m) => m.to === "r3@example.com"), `approved twice on two servers, each reader got one (${mail.length}, ${v.status})`);
  const e = spawnSync(process.execPath, ["scripts/erase-subject.js", "r5@example.com"], { env: process.env, encoding: "utf8" });
  ok(e.status === 0 && /newsletter\.json: 1 signup\(s\) deleted/.test(e.stdout), "an erase request deletes the signup");
  await a.signup({ email: "later@example.com" }); await a.idle();
  ok(!JSON.stringify((await sdb.documents.get("newsletter.json")).body).includes("r5@example.com"), "...and a later write does not bring it back");
  ok(!logs.join("\n").includes("example.com"), "no address in any log line");
} finally {
  await sdb.__dropStateSchema().catch(() => {}); await sdb.closeStateDb().catch(() => {});
  rmSync(DIR, { recursive: true, force: true });
}
console.log(`\ntest-newsletter-pg: ${pass} passed, ${failed} failed (schema ${schema})`);
process.exit(failed ? 1 : 0);
