// A data directory of this run's own (AGENT402_DATA_DIR), removed at exit.
// Import it right after ./offline-stores.js: src/data-root.js decides once, at the first
// module that asks, so a suite that sets the variable after its imports shares
// the caller's directory with every run beside it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "a402-own-data-"));
process.env.AGENT402_DATA_DIR = dir;
process.on("exit", () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } });
