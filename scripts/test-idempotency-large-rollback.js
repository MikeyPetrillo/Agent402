// A large answer kept for a replay never reaches a build without large
// answers as its body (src/idempotency-large.js), and a connector task result
// this tree stores still reads on that build (src/mcp-tasks.js, last section).
//
// Before: the reference to a large answer's file was kept under the answer's
// own key. The build before it (main, a rollback, or the old process in a
// deploy's overlap, all sharing the Redis store) serves any value under that
// key as the answer, so the same call sent there was answered 200
// X-Idempotent-Replay with the reference object as its body. The reference
// now has a key of its own.
//
// Here the base build's own replay middleware (the merge base with main, or
// the commit before HEAD on main, from git history; IDEM_ROLLBACK_BASE names
// another commit, IDEM_ROLLBACK_BASE_DIR an extracted tree) reads a store this
// tree wrote: a large answer takes its normal path (the handler runs), and a
// small one is still replayed by both builds (the control: both builds key
// the call alike). Needs the full-depth checkout; under CI a base that cannot
// be read fails. Offline: port 0, temp directories.
//
// A DURABLE COPY (src/idempotency-durable.js). This tree, with a bucket
// configured (scripts/lib/s3-stub.js), writes a reference that also carries
// `at` and `d`, a marker under a key of its own, and, for a kept answer it
// books as lost, the reference's stored form restated as charged. The base
// build shares the store in a deploy's overlap and after a rollback, so it
// reads all three here: it ignores the new fields and the marker and takes its
// normal path; and when IT still holds the file of an answer this tree booked
// as lost, its replay names the booked charge to its own onReplay, which is
// what voids the debt before the answer goes out (served and owed never both).
// The same for an answer the base build sent to a buyer who hung up half way
// and still holds: this tree books it as cut, and marks the reference first.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { waitUntil } from "./lib/wait-until.js";
import express from "express";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import { existsSync, mkdtempSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MODULE_TREE } from "./lib/tree-copy.js";
import { withLargeAnswers, LARGE_REF, LARGE_KEY_SUFFIX } from "../src/idempotency-large.js";
import { DURABLE_KEY_SUFFIX, DURABLE_MARK } from "../src/idempotency-durable.js";
import { createS3Stub } from "./lib/s3-stub.js";
import { createLocalIdempotencyStore } from "../src/idempotency-store.js";
import { createIdempotency } from "../src/idempotency.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`NOT OK - ${m}`); } };
setTimeout(() => { console.log("NOT OK - timed out"); process.exit(1); }, 120_000).unref();
const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return ""; } };
const gitOk = (...a) => { try { execFileSync("git", a, { cwd: ROOT, stdio: "ignore" }); return true; } catch { return false; } };

/** The build a deploy's overlap or a rollback would run beside this tree. */
function baseRef() {
  if (process.env.IDEM_ROLLBACK_BASE) return git("rev-parse", "--verify", "--quiet", "--end-of-options", `${process.env.IDEM_ROLLBACK_BASE}^{commit}`);
  const head = tryGit("rev-parse", "HEAD");
  if (!head) return null;
  for (const main of ["refs/remotes/origin/main", "refs/heads/main"]) {
    const m = tryGit("rev-parse", "--verify", "--quiet", main);
    if (!m) continue;
    // HEAD already on main (a push to main): the commit before it.
    if (gitOk("merge-base", "--is-ancestor", head, m)) return tryGit("rev-parse", "HEAD^1") || null;
    return tryGit("merge-base", head, m) || null;
  }
  return null;
}

