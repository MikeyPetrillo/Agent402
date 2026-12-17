// Chain market ?seller= views are cheap under a burst:
//   - the seller is resolved first; a value that names no listed seller is
//     served from the plain page's memo and never starts a build;
//   - a view for a listed seller is memoized per (chain, all, seller host),
//     single-flight, in a bounded LRU (src/bounded-memo.js);
//   - the build cap applies to cache misses only;
//   - a miss past the cap gets the plain chain page with a busy note (200,
//     noindex, no-store), never a 503, and starts no build.
// Part A drives the memo in process (with --expose-gc for the heap reading);
// part B boots a FREE_MODE server on a seeded index and counts builds through
// /__operator/perf.json; part C boots one whose activity read is slow
// (scripts/lib/slow-activity-preload.js) and sends a burst past the cap.
import "./lib/offline-stores.js"; // per-process and file backends whatever the caller exports (see the file)
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { bootServer } from "./lib/boot-server.js";
import { serverSource } from "./lib/server-source.js";
import { waitUntil } from "./lib/wait-until.js";

// The heap readings need gc(); re-run under --expose-gc when it is absent.
if (typeof globalThis.gc !== "function") {
  const child = spawn(process.execPath, ["--expose-gc", fileURLToPath(import.meta.url)], { stdio: "inherit" });
  child.on("exit", (code, signal) => process.exit(signal ? 1 : code ?? 1));
} else {
  await main();
}

