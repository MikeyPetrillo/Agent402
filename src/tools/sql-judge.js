// The SQL guard's judgment, read from PostgreSQL's own parse tree (libpg-query).
// Synchronous and unbounded in time, so the server runs it only in the process
// ./sql-guard-pool.js keeps. Every write in the tree is judged wherever it
// sits (a CTE, COPY, PREPARE, a rule, a function body); the one part not judged
// is the statement under an EXPLAIN that does not run it.
import { createHash } from "node:crypto";
import { loadModule, parseSync } from "libpg-query";
import { RISK_CATALOGUE, scrubSql, splitStatements } from "./sql-guard.js";

await loadModule();

const set = (words) => new Set(words.split(" "));
const norm = (s) => s.replace(/\s+/g, " ").trim();

// The first word names the statement's kind.
const KIND_OF = new Map(Object.entries({
  "dml-write": "INSERT UPDATE DELETE MERGE",
  ddl: "CREATE ALTER DROP TRUNCATE COMMENT IMPORT SECURITY REASSIGN",
  read: "SELECT WITH SHOW EXPLAIN VALUES TABLE",
  privilege: "GRANT REVOKE",
  copy: "COPY",
  session: "SET RESET",
}).flatMap(([kind, list]) => list.split(" ").map((v) => [v, kind])));

// System functions that do what a query should not, by name in any schema. No
// other function a query calls is read.
const SYSTEM_FUNCTIONS = set(
  "pg_read_file pg_read_binary_file pg_ls_dir pg_stat_file pg_file_read pg_file_write pg_file_rename pg_file_unlink pg_logdir_ls lo_import lo_export " + // server files
  "pg_terminate_backend pg_cancel_backend pg_reload_conf pg_promote pg_drop_replication_slot " + // other sessions, the server
  "dblink dblink_exec dblink_open dblink_send_query dblink_connect dblink_connect_u query_to_xml query_to_xmlschema query_to_xml_and_xmlschema", // SQL in a string
);

// Statement nodes that are a risk by being there.
const NODE_RISKS = new Map(Object.entries({
  "unread-statement": "DoStmt CallStmt ExecuteStmt",
  "server-access": "LoadStmt AlterSystemStmt",
  "drop-object": "DropStmt DropdbStmt DropTableSpaceStmt DropOwnedStmt DropSubscriptionStmt",
  truncate: "TruncateStmt",
  "privilege-change": "GrantStmt GrantRoleStmt CreateRoleStmt AlterRoleStmt AlterRoleSetStmt DropRoleStmt ReassignOwnedStmt SecLabelStmt AlterDefaultPrivilegesStmt CreateUserMappingStmt AlterUserMappingStmt DropUserMappingStmt",
}).flatMap(([id, list]) => list.split(" ").map((t) => [t, id])));
const DISABLES = set("AT_DisableTrig AT_DisableTrigAll AT_DisableTrigUser AT_EnableReplicaTrig AT_DisableRule AT_EnableReplicaRule AT_DropConstraint AT_DisableRowSecurity AT_NoForceRowSecurity");

// ---- conditions ------------------------------------------------------------
// What a condition can be, read without running it: TRUE or FALSE for every row,
// CONST (one value for the whole statement), PARAM (the same, bound later), or
// ROW (it depends on the row, so it bounds the write).
const TRUE = "true", FALSE = "false", CONST = "const", PARAM = "param", ROW = "row";
const bounds = (state) => state === ROW || state === FALSE;

const sole = (node) => { for (const k in node) return k; };
/** A literal's value, or undefined. A zero or empty value is left out of the tree. */
function literal(node) {
  const c = node?.A_Const;
  if (!c) return undefined;
  if (c.isnull) return null;
  if (c.ival) return c.ival.ival ?? 0;
  if (c.fval) return Number(c.fval.fval);
  if (c.sval) return c.sval.sval ?? "";
  if (c.boolval) return c.boolval.boolval ?? false;
  return undefined;
}
const same = (a, b) => a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b);
const not = (s) => (s === TRUE ? FALSE : s === FALSE ? TRUE : s);
const first = (order, states) => order.find((s) => states.includes(s));
const and = (states) => first([FALSE, ROW, PARAM, CONST, TRUE], states) ?? TRUE;
const or = (states) => first([TRUE, CONST, ROW, PARAM, FALSE], states) ?? FALSE;

