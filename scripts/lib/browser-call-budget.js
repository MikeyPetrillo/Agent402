// The client limit the example sweeps give a call that runs in the shared
// Chromium pool. Such a call waits for a slot (up to the pool's admission
// deadline) and then runs under the pool's own ceiling (src/tools/render.js
// browserCallBoundMs), so under load it can take longer than a sweep's usual
// limit and still be a correct, bounded answer. These slugs get the pool's
// bound plus a margin; every other call keeps the sweep's own limit.
import { browserCallBoundMs } from "../../src/tools/render.js";

export const BROWSER_SLUGS = new Set(["render", "screenshot", "page-speed", "html-frames", "page-images"]);
const MARGIN_MS = 5_000;

/** The client limit for one call: `baseMs`, or for a browser-pool slug at least the pool's bound plus a margin. */
export function clientTimeoutMs(slug, baseMs) {
  return BROWSER_SLUGS.has(slug) ? Math.max(baseMs, browserCallBoundMs() + MARGIN_MS) : baseMs;
}

/** The slug a sweep task's `/api/<slug>` path names (null for any other path). */
export const slugOfApiPath = (path) => /^\/api\/([a-z0-9-]+)$/.exec(String(path || ""))?.[1] ?? null;
