// The SQL guard's judgment, read from PostgreSQL's own parse tree (libpg-query).
// Synchronous and unbounded in time, so the server runs it only in the process
// ./sql-guard-pool.js keeps. Every write in the tree is judged wherever it
// sits (a CTE, COPY, PREPARE, a rule, a function body); the one part not judged
// is the statement under an EXPLAIN that does not run it.
import { createHash } from "node:crypto";
import { loadModule, parseSync } from "libpg-query";
import { provenBounded } from "./sql-bound.js";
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

// System functions that do what a query should not, by name in any schema: read
// from pg_proc, plus the extensions that run SQL on another connection or touch
// files. No other function a query calls is read.
const SYSTEM_FUNCTION = new RegExp(`^(?:${[
  // SQL held in a string, or a whole table, schema or database read by name
  "(?:query|table|schema|database|cursor)_to_xml(?:schema|_and_xmlschema)?|ts_stat|ts_rewrite|dblink(?:_.*)?|crosstab.*|connectby|xpath_table|xslt_process|unschedule|pg_background_launch|pl[a-z0-9]+_inline_handler",
  // the same on a cluster's other nodes, or to and from a bucket
  "run_command_on_[a-z_]+|master_(?:modify_multiple_shards|run_on_worker)|worker_apply_[a-z_]+|query_export_to_s3|table_import_from_s3",
  // server files
  "pg_read_(?:binary_)?file(?:_old)?|pg_ls_.*|pg_stat_file|pg_file_.*|pg_logdir_ls|pg_hba_file_rules|pg_ident_file_mappings|pg_show_.*|pg_settings_.*|pg_config|pg_extension_config_dump|pg_export_snapshot",
  // a table's pages read raw, past its own permissions
  "get_raw_page(?:_fork)?|heap_(?:page_items|page_item_attrs|tuple_infomask_flags)|tuple_data_split|page_(?:header|checksum)|fsm_page_contents|bt_(?:metap|page_stats|multi_page_stats|page_items)|(?:brin|gin|gist|hash)_(?:page_[a-z_]+|page_opaque_info|metapage_info|revmap_data|leafpage_items|bitmap_info)",
  // an index or the buffer list rewritten, checked under its lock, or a server's connections dropped
  "brin_(?:summarize_(?:new_values|range)|desummarize_range)|gin_clean_pending_list|autoprewarm_(?:dump_now|start_worker)|(?:bt_index(?:_parent)?|gin_index)_check|verify_heapam|postgres_fdw_disconnect(?:_all)?|unique_key_recheck|currtid2?",
  // large objects, read, written or moved to and from files; a sequence set by hand
  "lo_(?:import|export|unlink|put|get|open|close|lseek|lseek64|tell|tell64|truncate|truncate64|creat|create|from_bytea)|lowrite|loread|setval",
  // other sessions, the server, its settings, log, replication and statistics
  "pg_(?:terminate|cancel)_backend|pg_log_.*|pg_reload_conf|pg_rotate_logfile(?:_old)?|pg_promote|pg_switch_wal|pg_wal_replay_(?:pause|resume)|pg_backup_(?:start|stop)|pg_create_restore_point",
  "pg_(?:create|copy|drop)_.*replication_slot|pg_replication_(?:slot_advance|origin_.*)|pg_sync_replication_slots|pg_logical_(?:emit_message|slot_.*)|pg_stat_reset.*|pg_(?:restore|clear)_(?:relation|attribute)_stats|pg_import_system_collations|heap_force_.*|pg_truncate_visibility_map|pg_logfile_rotate|binary_upgrade_.*",
  // other sessions' queries and activity, messages to them, locks they wait on, a connection held asleep
  "pg_stat_get_activity|pg_stat_get_backend_.*|pg_stat_statements(?:_info|_reset)?|pg_notify|pg_sleep(?:_for|_until)?|pg_(?:try_)?advisory_.*",
].join("|")})$`);