function compare(e) {
  const op = e.name?.at(-1)?.String?.sval;
  const { lexpr: l, rexpr: r, kind } = e;
  if (same(l, r)) {
    if (kind === "AEXPR_DISTINCT" || ["<>", "<", ">"].includes(op) && kind === "AEXPR_OP") return FALSE;
    if (kind === "AEXPR_NOT_DISTINCT" || ["=", "<=", ">=", "~~", "~~*"].includes(op)) return TRUE;
  }
  if (kind === "AEXPR_IN" && op === "=" && r?.List?.items?.some((x) => same(l, x))) return TRUE;
  const a = literal(l), b = literal(r);
  if (kind !== "AEXPR_OP" || a === undefined || b === undefined) return null;
  if (a === null || b === null) return FALSE;
  const [x, y] = typeof a === typeof b ? [a, b] : [Number(a), Number(b)];
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  const is = { "=": x === y, "<>": x !== y, "<": x < y, ">": x > y, "<=": x <= y, ">=": x >= y }[op];
  return is === undefined ? null : is ? TRUE : FALSE;
}

function makeTruth() {
  const seen = new WeakMap();
  const truth = (node) => {
    if (node === null || typeof node !== "object") return TRUE; // no condition
    let s = seen.get(node);
    if (!s) { s = read(node); seen.set(node, s); }
    return s;
  };
  // The weakest reading of everything under a node: is a row's column in it?
  const inside = (node) => {
    if (node === null || typeof node !== "object") return CONST;
    let s = CONST;
    for (const k in node) {
      const v = node[k];
      if (v === null || typeof v !== "object") continue;
      const t = k === "ColumnRef" ? (v.fields.every((f) => f.A_Star) ? CONST : ROW) : k === "CurrentOfExpr" ? ROW : k === "ParamRef" ? PARAM : truthless(v);
      if (t === ROW) return ROW;
      if (t === PARAM) s = PARAM;
    }
    return s;
  };
  const held = new WeakMap();
  const truthless = (node) => {
    let s = held.get(node);
    if (!s) { s = inside(node); held.set(node, s); }
    return s;
  };
  const read = (node) => {
    const type = sole(node), n = node[type];
    if (type === "A_Const") {
      const v = literal(node);
      return (typeof v === "string" ? /^\s*(?:t|y|on|1)/i.test(v) : v) ? TRUE : FALSE;
    }
    if (type === "TypeCast" && (n.arg?.A_Const || n.arg?.BoolExpr || n.arg?.A_Expr)) return truth(n.arg);
    if (type === "BoolExpr") {
      const states = n.args.map(truth);
      if (n.boolop === "NOT_EXPR") return not(states[0]);
      if (n.boolop === "AND_EXPR") return and(states);
      // x IS NULL OR x IS NOT NULL
      const tests = new Map();
      for (const a of n.args) if (a.NullTest) {
        const key = JSON.stringify(a.NullTest.arg), other = tests.get(key);
        if (other && other !== a.NullTest.nulltesttype) return TRUE;
        tests.set(key, a.NullTest.nulltesttype);
      }
      return or(states);
    }
    if (type === "BooleanTest" && (n.booltesttype === "IS_TRUE" || n.booltesttype === "IS_NOT_FALSE")) return truth(n.arg);
    if (type === "BooleanTest" && (n.booltesttype === "IS_FALSE" || n.booltesttype === "IS_NOT_TRUE")) return not(truth(n.arg));
    if (type === "A_Expr") {
      const s = compare(n);
      if (s) return s;
    }
    // EXISTS asks only whether a row is there, so what it selects is not read.
    const q = type === "SubLink" && n.subLinkType === "EXISTS_SUBLINK" && n.subselect?.SelectStmt;
    if (q && !q.larg && !q.withClause) {
      const s = and([truthless(q.fromClause ?? {}), q.whereClause ? truth(q.whereClause) : TRUE, truthless(q.havingClause ?? {}), truthless(q.valuesLists ?? {})]);
      return s === TRUE ? CONST : s;
    }
    return truthless(node);
  };
  return truth;
}

// ---- the tree --------------------------------------------------------------
const CATALOG_SCHEMA = /^(?:pg_catalog|pg_toast|information_schema)$/;
const inCatalog = (rel) => Boolean(rel) && (rel.schemaname ? CATALOG_SCHEMA.test(rel.schemaname) : /^pg_/.test(rel.relname));

// The text of a name or a value, under a cast or an argument name.
function textOf(node) {
  let n = node;
  while (n?.TypeCast || n?.NamedArgExpr) n = (n.TypeCast || n.NamedArgExpr).arg;
  const v = literal(n);
  return v === undefined ? undefined : String(v).toLowerCase();
}
/** The risk in setting a session variable: an unknown name may be either of these. */
function settingRisk(name, value) {
  if (name === undefined || name === "session_replication_role") return "replication-role-bypass";
  // Off, a backslash in an ordinary string is an escape, and later statements read otherwise than they were judged.
  if (name === "standard_conforming_strings" && !/^(?:on|true|yes|1)$/.test(value ?? "")) return "unread-statement";
  return null;
}

