#!/usr/bin/env node
// An owner's SPL token accounts are read in one place
// (src/solana-token-accounts.js). Agave 4.5 deprecates the validator's scan
// methods and 5.0 removes them, and a public lane already refuses the scan:
// while a lane serves getTokenAccountsByOwner the read is that call unchanged,
// and on a lane that does not, a mint-filtered read becomes a getAccountInfo
// of the owner's associated token account in the same list shape. A read by
// program id has no such address and fails as the lane's refusal does. Every
// call site reads through the helper, and a site that needs every account of
// the mint (the wallet-keyed balance, the payer's sum) reads the associated
// account alone as unknown. Offline: every RPC answer is a stub.
//
//   node scripts/test-solana-token-accounts.js
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { readFileSync, readdirSync } from "node:fs";
import { findAssociatedTokenPda } from "@solana-program/token";
import * as kit from "@solana/kit";

const H = await import("../src/solana-token-accounts.js");
const { tokenAccountsByOwner, tokenAccountsRequest, scanMethodGone, associatedTokenAccount, TOKEN_ACCOUNTS_METHOD, SPL_TOKEN_PROGRAM, SPL_TOKEN_2022_PROGRAM } = H;

let pass = 0, fail = 0;
const ok = (c, m) => { c ? pass++ : fail++; console.log(`${c ? "ok" : "FAIL"} - ${m}`); };

const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const newOwner = async () => String((await kit.generateKeyPairSigner()).address);
const OWNER = await newOwner();
const ATA = String((await findAssociatedTokenPda({ owner: kit.address(OWNER), mint: kit.address(MINT), tokenProgram: kit.address(SPL_TOKEN_PROGRAM) }))[0]);
const tokenAccount = (owner, amount, mint = MINT) => ({ lamports: 2039280, owner: SPL_TOKEN_PROGRAM, data: { program: "spl-token", parsed: { type: "account", info: { mint, owner, state: "initialized", tokenAmount: { amount: String(amount), decimals: 6, uiAmount: Number(amount) / 1e6 } } } } });
const rpcError = (code, message) => Object.assign(new Error(message), { code });
const GONE = () => rpcError(-32601, "Method not found");
const INDEXED = () => rpcError(-32602, "Indexed requests require a personal token. Get one at: https://rpc.example/keys");

// A lane as a caller: `scan` is what the scan answers (a result, or a function that throws), `accounts` what
// getAccountInfo holds by address.
const lane = ({ scan, accounts = {} }) => {
  const asked = [];
  const call = async (method, params) => {
    asked.push({ method, params });
    if (method === TOKEN_ACCOUNTS_METHOD) { if (typeof scan === "function") throw scan(); return scan; }
    if (method === "getAccountInfo") return { context: { slot: 7 }, value: accounts[params[0]] ?? null };
    throw new Error(`unexpected ${method}`);
  };
  return { call, asked };
};

