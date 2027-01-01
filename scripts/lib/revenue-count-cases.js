// The cases behind scripts/test-revenue-count.js (file mode) and
// scripts/test-revenue-count-pg.js (the state database): one set of checks,
// both stores. The Solana node is a stub on globalThis.fetch; nothing here
// reaches a chain.
import { readFileSync } from "node:fs";
import { associatedTokenAccount } from "../../src/solana-token-accounts.js";
import { revenuePage, railThroughput, publicRevenueBody } from "../../src/revenue-live.js";

/** A purchase older than the sales ledger: set in REVENUE_EARLIER_PURCHASES before the ledger loads. */
export const EARLIER_PURCHASE = `0x${"9".repeat(64)}`;
export const SOL_WALLET = "So1Treasury1111111111111111111111111111111";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const ACCOUNT = await associatedTokenAccount(SOL_WALLET, USDC_MINT);
const T0 = Math.floor(Date.UTC(2026, 10, 8) / 1000);

/** A Solana node over `chain.sigs` (oldest first): `[{ signature, slot, err, usd }]`. */
export function solanaStub() {
  const chain = { sigs: [], reads: [], lists: 0, failAt: null, failList: 0, hide: null, blank: null, asked: new Set() };
  const answer = (method, params, url) => {
    if (method === "getTokenAccountsByOwner") return { value: [{ pubkey: "StrangerAccount1111111111111111111111111111", account: { data: { parsed: { info: { owner: SOL_WALLET, mint: USDC_MINT, tokenAmount: { uiAmount: 1 } } } } } }] };
    if (method === "getSignaturesForAddress") {
      chain.lists++; chain.asked.add(params[0]);
      if (params[0] !== ACCOUNT) return [];
      // The nth list from now fails, and every one after it, on every node.
      if (chain.failList === 1 || chain.failPage?.(url, params[1] || {})) throw new Error("upstream timeout");
      if (chain.failList) chain.failList--;
      const { limit = 1000, before, until } = params[1] || {};
      let list = [...chain.sigs].reverse();
      if (chain.order) list = chain.order(list, url);
      // A node that refuses a signature it does not hold (our public node does).
      if (before && chain.refuses?.(url, chain.sigs.find((x) => x.signature === before))) throw Object.assign(new Error(`Transaction ${before} not found`), { code: -32020 });
      if (chain.hide) list = list.filter((s) => !chain.hide(s, url));
      if (before) { const i = list.findIndex((s) => s.signature === before); list = i < 0 ? [] : list.slice(i + 1); }
      // A node that does not know `until` lists everything.
      if (until) { const i = list.findIndex((s) => s.signature === until); if (i >= 0) list = list.slice(0, i); }
      return list.slice(0, Math.min(limit, 1000)).map((s) => ({ signature: s.signature, slot: s.slot, err: s.err || null, blockTime: T0 + s.slot }));
    }
    if (method === "getTransaction") {
      const s = chain.sigs.find((x) => x.signature === params[0]);
      if (chain.failAt === s.signature) throw new Error("upstream timeout");
      const blank = chain.blank?.(s.signature);
      if (blank) return blank.answer;
      chain.reads.push(s.signature);
      const row = (owner, uiAmount, accountIndex) => ({ accountIndex, mint: USDC_MINT, owner, uiTokenAmount: { amount: String(Math.round(uiAmount * 1e6)), uiAmount } });
      return { slot: s.slot, blockTime: T0 + s.slot, meta: { err: null, preTokenBalances: [row(SOL_WALLET, 10, 1), row("BuyerOutside1111", 10, 2)], postTokenBalances: [row(SOL_WALLET, 10 + s.usd, 1), row("BuyerOutside1111", 10 - s.usd, 2)] } };
    }
    throw new Error(`unstubbed ${method}`);
  };
  globalThis.fetch = async (url, init) => {
    const { id, method, params } = JSON.parse(init.body);
    let body;
    try { body = { jsonrpc: "2.0", id, result: answer(method, params, String(url)) }; }
    catch (e) { body = { jsonrpc: "2.0", id, error: { code: e.code || -32000, message: e.message } }; }
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  };
  let n = 0;
  chain.add = (count, { usd = 0.01, perSlot = 1, err = null, same = false } = {}) => {
    const from = (chain.sigs.at(-1)?.slot ?? 1000) - (same ? 1 : 0);
    for (let i = 0; i < count; i++) chain.sigs.push({ signature: `sig${String(++n).padStart(6, "0")}`, slot: from + 1 + Math.floor(i / perSlot), usd, err });
  };
  return chain;
}

/** `cursor(key)` reads a cursor row; `setCursor(row)` writes one; `drop(ids)`
 *  deletes stored transfers; `stored()` lists the Solana ids stored. */
