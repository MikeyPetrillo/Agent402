// Runs src/boot-settings.js at import, ahead of every module that reads a
// setting: a problem prints one line each and the process exits 1.
import { bootSettingProblems, freeModeNote } from "./boot-settings.js";

const problems = bootSettingProblems();
if (problems.length) {
  for (const p of problems) console.error(`ERROR: ${p}`);
  process.exit(1);
}
const note = freeModeNote();
if (note) console.warn(note);
