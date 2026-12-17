// Single-image entrypoint dispatcher (worker isolation — audit F02/F04/F06).
//
// The API server and the secretless browser/media worker ship in ONE image.
// Each Railway service names its Dockerfile in its own service settings (no
// config file in the repo), and a service that builds this image is told
// which server to boot ONLY by `WORKER_MODE=true` in its own env.
//
// We `import` the chosen server (never spawn a child process), so the gosu
// privilege-drop entrypoint (A402-01) still owns PID 1 and the server still
// receives SIGTERM directly for the graceful drain. WORKER_MODE unset →
// byte-identical main-server boot.
// DECIDE_MODE=true boots the decide service (services/decide) the same way.
const on = (v) => /^(1|true|yes|on)$/i.test((v || "").trim());
if (on(process.env.DECIDE_MODE)) {
  const { boot } = await import("./services/decide/server.js");
  await boot().catch((e) => { console.error("[decide] boot failed:", e); process.exit(1); });
} else {
  // Memory held outside the JavaScript heap (fetched bodies, typed arrays)
  // starts a full collection each time it grows 64 MB past the last one, with
  // gigabytes of heap still free: on a heap of 2 to 3 GB the crawl set off
  // several a minute, and their marking held the event loop a second at a
  // time. With this flag that memory counts toward the heap's own growth
  // limit instead. GC_EXTERNAL_LIMIT=off leaves the engine's default.
  // Measured by scripts/test-gc-external-limit.js.
  if (!on(process.env.WORKER_MODE) && (process.env.GC_EXTERNAL_LIMIT || "").trim().toLowerCase() !== "off") {
    const { setFlagsFromString } = await import("node:v8");
    setFlagsFromString("--external-memory-accounted-in-global-limit");
  }
  await import(on(process.env.WORKER_MODE) ? "./worker/server.js" : "./src/server.js");
}