/** The base build's module tree, extracted from git, beside this tree's packages. */
function baseTree() {
  if (process.env.IDEM_ROLLBACK_BASE_DIR) return process.env.IDEM_ROLLBACK_BASE_DIR;
  const ref = baseRef();
  if (!ref) return null;
  const dir = mkdtempSync(join(tmpdir(), "idem-rollback-base-"));
  const paths = MODULE_TREE.filter((p) => gitOk("cat-file", "-e", `${ref}:${p}`));
  execFileSync("sh", ["-c", `git archive "$0" -- "$@" | tar -x -C "${dir}"`, ref, ...paths], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"] });
  symlinkSync(realpathSync(join(ROOT, "node_modules")), join(dir, "node_modules"));
  console.log(`base ${ref.slice(0, 9)}`);
  return dir;
}

const dir = baseTree();
if (!dir || !existsSync(join(dir, "src", "idempotency.js"))) {
  ok(!process.env.CI, "a base build to read the store with (origin/main, main, IDEM_ROLLBACK_BASE or IDEM_ROLLBACK_BASE_DIR) is readable");
  if (!process.env.CI) console.log("SKIP - no base build readable outside CI (set IDEM_ROLLBACK_BASE)");
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

const base = await import(pathToFileURL(join(dir, "src", "idempotency.js")).href);
// The base build's own store: wrapped as that build wraps it (its own files,
// as another process's are: none of this tree's), or the store bare.
const baseLarge = existsSync(join(dir, "src", "idempotency-large.js")) ? await import(pathToFileURL(join(dir, "src", "idempotency-large.js")).href) : null;

const MiB = 1024 * 1024;
const BIG = { tag: "big", data: "b".repeat(3 * MiB) };
const SMALL = { tag: "small", data: "s".repeat(64) };
const sharedInner = createLocalIdempotencyStore(); // the Redis both builds read
const seenKeys = new Set(); // every key written to it
const shared = { ...sharedInner, set: (k, ...rest) => { seenKeys.add(k); return sharedInner.set(k, ...rest); } };
// This tree as production runs it with a bucket: every reference it writes carries the durable fields.
const bucket = createS3Stub();
bucket.install();
const fresh = withLargeAnswers(shared, { dir: join(mkdtempSync(join(tmpdir(), "idem-rollback-")), "w"), durable: bucket.cfg });
const old = baseLarge?.withLargeAnswers ? baseLarge.withLargeAnswers(shared, { dir: join(mkdtempSync(join(tmpdir(), "idem-rollback-old-")), "w") }) : shared;

const appOf = (createIdempotency, store, runs) => {
  const app = express();
  app.use(express.json());
  app.use(createIdempotency({ isCatalogRoute: (req) => req.path.startsWith("/api/"), freeMode: true, store }));
  app.post("/api/big", (req, res) => { runs.big++; res.json(BIG); });
  app.post("/api/small", (req, res) => { runs.small++; res.json(SMALL); });
  return app;
};
const listen = async (app) => { const s = app.listen(0, "127.0.0.1"); await new Promise((r) => s.once("listening", r)); return s; };
const newRuns = { big: 0, small: 0 }, oldRuns = { big: 0, small: 0 };
const sNew = await listen(appOf(createIdempotency, fresh, newRuns));
const sOld = await listen(appOf(base.createIdempotency, old, oldRuns));
const call = (server, path) => fetch(`http://127.0.0.1:${server.address().port}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer a402_ck_rollbackcheckkey00000000", "idempotency-key": `rollback-${path}` }, body: JSON.stringify({ q: 1 }) });
const settle = (cond) => waitUntil(cond, { deadlineMs: 10_000, stepMs: 20 });

try {
  // This tree keeps both answers.
  const b1 = await call(sNew, "/api/big"); await b1.json();
  await settle(() => fresh.largeAnswers().kept > 0);
  const s1 = await call(sNew, "/api/small"); await s1.json();
  await settle(() => shared.size() >= 2);
  ok(fresh.largeAnswers().kept === 1 && newRuns.big === 1 && newRuns.small === 1, "this tree ran each call once and kept the large answer by reference");
  await settle(() => fresh.largeAnswers().durable.put === 1);
  // The shapes under test are really in the store the base build reads.
  let ref = null, marker = null;
  for (const k of seenKeys) { const v = await shared.get(k); if (k.endsWith(LARGE_KEY_SUFFIX) && v?.[LARGE_REF]) ref = v[LARGE_REF]; if (k.endsWith(DURABLE_KEY_SUFFIX) && v?.[DURABLE_MARK] === 1) marker = v; }
  ok(ref && ref.d === 1 && Number(ref.at) > 0 && marker && typeof marker.k === "string" && bucket.objects.size === 1, "the store holds this tree's reference with `d` and `at`, and the marker of its durable copy (the shapes under test)");
  const b2 = await call(sNew, "/api/big"); const jb2 = await b2.json();
  ok(b2.headers.get("x-idempotent-replay") === "true" && jb2.data === BIG.data && newRuns.big === 1, "this tree replays its large answer whole");

  // The base build reads the same store.
  const o1 = await call(sOld, "/api/small"); const jo1 = await o1.json();
  ok(o1.status === 200 && o1.headers.get("x-idempotent-replay") === "true" && jo1.data === SMALL.data && oldRuns.small === 0, "control: the base build replays a small answer this tree kept (both builds key the call alike)");
  const o2 = await call(sOld, "/api/big"); const jo2 = await o2.json();
  ok(o2.status === 200 && !o2.headers.get("x-idempotent-replay") && oldRuns.big === 1, `the base build finds no answer for the large one and runs the call (replay header ${o2.headers.get("x-idempotent-replay")}, runs ${oldRuns.big})`);
  ok(jo2 && !Object.hasOwn(jo2, LARGE_REF) && !Object.hasOwn(jo2, DURABLE_MARK) && jo2.data === BIG.data, "and its body is the route's answer, never the reference or the marker");
} finally { sNew.close(); sOld.close(); fresh.stop(); old.stop?.(); }

// A kept answer this tree books as lost, beside a base build that still
// holds its file (a deploy's overlap), and a base build that holds nothing
// (a rollback). Charged calls: a credits key the gate settled.
if (!baseLarge?.withLargeAnswers || !existsSync(join(dir, "src", "idempotency-files.js"))) {
  ok(!process.env.CI, "the base build keeps large answers and notes (the overlap checks need both)");
  if (!process.env.CI) console.log("SKIP - the base build named has no large answers or notes: the overlap checks did not run");
} else {
  const store2inner = createLocalIdempotencyStore();
  const seenKeys2 = new Set(), noteKeys2 = new Map(); // every key written to it, and the last note under each
  const store2 = { ...store2inner, set: (k, b, ...rest) => { seenKeys2.add(k); if (String(k).endsWith(":taken")) noteKeys2.set(k, b); return store2inner.set(k, b, ...rest); } };
  const oldStore = baseLarge.withLargeAnswers(store2, { dir: join(mkdtempSync(join(tmpdir(), "idem-rollback-old2-")), "w") });
  const newStore = withLargeAnswers(store2, { dir: join(mkdtempSync(join(tmpdir(), "idem-rollback-new2-")), "w"), durable: bucket.cfg });
  const paidAppOf = (create, store, seen) => {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.creditsSettled = true; req.creditsKeyId = "key-1"; next(); });
    app.use(create({
      isCatalogRoute: (req) => req.path.startsWith("/api/"), freeMode: false, store,
      lostAnswer: { rowOf: (req) => ({ slug: "held", network: "credits", payer: "key-1", tx: `credits-lost:${req.path}`, wire: "credits", priceUsd: 0.25 }), book: async (row, o) => { seen.booked.push({ tx: row.tx, lost: o?.lost === true }); } },
      onReplay: async (req, { charged }) => { seen.replays.push(charged || null); },
    }));
    // "wide...": too large to leave in one write, so a client that hangs up after the first bytes cuts it short.
    app.post("/api/:name", (req, res) => { seen.runs++; res.json({ tag: req.params.name, data: "h".repeat((req.params.name.startsWith("wide") ? 24 : 2) * MiB) }); });
    return app;
  };
  const seenOld = { booked: [], replays: [], runs: 0 }, seenNew = { booked: [], replays: [], runs: 0 };
  const pOld = await listen(paidAppOf(base.createIdempotency, oldStore, seenOld));
  const pNew = await listen(paidAppOf(createIdempotency, newStore, seenNew));
  const read = async (server, path) => { const r = await call(server, path); const j = await r.json(); return { status: r.status, replay: r.headers.get("x-idempotent-replay"), j }; };
  try {
    // Overlap: the base build served and holds the file; the repeat reaches this tree.
    const h1 = await read(pOld, "/api/held");
    const c1 = await read(pOld, "/api/control");
    await settle(() => oldStore.largeAnswers().kept === 2);
    ok(h1.status === 200 && c1.status === 200 && seenOld.runs === 2, "the base build ran two charged calls and keeps both large answers on its own disk");
    const lost = await read(pNew, "/api/held");
    ok(lost.status === 409 && lost.j.error === "answer_not_kept" && lost.j.refundOwed === true && seenNew.runs === 0 && seenNew.booked.length === 1 && seenNew.booked[0].lost === true && seenNew.booked[0].tx === "credits-lost:/api/held", `this tree, with no file and no copy to read, books the answer as lost once (${lost.status}, ${seenNew.booked.length} booked)`);
    const again = await read(pNew, "/api/held");
    ok(again.status === 409 && again.j.refundOwed === true && seenNew.booked.length === 1, "and a second repeat here books nothing more");
    const served = await read(pOld, "/api/held");
    ok(served.status === 200 && served.replay === "true" && served.j.data.length === 2 * MiB && seenOld.runs === 2, "the base build, which still holds the file, serves the repeat");
    ok(seenOld.replays.at(-1)?.tx === "credits-lost:/api/held", `and its replay names the booked charge to its own onReplay, which voids the debt before the answer goes out (${JSON.stringify(seenOld.replays.at(-1))})`);
    const plain = await read(pOld, "/api/control");
    ok(plain.status === 200 && plain.replay === "true" && seenOld.replays.at(-1) === null, "control: an answer nobody booked is replayed by the base build with no charge named");
    // Overlap, an answer CUT SHORT on its way out: the base build sent it to a
    // buyer who hung up half way, kept it, and holds the file; the repeat
    // reaches this tree, which books the cut answer as owed. The base build's
    // note does not say the JSON was kept by reference, so this tree marks
    // the reference as charged where it finds one, and the base build's
    // replay then names that charge (served and owed never both).
    {
      const leave = async (server, path) => {
        const body = JSON.stringify({ q: 1 });
        const c = connect(server.address().port, "127.0.0.1");
        c.write(`POST ${path} HTTP/1.1\r\nHost: x\r\ncontent-type: application/json\r\nauthorization: Bearer a402_ck_rollbackcheckkey00000000\r\nidempotency-key: rollback-${path}\r\nContent-Length: ${body.length}\r\n\r\n${body}`);
        await new Promise((r) => c.once("data", r));
        c.destroy();
      };
      const kept0 = oldStore.largeAnswers().kept, booked0 = seenNew.booked.length, runs0 = seenOld.runs;
      await leave(pOld, "/api/widecut");
      await settle(() => oldStore.largeAnswers().kept === kept0 + 1);
      // The base build writes its note once the answer is in its store.
      await settle(async () => { const k = [...seenKeys2].find((x) => x.endsWith(":taken") && noteKeys2.get(x)?.cut === true); return Boolean(k); });
      const said = await read(pNew, "/api/widecut");
      ok(seenOld.runs === runs0 + 1 && said.status === 409 && said.j.error === "answer_not_kept" && said.j.refundOwed === true && seenNew.booked.length === booked0 + 1 && seenNew.booked.at(-1).lost === true && seenNew.booked.at(-1).tx === "credits-lost:/api/widecut", `this tree books the base build's cut answer, which that build still holds, as owed once and held for review (${said.status}, refundOwed ${said.j.refundOwed}, ${seenNew.booked.length - booked0} booked)`);
      const again = await read(pNew, "/api/widecut");
      ok(again.status === 409 && again.j.refundOwed === true && seenNew.booked.length === booked0 + 1, "and a second repeat here books nothing more");
      const r = await call(pOld, "/api/widecut");
      const bytes = (await r.arrayBuffer()).byteLength;
      ok(r.status === 200 && r.headers.get("x-idempotent-replay") === "true" && bytes > 24 * MiB && seenOld.runs === runs0 + 1, `the base build, which still holds the file, serves the repeat whole (${r.status}, ${bytes} bytes)`);
      ok(seenOld.replays.at(-1)?.tx === "credits-lost:/api/widecut", `and its replay names the booked charge to its own onReplay (${JSON.stringify(seenOld.replays.at(-1))})`);
    }
    // Rollback: this tree served, kept a copy and is gone; the base build holds nothing.
    const runsOld = seenOld.runs;
    const n1 = await read(pNew, "/api/fresh");
    await settle(() => newStore.largeAnswers().durable.put === 1);
    const rolled = await read(pOld, "/api/fresh");
    ok(n1.status === 200 && rolled.status === 409 && rolled.j.error === "answer_not_kept" && rolled.j.refundOwed === false && seenOld.runs === runsOld && seenOld.booked.length === 0, `after a rollback the base build tells the repeat of this tree's kept answer what it always did (409, nothing run, nothing booked: ${rolled.status})`);
  } finally { pOld.close(); pNew.close(); oldStore.stop?.(); newStore.stop(); }
}
bucket.restore();

