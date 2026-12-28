// The home hero's first-party figures (src/home-proof.js, src/ledger-home.js,
// the "/" route in src/server.js): uptime, external payments, chains live and
// median latency are in the served HTML with the time each was measured, no
// dash or loading placeholder is served in their place, and a source that is
// slow or silent never holds the page.
//
// Unit half: offline, stubbed sources. Boot half: a FREE_MODE server on port
// 0 with its own stores, one recorded probe, and GET / read back.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { proofCell, homeProofFigures } from "../src/home-proof.js";
import { ledgerHomePage } from "../src/ledger-home.js";
import { RAILS } from "../src/rails.js";
import { uptimePercentText } from "../src/uptime-percent.js";
import { bootServer } from "./lib/boot-server.js";
import { timeOurs, bound } from "./lib/ours-clock.js";
import { readChangelogMd } from "./lib/changelog-md.js"; // CHANGELOG.md and CHANGELOG-archive.md as one history

let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
// The first screen: the hero and the start band under it (the proof figures
// and the live panel), up to the fold marker, as scripts/test-home-page.js reads it.
const hero = (html) => { const end = html.indexOf("<!--a402:fold-->"); return end === -1 ? "" : html.slice(html.indexOf("<header"), end); };
// What a reader of the served hero (a crawler, an unfurl, no scripts) would see as a placeholder.
const placeholders = (h) => [...h.matchAll(/>\s*(-|–|—|\.\.\.|…)\s*</g)].map((m) => m[1]).concat(/Settlement count loading|loading/i.test(h.replace(/<[^>]*>/g, " ")) ? ["loading"] : []);
const catalog = { "POST /api/hash": { name: "Hash", slug: "hash", category: "encoding", price: "$0.001", description: "Hash text", tags: [] } };

// --- the cell: never waits, reads once at a time, keeps the last good value --------
{
  let reads = 0, release;
  const cell = proofCell(() => { reads++; return new Promise((r) => { release = r; }); }, { ttlMs: 60_000 });
  const turn = () => new Promise((r) => setImmediate(r));
  ok(cell.peek() === null && reads === 0, "the first peek answers at once with nothing, before its read starts");
  await turn();
  ok(reads === 1, "the read starts on a later turn");
  ok(cell.peek() === null && reads === 1, "a peek while that read is in flight starts no second one");
  await turn();
  ok(reads === 1, "still one read in flight");
  release({ value: { count: 7 }, at: 1_700_000_000_000 });
  await cell.settled();
  const held = cell.peek();
  ok(held && held.value.count === 7 && held.at === 1_700_000_000_000 && reads === 1, "once read, the value and its measurement time are held");
  let n = 0;
  const failing = proofCell(() => { n++; if (n > 1) throw new Error("source down"); return { value: { count: 3 }, at: 1 }; }, { ttlMs: 0 });
  failing.peek(); await failing.settled();
  failing.peek(); await failing.settled();
  ok(failing.peek()?.value.count === 3, "a read that fails keeps the last good value");
}

// --- a hung read is bounded; a value too old to vouch for is left out ------------
{
  let t = 1_000_000, reads = 0, mode = "ok";
  const cell = proofCell(() => { reads++; return mode === "hang" ? new Promise(() => {}) : { value: { count: 5 }, at: t }; }, { ttlMs: 60_000, timeoutMs: 30, maxAgeMs: 300_000, now: () => t });
  cell.peek(); await cell.settled();
  ok(cell.peek()?.value.count === 5 && reads === 1, "a read that answers is held");
  mode = "hang"; t += 61_000;
  ok(cell.peek()?.value.count === 5, "while the next read hangs, the value inside its freshness window is still served");
  await cell.settled();
  ok(reads === 2, "the hung read is abandoned at its timeout");
  cell.peek();
  await new Promise((r) => setImmediate(r));
  ok(reads === 3, "after the timeout the next peek starts a new read, not pinned behind the hung one");
  await cell.settled();
  t += 300_000;
  ok(cell.peek() === null, "past its freshness window with every read hung, the figure is left out (never stale, never a zero)");
  ok(homeProofFigures({ uptime: cell.peek() }).length === 0, "and no figure is drawn for it");
}

