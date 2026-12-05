// The markdown changelog is two files: CHANGELOG.md holds the recent releases
// and CHANGELOG-archive.md every older one, moved whole and unchanged (the
// site splits the same history into /changelog and /changelog/archive). A
// reader of the whole history reads both, newest first; a guard that exempts
// the dated history exempts both (CHANGELOG_MD_PATH).
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(import.meta.url), "../../..");
export const CHANGELOG_MD_FILES = Object.freeze(["CHANGELOG.md", "CHANGELOG-archive.md"]);
export const CHANGELOG_MD_PATH = /(^|\/)CHANGELOG(?:-archive)?\.md$/;
/** Both files' text, CHANGELOG.md first. */
export function readChangelogMd(root = ROOT) {
  return CHANGELOG_MD_FILES.map((f) => readFileSync(join(root, f), "utf8")).join("\n");
}
