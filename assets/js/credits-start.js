// "What do you want to get done?" (src/credits-start.js): draws the page's
// template, opens the chosen example, runs it on a press and searches the
// catalog. The run names a balance by its key id; no key is read, sent or put
// in an address. Every value from the server is set as text.
// External file (site CSP drops inline script).
(function () {
  var API = "/credits/account/start";
  function post(path, body, how) {
    return fetch(API + path, { method: "POST", credentials: how, headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; return j; }); });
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
        press = null; wrong("");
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
      var press = null;
      btn.addEventListener("click", function () {
        if (btn.getAttribute("aria-disabled") === "true") return;
        wrong("");
        if (!field.value.trim()) { wrong("Fill in the field first."); return; }
        if (field.type === "url" && !/^https?:\/\/[^\s\/]+/i.test(field.value.trim())) { wrong("Enter a full link that starts with https://."); return; }
        btn.setAttribute("aria-disabled", "true");
        press = press || pressId();
        out.hidden = true; out.textContent = "";
        say(said, "Running...");
        post("/run", { choice: btn.getAttribute("data-run"), value: field.value.trim(), key: opts.keyId, priceUsd: Number(btn.getAttribute("data-price")), press: press }, "same-origin").then(function (j) {
          btn.removeAttribute("aria-disabled"); press = null;
          if (j._status === 200 && j.shown) {
            if (j.shown.kind === "image") { var img = el("img"); img.alt = j.shown.alt || ""; img.src = j.shown.src; out.appendChild(img); }
            else out.appendChild(el("pre", j.shown.text));
            if (j.shown.ai) out.appendChild(el("p", "AI-generated."));
            out.hidden = false;
            say(said, (j.chargedUsd != null ? "Done. " + money(j.chargedUsd) + " charged." : "Done.") + (j.balanceUsd != null ? " " + money(j.balanceUsd) + " left." : ""));
            if (opts.onRun) opts.onRun(j);
            return;
          }
          if (j._status === 409 && j.priceUsd) { btn.setAttribute("data-price", String(j.priceUsd)); btn.textContent = "Run it for " + j.price; }
          if (j.field) { say(said, ""); wrong(j.why); return; }
          say(said, j.error || "It could not be run. Nothing was taken from your balance.", true);
          if (j._status === 401) { var a = el("a", "Sign in"); a.href = "/credits/account?do=" + encodeURIComponent(btn.getAttribute("data-run")); said.appendChild(document.createTextNode(" ")); said.appendChild(a); }
        }).catch(function () { btn.removeAttribute("aria-disabled"); say(said, "The connection dropped. Press again to get this run's answer; it is charged once at most.", true); });
      });
    });

    var form = root.querySelector(".st-find"), hits = form.querySelector(".st-hits"), found = form.querySelector(".st-said"), input = form.querySelector("input"), turn = 0;
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var q = input.value.trim(), mine = ++turn;
      hits.textContent = "";
      if (q.length < 2) { say(found, "Type what you need, then search.", true); input.focus(); return; }
      say(found, "Searching...");
      fetch("/api/find?k=5&q=" + encodeURIComponent(q), { credentials: "omit" }).then(function (r) { if (!r.ok) throw new Error("find"); return r.json(); }).then(function (d) {
        if (mine !== turn) return;
        var rows = (d && d.results) || [];
        say(found, !rows.length ? "No tool matches. Try other words." : d.weakMatches === true ? "Closest matches:" : rows.length === 1 ? "1 tool found." : rows.length + " tools found.");
        rows.slice(0, 5).forEach(function (t) {
          var li = el("li"), a = el("a", t.name || t.slug);
          a.href = "/tools/" + encodeURIComponent(t.slug);
          li.appendChild(a); li.appendChild(el("span", t.price || ""));
          hits.appendChild(li);
        });
        if (rows.length) hits.appendChild(el("li", "These run from your connected AI app: ask it for the tool by name. A tool's page shows the call for developers."));
        rebind();
      }).catch(function () { if (mine === turn) say(found, "The search did not answer. Try again in a moment.", true); });
    });

    host.appendChild(root);
    try { if (window.a402CodeBlocks) window.a402CodeBlocks(root); } catch (e) {}
    if (opts.open) open(opts.open, false); else rebind();
    return root;
  }
  window.a402CreditsStart = { mount: mount, asked: asked, few: function () { var t = document.getElementById("credits-start"); var s = t && t.content.querySelector(".st"); return s ? Number(s.getAttribute("data-few")) || 0 : 0; } };
})();
