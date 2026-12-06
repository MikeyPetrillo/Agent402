// scripts/test-ai-visibility.js
// Offline: scripts/ai-visibility.js against a stub site on 127.0.0.1 (port 0).
// A clean site reads ok on every row; each control breaks one thing and that
// row, and only that row, reads FAIL or warn: robots.txt shutting one agent out
// of /llms.txt, an edge answering one agent's User-Agent 403, an llms.txt with
// no H1, a tool page missing from the sitemap, a registry entry naming another
// endpoint. Also the table renderer and the CLI's exit code.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import http from "node:http";
import { spawn } from "node:child_process";
import { runChecks, renderTable, robotsRows, llmsTxtFindings, sitemapMissing, AI_AGENTS } from "./ai-visibility.js";

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`ASSERT FAIL - ${m}`); } };

const ROBOTS = "User-agent: *\nAllow: /\nDisallow: /__operator/\n\nUser-agent: GPTBot\nAllow: /\nDisallow: /__operator/\n";
const LLMS = (base) => `# Example\n\n> A test site.\n\n## Docs\n\n- [Home](${base}/)\n- [Guide](${base}/guide)\n- [Pricing](${base}/api/pricing)\n`;
let site;
const reset = () => {
  site = {
    robots: ROBOTS,
    llms: (base) => LLMS(base),
    blockUa: null,
    sitemapTools: ["alpha", "beta"],
    registryRemote: (base) => `${base}/mcp`,
  };
};
reset();
const server = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = (status, type, body) => { res.writeHead(status, { "content-type": type }); res.end(body); };
  if (site.blockUa && String(req.headers["user-agent"] || "").includes(site.blockUa)) return send(403, "text/html", "blocked");
  const p = new URL(req.url, base).pathname;
  if (p === "/robots.txt") return send(200, "text/plain", `${site.robots}\nSitemap: ${base}/sitemap.xml\n`);
  if (p === "/") return send(200, "text/html", "<html><title>home</title></html>");
  if (p === "/llms.txt") return send(200, "text/plain; charset=utf-8", site.llms(base));
  if (p === "/llms-full.txt") return send(200, "text/plain", "# Full\n");
  if (p === "/.well-known/x402") return send(200, "application/json", JSON.stringify({ x402Version: 2, resources: [`${base}/api/alpha`] }));
  if (p === "/openapi.json") return send(200, "application/json", JSON.stringify({ openapi: "3.1.0", paths: { "/api/alpha": {} } }));
  if (p === "/.well-known/mcp/server-card.json") return send(200, "application/json", JSON.stringify({ serverInfo: { name: "example/server" } }));
  if (p === "/.well-known/glama.json") return send(200, "application/json", "{}");
  if (p === "/.well-known/mcp-registry-auth") return send(200, "text/plain", "v=MCPv1; k=ed25519; p=AAAA");
  if (p === "/mcp" && req.method === "POST") return send(200, "application/json", JSON.stringify({ jsonrpc: "2.0", id: 1, result: { serverInfo: { name: "example", version: "1" }, capabilities: { tools: {}, prompts: {} } } }));
  if (p === "/registry") return send(200, "application/json", JSON.stringify({ server: { version: "1.0.0", remotes: [{ type: "streamable-http", url: site.registryRemote(base) }] } }));
  if (p === "/api/pricing") return send(200, "application/json", JSON.stringify({ endpoints: [{ slug: "alpha" }, { slug: "beta" }, { slug: "skill-pack-one" }] }));
  if (p === "/sitemap.xml") return send(200, "application/xml", `<sitemapindex><sitemap><loc>${base}/sm-1.xml</loc></sitemap></sitemapindex>`);
  if (p === "/sm-1.xml") return send(200, "application/xml", `<urlset>${[`${base}/`, `${base}/guide`, `${base}/skills/pack-one`, ...site.sitemapTools.map((s) => `${base}/tools/${s}`)].map((u) => `<url><loc>${u}</loc></url>`).join("")}</urlset>`);
  return send(404, "text/plain", "not found");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
const check = (opts = {}) => runChecks({ base, registry: `${base}/registry`, ...opts });
const byCheck = (rows, area, name) => rows.find((r) => r.area === area && r.check === name);

