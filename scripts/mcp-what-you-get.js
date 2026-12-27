#!/usr/bin/env node
// llms-install.md's tool list is written from the stdio package's own
// tools/list, never by hand: mcp/index.js is booted over stdio against a
// fixed local catalog stub (port 0; nothing leaves this machine), once with
// no key, once with a credits key and once with a throwaway wallet key, and
// the names each listing holds are what the section says.
//
// Tool names and titles are the package's own text. The first-class tools
// are catalog tools, so each is named with its catalog slug; their
// descriptions come from the live catalog and are not copied here.
//
//   node scripts/mcp-what-you-get.js            print the section
//   node scripts/mcp-what-you-get.js --check    exit 1 when llms-install.md is stale
//   node scripts/mcp-what-you-get.js --write    write it between the markers
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const INSTALL_DOC = join(ROOT, "llms-install.md");
export const START = "<!-- package-tools:start (written by scripts/mcp-what-you-get.js from the package's own tools/list; edit the package, then run it with --write) -->";
export const END = "<!-- package-tools:end -->";

// The stub catalog is the default service's: every first-class slug but the
// stock quote, which a server lists only with a stock data provider
// (STOCK_DATA_PROVIDER) and static copy never promises
// (scripts/test-stock-copy-off.js).
const STOCK_ONLY = new Set(["stock-quote"]);

/** The package's tools/list in three states: { none, credits, wallet }, each
 *  [{ name, title }] in listed order. `decide` false leaves the decide service
 *  out of the stub catalog; `stock` true adds the stock quote to it. */
export async function packageListings({ decide = true, stock = false } = {}) {
  const stdio = await import("../mcp/output-schemas.js");
  const { openStdioSession } = await import("../mcp/stdio-call.js");
  const slugs = [...new Set([...stdio.FLAGSHIP_SLUGS, ...Object.keys(stdio.FLAGSHIP_MCP_NAMES)])].filter((s) => (decide || !/^decide/.test(s)) && (stock || !STOCK_ONLY.has(s))).sort();
  const pricing = { endpoints: slugs.map((slug) => ({ slug, method: "POST", path: `/api/${slug}`, price: "$0.01", description: "Fixed row.", category: "fixed" })) };
  const stub = createServer((req, res) => {
    const path = new URL(req.url, "http://x").pathname;
    const body = path === "/api/pricing" ? pricing : path === "/openapi.json" ? { paths: {} } : path === "/api/skill-packs.json" ? { packs: [] } : null;
    res.writeHead(body ? 200 : 404, { "content-type": "application/json" });
    res.end(JSON.stringify(body || { error: "not found" }));
  });
  await new Promise((r) => stub.listen(0, "127.0.0.1", r));
  const states = {
    none: {},
    credits: { AGENT402_CREDITS_KEY: `a402_${"k".repeat(40)}` },
    // A key made here and dropped with the process: it signs nothing (the stub never answers 402).
    wallet: { AGENT_KEY: `0x${randomBytes(32).toString("hex")}` },
  };
  const out = {};
  try {
    for (const [state, extra] of Object.entries(states)) {
      const cfg = mkdtempSync(join(tmpdir(), "a402-what-you-get-"));
      const env = { PATH: process.env.PATH, HOME: cfg, AGENT402_URL: `http://127.0.0.1:${stub.address().port}`, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: cfg, AGENT402_OUTPUT_DIR: cfg, ...extra };
      const s = openStdioSession(process.execPath, [join(ROOT, "mcp", "index.js")], { env, timeoutMs: 60_000, clientName: "what-you-get" });
      try {
        await s.initialize();
        const { tools } = await s.listTools();
        if (!Array.isArray(tools) || !tools.length) throw new Error(`the stdio server listed no tools (${state})`);
        out[state] = tools.map((t) => ({ name: t.name, title: t.title }));
      } finally { s.close(); rmSync(cfg, { recursive: true, force: true }); }
    }
  } finally { stub.close(); }
  return out;
}

/** The section's text for these listings. */
export async function renderSection(listings, withoutDecide) {
  const stdio = await import("../mcp/output-schemas.js");
  const slugOf = new Map(Object.entries(stdio.FLAGSHIP_MCP_NAMES).map(([slug, name]) => [name, slug]));
  const names = (l) => l.map((t) => t.name);
  const code = (n) => `\`${n}\``;
  const base = listings.none;
  const first = base.filter((t) => slugOf.has(t.name));
  const own = base.filter((t) => !slugOf.has(t.name));
  const onlyWith = (state) => listings[state].filter((t) => !names(base).includes(t.name));
  const walletOnly = onlyWith("wallet");
  const creditsOnly = onlyWith("credits");
  const decideOnly = names(base).filter((n) => !names(withoutDecide.none).includes(n));
  const lines = [
    START,
    `With no wallet and no key, the package lists ${base.length} tools:`,
    "",
    `- First-class catalog tools, callable directly (the catalog slug each runs is in brackets): ${first.map((t) => `${code(t.name)} (${slugOf.get(t.name)})`).join(", ")}.`,
    ...own.map((t) => `- ${code(t.name)}: ${t.title}.`),
    "",
    walletOnly.length
      ? `With a wallet key (\`AGENT_KEY\` or \`SOLANA_AGENT_KEY\`) it lists ${listings.wallet.length}, adding:`
      : "A wallet key adds no tool to the list.",
    ...(walletOnly.length ? ["", ...walletOnly.map((t) => `- ${code(t.name)}: ${t.title}.`), ""] : [""]),
    creditsOnly.length
      ? `A credits key (\`AGENT402_CREDITS_KEY\`) adds ${creditsOnly.map((t) => code(t.name)).join(", ")}.`
      : `A credits key (\`AGENT402_CREDITS_KEY\`) pays for calls and adds no tool to the list${walletOnly.length ? `; ${walletOnly.map((t) => code(t.name)).join(" and ")} stay unlisted without a wallet key unless \`AGENT402_SHOW_ROUTER=1\` is set (a call to either still runs)` : ""}.`,
    ...(decideOnly.length ? [`${decideOnly.map(code).join(", ")} are listed only while the server's catalog lists the Decide service.`] : []),
    END,
  ];
  return lines.join("\n");
}

/** The section as it should read now. */
export async function currentSection() {
  return renderSection(await packageListings(), await packageListings({ decide: false }));
}

/** The section a document carries between the markers, or null. */
export function sectionOf(doc) {
  const a = doc.indexOf(START), b = doc.indexOf(END);
  return a >= 0 && b > a ? doc.slice(a, b + END.length) : null;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const mode = process.argv[2] || "";
  const want = await currentSection();
  const doc = readFileSync(INSTALL_DOC, "utf8");
  const have = sectionOf(doc);
  if (mode === "--write") {
    if (have == null) { console.error("llms-install.md has no package-tools markers to write between"); process.exit(1); }
    if (have !== want) writeFileSync(INSTALL_DOC, doc.replace(have, () => want));
    console.log(have === want ? "llms-install.md: the tool list was already current" : "llms-install.md: tool list written");
  } else if (mode === "--check") {
    if (have !== want) { console.error("::error::llms-install.md's tool list does not match the package's tools/list. Run `node scripts/mcp-what-you-get.js --write`."); process.exit(1); }
    console.log("llms-install.md's tool list is current");
  } else {
    console.log(want);
  }
}