// PostgreSQL's own pg_ functions a query may call: ones that read a value's type or
// size, an object's definition, this session or this transaction. Every other pg_ name
// (other sessions' locks, progress and transactions, the server's state and files, and
// what a later release adds) is server access, so a name missing here is refused, not passed.
const OWN_PG_FUNCTION = new RegExp(`^pg_(?:${[
  "typeof|backend_pid|client_encoding|my_temp_schema|trigger_depth|is_in_recovery|jit_available|has_role|input_is_valid|input_error_info",
  "column_(?:size|compression|is_updatable)|(?:relation|table|total_relation|indexes|database|tablespace)_size|size_(?:pretty|bytes)",
  "get_(?:constraintdef|expr|function_arg_default|function_arguments|function_identity_arguments|function_result|function_sqlbody|functiondef|indexdef|keywords|catalog_foreign_keys|object_address|partition_constraintdef|partkeydef|replica_identity_index|ruledef|serial_sequence|statisticsobjdef(?:_columns|_expressions)?|triggerdef|userbyid|viewdef)",
  "[a-z_]+_is_visible|(?:index|indexam|index_column)_has_property|describe_object|identify_object(?:_as_address)?|options_to_table",
  "partition_(?:ancestors|root|tree)|sequence_(?:last_value|parameters)|relation_is_(?:publishable|updatable)|collation_(?:for|actual_version)",
  "char_to_encoding|encoding_(?:to_char|max_length)|timezone_(?:abbrevs|names)(?:_.*)?|available_extension(?:s|_versions)|extension_update_paths",
  "current_(?:snapshot|xact_id|xact_id_if_assigned)|snapshot_(?:xip|xmax|xmin)|visible_in_snapshot|prepared_statement|cursor|event_trigger_(?:ddl_commands|dropped_objects|table_rewrite_oid|table_rewrite_reason)",
].join("|")})$`);

// Extension schedulers: each takes SQL to run later. (Not matched as f.g: schedule is an ordinary column name.)
const SCHEDULER = /^(?:cron\..*|(?:.*\.)?(?:schedule|schedule_in_database|alter_job|add_job|run_job|create_job))$/;
// Functions of extensions that send, queue, schedule, move or delete past the statement
// that calls them: every one in a schema an extension makes for itself, and by name those
// put in the caller's schemas. A warning, so never a pass. Any other function outside
// pg_catalog is the caller's own, which this check does not read (its description says so).
const EXTENSION_SCHEMA = /^(?:aws_(?:s3|lambda|commons|ml)|azure_(?:storage|ai|ml)|google_ml|net|pgmq|partman|repack|squeeze|pglogical|spock|bdr|pgq|pgq_ext|londiste|_?timescaledb_[a-z_]+|citus_internal|supabase_functions|pgsodium|vault|pgagent|dbms_(?:job|scheduler|sql|pipe|alert)|utl_(?:file|http|smtp))$/;
const EXTENSION_FUNCTION = /^(?:drop_chunks|(?:de)?compress_chunk|move_chunk|create_hypertable|(?:add|remove)_(?:retention|compression|columnstore|continuous_aggregate|reorder|tiering)_policy|(?:un|create_)distribut[a-z_]*table|create_reference_table|alter_distributed_table|citus_(?:add|remove|drain|disable|move|copy|rebalance|drop|cleanup|set)_[a-z_]+|undo_partition(?:_proc)?|run_maintenance(?:_proc)?|dropgeometry(?:table|column))$/;
const HTTP_FUNCTION = /^http(?:_(?:get|post|put|patch|delete|head))?$/;
// Relations that hold credentials, named where they do not start with pg_.
// And the scheduler's run log (other jobs' commands and their output), whose name is its own.
const SERVER_RELATION = /^(?:_pg_user_mappings|user_mapping_options|job_run_details)$/;
// PostgreSQL's own pg_ relations a query may read: the catalog of objects, and the
// counters kept per table, index and function or for the whole server. Every other pg_ name (credentials,
// settings, files, other sessions' queries, locks, progress and prepared transactions,
// column statistics, large objects, and what a later release adds) is server access.
const OWN_PG_RELATION = new RegExp(`^pg_(?:${[
  "aggregate|am|amop|amproc|attrdef|attribute|auth_members|available_extension(?:s|_versions)|cast|class|collation|constraint|conversion|cursors|database|default_acl|depend|description|enum|event_trigger|extension|foreign_(?:data_wrapper|server|table)|group",
  "index|indexes|inherits|init_privs|language|matviews|namespace|opclass|operator|opfamily|parameter_acl|partitioned_table|policies|policy|prepared_statements|proc|publication(?:_namespace|_rel|_tables)?|range|rewrite|roles|rules|seclabels?|sequences?|shdepend|shdescription|shseclabel",
  "statistic_ext|tables|tablespace|timezone_(?:abbrevs|names)|transform|trigger|ts_(?:config|config_map|dict|parser|template)|type|user|views",
  "stat(?:io)?_(?:xact_)?(?:all|sys|user)_(?:tables|indexes|sequences|functions)|stat_database(?:_conflicts)?",
  "stat_(?:archiver|bgwriter|checkpointer|io|recovery_prefetch|slru|subscription_stats|wal)",
  "search_documents", // an application's own table: the pg_search library for Rails creates it
].join("|")})$`);
// Views and functions of the extensions that show other sessions' queries, the server's
// memory, log or processes, in whatever schema each was installed.
const EXTENSION_NAME = /^(?:pg_(?:stat_(?:statements|monitor|kcache|plans)(?:_.*)?|(?:store_plans|qualstats|buffercache|show_plans)(?:_.*)?|wait_sampling_.*|proctab|query_state|get_(?:wal_(?:records?_info|block_info|fpi_info|stats)(?:_.*)?|logical_snapshot_(?:meta|info)))|pgrowlocks)$/;
// Where a name is the server's own or an extension's: no schema (a pg_ name is found in
// pg_catalog, then on the path), the system's, and the two an extension is created in unless
// told otherwise. There a pg_ name is read only when it is listed as PostgreSQL's own.
const LISTED_SCHEMA = /^(?:pg_catalog|pg_toast|information_schema|public|extensions)$/;
const unknownPg = (name, known) => /^pg_/.test(name) && !known.test(name);
const isListed = (schema) => !schema || LISTED_SCHEMA.test(schema);