// A clean site: every row ok.
{
  const rows = await check();
  const bad = rows.filter((r) => r.result !== "ok");
  ok(bad.length === 0, `a clean site reads ok on every row (${bad.map((r) => `${r.area}/${r.check}: ${r.result} ${r.detail}`).join("; ")})`);
  ok(rows.filter((r) => r.area === "robots.txt").length === AI_AGENTS.length + 2 && rows.filter((r) => r.area === "fetch as agent").length === AI_AGENTS.length, "one robots row and one fetch row per agent");
  ok(/own group/.test(byCheck(rows, "robots.txt", "GPTBot").detail) && /falls to \*/.test(byCheck(rows, "robots.txt", "ClaudeBot").detail), "names whether an agent has its own group");
  ok(/3 of 3 listed/.test(byCheck(rows, "sitemap", "tool and pack pages").detail), `a pack's page is looked for at /skills/<pack> (${byCheck(rows, "sitemap", "tool and pack pages").detail})`);
  ok(byCheck(rows, "sitemap", "pages /llms.txt links").detail.startsWith("2 of 2"), "the pages llms.txt links on this host are looked up (the API link is not a page)");
  const table = renderTable(rows);
  ok(table.split("\n").length === rows.length + 2 && /^AREA\s+CHECK\s+RESULT\s+DETAIL/.test(table), "the table has a header, a rule and one line per row");
}
// Controls: each breaks one row.
{
  site.robots = "User-agent: *\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /llms.txt\n";
  const rows = await check({ agentFetch: false });
  ok(byCheck(rows, "robots.txt", "GPTBot").result === "FAIL" && /disallowed: \/llms\.txt/.test(byCheck(rows, "robots.txt", "GPTBot").detail), "robots.txt shutting one agent out of /llms.txt reads FAIL for that agent");
  ok(rows.filter((r) => r.area === "robots.txt" && r.result === "FAIL").length === 1, "and for no other agent");
  reset();
}
{
  site.blockUa = "Bytespider";
  const rows = await check();
  const failed = rows.filter((r) => r.area === "fetch as agent" && r.result === "FAIL");
  ok(failed.length === 1 && failed[0].check === "Bytespider" && /HTTP 403/.test(failed[0].detail), "an edge answering one agent 403 reads FAIL for that agent only");
  reset();
}
{
  site.llms = () => "Example\n\n- [Home](/)\n";
  const rows = await check({ agentFetch: false });
  ok(byCheck(rows, "llms.txt", "/llms.txt").result === "FAIL" && /H1 missing/.test(byCheck(rows, "llms.txt", "/llms.txt").detail), "an llms.txt with no H1 and no section reads FAIL");
  reset();
}
{
  site.sitemapTools = ["alpha"];
  const rows = await check({ agentFetch: false });
  const r = byCheck(rows, "sitemap", "tool and pack pages");
  ok(r.result === "warn" && /missing: \/tools\/beta/.test(r.detail), `a tool page missing from the sitemap is named (${r.detail})`);
  reset();
}
{
  site.registryRemote = () => "https://elsewhere.invalid/mcp";
  const rows = await check({ agentFetch: false });
  ok(rows.some((r) => r.check.startsWith("MCP Registry entry") && r.result === "FAIL" && /elsewhere\.invalid/.test(r.detail)), "a registry entry naming another endpoint reads FAIL");
  reset();
}
// Pure helpers.
ok(robotsRows("User-agent: *\nDisallow: /\n", ["GPTBot"], ["/"])[0].result === "FAIL", "robotsRows: a site closed to every agent reads FAIL");
{
  const f = llmsTxtFindings("# T\n> s\n## A\n- [x](https://a.example/p)\n- [y](/rel)\n- [z](https://a.example/api/x)\n", "https://a.example/");
  ok(f.h1 && f.summary && f.sections === 1 && f.links === 3 && f.relativeLinks === 1 && f.ownPages.join() === "https://a.example/p,https://a.example/rel", `llmsTxtFindings reads the shape (${JSON.stringify(f)})`);
}
ok(sitemapMissing(["https://a.example/x/"], ["https://a.example/x", "https://a.example/y"]).join() === "https://a.example/y", "sitemapMissing ignores a trailing slash");
// The CLI: exit 1 on a FAIL row, 0 otherwise.
{
  // Spawned without blocking: the stub site answers from this process.
  const cli = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, ["scripts/ai-visibility.js", "--base", base, "--no-agent-fetch", ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const t = setTimeout(() => child.kill(), 60_000);
    child.on("close", (status) => { clearTimeout(t); resolve({ status, stdout, stderr }); });
  });
  const good = await cli([]);
  ok(good.status === 0 && /0 FAIL/.test(good.stdout), `the CLI exits 0 on a site with no FAIL row (${good.status}; ${good.stderr.slice(0, 200)})`);
  site.robots = "User-agent: *\nDisallow: /\n";
  const badRun = await cli(["--json"]);
  const doc = (() => { try { return JSON.parse(badRun.stdout); } catch { return null; } })();
  ok(badRun.status === 1 && doc?.rows?.some((r) => r.result === "FAIL"), `the CLI exits 1 and --json carries the rows when one reads FAIL (${badRun.status})`);
  reset();
}

server.close();
console.log(`\ntest-ai-visibility: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
