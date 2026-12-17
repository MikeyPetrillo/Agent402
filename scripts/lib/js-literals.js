// The string literals of a JavaScript source: each one's text (a template's
// `${...}` expressions are read as code, so their text is not part of the
// literal), its start offset, and the source with every literal's text and
// every comment blanked to spaces (offsets kept), so a caller can read the
// code around a literal without the text of others. A small lexer, not a
// parser: it tells a regular expression from a division by the token before
// it, which is enough for the tree it reads (scripts/test-buyer-error-env-names.js).
const REGEX_AFTER_WORD = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const REGEX_AFTER_CHAR = "(,=:[!&|?{};+-*%<>~^";

export function stringLiterals(src) {
  const lits = [];
  const code = src.split("");
  const n = src.length;
  const blank = (a, b) => { for (let k = a; k < b; k++) if (code[k] !== "\n") code[k] = " "; };
  const templateBraces = []; // brace depth at each open `${`
  let depth = 0, lastSig = "", lastWord = "";
  // Read template text from `from` (just past a backtick or a closing `}`) to
  // the closing backtick or the next `${`.
  const readTemplate = (from) => {
    let j = from, text = "";
    while (j < n) {
      const d = src[j];
      if (d === "\\") { text += src[j + 1] || ""; j += 2; continue; }
      if (d === "`") { lits.push({ start: from - 1, end: j + 1, text }); blank(from, j); return { next: j + 1, open: false }; }
      if (d === "$" && src[j + 1] === "{") { lits.push({ start: from - 1, end: j, text }); blank(from, j); return { next: j + 2, open: true }; }
      text += d; j++;
    }
    return { next: n, open: false };
  };
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === "/" && src[i + 1] === "/") { const e = src.indexOf("\n", i); const end = e < 0 ? n : e; blank(i, end); i = end; continue; }
    if (c === "/" && src[i + 1] === "*") { const e = src.indexOf("*/", i + 2); const end = e < 0 ? n : e + 2; blank(i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let j = i + 1, text = "";
      while (j < n && src[j] !== c && src[j] !== "\n") { if (src[j] === "\\") { text += src[j + 1] || ""; j += 2; continue; } text += src[j]; j++; }
      lits.push({ start: i, end: j + 1, text }); blank(i + 1, j);
      i = j + 1; lastSig = c; lastWord = ""; continue;
    }
    if (c === "`") { const r = readTemplate(i + 1); if (r.open) templateBraces.push(depth); i = r.next; lastSig = "`"; lastWord = ""; continue; }
    if (c === "}" && templateBraces.length && templateBraces[templateBraces.length - 1] === depth) {
      templateBraces.pop();
      const r = readTemplate(i + 1); if (r.open) templateBraces.push(depth);
      i = r.next; lastSig = "`"; lastWord = ""; continue;
    }
    if (c === "/" && (!lastSig || REGEX_AFTER_CHAR.includes(lastSig) || REGEX_AFTER_WORD.has(lastWord))) {
      let j = i + 1, inClass = false;
      while (j < n && src[j] !== "\n") { const d = src[j]; if (d === "\\") { j += 2; continue; } if (d === "[") inClass = true; else if (d === "]") inClass = false; else if (d === "/" && !inClass) break; j++; }
      j++; while (j < n && /[a-z]/.test(src[j])) j++;
      blank(i, j); i = j; lastSig = "/"; lastWord = ""; continue;
    }
    if (c === "{") depth++;
    else if (c === "}") depth--;
    if (/[A-Za-z_$0-9]/.test(c)) { let j = i; while (j < n && /[A-Za-z_$0-9]/.test(src[j])) j++; lastWord = src.slice(i, j); lastSig = "a"; i = j; continue; }
    if (!/\s/.test(c)) { lastSig = c; lastWord = ""; }
    i++;
  }
  return { lits, code: code.join("") };
}