async function main() {
  const { createBoundedMemo, SHED } = await import("../src/bounded-memo.js");
  let pass = 0, fail = 0;
  const ok = (c, m) => { if (c) { pass++; console.log(`ok - ${m}`); } else { fail++; console.error(`FAIL - ${m}`); } };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const mb = (n) => Math.round((n / 1048576) * 10) / 10;

  // ------------------------------------------- the busy note's place (unit)
  {
    const { sellerViewBusyPage } = await import("../src/market-page.js");
    const opts = { chainName: "Base", sellerHost: "seller.example.test", retryHref: "/base?seller=seller.example.test" };
    const NOTE = '<p class="ml-seller-busy"';
    const inMain = sellerViewBusyPage('<html><mainland></mainland><main class="m">body</main></html>', opts);
    ok(inMain.indexOf(NOTE) === inMain.indexOf('<main class="m">') + '<main class="m">'.length, "busy note: a page without the header takes it right after its <main> tag, never after a longer tag name");
    const bare = sellerViewBusyPage("<html><main>body</main></html>", opts);
    ok(bare.indexOf(NOTE) === "<html><main>".length, "busy note: a bare <main> tag takes it after the tag");
    const none = sellerViewBusyPage("<html><body>x</body></html>", opts);
    ok(none.startsWith(NOTE), "busy note: a page with no <main> takes it at the top");
    const open = sellerViewBusyPage("<html><main", opts);
    ok(open.startsWith(NOTE), "busy note: an unclosed <main tag is no place for it");
  }

  // ---------------------------------------------------------------- A. the memo
  {
    const memo = createBoundedMemo({ max: 8, ttlMs: 60_000 });
    let builds = 0;
    const build = async () => { builds++; await sleep(30); return "page"; };
    const got = await Promise.all(Array.from({ length: 50 }, () => memo.get("a", build)));
    ok(builds === 1 && got.every((v) => v === "page"), `50 concurrent misses on one key share one build (${builds} build(s))`);
    await memo.get("a", build);
    ok(builds === 1, "a fresh hit builds nothing");

    const refused = await memo.get("b", build, { admit: () => false });
    ok(refused === SHED && builds === 1 && !memo.has("b"), "a miss the admission refuses resolves to SHED and builds nothing");
    let admits = 0;
    const joinBuild = memo.get("c", build, { admit: () => { admits++; return true; } });
    const joined = await Promise.all(Array.from({ length: 10 }, () => memo.get("c", build, { admit: () => { admits++; return false; } })));
    ok((await joinBuild) === "page" && joined.every((v) => v === "page") && admits === 1, `callers joining a running build never ask admission (${admits} admission read(s))`);

    for (let i = 0; i < 2000; i++) { await memo.get(`k${i}`, async () => `v${i}`); if (memo.size() > memo.max) break; }
    ok(memo.size() <= 8, `after 2000 distinct keys the memo holds at most its bound (${memo.size()} of ${memo.max})`);
    ok(memo.has("k1999") && !memo.has("k0"), "the least recently used entry is the one evicted");

    const byBytes = createBoundedMemo({ max: 100, maxBytes: 1000 });
    for (let i = 0; i < 50; i++) await byBytes.get(`b${i}`, async () => "y".repeat(300));
    ok(byBytes.bytes() <= 1000 && byBytes.size() === 3, `the byte bound holds too (${byBytes.size()} entries, ${byBytes.bytes()} bytes of 1000)`);
    const huge = await byBytes.get("huge", async () => "z".repeat(5000));
    ok(huge.length === 5000 && !byBytes.has("huge") && byBytes.bytes() <= 1000, "a value over the byte bound is returned but not kept");

    let failBuilds = 0;
    await memo.get("f", async () => { failBuilds++; throw new Error("boom"); }).catch(() => null);
    ok(!memo.has("f"), "a failed build is not cached");
    const syncThrow = createBoundedMemo({ max: 4, isPartial: () => { throw new Error("sync"); } });
    await syncThrow.get("s", async () => "never").catch(() => null);
    await sleep(0);
    ok(syncThrow.pendingSize() === 0, "a build that throws before its first await leaves no pending entry behind");

    const swr = createBoundedMemo({ max: 4, ttlMs: 40 });
    let n = 0;
    const b2 = async () => { n++; await sleep(20); return `v${n}`; };
    await swr.get("x", b2);
    await sleep(60);
    const stale = await Promise.all(Array.from({ length: 10 }, () => swr.get("x", b2)));
    ok(stale.every((v) => v === "v1") && n === 2, `an expired entry serves its last value at once while ONE rebuild runs (${n - 1} rebuild(s))`);
    await sleep(40);
    ok((await swr.get("x", b2)) === "v2", "the rebuilt value replaces it");
    const shedStale = createBoundedMemo({ max: 4, ttlMs: 10 });
    let m = 0;
    await shedStale.get("y", async () => `w${++m}`);
    await sleep(20);
    ok((await shedStale.get("y", async () => `w${++m}`, { admit: () => false })) === "w1" && m === 1, "an expired entry still serves when admission refuses its rebuild");

    const partial = createBoundedMemo({ max: 4, ttlMs: 60_000, partialTtlMs: 20, isPartial: () => true });
    let p = 0;
    await partial.get("z", async () => `p${++p}`);
    await sleep(40);
    await partial.get("z", async () => `p${++p}`);
    ok(p === 2, "a value built while state is loading expires after the partial TTL");

    // Heap: values about the size of a chain page, many more distinct keys
    // than the bound, collected and read at checkpoints.
    const big = createBoundedMemo({ max: 64, ttlMs: 60_000 });
    const page = () => randomBytes(100_000).toString("hex");
    const heapAt = [];
    let key = 0;
    for (let round = 0; round < 6; round++) {
      for (let i = 0; i < 500; i++, key++) await big.get(`seller${key}.example`, async () => page());
      globalThis.gc(); globalThis.gc();
      heapAt.push(process.memoryUsage().heapUsed);
    }
    const growth = heapAt[heapAt.length - 1] - heapAt[1];
    console.log(`  in-process heap after each 500 distinct keys (MB): ${heapAt.map(mb).join(", ")}; size ${big.size()}/${big.max}`);
    ok(big.size() <= 64 && growth < 8 * 1048576, `in-process heap is flat over ${key} distinct keys (${mb(growth)} MB from round 2 to round 6)`);
  }

  // ---------------------------------------------------------------- B. the server
  const SELLERS = 400, MEMO_MAX = 16;
  const dir = mkdtempSync(join(tmpdir(), "a402-seller-view-"));
  const now = Date.now();
  const lines = [];
  for (let i = 0; i < SELLERS; i++) {
    const origin = `https://seller${i}.example`;
    // No payTo: a seller view without a wallet runs no activity scan, so the
    // test makes no outbound call.
    const tools = [{ seller: origin, method: "GET", route: `/api/t${i}`, slug: `t${i}`, name: `Tool ${i}`, description: "a test tool", category: "data", tags: ["data"], price: 0.001, networks: ["eip155:8453"] }];
    lines.push(JSON.stringify([origin, { manifest: { name: `Seller ${i}`, homepage: origin }, tools, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1, 1, 1] }]));
  }
  writeFileSync(join(dir, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: lines.length }), ...lines].join("\n") + "\n");
  const TOKEN = "seller-view-operator-token-0123456789";
  let srv = null;
  const bootOpts = {
    stores: "chain-seller-view-memo",
    args: ["--expose-gc"],
    timeoutMs: 60_000,
    env: {
      FREE_MODE: "true", INDEX_CACHE_FILE: join(dir, "x402-index-cache.json"), INDEX_FIRST_CRAWL_DELAY_MS: "999999999",
      X402_INDEX_CRAWL: "on", X402_SYNC_ON_START: "false", MPP_INDEX_CRAWL: "off", REDIS_URL: "", STATE_DATABASE_URL: "", X402_ECONOMY_DB: join(dir, "econ.db"),
      ROUTER_WORKERS: "0", AGENT402_OPERATOR_TOKEN: TOKEN, CHAIN_SELLER_VIEW_MEMO_MAX: String(MEMO_MAX), LOAD_SHED: "off",
    },
  };
  let base = "";
  const op = { headers: { authorization: `Bearer ${TOKEN}` } };
  const views = async () => (await (await fetch(`${base}/__operator/perf.json?top=1`, op)).json()).chainSellerViews;
  const heap = async () => (await (await fetch(`${base}/__operator/heap.json?gc=1`, op)).json()).heapUsedMb;
  try {
    srv = await bootServer(bootOpts);
    base = srv.url;
    ok(true, "server booted");
    let sellers = 0;
    await waitUntil(async () => {
      try { sellers = (await (await fetch(`${base}/api/index?limit=1`)).json()).sellerCount || 0; } catch { /* warming */ }
      return sellers >= SELLERS;
    }, { stepMs: 500 });
    ok(sellers >= SELLERS, `the index warm-started with the seeded sellers inside the 60 s deadline (${sellers})`);

    const plain = await fetch(`${base}/base`);
    const plainHtml = await plain.text();
    ok(plain.status === 200, "the plain page answers");

    // Unknown values: served from the plain page's memo, no seller build.
    const v0 = await views();
    const unknown = await Promise.all(Array.from({ length: 60 }, (_, i) => fetch(`${base}/base?seller=nobody-${i}-${Math.random().toString(36).slice(2)}.example`).then(async (r) => ({ status: r.status, html: await r.text() }))));
    const v1 = await views();
    ok(unknown.every((r) => r.status === 200), `60 concurrent views naming no listed seller all answer 200 (${[...new Set(unknown.map((r) => r.status))].join(",")})`);
    ok(v1.builds === v0.builds && v1.size === v0.size, `they start no seller build and add no memo entry (builds ${v0.builds} -> ${v1.builds}, size ${v1.size})`);
    // A ?seller= answer is never indexed: the plain page with its robots meta
    // set to noindex (the one edit), and the X-Robots-Tag header.
    const plainNoindex = plainHtml.replace(/<meta name="robots" content="[^"]*">/, '<meta name="robots" content="noindex, follow">');
    ok(/<meta name="robots" content="index\b/.test(plainHtml), "control: the plain /base page is indexable");
    ok(plainNoindex !== plainHtml && unknown.every((r) => r.html === plainNoindex), "each is the plain page, byte for byte, but for its robots meta, which reads noindex, follow");
    const ownHost = await fetch(`${base}/base?seller=agent402.tools`);
    ok(ownHost.status === 200 && /\bnoindex\b/.test(ownHost.headers.get("x-robots-tag") || "") && (await ownHost.text()) === plainNoindex && (await views()).builds === v1.builds, "naming this host's own view is the plain page too, noindex in the header and the meta");
    const plainAgain = await fetch(`${base}/base`);
    ok(!plainAgain.headers.get("x-robots-tag") && (await plainAgain.text()) === plainHtml, "control: the plain /base page after them is unchanged, with no X-Robots-Tag");

    // One listed seller, a burst: one build.
    const t0 = Date.now();
    const burst = await Promise.all(Array.from({ length: 40 }, () => fetch(`${base}/base?seller=seller7.example`).then(async (r) => ({ status: r.status, html: await r.text() }))));
    const burstMs = Date.now() - t0;
    const v2 = await views();
    ok(burst.every((r) => r.status === 200), `40 concurrent views of one listed seller all answer 200 (${[...new Set(burst.map((r) => r.status))].join(",")}, ${burstMs} ms)`);
    ok(v2.builds - v1.builds === 1 && (v2.joins - v1.joins) + (v2.hits - v1.hits) === 39, `they cause exactly one build (${v2.builds - v1.builds} build(s), ${v2.joins - v1.joins} joined it, ${v2.hits - v1.hits} hit the memo; page ${burst[0].html.length} bytes)`);
    ok(burst.every((r) => r.html === burst[0].html) && burst[0].html !== plainHtml && burst[0].html.includes("seller7.example"), "every caller gets the same seller view");
    ok(burst[0].html.includes('<meta name="robots" content="noindex, follow">'), "a listed seller's view carries the noindex robots meta");
    const caseVariant = await fetch(`${base}/base?seller=SELLER7.EXAMPLE`);
    ok(caseVariant.status === 200 && (await views()).builds === v2.builds, "a spelling that resolves to the same seller reuses its entry");
    // Cached views in concurrent waves under the listen backlog: macOS caps a
    // socket's backlog at 128 (kern.ipc.somaxconn) whatever the server asks,
    // so a wave past it is refused at connect there and nowhere else; waves
    // under it read the same views on every OS.
    const CACHED_VIEWS = 200, WAVE = 100;
    const t1 = Date.now();
    const cached = [];
    for (let sent = 0; sent < CACHED_VIEWS; sent += WAVE) {
      for (const r of await Promise.all(Array.from({ length: Math.min(WAVE, CACHED_VIEWS - sent) }, () => fetch(`${base}/base?seller=seller7.example`).then(async (r) => ({ status: r.status, html: await r.text() }))))) cached.push(r);
    }
    const v2b = await views();
    console.log(`  ${CACHED_VIEWS} cached views of one seller, ${WAVE} at a time: ${Date.now() - t1} ms`);
    ok(cached.length === CACHED_VIEWS && cached.every((r) => r.status === 200 && r.html === burst[0].html) && v2b.builds === v2.builds, `${CACHED_VIEWS} cached views of one seller, ${WAVE} at a time, all answer the same view and build nothing (${[...new Set(cached.map((r) => r.status))].join(",")}, builds ${v2.builds} -> ${v2b.builds})`);

    // Many distinct listed sellers: the LRU stays within its bound and the
    // heap stays flat.
    let maxSize = 0, shed = 0, served = 0;
    const heapAt = [];
    let next = 0;
    for (let round = 0; round < 4; round++) {
      for (let i = 0; i < 100; i++, next = (next + 1) % SELLERS) {
        const r = await fetch(`${base}/base?seller=seller${next}.example`);
        await r.text();
        if (r.status === 200) served++; else if (r.status === 503) shed++;
        if (i % 25 === 0) maxSize = Math.max(maxSize, (await views()).size);
      }
      const v = await views();
      maxSize = Math.max(maxSize, v.size);
      heapAt.push(await heap());
    }
    const v3 = await views();
    ok(v3.maxBytes === 32 * 1048576 && v3.bytes <= v3.maxBytes, `the memo also holds a byte bound (${Math.round(v3.bytes / 1048576)} of ${v3.maxBytes / 1048576} MB)`);
    ok(maxSize <= MEMO_MAX && v3.max === MEMO_MAX, `after ${served + shed} views of 400 distinct sellers the memo never held more than its bound (max ${maxSize} of ${MEMO_MAX}, ${v3.evictions} evictions)`);
    ok(served === 400 && shed === 0, `sequential distinct views are all served (${served} served, ${shed} shed)`);
    console.log(`  server heap after each 100 distinct sellers, collected (MB): ${heapAt.join(", ")}`);
    ok(heapAt[heapAt.length - 1] - heapAt[0] < 20, `server heap is flat over distinct-seller views (${heapAt[0]} -> ${heapAt[heapAt.length - 1]} MB)`);

    // The build cap applies to misses only: a hit or a join returns before
    // admission is read (part A), and the admission the route passes reads
    // the build gauge, which only a build enters. A local build finishes
    // too fast to hold two at once, so the wiring is pinned from source.
    const src = serverSource();
    const loop = src.slice(src.indexOf("for (const chainKey of Object.keys(SNAPSHOT_RAIL_LABEL))"), src.indexOf("app.get(\"/api/market/:chain/panel\""));
    const memoCall = loop.slice(loop.indexOf("chainSellerViewMemo.get("));
    ok(/admit: \(\) => chainSellerViewsInFlight\.live\(\) < CHAIN_SELLER_VIEW_MAX_INFLIGHT/.test(memoCall), "admission to a build reads the build cap");
    ok(memoCall.indexOf("chainSellerViewsInFlight.enter(") < memoCall.indexOf("buildChainPage(") && /finally \{ releaseView\(\); \}/.test(memoCall), "only a build enters the gauge, and always leaves it");
  } finally {
    if (fail && srv) console.error(srv.log().slice(-3000)); // the server's stderr, which this suite used to inherit
    srv?.child.kill("SIGKILL");
  }

  // ------------------------------------------- C. a burst past the build cap
  // Distinct listed sellers, each with a payTo, so every view build waits on
  // the activity read, which a preload answers slowly and offline
  // (scripts/lib/slow-activity-preload.js). Past the cap of two builds a
  // request gets the plain chain page with a one-line busy note: a 200,
  // never a 503, and nothing built for it.
  {
    const SLOW = 50, ACTIVITY_MS = 1500;
    const dirC = mkdtempSync(join(tmpdir(), "a402-seller-burst-"));
    const linesC = [];
    for (let i = 0; i < SLOW; i++) {
      const origin = `https://burst${i}.example`;
      const payTo = `0x${(i + 1).toString(16).padStart(40, "0")}`;
      const tools = [{ seller: origin, method: "GET", route: `/api/b${i}`, slug: `b${i}`, name: `Burst ${i}`, description: "a test tool", category: "data", tags: ["data"], price: 0.001, networks: ["eip155:8453", "eip155:137"], payToByNetwork: { "eip155:8453": payTo, "eip155:137": payTo } }];
      linesC.push(JSON.stringify([origin, { manifest: { name: `Burst ${i}`, homepage: origin }, tools, fetchedAt: now, source: "manifest", error: null, history: [1, 1, 1, 1, 1] }]));
    }
    writeFileSync(join(dirC, "x402-index-cache.ndjson"), [JSON.stringify({ savedAt: now, format: "ndjson-v1", origins: linesC.length }), ...linesC].join("\n") + "\n");
    let srvC = null;
    try {
      srvC = await bootServer({
        stores: "chain-seller-view-burst",
        args: ["--import", fileURLToPath(new URL("./lib/slow-activity-preload.js", import.meta.url))],
        timeoutMs: 60_000,
        env: {
          ...bootOpts.env, INDEX_CACHE_FILE: join(dirC, "x402-index-cache.json"), X402_ECONOMY_DB: join(dirC, "econ.db"),
          SLOW_ACTIVITY_STUB: "1", SLOW_ACTIVITY_MS: String(ACTIVITY_MS), ALCHEMY_API_KEY: "stub-activity-key", CHAIN_SELLER_VIEW_MEMO_MAX: "256",
        },
      });
      const b = srvC.url;
      const perf = async () => (await (await fetch(`${b}/__operator/perf.json?top=1`, op)).json());
      let n = 0;
      await waitUntil(async () => {
        try { n = (await (await fetch(`${b}/api/index?limit=1`)).json()).sellerCount || 0; } catch { /* warming */ }
        return n >= SLOW;
      }, { stepMs: 500 });
      ok(n >= SLOW, `the burst server warm-started with ${n} seeded sellers`);
      const get = (path) => fetch(`${b}${path}`).then(async (r) => ({ status: r.status, html: await r.text(), robots: r.headers.get("x-robots-tag"), cache: r.headers.get("cache-control"), path }));
      const NOTE = /<p class="ml-seller-busy"[^>]*>([\s\S]*?)<\/p>/;

      // The plain page cold: the first ?seller= burst on /polygon arrives
      // before anyone has asked for /polygon. The cap refuses all but two;
      // those fall back to a plain page built once and shared.
      const coldBurst = await Promise.all(Array.from({ length: 12 }, (_, i) => get(`/polygon?seller=burst${i}.example`)));
      const coldPlain = await get("/polygon");
      const coldFallbacks = coldBurst.filter((r) => NOTE.test(r.html));
      ok(coldBurst.every((r) => r.status === 200), `a burst on a chain whose plain page was never built answers no 5xx (${[...new Set(coldBurst.map((r) => r.status))].join(",")})`);
      ok(coldFallbacks.length >= 10 && coldFallbacks.every((r) => r.html.replace(NOTE, "") === coldPlain.html.replace(/<meta name="robots" content="[^"]*">/, '<meta name="robots" content="noindex, follow">')), `each cold fallback is the one shared plain page plus the note, its robots meta noindex (${coldFallbacks.length} fallbacks)`);
      await waitUntil(async () => (await perf()).chainSellerViews.pending === 0, { stepMs: 200 });

      const plainB = await get("/base");
      ok(plainB.status === 200 && !NOTE.test(plainB.html), "the plain /base page answers, with no note");
      const p0 = await perf();
      const burst = await Promise.all(Array.from({ length: SLOW }, (_, i) => get(`/base?seller=burst${i}.example`)));
      const p1 = await perf();
      const statuses = [...new Set(burst.map((r) => r.status))].join(",");
      ok(burst.every((r) => r.status < 500), `${SLOW} concurrent views of ${SLOW} distinct sellers answer no 5xx (${statuses})`);
      const fallbacks = burst.filter((r) => NOTE.test(r.html));
      const views2 = burst.filter((r) => !NOTE.test(r.html));
      ok(p1.chainSellerViews.builds - p0.chainSellerViews.builds <= 2 && fallbacks.length === SLOW - (p1.chainSellerViews.builds - p0.chainSellerViews.builds), `at most two seller views were built and every other request got the busy fallback (${p1.chainSellerViews.builds - p0.chainSellerViews.builds} built, ${fallbacks.length} of ${SLOW} fallbacks)`);
      const plainBNoindex = plainB.html.replace(/<meta name="robots" content="[^"]*">/, '<meta name="robots" content="noindex, follow">');
      ok(fallbacks.length >= SLOW - 2 && fallbacks.every((r) => r.html.replace(NOTE, "") === plainBNoindex), "every fallback body is the plain /base page plus the note, byte for byte, its robots meta noindex");
      ok(fallbacks.length >= SLOW - 2 && fallbacks.every((r) => {
        const host = /seller=([^&]+)/.exec(r.path)[1];
        const note = NOTE.exec(r.html)[1];
        return note.includes(host) && note.includes(`href="/base?seller=${host}"`);
      }), "each note names its seller and links back to that seller's view");
      ok(fallbacks.length >= SLOW - 2 && fallbacks.every((r) => /\bnoindex\b/.test(r.robots || "") && r.cache === "no-store"), "each fallback carries X-Robots-Tag noindex and Cache-Control no-store");
      ok(views2.every((r) => r.status === 200 && /burst\d+\.example/.test(r.html) && /\bnoindex\b/.test(r.robots || "")), `the admitted builds answered their own seller views, noindex (${views2.length})`);
      ok(p1.shed.chainSellerView - p0.shed.chainSellerView === fallbacks.length && p1.chainSellerViews.shed - p0.chainSellerViews.shed === fallbacks.length, `the fallbacks are counted in the existing chain-seller-view shed counter (${p1.shed.chainSellerView - p0.shed.chainSellerView})`);

      // Control (passes before and after the change): with the cap free, a
      // lone request is that seller's own view, the same bytes a repeat (a
      // memo hit) serves, with no note.
      await waitUntil(async () => (await perf()).chainSellerViews.pending === 0, { stepMs: 200 });
      const lone = await get("/base?seller=burst49.example");
      const again = await get("/base?seller=burst49.example");
      const known = views2.find((r) => r.status === 200 && r.path === "/base?seller=burst49.example");
      ok(lone.status === 200 && !NOTE.test(lone.html) && lone.html.includes("burst49.example") && lone.html !== plainB.html && lone.html === again.html && (!known || known.html === lone.html), "a lone ?seller= request with the cap free returns that seller's own view, unchanged");
      ok(/\bnoindex\b/.test(lone.robots || "") && /^public, max-age=120/.test(lone.cache || ""), "the seller's own view keeps its cache headers and carries the noindex header");
      ok(!plainB.robots, "control: the plain /base page carries no X-Robots-Tag");
    } finally {
      if (fail && srvC) console.error(srvC.log().slice(-3000));
      srvC?.child.kill("SIGKILL");
    }
  }

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}