// Settings that name the server's commands, files, libraries and connections. (A name with a dot is an application's own.)
const SERVER_SETTING = /^(?:[^.]*_director(?:y|ies)|log_filename|extension_control_path|ssl_[^.]*|krb_[^.]*|[^.]*(?:_command|_file)|[^.]*(?:conninfo|librar|preload)[^.]*)$/;
// Functions f.g can call as g(f).
const isSystemCall = (name) => SYSTEM_FUNCTION.test(name) || EXTENSION_NAME.test(name) || (/^pg_/.test(name) && !OWN_PG_FUNCTION.test(name));
const calledByName = (name) => isSystemCall(name ?? "") || name === "current_setting";

// Statement nodes that are a risk by being there.
const NODE_RISKS = new Map(Object.entries({
  "unread-statement": "DoStmt CallStmt ExecuteStmt",
  "server-access": "LoadStmt AlterSystemStmt NotifyStmt ListenStmt",
  "lock-or-maintenance": "LockStmt ClusterStmt ReindexStmt CheckPointStmt",
  "drop-object": "DropStmt DropdbStmt DropTableSpaceStmt DropOwnedStmt DropSubscriptionStmt",
  truncate: "TruncateStmt",
  "privilege-change": "GrantStmt GrantRoleStmt CreateRoleStmt AlterRoleStmt AlterRoleSetStmt DropRoleStmt ReassignOwnedStmt SecLabelStmt AlterDefaultPrivilegesStmt CreateUserMappingStmt AlterUserMappingStmt DropUserMappingStmt",
}).flatMap(([id, list]) => list.split(" ").map((t) => [t, id])));
const DISABLES = set("AT_DisableTrig AT_DisableTrigAll AT_DisableTrigUser AT_EnableReplicaTrig AT_DisableRule AT_EnableReplicaRule AT_DropConstraint AT_DisableRowSecurity AT_NoForceRowSecurity");

// ---- conditions ------------------------------------------------------------
// Provably true of every row (true), of none (false), or neither (null). Only
// `true` is acted on: nothing passes for being read as false. Whether a write is
// bounded is another question (./sql-bound.js).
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
/** The same expression, where a column with no qualifier is any column of its name. */
function same(a, b) {
  if (a === b) return a !== undefined;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (a.ColumnRef && b.ColumnRef) {
    const x = a.ColumnRef.fields, y = b.ColumnRef.fields;
    return same(x.at(-1), y.at(-1)) && (x.length === 1 || y.length === 1 || same(x.at(-2), y.at(-2)));
  }
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => same(a[k], b[k]));
}