export async function solanaCases({ ok, L, cursor, setCursor, drop, stored, second = null, failWrite = null }) {
  const chain = solanaStub();
  const quick = { pauseMs: 0 };
  const STATE = `solana-walk-1:${SOL_WALLET}`;
  const wallets = { solanaWallet: SOL_WALLET };
  const sync = (o = {}) => L.syncSolana(SOL_WALLET, { ...quick, ...o });
  const until = async (o = {}, most = 400) => { let n = 0; while (!(await sync(o)).caughtUp) if (++n > most) return -1; return n + 1; };
  const state = async () => JSON.parse((await cursor(STATE))?.newest_sig || "null");
  const live = () => cursor(SOL_WALLET);
  const page = () => L.ledgerSummary(wallets).perChain.solana.caughtUp;
  const all = async (n, m) => { const ids = await stored(); ok(ids.length === n && new Set(ids).size === n, `${m} (${ids.length} of ${n})`); };
  const failing = async (o) => { try { await sync(o); return null; } catch (e) { return e; } };

  // A new ledger reads the whole account.
  chain.add(3);
  let r = await sync();
  ok(r.caughtUp === false && page() === false && (await state()).past.done === false, "a first run that reaches the account's start asks once more");
  r = await sync();
  ok(r.caughtUp === true && page() === true && (await state()).past.done === true, "the same answer again, and it reads as caught up");
  await all(3, "every payment is stored");

  // More than one old page between two ticks.
  chain.add(130);
  r = await sync();
  await all(133, "130 payments between two ticks are all stored");
  ok(r.caughtUp === true && (await live()).newest_sig === "sig000133" && Number((await live()).next_block) === 1, "the live row names the newest signature, in the shape an earlier build reads");
  chain.reads.length = 0;
  await sync();
  ok(chain.reads.length === 0, "a quiet tick reads nothing");

  // A limited tick resumes with no gap, and claims nothing until it is done.
  chain.add(60);
  r = await sync({ maxTx: 25 });
  ok(r.caughtUp === false && page() === false && (await live()).newest_sig === "sig000133" && (await stored()).length === 158, "a tick limited to 25 reads stores 25, leaves the anchor and reads as still syncing");
  chain.add(5); // and more arrive meanwhile
  await until({ maxTx: 25 });
  await until();
  await all(198, "the next ticks read the rest, the new arrivals included");
  ok(chain.reads.length === 65 && page() === true, `each was read once (${chain.reads.length} reads for 65)`);
  chain.add(4);
  r = await sync({ maxMs: -1 });
  ok(r.caughtUp === false && (await stored()).length === 199, "a tick already out of time still reads one");
  await until();
  await all(202, "and the next finishes");

  // A failed read: nothing past it is claimed, nothing before it is lost.
  chain.add(40);
  chain.failAt = "sig000210";
  ok(await failing() && (await live()).newest_sig === "sig000202" && page() === true, "a failed read propagates and the anchor stays");
  ok((await stored()).length === 234, `what was read before it is kept (${(await stored()).length} of 234)`);
  chain.failAt = null; chain.reads.length = 0;
  await until();
  await all(242, "the next tick stores the rest");
  ok(chain.reads.length === 8, `and reads only the rest (${chain.reads.length})`);
  chain.add(1200, { err: { InstructionError: [0, "x"] } });
  chain.add(5); chain.failList = 2; // the first page answers, the second does not
  ok(await failing() && (await stored()).length === 247, "a failed list propagates, and what was read before it is kept");
  chain.failList = 0;
  await until();
  await all(247, "and loses nothing read before it");

  // The limits hold inside one slot, and such a slot is still finished.
  chain.add(40, { perSlot: 1000 });
  chain.add(20, { perSlot: 1000, usd: 0, same: true });
  chain.reads.length = 0;
  r = await sync({ maxTx: 10 });
  ok(r.caughtUp === false && chain.reads.length === 10, `a limit holds inside one slot (${chain.reads.length} reads of 60)`);
  const ticks = await until({ maxTx: 10 });
  ok(ticks > 0 && ticks <= 8 && chain.reads.length === 60, `and its 60 transactions are finished, each read once (${chain.reads.length} reads, ${ticks} more ticks)`);
  await all(287, "its payments are stored");

  // A flood of failed transactions costs list pages only, and a tick out of time resumes among them.
  chain.add(1);
  chain.add(4500, { err: { InstructionError: [0, "x"] } });
  chain.reads.length = 0;
  const flood = await until({ maxMs: -1 });
  ok(flood > 1 && flood < 30 && chain.reads.length === 1, `a payment under 4,500 failed transactions is reached by ticks that are always out of time (${flood} ticks)`);
  await all(288, "and stored");

  // A transaction no node answers is never passed over as "no transfer".
  chain.add(3);
  const blank = chain.sigs.at(-2).signature;
  for (const answer of [null, { meta: null }, { meta: { err: null } }]) {
    chain.blank = (s) => (s === blank ? { answer } : null);
    r = await sync();
    ok((await state()).unread.length === 1 && page() === false && !(await stored()).includes(blank), `an answer of ${JSON.stringify(answer)} leaves it unread, and the chain reads as still syncing`);
  }
  ok((await live()).newest_sig === chain.sigs.at(-1).signature && (await stored()).length === 290, "the payments around it are stored meanwhile");
  const t0 = Date.now();
  for (let i = 0; i < 25; i++) await sync({ now: t0 });
  const tries = (await state()).unread[0].n;
  ok(tries === 20, `it is asked for twenty ticks, then hourly (${tries} tries)`);
  chain.blank = null;
  await sync({ now: t0 + 60_000 });
  ok((await state()).unread.length === 1, "inside the hour it is not asked");
  await sync({ now: t0 + 3_600_001 });
  await all(291, "once a node answers, it is stored");
  ok((await state()).unread.length === 0 && page() === true, "and the chain reads as caught up");

  // One new transaction whose read keeps failing does not hold up the payments under it.
  chain.add(6);
  chain.failAt = chain.sigs.at(-3).signature;
  let threwLive = 0;
  for (let i = 0; i < 12; i++) if (await failing({ now: t0 + 7_200_000 })) threwLive++;
  ok(threwLive === 9 && (await stored()).length === 296 && page() === false, `after ten ticks it is set aside, the five around it are stored and the chain reads as still syncing (${threwLive} failed ticks)`);
  chain.failAt = null;
  await sync({ now: t0 + 7_300_000 });
  await all(297, "once it can be read, it is stored");
  ok(page() === true, "and the chain reads as caught up again");

  // A top noted by a tick that read nothing is not an anchor: a node behind answers next.
  const bound = (await live()).newest_sig, aged = chain.sigs.at(-4).slot;
  chain.add(10);
  chain.failAt = chain.sigs.at(-1).signature;
  await failing({ now: t0 + 7_400_000 });
  chain.failAt = null; chain.hide = (s) => s.slot > aged;
  await failing({ now: t0 + 7_400_000 });
  ok((await live()).newest_sig === bound, "a node behind the anchor never moves it to a transaction an earlier tick only noted");
  chain.hide = null;
  await until({ now: t0 + 7_400_000 });
  await all(307, "and the payments between are stored");

  // A page that ends inside a slot: the next one comes from a node with another order inside it.
  const turned = (list) => { const by = new Map(); for (const s of list) by.set(s.slot, [s, ...(by.get(s.slot) || [])]); return [...by.values()].flat(); };
  chain.add(60); chain.add(80, { perSlot: 80 }); chain.add(960, { usd: 0 });
  const before = chain.lists;
  chain.order = (list) => (chain.lists > before + 1 ? turned(list) : list);
  await until({ maxTx: 100_000, now: t0 + 7_400_000 });
  chain.order = null;
  await all(447, "a slot split between two pages is listed again, whatever order the next node gives it");
  // Longer than a page: the node that began it fails, and another lists the slot from its start.
  chain.add(1500, { perSlot: 1500, usd: 0.02 });
  chain.order = (list, url) => (url.endsWith("other") ? turned(list) : list);
  chain.failPage = (url, { before: b }) => !url.endsWith("other") && !!b;
  await until({ maxTx: 100_000, now: t0 + 7_400_000 });
  chain.order = null; chain.failPage = null;
  await all(1947, "a slot longer than a page is never continued on another node");

  // A full unread list drains even when one transaction is never answered.
  chain.add(204);
  const never = chain.sigs.at(-204).signature;
  chain.blank = () => ({ answer: null });
  let fullTick;
  for (let i = 0; i < 3; i++) fullTick = await sync({ maxTx: 1000, now: t0 + 7_400_000 });
  ok(fullTick.caughtUp === true && page() === false, "a full list keeps the loop at its slow pace, and the chain reads as still syncing");
  ok((await state()).unread.length === 200, "two hundred unanswered transactions fill the unread list");
  chain.blank = (s) => (s === never ? { answer: null } : null);
  for (let i = 0; i < 40; i++) await failing({ now: t0 + 7_500_000 });
  ok((await state()).unread.length === 1 && (await stored()).length === 2150, `the others are stored and only the silent one is left (${(await state()).unread.length} unread)`);
  chain.blank = null;
  await until({ now: t0 + 11_200_000 });
  await all(2151, "and it is stored once it is answered");

  // Another process's older state drops an unread entry this one made inside a slot.
  chain.add(20, { perSlot: 20 });
  const gone = chain.sigs.at(-3).signature, was = (await cursor(STATE)).newest_sig;
  chain.blank = (s) => (s === gone ? { answer: null } : null);
  await sync({ maxTx: 6, now: t0 + 11_200_000 });
  await setCursor({ wallet: STATE, newest_sig: was });
  chain.blank = null;
  await until({ now: t0 + 11_200_000 });
  await all(2171, "what this process handled counts only on top of its own state");

  // Nodes that hold less.
  chain.add(150);
  const held = (await live()).newest_sig, recent = chain.sigs.at(-20).slot;
  chain.hide = (s) => s.slot < recent;
  ok(await failing() && (await live()).newest_sig === held, "a list that ends before the anchor throws and leaves the anchor");
  chain.hide = (s) => s.slot > chain.sigs.at(-152).slot;
  const again = await failing();
  chain.hide = null;
  await until();
  await all(2321, `a node behind the one that answered before loses nothing (${again ? "it threw" : "no error"})`);

  // Someone else's token account in our name, listed first by a node, changes nothing.
  ok(chain.asked.size === 1 && chain.asked.has(ACCOUNT), "only our own token account's address is ever listed");

  // ---- a ledger an earlier build left with holes ----
  const paid = chain.sigs.filter((s) => !s.err && s.usd > 0);
  const holes = paid.filter((s, i) => i > 3 && i % 3 === 0 && i < 250).map((s) => s.signature);
  const clear = async () => { await drop(holes); await setCursor({ wallet: STATE, clear: true }); };
  await clear();
  ok(page() === false && L.ledgerSummary(wallets).syncing === true, "before the walk over older transactions has begun the chain reads as still syncing");
  chain.reads.length = 0;
  r = await sync({ maxTx: 30 });
  ok(r.caughtUp === false && page() === false && Number((await live()).caught_up) === 1, "the walk is limited like any tick, and the live row stays caught up");
  chain.add(1); // a new payment during the walk
  chain.failAt = holes[10];
  const at0 = Date.now();
  const paces = [];
  for (let i = 0; i < 12; i++) paces.push((await sync({ maxTx: 5000, now: at0 })).caughtUp);
  ok(paces[0] === false && paces[11] === true && page() === false && !(await stored()).includes(holes[10]), "a read that keeps failing in the walk is set aside after ten ticks, and the page still says syncing");
  ok((await stored()).includes(chain.sigs.at(-1).signature), "a new payment is stored meanwhile");
  chain.failAt = null;
  await sync({ now: at0 + 3_600_001 });
  ok((await stored()).includes(holes[10]), "once it can be read, it is stored");
  // A failure now and then, with progress between, never slows the walk down.
  await clear();
  const slow = [];
  for (let i = 0; i < 14; i++) { chain.failAt = holes[holes.length - 3 - 3 * i]; slow.push((await sync({ now: at0 + 3_600_001 })).caughtUp); }
  chain.failAt = null;
  ok(slow.every((x) => x === false) && (await state()).past.done === false, "fourteen ticks that each read some and then fail keep the walk on fast ticks");
  await clear();
  if (second) {
    const both = await Promise.all([until(), second.syncSolana(SOL_WALLET, quick)]);
    ok(both.every(Boolean), "two containers finish the walk side by side");
    await until();
  } else await until({ maxTx: 20 });
  await all(2322, "every lost payment is back, each once");
  const extra = chain.reads.filter((x) => !holes.includes(x) && paid.some((p) => p.signature === x));
  ok(extra.length === 0, `no stored payment was read again (${extra.length})`);
  chain.reads.length = 0; chain.lists = 0;
  await sync();
  ok(chain.reads.length === 0 && chain.lists === 1 && page() === true, "a finished walk does not run again");

  // The hole an earlier build leaves above our newest stored payment: a page
  // of transactions that paid nothing, with payments under it.
  chain.add(5); const under = chain.sigs.slice(-5).map((s) => s.signature);
  chain.add(100, { usd: 0 });
  await setCursor({ wallet: SOL_WALLET, newest_sig: chain.sigs.at(-1).signature }); // it ran again (a rollback) and moved the anchor
  await until();
  ok(under.every((s) => chain.reads.includes(s)), "an anchor this build did not write sends the walk over the account again");
  await all(2327, "and a rollback's hole is filled");

  // The walk over older transactions begins on a node behind the anchor.
  await clear();
  const tip = (await live()).newest_sig, near = under[4];
  await drop([near]);
  const low = chain.sigs.find((s) => s.signature === under[0]).slot;
  let listed = 0;
  chain.failPage = () => { chain.hide = ++listed >= 3 ? (s) => s.slot > low : null; return false; };
  await sync({ now: at0 });
  chain.failPage = null; chain.hide = null;
  ok((await state()).past.done === false && page() === false && (await live()).newest_sig === tip, "a walk that would begin below the anchor does not count");
  await until({ now: at0 });
  ok((await stored()).includes(near), "the next one begins above it and stores what lay between");

  // A node without the full history never finishes the walk.
  await clear();
  chain.hide = (s) => s.slot < 1100;
  const at = Date.now();
  for (let i = 0; i < 15; i++) r = await sync({ maxTx: 5000, now: at });
  ok(r.caughtUp === true && page() === false && (await state()).past.done === false, "fifteen short answers never finish it: the loop slows down and the page still says syncing");
  chain.hide = null;
  await sync({ now: at + 60_000 });
  ok(!(await stored()).includes(holes[0]), "inside the hour it does not ask");
  await until({ now: at + 3_600_001 });
  await all(2327, "after it, a node with the full history finishes the walk");
  ok(page() === true, "and the chain reads as caught up again");
  ok(!L.ledgerSyncState().some((x) => /^solana-wal/.test(x.wallet)), "the operator's sync view lists chain positions only");

  // The first node keeps a short history, the second has it all.
  const short = (from) => (x, url) => !url.endsWith("other") && x.slot < from;
  const top0 = chain.sigs.at(-1).slot;
  chain.add(15);
  chain.hide = short(top0 + 5);
  await sync({ now: at + 3_600_001 });
  await all(2342, "a first node whose list ends above the anchor does not hold up new payments");
  await clear();
  chain.hide = null;
  await sync({ maxTx: 300, now: at + 3_600_001 });
  const reached = (await state()).past.atSlot;
  chain.hide = short(reached + 1);
  await sync({ maxTx: 20, now: at + 3_600_001 });
  ok(reached > 0 && (await state()).past.done === false, "one node's empty list does not finish the walk over older transactions");
  await until({ now: at + 3_600_001 });
  chain.hide = null;
  await all(2342, "and every older payment is back");

  // The other way round, as in production: the first node has it all, the
  // second only recent ones. What it answers at the true end never keeps the walk open.
  const recentOnly = chain.sigs.at(-8).slot, other = (url) => url.endsWith("other");
  const walkWith = async (set, o = {}) => { await clear(); Object.assign(chain, set); const n = await until({ maxTx: 5000, now: at + 3_600_001, ...o }, 12); return n; };
  const reset = () => Object.assign(chain, { refuses: null, hide: null, failPage: null });
  await walkWith({ refuses: (url, x) => other(url) && x.slot < recentOnly });
  ok(page() === true && (await state()).past.done === true, "a second node that refuses an old signature does not keep the walk open");
  reset();
  await walkWith({ hide: (x, url) => other(url) && x.slot < recentOnly });
  ok(page() === true && (await state()).past.done === true, "nor does one that answers an empty list");
  reset();
  await walkWith({ refuses: () => true }, { maxTx: 300 });
  ok(page() === false && (await state()).past.done === false, "when no node holds the signature reached, the walk is not over");
  reset();
  await clear();
  let ends = 0;
  chain.failPage = (url, { before: b }) => other(url) && !!b && ++ends > 0;
  const timed = await sync({ maxTx: 5000, now: at + 3_600_001 });
  ok(ends > 0 && timed.caughtUp === false && page() === false, "a second node that fails at the end is asked again, not taken for the end");
  const day = 24 * 3_600_000, t1 = at + 3_600_001;
  for (let h = 1; h < 24; h++) await sync({ maxTx: 5000, now: t1 + h * 3_600_001 });
  ok(page() === false && (await state()).past.done === false, "nor after twenty-three hours of it");
  await sync({ maxTx: 5000, now: t1 + day + 60_000 });
  ok(page() === true && (await state()).past.done === true, "after a whole day without an answer, the other node's end stands");
  reset();
  // One timeout of the node that has it all as the older walk begins (its third
  // list without a position), and the other reaches the bottom of its short history.
  await drop(chain.sigs.map((x) => x.signature)); await setCursor({ wallet: STATE, clear: true }); await setCursor({ wallet: SOL_WALLET, clear: true });
  let once = 0;
  Object.assign(chain, { refuses: (url, x) => other(url) && x.slot < recentOnly, hide: (x, url) => other(url) && x.slot < recentOnly, failPage: (url, { before: b }) => !other(url) && !b && ++once === 3 });
  const freshTick = await sync({ maxTx: 20_000, now: t1 + 2 * day });
  ok(once >= 3 && freshTick.caughtUp === false && (await state()).past.done === false && page() === false, "one timeout of the node with the full history never ends the walk, on a ledger that held nothing");
  await until({ maxTx: 20_000, now: t1 + 2 * day + 60_000 });
  reset();
  // Both nodes one slot behind the position for one tick, on a ledger that held nothing.
  await drop(chain.sigs.map((x) => x.signature)); await setCursor({ wallet: STATE, clear: true }); await setCursor({ wallet: SOL_WALLET, clear: true });
  await sync({ maxTx: 3, now: t1 + 2 * day + 120_000 });
  const begun = (await state()).past;
  chain.hide = (x) => x.slot >= begun.atSlot;
  const lagged = await failing({ maxTx: 3, now: t1 + 2 * day + 180_000 });
  ok(begun.atSlot > 0 && !begun.done && (await state()).past.done === false && page() === false, `nodes behind the position never end the walk (${lagged ? "it threw" : "no error"})`);
  reset();
  await until({ maxTx: 20_000, now: t1 + 2 * day + 240_000 });
  // The same start, with the other ways a node can say nothing about the end.
  const fresh = async () => { await drop(chain.sigs.map((x) => x.signature)); await setCursor({ wallet: STATE, clear: true }); await setCursor({ wallet: SOL_WALLET, clear: true }); };
  const silent = [
    ["a first node that lags and refuses the position", (p) => ({ refuses: (url, x) => (other(url) ? x.slot < recentOnly : x.slot >= p.atSlot), hide: (x, url) => (other(url) ? x.slot < recentOnly : x.slot >= p.atSlot) })],
    ["a position every node refuses", () => ({ refuses: () => true })],
    ["nodes behind the position whose newest slot cannot be read", (p) => ({ hide: (x) => x.slot >= p.atSlot, failPage: (_url, o) => o.limit === 1 })],
  ];
  // The first node holds everything and is wrong once: an empty list, with its newest slot right.
  let wrong = 0;
  const shortOther = { refuses: (url, x) => other(url) && x.slot < recentOnly };
  silent.push(
    ["one wrong empty list from the node with the full history", () => ({ ...shortOther, hide: (x, url) => (other(url) ? x.slot < recentOnly : wrong === 1), failPage: (url, o) => { if (!other(url)) wrong = o.before ? 1 : 0; return false; } })],
  );
  for (const [i, [what, set]] of silent.entries()) {
    const when = t1 + 2 * day + 300_000 + i * 200_000;
    await fresh();
    await sync({ maxTx: 3, now: when });
    Object.assign(chain, set((await state()).past));
    await failing({ maxTx: 20_000, now: when + 60_000 });
    const { past } = await state();
    ok(past.done === false && page() === false && (what.startsWith("one wrong") || !past.endOnce), `${what}: the walk is not over`);
    if (what.startsWith("one wrong")) {
      // The next tick moves on, and is given another wrong empty list further down.
      let lists = 0;
      chain.failPage = (url, o) => { if (!other(url)) wrong = o.before && ++lists === 2 ? 1 : 0; return false; };
      await failing({ maxTx: 20_000, now: when + 90_000 });
      const then = (await state()).past;
      ok(lists >= 2 && then.at !== past.at && then.done === false && page() === false, "nor is it after another one at a different place");
    }
    reset();
    await until({ maxTx: 20_000, now: when + 120_000 });
  }
  // Two wrong empty lists at the same place do not add up with a failed tick between them.
  for (const [i, [what, fails]] of [["every node", () => true], ["the node with the full history", (url) => !other(url)]].entries()) {
    const when = t1 + 2 * day + 960_000 + i * 8_000;
    await fresh();
    await sync({ maxTx: 3, now: when });
    let place = null;
    const wrongTick = { ...shortOther, hide: (x, url) => (other(url) ? x.slot < recentOnly : wrong === 1), failPage: (url, o) => { if (!other(url)) wrong = o.before ? 1 : 0; return false; } };
    for (const [j, set] of [wrongTick, { hide: (x, url) => other(url) && x.slot < recentOnly, failPage: (url, o) => !!o.before && fails(url) }, wrongTick].entries()) {
      Object.assign(chain, set);
      await failing({ maxTx: 20_000, now: when + 1000 * (j + 1) });
      place ||= (await state()).past.endOnce;
    }
    const { past } = await state();
    ok(!!place && past.endOnce === place && past.done === false && page() === false, `two wrong empty lists with a tick between them in which ${what} failed do not end the walk`);
    reset();
    await until({ maxTx: 20_000, now: when + 5000 });
  }
  // The older walk's first list (the second full one without a position) comes back empty once.
  await fresh();
  let firsts = 0;
  Object.assign(chain, { hide: (x, url) => (other(url) ? x.slot < recentOnly : wrong === 2), failPage: (url, o) => { if (!other(url)) wrong = !o.before && o.limit !== 1 && ++firsts === 2 ? 2 : 0; return false; } });
  await failing({ maxTx: 20_000, now: t1 + 2 * day + 980_000 });
  const mark = (await state()).past;
  ok(firsts === 2 && mark.done === false && !!mark.endSince && !mark.endOnce, "a node that lists nothing of an account with transactions counts as one that did not answer");
  reset();
  // Nothing stored yet, so no oldest row guards the end either.
  chain.add(4, { usd: 0 });
  await fresh();
  await sync({ maxTx: 3, now: t1 + 2 * day + 1_000_000 });
  ok((await stored()).length === 0 && !!(await state()).past.at, "a walk begun over transactions that paid us nothing has stored no row");
  chain.refuses = () => true;
  await failing({ maxTx: 20_000, now: t1 + 2 * day + 1_060_000 });
  ok((await state()).past.done === false && !(await state()).past.endOnce && page() === false, "with nothing stored, a position every node refuses is not the end");
  reset();
  await until({ maxTx: 20_000, now: t1 + 2 * day + 1_120_000 });
  // The day starts again when the walk moves on, and when the list ends above our oldest row.
  const fromTheTop = async (now) => {
    await drop(holes); await setCursor({ wallet: STATE, newest_sig: JSON.stringify({ ...(await state()), past: { at: null, atSlot: null, done: false } }) });
    chain.failPage = (url, { before: b }) => other(url) && !!b;
    await failing({ maxTx: 5000, now });
    chain.failPage = null;
    return !!(await state()).past.endSince;
  };
  const marked = await fromTheTop(t1 + 2 * day + 2_000_000);
  chain.hide = (x) => x.slot < recentOnly;
  await failing({ maxTx: 5000, now: t1 + 2 * day + 6_000_000 });
  ok(marked && (await state()).past.done === false && !(await state()).past.endSince, "a list that ends above our oldest row starts the day again");
  reset();
  await until({ now: t1 + 2 * day + 10_000_000 });
  const marked2 = await fromTheTop(t1 + 2 * day + 14_000_000);
  const more = chain.sigs.at(-1).slot;
  await drop([chain.sigs.find((x) => x.slot === more).signature, chain.sigs.at(-2).signature, chain.sigs.at(-3).signature]);
  await setCursor({ wallet: STATE, newest_sig: JSON.stringify({ ...(await state()), past: { ...(await state()).past, at: null, atSlot: null } }) });
  const cutTick = await sync({ maxTx: 1, now: t1 + 2 * day + 18_000_000 });
  ok(marked2 && cutTick.caughtUp === false && (await state()).past.done === false && !(await state()).past.endSince, "a tick in which the walk moved on starts the day again");
  await until({ now: t1 + 2 * day + 22_000_000 });
  // Failures that are not in a row, or of the walk over new transactions, do not add up.
  await clear();
  const mostly = (url, { before: b }) => other(url) && !!b;
  for (let i = 0; i < 20; i++) {
    chain.failPage = i % 5 === 4 ? (_url, { before: b }) => !!b : mostly;
    await failing({ maxTx: 5000, now: t1 + 3 * day + i * 5_000_000 });
  }
  ok((await state()).past.done === false && page() === false, "more than a day of failures broken up by other ones does not end the walk");
  chain.failPage = null;
  await until({ now: t1 + 7 * day });
  const anchorSlot = (await state()).anchorSlot;
  ok(anchorSlot > 0 && page() === true, "and it ends once the second node answers");
  chain.add(1, { usd: 0 });
  chain.hide = (x, url) => !other(url) && x.slot <= anchorSlot;
  chain.failPage = (url) => other(url);
  let liveFails = 0;
  for (let i = 0; i < 9; i++) if (await failing({ now: t1 + 7 * day })) liveFails++;
  await drop(holes); await setCursor({ wallet: STATE, newest_sig: JSON.stringify({ ...(await state()), past: { at: null, atSlot: null, done: false } }) });
  chain.hide = null; chain.failPage = mostly;
  await failing({ maxTx: 5000, now: t1 + 8 * day });
  ok(liveFails === 9 && (await state()).past.done === false, `nine failures of the walk over new transactions do not count for the older one (${liveFails})`);
  reset();
  await until({ now: t1 + 9 * day });
  // Two failures a day apart, and nothing asked in between: a stopped server, not a dead node.
  await drop(holes); await setCursor({ wallet: STATE, newest_sig: JSON.stringify({ ...(await state()), past: { at: null, atSlot: null, done: false } }) });
  chain.failPage = mostly;
  await failing({ maxTx: 5000, now: t1 + 10 * day });
  ok(!!(await state()).past.endSince, "the first failure at the end starts the day");
  await failing({ maxTx: 5000, now: t1 + 11 * day + 3_600_000 });
  ok((await state()).past.done === false && page() === false, "a day in which nothing was asked does not end the walk");
  reset();
  await until({ now: t1 + 12 * day });
  // An account that was empty at first: its first payments come in one batch,
  // and the node that has them all times out once while they are read.
  const kept = [...chain.sigs];
  await fresh(); chain.sigs.length = 0;
  for (let i = 0; i < 3; i++) await sync({ now: t1 + 13 * day });
  ok((await state()).anchor === null && page() === true, "an account with no transactions reads as caught up");
  chain.add(400, { perSlot: 4 });
  const newest = chain.sigs.at(-300).slot;
  let timeouts = 0;
  Object.assign(chain, { refuses: (url, x) => other(url) && x.slot < newest, hide: (x, url) => other(url) && x.slot < newest });
  await sync({ maxTx: 150, now: t1 + 13 * day });
  chain.failPage = (url, { before: b }) => !other(url) && !!b && ++timeouts === 1;
  await failing({ maxTx: 1000, now: t1 + 13 * day });
  ok(timeouts >= 1 && page() === false, "a timeout in its first batch does not read as caught up");
  reset();
  await until({ now: t1 + 13 * day });
  await all(400, "the first payments of an empty account are all stored");
  // Nodes order one slot differently: the same end is recognized by its slot.
  await setCursor({ wallet: STATE, newest_sig: JSON.stringify({ ...(await state()), past: { at: null, atSlot: null, done: false } }) });
  let asks = 0;
  chain.order = (list) => (asks % 2 ? turned(list) : list);
  while (asks < 8 && !(await state()).past.done) { await sync({ now: t1 + 13 * day }); asks++; }
  ok(asks === 2, `nodes that order a slot differently agree on the end (${asks} ticks)`);
  chain.order = null;
  await fresh(); chain.sigs.length = 0; for (const x of kept) chain.sigs.push(x);
  await until({ maxTx: 20_000, now: t1 + 14 * day });
  await until({ now: at + 3_600_001 });
  await all(2342, "every payment is stored once after all of it");
  ok(page() === true, "and the chain reads as caught up");

  // One cursor write fails (a database blip), whichever one it is: the retry
  // stores the position with its payments, never without them.
  if (failWrite) {
    let want = 2342, later = at + 3_600_001;
    const settle = async (n, what) => {
      await failWrite(n);
      for (let i = 0; i < 9; i++) await failing({ now: later });
      ok(await failWrite(0), `${what}: write ${n} did fail`);
      await until({ now: later });
      await all(want, `${what}: failed write ${n} loses no payment`);
    };
    for (const n of [1, 2, 3]) {
      chain.add(60); want += 60;
      await settle(n, "new payments");
      await drop(holes); await setCursor({ wallet: STATE, clear: true });
      await settle(n, "older payments");
      chain.add(2); want += 2;
      const mute = chain.sigs.at(-1).signature;
      chain.blank = (s) => (s === mute ? { answer: null } : null);
      await sync({ now: later });
      chain.blank = null;
      if (n === 1) await settle(n, "a payment asked for again");
      else { await until({ now: later }); await all(want, "a payment asked for again is stored"); }
    }
  }
}

