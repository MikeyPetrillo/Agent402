// The one-click desktop bundle (./build-bundle.js, `npm run bundle`): builds it
// (no dependency install, so it runs offline) and reads the zip back.
//
//   - the manifest: MCP Bundle manifest_version 0.3, the package's name and
//     version, a node server whose entry point is in the bundle, every
//     environment value a ${user_config.*} the manifest defines, every setting
//     optional and sensitive, the privacy policy, the package's Node range;
//   - the layout: the package's own files under server/, its package.json
//     (type module, the same dependencies) and lockfile and LICENSE at the
//     root, nothing else; every entry inflates to its CRC; two builds of one
//     tree are byte-identical; the builder is not in the npm package;
//   - index.js reads a setting the host left as its unfilled placeholder as
//     unset (control: a malformed key is still named).
//
//   node mcp/test-bundle.js   (also run by mcp/test.js)
import { mkdtempSync, rmSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { createServer } from "node:http";
import { buildBundle, crc32 } from "./build-bundle.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(HERE, "package.json"), "utf8"));
let pass = 0;
const fail = (m) => { console.error("FAIL:", m); process.exit(1); };
const ok = (c, m) => { if (!c) fail(m); pass++; };
const dir = mkdtempSync(join(tmpdir(), "a402-mcpb-"));

/** The entries of a zip: { name, data } each, read from its central directory. */
function unzip(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < 0) throw new Error("no end of central directory");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central entry");
    const method = buf.readUInt16LE(p + 10), crc = buf.readUInt32LE(p + 16), csize = buf.readUInt32LE(p + 20), size = buf.readUInt32LE(p + 24);
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nlen).toString("utf8");
    const lstart = off + 30 + buf.readUInt16LE(off + 26) + buf.readUInt16LE(off + 28);
    const raw = buf.subarray(lstart, lstart + csize);
    const data = method === 8 ? inflateRawSync(raw) : Buffer.from(raw);
    out.push({ name, data, crcOk: crc32(data) === crc && data.length === size });
    p += 46 + nlen + xlen + clen;
  }
  return out;
}

try {
  const a = await buildBundle({ out: join(dir, "a.mcpb"), skipInstall: true });
  const b = await buildBundle({ out: join(dir, "b.mcpb"), skipInstall: true });
  const bytes = readFileSync(a.out);
  ok(bytes.equals(readFileSync(b.out)), "two builds of one tree are byte-identical");
  const entries = unzip(bytes);
  ok(entries.length > 0 && entries.every((e) => e.crcOk), `every entry inflates to its CRC and size (${entries.length})`);
  const byName = new Map(entries.map((e) => [e.name, e.data]));

  // the manifest
  const m = JSON.parse(byName.get("manifest.json").toString("utf8"));
  ok(m.manifest_version === "0.3" && m.name === pkg.name && m.version === pkg.version, `manifest 0.3 for ${pkg.name}@${pkg.version}`);
  ok(typeof m.description === "string" && m.description.length > 0 && m.description.length <= 300 && m.author?.name === "Havok Holdings LLC", "a short description, authored by the company");
  ok(m.server?.type === "node" && m.server.entry_point === "server/index.js" && byName.has(m.server.entry_point), "a node server whose entry point is in the bundle");
  ok(m.server.mcp_config.command === "node" && JSON.stringify(m.server.mcp_config.args) === JSON.stringify(["${__dirname}/server/index.js"]), "the host runs node on the bundled entry point");
  const env = m.server.mcp_config.env || {};
  ok(Object.values(env).every((v) => { const k = /^\$\{user_config\.([a-z_]+)\}$/.exec(v)?.[1]; return k && m.user_config[k]; }), "every environment value is a setting the manifest defines");
  ok(Object.values(m.user_config).every((c) => c.type === "string" && c.required === false && c.sensitive === true && c.title && c.description), "every setting is optional and kept in the host's secure store");
  const isOurPrivacy = (u) => { try { const x = new URL(String(u)); return x.href === "https://agent402.tools/privacy" && x.protocol === "https:" && x.host === "agent402.tools" && x.pathname === "/privacy"; } catch { return false; } };
  ok(Array.isArray(m.privacy_policies) && m.privacy_policies.some(isOurPrivacy), "the privacy policy is named");
  ok(m.compatibility?.runtimes?.node === pkg.engines.node && m.compatibility.platforms.length === 3, "the package's own Node range, all three platforms");
  ok(!/—/.test(JSON.stringify(m)), "no em dash in the manifest");

  // the layout
  const want = new Set(["manifest.json", "package.json", "package-lock.json", "LICENSE", ...pkg.files.map((f) => `server/${f}`)]);
  ok([...want].every((n) => byName.has(n)), "every file the npm package ships is under server/, with the root files");
  const extra = entries.map((e) => e.name).filter((n) => !want.has(n) && !n.startsWith("node_modules/"));
  ok(extra.length === 0, `nothing else is in the bundle (${extra.join(", ")})`);
  ok(!entries.some((e) => /(^|\/)(\.env|\.npmrc|spend\.json|receipts\.jsonl)$|\/test-[^/]*\.js$/.test(e.name)), "no secret, state or test file is bundled");
  const rp = JSON.parse(byName.get("package.json").toString("utf8"));
  ok(rp.type === "module" && rp.private === true && JSON.stringify(rp.dependencies) === JSON.stringify(pkg.dependencies) && !rp.devDependencies && !rp.scripts, "the bundle's package.json: ESM, the same dependencies, no dev dependencies or scripts");
  ok(byName.get("package-lock.json").equals(readFileSync(join(HERE, "package-lock.json"))), "the package's own lockfile pins the bundled dependencies");
  ok(pkg.scripts?.bundle === "node build-bundle.js" && !pkg.files.includes("build-bundle.js") && !["preinstall", "install", "postinstall", "prepare", "prepublish"].some((h) => pkg.scripts[h]), "npm run bundle builds it; the builder is not published and no install hook exists");
} finally { rmSync(dir, { recursive: true, force: true }); }

