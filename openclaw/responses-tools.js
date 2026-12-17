// Responses wire tool types beyond functions, as a coding agent sends them.
//
// The gateway's Responses routes serve function tools only (and namespaces of
// them). A coding agent on the Responses wire may also send:
//   - a custom (freeform) tool, {type:"custom", name, description, format},
//     whose call carries one raw string (Codex's apply_patch on some models).
//     The proxy SERVES it: it goes upstream as a function tool that takes one
//     string field, `input`, and the model's call comes back as a
//     custom_tool_call carrying that string, streamed or not. The agent's
//     history items (custom_tool_call, custom_tool_call_output) go up as their
//     function twins.
//   - a hosted or client-built tool type the gateway has no route for (web
//     search, file search, computer use, MCP, code interpreter, image
//     generation, local shell, shell, apply_patch, and any other type): the
//     proxy answers a 400 that names the type and the tool before any payment,
//     where before it went upstream and failed there.
// A request with only function tools (or none) goes upstream unchanged, and
// its answer passes through byte for byte.

const CUSTOM_INPUT_FIELD = "input";
const GRAMMAR_NOTE_MAX = 4000;

/** The tool types the gateway serves as they are. */
const PASS_TYPES = new Set(["function", "namespace"]);

function bad(message) {
  const e = new Error(message);
  e.statusCode = 400;
  return e;
}

function customAsFunction(t, i) {
  if (typeof t.name !== "string" || !t.name.trim()) throw bad(`tools[${i}]: a custom tool needs a name`);
  const fmt = t.format && typeof t.format === "object" ? t.format : null;
  let note = "Call this tool with the raw tool input as the single string field `input`.";
  if (fmt && fmt.type === "grammar" && typeof fmt.definition === "string") {
    note += ` The input must follow this ${typeof fmt.syntax === "string" ? fmt.syntax : "grammar"} grammar:\n${fmt.definition.slice(0, GRAMMAR_NOTE_MAX)}`;
  }
  const description = [typeof t.description === "string" ? t.description : "", note].filter(Boolean).join("\n\n");
  return {
    type: "function",
    name: t.name,
    description,
    parameters: { type: "object", properties: { [CUSTOM_INPUT_FIELD]: { type: "string", description: "The raw tool input." } }, required: [CUSTOM_INPUT_FIELD], additionalProperties: false },
  };
}

/** The tool type of `t` the proxy refuses, or null. */
function refusedType(t) {
  if (!t || typeof t !== "object" || typeof t.type !== "string") return null;
  if (PASS_TYPES.has(t.type) || t.type === "custom") return null;
  return t.type;
}

/**
 * Rewrites a Responses request body for the gateway.
 * @returns {{ body: object, customNames: Set<string> }} the body to send and
 *   the names of the custom tools it carries as functions (empty: the body is
 *   the caller's own, unchanged).
 * @throws an Error with statusCode 400 that names a tool type the gateway has
 *   no route for.
 */
export function translateResponsesRequest(body) {
  const customNames = new Set();
  if (!body || typeof body !== "object" || !Array.isArray(body.tools)) return { body, customNames };
  for (const [i, t] of body.tools.entries()) {
    const type = refusedType(t);
    if (type) {
      const name = typeof t.name === "string" && t.name ? ` ("${t.name.slice(0, 64)}")` : "";
      throw bad(`tools[${i}]${name} is type "${type.slice(0, 64)}", which Agent402 does not serve on the Responses wire: send function tools (type "function") or custom tools (type "custom"), and leave "${type.slice(0, 64)}" out of this request.`);
    }
    if (t && t.type === "custom") customNames.add(t.name);
  }
  if (!customNames.size) return { body, customNames };
  const out = { ...body, tools: body.tools.map((t, i) => (t && t.type === "custom" ? customAsFunction(t, i) : t)) };
  if (out.tool_choice && typeof out.tool_choice === "object" && out.tool_choice.type === "custom") out.tool_choice = { type: "function", name: out.tool_choice.name };
  if (Array.isArray(out.input)) {
    out.input = out.input.map((it) => {
      if (it && it.type === "custom_tool_call") return { type: "function_call", call_id: it.call_id, name: it.name, arguments: JSON.stringify({ [CUSTOM_INPUT_FIELD]: typeof it.input === "string" ? it.input : "" }) };
      if (it && it.type === "custom_tool_call_output") return { type: "function_call_output", call_id: it.call_id, output: it.output };
      return it;
    });
  }
  return { body: out, customNames };
}

