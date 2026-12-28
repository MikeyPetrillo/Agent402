// The A2A 1.0 message shapes this server sends, written out from the
// protocol's normative definition (specification/a2a.proto, revision bdd9c9ed)
// as its JSON mapping reads them: "!" marks a REQUIRED field (present and set;
// a required list holds at least one element, except the tasks of a list
// answer). A field the definition does not have is a finding, so a typo or a
// 0.3 field cannot pass.
import { pushAll } from "./spread-safe.js";

const S = "string", B = "boolean", N = "number", O = "object";
const list = (t) => ({ list: t });
const TYPES = {
  Task: { "id!": S, contextId: S, "status!": "TaskStatus", artifacts: list("Artifact"), history: list("Message"), metadata: O },
  TaskStatus: { "state!": "TaskState", message: "Message", timestamp: "Timestamp" },
  Message: { "messageId!": S, contextId: S, taskId: S, "role!": "Role", "parts!": list("Part"), metadata: O, extensions: list(S), referenceTaskIds: list(S) },
  Part: { text: S, raw: "Base64", url: S, data: "any", metadata: O, filename: S, mediaType: S },
  Artifact: { "artifactId!": S, name: S, description: S, "parts!": list("Part"), metadata: O, extensions: list(S) },
  SendMessageResponse: { task: "Task", message: "Message" },
  ListTasksResponse: { "tasks!": list("Task"), "nextPageToken!": S, "pageSize!": N, "totalSize!": N },
  AgentCard: { "name!": S, "description!": S, "supportedInterfaces!": list("AgentInterface"), provider: "AgentProvider", "version!": S, documentationUrl: S, "capabilities!": "AgentCapabilities", securitySchemes: { map: "SecurityScheme" }, securityRequirements: list(O), "defaultInputModes!": list(S), "defaultOutputModes!": list(S), "skills!": list("AgentSkill"), signatures: list(O), iconUrl: S },
  AgentInterface: { "url!": S, "protocolBinding!": S, tenant: S, "protocolVersion!": S },
  AgentProvider: { "url!": S, "organization!": S },
  AgentCapabilities: { streaming: B, pushNotifications: B, extensions: list("AgentExtension"), extendedAgentCard: B },
  AgentExtension: { uri: S, description: S, required: B, params: O },
  AgentSkill: { "id!": S, "name!": S, "description!": S, "tags!": list(S), examples: list(S), inputModes: list(S), outputModes: list(S), securityRequirements: list(O) },
  SecurityScheme: { apiKeySecurityScheme: O, httpAuthSecurityScheme: "HTTPAuthSecurityScheme", oauth2SecurityScheme: O, openIdConnectSecurityScheme: O, mtlsSecurityScheme: O },
  HTTPAuthSecurityScheme: { description: S, "scheme!": S, bearerFormat: S },
};
const ONE_OF = { Part: ["text", "raw", "url", "data"], SendMessageResponse: ["task", "message"], SecurityScheme: Object.keys(TYPES.SecurityScheme) };
const STATES = new Set(["SUBMITTED", "WORKING", "COMPLETED", "FAILED", "CANCELED", "INPUT_REQUIRED", "REJECTED", "AUTH_REQUIRED"].map((s) => `TASK_STATE_${s}`));
const LEAF = {
  TaskState: (v) => STATES.has(v), Role: (v) => v === "ROLE_USER" || v === "ROLE_AGENT",
  Timestamp: (v) => typeof v === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{3})?Z$/.test(v),
  Base64: (v) => typeof v === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(v),
  any: () => true,
};

/** The ways `value` is not a `type` of the protocol, or []. */
export function a2aFindings(type, value, at = type) {
  if (LEAF[type]) return LEAF[type](value) ? [] : [`${at} is not a ${type}`];
  if (typeof type === "string" && !TYPES[type]) {
    const good = type === O ? value !== null && typeof value === "object" && !Array.isArray(value) : typeof value === type;
    return good ? [] : [`${at} is not a ${type}`];
  }
  if (type.list) return Array.isArray(value) ? value.flatMap((v, i) => a2aFindings(type.list, v, `${at}[${i}]`)) : [`${at} is not a list`];
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [`${at} is not an object`];
  if (type.map) return Object.entries(value).flatMap(([k, v]) => a2aFindings(type.map, v, `${at}.${k}`));
  const out = [], fields = TYPES[type], known = new Map(Object.entries(fields).map(([k, t]) => [k.replace("!", ""), { t, required: k.endsWith("!") }]));
  for (const [k, { t, required }] of known) {
    if (value[k] === undefined) { if (required) out.push(`${at}.${k} is missing`); continue; }
    if (required && t.list && !value[k].length && type !== "ListTasksResponse") out.push(`${at}.${k} is empty`);
    if (required && t === S && value[k] === "" && k !== "nextPageToken") out.push(`${at}.${k} is empty`);
    pushAll(out, a2aFindings(t, value[k], `${at}.${k}`));
  }
  for (const k of Object.keys(value)) if (!known.has(k)) out.push(`${at}.${k} is not a field of ${type}`);
  if (ONE_OF[type] && ONE_OF[type].filter((k) => value[k] !== undefined).length !== 1) out.push(`${at} must hold exactly one of ${ONE_OF[type].join(", ")}`);
  return out;
}
