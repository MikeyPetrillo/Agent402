// `npx agent402-mcp login` (./login.js) against a stub of the balance page's
// own routes on port 0: nothing here reaches the service, the OS keychain or
// the user's own config folder (the file store, in a throwaway folder).
//
//   - the happy path: email, emailed code, one balance, yes: a new key is
//     issued and stored (mode 0600), signed out, and never printed;
//   - --show prints it once; a wrong code is asked again; a spent code stops;
//   - no balance: the /credits link, no card asked for, nothing stored, exit 1;
//   - a declined (or missing) yes leaves the key untouched and nothing stored;
//   - several balances: one is picked; --balance names it;
//   - the server reads the stored key at start (payment.info: credits mode),
//     and the wallet key's own slot is untouched;
//   - a paid call refused by the credits gate says what happened, that nothing
//     was charged, the balance and the one-step top-up page, for each reason;
//   - with no way to pay set, the refusal and payment.info lead with the card.
//
//   node mcp/test-login.js   (also run by mcp/test.js)
import { createServer } from "node:http";
import { mkdtempSync, rmSync, readFileSync, statSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { runLogin, loginUsage, loginBaseOf } from "./login.js";
import { readStoredKey, CREDITS_SLOT, KEY_FILE_NAME } from "./key-store.js";

const HERE = dirname(fileURLToPath(import.meta.url));
let passed = 0, failed = 0;
const ok = (cond, name) => { if (cond) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.error(`FAIL: ${name}`); } };

const EMAIL = "buyer@example.com";
const CODE = "424242";
const KEY_A = "a1b2c3d4e5f6", KEY_B = "0f0e0d0c0b0a";
const newKey = (n) => `a402_${String(n).padStart(2, "0")}${"N".repeat(38)}`;
const state = { balances: [], issued: 0, calls: [], codeMode: "ok", fresh: true, signedOut: 0, refusal: null };
const reset = (over = {}) => Object.assign(state, { balances: [{ keyId: KEY_A, balanceUsd: 9.5, disabled: false, refund: null }], issued: 0, calls: [], codeMode: "ok", fresh: true, signedOut: 0, refusal: null }, over);