// --- stubbed sources render as figures with an as-of each ---------------------------
const AT = { u: Date.UTC(2026, 10, 11, 10, 0, 0), e: Date.UTC(2026, 10, 11, 10, 1, 0), c: Date.UTC(2026, 10, 11, 10, 2, 0), l: Date.UTC(2026, 10, 11, 10, 3, 0) };
const full = homeProofFigures({
  uptime: { value: { pct: 99.9512, observed: 25000, windowDays: 90 }, at: AT.u },
  external: { value: { count: 1234 }, at: AT.e },
  chains: { value: { count: RAILS.length }, at: AT.c },
  latency: { value: { p50Ms: 212.4 }, at: AT.l },
});
{
  ok(full.map((f) => f.key).join(",") === "uptime,paid,chains,latency", `four figures in order (${full.map((f) => f.key).join(",")})`);
  const html = ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { settledOnChain: 1300, external: { count: 1234, usd: 56.78 }, proof: full });
  const h = hero(html);
  const fig = (key) => (h.match(new RegExp(`<a class="hm-own-fig" id="hm-own-${key}"[^>]*>[\\s\\S]*?</a>`)) || [""])[0];
  ok(/>99\.951%</.test(fig("uptime")) && /href="\/status"/.test(fig("uptime")) && fig("uptime").includes(`data-as-of="${new Date(AT.u).toISOString()}"`), "uptime is served with its value, its /status link and its as-of");
  // 100% is printed only when no check failed (src/uptime-percent.js): one
  // failure in 28,330 checks is 99.9965, which the page showed as 100%.
  const up = (value) => homeProofFigures({ uptime: { value: { windowDays: 90, ...value }, at: AT.u } })[0]?.value;
  ok(up({ pct: 99.9965, observed: 28330, down: 1 }) === "99.996%", `one failed check in 28,330 never reads 100% (${up({ pct: 99.9965, observed: 28330, down: 1 })})`);
  ok(up({ pct: 99.9965, observed: 28330 }) === "99.996%" && up({ pct: 99.9996, observed: 250000 }) === "99.999%", "the same without a failure count: a share under 100 never rounds up to 100");
  ok(up({ pct: 100, observed: 9000000, down: 1 }) === "99.999%", "a share stored as 100 with one failed check stays under 100");
  ok(up({ pct: 100, observed: 28330, down: 0 }) === "100%" && up({ pct: 100, observed: 28330 }) === "100%", "control: no failed check reads 100%");
  ok(up({ pct: 98.2149, observed: 500, down: 9 }) === "98.21%" && up({ pct: 99.9512, observed: 25000, down: 12 }) === "99.951%", "two places under 99.9, three from it");
  ok(uptimePercentText(null) === "n/a" && uptimePercentText(undefined, { down: 0 }) === "n/a", "no reading is n/a");
  ok(/>1,234</.test(fig("paid")) && /external payments/.test(fig("paid")) && fig("paid").includes(`data-as-of="${new Date(AT.e).toISOString()}"`), "external payments are served with their value and as-of");
  ok(new RegExp(`>${RAILS.length}<`).test(fig("chains")) && fig("chains").includes(`data-as-of="${new Date(AT.c).toISOString()}"`), "chains live are served from the count given, with an as-of");
  // Three proof points in the hero, in the server's order: the median latency
  // is the fourth, drawn when one of the first three has no reading.
  ok(fig("latency") === "" && (h.match(/class="hm-own-fig"/g) || []).length === 3, "the hero draws three figures, and with all four read the median latency is not one of them");
  {
    const short = ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { proof: full.filter((f) => f.key !== "uptime") });
    ok(/id="hm-own-latency"[^>]*>[\s\S]*?212 ms/.test(short) && (short.match(/class="hm-own-fig"/g) || []).length === 3, "with one of the first three missing the hero draws the median latency");
  }
  {
    // The figures sit in the start band as one row, after the hero's text and
    // before the live panel, which spans the band's width under them.
    const own = html.indexOf('class="hm-own"'), panel = html.indexOf('class="hm-obsidian receipt"'), headText = html.indexOf('class="ml-stagger hm-head-text"'), band = html.indexOf('<section class="hm-start"');
    ok(headText > -1 && band > headText && own > band && panel > -1 && own < panel, "the hero's own figures are in the start band's first column, after the hero's text, before the live panel");
  }
  ok(placeholders(h).length === 0, `the served hero holds no dash or loading placeholder (found: ${placeholders(h).join(" ") || "none"})`);
  ok(/66 of our own test purchases are not counted above/.test(h) && /\$56\.78 external revenue/.test(h), "our own test purchases are footnoted under the external figure");
  ok(/id="hm-live-stats" hidden/.test(h), "the ecosystem row is served hidden until the live view answers");
  ok(!/>1,300</.test(h), "the total that includes our own wallets is not shown as a figure");
}
{
  // A source with nothing yet leaves its figure out: no dash, no zero.
  const some = homeProofFigures({ uptime: null, external: null, chains: { value: { count: RAILS.length }, at: AT.c }, latency: { value: { p50Ms: 0 }, at: AT.l } });
  ok(some.map((f) => f.key).join(",") === "chains", "a missing or zero source is left out");
  const h = hero(ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { proof: some }));
  ok(!/id="hm-own-(uptime|paid|latency)"/.test(h) && placeholders(h).length === 0 && !/>0</.test((h.match(/<div class="hm-own"[\s\S]*?<\/div>/) || [""])[0]), "the left-out figures render nothing in their place");
  { const { homeProofFigures } = await import("../src/home-proof.js"); const label = (n) => homeProofFigures({ chains: { value: { count: n }, at: 1 } })[0].label;
    ok(label(1) === "chain live" && label(11) === "chains live", "one chain is a chain, not chains"); }
  // Zero is "nothing yet", never a figure: no "0 chains live", no uptime
  // from a window with no observations.
  const zeroChains = homeProofFigures({ chains: { value: { count: 0 }, at: AT.c }, latency: { value: { p50Ms: 90 }, at: AT.l } });
  ok(zeroChains.map((f) => f.key).join(",") === "latency", `zero offered chains draw no chains figure (${zeroChains.map((f) => `${f.key}=${f.value}`).join(",")})`);
  const unobserved = homeProofFigures({ uptime: { value: { pct: 100, observed: 0, windowDays: 90 }, at: AT.u }, latency: { value: { p50Ms: 90 }, at: AT.l } });
  ok(unobserved.map((f) => f.key).join(",") === "latency", `uptime with no observations draws no uptime figure (${unobserved.map((f) => `${f.key}=${f.value}`).join(",")})`);
  // A count that is not a number (NaN, a word, Infinity, negative) is "nothing
  // measured", never drawn: the hero must not print NaN or a minus figure.
  for (const bad of [NaN, "n/a", undefined, null, Infinity, -4, "12abc"]) {
    const figs = homeProofFigures({ external: { value: { count: bad }, at: AT.e }, uptime: { value: { pct: bad, observed: 10, windowDays: 90 }, at: AT.u }, latency: { value: { p50Ms: bad }, at: AT.l }, chains: { value: { count: bad }, at: AT.c } });
    const hh = hero(ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { proof: figs }));
    ok(figs.length === 0 && !/NaN|Infinity|∞|>-\d/.test(hh), `the value ${typeof bad === "string" ? `"${bad}"` : String(bad)} draws no figure (${figs.map((f) => `${f.key}=${f.value}`).join(",") || "none"})`);
  }
  const zh = hero(ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { proof: homeProofFigures({ uptime: { value: { pct: 100, observed: 0, windowDays: 90 }, at: AT.u }, external: { value: { count: 0 }, at: AT.e }, chains: { value: { count: 0 }, at: AT.c } }) }));
  ok(!/class="hm-own"/.test(zh) && !/id="hm-own-/.test(zh), "a hero fed only zero sources draws no figure at all");
  // The status line beside the buttons follows the same offer.
  const line = (o) => hero(ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], { chainsOffered: o }));
  ok(/>3 chains( \+ Tempo)? live</.test(line(3).replace(/<span class="ml-dot"><\/span>/, "")) && !/chains( \+ Tempo)? live/.test(line(0)), "the hero's chains-live line counts the offered chains and leaves the count out at zero");
  const none = hero(ledgerHomePage("https://agent402.tools", catalog, {}, {}, []));
  ok(!/class="hm-own"/.test(none) && placeholders(none).length === 0, "with no figures at all the panel serves no grid and no placeholder");
  ok(!/not counted above/.test(none), "no footnote without the figure it qualifies");
}

