// Finds wall-clock timing readings in a test's source: the class
// scripts/test-wall-clock-timing.js refuses in scripts/.
//
// Wall time measures the machine, not the code: on a host busy with other
// suites a thread waits on the scheduler's run queue in the middle of a span,
// so "read in bounded time" reads 400 ms for 40 ms of work and the check fails
// with nothing of ours in the gap. A span of our own work is timed on the ours
// clock (scripts/lib/ours-clock.js oursMs: wall time less run-queue wait on
// Linux, thread CPU plus off-CPU time while cores sat idle elsewhere), which a
// loaded host does not inflate and which still reads a blocking wait inside
// the span (Atomics.wait, a synchronous sleep or read) as held.
//
// Three shapes are found:
//   span     an elapsed reading `CLOCK - t` over synchronous code: `t` was
//            read from Date.now(), performance.now() or process.hrtime, and
//            nothing between the two readings awaits or schedules (no await,
//            .then, timer, new Promise, or a function body opened in between).
//            A reading in a `while (...)` or `for (...)` header is a spin or a
//            deadline loop, not a measurement, and is not found.
//   gap      an event-loop gap meter on the wall clock: a variable named
//            `last` assigned from a clock, with no ours-clock reading beside it
//            (a meter that reads each gap as the lesser of its wall length and
//            the ours clock's advance is not found).
//   histogram  monitorEventLoopDelay: its histogram is wall time.
// An awaited span (a deadline: "the call ends at its timeout") is not found:
// what it bounds is a wait, which no CPU clock can see. Nor is a reading
// printed inside a template literal's ${...} (a message, not a check).
//
// findWallClockTimings(source) -> [{ kind, line, text }]

const CLOCK = String.raw`(?:Date\.now\(\)|performance\.now\(\)|process\.hrtime\.bigint\(\)|process\.hrtime\(\))`;

// Blanks comments and string or template text (keeping each `${...}`
// expression's code and every newline), so brackets and keywords are read
// from code only. A regex literal is left as it is.
export function codeOnly(src) {
  let out = "", i = 0;
  const n = src.length;
  const stack = []; // "t" while inside template text, "e" for each ${ expression's brace depth
  let braceDepth = 0;
  const exprDepths = [];
  const blank = (s) => s.replace(/[^\n]/g, " ");
  while (i < n) {
    const c = src[i], d = src[i + 1];
    const inTemplate = stack[stack.length - 1] === "t";
    if (inTemplate) {
      if (c === "\\") { out += blank(src.slice(i, i + 2)); i += 2; continue; }
      if (c === "`") { stack.pop(); out += "`"; i++; continue; }
      if (c === "$" && d === "{") { stack.push("e"); exprDepths.push(braceDepth); braceDepth++; out += "${"; i += 2; continue; }
      out += c === "\n" ? "\n" : " "; i++; continue;
    }
    if (c === "/" && d === "/") { const e = src.indexOf("\n", i); const end = e === -1 ? n : e; out += blank(src.slice(i, end)); i = end; continue; }
    if (c === "/" && d === "*") { const e = src.indexOf("*/", i + 2); const end = e === -1 ? n : e + 2; out += blank(src.slice(i, end)); i = end; continue; }
    if (c === "'" || c === '"') {
      let j = i + 1;
      while (j < n && src[j] !== c && src[j] !== "\n") j += src[j] === "\\" ? 2 : 1;
      out += c + blank(src.slice(i + 1, j)) + (j < n ? src[j] : ""); i = j + 1; continue;
    }
    if (c === "`") { stack.push("t"); out += "`"; i++; continue; }
    if (c === "{") braceDepth++;
    if (c === "}") {
      braceDepth--;
      if (stack[stack.length - 1] === "e" && exprDepths[exprDepths.length - 1] === braceDepth) { stack.pop(); exprDepths.pop(); out += "}"; i++; continue; }
    }
    out += c; i++;
  }
  return out;
}

const lineOf = (src, at) => src.slice(0, at).split("\n").length;
const lineText = (src, at) => src.slice(src.lastIndexOf("\n", at - 1) + 1, (src.indexOf("\n", at) + 1 || src.length + 1) - 1).trim();

