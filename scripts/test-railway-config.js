#!/usr/bin/env node
// The Railway service settings kept in the repo (railway/*.json, Railway's
// config-as-code schema): the facilitator and the worker, each mirroring the
// service's live settings (builder, Dockerfile, watch paths, health check,
// restart policy, sleep, region and replicas). A file takes effect only once
// the service's config-file path names it in Railway. This suite pins what the
// files say against the repo they build from, so a renamed Dockerfile, a moved
// health route or a facilitator file outside the watch paths fails here:
//   - each file parses, names the schema and only keys the schema knows here;
//   - its Dockerfile exists, and the health path is a route the image's server
//     answers;
//   - every path the facilitator image copies is inside its watch patterns, so
//     a change to one redeploys it (and only those paths do);
//   - no file carries variables or anything shaped like a secret (settings
//     and secrets live in Railway, never in the repo);
//   - no railway.json or railway.toml sits at the root, where it would apply
//     to the main service, whose build is not codified yet.
// Offline.
import "./lib/offline-stores.js"; // a stats store of its own (scripts/test-stats-store-hygiene.js)
import { readFileSync, existsSync, readdirSync } from "node:fs";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.log(`FAIL - ${m}`); } };
const root = new URL("..", import.meta.url);
const read = (p) => readFileSync(new URL(p, root), "utf8");

const SERVICES = {
  "facilitator.json": { dockerfile: "Dockerfile.facilitator", server: "facilitator/index.js", healthTimeout: 60, watch: ["facilitator/**", "Dockerfile.facilitator"], restartRetries: 5, sleep: undefined },
  "worker.json": { dockerfile: "Dockerfile.worker", server: "worker/server.js", healthTimeout: 90, watch: undefined, restartRetries: undefined, sleep: true },
};
const BUILD_KEYS = new Set(["builder", "dockerfilePath", "watchPatterns"]);
const DEPLOY_KEYS = new Set(["healthcheckPath", "healthcheckTimeout", "restartPolicyType", "restartPolicyMaxRetries", "sleepApplication", "multiRegionConfig"]);

const files = readdirSync(new URL("railway/", root)).filter((f) => f.endsWith(".json")).sort();
ok(JSON.stringify(files) === JSON.stringify(Object.keys(SERVICES).sort()), `railway/ holds one file per codified service (${files.join(", ")})`);

// A glob of Railway's watch patterns, read the way it matches them: ** any
// path, * one segment.
const globRe = (g) => new RegExp(`^${g.split("**").map((p) => p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);
const watched = (patterns, path) => patterns.some((g) => globRe(g).test(path));

for (const [file, want] of Object.entries(SERVICES)) {
  let cfg = null;
  try { cfg = JSON.parse(read(`railway/${file}`)); } catch (e) { ok(false, `${file} parses (${e.message})`); continue; }
  ok(cfg.$schema === "https://railway.com/railway.schema.json", `${file} names Railway's schema`);
  ok(Object.keys(cfg).every((k) => ["$schema", "build", "deploy"].includes(k)) && Object.keys(cfg.build || {}).every((k) => BUILD_KEYS.has(k)) && Object.keys(cfg.deploy || {}).every((k) => DEPLOY_KEYS.has(k)), `${file} holds only the build and deploy settings this suite pins (${Object.keys(cfg.build || {}).concat(Object.keys(cfg.deploy || {})).join(", ")})`);
  ok(cfg.build?.builder === "DOCKERFILE" && cfg.build.dockerfilePath === want.dockerfile && existsSync(new URL(want.dockerfile, root)), `${file} builds ${want.dockerfile}, which exists`);
  const path = cfg.deploy?.healthcheckPath;
  const src = read(want.server);
  ok(path === "/health" && src.includes(`app.get("${path}"`), `${file}'s health check ${path} is a route ${want.server} answers`);
  ok(cfg.deploy?.healthcheckTimeout === want.healthTimeout, `${file}'s health check waits ${cfg.deploy?.healthcheckTimeout} s (live: ${want.healthTimeout})`);
  ok(cfg.deploy?.restartPolicyMaxRetries === want.restartRetries && (want.restartRetries === undefined ? cfg.deploy?.restartPolicyType === undefined : cfg.deploy?.restartPolicyType === "ON_FAILURE"), `${file}'s restart policy matches the live one (${cfg.deploy?.restartPolicyType ?? "default"}, ${cfg.deploy?.restartPolicyMaxRetries ?? "-"})`);
  ok(cfg.deploy?.sleepApplication === want.sleep, `${file}'s sleep setting matches the live one (${cfg.deploy?.sleepApplication ?? "off"})`);
  ok(JSON.stringify(cfg.deploy?.multiRegionConfig) === JSON.stringify({ "us-west2": { numReplicas: 1 } }), `${file} runs one replica in us-west2`);
  ok(JSON.stringify(cfg.build?.watchPatterns) === JSON.stringify(want.watch), `${file}'s watch paths match the live ones (${JSON.stringify(cfg.build?.watchPatterns ?? null)})`);
  const text = read(`railway/${file}`);
  ok(!/variables|secret|token|password|api[_-]?key|BEGIN [A-Z ]*PRIVATE KEY|0x[0-9a-fA-F]{40,}|postgres(ql)?:\/\/|redis:\/\//i.test(text), `${file} carries no variable or secret`);
}

// Every path the facilitator image copies redeploys it, and nothing outside
// its own directory and Dockerfile does.
{
  const cfg = JSON.parse(read("railway/facilitator.json"));
  const df = read("Dockerfile.facilitator");
  const sources = [...df.matchAll(/^COPY\s+(?!--from)([^\n]+)$/gm)].flatMap((m) => m[1].trim().split(/\s+/).slice(0, -1));
  const missing = sources.filter((s) => !watched(cfg.build.watchPatterns, s));
  ok(sources.length >= 3 && missing.length === 0, `every file Dockerfile.facilitator copies is watched (${sources.length} paths; outside: ${missing.join(", ") || "none"})`);
  ok(watched(cfg.build.watchPatterns, "Dockerfile.facilitator") && !watched(cfg.build.watchPatterns, "src/server.js") && !watched(cfg.build.watchPatterns, "package.json"), "control: the facilitator's own Dockerfile is watched; the main server's files are not");
}
ok(!existsSync(new URL("railway.json", root)) && !existsSync(new URL("railway.toml", root)), "no root railway.json or railway.toml (it would apply to the main service, which is not codified)");

console.log(`\ntest-railway-config: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
