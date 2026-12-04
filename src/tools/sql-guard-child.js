// Judges SQL for sql-guard-pool.js, one text at a time. Imported by anything
// else, it does nothing.
import { analyzeSql } from "./sql-judge.js";

if (process.send && process.argv.includes("--sql-guard-child")) {
  process.on("disconnect", () => process.exit(0));
  process.on("message", ({ sql, opts }) => {
    let reply;
    try { reply = { analysis: analyzeSql(sql, opts) }; } catch (e) { reply = { error: String(e?.message || e).slice(0, 200) }; }
    process.send(reply);
  });
  process.send({ ready: true });
}
