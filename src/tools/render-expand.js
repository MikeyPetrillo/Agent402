// render's `expand` option: reveal what a page keeps behind its own controls
// (closed details, accordions, tab sets, "View more" buttons, room dialogs)
// and return that text with the page.
//
// The expander runs in an ISOLATED WORLD of the page (its own JavaScript
// globals over the same DOM), like page-images' reader, so a page that
// rewrites its globals cannot change what is read. It only ever:
//   - opens a closed <details> (no click);
//   - clicks a tab, a control marked aria-expanded="false", or a button or
//     link whose visible text names one of EXPAND_WORDS (whole words);
//   - reads the panel the click revealed (the control's aria-controls target,
//     a dialog that opened, the tab's panel, else the lines that appeared);
//   - closes a dialog it opened (Escape, then the dialog's close control).
// A control is never clicked when it is a link that leaves the page (another
// origin, another path, a new window) or a control that submits a form. While
// expanding, the page's own main-frame navigation is answered "no content"
// (the page stays as it is), a request that is not GET or HEAD is refused
// (a click may read, never send), and a window the page opens is closed. Every
// request a click starts still passes the context's public-address guard and
// the egress proxy (render.js), so a click cannot reach a private address.
//
// Bounds (EXPAND_LIMITS): at most `maxClicks` clicks, a time budget inside the
// render's own execution deadline, a few rescans for controls that appear
// after a click, no scrolling, and a cap on each panel and on the revealed text.
// Deterministic code, no model.

export const EXPAND_WORDS = Object.freeze([
  "view more", "show more", "more details", "room details", "see all", "read more",
  "hotel information", "faq", "faqs", "amenities", "policies",
]);

export const EXPAND_LIMITS = Object.freeze({
  maxClicks: 60,
  budgetMs: 20_000, // the most one expansion may take
  reserveMs: 10_000, // left of the render's deadline for the read and the extraction
  minMs: 1_500, // with less than this left, nothing is clicked
  stepMs: 3_000, // one script turn inside the page
  settleQuietMs: 300, // no new request and no DOM change for this long: settled
  settleMaxMs: 1_500, // the longest one click waits to settle
  pollMs: 50,
  rounds: 3, // scans for controls that appeared after the last round's clicks
  maxCandidates: 150, // controls one scan takes
  maxElements: 20_000, // elements one selector query reads
  maxMatchChars: 60, // a control whose text is longer is not a "View more" control
  maxLabelChars: 80,
  maxPanelChars: 4_000,
  maxRevealedChars: 60_000,
  maxBodyChars: 400_000, // page text compared before and after a click
});