const stub = createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => { raw += c; });
  req.on("end", () => {
    const u = new URL(req.url, "http://stub");
    let body = {};
    try { body = raw ? JSON.parse(raw) : {}; } catch { body = {}; }
    const cookies = Object.fromEntries(String(req.headers.cookie || "").split(/;\s*/).filter(Boolean).map((p) => p.split("=")));
    const send = (status, doc, headers = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(doc)); };
    const origin = `http://127.0.0.1:${stub.address().port}`;
    state.calls.push(`${req.method} ${u.pathname}`);
    if (u.pathname.startsWith("/credits/account") && req.method === "POST" && req.headers.origin !== origin) return send(403, { error: "This request must come from the balance page." });
    if (u.pathname === "/credits/account/sign-in") {
      if (body.email !== EMAIL) return send(400, { error: "Enter your email address." });
      return send(200, { ok: true, message: "If that address can sign in, a six-digit code is on its way." }, { "set-cookie": "a402_acct_code=pending1; Path=/credits/account; HttpOnly; SameSite=Strict; Max-Age=900" });
    }
    if (u.pathname === "/credits/account/sign-in/code") {
      if (cookies.a402_acct_code !== "pending1") return send(400, { error: "That code has expired or was already used. Ask for a new one.", restart: true });
      if (state.codeMode === "spent") return send(400, { error: "That code no longer works. Ask for a new one.", restart: true }, { "set-cookie": "a402_acct_code=; Path=/credits/account; Max-Age=0" });
      if (state.codeMode === "locked") return send(429, { error: "Too many tries. Wait a while, then ask for a new code.", restart: true }, { "retry-after": "600" });
      if (body.code !== CODE) return send(400, { error: "That code did not match. Check the email and try again." });
      return send(200, { ok: true }, { "set-cookie": ["a402_acct=sess1; Path=/credits/account; HttpOnly; SameSite=Strict; Max-Age=86400", "a402_acct_code=; Path=/credits/account; Max-Age=0"] });
    }
    if (u.pathname === "/credits/account/session.json") {
      if (cookies.a402_acct !== "sess1") return send(401, { error: "Sign in to manage your balance." });
      return send(200, { email: EMAIL, balances: state.balances });
    }
    if (u.pathname === "/credits/account/new-key") {
      if (cookies.a402_acct !== "sess1") return send(401, { error: "Sign in to manage your balance." });
      if (!state.fresh) return send(403, { status: "sign_in_again", error: "Issuing a new key needs a fresh sign-in." });
      const b = state.balances.find((x) => x.keyId === body.key);
      if (!b) return send(404, { status: "unknown", error: "No balance with that id is on this account." });
      state.issued++;
      state.issuedFor = b.keyId;
      return send(200, { status: "issued", key: newKey(state.issued), keyId: b.keyId, balanceUsd: b.balanceUsd });
    }
    if (u.pathname === "/credits/account/sign-out") { state.signedOut++; return send(200, { ok: true }, { "set-cookie": "a402_acct=; Path=/credits/account; Max-Age=0" }); }
    // The catalog a started server reads, and one paid tool behind the credits gate.
    if (u.pathname === "/api/pricing") return send(200, { credits: { onSale: true, buy: `${origin}/credits` }, payment: { network: "base", networks: ["base"] }, endpoints: [
      { slug: "free-tool", name: "Free tool", method: "GET", path: "/api/free-tool", price: "$0.001", description: "A pure-CPU tool.", category: "util", computePayable: true },
      { slug: "paid-tool", name: "Paid tool", method: "GET", path: "/api/paid-tool", price: "$0.002", description: "A tool that reaches the network.", category: "util", computePayable: false, creditsPay: true },
    ] });
    if (u.pathname === "/openapi.json") return send(200, { paths: {} });
    if (u.pathname === "/api/skill-packs.json") return send(200, { packs: [] });
    if (u.pathname === "/api/paid-tool") {
      if (!req.headers.authorization) return send(402, {});
      state.sentKey = String(req.headers.authorization).replace(/^Bearer /, "");
      return state.refusal ? send(402, state.refusal) : send(200, { ok: true, paidBy: "credits" });
    }
    send(404, { error: "not found" });
  });
});
await new Promise((r) => stub.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${stub.address().port}`;

const dirs = [];
const freshDir = () => { const d = mkdtempSync(join(tmpdir(), "a402-login-")); dirs.push(d); return d; };
/** Run login with `lines` typed in order; returns { code, out, dir, opened }. */
async function login(lines, { argv = [], dir = freshDir(), env = {} } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  let out = "";
  output.on("data", (c) => { out += c; });
  input.end(lines.map((l) => `${l}\n`).join(""));
  const opened = [];
  const code = await runLogin({ argv, input, output, env: { AGENT402_URL: BASE, AGENT402_KEY_STORE: "file", AGENT402_CONFIG_DIR: dir, ...env }, open: (url) => { opened.push(url); return true; } });
  return { code, out, dir, opened };
}
const stored = (dir) => readStoredKey({ kind: "file", dir, slot: CREDITS_SLOT });

try {
  // ---- the usage -----------------------------------------------------------
  ok(/never asks for a card/.test(loginUsage({})) && /stops working at once/.test(loginUsage({})) && /--show/.test(loginUsage({})) && /--no-open/.test(loginUsage({})), "login --help says no card is asked for, what happens to the earlier key, and names --show and --no-open");
  { const own = loginUsage({ AGENT402_URL: "https://tools.example.org" }, "linux"); ok(own.includes("https://tools.example.org/credits") && own.startsWith("Usage: AGENT402_URL=https://tools.example.org npx -y") && !own.includes("agent402.tools"), "login --help names the configured server"); }
  ok(loginBaseOf({ AGENT402_URL: "http://example.com" }) === null && loginBaseOf({}) === "https://agent402.tools" && loginBaseOf({ AGENT402_URL: BASE }) === BASE && loginBaseOf({ AGENT402_BASE_URL: BASE }) === BASE, "a sign-in is sent only over https, or to this computer");

  // ---- the happy path ------------------------------------------------------
  {
    reset();
    const r = await login([EMAIL, CODE, "yes"]);
    const key = stored(r.dir);
    ok(r.code === 0 && key === newKey(1) && state.issuedFor === KEY_A, `email, code and yes store a new key for the balance (exit ${r.code})`);
    ok(!r.out.includes(key) && !/a402_[A-Za-z0-9_-]{32,}/.test(r.out), "the key is never printed");
    ok(/stops working at once/.test(r.out) && /Type yes/.test(r.out), "it says the earlier key stops working and asks first");
    ok(!/card number|expiry|cvc/i.test(r.out) && /never asks for a card/.test(r.out), "it asks for no card");
    const st = statSync(join(r.dir, CREDITS_SLOT.fileName));
    ok((st.mode & 0o777) === 0o600 && readFileSync(join(r.dir, CREDITS_SLOT.fileName), "utf8").trim() === key, "the file store keeps it in its own file, mode 0600");
    ok(!existsSync(join(r.dir, KEY_FILE_NAME)) && readStoredKey({ kind: "file", dir: r.dir }) === null, "the wallet key's slot is untouched");
    ok(state.signedOut === 1 && state.calls.join(" | ") === "POST /credits/account/sign-in | POST /credits/account/sign-in/code | GET /credits/account/session.json | POST /credits/account/new-key | POST /credits/account/sign-out", `it uses the balance page's own routes, then signs out (${state.calls.join(" | ")})`);
    ok(/Restart your MCP client/.test(r.out) && r.out.includes(`${BASE}/credits/account`), "it says what to do next and where the balance is");
    ok(r.out.includes(`So that the server looks for this key in the same place, put the same settings in your MCP client's config (the env of its agent402 entry): AGENT402_CONFIG_DIR=${r.dir} and AGENT402_KEY_STORE=file.`), `a key kept in a place of its own comes with the settings that lead to it (${r.out.slice(-700)})`);

    // The server reads the stored key at start.
    const e = { ...process.env, AGENT402_URL: BASE, AGENT402_KEY_STORE: "file", AGENT402_CONFIG_DIR: r.dir, AGENT402_TELEMETRY: "off" };
    for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY", "AGENT402_CREDITS_KEY"]) delete e[k];
    const c = new Client({ name: "agent402-login-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(HERE, "index.js")], env: e, stderr: "pipe" }));
    try {
      const info = await c.callTool({ name: "payment.info", arguments: {} });
      const doc = info.structuredContent || JSON.parse(info.content[0].text);
      ok(doc.mode === "credits" && doc.credits?.configured === true && !JSON.stringify(info).includes(key), `a started server pays from the stored key and never shows it (mode ${doc.mode})`);
      const paid = await c.callTool({ name: "catalog.call", arguments: { slug: "paid-tool", params: {} } });
      ok(!paid.isError && state.sentKey === key, "a paid call is sent with the stored key");

      // ---- what a refused credits call says, reason by reason --------------
      const said = async (refusal) => { state.refusal = refusal; const p = await c.callTool({ name: "catalog.call", arguments: { slug: "paid-tool", params: {} } }); return { p, t: p.content.map((x) => x.text || "").join("\n") }; };
      const page = `${BASE}/credits/account`;
      let x = await said({ error: "Insufficient credits: this call costs $0.002 and the key holds $0.001.", reason: "insufficient", balanceUsd: 0.001, priceUsd: 0.002, topup: `${BASE}/credits` });
      ok(x.p.isError && x.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and the balance is too low for it. The balance is $0.001. The credits balance was not charged for this call`) && x.t.includes(`signed in at ${page}`), `out of credits: what happened, no charge, the balance, the one-step top-up page (${x.t.slice(0, 260)})`);
      ok(x.p.structuredContent?.charged === false && x.p.structuredContent.creditsRefusal.balancePage === page && x.p.structuredContent.creditsRefusal.balanceUsd === 0.001, "and the same in fields");
      x = await said({ error: "Unknown credits key.", reason: "unknown", balanceUsd: null, priceUsd: 0.002, topup: `${BASE}/credits` });
      ok(/does not recognize the credits key stored by `npx agent402-mcp login`/.test(x.t) && /credits balance was not charged/.test(x.t) && /agent402-mcp@[0-9.]+ login/.test(x.t) && x.t.includes(`${BASE}/credits`), `an unknown key says so in words and how to get a working one (${x.t.slice(0, 200)})`);
      x = await said({});
      ok(/did not accept the credits key/.test(x.t) && /credits balance was not charged/.test(x.t) && /login/.test(x.t), "a bare payment request for a key that was sent says the key was not accepted, in words");
      x = await said({ error: "This credits key is disabled.", reason: "disabled", priceUsd: 0.002 });
      ok(/switched off/.test(x.t) && x.t.includes(page) && /credits balance was not charged/.test(x.t), "a disabled key says so and points at the balance page");
      x = await said({ error: "x", reason: "over_daily_limit", limitUsd: 1, priceUsd: 0.002, balanceUsd: 5 });
      ok(/daily limit of \$1 set on this balance/.test(x.t) && !/you set/.test(x.t) && /The balance is \$5\./.test(x.t) && !/Add credits by card/.test(x.t), "a limit the holder set is named as a limit, not as a need to buy more");
      x = await said({ error: "x", reason: "category_blocked", category: "ai", categoryLabel: "AI and compute", charged: false, priceUsd: 0.002, balanceUsd: 5 });
      ok(x.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and it is in the topic "AI and compute", which the "May not buy" list on this balance blocks. The balance is $5. The credits balance was not charged for this call`) && x.t.includes(`Change the list at ${page}.`) && !/Add credits by card/.test(x.t) && x.p.structuredContent.creditsRefusal.reason === "category_blocked", `a category the holder blocked is named as the list's doing, not as a need to buy more (${x.t.slice(0, 260)})`);
      x = await said({ error: "x", reason: "category_blocked", category: "crypto", categoryLabel: "Crypto and onchain data", categoryAlso: true, charged: false, priceUsd: 0.002, balanceUsd: 5 });
      const y = await said({ error: "x", reason: "category_blocked", category: "crypto", categoryLabel: "Crypto and onchain data", categoryAlso: true, blockedTool: "crypto-price", blockedToolOptional: true, charged: false, priceUsd: 0.002, balanceUsd: 5 });
      ok(x.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and for the "May not buy" list, it also counts as "Crypto and onchain data", a topic this balance blocks.`) && y.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and it can use crypto-price or its data, which for the "May not buy" list also counts as "Crypto and onchain data", a topic this balance blocks.`), `a tool refused for a topic it also counts under says so (${x.t.slice(0, 200)})`);
      x = await said({ error: "x", reason: "category_blocked", category: "time", categoryLabel: "Time and scheduling", blockedTool: "time-convert", charged: false, priceUsd: 0.002, balanceUsd: 5 });
      ok(x.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and it uses time-convert or its data, which is in the topic "Time and scheduling", which the "May not buy" list on this balance blocks.`), `a tool refused for a tool it runs names that tool and its topic (${x.t.slice(0, 200)})`);
      x = await said({ error: "x", reason: "category_blocked", category: "ai", charged: false, priceUsd: 0.002 });
      ok(/and it is in a topic the "May not buy" list on this balance blocks\./.test(x.t) && x.t.includes(`Change the list at ${page}.`) && !/Add credits by card/.test(x.t), "and the same from a server that names no label");
      x = await said({ error: "x", reason: "approval_required", approvalState: "waiting", approvalId: "ap_0123456789abcdef", expiresAt: "2026-12-29T12:15:00.000Z", limitUsd: 0.001, charged: false, priceUsd: 0.002, balanceUsd: 5 });
      ok(x.t.startsWith(`Not run: "paid-tool" costs $0.002 a call and it is above the "Ask me above" amount of $0.001 set on this balance, so it waits for the person who holds the balance to approve it. The balance is $5. The credits balance was not charged for this call`) && x.t.includes(`They approve or decline it signed in at ${page}. Once it is approved, call the tool again within 10 minutes with the same input; the request ends at 2026-12-29T12:15:00.000Z. A changed input is asked about again.`) && !/Add credits by card/.test(x.t), `a call that waits for approval says who approves it, where, and to send the same call again (${x.t.slice(0, 300)})`);
      x = await said({ error: "x", reason: "approval_required", approvalState: "approved", charged: false, priceUsd: 0.002 });
      ok(/its approval was just given on the balance page\./.test(x.t) && /Call the tool again now with the same input/.test(x.t) && !/Add credits by card/.test(x.t), "an approval given a moment ago says to call again now");
      x = await said({ error: "x", reason: "approval_denied", charged: false, priceUsd: 0.002 });
      ok(/the person who holds the balance declined it\./.test(x.t) && /Do not send it again unless they ask you to\./.test(x.t) && !/Add credits by card/.test(x.t), "a declined call says so and is not to be sent again");
      x = await said({ error: "x", reason: "approval_unavailable", limitUsd: 0.001, charged: false, priceUsd: 0.002 });
      ok(/set on this balance, and the person who holds it cannot be asked right now\./.test(x.t) && x.t.includes(`the amount can be changed at ${page}.`) && !/Add credits by card/.test(x.t), "a call that cannot be asked about says so, not to buy more");
      x = await said({ error: "This tool keeps its data under the wallet that pays for it, so a credits key cannot pay for it. It takes a payment from a wallet over x402. Your credits still pay the other paid tools.", reason: "identity-bound", charged: false });
      ok(/credits do not pay this tool/.test(x.t) && /your credits still pay the other paid tools/.test(x.t), "a tool credits do not pay says so and that the credits still work elsewhere");
      state.refusal = null;
    } finally { await c.close(); }
  }

  // ---- --show, --yes, --email ------------------------------------------------
  {
    reset();
    const r = await login([CODE], { argv: ["--email", EMAIL, "--yes", "--show"] });
    ok(r.code === 0 && r.out.includes(stored(r.dir)) && (r.out.match(/a402_/g) || []).length === 1, "--show prints the key once; --email and --yes answer the questions");
  }

  // ---- what a balance holds is cut to cents, never rounded up -----------------
  {
    reset({ balances: [{ keyId: KEY_A, balanceUsd: 1.996 }, { keyId: KEY_B, balanceUsd: 4.35 }] });
    const r = await login([EMAIL, CODE, "1", "yes"]);
    ok(r.out.includes(`${KEY_A}: $1.99`) && r.out.includes(`${KEY_B}: $4.35`) && r.out.includes(`Balance ${KEY_A} holds $1.99.`) && !r.out.includes("$2.00"), "$1.996 reads $1.99 in the list and the line after it");
  }

  // ---- wrong code, then the right one; a spent code stops --------------------
  {
    reset();
    const r = await login([EMAIL, "000000", CODE, "yes"]);
    ok(r.code === 0 && /did not match/.test(r.out) && stored(r.dir) === newKey(1), "a wrong code is said plainly and asked again");
    reset({ codeMode: "spent" });
    const s = await login([EMAIL, CODE, "yes"]);
    ok(s.code === 1 && /no longer works/.test(s.out) && /Run login again for a new code/.test(s.out) && stored(s.dir) === null && state.issued === 0, "a spent code stops the run with nothing issued or stored");
    reset({ codeMode: "locked" });
    const l = await login([EMAIL, CODE]);
    ok(l.code === 1 && /Too many tries/.test(l.out) && stored(l.dir) === null, "a lockout is said in plain words");
    reset();
    const b = await login(["nobody@example.com"]);
    ok(b.code === 1 && /Enter your email address/.test(b.out) && /Nothing was stored/.test(b.out), "an address the service refuses is said in its own words");
  }

  // ---- no balance: the credits link, no card, nothing stored -----------------
  {
    reset({ balances: [] });
    const r = await login([EMAIL, CODE]);
    ok(r.code === 1 && r.out.includes(`Credits are sold by card in the browser, where packs are on sale: ${BASE}/credits`) && /No card is asked for here/.test(r.out) && stored(r.dir) === null && state.issued === 0, `with no balance it prints the /credits link and exits non-zero (${r.code})`);
    ok(r.opened.length === 0 && state.signedOut === 1, "with no terminal the browser is not opened, and the run signs out");
    reset({ balances: [{ keyId: KEY_A, balanceUsd: 0 }, { keyId: KEY_B, balanceUsd: 4, disabled: true }] });
    const z = await login([EMAIL, CODE]);
    ok(z.code === 1 && /holds no credits|no credits balance/.test(z.out) && state.issued === 0, "an empty or switched-off balance is not given a new key");
  }

  // ---- a declined or missing yes changes nothing ------------------------------
  {
    reset();
    const dir = freshDir();
    const first = await login([EMAIL, CODE, "yes"], { dir });
    const before = stored(dir);
    const r = await login([EMAIL, CODE, "no"], { dir });
    ok(first.code === 0 && r.code === 1 && state.issued === 1 && stored(dir) === before && /the current key still works/.test(r.out), "a declined yes issues nothing and leaves the stored key as it was");
    const q = await login([EMAIL, CODE], { dir });
    ok(q.code === 1 && state.issued === 1 && stored(dir) === before, "no answer (input ended) is a no");
    reset({ fresh: false });
    const old = await login([EMAIL, CODE, "yes"]);
    ok(old.code === 1 && /too old to issue a key/.test(old.out) && stored(old.dir) === null, "a sign-in too old to issue a key says so, with nothing stored");
  }

  // ---- several balances -------------------------------------------------------
  {
    const two = [{ keyId: KEY_A, balanceUsd: 9.5 }, { keyId: KEY_B, balanceUsd: 20, starter: false }];
    reset({ balances: two });
    const r = await login([EMAIL, CODE, "2", "yes"]);
    ok(r.code === 0 && state.issuedFor === KEY_B && /more than one balance/.test(r.out), "with several balances one is picked by number");
    reset({ balances: two });
    const n = await login([EMAIL, CODE], { argv: ["--balance", KEY_A, "--yes"] });
    ok(n.code === 0 && state.issuedFor === KEY_A, "--balance names it");
    reset({ balances: two });
    const bad = await login([EMAIL, CODE], { argv: ["--balance", "ffffffffffff", "--yes"] });
    ok(bad.code === 1 && state.issued === 0 && /No open balance/.test(bad.out), "an id that is not on the email issues nothing");
  }

  // ---- the store is off, an unknown flag --------------------------------------
  {
    reset();
    const off = await login([EMAIL, CODE, "yes"], { env: { AGENT402_KEY_STORE: "off" } });
    ok(off.code === 1 && state.calls.length === 0 && /nowhere to keep the key/.test(off.out), "with the key store off nothing is sent");
    const flag = await login([], { argv: ["--card"] });
    ok(flag.code === 1 && state.calls.length === 0 && /unknown option --card/.test(flag.out), "an unknown option is named and nothing is sent");
  }

  // ---- with no way to pay set, the card leads ---------------------------------
  {
    reset();
    const e = { ...process.env, AGENT402_URL: BASE, AGENT402_KEY_STORE: "off", AGENT402_CONFIG_DIR: freshDir(), AGENT402_TELEMETRY: "off", AGENT402_CREDITS_KEY: "a402_too short" };
    for (const k of ["AGENT_KEY", "SOLANA_AGENT_KEY"]) delete e[k];
    const c = new Client({ name: "agent402-login-test", version: "0.0.0" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [join(HERE, "index.js")], env: e, stderr: "pipe" }));
    try {
      const p = await c.callTool({ name: "catalog.call", arguments: { slug: "paid-tool", params: {} } });
      const t = p.content.map((x) => x.text || "").join("\n");
      ok(p.isError && /AGENT402_CREDITS_KEY is set, but it is not a credits key/.test(t) && /a space or a line break inside it/.test(t) && !t.includes("a402_too") && !String(state.sentKey).includes("a402_too"), "a key that is not a credits key is named as the problem, with the space inside it, never sent and never printed");
      ok(t.indexOf("Pay by card") > 0 && t.indexOf("Pay by card") < t.indexOf("wallet new") && !/requires? a (USDC )?wallet/i.test(t), "the refusal names the card before the wallet");
      const info = await c.callTool({ name: "payment.info", arguments: {} });
      const doc = info.structuredContent || JSON.parse(info.content[0].text);
      ok(doc.needPayment === 1 && doc.creditsPay === 1 && doc.walletOnly === 0 && doc.needPaymentHow.creditsPay === 1 && doc.needPaymentHow.walletOnly === 0 && /^Pay by card/.test(doc.note) && /keyProblem/.test(JSON.stringify(doc.credits)), "payment.info counts the tools that need payment, leads with the card and names the key problem");
    } finally { await c.close(); }
  }
} finally {
  await new Promise((r) => stub.close(r));
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

if (failed) { console.error(`agent402-mcp login: ${failed} failed, ${passed} passed`); process.exit(1); }
console.log(`agent402-mcp login: ${passed} checks passed`);