// Whether the code between two offsets schedules or awaits, or opens a
// function body that is still open at `to` (a callback runs later).
function asyncBetween(code, from, to) {
  const between = code.slice(from, to);
  if (/\bawait\b|\.then\(|\bset(?:Timeout|Interval|Immediate)\b|\bnew\s+Promise\b|\bprocess\.nextTick\b|\bqueueMicrotask\b/.test(between)) return true;
  // A function opened in between and not closed by `to`.
  const stack = [];
  for (let i = 0; i < between.length; i++) {
    const ch = between[i];
    if (ch === "{" || ch === "(") {
      const before = between.slice(Math.max(0, i - 200), i);
      const fn = /=>\s*$/.test(before) || (ch === "{" && /\bfunction\b[^{};]*\)\s*$/.test(before));
      stack.push(fn);
    } else if (ch === "}" || ch === ")") stack.pop();
  }
  // An expression-bodied arrow whose body is the reading itself.
  if (/=>\s*[^{]*$/.test(between.slice(-120)) && !/[;{}]/.test(between.slice(between.lastIndexOf("=>")))) return true;
  return stack.some(Boolean);
}

// Whether the offset sits in the header of a while or for loop.
function inLoopHeader(code, at) {
  let depth = 0;
  for (let i = at - 1; i >= 0; i--) {
    const ch = code[i];
    if (ch === ")") depth++;
    else if (ch === "(") {
      if (depth === 0) return /\b(?:while|for)\s*$/.test(code.slice(Math.max(0, i - 12), i));
      depth--;
    } else if ((ch === "{" || ch === "}") && depth === 0) return false;
  }
  return false;
}

// Whether the offset sits in a template literal's ${...}: a reading printed
// in a message, not one a check judges.
function inTemplateExpression(code, at) {
  const stack = [];
  for (let i = 0; i < at; i++) {
    const ch = code[i];
    if (ch === "{") stack.push(code[i - 1] === "$");
    else if (ch === "}") stack.pop();
  }
  return stack.length > 0 && stack[stack.length - 1] === true;
}

export function findWallClockTimings(source) {
  const code = codeOnly(source);
  const found = [];
  const seen = new Set();
  const startRe = new RegExp(String.raw`(?:\b(?:const|let|var)\s+|[;{(,]\s*|^\s*)(\w+)\s*=\s*${CLOCK}`, "gm");
  let m;
  while ((m = startRe.exec(code))) {
    const name = m[1];
    const startEnd = m.index + m[0].length;
    const useRe = new RegExp(String.raw`${CLOCK}\s*-\s*${name}\b`, "g");
    useRe.lastIndex = startEnd;
    const reassign = new RegExp(String.raw`\b${name}\s*=\s*${CLOCK}`, "g");
    reassign.lastIndex = startEnd;
    const next = reassign.exec(code);
    const stopAt = next ? next.index : code.length;
    let u;
    while ((u = useRe.exec(code)) && u.index < stopAt) {
      if (asyncBetween(code, startEnd, u.index)) break;
      if (inLoopHeader(code, u.index) || inTemplateExpression(code, u.index)) continue;
      const line = lineOf(code, u.index);
      const key = `span:${u.index}`;
      if (seen.has(key)) continue;
      seen.add(key);
      found.push({ kind: "span", line, text: lineText(source, u.index) });
    }
  }
  const gapRe = new RegExp(String.raw`\blast\s*=\s*${CLOCK}`, "g");
  while ((m = gapRe.exec(code))) {
    const from = Math.max(code.lastIndexOf(";", m.index), code.lastIndexOf("{", m.index), code.lastIndexOf("\n", m.index)) + 1;
    const stmtEnd = code.indexOf("\n", m.index);
    const window = code.slice(Math.max(0, from - 400), stmtEnd === -1 ? code.length : stmtEnd + 400);
    if (/Math\.min\(|\boursMs\(|\blastOurs\b/.test(window)) continue;
    const line = lineOf(code, m.index);
    const key = `gap:${line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ kind: "gap", line, text: lineText(source, m.index) });
  }
  const histRe = /\bmonitorEventLoopDelay\s*\(/g;
  while ((m = histRe.exec(code))) found.push({ kind: "histogram", line: lineOf(code, m.index), text: lineText(source, m.index) });
  return found.sort((a, b) => a.line - b.line);
}
