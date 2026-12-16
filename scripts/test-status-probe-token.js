// The probe-only credential (2026-08-30).
//
// Until this shipped, BOTH observers outside production - the GitHub heartbeat
// and the Cloudflare status Worker - carried AGENT402_OPERATOR_TOKEN purely so
// they could POST /api/status/probe. That token is the root credential: it also
// reaches /__operator/refunds/update (void a refund debt), /credits/disable
// (kill a customer's prepaid key), /well-known (publish a document at our own
// domain), /leads, /backup/run, /monitors/run, /alerts/run, /stats and
// /wishes. Two off-platform observers were holding a master key to use one door.
//
// STATUS_PROBE_TOKEN opens that one door. (Since 2026-09-28 it also gets the
// status Worker a low-difficulty challenge for one pure-CPU slug on the public
// PoW challenge route - an unlock of nothing but one internally-booked call,
// pinned separately in scripts/test-status-probe-pow.js; none of the operator
// surface below.) What this test has to prove is not
// that it works - that is the easy half - but that it does NOT work anywhere
// else, and that adding it broke nothing that used the operator token before.
// Boots the real server, because the value of the check is in the route wiring.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFile } from "node:fs/promises";
import { walk } from "./lib/shipped-files.js";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };

const OP = "operator-root-token-aaaaaaaaaaaaaaaa";
const PROBE = "status-probe-only-token-bbbbbbbbbbbb";
let srv = null, bootError = "";
try {
  srv = await bootServer({ stores: "status-probe-token", timeoutMs: 60_000, env: { FREE_MODE: "true", AGENT402_OPERATOR_TOKEN: OP, STATUS_PROBE_TOKEN: PROBE, X402_INDEX_CRAWL: "off" } });
} catch (e) { bootError = e.message; }
const base = srv?.url;
const done = (code) => { try { srv?.child.kill("SIGKILL"); } catch { /* */ } process.exit(code); };

const probeBody = JSON.stringify({ source: "test", ts: Date.now(), components: { api: { ok: true } } });
const postProbe = (token) =>
  fetch(`${base}/api/status/probe`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { "X-Operator-Token": token } : {}) },
    body: probeBody,
  });

