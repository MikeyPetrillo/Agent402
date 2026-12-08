// What a workflow step runs, for the GitHub token guards in
// scripts/test-ci-secretless-install.js: the simple commands of a run block
// (read at command position, so "gh" inside an echo's quoted text or a
// heredoc is text, not a call), which repository scripts it starts, whether a
// step installs or runs outside package code, and whether a job holds a
// GitHub token. Offline; node built-ins only.
import { readFileSync, existsSync, statSync } from "node:fs";
import { dirname, join } from "node:path";

const KEYWORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!", "time", "env", "exec", "command", "{", "}", "(", "!"]);

/** Every simple command of a shell text: arrays of raw words, the name first. */
export function shellCommands(src) {
  const s = String(src || "");
  const cmds = [];
  let i = 0;
  let pendingHeredocs = [];
  const readWord = () => {
    const st = i;
    while (i < s.length) {
      const c = s[i];
      if (c === "\\") { i += 2; continue; }
      if (c === "'") { const j = s.indexOf("'", i + 1); i = j < 0 ? s.length : j + 1; continue; }
      if (c === '"') {
        i++;
        while (i < s.length && s[i] !== '"') {
          if (s[i] === "\\") { i += 2; continue; }
          if (s[i] === "$" && s[i + 1] === "(" && s[i + 2] !== "(") { i += 2; body(")"); continue; }
          if (s[i] === "`") { i++; body("`"); continue; }
          i++;
        }
        i++;
        continue;
      }
      if (c === "$" && s[i + 1] === "(" && s[i + 2] === "(") { const j = s.indexOf("))", i); i = j < 0 ? s.length : j + 2; continue; }
      if (c === "$" && s[i + 1] === "(") { i += 2; body(")"); continue; }
      if (c === "`") { i++; body("`"); continue; }
      if (c === "$" && s[i + 1] === "{") { const j = s.indexOf("}", i); i = j < 0 ? s.length : j + 1; continue; }
      if (/[\s;|&()<>]/.test(c)) break;
      i++;
    }
    return s.slice(st, i);
  };
  function skipHeredocs() {
    // At a newline: skip each pending heredoc's lines through its delimiter.
    for (const { delim, strip } of pendingHeredocs) {
      for (;;) {
        const end = s.indexOf("\n", i);
        const line = s.slice(i, end < 0 ? s.length : end);
        i = end < 0 ? s.length : end + 1;
        if ((strip ? line.replace(/^\t+/, "") : line).trim() === delim || i >= s.length) break;
      }
    }
    pendingHeredocs = [];
  }
  function body(closer) {
    let cur = null;
    while (i < s.length) {
      const c = s[i];
      if (closer && c === closer) { i++; return; }
      if (c === " " || c === "\t") { i++; continue; }
      if (c === "\\" && s[i + 1] === "\n") { i += 2; continue; }
      if (c === "\n") { i++; cur = null; if (pendingHeredocs.length) skipHeredocs(); continue; }
      if (c === ";" || c === "|" || c === "&" || c === "(" || c === ")") { i++; cur = null; continue; }
      if (c === "#" && !cur) { while (i < s.length && s[i] !== "\n") i++; continue; }
      if (c === "<" && s[i + 1] === "<" && s[i + 2] !== "<") {
        i += 2;
        const strip = s[i] === "-";
        if (strip) i++;
        while (s[i] === " ") i++;
        const w = readWord().replace(/^["']|["']$/g, "");
        if (w) pendingHeredocs.push({ delim: w, strip });
        continue;
      }
      if (c === "<" || c === ">") { i++; while (s[i] === ">" || s[i] === "&" || s[i] === "<") i++; while (s[i] === " ") i++; readWord(); continue; }
      const w = readWord();
      if (!w) { i++; continue; }
      if (!cur) {
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || KEYWORDS.has(w)) continue;
        cur = [w];
        cmds.push(cur);
      } else cur.push(w);
    }
  }
  body(null);
  return cmds;
}

const bare = (w) => String(w || "").replace(/^["']|["']$/g, "").replace(/^\.\//, "");

/** The repository scripts a run block starts: [{ script, args }] (node, bash, sh, source, .). */
export function scriptsRun(run) {
  const out = [];
  for (const [name, ...rest] of shellCommands(run)) {
    if (!["node", "bash", "sh", "source", "."].includes(name)) continue;
    const at = rest.findIndex((w) => !w.startsWith("-"));
    if (at < 0) continue;
    const script = bare(rest[at]);
    if (/^(scripts|workers|services)\/[\w./-]+\.(m?js|sh)$/.test(script)) out.push({ script, args: rest.slice(at + 1).map(bare) });
  }
  return out;
}

/** Whether a run block calls the gh CLI. */
export const runsGh = (run) => shellCommands(run).some(([name]) => name === "gh");

// A repository file that calls gh or reads the token itself: a "gh" string
// (the command it spawns) or a read of GH_TOKEN / GITHUB_TOKEN from the env.
const JS_TOKEN_USE = /(?<![\w-])["'`]gh["'`]|\benv\s*(?:\.\s*(?:GH_TOKEN|GITHUB_TOKEN)\b|\[\s*["'`](?:GH_TOKEN|GITHUB_TOKEN)["'`]\s*\])/;
const codeLines = (src) => src.split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*|#)/.test(l)).join("\n");
/** The relative-import closure of a repository JS file (paths from the root). */
export function importClosure(rel, root) {
  const seen = new Set();
  const walk = (r) => {
    if (seen.has(r) || !existsSync(join(root, r)) || !statSync(join(root, r)).isFile()) return;
    seen.add(r);
    if (!/\.m?js$/.test(r)) return;
    const src = readFileSync(join(root, r), "utf8");
    for (const m of src.matchAll(/^\s*(?:import|export)\b[^"'`;]*?(?:from\s*)?["'](\.{1,2}\/[^"']+)["']/gm)) walk(join(dirname(r), m[1]).split("\\").join("/"));
    for (const m of src.matchAll(/\bimport\(\s*["'](\.{1,2}\/[^"']+)["']\s*\)/g)) walk(join(dirname(r), m[1]).split("\\").join("/"));
  };
  walk(rel);
  return [...seen];
}
/** The files on a script's path that call gh or read the token ([] for none). */
export function tokenUsersOnPath(script, root) {
  if (/\.sh$/.test(script)) {
    const p = join(root, script);
    if (!existsSync(p) || !statSync(p).isFile()) return [];
    const src = readFileSync(p, "utf8");
    return shellCommands(src).some(([n]) => n === "gh") || /\$\{?(GH_TOKEN|GITHUB_TOKEN)\b/.test(codeLines(src)) ? [script] : [];
  }
  return importClosure(script, root).filter((f) => JS_TOKEN_USE.test(codeLines(readFileSync(join(root, f), "utf8"))));
}

// Steps that install packages or run code the repository did not write.
const PKG_CODE_RUN = /\bnpm\s+(ci|install|i|rebuild|exec)\b|\bnpx\b|\byarn\b|\bpnpm\b|\bpip3?\s+install\b|-m\s+pip\s+install\b|\buv\s+pip\b|\bapt(-get)?\s+(-\S+\s+)*install\b|ci-apt-install\.sh|playwright\s+install|\b(curl|wget)\b[^\n]*\|\s*(sudo\s+)?(ba|z)?sh\b/;
const DEP_CACHE_PATH = /node_modules|\.npm\b|pip|site-packages|ms-playwright|\.cache\//;
/** Whether a step installs packages or restores installed package code. */
export function installsPackageCode(st) {
  const run = String(st?.run || "").split("\n").filter((l) => !/^\s*#/.test(l)).join("\n");
  if (PKG_CODE_RUN.test(run)) return true;
  if (/^actions\/cache(\/restore)?@/.test(String(st?.uses || "")) && DEP_CACHE_PATH.test(String(st?.with?.path || ""))) return true;
  return false;
}

export const TOKEN_KEY = /^(GH_TOKEN|GITHUB_TOKEN)$/;
export const TOKEN_VALUE = /\bgithub\s*\.\s*token\b|\bsecrets\s*(?:\.\s*GITHUB_TOKEN\b|\[\s*['"]GITHUB_TOKEN['"]\s*\])/i;
/** The env (or with) entries that hand over a GitHub token. */
export const tokenEntries = (env) => (env && typeof env === "object" ? Object.entries(env) : []).filter(([k, v]) => TOKEN_KEY.test(k) || TOKEN_VALUE.test(String(v))).map(([k]) => k);
/** The write scopes a job's token carries (id-token is not the GitHub token); none block = the repository default, read as write. */
export function writeScopes(wf, job) {
  const p = job?.permissions ?? wf?.permissions;
  if (p === undefined) return ["(repository default)"];
  if (typeof p === "string") return /write/.test(p) ? [p] : [];
  return Object.entries(p || {}).filter(([k, v]) => v === "write" && k !== "id-token").map(([k]) => k);
}
/** Why a step holds or uses the GitHub token: [] for a step that does not. */
export function stepTokenUse(st, root) {
  const why = [];
  const env = [...tokenEntries(st?.env), ...tokenEntries(st?.with)];
  if (env.length) why.push(`holds ${env.join(",")}`);
  const run = String(st?.run || "");
  if (runsGh(run)) why.push("runs gh");
  for (const { script } of scriptsRun(run)) if (tokenUsersOnPath(script, root).length) why.push(`runs ${script}`);
  return why;
}