// --- the changelog names the figures by the labels the hero draws ---------------
{
  const { readFileSync } = await import("node:fs");
  const labels = full.map((f) => f.label.split(" · ")[0]);
  for (const file of ["CHANGELOG.md", "src/changelog.js"]) {
    const text = (file === "CHANGELOG.md" ? readChangelogMd() : readFileSync(new URL(`../${file}`, import.meta.url), "utf8")).replace(/\s+/g, " ");
    const entry = (text.match(/home page hero shows ([^.]*)\./) || [])[1] || "";
    ok(entry && labels.every((l) => entry.includes(l)) && !/outside calls/.test(entry), `${file}: the hero entry names each figure by its label (${labels.join(", ")}): "${entry}"`);
  }
}

// --- a slow source does not hold the page --------------------------------------------
{
  let started = 0;
  // Never answers: only a page that does not wait on it can render.
  const slow = proofCell(() => { started++; return new Promise(() => {}); });
  const lim = bound(50, 4);
  const { value: html, ms } = timeOurs(() => ledgerHomePage("https://agent402.tools", catalog, {}, {}, [], {
    proof: homeProofFigures({ uptime: slow.peek(), chains: { value: { count: RAILS.length }, at: AT.c } }),
  }));
  await new Promise((r) => setImmediate(r));
  ok(started === 1 && /id="hm-own-chains"/.test(html) && !/id="hm-own-uptime"/.test(html), "with a source that never answers, the page renders the figures it has and leaves that one out");
  ok(ms <= lim.ms, `the render took ${ms.toFixed(1)} ms (${lim.note})`);
}