function compare(e) {
  const op = e.name?.at(-1)?.String?.sval;
  const { lexpr: l, rexpr: r, kind } = e, bounds = r?.List?.items;
  if (same(l, r)) {
    if (kind === "AEXPR_DISTINCT" || ["<>", "<", ">"].includes(op) && kind === "AEXPR_OP") return false;
    if (kind === "AEXPR_NOT_DISTINCT" || ["=", "<=", ">=", "~~", "~~*"].includes(op)) return true;
  }
  if (kind === "AEXPR_IN" && op === "=" && bounds?.some((x) => same(l, x))) return true;
  if (kind === "AEXPR_BETWEEN" && bounds?.every((x) => same(l, x))) return true;
  if (kind === "AEXPR_LIKE" && op === "~~" && literal(r) === "%") return true;
  const a = literal(l), b = literal(r);
  if (kind !== "AEXPR_OP" || a === undefined || b === undefined) return null;
  if (a === null || b === null) return null;
  const [x, y] = typeof a === typeof b ? [a, b] : [Number(a), Number(b)];
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  return { "=": x === y, "<>": x !== y, "<": x < y, ">": x > y, "<=": x <= y, ">=": x >= y }[op] ?? null;
}

function truthOf(node) {
  if (node === null || typeof node !== "object") return true; // no condition
  const type = sole(node), n = node[type];
  if (type === "A_Const") {
    const v = literal(node);
    return v === null ? null : typeof v === "string" ? /^\s*(?:t|y|on|1)/i.test(v) : Boolean(v);
  }
  if (type === "TypeCast" && (n.arg?.A_Const || n.arg?.BoolExpr || n.arg?.A_Expr)) return truthOf(n.arg);
  if (type === "BoolExpr") return booleanTruth(n);
  if (type === "BooleanTest") {
    const t = truthOf(n.arg);
    if (t === null) return null;
    if (n.booltesttype === "IS_TRUE" || n.booltesttype === "IS_NOT_FALSE") return t;
    if (n.booltesttype === "IS_FALSE" || n.booltesttype === "IS_NOT_TRUE") return !t;
  }
  return type === "A_Expr" ? compare(n) : null;
}
function booleanTruth(n) {
  const states = n.args.map(truthOf);
  if (n.boolop === "NOT_EXPR") return states[0] === null ? null : !states[0];
  const end = n.boolop === "OR_EXPR"; // the value that decides it alone
  if (states.includes(end)) return end;
  if (!states.includes(null)) return !end;
  if (end) { // x IS NULL OR x IS NOT NULL
    const tests = n.args.filter((a) => a.NullTest).map((a) => a.NullTest).slice(0, 20);
    if (tests.some((a) => tests.some((b) => a.nulltesttype !== b.nulltesttype && same(a.arg, b.arg)))) return true;
  }
  return null;
}

// ---- the tree --------------------------------------------------------------
const CATALOG_SCHEMA = /^(?:pg_catalog|pg_toast|information_schema|cron)$/;
const inCatalog = (rel) => Boolean(rel) && (rel.schemaname ? CATALOG_SCHEMA.test(rel.schemaname) : /^pg_/.test(rel.relname));

// A setting's name or value as written, or undefined when it is not a plain literal
// (a cast can cut or change the text).
function plain(node) {
  const v = literal(node?.NamedArgExpr ? node.NamedArgExpr.arg : node);
  return v === undefined ? undefined : String(v).toLowerCase();
}
/** The risk in setting a session variable: an unknown name may be any of these. */
function settingRisk(name, value) {
  if (name === undefined || name === "session_replication_role") return "replication-role-bypass";
  if (name === "role" || name === "session_authorization") return "privilege-change";
  // Off, a backslash in an ordinary string is an escape, and later statements read otherwise than they were judged.
  if (name === "standard_conforming_strings" && !/^(?:on|true|yes|1)$/.test(value ?? "")) return "unread-statement";
  return SERVER_SETTING.test(name) ? "server-access" : null;
}