// --- the request, and what counts as a lane that does not serve the scan ---
{
  const r = tokenAccountsRequest(OWNER, { mint: MINT });
  ok(r.method === "getTokenAccountsByOwner" && JSON.stringify(r.params) === JSON.stringify([OWNER, { mint: MINT }, { encoding: "jsonParsed" }]), "the request is the scan method with the owner, the filter and jsonParsed");
  ok(scanMethodGone(GONE()) && scanMethodGone(INDEXED()) && scanMethodGone(new Error("Solana RPC error: Method not found")) && scanMethodGone(new Error('all 2 RPCs failed - a: timeout | b: {"code":-32601,"message":"Method not found"}')) && scanMethodGone({ rpcCode: -32601 }), "a -32601, its message, a public lane's indexed-request refusal and a lane list that holds one all read as not served");
  for (const e of [new Error("Solana RPC HTTP 429"), new Error("The operation was aborted due to timeout"), rpcError(-32602, "Invalid param: WrongSize"), rpcError(-32005, "Node is behind"), new Error("fetch failed"), null, undefined])
    ok(!scanMethodGone(e), `control: ${e ? e.message : e} is not a lane without the scan`);
  ok(await associatedTokenAccount(OWNER, MINT) === ATA && await associatedTokenAccount(OWNER, MINT, SPL_TOKEN_2022_PROGRAM) !== ATA, "the associated account is the token program's derived address for the owner and the mint");
  // The derivation is this module's own (node:crypto, no package): held equal to the token program library's
  // over many owners, two mints and both token programs, so every bump a hash needs is met.
  let same = 0, tried = 0;
  for (let i = 0; i < 300; i++) {
    const o = await newOwner(), mint = i % 2 ? MINT : "So11111111111111111111111111111111111111112", program = i % 3 ? SPL_TOKEN_PROGRAM : SPL_TOKEN_2022_PROGRAM;
    const theirs = String((await findAssociatedTokenPda({ owner: kit.address(o), mint: kit.address(mint), tokenProgram: kit.address(program) }))[0]);
    tried++; if (await associatedTokenAccount(o, mint, program) === theirs) same++;
  }
  ok(same === tried && tried === 300, `the derived address equals the library's for ${same} of ${tried} owners`);
  ok(await associatedTokenAccount("69832wFY2aYeF7RiFKqGXqkGpEBS5ubQWRCcww7oQpNg", MINT) === "AMfsXxVtz2Wta7Jp1FiN76knML3SekD6HjN7imDMxkxN", "a mainnet owner's address is the one its lane's scan lists (read 2026-12-25)");
  for (const bad of ["", "0x1234", "not an address", "l".repeat(44), "z".repeat(44)]) ok(await associatedTokenAccount(bad, MINT).then(() => false, () => true), `an owner that is no Solana address is refused (${bad.slice(0, 16) || "empty"})`);
  ok(!/from\s+["'][^."'n]|import\(\s*["'][^."'n]/.test(readFileSync(new URL("../src/solana-token-accounts.js", import.meta.url), "utf8")), "the helper imports no package, so a script in a job that installs none can read through it");
}

// --- a lane that serves the scan: one call, every account it lists, the associated one first ---
{
  const answer = { context: { slot: 1 }, value: [{ pubkey: "AuxAccount1111111111111111111111111111111111", account: tokenAccount(OWNER, 5) }, { pubkey: ATA, account: tokenAccount(OWNER, 9) }] };
  const l = lane({ scan: answer });
  const r = await tokenAccountsByOwner(l.call, OWNER, { mint: MINT });
  ok(r.context === answer.context && r.value.length === 2 && r.value[0] === answer.value[1] && r.value[1] === answer.value[0] && l.asked.length === 1 && l.asked[0].method === "getTokenAccountsByOwner" && r.associatedOnly === undefined, "served: one scan call, every account of the mint with the associated one first, unmarked");
  const none = lane({ scan: { context: { slot: 1 }, value: [] } });
  ok((await tokenAccountsByOwner(none.call, OWNER, { mint: MINT })).value.length === 0 && none.asked.length === 1, "served with no account: the empty list, and no second read");
  const byProgram = lane({ scan: answer });
  await tokenAccountsByOwner(byProgram.call, OWNER, { programId: SPL_TOKEN_PROGRAM });
  ok(JSON.stringify(byProgram.asked[0].params[1]) === JSON.stringify({ programId: SPL_TOKEN_PROGRAM }), "a read by program id sends the program filter");
}

// --- a lane that does not: the associated account, in the list's shape ---
for (const [name, scan] of [["method not found", GONE], ["indexed requests refused", INDEXED]]) {
  const l = lane({ scan, accounts: { [ATA]: tokenAccount(OWNER, 1250000) } });
  const r = await tokenAccountsByOwner(l.call, OWNER, { mint: MINT });
  ok(l.asked.length === 2 && l.asked[1].method === "getAccountInfo" && l.asked[1].params[0] === ATA && l.asked[1].params[1].encoding === "jsonParsed", `${name}: the second read is getAccountInfo of the owner's associated account`);
  ok(r.associatedOnly === true && r.value.length === 1 && r.value[0].pubkey === ATA && r.value[0].account.data.parsed.info.tokenAmount.amount === "1250000" && r.context?.slot === 7, `${name}: the answer is a list of that one account with its balance, marked associatedOnly`);
  const empty = lane({ scan });
  const e = await tokenAccountsByOwner(empty.call, OWNER, { mint: MINT });
  ok(e.associatedOnly === true && Array.isArray(e.value) && e.value.length === 0, `${name}: no account at the address is the empty list`);
  const other = await newOwner();
  const wrong = lane({ scan, accounts: { [ATA]: tokenAccount(other, 99) } });
  ok((await tokenAccountsByOwner(wrong.call, OWNER, { mint: MINT })).value.length === 0, `${name}: an account at the address that names another owner is not the owner's`);
  const wrongMint = lane({ scan, accounts: { [ATA]: tokenAccount(OWNER, 99, "So11111111111111111111111111111111111111112") } });
  ok((await tokenAccountsByOwner(wrongMint.call, OWNER, { mint: MINT })).value.length === 0, `${name}: an account of another mint is not counted`);
  const program = lane({ scan });
  const refused = await tokenAccountsByOwner(program.call, OWNER, { programId: SPL_TOKEN_PROGRAM }).then(() => null, (x) => x);
  ok(refused !== null && scanMethodGone(refused) && program.asked.length === 1, `${name}: a read by program id fails as the lane refused it, with no second read`);
}
for (const e of [new Error("Solana RPC HTTP 429"), new Error("The operation was aborted due to timeout"), rpcError(-32602, "Invalid param: WrongSize")]) {
  const l = lane({ scan: () => e });
  const got = await tokenAccountsByOwner(l.call, OWNER, { mint: MINT }).then(() => null, (x) => x);
  ok(got === e && l.asked.length === 1, `control: ${e.message} is thrown as it came, and nothing else is read`);
}

// --- the call sites, through their own callers ---
const json = (body) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
{
  // The router's Solana buyer: the settlement count reads signatures at the associated account.
  const { solanaInboundCount } = await import("../src/solana-buyer.js");
  const asked = [];
  const fetchImpl = (served) => async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    asked.push({ method, params });
    if (method === "getTokenAccountsByOwner") return json(served ? { jsonrpc: "2.0", id: 1, result: { value: [{ pubkey: ATA, account: tokenAccount(OWNER, 1) }] } } : { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Indexed requests require a personal token." } });
    if (method === "getAccountInfo") return json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 3 }, value: params[0] === ATA ? tokenAccount(OWNER, 1) : null } });
    if (method === "getSignaturesForAddress") return json({ jsonrpc: "2.0", id: 1, result: [] });
    return json({ jsonrpc: "2.0", id: 1, result: null });
  };
  const served = await solanaInboundCount(OWNER, { fetchImpl: fetchImpl(true) });
  const servedCalls = asked.map((a) => a.method).join();
  asked.length = 0;
  const refused = await solanaInboundCount(OWNER, { fetchImpl: fetchImpl(false) });
  ok(served === 0 && servedCalls === "getTokenAccountsByOwner,getSignaturesForAddress", `buyer, scan served: the same two reads as before (${servedCalls})`);
  ok(refused === 0 && asked.map((a) => a.method).join() === "getTokenAccountsByOwner,getAccountInfo,getSignaturesForAddress" && asked[2].params[0] === ATA, `buyer, scan refused: the signatures are read at the associated account (${asked.map((a) => a.method).join()})`);
}
{
  // The wallet-keyed balance is an upper bound over every account of the mint: the associated account alone is unknown.
  const { readRailBalance } = await import("../src/rail-cover.js");
  const realFetch = globalThis.fetch;
  const asked = [];
  let mode = "served";
  globalThis.fetch = async (_url, init) => {
    const j = JSON.parse(init?.body || "{}");
    asked.push(j.method);
    if (j.method === "getTokenAccountsByOwner") return mode === "served" ? json({ jsonrpc: "2.0", id: 1, result: { value: [{ pubkey: ATA, account: tokenAccount(OWNER, 4000) }, { pubkey: "Aux", account: tokenAccount(OWNER, 9000) }] } }) : json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    if (j.method === "getAccountInfo") return json({ jsonrpc: "2.0", id: 1, result: { context: { slot: 3 }, value: tokenAccount(OWNER, 4000) } });
    return json({ jsonrpc: "2.0", id: 1, result: null });
  };
  try {
    const terms = { rail: "svm", byOwner: true, payer: OWNER, owner: OWNER, asset: MINT, atomic: 1000n };
    const served = await readRailBalance(terms);
    ok(served === 9000n, `cover read, scan served: the largest account of the mint, as before (${served})`);
    mode = "gone"; asked.length = 0;
    const gone = await readRailBalance(terms);
    ok(gone === null && asked.includes("getAccountInfo"), `cover read, scan refused: the associated account alone reads unknown, never a smaller balance (${gone})`);
  } finally { globalThis.fetch = realFetch; }
}
{
  // The payer's sum for a refusal's explanation: unknown from the associated account alone.
  const src = readFileSync(new URL("../src/svm-clarify.js", import.meta.url), "utf8");
  ok(/accounts\?\.associatedOnly \? null : accounts\?\.value/.test(src), "the payer's sum is not made from the associated account alone");
}