/** Runs inside the page's isolated world, once: installs `globalThis.__a402x`. */
function pageExpander(L) {
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s+");
  const WORDS = new RegExp(`\\b(?:${L.words.map(esc).join("|")})\\b`, "i");
  const MODAL = 'dialog[open],[role=dialog],[role=alertdialog],[aria-modal="true"]';
  const one = (s, n) => String(s || "").replace(/\s+/g, " ").trim().slice(0, n);
  const block = (s, n) => String(s || "").slice(0, n * 4).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n").slice(0, n + 1);
  const visible = (el) => !!el && el.isConnected && (typeof el.checkVisibility === "function" ? el.checkVisibility() : el.getClientRects().length > 0);
  const all = (sel) => [...document.querySelectorAll(sel)].slice(0, L.maxElements);
  const labelOf = (el) => one(el.innerText || el.textContent, L.maxLabelChars) || one(el.getAttribute("aria-label") || el.getAttribute("title"), L.maxLabelChars) || "(unlabeled control)";
  const linesOf = () => (document.body ? document.body.innerText : "").slice(0, L.maxBodyChars).split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  // Why a control may not be clicked, or null.
  const verdict = (el) => {
    if (el.disabled || el.getAttribute("aria-disabled") === "true") return "disabled";
    const form = el.closest("form");
    if (form && (el.matches("input[type=submit i],input[type=image i]") || (el.tagName === "BUTTON" && (el.getAttribute("type") || "submit").trim().toLowerCase() === "submit"))) return "submits-form";
    if (/^(?:INPUT|SELECT|TEXTAREA|OPTION)$/.test(el.tagName)) return "form-field";
    const a = el.closest("a[href]");
    if (a) {
      const raw = (a.getAttribute("href") || "").trim();
      if (raw && !raw.startsWith("#") && !/^javascript:/i.test(raw)) {
        let u;
        try { u = new URL(raw, document.baseURI); } catch { return "navigates"; }
        if (u.origin !== location.origin) return "leaves-origin";
        if (u.href.split("#")[0] !== location.href.split("#")[0]) return "navigates";
      }
      const target = (a.getAttribute("target") || "").trim().toLowerCase();
      if (target && target !== "_self") return "new-window";
    }
    return null;
  };
  const seen = new WeakSet();
  const held = [];
  let lines = new Set();
  let modalsBefore = [];
  let lastMutation = performance.now();
  new MutationObserver(() => { lastMutation = performance.now(); })
    .observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
  const openModals = () => all(MODAL).filter(visible);
  let current = null;
  const scan = () => {
    const out = [];
    const take = (el, kind) => {
      if (out.length >= L.maxCandidates || seen.has(el) || !visible(el)) return;
      seen.add(el);
      const i = held.push(el) - 1;
      const labelEl = kind === "details" ? (el.querySelector(":scope > summary") || el) : el;
      out.push({ i, kind, label: labelOf(labelEl), skip: kind === "details" ? null : verdict(el) });
    };
    for (const d of all("details:not([open])")) take(d, "details");
    for (const t of all("[role=tab]")) take(t, "tab");
    for (const c of all('[aria-expanded="false"]')) {
      if (c.matches("[role=tab]") || c.closest("nav,header,[role=navigation],[role=menubar],[role=menu]")) continue;
      if (/^(?:menu|listbox|tree|grid)$/i.test(c.getAttribute("aria-haspopup") || "")) continue;
      take(c, "toggle");
    }
    for (const b of all("button,a,[role=button]")) {
      const name = one(b.innerText || b.textContent, L.maxMatchChars + 1) || one(b.getAttribute("aria-label"), L.maxMatchChars + 1);
      if (name && name.length <= L.maxMatchChars && WORDS.test(name)) take(b, "more");
    }
    return out;
  };
  // Opens or clicks control i. The page text and the open dialogs are noted first.
  const press = (i) => {
    const el = held[i];
    if (!el || !el.isConnected) return { gone: true };
    lines = new Set(linesOf());
    modalsBefore = openModals();
    if (el.tagName === "DETAILS") { el.open = true; return { opened: true }; }
    if (el.getAttribute("role") === "tab" && el.getAttribute("aria-selected") === "true") return { current: true };
    const why = verdict(el);
    if (why) return { skip: why };
    el.click();
    return { clicked: true };
  };
  const panelOf = (el) => {
    const ids = (el.getAttribute("aria-controls") || "").split(/\s+/).filter(Boolean).slice(0, 4);
    const own = ids.map((id) => document.getElementById(id)).filter(visible);
    if (own.length) return own.map((p) => p.innerText).join("\n");
    if (el.tagName === "DETAILS") return [...el.childNodes].filter((n) => !(n.nodeType === 1 && n.tagName === "SUMMARY")).map((n) => (n.nodeType === 1 ? n.innerText : n.textContent)).join("\n");
    if (el.getAttribute("role") === "tab") {
      const list = el.closest("[role=tablist]");
      const scope = list?.parentElement || document;
      const p = [...scope.querySelectorAll("[role=tabpanel]")].slice(0, 50).find(visible);
      if (p) return p.innerText;
    }
    return "";
  };
  // What control i revealed: a dialog that opened, its own panel, else the new lines.
  const read = (i) => {
    const el = held[i];
    const modal = openModals().find((m) => !modalsBefore.includes(m)) || null;
    let text = "";
    if (modal) { current = modal; text = modal.innerText; }
    else if (el && el.isConnected) text = panelOf(el);
    if (!block(text, L.maxPanelChars)) {
      const now = linesOf();
      text = now.filter((l) => !lines.has(l)).join("\n");
    }
    return { modal: !!modal, text: block(text, L.maxPanelChars) };
  };
  // Closes the dialog the last click opened: its own close control, else
  // HTMLDialogElement.close(). Escape is pressed first, from outside.
  const closeModal = () => {
    const m = current;
    if (!m || !visible(m)) { current = null; return { closed: true, clicked: false }; }
    let clicked = false;
    const NAME = /^(?:close|dismiss|done|ok|x|×|✕|✖)$|\bclose\b/i;
    const c = [...m.querySelectorAll("button,[role=button],a,[data-dismiss],[data-bs-dismiss]")].slice(0, 200)
      .find((x) => visible(x) && !verdict(x) && NAME.test(one(`${x.getAttribute("aria-label") || ""} ${x.getAttribute("title") || ""} ${x.textContent || ""}`, 40)));
    if (c) { c.click(); clicked = true; }
    if (visible(m) && m.tagName === "DIALOG" && typeof m.close === "function") m.close();
    const closed = !visible(m);
    current = null;
    return { closed, clicked };
  };
  globalThis.__a402x = {
    scan, press, read, closeModal,
    quietFor: () => performance.now() - lastMutation,
  };
  return true;
}

