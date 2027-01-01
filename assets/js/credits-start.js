// "What do you want to get done?" (src/credits-start.js): draws the page's
// template, opens the chosen example, runs it on a press and searches the
// catalog. The run names a balance by its key id; no key is read, sent or put
// in an address. Every value from the server is set as text.
// External file (site CSP drops inline script).
(function () {
  var API = "/credits/account/start";
  function post(path, body, how) {
    return fetch(API + path, { method: "POST", credentials: how, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  }
  function money(n) { var v = Number(n || 0); return "$" + (Math.round(v * 1e6) % 1e4 ? v.toFixed(3) : v.toFixed(2)); }
  function pressId() { var b = new Uint8Array(16); window.crypto.getRandomValues(b); return Array.prototype.map.call(b, function (x) { return ("0" + x.toString(16)).slice(-2); }).join(""); }
  function el(tag, text) { var e = document.createElement(tag); if (text != null) e.textContent = text; return e; }
  function say(p, text, bad) { p.textContent = text || ""; p.className = "st-said" + (bad ? " bad" : ""); }

  // The choice an email link names (?do=); "" for anything else.
  function asked() {
    var v = "";
    try { v = new URLSearchParams(location.search).get("do") || ""; } catch (e) {}
    var tpl = document.getElementById("credits-start");
    return /^[a-z]{1,20}$/.test(v) && tpl && tpl.content.querySelector('[data-choice="' + v + '"]') ? v : "";
  }

  // The tool a sign-in link names (?tool=, from a tool's own page), as the server
  // put it on the page once it found it in the catalog; "" for anything else.
  function askedTool() {
    var from = document.getElementById("back-to-tool");
    return from ? from.getAttribute("data-back-tool") || "" : "";
  }

  function mount(host, opts) {
    var tpl = document.getElementById("credits-start");
    if (!tpl || !host || !opts || !opts.keyId) return null;
    var root = tpl.content.cloneNode(true).querySelector(".st");
    var counted = {};
    var buttons = root.querySelectorAll("[data-choice]");
    var panels = root.querySelector(".st-panels");
    function open(id, pressed) {
      var on = pressed ? root.querySelector('[data-choice="' + id + '"]') : null, was = on ? on.getBoundingClientRect().top : 0;
      panels.style.minHeight = "";
      Array.prototype.forEach.call(buttons, function (b) {
        var mine = b.getAttribute("data-choice") === id, show = mine && b.getAttribute("aria-expanded") !== "true";
        b.setAttribute("aria-expanded", show ? "true" : "false");
        b.classList.toggle("active", show);
        root.querySelector("#st-" + b.getAttribute("data-choice")).hidden = !show;
      });
      rebind();
      // The pressed button stays where it was: a shorter panel near the end of
      // the page would otherwise pull everything down.
      var moved = on ? on.getBoundingClientRect().top - was : 0;
      if (Math.abs(moved) >= 1) {
        if (moved > 0) panels.style.minHeight = Math.ceil(panels.getBoundingClientRect().height + moved) + "px";
        window.scrollBy(0, moved);
      }
      // Which button, once per page: sent with no cookie.
      if (pressed && !counted[id]) { counted[id] = true; post("/pressed", { choice: id }, "omit").catch(function () {}); }
    }
    function rebind() { try { if (window.a402BindWidows) window.a402BindWidows(root); } catch (e) {} }
    Array.prototype.forEach.call(buttons, function (b) { b.addEventListener("click", function () { open(b.getAttribute("data-choice"), true); }); });

    Array.prototype.forEach.call(root.querySelectorAll("[data-run]"), function (btn) {
      var panel = btn.closest(".st-panel"), said = panel.querySelector(".st-said"), out = panel.querySelector(".st-out");
      var field = panel.querySelector(".st-field input"), err = panel.querySelector(".st-err");
      function wrong(text) { err.textContent = text || ""; if (text) { field.setAttribute("aria-invalid", "true"); field.focus(); } else field.removeAttribute("aria-invalid"); }
      field.addEventListener("input", function () {
        press = null; lost = false; wrong("");
        Array.prototype.forEach.call(panel.querySelectorAll("[data-fill]"), function (s) {
          var how = s.getAttribute("data-fill"), v = field.value.trim();
          s.classList.add("st-typed");
          s.textContent = how === "query" ? new URLSearchParams({ v: v }).toString().slice(2) : how === "json" ? JSON.stringify(v).slice(1, -1).replace(/'/g, "'\\''") : v;
        });
      });
      // Enter in the field spends nothing: it goes on to the button, which carries the price.
      btn.closest("form").addEventListener("submit", function (e) { e.preventDefault(); btn.focus(); });
      // One id per press, kept until that press is answered: a press whose
      // answer was lost asks for the same run again, never a second charge.
      // The server knows it for a day (src/credits-start.js PRESS_NOTED_MS): an older one is never sent again.
      // `lost`: its answer did not arrive (assets/js/credits-run.js answerOf).
      var press = null, lost = false, pressedAt = 0, PRESS_LIFE_MS = 23 * 3600000;
      btn.addEventListener("click", function () {
        if (btn.getAttribute("aria-disabled") === "true") return;
        wrong("");
        if (!field.value.trim()) { wrong("Fill in the field first."); return; }
        if (field.type === "url" && !/^https?:\/\/[^\s\/]+/i.test(field.value.trim())) { wrong("Enter a full link that starts with https://."); return; }
        if (press && Date.now() - pressedAt > PRESS_LIFE_MS) { press = null; lost = false; say(said, "That run was over a day ago, so its answer can no longer be read. If it was charged, the charge shows on your balance. Press again to run it new.", true); return; }
        btn.setAttribute("aria-disabled", "true");
        if (!press) { press = pressId(); pressedAt = Date.now(); }
        var R = window.a402CreditsRun, asking = press, slug = btn.getAttribute("data-slug") || "";
        R.keepPress(asking, slug, btn.getAttribute("data-price"));
        out.hidden = true; out.textContent = "";
        say(said, "Running...");
        post("/run", { choice: btn.getAttribute("data-run"), value: field.value.trim(), key: opts.keyId, priceUsd: Number(btn.getAttribute("data-price")), press: press }, "same-origin").then(function (r) { return R.answerOf(r); }).then(function (j) {
          btn.removeAttribute("aria-disabled");
          var waits = lost ? R.stillWaits(j) : "";
          // Still running under this press: it is asked again as the same one.
          if (!waits && (j._status !== 409 || j.priceUsd)) { press = null; lost = false; R[j._status === 200 ? "pressSeen" : "pressOver"](asking); }
          if (j._status === 200 && j.shown) {
            try { R.showShown(out, j.shown, slug); } catch (e) { out.textContent = JSON.stringify(j.shown); out.hidden = false; }
            say(said, (j.chargedUsd != null ? "Done. " + money(j.chargedUsd) + " charged." : "Done.") + (j.balanceUsd != null ? " " + money(Math.floor(Number(j.balanceUsd) * 1e3 + 1e-3) / 1e3) + " left." : ""));
            if (opts.onRun) opts.onRun(j);
            R.reveal(said, out);
            return;
          }
          if (j._status === 409 && j.priceUsd) { btn.setAttribute("data-price", String(j.priceUsd)); btn.textContent = "Run it for " + j.price; }
          if (j.field) { say(said, ""); wrong(j.why); return; }
          say(said, waits || j.error, true);
          if (j._status === 401) { var a = el("a", "Sign in"); a.href = "/credits/account?do=" + encodeURIComponent(btn.getAttribute("data-run")); said.appendChild(document.createTextNode(" ")); said.appendChild(a); }
        }).catch(function () { btn.removeAttribute("aria-disabled"); if (!press) return; lost = true; say(said, "The connection dropped. Press again to get this run's answer; it is charged once at most.", true); });
      });
    });

    // The search is not a form of its own: a tool's form opens inside its list.
    var form = root.querySelector(".st-find"), hits = root.querySelector(".st-hits"), found = form.querySelector(".st-said"), input = form.querySelector("input"), turn = 0;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var q = input.value.trim(), mine = ++turn;
      hits.textContent = "";
      if (q.length < 2) { say(found, "Type what you need, then search.", true); input.focus(); return; }
      say(found, "Searching...");
      fetch("/api/find?k=10&record=false&q=" + encodeURIComponent(q), { credentials: "omit" }).then(function (r) { if (!r.ok) throw new Error("find"); return r.json(); }).then(function (d) {
        if (mine !== turn) return;
        var rows = (d && d.results) || [];
        if (!rows.length) { say(found, "No tool matches. Try other words."); return; }
        return listTools(rows, mine, false, function (n) { say(found, d.weakMatches === true ? "Closest matches:" : n === 1 ? "1 tool found." : n + " tools found."); });
      }).catch(function () { if (mine === turn) say(found, "The search did not answer. Try again in a moment.", true); });
    });

    // Each tool found, with the way to run it from here (src/credits-run.js):
    // a form that opens under it, the playground for a free one, else a word
    // on where it does run.
    // Asked first, so the ones that run from here lead: five at most. One chat
    // stands for all of them, with a link to the rest.
    var forms = 0, SHOWN = 5;
    function listTools(rows, mine, openFirst, count) {
      var R = window.a402CreditsRun;
      return (R ? R.tools(rows.map(function (t) { return t.slug; })).catch(function () { return {}; }) : Promise.resolve({})).then(function (cfgs) {
        if (mine !== turn) return;
        var chats = 0, order = rows.map(function (t, i) {
          var c = cfgs[t.slug] || {};
          return [c.slug ? 0 : c.free ? 1 : 2, i, t, c.chat === true];
        }).sort(function (a, b) { return a[0] - b[0] || a[1] - b[1]; }).filter(function (x) { return !x[3] || !chats++; }).slice(0, SHOWN).map(function (x) { return x[2]; });
        if (count) count(order.length);
        drawTools(order, cfgs, openFirst);
        if (chats > 1) { var li = el("li"), a = el("a", "More AI chat models"); a.href = "/ai-chat"; li.appendChild(a); hits.appendChild(li); }
        rebind();
      });
    }
    function drawTools(rows, cfgs, openFirst) {
      var items = rows.map(function (t) {
        var li = el("li"), head = el("div"), a = el("a", t.name || t.slug);
        head.className = "st-hit";
        a.href = "/tools/" + encodeURIComponent(t.slug);
        head.appendChild(a); head.appendChild(el("span", t.price || ""));
        li.appendChild(head);
        var line = (cfgs[t.slug] || {}).line;
        if (line) li.appendChild(el("p", line));
        hits.appendChild(li);
        return { t: t, li: li, head: head, a: a };
      });
      var R = window.a402CreditsRun;
      if (!R) return;
      items.forEach(function (it, i) {
          var cfg = cfgs[it.t.slug];
          if (!cfg) return;
          if (cfg.free) {
            var f = el("a", "Free: open it"); f.className = "btn btn-secondary btn-sm"; f.href = "/playground?slug=" + encodeURIComponent(it.t.slug);
            f.setAttribute("aria-label", "Free: open " + (it.t.name || it.t.slug) + " in the playground");
            it.head.querySelector("span").remove();
            it.head.appendChild(f); return;
          }
          if (!cfg.slug) { it.li.appendChild(el("p", "This one does not run from this page. Its own page says how it is called.")); return; }
          if (!it.t.name) it.a.textContent = cfg.name;
          var price = it.head.querySelector("span"); price.textContent = cfg.price;
          var b = el("button", "Use it here"), box = el("div");
          b.type = "button"; b.className = "btn btn-secondary btn-sm"; box.hidden = true; box.id = "st-tool-" + (++forms);
          b.setAttribute("aria-expanded", "false"); b.setAttribute("aria-controls", box.id); b.setAttribute("aria-label", "Use " + cfg.name + " here");
          b.addEventListener("click", function () {
            if (!box.firstChild) R.draw(box, cfg, { keyId: opts.keyId, onRun: opts.onRun });
            box.hidden = !box.hidden;
            b.setAttribute("aria-expanded", box.hidden ? "false" : "true");
            b.textContent = box.hidden ? "Use it here" : "Close";
            b.setAttribute("aria-label", (box.hidden ? "Use " + cfg.name + " here" : "Close " + cfg.name));
          });
          it.head.appendChild(b); it.li.appendChild(box);
          if (openFirst && i === 0) { b.click(); it.li.scrollIntoView({ block: "center" }); }
      });
    }

    host.appendChild(root);
    // The run this browser left before its answer, first (src/credits-last-answer.js).
    if (window.a402CreditsRun) window.a402CreditsRun.showLast(root, root.querySelector(".st-choices"));
    // Signed in from a tool's page: that tool is open here, ready to run.
    if (opts.tool) { say(found, "The tool you came from:"); listTools([{ slug: opts.tool }], turn, true); }
    try { if (window.a402CodeBlocks) window.a402CodeBlocks(root); } catch (e) {}
    if (opts.open) open(opts.open, false); else rebind();
    return root;
  }
  window.a402CreditsStart = { mount: mount, asked: asked, askedTool: askedTool };
})();