// --- the served page -------------------------------------------------------------------
{
  const token = "home-proof-probe-token";
  // Three outside payments in the revenue ledger the server reads (a file of
  // its own, written by a child so this process never opens a ledger), so the
  // paid figure has something to draw and a server that drops it is seen.
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { spawnSync } = await import("node:child_process");
  const ledgerDir = mkdtempSync(join(tmpdir(), "a402-home-proof-ledger-"));
  const ledger = join(ledgerDir, "rev.db");
  const WALLET = "0x00000000000000000000000000000000000a4021";
  const seed = spawnSync(process.execPath, ["--input-type=module", "-e", `
    await import(${JSON.stringify(new URL("./lib/offline-stores.js", import.meta.url).href)});
    const { recordTransfer } = await import(${JSON.stringify(new URL("../src/revenue-ledger.js", import.meta.url).href)});
    const now = Math.floor(Date.now() / 1000);
    for (let i = 1; i <= 3; i++) recordTransfer({ chain: "base", wallet: ${JSON.stringify(WALLET)}, txid: "0x" + String(i).padStart(64, "0") + ":0", tx_hash: "0x" + String(i).padStart(64, "0"), block: 1000 + i, when_ts: now - i * 60, payer: "0x" + String(i).padStart(40, "b"), usd: 0.05, asset: "USDC", external: 1 });
  `], { env: { ...process.env, REVENUE_LEDGER_DB: ledger, STATE_DATABASE_URL: "" }, encoding: "utf8" });
  ok(seed.status === 0, `seeded three outside payments in a ledger of the test's own (${seed.status}${seed.stderr ? `: ${seed.stderr.slice(0, 200)}` : ""})`);
  const srv = await bootServer({ env: { FREE_MODE: "true", STATUS_PROBE_TOKEN: token, WALLET_ADDRESS: WALLET, REVENUE_LEDGER_DB: ledger }, stores: "home-proof" });
  try {
    const now = Date.now();
    const probes = Array.from({ length: 12 }, (_, i) => ({ component: "api", ok: i !== 3, ts: now - (12 - i) * 300_000 }));
    const w = await fetch(`${srv.url}/api/status/probe`, { method: "POST", headers: { "content-type": "application/json", "x-operator-token": token }, body: JSON.stringify({ source: "heartbeat", probes }) });
    ok(w.status === 200, `the probe intake recorded the test observations (${w.status})`);

    const first = await fetch(`${srv.url}/`);
    const h1 = hero(await first.text());
    ok(first.status === 200 && placeholders(h1).length === 0, `GET / serves the hero with no placeholder (found: ${placeholders(h1).join(" ") || "none"})`);
    // The chains figure is the offer /api/rails reports, not the static
    // list: present with that count when a rail is offered, absent otherwise.
    const chains = (h1.match(/<a class="hm-own-fig" id="hm-own-chains"[^>]*>[\s\S]*?<\/a>/) || [""])[0];
    const offered = Number((await (await fetch(`${srv.url}/api/rails`)).json()).offered) || 0;
    ok(offered > 0
      ? new RegExp(`>${offered}<`).test(chains) && /data-as-of="\d{4}-\d\d-\d\dT[^"]+"/.test(chains)
      : chains === "" && !/chains live/.test(h1),
    `GET / serves the chains figure from the offered rails (/api/rails offered ${offered}, of ${RAILS.length} listed): ${chains ? "drawn" : "left out"}`);

    // The uptime cell reads the /status snapshot in the background; the page
    // carries the figure once that read lands (deadline, not a fixed sleep).
    let uptime = "";
    const deadline = Date.now() + 30_000;
    while (!uptime && Date.now() < deadline) {
      const h = hero(await (await fetch(`${srv.url}/`)).text());
      uptime = (h.match(/<a class="hm-own-fig" id="hm-own-uptime"[^>]*>[\s\S]*?<\/a>/) || [""])[0];
      if (!uptime) await new Promise((r) => setTimeout(r, 200));
    }
    ok(/>91\.67%</.test(uptime) && /href="\/status"/.test(uptime) && /data-as-of="\d{4}-/.test(uptime), `GET / serves uptime as the outside observations measured it (${uptime.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() || "absent"})`);

    const stats = await fetch(`${srv.url}/api/stats`);
    ok(stats.status === 200, `/api/stats still answers (${stats.status})`);
    // The paid figure: the server reads the seeded outside payments and the
    // hero draws the same count /api/stats publishes.
    const ext = (await stats.json())?.settledExternal;
    const paid = (hero(await (await fetch(`${srv.url}/`)).text()).match(/<a class="hm-own-fig" id="hm-own-paid"[^>]*>[\s\S]*?<\/a>/) || [""])[0];
    ok(ext?.count === 3, `/api/stats reads the three seeded outside payments (${JSON.stringify(ext ?? null)})`);
    ok(/>3</.test(paid) && /external payments/.test(paid) && /data-as-of="\d{4}-/.test(paid), `GET / draws the external payments figure the server measured (${paid.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim() || "absent"})`);
  } finally {
    await srv.stop();
    rmSync(ledgerDir, { recursive: true, force: true });
  }
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
