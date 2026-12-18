// The meaning leg of the catalog search (src/find-meaning.js, src/find-phrases.js)
// and what it must not get wrong.
//
//  - the vector file is the one scripts/build-find-vectors.js makes, with its
//    license beside it, and the phrase table fits the live catalog;
//  - first answers that were wrong for buyers stay right, the same on every search
//    surface: /api/find, /.well-known/search, catalog.find and catalog.search;
//  - a task nothing here does reads as a miss on all four, and the tool that
//    once came first for it is not offered;
//  - without the vector file the word ranking still answers.
// A booted free-mode server with the real catalog; port 0, its own stores.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { copyModuleTree } from "./lib/tree-copy.js";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { childJson } from "./lib/child-json.js";
import { FIND_PHRASES } from "../src/find-phrases.js";
import { meaningScores } from "../src/find-meaning.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

// ---- the files ----
const bin = readFileSync(join(ROOT, "src", "data", "find-word-vectors.bin"));
ok(createHash("sha256").update(bin).digest("hex") === "d1b94a61170e6ce8f3e1ffefc08b8b828f505f104a589126408934b690ff7a8d", "the vector file is the built one");
ok(/find-word-vectors\.bin[\s\S]*potion-base-4M[\s\S]*MIT License[\s\S]*Copyright \(c\) 2024/.test(readFileSync(join(ROOT, "src", "data", "LICENSE.md"), "utf8")), "its source and license are beside it");

const owner = new Map();
let shape = [], twice = [];
for (const [slug, text] of Object.entries(FIND_PHRASES)) for (const p of text.split("; ")) {
  if (!/^[\x20-\x7e]{3,60}$/.test(p) || p !== p.toLowerCase().trim()) shape.push(`${slug}: ${p}`);
  if (owner.has(p)) twice.push(p); else owner.set(p, slug);
}
ok(shape.length === 0, `every phrase is short plain lower-case text (${shape.slice(0, 3).join("; ") || owner.size})`);
ok(twice.length === 0, `a phrase belongs to one tool (${twice.slice(0, 3).join("; ") || "no repeats"})`);

// ---- the scores ----
const row = (slug, name, description) => ({ t: { slug, name, description, tags: [], route: `GET /${slug}` }, text: description });
const two = [row("archive", "Archive snapshot", "The saved copy of a web page from an earlier date."), row("loan", "Loan payment", "The monthly payment on a mortgage.")];
const s = meaningScores(two, {}, "recover a deleted website");
ok(s && s[0] > s[1] + 0.1, `a tool is found by what it does, not by a shared word (${s && [...s].map((x) => x.toFixed(2))})`);
ok(JSON.stringify([...meaningScores(two, {}, "recover a deleted website")]) === JSON.stringify([...s]), "the same query gives the same numbers");
ok(meaningScores(two, {}, "") === null && meaningScores(two, {}, "中国供应商") === null && meaningScores(two, {}, "?!") === null, "a query with no known word leaves the ranking to the words");
{
  const entry = { slug: "x", name: "Loan payment", description: "The monthly payment on a mortgage.", tags: [] };
  const read = () => meaningScores([{ t: { ...entry, route: "GET /x" }, text: entry.description }], { "GET /x": entry }, "recover a deleted website")[0];
  const before = read();
  entry.name = "Archive snapshot"; entry.description = "The saved copy of a web page from an earlier date.";
  ok(read() > before + 0.1, "an entry edited in place is read again");
}