function inputOf(args) {
  try {
    const v = JSON.parse(args);
    if (v && typeof v === "object" && typeof v[CUSTOM_INPUT_FIELD] === "string") return v[CUSTOM_INPUT_FIELD];
  } catch { /* not the shape asked for: the raw text is the input */ }
  return typeof args === "string" ? args : "";
}

const isCustomCall = (item, names) => item && item.type === "function_call" && names.has(item.name);

/** A function_call item for a custom tool, as the custom_tool_call the agent asked for. */
export function customCallOf(item) {
  const { arguments: args, ...rest } = item;
  return { ...rest, type: "custom_tool_call", input: inputOf(args) };
}

/** A Responses answer object with each custom tool's call turned back into a custom_tool_call. */
export function translateResponsesAnswer(doc, names) {
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.output) || !names.size) return doc;
  return { ...doc, output: doc.output.map((it) => (isCustomCall(it, names) ? customCallOf(it) : it)) };
}

/**
 * A stream rewriter for a Responses event stream: feed it the upstream bytes,
 * write what it returns. A custom tool's function events become the custom
 * tool events (its argument deltas are held and sent as one input delta when
 * the arguments are done); every other event is passed as sent.
 */
/** The most characters one streamed event may run to before its blank line. */
export const STREAM_EVENT_MAX_CHARS = 16 * 1024 * 1024;
export function createResponsesStreamTranslator(names, { maxEventChars = STREAM_EVENT_MAX_CHARS } = {}) {
  let buf = "";
  const custom = new Set(); // item ids of custom tool calls in this stream
  const block = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  function rewrite(raw) {
    const lines = raw.split("\n");
    const dataLines = lines.filter((l) => l.startsWith("data:"));
    if (!dataLines.length) return `${raw}\n\n`;
    let ev;
    try { ev = JSON.parse(dataLines.map((l) => l.slice(5).replace(/^ /, "")).join("\n")); } catch { return `${raw}\n\n`; }
    if (!ev || typeof ev !== "object") return `${raw}\n\n`;
    switch (ev.type) {
      case "response.output_item.added":
      case "response.output_item.done":
        if (isCustomCall(ev.item, names)) {
          if (ev.item.id) custom.add(ev.item.id);
          const item = customCallOf(ev.item);
          if (ev.type === "response.output_item.added") item.input = "";
          return block(ev.type, { ...ev, item });
        }
        return `${raw}\n\n`;
      case "response.function_call_arguments.delta":
        return custom.has(ev.item_id) ? "" : `${raw}\n\n`;
      case "response.function_call_arguments.done": {
        if (!custom.has(ev.item_id)) return `${raw}\n\n`;
        const input = inputOf(ev.arguments);
        const { arguments: _a, type: _t, ...rest } = ev;
        return block("response.custom_tool_call_input.delta", { ...rest, type: "response.custom_tool_call_input.delta", delta: input })
          + block("response.custom_tool_call_input.done", { ...rest, type: "response.custom_tool_call_input.done", input });
      }
      default:
        if (ev.response && typeof ev.response === "object" && Array.isArray(ev.response.output)) {
          return block(ev.type || "message", { ...ev, response: translateResponsesAnswer(ev.response, names) });
        }
        return `${raw}\n\n`;
    }
  }
  return {
    // Throws STREAM_EVENT_TOO_LARGE, holding nothing, once an event passes
    // maxEventChars with no blank line to end it. Only the new text (and the
    // three characters a split separator can start in) is searched.
    push(chunk) {
      const sep = /\r?\n\r?\n/g;
      let from = Math.max(0, buf.length - 3), start = 0, out = "";
      buf += chunk;
      for (;;) {
        sep.lastIndex = from;
        const m = sep.exec(buf);
        if ((m ? m.index : buf.length) - start > maxEventChars) {
          buf = "";
          throw Object.assign(new Error(`A streamed event ran past ${maxEventChars} characters, so the stream was stopped.`), { code: "STREAM_EVENT_TOO_LARGE" });
        }
        if (!m) break;
        out += rewrite(buf.slice(start, m.index).replace(/\r/g, ""));
        start = from = m.index + m[0].length;
      }
      if (start) buf = buf.slice(start);
      return out;
    },
    end() { const rest = buf; buf = ""; return rest ? rewrite(rest.replace(/\r/g, "")) : ""; },
  };
}
