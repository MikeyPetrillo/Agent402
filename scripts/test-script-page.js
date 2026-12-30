#!/usr/bin/env node
// /docs/scripts: every snippet a reader can copy is run as the page prints it,
// against a paid local server (a seeded credits key, and a wallet that signs a
// real x402 payment to a stub chain), and what the error table says is read
// off the same server's answers.
//
// Needs curl, and a python3 with requests and x402[evm] (the CI step that runs
// this suite installs them; SCRIPT_PAGE_PYTHON names another interpreter).
// Under CI a missing one fails.
//
//   node scripts/test-script-page.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { generatePrivateKey } from "viem/accounts";
import { bootPaidWires } from "./lib/paid-wires-rig.js";
import "./lib/credits-guards-table.js"; // a table, without which sales stay off
import { stripTags, decodeEntities } from "./lib/html-text.js";
import { hashKey } from "../src/credits.js";
import { scriptPage, scriptSnippets, SCRIPT_PAGE_PATH, SCRIPT_EXAMPLE_SLUG } from "../src/script-page.js";
import { SETTLE_FIRST_TEXT } from "../src/settle-first-copy.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
const textOf = (html) => decodeEntities(stripTags(html)).replace(/\s+/g, " ");

// --- 1. the copy, with credits on sale and not -------------------------------------
{
  const keep = process.env.CREDITS_SALES ?? "";
  const render = (on) => { process.env.CREDITS_SALES = on ? "on" : ""; return textOf(scriptPage("https://agent402.tools", null)); };
  const off = render(false);
  ok(/New credits are not on sale; a key already issued keeps working/.test(off) && !/Buy a key/.test(off), "credits off sale: the page offers no key and says an issued one works");
  const on = render(true);
  ok(/Buy a key by card at \/credits/.test(on) && !/not on sale/.test(on) && /set on its balance page/.test(on) && !/balance page/.test(off), "credits on sale: the page says where to buy one");
  process.env.CREDITS_SALES = keep;
  ok(off.includes(SETTLE_FIRST_TEXT), "the failed-call row carries the settle-first sentence");
  const hosted = JSON.stringify(scriptSnippets("https://agent402.tools"));
  ok(!/baseUrl|base_url/.test(hosted) && hosted.includes(`https://agent402.tools/api/${SCRIPT_EXAMPLE_SLUG}`), "on the hosted service the packages need no address");
}

// --- 2. a paid server, a key with credits, one without, one with a limit, a wallet ---
const credits = mkdtempSync(join(tmpdir(), "a402-script-page-"));
const keyWith = (balanceMicro, extra = {}) => {
  const key = `a402_${randomBytes(16).toString("hex")}`;
  writeFileSync(join(credits, `k_${hashKey(key)}.json`), JSON.stringify({ keyId: `kid_${balanceMicro}`, balanceMicro, loadedMicro: balanceMicro, spentMicro: 0, calls: 0, createdAt: new Date().toISOString(), pack: "credits-20", sessions: [], paymentIntents: [], lastUsedAt: null, ...extra }));
  return key;
};
const KEY = keyWith(5_000_000), EMPTY = keyWith(100), LIMITED = keyWith(5_000_000, { limits: { perCallMicro: 1_000 } });
const AGENT_KEY = generatePrivateKey();

// The packages as an install lays them out.
const work = mkdtempSync(join(tmpdir(), "a402-script-run-"));
mkdirSync(join(work, "node_modules"));
symlinkSync(join(ROOT, "client"), join(work, "node_modules", "agent402-client"), "dir");
for (const dep of ["@x402", "viem"]) symlinkSync(join(ROOT, "node_modules", dep), join(work, "node_modules", dep), "dir");

