// The names a moved src/server/ module takes from server.js after its call
// (bindLate), checked at bind time: each one present, of the declared kind,
// and nothing else handed over. A name removed or renamed in server.js would
// otherwise bind undefined and surface only when a request handler reads it,
// where a best-effort reader can swallow the TypeError; this throws at boot.
//
// `spec` maps each name to "function", or to a list of the method names the
// module calls on that object.
export function checkLateBindings(owner, spec, late) {
  const problems = [];
  for (const [name, kind] of Object.entries(spec)) {
    const v = late?.[name];
    if (kind === "function") {
      if (typeof v !== "function") problems.push(`${name} is ${typeof v}, not a function`);
    } else if (!v || typeof v !== "object") {
      problems.push(`${name} is ${v === null ? "null" : typeof v}, not an object`);
    } else {
      for (const m of kind) if (typeof v[m] !== "function") problems.push(`${name}.${m} is not a function`);
    }
  }
  for (const name of Object.keys(late || {})) if (!Object.hasOwn(spec, name)) problems.push(`${name} is not a name ${owner} takes`);
  if (problems.length) throw new Error(`${owner}.bindLate: ${problems.join("; ")}`);
  return late;
}