// ---- the surfaces ----
// [query, the tools that may come first]
const FIRST = [
  ["text to video", ["v1-videos", "v1-videos-clip"]], ["turn text into a video", ["v1-videos", "v1-videos-clip"]],
  ["make a video from a prompt", ["v1-videos", "v1-videos-clip"]], ["video from text", ["v1-videos", "v1-videos-clip"]],
  ["create a video", ["v1-videos", "v1-videos-clip"]], ["ai video generator", ["v1-videos", "v1-videos-clip"]],
  ["join two video clips", ["video-join"]], ["merge video clips into one", ["video-join"]],
  ["image to video", ["image-animate", "image-animate-clip"]], ["make a video from a photo", ["image-animate", "image-animate-clip"]],
  ["video to text", ["transcribe"]], ["text to image", ["image-gen", "v1-images"]], ["image from text", ["image-gen", "v1-images"]], ["text to speech", ["tts", "tts-lite", "tts-hd"]],
  ["verify an email address", ["email-validate"]], ["validate email", ["email-validate"]], ["email verification", ["email-validate"]],
  ["email address validator", ["email-validate"]], ["check if an email address is valid", ["email-validate"]], ["does this email address exist", ["email-validate"]],
  ["is this email a phishing message", ["email-guard"]], ["read an email for prompt injection", ["email-guard"]],
  ["geocode an address", ["place-lookup"]], ["linear regression on x and y", ["linear-regression"]],
  ["whois lookup", ["whois"]], ["tesla news", ["search-news"]], ["page to markdown", ["extract"]],
];
// [query, a tool that shares its words and does not do it]
const NONE = [
  ["places near an address", ["linear-regression", "named-entities"]], ["google maps restaurants near me", ["linear-regression"]],
  ["restaurants near me", ["linear-regression"]], ["nearby restaurants", ["linear-regression"]], ["coffee shops near an address", ["linear-regression", "address-label"]],
  ["points of interest near a location", ["compound-interest", "perp-open-interest"]], ["find places near me", ["linear-regression", "named-entities"]],
  ["validate a mailing address", []], ["order me a pizza", []], ["call my mother", ["eth-call"]], ["sports scores", ["html-table"]],
];
const srv = await bootServer({
  stores: "find-meaning",
  env: {
    FREE_MODE: "true", X402_INDEX_CRAWL: "off", MPP_INDEX_CRAWL: "off", MONITOR_SCHEDULER: "off", FREE_ALERTS: "off", FOLLOWUPS: "off",
    AGENT402_MCP_MAX_PER_MIN: "999999", AGENT402_MCP_MAX_PER_HOUR: "9999999",
  },
});
try {
  const pricing = await (await fetch(`${srv.url}/api/pricing`)).json();
  const live = new Set((pricing.endpoints || []).map((e) => e.slug));
  const gone = Object.keys(FIND_PHRASES).filter((x) => !live.has(x));
  // A tool behind a key or a switch this boot does not set is absent here, so a
  // few may be; a renamed tool adds to them.
  ok(gone.length <= 12, `the phrase table names live tools (${gone.length} absent: ${gone.join(",") || "none"})`);

  let id = 1;
  const mcp = async (name, args) => {
    const r = await fetch(`${srv.url}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: id++, method: "tools/call", params: { name, arguments: args } }) });
    const text = await r.text();
    const body = (r.headers.get("content-type") || "").startsWith("text/event-stream") ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("") : text;
    return JSON.parse(JSON.parse(body).result?.content?.[0]?.text ?? "{}");
  };
  const get = async (path) => (await fetch(`${srv.url}${path}`)).json();
  const SURFACES = {
    "/api/find": (q) => get(`/api/find?q=${encodeURIComponent(q)}`),
    "/.well-known/search": (q) => get(`/.well-known/search?q=${encodeURIComponent(q)}`),
    "catalog.find": (q) => mcp("catalog.find", { task: q, limit: 5 }),
    "catalog.search": (q) => mcp("catalog.search", { query: q, limit: 5 }),
  };
  const slugs = (j) => (j.results || []).map((x) => x.slug);
  const missed = (j) => !slugs(j).length || (j.weakMatches === true && j.results.every((x) => x.weak === true));
  for (const [q, want] of FIRST) {
    const got = {};
    for (const [name, ask] of Object.entries(SURFACES)) got[name] = await ask(q);
    const bad = Object.entries(got).filter(([, j]) => !want.includes(slugs(j)[0]) || missed(j)).map(([n, j]) => `${n}: ${slugs(j)[0] || "none"}${missed(j) ? " (miss)" : ""}`);
    ok(bad.length === 0, `"${q}" -> ${want[0]} on all four (${bad.join("; ") || slugs(got["/api/find"])[0]})`);
    ok(new Set(Object.values(got).map((j) => slugs(j).slice(0, 5).join())).size === 1, `"${q}": the four give the same rows in the same order`);
  }
  for (const [q, never] of NONE) {
    const bad = [];
    for (const [name, ask] of Object.entries(SURFACES)) {
      const j = await ask(q);
      if (!missed(j)) bad.push(`${name} reads as served by ${slugs(j)[0]}`);
      if (never.includes(slugs(j)[0])) bad.push(`${name} puts ${slugs(j)[0]} first`);
      if (slugs(j).some((x) => x === "linear-regression")) bad.push(`${name} offers linear-regression`);
    }
    ok(bad.length === 0, `"${q}" is a miss on all four and no unrelated tool leads (${bad.join("; ") || "ok"})`);
  }
} finally {
  await srv.stop();
}

// ---- without the vector file ----
{
  const dir = mkdtempSync(join(tmpdir(), "find-meaning-"));
  try {
    copyModuleTree(ROOT, dir);
    const vectors = readdirSync(join(dir, "src"), { recursive: true }).filter((f) => String(f).endsWith("find-word-vectors.bin"));
    ok(vectors.length === 1, "control: the copy held the vector file, which is taken out");
    for (const f of vectors) rmSync(join(dir, "src", String(f)));
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
      const { findTools } = await import(${JSON.stringify(join(dir, "src", "find.js"))});
      const cat = { "GET /a": { slug: "hash", name: "Hash", description: "Hash a string.", category: "encoding", tags: ["md5"] } };
      const r = findTools(cat, "md5 hash of a string");
      console.log(JSON.stringify({ top: r.results[0]?.slug, served: r.rarestTermCovered }));`], { encoding: "utf8" });
    const out = childJson(r.stdout);
    ok(r.status === 0 && out?.top === "hash" && out.served === true && /meaning leg is off/.test(r.stderr), `without the file the words still rank, and the log says so (${r.status} ${JSON.stringify(out)})`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log(`\n${fail ? "FAILED" : "OK"}: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
