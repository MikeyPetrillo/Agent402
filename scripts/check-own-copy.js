#!/usr/bin/env node
// Reads a running self-hosted copy and lists any text of the hosted company
// (agent402.tools) it still shows as its own.
//
//   node scripts/check-own-copy.js https://tools.example.com
//   node scripts/check-own-copy.js http://127.0.0.1:3000 --all   (every page, and all they link)
//
// Without --all it reads the main pages, the guides and the docs. With --all it
// reads everything the sitemaps list and every page and document those link on
// the same server, which is thousands of requests.
//
// It sends plain GET requests to that address alone, pays for nothing and
// changes nothing. Exit 0: nothing found. 1: something found. 2: not read.
import { checkOwnCopy, sitemapPaths, FIXED_PATHS } from "./lib/own-copy-check.js";

const args = process.argv.slice(2);
const target = args.find((a) => !a.startsWith("--"));
let origin;
try { origin = new URL(target).origin; if (!/^https?:/.test(origin)) throw new Error("not http"); } catch {
  console.error("usage: node scripts/check-own-copy.js <url> [--all]   (for example https://tools.example.com)");
  process.exit(2);
}
if (/^https?:\/\/(?:www\.)?agent402\.tools$/.test(origin)) { console.error("That is the hosted service itself. Give the address of your own server."); process.exit(2); }

let paths;
try { paths = [...new Set([...FIXED_PATHS, ...await sitemapPaths(origin, { all: args.includes("--all") })])]; } catch (e) {
  console.error(`${origin} could not be read: ${e?.cause?.code || e?.message || e}`);
  process.exit(2);
}
const { read, found, failed } = await checkOwnCopy(origin, { paths, follow: args.includes("--all") });
const groups = new Map();
for (const f of found) { const k = `${f.what}: ${f.text}`; if (!groups.has(k)) groups.set(k, { set: f.set, paths: [] }); groups.get(k).paths.push(f.path); }
for (const [k, g] of groups) {
  console.log(`${k}\n  on ${g.paths.slice(0, 5).join(", ")}${g.paths.length > 5 ? ` and ${g.paths.length - 5} more` : ""}${g.set ? `\n  settled by ${g.set}` : ""}`);
}
for (const f of failed) console.error(`not read: ${f.path} (${f.error})`);
console.log(found.length ? `\n${groups.size} text${groups.size === 1 ? "" : "s"} of the hosted company in ${read} pages and documents.` : `Nothing of the hosted company in ${read} pages and documents.`);
process.exit(found.length ? 1 : failed.length ? 2 : 0);