// A connector task result this tree stores (src/mcp-tasks.js storedJsonResult,
// written by src/mcp-http.js storedTaskJsonResult) is read by the base build
// from the shared task store in a deploy's overlap or a rollback: its tasks/get
// answers the stored result as it is (detailedTask), and the client's MCP SDK
// parses it as a CallToolResult. Before: the stored text block carried only
// the marker, no `text`, and the SDK refused the whole result. Control: a
// block with no `text` is refused by the same schema, so the check can fail.
{
  const { CallToolResultSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const { storedTaskJsonResult } = await import("../src/mcp-http.js");
  const { detailedTask, STORED_TEXT_OF } = await import("../src/mcp-tasks.js");
  const baseTasks = await import(pathToFileURL(join(dir, "src", "mcp-tasks.js")).href);
  const at = new Date().toISOString();
  const recOf = (result) => ({ taskId: "t".repeat(48), status: "completed", slug: "pdf-to-markdown", createdAt: at, lastUpdatedAt: at, createdAtMs: Date.now(), ttlMs: 3_600_000, result });
  const shapes = [
    ["a listed tool's object answer", storedTaskJsonResult("pdf-to-markdown", { markdown: "# hi" }, true, null)],
    ["a listed tool's list answer", storedTaskJsonResult("pdf-to-markdown", [1, 2], true, null)],
    ["a catalog tool's answer", storedTaskJsonResult("uuid", { uuid: "x" }, false, null)],
  ];
  for (const [label, stored] of shapes) {
    ok(Object.hasOwn(stored.content[0], STORED_TEXT_OF), `${label}: this tree stores the text block by its marker (the shape under test)`);
    const oldView = baseTasks.detailedTask(recOf(stored));
    const parsed = CallToolResultSchema.safeParse(JSON.parse(JSON.stringify(oldView.result)));
    ok(parsed.success, `${label}: the base build's tasks/get answer parses as a CallToolResult (${parsed.success ? "ok" : JSON.stringify(parsed.error.issues[0]).slice(0, 160)})`);
    ok(JSON.stringify(oldView.result.structuredContent) === JSON.stringify(stored.structuredContent), `${label}: and carries the answer whole in its structuredContent`);
    const view = JSON.parse(JSON.stringify(detailedTask(recOf(stored)).result));
    ok(CallToolResultSchema.safeParse(view).success && view.content[0].text.length > 2 && !Object.hasOwn(view.content[0], STORED_TEXT_OF), `${label}: this tree's own tasks/get answers the text, without the marker`);
  }
  const bare = { ...shapes[0][1], content: [{ type: "text", [STORED_TEXT_OF]: "" }] };
  // Read as stored, never through the base build: a base that knows the marker writes the text back before it answers.
  ok(!CallToolResultSchema.safeParse(JSON.parse(JSON.stringify(bare))).success, "control: a stored block with no text is refused by the client's schema");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