// --- every site reads through the helper ---
{
  const ALLOWED = new Set(["src/solana-token-accounts.js", "src/capped-body.js", "src/changelog.js", "src/solana-history-rpc.js"]);
  const NOTE_ONLY = new Set(["src/solana-history-rpc.js", "src/changelog.js"]);
  const walk = (dir) => readdirSync(new URL(`../${dir}/`, import.meta.url), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "generated" || e.name === "lib" ? [] : walk(`${dir}/${e.name}`)) : /\.(?:js|mjs)$/.test(e.name) ? [`${dir}/${e.name}`] : []));
  const callers = [];
  for (const f of [...walk("src"), ...walk("scripts").filter((p) => !/\/test-|\/lib\//.test(p))]) {
    const text = readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
    if (!text.includes("getTokenAccountsByOwner")) continue;
    if (!ALLOWED.has(f)) callers.push(f);
    else if (NOTE_ONLY.has(f) && /["'`]getTokenAccountsByOwner["'`]/.test(text.replace(/`[^`\n]*getTokenAccountsByOwner[^`\n]*`/g, "").replace(/"[^"\n]{60,}"/g, ""))) callers.push(f);
  }
  ok(callers.length === 0, `no module or script outside the helper writes the scan method (${callers.join(", ") || "none"})`);
  const users = [...walk("src"), ...walk("scripts")].filter((f) => /tokenAccountsByOwner\(/.test(readFileSync(new URL(`../${f}`, import.meta.url), "utf8")) && f !== "src/solana-token-accounts.js" && !/\/test-/.test(f));
  ok(users.length >= 11, `the sites that read an owner's token accounts call the helper (${users.length}: ${users.map((u) => u.split("/").pop()).join(", ")})`);
}

// Anyone may open a second account of the mint in the owner's name, and a node may list it first.
{
  const M = await import("../src/solana-token-accounts.js");
  const owner = "DHyrhyf9BdD5YGzkUUyfvMNRwmFBWYPcTjVkLsfkgLkf", mint = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
  const own = await M.associatedTokenAccount(owner, mint);
  const list = (...keys) => async () => ({ context: { slot: 1 }, value: keys.map((pubkey) => ({ pubkey })) });
  const keys = async (call, filter = { mint }) => (await M.tokenAccountsByOwner(call, owner, filter)).value.map((a) => a.pubkey).join();
  ok(await keys(list("stranger1", "stranger2", own)) === `${own},stranger1,stranger2`, "the owner's associated account comes first, whatever a node lists first");
  ok(await keys(list("other1", "other2")) === "other1,other2" && await keys(list(own, "other1")) === `${own},other1`, "any other list is answered as it came");
  ok(await keys(list("p1", own), { programId: M.SPL_TOKEN_PROGRAM }) === `p1,${own}`, "a whole portfolio keeps the node's order");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