/** { call(expression) } over an isolated world of the page's main frame. */
async function isolatedWorld(cdp, L) {
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: "a402-expander" });
  return async (expression) => {
    let timer = null;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the page stopped answering")), L.stepMs + 1_000); });
    try {
      const r = await Promise.race([cdp.send("Runtime.evaluate", { expression, contextId: executionContextId, returnByValue: true, timeout: L.stepMs }), late]);
      if (r.exceptionDetails) throw new Error("the page could not be read");
      return r.result?.value;
    } finally { clearTimeout(timer); }
  };
}

const str = (v, n) => (typeof v === "string" ? v : "").slice(0, n);
const bump = (o, k) => { o[k] = (o[k] || 0) + 1; };

/**
 * Expand one loaded page. `page` and `cdp` come from render.js's withPage;
 * `budgetMs` is the time this expansion may take. Returns
 * { clicks, panels: [{ label, kind, text }], skipped, skippedReasons, truncated }.
 * Never throws for the page's behavior: a page that stops answering ends the
 * expansion with truncated: true.
 */
export async function expandPage(page, { cdp, budgetMs, limits = EXPAND_LIMITS, now = Date.now } = {}) {
  const L = { ...EXPAND_LIMITS, ...limits, words: EXPAND_WORDS };
  const out = { clicks: 0, panels: [], skipped: 0, skippedReasons: {}, truncated: false };
  const budget = Math.min(L.budgetMs, Number.isFinite(budgetMs) ? budgetMs : L.budgetMs);
  if (!cdp || budget < L.minMs) { out.truncated = true; return out; }
  const until = now() + budget;
  const left = () => until - now();

  // Requests in flight, for the settle wait.
  let inflight = 0;
  const onReq = () => { inflight++; };
  const onDone = () => { inflight = Math.max(0, inflight - 1); };
  page.on("request", onReq);
  page.on("requestfinished", onDone);
  page.on("requestfailed", onDone);
  const onPopup = (p) => { bump(out.skippedReasons, "new-window"); out.skipped++; p.close().catch(() => {}); };
  page.on("popup", onPopup);
  // While expanding: the page stays where it is, and a click only reads.
  // Everything else falls through to the context's public-address guard.
  let active = true;
  const gate = async (route) => {
    const r = route.request();
    if (!active) return route.fallback();
    if (r.isNavigationRequest() && r.frame() === page.mainFrame()) {
      bump(out.skippedReasons, "navigation-refused"); out.skipped++;
      // "No content" leaves the page in place; an abort would replace it with an error page.
      return route.fulfill({ status: 204 });
    }
    if (!/^(?:GET|HEAD)$/.test(r.method())) { bump(out.skippedReasons, "sends-data"); out.skipped++; return route.abort("blockedbyclient"); }
    return route.fallback();
  };
  await page.route("**/*", gate);

  const settle = async (run) => {
    const start = now();
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    await sleep(Math.min(L.pollMs, Math.max(0, left())));
    while (now() - start < L.settleMaxMs && left() > 0) {
      const quiet = Number(await run("__a402x.quietFor()")) || 0;
      if (inflight === 0 && quiet >= L.settleQuietMs) return;
      await sleep(L.pollMs);
    }
  };

  const seenText = new Set();
  let chars = 0;
  const keep = (label, kind, text) => {
    const t = str(text, L.maxPanelChars + 1);
    if (!t.trim() || seenText.has(t)) return;
    seenText.add(t);
    let body = t.length > L.maxPanelChars ? (out.truncated = true, t.slice(0, L.maxPanelChars)) : t;
    if (chars + body.length > L.maxRevealedChars) { out.truncated = true; body = body.slice(0, Math.max(0, L.maxRevealedChars - chars)); }
    if (!body) return;
    chars += body.length;
    out.panels.push({ label: str(label, L.maxLabelChars).replace(/\s+/g, " ").trim() || "(unlabeled control)", kind, text: body });
  };

  try {
    const run = await isolatedWorld(cdp, L);
    await run(`(${pageExpander})(${JSON.stringify(L)})`);
    rounds: for (let round = 0; round < L.rounds; round++) {
      const found = await run("__a402x.scan()");
      if (!Array.isArray(found) || !found.length) break;
      for (const c of found) {
        if (left() <= 0) { out.truncated = true; break rounds; }
        if (chars >= L.maxRevealedChars) { out.truncated = true; break rounds; }
        const kind = str(c?.kind, 20);
        const label = str(c?.label, L.maxLabelChars);
        const i = Number(c?.i);
        if (!Number.isInteger(i) || i < 0) continue;
        if (c.skip) { bump(out.skippedReasons, str(c.skip, 30)); out.skipped++; continue; }
        if (kind !== "details" && out.clicks >= L.maxClicks) { out.truncated = true; break rounds; }
        const pressed = (await run(`__a402x.press(${i})`)) || {};
        if (pressed.gone) continue;
        if (pressed.skip) { bump(out.skippedReasons, str(pressed.skip, 30)); out.skipped++; continue; }
        if (pressed.clicked) { out.clicks++; await settle(run); }
        const got = (await run(`__a402x.read(${i})`)) || {};
        keep(label, got.modal ? "dialog" : kind, got.text);
        if (got.modal) {
          await page.keyboard.press("Escape").catch(() => {});
          await settle(run);
          if (out.clicks >= L.maxClicks) { out.truncated = true; break rounds; }
          const closed = (await run("__a402x.closeModal()")) || {};
          if (closed.clicked) { out.clicks++; await settle(run); }
          if (!closed.closed) { bump(out.skippedReasons, "dialog-left-open"); out.skipped++; }
        }
      }
      if (round === L.rounds - 1 && ((await run("__a402x.scan().length").catch(() => 0)) || 0) > 0) out.truncated = true;
    }
  } catch {
    // The page navigated, closed or stopped answering: keep what was read.
    out.truncated = true;
  } finally {
    active = false;
    await page.unroute("**/*", gate).catch(() => {});
    page.off?.("request", onReq);
    page.off?.("requestfinished", onDone);
    page.off?.("requestfailed", onDone);
    page.off?.("popup", onPopup);
  }
  return out;
}

/** Fold an expansion into render's answer: the revealed panels are appended to
 *  the markdown under their control labels, and `expanded` reports the counts.
 *  Pure; returns a new object. */
export function withExpanded(article, expansion) {
  const panels = Array.isArray(expansion?.panels) ? expansion.panels : [];
  const section = panels.length
    ? `\n\n## Revealed content\n\n${panels.map((p) => `### ${p.label}\n\n${p.text}`).join("\n\n")}\n`
    : "";
  const markdown = `${article.markdown || ""}${section}`;
  return {
    ...article,
    markdown,
    wordCount: markdown.split(/\s+/).filter(Boolean).length,
    expanded: {
      clicks: expansion?.clicks || 0,
      panels: panels.length,
      skipped: expansion?.skipped || 0,
      skippedReasons: { ...(expansion?.skippedReasons || {}) },
      truncated: expansion?.truncated === true,
    },
  };
}

/** Validate render's `expand` input: absent means false. Pure. */
export function expandInput(v) {
  if (v === undefined || v === null || v === "" || v === false || v === "false") return false;
  if (v === true || v === "true") return true;
  throw Object.assign(new Error('"expand" must be true or false'), { statusCode: 400 });
}
