// A memo kept on its key object, in a hidden property, rather than in a
// WeakMap. Same lifetime as a WeakMap entry: the value is reachable while the
// key is, and goes with it; a copy of the key is a new key either way (the
// property is not enumerable, so a spread or Object.assign never carries it,
// and JSON, Object.keys and structured clone never read a symbol key).
//
// Why: every WeakMap entry is an ephemeron, and a full collection settles the
// ephemerons inside its stop-the-world pause, after the concurrent marking
// that does the rest of its work off this thread. The index holds hundreds of
// thousands of them (a contract tuple per row, a screen per row, several
// memos per entry): on a production-sized index a full collection paused the
// loop about a second, nine tenths of it in that phase (`mark.ephemeron`
// under --trace-gc-nvp), and every paid call in flight waited through it
// (scripts/test-key-memo.js). A property is marked like any other field.
//
// A key that cannot take a property (frozen, sealed, not extensible, or one
// whose property cannot be defined) is kept in the WeakMap beside it, so the
// answer is the same for every key. Only objects (and arrays) are keys.
// No imports: any module can use it.

// A frozen key's property cannot be removed: a delete leaves this in the
// WeakMap, read as nothing kept.
const GONE = Symbol("gone");
export function keyMemo(name) {
  const sym = Symbol(String(name || "keyMemo"));
  const fallback = new WeakMap();
  let fallbacks = 0; // keys held in the WeakMap (test figure)
  const own = (k) => Object.hasOwn(k, sym);
  return {
    /** The kept value, undefined when none is kept. */
    get(k) {
      if (fallbacks && fallback.has(k)) { const v = fallback.get(k); return v === GONE ? undefined : v; }
      return own(k) ? k[sym] : undefined;
    },
    has(k) {
      if (fallbacks && fallback.has(k)) return fallback.get(k) !== GONE;
      return own(k);
    },
    set(k, v) {
      if (fallbacks && fallback.has(k)) { fallback.set(k, v); return this; }
      if (own(k)) {
        // Frozen since it was kept: the property is read-only now.
        if (Reflect.set(k, sym, v)) return this;
      } else if (Object.isExtensible(k)) {
        try { Object.defineProperty(k, sym, { value: v, writable: true, configurable: true, enumerable: false }); return this; } catch { /* a proxy or exotic object refused it */ }
      }
      fallback.set(k, v);
      fallbacks++;
      return this;
    },
    delete(k) {
      const had = this.has(k);
      if (fallbacks && fallback.has(k)) { fallback.delete(k); fallbacks--; }
      if (own(k) && !Reflect.deleteProperty(k, sym)) { fallback.set(k, GONE); fallbacks++; } // frozen: the property stays, read as gone
      return had;
    },
    /** Test figure: keys kept in the WeakMap because they took no property. */
    get fallbacks() { return fallbacks; },
    /** Test seam: the property's symbol. */
    symbol: sym,
  };
}

/** A set kept on its members the same way: add, has, delete, and clear (a
 *  new generation; members of an earlier one read as absent). */
export function keySet(name) {
  const m = keyMemo(name);
  let gen = 0;
  return {
    add(k) { m.set(k, gen); return this; },
    has(k) { return m.get(k) === gen; },
    delete(k) { const had = m.get(k) === gen; m.delete(k); return had; },
    clear() { gen++; },
    get fallbacks() { return m.fallbacks; },
    symbol: m.symbol,
  };
}
