// /credits/spend behavior: the key form, then the key's spend view from
// GET /api/credits/spend. The key is sent only as the Authorization header,
// kept in this closure while the page is open, and never written to the
// address bar, a cookie or storage. Every value from the server is set as
// text, never as markup. External file (site CSP drops inline script).
(function () {
  var root = document.getElementById("spend");
  if (!root || !root.hasAttribute("data-api")) return;
  var API = root.getAttribute("data-api") || "/api/credits/spend";
  var key = "";
  function h(tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === "text") el.textContent = attrs[k];
      else if (k === "class") el.className = attrs[k];
      else if (k.slice(0, 2) === "on") el.addEventListener(k.slice(2), attrs[k]);
      else if (attrs[k] !== null && attrs[k] !== undefined && attrs[k] !== false) el.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    });
    (kids || []).forEach(function (c) { if (c) el.appendChild(typeof c === "string" ? document.createTextNode(c) : c); });
    return el;
  }
  function bind(el) { try { if (window.a402BindWidows) window.a402BindWidows(el || root); } catch (e) {} }
  function usd(n) { var v = Number(n || 0); return "$" + (v !== 0 && Math.abs(v) < 0.01 ? v.toFixed(4) : v.toFixed(2)); }
  // A balance is cut, never rounded up: it is never shown as more than it holds.
  function held(n) { var v = Math.floor(Number(n || 0) * 1e4 + 1e-3) / 1e4; return "$" + v.toFixed(4).replace(/(\.\d\d\d*?)0+$/, "$1"); }
  function when(v) { var d = new Date(v || ""); return isNaN(d.getTime()) ? "" : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }); }
  var NAMES = { charge: "Charge", purchase: "Purchase", topup: "Top-up", refund: "Refund", hold: "Held for a call", key: "New key issued", revoked: "Key revoked" };

  function form() {
    var tpl = document.getElementById("sp-form-tpl");
    root.textContent = "";
    if (tpl) root.appendChild(tpl.content.cloneNode(true));
    var f = document.getElementById("sp-form");
    if (!f) return;
    f.addEventListener("submit", function (e) {
      e.preventDefault();
      var input = document.getElementById("sp-key"), err = document.getElementById("sp-err"), btn = f.querySelector("button");
      var k = (input.value || "").trim();
      if (!/^a402_[A-Za-z0-9_-]{32,64}$/.test(k)) { input.setAttribute("aria-invalid", "true"); err.textContent = "Paste the whole key; it starts with a402_."; input.focus(); return; }
      input.removeAttribute("aria-invalid"); err.textContent = ""; btn.disabled = true;
      load(k, function (msg) { btn.disabled = false; err.textContent = msg; input.setAttribute("aria-invalid", "true"); });
    });
  }

  function load(k, onError) {
    fetch(API, { headers: { authorization: "Bearer " + k }, credentials: "omit", cache: "no-store" })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { j._status = r.status; return j; }); })
      .then(function (j) {
        if (j._status === 200) { key = k; draw(j); return; }
        onError(j._status === 401 ? "That key is not one we know." : j.error || "Could not read the balance. Try again.");
      })
      .catch(function () { onError("Could not reach the server. Try again."); });
  }

  function grid(pairs) {
    var dl = h("dl", { class: "sp-grid" });
    pairs.forEach(function (p) { if (!p) return; dl.appendChild(h("dt", { text: p[0] })); dl.appendChild(h("dd", { text: p[1] })); });
    return dl;
  }

  function draw(v) {
    root.textContent = "";
    var b = v.balance || {}, t = v.today || {};
    var state = b.refund ? (b.refund.state === "refunded" ? "Refunded" : "Refund in progress") : b.disabled ? (b.revoked ? "Key revoked" : "Switched off") : "Active";
    root.appendChild(h("div", { class: "sp-card" }, [
      h("h2", { text: "Balance" }),
      h("div", { class: "sp-amt", text: held(b.balanceUsd) }),
      h("div", { class: "sp-meta" }, [h("span", { text: "Key id " + (v.keyId || "") }), h("span", { text: state }), h("span", { text: "Spent " + usd(b.spentUsd) }), h("span", { text: (b.calls || 0) + " calls" })]),
    ]));
    var resets = when(t.resetsAt);
    root.appendChild(h("div", { class: "sp-card" }, [
      h("h2", { text: "Today" }),
      grid([
        ["Spent today", usd(t.spentUsd)],
        Number(t.heldUsd) > 0 ? ["Held for calls running now", usd(t.heldUsd)] : null,
        ["Daily limit", t.dailyLimitUsd == null ? "None set" : usd(t.dailyLimitUsd)],
        t.dailyLimitUsd == null ? null : ["Left today", usd(t.leftTodayUsd)],
        ["Per-call limit", t.perCallLimitUsd == null ? "None set" : usd(t.perCallLimitUsd)],
        ["Ask me above", v.askAboveUsd == null ? "None set" : held(v.askAboveUsd)],
        ["May not buy", Array.isArray(v.mayNotBuy) && v.mayNotBuy.length ? v.mayNotBuy.join(", ") : "None set"],
        ["Resets", resets ? resets + " (00:00 UTC)" : "00:00 UTC"],
      ]),
    ]));
    var apps = v.apps || [];
    if (apps.length) {
      var list = h("ul", { class: "sp-list" });
      apps.forEach(function (a) {
        list.appendChild(h("li", null, [
          h("div", null, [h("div", { class: "sp-what", text: a.app || "Connected app" }), h("div", { class: "sp-when", text: "Cap " + usd(a.capUsd) + " a day · left " + usd(a.leftTodayUsd) })]),
          h("span", { class: "sp-money", text: usd(a.spentTodayUsd) }),
        ]));
      });
      root.appendChild(h("div", { class: "sp-card" }, [h("h2", { text: "Connected apps today" }), list,
        h("p", { class: "sp-note", text: "A connected app is refused once a call would pass its cap or this key's daily limit; both reset at 00:00 UTC." })]));
    }
    var rows = (v.holds || []).concat(v.rows || []);
    var act = h("ul", { class: "sp-list" });
    rows.forEach(function (r) {
      var sign = r.type === "charge" || r.type === "refund" || r.type === "hold" ? "-" : r.type === "key" || r.type === "revoked" ? "" : "+";
      act.appendChild(h("li", null, [
        h("div", null, [h("div", { class: "sp-what" }, [NAMES[r.type] || r.type, r.tool ? " · " : "", r.tool ? h("code", { text: r.tool }) : null]), h("div", { class: "sp-when", text: when(r.at) })]),
        h("span", { class: "sp-money", text: r.type === "key" || r.type === "revoked" ? "" : sign + usd(r.amountUsd) }),
      ]));
    });
    root.appendChild(h("div", { class: "sp-card" }, [h("h2", { text: "Latest activity" }), rows.length ? act : h("p", { class: "sp-note", text: "Nothing yet." }),
      v.more ? h("p", { class: "sp-note", text: "Showing the newest entries." }) : null]));
    root.appendChild(h("div", { class: "sp-actions" }, [
      h("button", { class: "btn btn-secondary", type: "button", onclick: function () { load(key, function () {}); } }, ["Refresh"]),
      h("button", { class: "btn btn-secondary", type: "button", onclick: function () { key = ""; form(); } }, ["Forget the key"]),
    ]));
    bind(root);
  }

  form();
})();