const W = "0xabf4fabd7c416fb67202e5f9002389fc75e2a9d0";
const BUYER = "0x1111111111111111111111111111111111111111";
const hash = (c) => "0x" + c.repeat(64);
const near = (a, b) => Math.abs(Number(a) - Number(b)) < 1e-6;

export async function purchaseCases({ ok, L, S, ours }) {
  const wallets = { walletAddress: W };
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  const transfer = (tx, usd, payer = BUYER) => L.recordTransfer({ chain: "base", wallet: W, txid: `${tx}:0`, tx_hash: tx, block: 100 + ++n, when_ts: now - 60 + n, payer, usd, asset: "USDC", external: usd <= 0.75 && payer !== ours });
  const sale = (tx, priceUsd, o = {}) => S.recordSale({ slug: "domain-audit", priceUsd, rail: "usdc", network: "base", payer: BUYER, tx, wire: "x402", ...o });
  const read = async () => {
    const s = L.ledgerSummary(wallets), sliced = await L.ledgerSummaryAsync(wallets);
    const d = L.ledgerDaily(wallets, null, { withScope: true });
    const ev = L.externalPaymentEventsFor(wallets);
    return {
      n: s.allTimeExternalCount, usd: s.allTimeExternalUsd, chain: s.perChain.base.externalCount, chainUsd: s.perChain.base.externalUsd,
      sliced: JSON.stringify(s) === JSON.stringify(sliced),
      dayN: d.days.reduce((a, x) => a + x.extTx, 0), dayUsd: d.days.reduce((a, x) => a + x.extUsd, 0),
      left: d.scope.excluded.internalOverMaxCallUsd, events: ev.length, recent: L.ledgerRecent("base", W, { limit: 50 }).filter((x) => x.external).length,
    };
  };
  const agree = (r, count, usd, leftN, leftUsd) => r.n === count && r.chain === count && r.dayN === count && r.events === count && r.recent === count
    && near(r.usd, usd) && near(r.chainUsd, usd) && near(r.dayUsd, usd) && r.left.transactions === leftN && near(r.left.usd, leftUsd) && r.sliced;

  await transfer(hash("a"), 0.01);
  ok(agree(await read(), 1, 0.01, 0, 0), "control: one call-sized payment");
  // The sale first, then the chain row.
  await sale(hash("b"), 1.1);
  await transfer(hash("b"), 1.1);
  let r = await read();
  ok(agree(r, 2, 1.11, 0, 0), `a $1.10 purchase whose sale was booked first counts in every figure (${JSON.stringify(r)})`);
  // The chain row first: a top-up until its sale is booked.
  await transfer(hash("c"), 4);
  ok(agree(await read(), 2, 1.11, 1, 4), "a $4 transfer with no sale is left out, and the scope note counts it");
  await sale(hash("C".toLowerCase()), 4);
  ok(agree(await read(), 3, 5.11, 0, 0), "the same transfer counts in every figure once its sale is booked");
  // Never on the amount, the sender or our own say-so.
  await transfer(hash("d"), 25);
  await transfer(hash("e"), 2, ours); await sale(hash("e"), 2);
  await transfer(hash("f"), 3); await sale(hash("f"), 3, { synthetic: true });
  await transfer(hash("1"), 40); await sale(hash("1"), 0.01);
  await transfer(hash("2"), 2, "0x" + "0".repeat(40)); await sale(hash("2"), 2);
  await transfer(hash("3"), 2); await sale(hash("3"), 2, { wire: "gateway-batched" });
  r = await read();
  ok(agree(r, 3, 5.11, 6, 74), `a bridge transfer, our own wallet, a sale of ours, a top-up beside a $0.01 sale, a mint and an off-chain sale's id stay out (${JSON.stringify(r)})`);
  // The one purchase older than the sales ledger.
  await transfer(EARLIER_PURCHASE, 0.85);
  ok(agree(await read(), 4, 5.96, 6, 74), "a purchase named in REVENUE_EARLIER_PURCHASES counts without a sale row");
  const src = readFileSync(new URL("../../src/inbound-external.js", import.meta.url), "utf8");
  ok(!/[0-9a-f]{64}/i.test(src), "the source holds no transaction hash, and no digest of one");
}