// Schemas a search_path must not put a plain table name in: the scheduler's tables and
// the server's own. (pg_catalog is on every path already, and a dump names it.)
const PATH_SCHEMA = /^(?:cron|information_schema|pg_toast)$/;
/** The schemas a search_path value names, or undefined when a part is not a plain literal. */
function pathSchemas(values) {
  if (values.some((v) => v === undefined)) return undefined;
  return values.flatMap((v) => v.split(",")).map((v) => v.trim().replace(/^"(.*)"$/, "$1").trim());
}
/** The risks in a search_path set to these values: each submission is judged alone, so
 *  a path this one points at such a schema, or at a value it cannot read, turns a later
 *  submission's plain table name into a table this check would have refused by name. */
function pathRisks(values) {
  const schemas = pathSchemas(values);
  if (!schemas) return ["search-path-change"];
  // With the scheduler's schema on the path a plain name reads its jobs and their output.
  return schemas.some((v) => PATH_SCHEMA.test(v)) ? ["search-path-change", ...(schemas.includes("cron") ? ["server-access"] : [])] : [];
}

// An option is on when it is named and not switched off: EXPLAIN runs its
// statement under ANALYZE, and VACUUM rewrites its tables under FULL.
const optionOn = (options = [], name) => options.some(({ DefElem: o }) => {
  if (o?.defname.toLowerCase() !== name) return false;
  const v = o.arg && Object.values(o.arg)[0];
  return !v || !("sval" in v ? /^(?:false|off|0)$/i.test(v.sval) : "boolval" in v ? !v.boolval : !v.ival);
});
const explainRuns = (options) => optionOn(options, "analyze");

