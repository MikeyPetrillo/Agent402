// Every GET tool page that offers the free tier publishes a proof-of-work
// snippet: fetch a challenge, solve it, send the tool request with
// X-Pow-Solution. The snippet's request used to be `${path}` with no query
// string, so the documented input never reached the tool: a tool with a
// required field (qr, timezone-convert, date-format, seller-trust, mime,
// country-info ...) answered 400, and the gate had already spent the token.
//
// This boots the paid-mode server (paywall and PoW gate on, as
// test-pow-solve-roundtrip.js does), reads each GET PoW tool's own page,
// extracts the URL its snippet fetches, solves a real challenge and sends
// exactly that request. Every one must answer 200.
//
//   node scripts/test-tool-page-pow-snippet.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { bootServer } from "./lib/boot-server.js";

let pass = 0;
let proc = null;
const fail = (m) => { console.error("FAIL:", m); if (proc) proc.kill("SIGKILL"); process.exit(1); };
const ok = (c, m) => { if (c) { pass++; if (process.env.VERBOSE) console.log(`ok - ${m}`); } else fail(m); };
const decode = (s) => String(s).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&");

function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) { bits += 8; continue; }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}
function solve(challenge, difficulty) {
  for (let n = 0; n < 5_000_000; n++) {
    if (leadingZeroBits(createHash("sha256").update(challenge + ":" + n).digest()) >= difficulty) return n;
  }
  throw new Error("solver gave up");
}

// The origin the server is told it is served at (BASE_URL): a page's snippet
// names it. Each published request is sent, path and query unchanged, to the
// port the server bound.
const SITE = "http://pow-snippet.test";
const scratch = mkdtempSync(join(tmpdir(), "a402-pow-snippet-"));
try {
  // Port 0, read back: the port is the one the server bound (scripts/lib/boot-server.js).
  const srv = await bootServer({ stores: "pow-snippet", env: {
    WALLET_ADDRESS: "0x000000000000000000000000000000000000dEaD",
    NETWORK: "base",
    FACILITATOR_URL: "https://facilitator.payai.network",
    X402_SYNC_ON_START: "false",
    X402_INDEX_CRAWL: "off",
    X402_ECONOMY_DB: join(scratch, "economy.db"),
    POW_DIFFICULTY: "8",
    BASE_URL: SITE,
    FREE_MODE: "",
    AGENT402_MCP_MAX_PER_MIN: "999999",
  } });
  proc = srv.child;
  const BASE = srv.url;
  if (process.env.VERBOSE) console.log(srv.log());
  ok(srv.port > 0, "paid-mode server booted");

  const pow = await (await fetch(`${BASE}/api/pow`)).json();
  const powSlugs = new Set(pow.eligibleTools || []);
  ok(powSlugs.size > 50, `PoW-eligible slug list read (${powSlugs.size})`);
  const pricing = await (await fetch(`${BASE}/api/pricing`)).json();
  const list = (pricing.endpoints || pricing.tools || []).filter((t) => t.slug && t.method === "GET" && powSlugs.has(t.slug));
  ok(list.length >= 10, `GET PoW tools found (${list.length})`);

  const withQuery = [];
  for (const t of list) {
    const html = await (await fetch(`${BASE}/tools/${t.slug}`)).text();
    const m = html.match(/await fetch\(&quot;([^&]*(?:&amp;[^&]*)*?)&quot;, \{ method: &quot;GET&quot;, headers: \{ &quot;X-Pow-Solution&quot;/);
    ok(!!m, `/tools/${t.slug}: page carries a GET proof-of-work snippet`);
    const url = decode(m[1]);
    ok(url.startsWith(`${SITE}${t.path}`), `/tools/${t.slug}: snippet targets the tool path (${url})`);
    if (url.includes("?")) withQuery.push(t.slug);

    const c = await (await fetch(`${BASE}/api/pow/challenge?slug=${encodeURIComponent(t.slug)}`)).json();
    const n = solve(c.challenge, c.difficulty);
    const r = await fetch(BASE + url.slice(SITE.length), { method: "GET", headers: { "X-Pow-Solution": c.token + ":" + n } });
    const body = await r.text();
    ok(r.status === 200, `/tools/${t.slug}: the published snippet request answers 200 (got ${r.status}: ${body.slice(0, 160)})`);
  }
  // The tools named when the defect was found all take required input.
  for (const slug of ["qr", "timezone-convert", "date-format", "seller-trust", "mime", "country-info"]) {
    if (list.some((t) => t.slug === slug)) ok(withQuery.includes(slug), `/tools/${slug}: snippet sends the documented input as a query string`);
  }

  // The quickstart's proof-of-work block is a command a reader can paste and
  // run as printed: it is run here unchanged but for the host (the page
  // names the public site), and it prints 200 and the tool's answer.
  {
    const { spawnSync } = await import("node:child_process");
    const page = await (await fetch(`${BASE}/quickstart`)).text();
    const block = (page.match(/<code id="qs-pow-run">([\s\S]*?)<\/code>/) || [])[1];
    ok(!!block, "/quickstart carries the runnable proof-of-work command");
    const command = decode(block || "");
    ok(!/hand|your own solver|Find an integer nonce so/.test(command) && /^node -e '/m.test(command), "the block is a node command, not an instruction to write a solver");
    const m = command.match(/node -e '([\s\S]*)'\s*$/);
    ok(!!m && !m[1].includes("'"), "the command is one single-quoted argument with no quote inside it");
    const PUBLIC = "https://agent402.tools";
    ok((m?.[1].match(new RegExp(PUBLIC.replace(/\./g, "\\."), "g")) || []).length === 2, "the command names the public site for the challenge and the call");
    const run = spawnSync(process.execPath, ["-e", (m?.[1] || "").split(PUBLIC).join(BASE)], { encoding: "utf8", timeout: 60_000 });
    const out = String(run.stdout || "").trim();
    ok(run.status === 0 && out.startsWith("200 ") && out.includes("b94d27b9934d3e08a52e52d7da7dabfac484efe37a5380ee9088f7ace2efcde9"), `the quickstart command, run as printed, answers 200 with the sha256 of its input (${out.slice(0, 120)}${run.stderr ? ` / ${String(run.stderr).slice(0, 200)}` : ""})`);
  }

  console.log(`\n${pass} passed (${list.length} GET proof-of-work snippets sent)`);
  proc.kill("SIGKILL");
  process.exit(0);
} catch (e) {
  fail(e.stack || e.message);
}
