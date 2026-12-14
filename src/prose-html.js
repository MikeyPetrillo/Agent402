// Prose that names a route, a well-known path or a setting shows it as code.
//
// Many pages keep a sentence as plain text, because the same string also feeds
// JSON-LD, a JSON document or a test, and escape it where it is drawn. Such a
// sink calls proseHtml in place of its escape: the text is escaped first, then
// each route (`GET /api/find`, `/v1/...`, `/mcp`, `/.well-known/...`) and each
// UPPER_SNAKE setting name standing as its own word is wrapped in <code>. The
// source string stays plain everywhere else it is read.
//
// One pass, one regular expression with no nested quantifier, so a long
// hostile string costs time in proportion to its length.

const ESC = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// A route: an optional method, then one of the served prefixes and its path
// (escaped text: "&amp;" and a short "&lt;your host&gt;" placeholder are part
// of it, and "&" starts nothing else, so no character has two readings); a mark
// such as "." or "?" belongs to it only when more path follows. Or a setting name
// with an underscore.
const IDENT = /(^|[\s(])((?:(?:GET|POST|PUT|DELETE|PATCH) )?\/(?:api|v1|mcp|\.well-known)(?:[\w/{}]|[.?=:-](?=[\w/{}&])|&amp;|&lt;[\w -]{1,40}&gt;)*|[A-Z][A-Z0-9]*_[A-Z0-9_]*[A-Z0-9])(?=$|[\s),.;:!?])/g;

/** Escape `text` and show the routes and setting names in it as code. */
export function proseHtml(text, esc = ESC) {
  return esc(text).replace(IDENT, "$1<code>$2</code>");
}
