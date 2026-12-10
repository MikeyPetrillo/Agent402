#!/usr/bin/env node
// Builds the one-click desktop bundle of agent402-mcp: an MCP Bundle (.mcpb,
// manifest_version 0.3), a zip holding manifest.json, the package's own files
// under server/, and its production dependencies under node_modules/ as the
// package's own lockfile pins them. The output is not committed (mcp/dist/ is
// ignored) and is not part of the npm package (`files` does not list it).
//
//   npm run bundle                       -> mcp/dist/agent402-mcp-<version>.mcpb
//   node build-bundle.js --out <file>    write somewhere else
//   node build-bundle.js --skip-install  no node_modules (a manifest and layout check only)
//
// Dependencies are installed with `npm ci --omit=dev --ignore-scripts`, so no
// dependency's install script runs. Every optional setting is a user_config
// entry the host stores (a key is marked sensitive, so the host keeps it in
// its secure store); an empty one is read as unset by index.js.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, copyFileSync, readdirSync, statSync, rmSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { deflateRawSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));

/** The bundle's manifest, from package.json and the package's own copy. */
export async function bundleManifest() {
  const { MCP_SERVER_DESCRIPTION, MCP_SERVER_WEBSITE } = await import("./output-schemas.js");
  const short = MCP_SERVER_DESCRIPTION.split(/(?<=\.)\s+/).slice(0, 2).join(" ");
  const opt = (title, description, sensitive = true) => ({ type: "string", title, description, required: false, sensitive });
  return {
    manifest_version: "0.3",
    name: pkg.name,
    display_name: "Agent402",
    version: pkg.version,
    description: short,
    long_description: MCP_SERVER_DESCRIPTION,
    author: { name: "Havok Holdings LLC", url: MCP_SERVER_WEBSITE },
    homepage: MCP_SERVER_WEBSITE,
    documentation: `${MCP_SERVER_WEBSITE}/llms.txt`,
    support: `${MCP_SERVER_WEBSITE}/status`,
    repository: { type: "git", url: String(pkg.repository?.url || "").replace(/^git\+/, "") },
    license: pkg.license,
    keywords: pkg.keywords.slice(0, 12),
    privacy_policies: [`${MCP_SERVER_WEBSITE}/privacy`],
    server: {
      type: "node",
      entry_point: "server/index.js",
      mcp_config: {
        command: "node",
        args: ["${__dirname}/server/index.js"],
        env: {
          AGENT_KEY: "${user_config.agent_key}",
          SOLANA_AGENT_KEY: "${user_config.solana_agent_key}",
          AGENT402_CREDITS_KEY: "${user_config.credits_key}",
        },
      },
    },
    user_config: {
      agent_key: opt("EVM wallet key (optional)", "A wallet key that pays in USDC over x402 and MPP. Leave empty to use the key `npx agent402-mcp wallet new` stored on this computer, or to run the proof-of-work tools free."),
      solana_agent_key: opt("Solana wallet key (optional)", "A Solana wallet key that pays in USDC over x402."),
      credits_key: opt("Credits key (optional)", "A prepaid credits key (a402_...) for Agent402's own tools."),
    },
    tools_generated: true,
    prompts_generated: true,
    compatibility: { platforms: ["darwin", "win32", "linux"], runtimes: { node: pkg.engines?.node || ">=22" } },
  };
}

// --- a small zip writer (deflate, fixed timestamps, sorted entries) ----------
const CRC_TABLE = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
export function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
const DOS_TIME = 0; // 00:00:00
const DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1; // 2026-01-01, so two builds of one tree are byte-identical

export function zipEntries(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data, mode = 0o644 } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const packed = deflateRawSync(data, { level: 9 });
    const store = packed.length >= data.length;
    const body = store ? data : packed;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(store ? 0 : 8, 8); local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
    locals.push(local, nameBuf, body);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE((3 << 8) | 20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(store ? 0 : 8, 10); central.writeUInt16LE(DOS_TIME, 12);
    central.writeUInt16LE(DOS_DATE, 14); central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20);
    central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

function walk(root, dir = root, out = []) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walk(root, p, out);
    else if (st.isFile()) out.push({ name: relative(root, p).split(sep).join("/"), data: readFileSync(p), mode: st.mode & 0o111 ? 0o755 : 0o644 });
  }
  return out;
}

/** Build the bundle; returns { out, entries, manifest }. */
export async function buildBundle({ out = join(HERE, "dist", `${pkg.name}-${pkg.version}.mcpb`), skipInstall = false, npm = "npm" } = {}) {
  const stage = mkdtempSync(join(tmpdir(), "agent402-mcpb-"));
  try {
    mkdirSync(join(stage, "server"));
    for (const f of pkg.files) copyFileSync(join(HERE, f), join(stage, "server", f));
    copyFileSync(join(HERE, "LICENSE"), join(stage, "LICENSE"));
    const runtimePkg = { name: pkg.name, version: pkg.version, private: true, type: "module", license: pkg.license, dependencies: pkg.dependencies, overrides: pkg.overrides };
    writeFileSync(join(stage, "package.json"), JSON.stringify(runtimePkg, null, 2) + "\n");
    copyFileSync(join(HERE, "package-lock.json"), join(stage, "package-lock.json"));
    if (!skipInstall) {
      const r = spawnSync(npm, ["ci", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: stage, stdio: ["ignore", "inherit", "inherit"], shell: process.platform === "win32" });
      if (r.status !== 0) throw new Error(`npm ci failed in the bundle stage (exit ${r.status})`);
    }
    const manifest = await bundleManifest();
    writeFileSync(join(stage, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
    const entries = walk(stage);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, zipEntries(entries));
    return { out, entries: entries.map((e) => e.name), manifest };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const argv = process.argv.slice(2);
  const at = argv.indexOf("--out");
  const out = at >= 0 ? argv[at + 1] : undefined;
  if (at >= 0 && !out) { console.error("--out needs a file path"); process.exit(2); }
  try {
    const r = await buildBundle({ ...(out ? { out } : {}), skipInstall: argv.includes("--skip-install") });
    console.log(`wrote ${r.out} (${r.entries.length} files)`);
  } catch (e) { console.error(`bundle failed: ${e.message}`); process.exit(1); }
}

