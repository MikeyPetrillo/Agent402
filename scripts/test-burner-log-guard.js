// Burner-key log guard (audit R-02 / R-08). The concrete incident:
// scripts/agent-e2e.js printed the generated burner PRIVATE KEY on funding
// timeout, and that line landed in two PUBLIC GitHub Actions logs. This test
// locks the fix so it can never regress. Two layers:
//
//   1) BEHAVIORAL — force agent-e2e.js down its funding-timeout failure path
//      (FUND_WAIT_MINUTES=0 → loop skipped, no network, immediate no-funding
//      exit) with a known throwaway key on disk, capture stdout+stderr, and
//      assert the output carries ONLY the public address, never the key or any
//      key-shaped string. This is the exact path that leaked.
//   2) STATIC — scan scripts/ + src/ for a console.* that emits a raw key
//      variable's VALUE (interpolated `${pk}` or passed as an argument `, pk`),
//      as opposed to the many safe `if (!pk) console.error("no BURNER_KEY")`
//      label checks that only NAME the variable inside a string literal.
//
//   node scripts/test-burner-log-guard.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, statSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SELF = fileURLToPath(import.meta.url);
let passed = 0, failed = 0;
const ok = (cond, msg) => {
  if (cond) { passed++; console.log(`ok - ${msg}`); }
  else { failed++; console.error(`FAIL - ${msg}`); }
};

// Secret-shaped patterns: an EVM private key is 0x + 64 hex; a BIP-39 mnemonic
// is 12+ lowercase words in a row.
const EVM_PK = /0x[0-9a-fA-F]{64}\b/;
const MNEMONIC = /\b(?:[a-z]{3,}\s+){11,}[a-z]{3,}\b/;

// ---- 1) BEHAVIORAL: agent-e2e.js funding-timeout path ------------------------
{
  const dir = mkdtempSync(join(tmpdir(), "a402-burner-log-"));
  const keyFile = join(dir, "burner-key");
  const pk = generatePrivateKey();                     // throwaway, never funded
  const address = privateKeyToAccount(pk).address;
  writeFileSync(keyFile, pk, { mode: 0o600 });

  const run = spawnSync(process.execPath, [join(ROOT, "scripts", "agent-e2e.js")], {
    cwd: ROOT,
    env: { ...process.env, KEY_FILE: keyFile, FUND_WAIT_MINUTES: "0", MODE: "run" },
    encoding: "utf8",
    timeout: 60000,
  });
  const out = `${run.stdout || ""}\n${run.stderr || ""}`;

  ok(run.status === 1, `funding-timeout path exits 1 (got ${run.status})`);
  ok(out.includes(address), "output includes the public address (debuggable)");
  ok(!out.includes(pk), "output does NOT contain the private key value");
  ok(!EVM_PK.test(out), "output contains no EVM-private-key-shaped string");
  ok(!MNEMONIC.test(out), "output contains no mnemonic-shaped string");
}

// ---- 1b) BEHAVIORAL: the receipt log's daily job, on its signing step --------
// scripts/receipt-log-publish-job.js chain-sign reads the burner key from the
// environment. Run it with a throwaway key against a node address nothing
// listens on (no network is reached, nothing can be signed or sent) and
// assert that what it prints, on stdout, stderr and its step outputs, never
// carries the key.
{
  const dir = mkdtempSync(join(tmpdir(), "a402-burner-log-job-"));
  const pk = generatePrivateKey();                     // throwaway, never funded
  const address = privateKeyToAccount(pk).address;
  const day = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const root = "ab".repeat(32);
  mkdirSync(join(dir, "receipt-log", day.slice(0, 4)), { recursive: true });
  writeFileSync(join(dir, "receipt-log", day.slice(0, 4), `${day}.json`), `${JSON.stringify({ format: "agent402-receipt-log-entry/1", day, root, commitment: `agent402-receipt-log:v1:${day}:${root}` }, null, 2)}\n`);
  const outputs = join(dir, "outputs.txt");
  writeFileSync(outputs, "");
  const run = spawnSync(process.execPath, [join(ROOT, "scripts", "receipt-log-publish-job.js"), "chain-sign", "--dir", dir], {
    cwd: ROOT,
    env: { ...process.env, BURNER_KEY: pk, RECEIPT_LOG_RPC_URL: "http://127.0.0.1:1", GITHUB_OUTPUT: outputs },
    encoding: "utf8",
    timeout: 60000,
  });
  const out = `${run.stdout || ""}\n${run.stderr || ""}\n${readFileSync(outputs, "utf8")}`;
  ok(run.status === 0 || run.status === 1, `the receipt log job's signing step ends on its own with no node to reach (exit ${run.status})`);
  ok(!out.includes(pk) && !out.includes(pk.slice(2)) && !MNEMONIC.test(out), "the receipt log job's signing step prints no key on stdout, stderr or its step outputs");
  ok(!existsSync(join(dir, "receipt-log", day.slice(0, 4), `${day}.chain.json`)) && !out.includes(address.slice(2).toLowerCase() + pk.slice(2)), "with no node to reach it signs nothing and writes no record");
  const src = readFileSync(join(ROOT, "scripts", "receipt-log-publish-job.js"), "utf8");
  ok((src.match(/process\.env\.BURNER_KEY/g) || []).length === 1 && /runChainSign\(\{ dir, key: process\.env\.BURNER_KEY/.test(src) && !/console\.[a-z]+\([^)]*\b(pk|key)\b[^)]*\)/.test(src.replace(/"[^"]*"|`[^`]*`/g, '""')), "the job reads the burner key in one place, hands it only to the signing step, and passes it to no print call");
}

// ---- 2) STATIC: no console.* emits a raw key variable's value ----------------
{
  const KEY_VARS = ["pk", "privateKey", "PRIVATE_KEY", "mnemonic", "secretKey"];
  const offenders = [];
  const walk = (d) => {
    for (const name of readdirSync(d)) {
      if (name === "node_modules" || name === ".git") continue;
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) { walk(p); continue; }
      if (!/\.(js|mjs|cjs)$/.test(name)) continue;
      if (p === SELF) continue; // this file names the patterns on purpose
      const lines = readFileSync(p, "utf8").split("\n");
      lines.forEach((line, i) => {
        if (!/console\.(log|error|warn|info|debug)/.test(line)) return;
        for (const v of KEY_VARS) {
          const interpolated = new RegExp("\\$\\{\\s*" + v + "\\b");   // `${pk}`
          const asArg = new RegExp(",\\s*" + v + "\\s*[),]");          // `…, pk)`
          if (interpolated.test(line) || asArg.test(line)) {
            offenders.push(`${p.replace(ROOT + "/", "")}:${i + 1}  ${line.trim().slice(0, 100)}`);
          }
        }
      });
    }
  };
  walk(join(ROOT, "scripts"));
  walk(join(ROOT, "src"));
  ok(offenders.length === 0, `no console.* prints a raw key value${offenders.length ? ":\n  " + offenders.join("\n  ") : ""}`);
}

console.log(`\n${failed ? "FAILED" : "OK"}: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
