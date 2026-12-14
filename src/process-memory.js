// The counts-only memory read (/__operator/memory.json): where the process's
// memory sits, at a cost of one step per registered store, so it can be taken
// on production after a deploy. It never walks or samples heap objects, never
// takes a heap snapshot and never starts a profiler
// (scripts/test-process-memory.js scans this file and the route for it).
//
//   process     process.memoryUsage(): rss, heapTotal, heapUsed, external,
//               arrayBuffers (MB). RSS is the whole process: the main heap,
//               worker threads' heaps, native buffers and allocator slack.
//   heap        v8.getHeapStatistics() (MB, and the native and detached
//               context counts), and each V8 space's used and size.
//   stores      every registered store's entry count (src/memory-stores.js
//               memoryStoreCounts), with a fixed per-entry estimate where a
//               store gives one.
//   workers     each tracked pool worker thread's own V8 heap (inside this
//               process's RSS), each asked with a short deadline.
//   children    child processes (a browser, ffmpeg) and their descendants by
//               resident memory, read from /proc on Linux (their memory is NOT
//               in this process's RSS); elsewhere `unavailable`.
import v8 from "node:v8";
import { readFileSync, readdirSync } from "node:fs";
import { memoryStoreCounts, trackedWorkers } from "./memory-stores.js";

const mb = (n) => Math.round((Number(n) || 0) / 1048576 * 10) / 10;
export const CHILD_PROCESS_MAX = 256;
const WORKER_READ_MS = 250;

function readText(path) { try { return readFileSync(path, "utf8"); } catch { return null; } }

/** Child processes of this process and their descendants, by RSS, from /proc (Linux). */
export function childProcessMemory({ procRoot = "/proc", pid = process.pid, max = CHILD_PROCESS_MAX } = {}) {
  let tasks;
  try { tasks = readdirSync(`${procRoot}/${pid}/task`); } catch { return { status: "unavailable", processes: [] }; }
  const childrenOf = (p) => {
    const out = [];
    let ts = [];
    try { ts = p === pid ? tasks : readdirSync(`${procRoot}/${p}/task`); } catch { return out; }
    for (const t of ts) {
      const txt = readText(`${procRoot}/${p}/task/${t}/children`);
      if (txt) for (const c of txt.trim().split(/\s+/)) if (/^\d+$/.test(c)) out.push(Number(c));
    }
    return out;
  };
  const processes = [];
  const queue = childrenOf(pid).map((c) => [c, 1]);
  const seen = new Set();
  let truncated = false;
  while (queue.length) {
    const [p, depth] = queue.shift();
    if (seen.has(p)) continue;
    if (processes.length >= max) { truncated = true; break; }
    seen.add(p);
    const status = readText(`${procRoot}/${p}/status`);
    if (!status) continue;
    const rssKb = Number((status.match(/^VmRSS:\s+(\d+)\s+kB/m) || [])[1]) || 0;
    const name = (readText(`${procRoot}/${p}/comm`) || "").trim().slice(0, 32);
    processes.push({ pid: p, name, depth, rssMb: Math.round(rssKb / 1024 * 10) / 10 });
    if (depth < 4) for (const c of childrenOf(p)) queue.push([c, depth + 1]);
  }
  processes.sort((a, b) => b.rssMb - a.rssMb);
  const totalRssMb = Math.round(processes.reduce((s, x) => s + x.rssMb, 0) * 10) / 10;
  return { status: "ok", count: processes.length, totalRssMb, ...(truncated ? { truncated: true } : {}), processes };
}

async function workerHeaps() {
  const list = trackedWorkers();
  return Promise.all(list.map(async ({ name, worker }) => {
    try {
      const h = await Promise.race([worker.getHeapStatistics(), new Promise((r) => { const t = setTimeout(() => r(null), WORKER_READ_MS); t.unref?.(); })]);
      return h ? { name, usedMb: mb(h.used_heap_size), totalMb: mb(h.total_heap_size), externalMb: mb(h.external_memory) } : { name, status: "no answer within the deadline" };
    } catch (e) { return { name, status: String(e?.message || e).slice(0, 80) }; }
  }));
}

/** The whole read. `extra` (an object, or a function answering one, read
 *  inside the timed part) adds named count-only figures (the index's own counts). */
export async function processMemoryRead({ extra = {} } = {}) {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const m = process.memoryUsage();
  const h = v8.getHeapStatistics();
  const spaces = v8.getHeapSpaceStatistics().map((sp) => ({ space: sp.space_name, usedMb: mb(sp.space_used_size), sizeMb: mb(sp.space_size) }));
  const counts = memoryStoreCounts();
  const added = typeof extra === "function" ? extra() : extra;
  const children = childProcessMemory();
  const syncCpu = process.cpuUsage(cpu0);
  const syncMs = performance.now() - t0;
  const workers = await workerHeaps();
  return {
    process: { rssMb: mb(m.rss), heapTotalMb: mb(m.heapTotal), heapUsedMb: mb(m.heapUsed), externalMb: mb(m.external), arrayBuffersMb: mb(m.arrayBuffers) },
    heap: { totalMb: mb(h.total_heap_size), usedMb: mb(h.used_heap_size), limitMb: mb(h.heap_size_limit), mallocedMb: mb(h.malloced_memory), peakMallocedMb: mb(h.peak_malloced_memory), externalMb: mb(h.external_memory), nativeContexts: h.number_of_native_contexts, detachedContexts: h.number_of_detached_contexts, spaces },
    stores: counts.stores,
    ...added,
    workers,
    children,
    // The synchronous part's own cost: thread CPU and wall time.
    readCpuMs: Math.round((syncCpu.user + syncCpu.system) / 100) / 10,
    readMs: Math.round(syncMs * 10) / 10,
  };
}
