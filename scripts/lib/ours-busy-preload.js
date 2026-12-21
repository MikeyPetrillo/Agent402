// --import preload of scripts/test-batch-paid-guard.js: the sql-guard tool
// answers a busy refusal of this server's own to an input naming `ours_busy`,
// so a batch is cut short by our limit on cue. Refused outside that stub boot.
import { registerHooks } from "node:module";
import { isMainThread } from "node:worker_threads";
import { pathToFileURL } from "node:url";
import { join } from "node:path";

if (isMainThread && process.env.CDP_ORIGIN_STUB !== "1") throw new Error("ours-busy preload: refusing to load outside its test");
const KIT = pathToFileURL(join(process.cwd(), "src", "tools", "sql-guard-kit.js")).href;
registerHooks({
  load(url, context, nextLoad) {
    const r = nextLoad(url, context);
    if (url !== KIT || r.format !== "module" || r.source == null) return r;
    const text = typeof r.source === "string" ? r.source : Buffer.from(r.source).toString("utf8");
    return { ...r, source: `${text}
;for (const t of SQL_GUARD_TOOLS) { const run = t.handler; t.handler = async (input, req) => { if (/ours_busy/.test(String(input?.sql || ""))) throw Object.assign(new Error("This server is busy."), { statusCode: 503, shed: true, hint: "busy", attribution: "ours" }); return run(input, req); }; }
` };
  },
});