// EXPLAIN runs its statement when any ANALYZE in its options is not switched off.
const explainRuns = (options = []) => options.some(({ DefElem: o }) => {
  if (o.defname.toLowerCase() !== "analyze") return false;
  const v = o.arg && Object.values(o.arg)[0];
  return !v || !("sval" in v ? /^(?:false|off|0)$/i.test(v.sval) : "boolval" in v ? !v.boolval : !v.ival);
});

/** The risk ids in one statement's tree, and whether it writes. */
function judgeTree(root) {
  const ids = new Set(), truth = makeTruth();
  let dml = false, creates = false, tautology = false;
  const stack = [root];
  const order = [];
  // Positions first, so that two writings of one expression compare equal.
  for (let node; (node = stack.pop());) {
    order.push(node);
    for (const k in node) {
      const v = node[k];
      if (k === "ExplainStmt" && !explainRuns(v.options)) continue;
      if (k === "location") delete node[k];
      else if (v !== null && typeof v === "object") stack.push(v);
    }
  }
  const unbounded = (id, condition) => {
    if (!condition) ids.add(id);
    else if (!bounds(truth(condition))) ids.add("tautological-where");
  };
  const visit = (type, n) => {
    if (NODE_RISKS.has(type)) ids.add(NODE_RISKS.get(type));
    switch (type) {
      case "InsertStmt": case "UpdateStmt": case "DeleteStmt": case "MergeStmt":
        dml = true;
        if (inCatalog(n.relation)) ids.add("system-catalog-write");
        if (type === "UpdateStmt") unbounded("unbounded-update", n.whereClause);
        if (type === "DeleteStmt") unbounded("unbounded-delete", n.whereClause);
        for (const { MergeWhenClause: w } of n.mergeWhenClauses ?? []) {
          const id = { CMD_UPDATE: "unbounded-update", CMD_DELETE: "unbounded-delete" }[w.commandType];
          const on = truth(n.joinCondition);
          if (id && !bounds(and([w.matchKind === "MERGE_WHEN_NOT_MATCHED_BY_SOURCE" ? not(on) : on, truth(w.condition)]))) ids.add(id);
        }
        break;
      case "CopyStmt":
        if (n.is_program) ids.add("copy-from-program");
        else if (n.filename) ids.add("server-access");
        if (n.is_from && inCatalog(n.relation)) ids.add("system-catalog-write");
        break;
      case "CreateTableAsStmt": case "RefreshMatViewStmt": case "intoClause":
        creates = true;
        break;
      case "VariableSetStmt": case "setstmt": {
        const risk = n.kind === "VAR_RESET" || n.kind === "VAR_RESET_ALL" || n.kind === "VAR_SET_MULTI" ? null : settingRisk(n.name.toLowerCase(), textOf(n.args?.[0]) ?? "on");
        if (risk) ids.add(risk);
        break;
      }
      case "FuncCall": {
        const name = n.funcname.at(-1).String.sval.toLowerCase();
        if (SYSTEM_FUNCTIONS.has(name)) ids.add("server-access");
        if (name === "set_config") {
          const arg = (key, at) => textOf(n.args?.find((a) => a.NamedArgExpr?.name === key) ?? (n.args?.[at]?.NamedArgExpr ? undefined : n.args?.[at]));
          const risk = settingRisk(arg("setting_name", 0), arg("new_value", 1));
          if (risk) ids.add(risk);
        }
        break;
      }
      case "A_Indirection": // (x).f can call f(x)
        if (n.indirection.some((i) => SYSTEM_FUNCTIONS.has(i.String?.sval))) ids.add("server-access");
        break;
      case "AlterTableCmd":
        if (n.subtype === "AT_DropColumn" || n.subtype === "AT_DropConstraint") ids.add("drop-column");
        if (DISABLES.has(n.subtype)) ids.add("disable-trigger-or-constraint");
        break;
      case "AlterExtensionContentsStmt": case "AlterPublicationStmt":
        if (n.action === -1 || n.action === "AP_DropObjects") ids.add("drop-object");
        break;
      case "AlterDomainStmt":
        if (n.subtype === "X") ids.add("drop-column");
        break;
      case "Constraint":
        if (n.skip_validation) ids.add("disable-trigger-or-constraint");
        break;
      case "ATAlterConstraint":
        if (n.alterEnforceability && !n.is_enforced) ids.add("disable-trigger-or-constraint");
        break;
      case "AlterEventTrigStmt":
        if (n.tgenabled === "D" || n.tgenabled === "R") ids.add("disable-trigger-or-constraint");
        break;
      case "RenameStmt":
        if (n.renameType === "OBJECT_ROLE") ids.add("privilege-change");
        break;
      case "BoolExpr":
        if (n.boolop === "OR_EXPR" && truth({ BoolExpr: n }) === TRUE) tautology = true;
        break;
      case "whereClause":
        if (truth(n) === TRUE) tautology = true;
        break;
    }
  };
  for (const node of order) for (const k in node) if (node[k] !== null && typeof node[k] === "object") visit(k, node[k]);
  return { ids, dml, creates, tautology };
}