(async () => {
  const up = Boolean(srv);
  ok(up, "server booted");
  if (!up) { console.error(bootError.slice(-800)); return done(1); }

  // 1. It opens the one door.
  const r1 = await postProbe(PROBE);
  ok(r1.status === 200, `probe token records an observation (got ${r1.status})`);

  // 2. Nothing breaks mid-rotation: the operator token still works here, which
  //    is what lets the two be swapped without an observer going dark.
  ok((await postProbe(OP)).status === 200, "operator token still records (rotation is not a cutover)");

  // 3. An unauthenticated or wrong credential is refused, exactly as before.
  ok((await postProbe(null)).status === 404, "no credential -> 404");
  ok((await postProbe("wrong-token-xxxxxxxxxxxxxxxxxxxxx")).status === 404, "wrong credential -> 404");
  // Same length as the real one: a length-only comparison would pass this.
  ok((await postProbe(PROBE.slice(0, -1) + "c")).status === 404, "near-miss of the same length -> 404");

  // 4. THE POINT. The probe token must open nothing else.
  //
  //    The route list is DERIVED FROM SOURCE, not typed here: a hand-written
  //    list silently stops covering the next operator endpoint somebody adds,
  //    which is exactly the drift this credential exists to prevent. The first
  //    draft of this test did type them, and eight of the fifteen turned out
  //    not to mount under FREE_MODE - so eight "refused (404)" lines were
  //    proving nothing at all. Hence the two-sided assertion below.
  const srcFiles = walk("src").filter((p) => p.endsWith(".js"));
  const routes = new Map(); // path -> "get" | "post"
  for (const f of srcFiles) {
    const text = await readFile(f, "utf8");
    for (const m of text.matchAll(/app\.(get|post)\("(\/__operator[a-zA-Z0-9/._-]*)"/g)) {
      if (!routes.has(m[2])) routes.set(m[2], m[1]);
    }
  }
  ok(routes.size >= 20, `found the operator routes in source (${routes.size})`);

  const hit = (path, method, token) =>
    fetch(`${base}${path}`, {
      method: method.toUpperCase(),
      headers: { "content-type": "application/json", "X-Operator-Token": token },
      redirect: "manual",
      ...(method === "post" ? { body: JSON.stringify({}) } : {}),
    });

  // The operator surface is rate-limited at 10 wrong credentials per minute per
  // IP, and a spent budget refuses even a CORRECT token (that is the design).
  // So a probe-token 404 is only evidence about the CREDENTIAL when the
  // operator token still works on the same route immediately afterwards -
  // otherwise the 404 came from the limiter and proves nothing. Check both
  // sides around every attempt, and stop counting once the budget is gone.
  // (The first draft did not, and read ten limiter refusals as ten passes.)
  let verified = 0;
  const leaked = [];
  const unmounted = [];
  for (const [path, method] of routes) {
    // /login and /logout are the unauthenticated session endpoints; they are
    // not token-gated at all, so they are not part of this claim.
    if (path === "/__operator/login" || path === "/__operator/logout") continue;
    if ((await hit(path, method, OP)).status === 404) { unmounted.push(path); continue; }
    const withProbe = await hit(path, method, PROBE);
    if ((await hit(path, method, OP)).status === 404) break; // budget gone; nothing after this is evidence
    verified++;
    if (withProbe.status !== 404) leaked.push(`${method.toUpperCase()} ${path} -> ${withProbe.status}`);
  }
  ok(leaked.length === 0, `the probe token opens no operator route (${verified} verified under clean conditions; leaks: ${leaked.join(", ") || "none"})`);
  // Guard against a vacuous pass: a green line above means nothing if nothing
  // was actually reachable to try.
  ok(verified >= 5, `enough operator routes verified to make that meaningful (${verified}; ${unmounted.length} not mounted under FREE_MODE)`);
  if (unmounted.length) console.log(`     (not mounted under FREE_MODE, so untested here: ${unmounted.join(" ")})`);

  // Those routes all share one gate, so the loop above is a check on the gate
  // rather than on each route. What has to hold for that to keep being true is
  // that the probe-only gate is wired to ONE route and no other - otherwise a
  // future endpoint could quietly accept it.
  const serverSrc = serverSource();
  const gateUses = [...serverSrc.matchAll(/statusProbeAuthed\(/g)].length;
  ok(gateUses === 3, `statusProbeAuthed is declared once and called from exactly two routes, the probe write and the selfcheck fresh read (found ${gateUses} occurrences)`);
  ok(/app\.get\("\/api\/selfcheck"[\s\S]{0,400}?isOperator: \(req\) => statusProbeAuthed\(req\)/.test(serverSrc), "the second is /api/selfcheck's fresh-run check, which only shortens its cache");
  ok(/const statusProbeGate = \(req, res, next\) => \(statusProbeAuthed\(req\)[\s\S]{0,300}?app\.post\("\/api\/status\/probe", statusProbeGate, express\.json\(/.test(serverSrc),
    "and the one caller is POST /api/status/probe, checked before its body is parsed");

  // 5. It must not authenticate an operator SESSION either - a login with it
  //    would hand over everything above through the cookie instead.
  const login = await fetch(`${base}/__operator/login`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: PROBE }),
  });
  ok(login.status === 401, `probe token cannot mint an operator session (got ${login.status})`);

  // 6. Source guard: the value is read in exactly one place. A second reader is
  //    how a narrow credential silently becomes a wide one.
  const readers = [];
  for (const f of srcFiles) {
    if (/process\.env\.STATUS_PROBE_TOKEN/.test(await readFile(f, "utf8"))) readers.push(f);
  }
  ok(readers.length === 1 && readers[0] === "src/server.js", `STATUS_PROBE_TOKEN is read in exactly one file (found: ${readers.join(", ") || "none"})`);

  console.log(`\n${pass} passed, ${fail} failed`);
  done(fail ? 1 : 0);
})().catch((e) => { console.error(e); done(1); });
