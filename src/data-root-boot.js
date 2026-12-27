// Prints where this server's file stores live, once, before any store opens.
// Imported by src/server.js ahead of every module that opens a store, so the
// line is in the log even when a store fails to open. The text is
// dataRootReport's (src/data-root.js): directory and variable names only.
import { dataRootReport } from "./data-root.js";

for (const line of dataRootReport().lines) console.log(line);