/** The risk ids in one statement's tree, and whether it writes. */
function judgeTree(root) {
  const ids = new Set();
  // The statement that runs, under an EXPLAIN, PREPARE or COPY: the one write that can be certified.
  let top = root;
  for (let inner; (inner = (top.ExplainStmt ?? top.PrepareStmt ?? top.CopyStmt)?.query);) top = inner;
  top = Object.values(top)[0];
  let dml = false, creates = false, tautology = false, repaths = false;
  const sqlBodies = [];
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
  const visit = (type, n) => {
    if (NODE_RISKS.has(type)) ids.add(NODE_RISKS.get(type));
    switch (type) {
      case "InsertStmt": case "UpdateStmt": case "DeleteStmt": case "MergeStmt":
        dml = true;
        if (inCatalog(n.relation)) ids.add("system-catalog-write");
        if (n !== top || !provenBounded(type, n)) ids.add("bound-not-proven");
        if (type === "UpdateStmt" && !n.whereClause) ids.add("unbounded-update");
        if (type === "DeleteStmt" && !n.whereClause) ids.add("unbounded-delete");
        if (type === "MergeStmt") {
          const on = truthOf(n.joinCondition);
          for (const { MergeWhenClause: w } of n.mergeWhenClauses) {
            const id = { CMD_UPDATE: "unbounded-update", CMD_DELETE: "unbounded-delete" }[w.commandType];
            // Every row, also when a condition that is never true leaves them all unmatched.
            if (id && on === (w.matchKind !== "MERGE_WHEN_NOT_MATCHED_BY_SOURCE") && truthOf(w.condition ?? null) === true) ids.add(id);
          }
        }
        break;
      case "CopyStmt":
        if (n.is_program) ids.add("copy-from-program");
        else if (n.filename) ids.add("server-access");
        if (n.is_from) ids.add("bound-not-proven");
        if (n.is_from && inCatalog(n.relation)) ids.add("system-catalog-write");
        break;
      case "RangeVar": case "relation":
        if (isListed(n.schemaname) && (SERVER_RELATION.test(n.relname) || (/^pg_/.test(n.relname) && !OWN_PG_RELATION.test(n.relname)))) ids.add("server-access");
        if (EXTENSION_NAME.test(n.relname) || n.schemaname === "cron") ids.add("server-access");
        // An extension is created in whatever schema its owner names, and its view of other
        // sessions there reads like a table of the caller's: a warning, so never a pass.
        else if (!isListed(n.schemaname) && unknownPg(n.relname, OWN_PG_RELATION)) ids.add("unknown-pg-name");
        break;
      case "VacuumStmt": // FULL rewrites each table under a lock no other session passes
        if (optionOn(n.options, "full")) ids.add("lock-or-maintenance");
        break;
      case "LockingClause": // FOR UPDATE, FOR SHARE: rows other sessions wait on until the transaction ends
        ids.add("row-lock");
        break;
      case "CreateFunctionStmt": {
        // A LANGUAGE sql body held as a string is read as SQL and every
        // statement in it judged as a top-level one; its write risks are the
        // CREATE's. Any other language's body is not read here.
        const opt = (name) => n.options?.find((o) => o.DefElem?.defname === name)?.DefElem?.arg;
        const lang = opt("language")?.String?.sval?.toLowerCase();
        const as = opt("as")?.List?.items;
        if (lang === "sql" && as?.length === 1 && typeof as[0]?.String?.sval === "string") {
          const body = as[0].String.sval;
          const read = parseAll(body);
          if (!read) ids.add("unread-statement");
          else { sqlBodies.push(body); for (const st of read) for (const id of st.riskIds) if (id !== "ddl") ids.add(id); }
        }
        break;
      }
      case "CreateTableAsStmt": case "intoClause":
        creates = true;
        break;
      case "RefreshMatViewStmt":
        dml = true;
        ids.add(n.skipData ? "truncate" : "bound-not-proven"); // WITH NO DATA empties it
        break;
      case "VariableSetStmt": case "setstmt": {
        const name = n.name?.toLowerCase(), reset = n.kind === "VAR_RESET";
        const risk = !name || n.kind === "VAR_SET_MULTI" || (reset && name === "session_replication_role") ? null
          : settingRisk(name, reset || n.kind === "VAR_SET_DEFAULT" ? "on" : plain(n.args?.[0]));
        if (risk) ids.add(risk);
        if (n === top && (name === "search_path" || n.kind === "VAR_RESET_ALL")) repaths = true;
        if (name === "search_path" && n.kind === "VAR_SET_VALUE") for (const id of pathRisks((n.args ?? []).map(plain))) ids.add(id);
        break;
      }
      case "FuncCall": {
        const name = n.funcname.at(-1).String.sval.toLowerCase();
        // A name in the caller's own schema is the caller's function, unless it is a system one's.
        const own = !isListed(n.funcname.at(-2)?.String.sval);
        if ((own ? SYSTEM_FUNCTION.test(name) || EXTENSION_NAME.test(name) : isSystemCall(name)) || SCHEDULER.test(n.funcname.map((f) => f.String.sval.toLowerCase()).join("."))) ids.add("server-access");
        const schema = n.funcname.at(-2)?.String.sval;
        if (own && !ids.has("server-access") && unknownPg(name, OWN_PG_FUNCTION)) ids.add("unknown-pg-name");
        if (EXTENSION_SCHEMA.test(schema ?? "") || EXTENSION_FUNCTION.test(name) || (!own && HTTP_FUNCTION.test(name))) ids.add("extension-function");
        if (name === "current_setting") {
          const setting = n.args?.[0]?.NamedArgExpr ? undefined : plain(n.args?.[0]);
          if (setting === undefined || SERVER_SETTING.test(setting)) ids.add("server-access");
        }
        if (name === "set_config") {
          const arg = (key, at) => plain(n.args?.find((a) => a.NamedArgExpr?.name === key) ?? (n.args?.[at]?.NamedArgExpr ? undefined : n.args?.[at]));
          const setting = arg("setting_name", 0), risk = settingRisk(setting, arg("new_value", 1));
          if (setting === "search_path") { repaths = true; for (const id of pathRisks([arg("new_value", 1)])) ids.add(id); }
          if (risk) ids.add(risk);
        }
        break;
      }
      case "ColumnRef": // f.g can call g(f)
        if (n.fields.length > 1 && calledByName(n.fields.at(-1).String?.sval)) ids.add("server-access");
        break;
      case "A_Indirection": // so can (x).g
        if (n.indirection.some((i) => calledByName(i.String?.sval))) ids.add("server-access");
        break;
      case "VariableShowStmt": // ALL shows every setting
        if (n.name.toLowerCase() === "all" || SERVER_SETTING.test(n.name.toLowerCase())) ids.add("server-access");
        break;
      case "DiscardStmt": // ALL also resets the role
        if (n.target === "DISCARD_ALL") ids.add("privilege-change");
        break;
      case "TransactionStmt":
        // PREPARE TRANSACTION keeps its locks after the session ends, until someone finishes it.
        if (n.kind === "TRANS_STMT_PREPARE") ids.add("lock-or-maintenance");
        if (/_PREPARED$/.test(n.kind)) ids.add("unread-statement");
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
        if (n.boolop === "OR_EXPR" && booleanTruth(n) === true) tautology = true;
        break;
      case "whereClause":
        if (truthOf(n) === true) tautology = true;
        break;
    }
  };
  for (const node of order) for (const k in node) if (node[k] !== null && typeof node[k] === "object") visit(k, node[k]);
  return { ids, dml, creates, tautology, repaths, sqlBodies };
}

