#!/usr/bin/env node
// The Lightning wallet's SDK and seed live in the wallet service only
// (services/lightning-wallet), never in the main server or its image:
//
//   node scripts/test-lightning-wallet-isolation.js [root]
//
//   - the root package.json and package-lock.json list no wallet SDK package;
//   - no file under src/ (the main server) imports the SDK or reads the
//     wallet's seed for a wallet (only the `test-fake:` test wallet);
//   - the main image's build context leaves services/lightning-wallet out
//     (.dockerignore), and the main Dockerfile copies nothing of it by name;
//   - the service pins the SDK exactly in its package.json, its lockfile
//     resolves that same version, and its Dockerfile installs from the
//     lockfile and copies only the service's runtime files.
// [root] reads another tree (the mutation check reads a copy).
import "./lib/offline-stores.js";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(process.argv[2] || join(dirname(fileURLToPath(import.meta.url)), ".."));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const read = (p) => readFileSync(join(ROOT, p), "utf8");
const SDK_SCOPE = "@buildonspark/";
const SDK = "@buildonspark/spark-sdk";

// ---- The main server's manifest and lockfile.
const pkg = JSON.parse(read("package.json"));
const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies });
ok(deps.length > 10 && !deps.some((d) => d.startsWith(SDK_SCOPE)), "the root package.json lists no wallet SDK package");
const lock = JSON.parse(read("package-lock.json"));
const lockPkgs = Object.keys(lock.packages || {});
ok(lockPkgs.length > 100 && !lockPkgs.some((k) => k.includes(`node_modules/${SDK_SCOPE}`)), "the root package-lock.json resolves no wallet SDK package");

// ---- The main server's code.
const walk = (d) => readdirSync(join(ROOT, d), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : /\.(m?js|cjs)$/.test(e.name) ? [join(d, e.name)] : []));
const srcFiles = walk("src");
const sdkRefs = srcFiles.filter((f) => { const t = read(f); return t.includes("spark-sdk") || /\["@buildonspark"/.test(t) || t.includes("SparkWallet"); });
ok(srcFiles.length > 100 && sdkRefs.length === 0, `no file under src/ names or imports the wallet SDK${sdkRefs.length ? `: ${sdkRefs.join(", ")}` : ""}`);
const wallet = read("src/lightning-wallet.js");
ok(/createRemoteLightningWallet/.test(wallet) && !/mnemonicOrSeed/.test(wallet), "the main server's wallet is the remote service (or the test wallet); it opens no wallet from a seed");

// ---- The main image.
const ignore = read(".dockerignore").split("\n").map((l) => l.trim());
ok(ignore.includes("services/lightning-wallet"), ".dockerignore leaves services/lightning-wallet out of the main image's context");
const mainDf = read("Dockerfile");
ok(!/lightning-wallet|spark-sdk|buildonspark/.test(mainDf), "the main Dockerfile copies nothing of the wallet service");

// ---- The service.
const sp = JSON.parse(read("services/lightning-wallet/package.json"));
const pinned = sp.dependencies?.[SDK];
ok(/^\d+\.\d+\.\d+$/.test(String(pinned)), `the service pins the SDK exactly (${pinned})`);
const sl = JSON.parse(read("services/lightning-wallet/package-lock.json"));
ok(sl.packages?.[""]?.dependencies?.[SDK] === pinned && sl.packages?.[`node_modules/${SDK}`]?.version === pinned, "the service's lockfile resolves the pinned version");
const sdf = read("services/lightning-wallet/Dockerfile");
ok(/npm ci --omit=dev/.test(sdf) && /COPY package\.json package-lock\.json/.test(sdf) && /^USER node$/m.test(sdf), "the service image installs from its lockfile and runs as node");
const copied = [...sdf.matchAll(/^COPY (?!package)(.+) \.\/$/gm)].flatMap((m) => m[1].split(/\s+/));
ok(copied.length > 0 && copied.every((f) => ["server.js", "app.js", "auth.js", "spark-adapter.js"].includes(f)), `the service image copies only its runtime files (${copied.join(", ")})`);
const sdi = read("services/lightning-wallet/.dockerignore");
ok(/^node_modules$/m.test(sdi) && /^\.env$/m.test(sdi), "the service's build context leaves out node_modules and env files");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
