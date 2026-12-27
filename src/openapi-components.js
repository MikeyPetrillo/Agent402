// Components an OpenAPI document serves and nothing in it points at.
//
// The full document keeps a schema and a parameter only because one tool's
// published example embeds a small spec whose `$ref`s point at them, and a
// crawler that resolves every `$ref` from the root needs them to exist
// (src/pages.js). A subset document without that tool carried them with
// nothing pointing at them. This drops, from the sections a `$ref` can name,
// every entry no `$ref` anywhere in the document names; securitySchemes are
// named by `security` requirements and by prose, so they are left alone.
const REF_SECTIONS = ["schemas", "parameters", "headers", "responses", "requestBodies", "examples", "links", "callbacks", "pathItems"];

/** Every `#/components/<section>/<name>` a `$ref` in `doc` names. */
export function componentRefs(doc) {
  const out = new Set();
  const seen = new Set();
  const walk = (v) => {
    if (!v || typeof v !== "object" || seen.has(v)) return;
    seen.add(v);
    if (Array.isArray(v)) { for (const x of v) walk(x); return; }
    for (const [k, x] of Object.entries(v)) {
      if (k === "$ref" && typeof x === "string" && x.startsWith("#/components/")) out.add(x.split("/").slice(0, 4).join("/"));
      else walk(x);
    }
  };
  walk(doc);
  return out;
}

/** The components of `doc` a `$ref` can name that none does, as pointers. */
export function unreferencedComponents(doc) {
  const refs = componentRefs(doc);
  const out = [];
  for (const section of REF_SECTIONS) {
    for (const name of Object.keys(doc?.components?.[section] || {})) {
      const pointer = `#/components/${section}/${name}`;
      if (!refs.has(pointer)) out.push(pointer);
    }
  }
  return out;
}

/** `doc` with those components removed (a new object; `doc` is not changed).
 *  Repeated until none is left, since one dropped component can be the only
 *  thing that named another. */
export function withoutUnreferencedComponents(doc) {
  if (!doc || typeof doc !== "object" || !doc.components) return doc;
  let out = doc;
  for (let round = 0; round < 8; round++) {
    const drop = unreferencedComponents(out);
    if (!drop.length) break;
    const components = { ...out.components };
    for (const pointer of drop) {
      const [, , section, name] = pointer.split("/");
      components[section] = { ...components[section] };
      delete components[section][name];
      if (!Object.keys(components[section]).length) delete components[section];
    }
    out = { ...out, components };
  }
  return out;
}