const run = (cmd, args, env = {}) => new Promise((resolve) => {
  const child = spawn(cmd, args, { cwd: work, env: { PATH: process.env.PATH, HOME: work, PYTHONPATH: join(ROOT, "adapters", "langchain-py"), PYTHONDONTWRITEBYTECODE: "1", AGENT402_CREDITS_KEY: KEY, AGENT_KEY, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  child.on("close", (status) => { clearTimeout(timer); resolve({ status, out, err }); });
});
const said = (r) => `${r.status}: ${(r.out + r.err).trim().replace(/\s+/g, " ").slice(-400)}`;

const PY = process.env.SCRIPT_PAGE_PYTHON || "python3";
// The snippets run with HOME set to a scratch folder, which hides a user-site
// install (pip --user, the CI runner's default): name that site explicitly, and
// judge readiness under the same environment the snippets run in.
const PY_USER_BASE = spawnSync(PY, ["-c", "import site; print(site.getuserbase())"], { encoding: "utf8" }).stdout?.trim() || "";
const PY_ENV = PY_USER_BASE ? { PYTHONUSERBASE: PY_USER_BASE } : {};
const pyReady = spawnSync(PY, ["-c", "import requests, eth_account, x402"], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: tmpdir(), ...PY_ENV } }).status === 0;
if (!pyReady && process.env.CI) ok(false, `${PY} has requests and x402[evm]`);

const rig = await bootPaidWires({ label: "script-page", env: { STRIPE_SECRET_KEY: "sk_test_script_page_never_used", STRIPE_WEBHOOK_SECRET: "", CREDITS_DIR: credits } });
let stub = null;
try {
  const html = await (await fetch(`${rig.url}${SCRIPT_PAGE_PATH}`)).text();
  const printed = Object.fromEntries([...html.matchAll(/data-snippet="([a-z-]+)"[^>]*>[\s\S]*?<pre[^>]*>([\s\S]*?)<\/pre>/g)].map((m) => [m[1], decodeEntities(stripTags(m[2]))]));
  const source = scriptSnippets(rig.url);
  ok(Object.keys(source).length === Object.keys(printed).length && Object.entries(source).every(([id, s]) => printed[id]?.trim() === s.trim()), `the page prints all ${Object.keys(source).length} snippets (${Object.keys(source).filter((id) => printed[id]?.trim() !== source[id].trim()).join() || "whole"})`);
  const node = (id, env) => { writeFileSync(join(work, `${id}.mjs`), printed[id]); return run(process.execPath, [`${id}.mjs`], env); };
  const python = (id, env) => { writeFileSync(join(work, `${id}.py`), printed[id]); return run(PY, [`${id}.py`], { ...PY_ENV, ...env }); };
  const balance = async (key = KEY) => (await (await fetch(`${rig.url}/api/credits/balance`, { headers: { Authorization: `Bearer ${key}` } })).json()).balanceUsd;
  const price = Number((await (await fetch(`${rig.url}/api/pricing`)).json()).endpoints.find((e) => e.slug === SCRIPT_EXAMPLE_SLUG).price.slice(1));
  const took = async (fn) => { const a = await balance(); const r = await fn(); return { r, calls: Math.round((a - (await balance())) / price) }; };

  // A credits key.
  for (const [id, go] of [["credits-curl", () => run("bash", ["-c", printed["credits-curl"]])], ["credits-node", () => node("credits-node")], ...(pyReady ? [["credits-python", () => python("credits-python")]] : [])]) {
    const { r, calls } = await took(go);
    ok(r.status === 0 && /unbounded-delete/.test(r.out) && calls === 1, `${id}: answered, and the key paid for one call (${calls}; ${r.status ? said(r) : "exit 0"})`);
  }

  // A wallet: each run settles one payment on the stub chain.
  writeFileSync(join(work, "sign.mjs"), printed["wallet-sign"]);
  for (const [id, go] of [["wallet-curl", () => run("bash", ["-c", printed["wallet-curl"]])], ["wallet-node", () => node("wallet-node")], ...(pyReady ? [["wallet-python", () => python("wallet-python")]] : [])]) {
    const before = rig.st.settled;
    const r = await go();
    ok(r.status === 0 && /unbounded-delete/.test(r.out) && rig.st.settled === before + 1, `${id}: answered, and one payment settled (${rig.st.settled - before}; ${r.status ? said(r) : "exit 0"})`);
  }

  // A budget.
  {
    const { r, calls } = await took(() => node("budget-node"));
    ok(r.status === 0 && new RegExp(`would cost ${(3 * price).toFixed(3)}`).test(r.out) && /block spent so far/.test(r.out) && calls === 3, `budget-node: priced, then run, three calls paid (${calls}; ${said(r)})`);
  }

  // Errors, as the table states them.
  {
    const { r, calls } = await took(() => node("errors-node"));
    ok(r.status === 0 && /over your cap: maxPerCallUsd/.test(r.out) && calls === 0, `errors-node: over the cap, nothing sent (${said(r)})`);
    const ask = async (key, body) => { const x = await fetch(`${rig.url}/api/${SCRIPT_EXAMPLE_SLUG}`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` }, body: JSON.stringify(body) }); return { status: x.status, ...(await x.json()) }; };
    const poor = await ask(EMPTY, { sql: "SELECT 1" });
    ok(poor.status === 402 && poor.reason === "insufficient" && poor.balanceUsd === 0.0001 && poor.priceUsd === price && (await balance(EMPTY)) === 0.0001, `no balance: 402 insufficient with both figures, nothing debited (${JSON.stringify(poor).slice(0, 160)})`);
    const limited = await ask(LIMITED, { sql: "SELECT 1" });
    ok(limited.status === 402 && limited.reason === "over_call_limit" && limited.limitUsd === 0.001 && (await balance(LIMITED)) === 5, `over the key's limit: 402 over_call_limit, nothing debited (${JSON.stringify(limited).slice(0, 160)})`);
    // The holder's "May not buy" rule, on the server's own catalog and categories.
    const { CATEGORIES } = await import("../src/pages.js");
    const every = Object.keys(CATEGORIES);
    const BLOCKED = keyWith(5_000_000, { limits: { blocked: every } });
    const blocked = await ask(BLOCKED, { sql: "SELECT 1" });
    ok(blocked.status === 402 && blocked.reason === "category_blocked" && blocked.charged === false && every.includes(blocked.category) && blocked.error.includes(`This tool is in the topic "${CATEGORIES[blocked.category]?.label}", which the "May not buy" list on this balance blocks. Change the list on the balance page.`) && blocked.categoryLabel === CATEGORIES[blocked.category]?.label && (await balance(BLOCKED)) === 5, `a category the key may not buy: 402 category_blocked, nothing debited (${JSON.stringify(blocked).slice(0, 260)})`);
    const OTHERS = keyWith(5_000_000, { limits: { blocked: every.filter((c) => c !== blocked.category) } });
    const allowed = await ask(OTHERS, { sql: "SELECT 1" });
    ok(allowed.status === 200 && (await balance(OTHERS)) === 5 - price, `the same key with that one category left out buys the tool (${allowed.status})`);
    ok(scriptPage("https://agent402.tools", null).includes("category_blocked"), "the error table names the refusal");
    // "Ask me above" on the server's own gate: refused with nothing debited, then run once on a yes.
    const ASK = keyWith(5_000_000, { limits: { askAboveMicro: 1000 } });
    const askFile = join(credits, `k_${hashKey(ASK)}.json`);
    const waits = await ask(ASK, { sql: "SELECT 1" });
    const entry = JSON.parse(readFileSync(askFile, "utf8")).approvals?.[waits.approvalId];
    ok(waits.status === 402 && waits.reason === "approval_required" && waits.charged === false && /^ap_/.test(waits.approvalId) && waits.limitUsd === 0.001 && entry?.st === "p" && /^[0-9a-f]{64}$/.test(entry.d) && entry.sum === 'sql: "SELECT 1"' && (await balance(ASK)) === 5, `above the key's "Ask me above" amount: 402 approval_required, nothing debited, the request on the key's record (${JSON.stringify(waits).slice(0, 200)})`);
    const otherInput = await ask(ASK, { sql: "SELECT 2" });
    const rec = JSON.parse(readFileSync(askFile, "utf8"));
    rec.approvals[waits.approvalId] = { ...rec.approvals[waits.approvalId], st: "a", use: Date.now() + 60_000 }; // the holder's yes, as the balance page writes it
    writeFileSync(askFile, JSON.stringify(rec));
    const stillNot = await ask(ASK, { sql: "SELECT 2" });
    const ranOnce = await ask(ASK, { sql: "SELECT 1" });
    const notTwice = await ask(ASK, { sql: "SELECT 1" });
    ok(otherInput.reason === "approval_required" && otherInput.approvalId !== waits.approvalId && stillNot.status === 402 && ranOnce.status === 200 && notTwice.status === 402 && notTwice.reason === "approval_required" && Math.abs((await balance(ASK)) - (5 - price)) < 1e-9, `approved, that call runs once and is debited once; another input and a second sending do not run (${ranOnce.status}, ${notTwice.status})`);
    ok(scriptPage("https://agent402.tools", null).includes("approval_required"), "the error table names that refusal too");
    const before = await balance();
    const wrong = await ask(KEY, {});
    ok(wrong.status === 400 && wrong.expected && wrong.required && wrong.howToCall, "wrong input: 400 with expected, required and howToCall");
    const down = await fetch(`${rig.url}/api/whois`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${KEY}` }, body: JSON.stringify({ domain: "example.com" }) });
    const downBody = await down.json();
    ok([502, 503, 504].includes(down.status) && downBody.error && downBody.errorCode && (await balance()) === before, `a tool that failed: ${down.status} with error and errorCode, and neither was charged`);
    // An unpaid 402 links /agents.md, whose Pay section links this page.
    const unpaid = await (await fetch(`${rig.url}/api/${SCRIPT_EXAMPLE_SLUG}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })).json();
    const linked = [await (await fetch(unpaid.payment.howToPay)).text()];
    for (const path of ["/start", "/docs", "/llms.txt", "/sitemap-pages.xml"]) linked.push(await (await fetch(`${rig.url}${path}`)).text());
    ok(linked.every((t) => t.includes(SCRIPT_PAGE_PATH)), `the 402's pay guide, /start, /docs, /llms.txt and the sitemap link this page (${linked.map((t) => t.includes(SCRIPT_PAGE_PATH))})`);
  }

  // The crawl loop, against a stand-in that answers a cursor once (the real
  // cursor is scripts/test-crawl-kit.js's).
  {
    const asked = [];
    stub = createServer((req, res) => {
      let raw = ""; req.on("data", (d) => { raw += d; }); req.on("end", () => {
        const send = (status, o) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
        if (req.url === "/api/pricing") return send(200, { endpoints: [{ slug: "site-crawl", method: "POST", path: "/api/site-crawl", price: "$0.02", computePayable: false }] });
        if (!req.headers.authorization) return send(402, {});
        asked.push(JSON.parse(raw));
        return send(200, asked.length === 1 ? { pages: [1, 2], cursor: "next-page" } : { pages: [3] });
      });
    });
    await new Promise((r) => stub.listen(0, "127.0.0.1", r));
    writeFileSync(join(work, "crawl.mjs"), printed["crawl-node"].replaceAll(rig.url, `http://127.0.0.1:${stub.address().port}`));
    const r = await run(process.execPath, ["crawl.mjs"]);
    ok(r.status === 0 && /^3 pages$/m.test(r.out) && asked.length === 2 && !asked[0].cursor && asked[1].cursor === "next-page", `crawl-node: goes on from the cursor until there is none (${said(r)})`);
  }
  if (!pyReady) console.log("note - no python3 with requests and x402[evm]: the Python snippets were not run (CI fails here)");
} catch (e) {
  ok(false, e.stack || e.message);
} finally {
  stub?.close();
  await rig.stop();
  rmSync(work, { recursive: true, force: true });
  rmSync(credits, { recursive: true, force: true });
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