export async function cardCases({ ok, L, S }) {
  const wallets = { walletAddress: W };
  const before = L.ledgerSummary(wallets);
  ok(before.card === undefined, "with no card payment the totals carry no card figure");
  const base = { n: before.allTimeExternalAllCount ?? before.allTimeExternalWithTempoCount, usd: before.allTimeExternalAllUsd ?? before.allTimeExternalWithTempoUsd };
  const sell = (o) => S.recordSale({ network: "stripe", payer: null, ...o });
  await sell({ slug: "credits:credits-5", priceUsd: 5, rail: "card-prepaid", tx: "pi_pack", wire: "stripe-checkout" });
  await sell({ slug: "domain-audit", priceUsd: 9, rail: "card", tx: "pi_report", wire: "stripe-checkout" });
  for (let i = 0; i < 4; i++) await sell({ slug: "hash", priceUsd: 0.5, rail: "credits", tx: null, wire: "credits" });
  await sell({ slug: "domain-audit", priceUsd: 2, rail: "usdc", tx: "pi_mpp", wire: "mpp-stripe" });
  await sell({ slug: "domain-audit", priceUsd: 3, rail: "usdc", tx: "pi_mpp_ours", wire: "mpp-stripe", synthetic: true });
  await sell({ slug: "seller-ad", priceUsd: 50, rail: "card", tx: "pi_ad", wire: "stripe-checkout" });
  await sell({ slug: "domain-audit", priceUsd: 9, rail: "card", tx: "pi_ours", wire: "stripe-checkout", synthetic: true });
  const s = L.ledgerSummary(wallets);
  ok(s.allTimeExternalAllCount === base.n + 4 && near(s.allTimeExternalAllUsd, base.usd + 66), `the headline gains the pack, the report, the ad and the call paid by card over MPP, each once: not the credits calls or our own (${s.allTimeExternalAllCount}, $${s.allTimeExternalAllUsd})`);
  ok(s.card.count === 4 && s.card.usd === 66 && /seller ads and tool calls paid by card over MPP/.test(s.card.source) && /Included in/.test(s.card.source), "the card share is named beside it");
  ok(s.allTimeExternalCount === before.allTimeExternalCount && s.allTimeExternalWithTempoUsd === before.allTimeExternalWithTempoUsd && s.allTimeInboundCount === before.allTimeInboundCount, "the on-chain and Tempo figures keep their meaning");
  ok(JSON.stringify(s) === JSON.stringify(await L.ledgerSummaryAsync(wallets)), "the sliced read answers the same");
  // A refund or a dispute reaches a card payment made over MPP like any other.
  const cardNow = () => { const c = L.ledgerSummary(wallets).card; return [c.count, c.usd].join(" "); };
  await S.markCardChargeReversed(["pi_mpp"], { refundedUsd: 0.5 });
  ok(cardNow() === "4 65.5", `a partial refund of an MPP card payment leaves what was kept (${cardNow()})`);
  await S.markCardChargeReversed(["pi_mpp"], { refundedUsd: 2, fullyRefunded: true });
  ok(cardNow() === "3 64", `a full refund takes it out (${cardNow()})`);
  await S.markCardChargeReversed(["pi_mpp"], { refundedUsd: 0, chargedUsd: 2 });
  ok(cardNow() === "4 66", `a refund that failed brings it back (${cardNow()})`);
  await S.markCardChargeReversed(["pi_mpp"], { disputed: true });
  ok(cardNow() === "3 64", `a dispute takes it out (${cardNow()})`);
  await S.markCardDisputeClosed(["pi_mpp"], { won: true });
  ok(cardNow() === "4 66", `a dispute won brings it back (${cardNow()})`);
  ok(S.cardSaleReversalRows().some((x) => x.tx === "pi_mpp"), "and the operator's backfill covers it");
  const mpp = S.mppSales({ detailed: false });
  const snap = { asOf: new Date().toISOString(), rails: [{ rail: "Base", asset: "USDC", wallet: W, balance: 1, recent: [] }], allTime: s, mpp, standing: {} };
  const text = revenuePage("https://example.test", snap).replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, "");
  ok(text.includes(`$${s.allTimeExternalAllUsd.toFixed(2)} revenue, all-time`), "the page headlines the combined total");
  ok(/4 card payments \(\$66\.00\) included above/.test(text) && !/not on-chain/.test(text), "the card line reads as included, not extra");
  ok(/via x402, MPP, Circle Gateway and card/.test(text) && !/settled on-chain over x402 and MPP/.test(text), "the caption no longer says every payment settled on chain");
  ok(!/MPP table only/.test(text) && /credit packs, seller ads and tool calls paid by card, each counted once/.test(text), "the page names every kind of card payment it counts");
  ok(/MPP payments on Tempo and Circle Gateway batched payments come from our sale records/.test(text), "and which payments are not read from a chain");
  const pub = publicRevenueBody(snap, { allTime: s });
  ok(pub.allTime.allTimeExternalAllUsd === s.allTimeExternalAllUsd && pub.allTime.card.count === 4, "/api/revenue serves the same total and card share");
  ok(railThroughput({ allTime: s, mpp }).total === railThroughput({ allTime: before, mpp }).total, "the settled total does not count card payments");
}