// index.js: a setting left as the host's placeholder reads as unset.
{
  const { Client } = await import("@modelcontextprotocol/client");
  const { StdioClientTransport } = await import("@modelcontextprotocol/client/stdio");
  const stub = createServer((req, res) => {
    req.resume();
    const path = req.url.split("?")[0];
    const send = (s, b) => { res.writeHead(s, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
    if (path === "/api/pricing") return send(200, { endpoints: [], payment: { network: "base" } });
    if (path === "/openapi.json") return send(200, { paths: {} });
    send(404, {});
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const cfg = mkdtempSync(join(tmpdir(), "a402-mcpb-cfg-"));
  const info = async (extra) => {
    const e = { ...process.env, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: cfg, AGENT402_TELEMETRY: "off", ...extra };
    for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY"]) if (!(k in extra)) delete e[k];
    const c = new Client({ name: "agent402-bundle-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(HERE, "index.js")], env: e, stderr: "pipe" }));
    try { return (await c.callTool({ name: "payment.info", arguments: {} })).content.map((x) => x.text || "").join("\n"); } finally { await c.close(); }
  };
  try {
    const none = await info({});
    const held = await info({ AGENT_KEY: "${user_config.agent_key}", SOLANA_AGENT_KEY: "${user_config.solana_agent_key}", AGENT402_CREDITS_KEY: "${user_config.credits_key}" });
    ok(held === none, "settings left as the host's placeholders read exactly as no settings");
    const bad = await info({ AGENT_KEY: "0xfeedfacecafe" });
    ok(bad !== none, "CONTROL: a set but malformed key still reads differently");
    // The bundle as a host unpacks it starts: the package's files are under
    // server/ and package.json is one folder up, so the server reads its
    // version from there. (The dependencies are this checkout's, linked in.)
    const unpacked = join(dir, "unpacked");
    const built = await buildBundle({ out: join(dir, "start.mcpb"), skipInstall: true });
    for (const e of unzip(readFileSync(built.out))) { mkdirSync(dirname(join(unpacked, e.name)), { recursive: true }); writeFileSync(join(unpacked, e.name), e.data); }
    symlinkSync(join(HERE, "node_modules"), join(unpacked, "node_modules"), "junction");
    const e = { PATH: process.env.PATH, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: cfg, AGENT402_TELEMETRY: "off" };
    const c = new Client({ name: "agent402-bundle-start-test", version: "0.0.0" });
    let started = null;
    // What the server wrote before it stopped goes in the failure: a missing
    // dependency (this package was never installed: npm --prefix mcp ci) reads
    // as "Connection closed" without it.
    let said = "";
    try {
      const transport = new StdioClientTransport({ command: process.execPath, args: [join(unpacked, "server", "index.js")], env: e, stderr: "pipe" });
      transport.stderr?.on("data", (b) => { if (said.length < 4000) said += b; });
      await c.connect(transport);
      started = { version: c.getServerVersion()?.version, tools: (await c.listTools()).tools.length };
    } catch (err) {
      await new Promise((r) => setTimeout(r, 200)); // the last of its stderr
      const why = /^Error \[[A-Z_]+\][^\n]*/m.exec(said)?.[0] || said.trim().split("\n").slice(-3).join(" | ");
      started = { error: String(err?.message || err), stderr: why.slice(0, 400), ...(existsSync(join(HERE, "node_modules")) ? {} : { missing: "mcp/node_modules (run: npm --prefix mcp ci)" }) };
    } finally { await c.close().catch(() => {}); }
    ok(!started.error && String(started.version || "").startsWith(pkg.version) && started.tools > 0, `the unpacked bundle starts and lists its tools at this version (${JSON.stringify(started)})`);
    const { spawnSync } = await import("node:child_process");
    const help = spawnSync(process.execPath, [join(unpacked, "server", "index.js"), "setup", "--help"], { env: e, encoding: "utf8" });
    ok(help.status === 0 && help.stdout.includes(`agent402-mcp@${pkg.version} setup`), "its commands name this version too");
  } finally { stub.close(); rmSync(cfg, { recursive: true, force: true }); }
}

console.log(`desktop bundle tests ✓ (${pass} checks)`);