function judgeStatement(text, tree) {
  const { ids, dml, creates, tautology, repaths, sqlBodies } = judgeTree(tree);
  const verb = /[A-Z]+/.exec(scrubSql(text).scrubbed.toUpperCase())?.[0] ?? null;
  const named = creates ? "ddl" : KIND_OF.get(verb) ?? "other"; // SELECT INTO and EXPLAIN ANALYZE CREATE TABLE AS create too
  if (named === "ddl" && !["drop-object", "truncate", "drop-column"].some((id) => ids.has(id))) ids.add("ddl");
  const mutating = dml || ["ddl", "privilege", "copy"].includes(named) || ids.has("unread-statement") || ids.has("server-access") || ids.has("extension-function") || ids.has("lock-or-maintenance");
  // In a statement that changes something, a condition that is always true, anywhere, is the shape an injection leaves.
  if (mutating && tautology) ids.add("tautological-where");
  return {
    statement: norm(text),
    verb,
    kind: dml && named !== "ddl" && named !== "copy" ? "dml-write" : named,
    mutating,
    repaths,
    riskIds: [...ids],
    sqlBodies,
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
 * @param {string[]} [opts.allow]   risk ids downgraded from block to warn; unknown-pg-name is cleared
 * @param {boolean} [opts.allowMultiStatement]
 * @returns {{ sha256, statementCount, statements, risks, verdict, blocked, policy }}
 */
export function analyzeSql(sql, opts = {}) {
  const text = String(sql);
  const { scrubbed, unterminated, dialect: spanDialect, hashOp, hashSplit, functionBodies } = scrubSql(text);
  const allow = new Set((opts.allow || []).map((a) => String(a)));
  const read = text.trim() === "" ? [] : parseAll(text);
  const statements = read ?? splitStatements(text, scrubbed).map(({ raw, scrub }) => ({
    statement: norm(raw), verb: /[A-Z]+/.exec(scrub.toUpperCase())?.[0] ?? null, kind: "other", mutating: true, riskIds: [],
  }));

  // A stacked dollar body is allowed only as a CREATE FUNCTION or PROCEDURE's
  // LANGUAGE sql body that was read and judged; anything else stays another
  // dialect's reading.
  const judgedBodies = new Set(statements.flatMap((s) => s.sqlBodies || []));
  for (const s of statements) delete s.sqlBodies;
  // A # operator is a comment to end of line to another engine, which then runs
  // the text without it: a write with its condition cut off, or the later lines
  // of a string or comment as code. A read that keeps to its lines stays PostgreSQL's.
  const dialect = spanDialect || functionBodies.some((b) => !judgedBodies.has(b)) || hashSplit || (hashOp && statements.some((s) => s.mutating));

  // A search_path changed beside a write can point its table's name at another table.
  if (statements.some((s) => s.repaths)) {
    for (const s of statements) if (s.mutating && !s.riskIds.includes("bound-not-proven")) s.riskIds.push("bound-not-proven");
  }

  const collected = [];
  const push = (id, statementIndex, always = false) => {
    const meta = RISK_CATALOGUE[id];
    // The caller says the pg_ name is its own object: nothing is left to warn
    // about, and the certificate's policy records what was allowed.
    if (id === "unknown-pg-name" && allow.has(id)) return;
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