function judgeStatement(text, tree) {
  const { ids, dml, creates, tautology } = judgeTree(tree);
  const verb = /[A-Z]+/.exec(scrubSql(text).scrubbed.toUpperCase())?.[0] ?? null;
  const named = KIND_OF.get(verb) ?? "other";
  if (named === "ddl" && !["drop-object", "truncate", "drop-column"].some((id) => ids.has(id))) ids.add("ddl");
  const mutating = dml || creates || ["ddl", "privilege", "copy"].includes(named) || ids.has("unread-statement") || ids.has("server-access");
  // In a statement that changes something, a condition that is always true, anywhere, is the shape an injection leaves.
  if (mutating && tautology) ids.add("tautological-where");
  return {
    statement: norm(text),
    verb,
    kind: dml && named !== "ddl" && named !== "copy" ? "dml-write" : named,
    mutating,
    riskIds: [...ids],
  };
}

/** PostgreSQL's reading of the whole text as statements, or null when it has none. */
function parseAll(text) {
  try {
    const bytes = Buffer.from(text, "utf8"); // the parser counts bytes
    return (parseSync(text).stmts ?? []).map(({ stmt, stmt_location: at = 0, stmt_len: len }) =>
      judgeStatement(bytes.toString("utf8", at, len ? at + len : bytes.length), stmt));
  } catch (e) {
    // The text does not parse, or nests too deep to read. Anything else (a trap,
    // no memory) says nothing about it, and the caller refuses the call.
    if (e?.name === "SqlError" || e instanceof RangeError || /NUL \(U\+0000\)/.test(e?.message)) return null;
    throw e;
  }
}

/**
 * Full analysis of a submission (one or more statements).
 *
 * @param {string} sql              exactly the text the caller will execute
 * @param {object} [opts]
 * @param {string[]} [opts.allow]   risk ids downgraded from block to warn
 * @param {boolean} [opts.allowMultiStatement]
 * @returns {{ sha256, statementCount, statements, risks, verdict, blocked, policy }}
 */
export function analyzeSql(sql, opts = {}) {
  const text = String(sql);
  const { scrubbed, unterminated, dialect } = scrubSql(text);
  const allow = new Set((opts.allow || []).map((a) => String(a)));
  const read = text.trim() === "" ? [] : parseAll(text);
  const statements = read ?? splitStatements(text, scrubbed).map(({ raw, scrub }) => ({
    statement: norm(raw), verb: /[A-Z]+/.exec(scrub.toUpperCase())?.[0] ?? null, kind: "other", mutating: true, riskIds: [],
  }));

  const collected = [];
  const push = (id, statementIndex, always = false) => {
    const meta = RISK_CATALOGUE[id];
    const severity = meta.severity === "block" && allow.has(id) && !always ? "warn" : meta.severity;
    collected.push({ id, severity, why: meta.why, ...(statementIndex == null ? {} : { statement: statementIndex }) });
  };

  // A text with no parse tree is never certified, so no policy allows it.
  if (!read) push("unread-statement", null, true);
  if (!read && unterminated) push("unterminated-literal");
  if (dialect) push("other-dialect");
  if (statements.length > 1 && !opts.allowMultiStatement) push("multi-statement");
  statements.forEach((s, idx) => s.riskIds.forEach((id) => push(id, idx)));

  const blocked = collected.filter((r) => r.severity === "block");
  return {
    sha256: createHash("sha256").update(text, "utf8").digest("hex"),
    statementCount: statements.length,
    mutating: statements.some((s) => s.mutating),
    statements,
    risks: collected,
    verdict: blocked.length ? "block" : collected.length ? "warn" : "pass",
    blocked: blocked.map((r) => r.id),
    policy: { allow: [...allow].sort(), allowMultiStatement: !!opts.allowMultiStatement },
  };
}
