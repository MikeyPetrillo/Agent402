// /credits behavior: the "Not sure which pack?" picker answers as its
// boxes change (the same answer the server draws for the form with no script,
// src/credits-coverage.js recommendPack), and a pack's button starts a Stripe
// Checkout, signed in. External file (site CSP drops inline script).
(function () {
  // The smallest pack that lasts `days` at the pace (calls a day spread evenly
  // over the jobs picked, every job when none is), else the largest.
  function recommend(jobs, packs, paces, days, picked, paceId) {
    var use = jobs.filter(function (j) { return picked.indexOf(j.id) >= 0; });
    if (!use.length) use = jobs;
    var pace = paces.filter(function (p) { return p.id === paceId; })[0] || paces.filter(function (p) { return p.id === "dozens"; })[0];
    if (!use.length || !packs.length || !pace) return null;
    var mean = use.reduce(function (a, j) { return a + j.priceUsd; }, 0) / use.length;
    var daily = pace.perDay * mean;
    var fit = packs.filter(function (k) { return k.usd / daily >= days; })[0];
    var pick = fit || packs[packs.length - 1];
    return { pack: pick.id, usd: pick.usd, perDay: pace.perDay, days: pick.usd / daily, lasts: lastsWords(pick.usd / daily), fits: !!fit };
  }
  // The answer as the text before the pack's link, the link and the text after
  // it, worded as src/credits-coverage.js recommendParts words it: a pack that
  // lasts the days fits; otherwise the largest pack is named as the largest.
  function parts(r) {
    if (!r) return null;
    if (r.fits) return { lead: "The ", link: "$" + r.usd + " pack", tail: " fits: at about " + r.perDay + " calls a day it lasts " + r.lasts + "." };
    return { lead: "The largest pack, ", link: "$" + r.usd, tail: ", lasts " + r.lasts + " at about " + r.perDay + " calls a day; add to the balance from its balance page as it runs low." };
  }
  function lastsWords(d) {
    if (!(d > 0)) return "";
    if (d < 1) return "less than a day";
    if (d < 14) { var n = Math.floor(d); return "about " + n + " day" + (n === 1 ? "" : "s"); }
    if (d < 60) return "about " + Math.floor(d / 7) + " weeks";
    if (d < 365) return "about " + Math.floor(d / 30) + " months";
    return "over a year";
  }
  if (typeof window !== "undefined") { window.a402CreditsRecommend = recommend; window.a402CreditsRecommendParts = parts; }
  if (typeof document === "undefined") return;

  var form = document.getElementById("pick-form"), out = document.getElementById("pick-result");
  if (form && out) {
    var data = function (k) { try { return JSON.parse(form.getAttribute("data-" + k) || "[]"); } catch (e) { return []; } };
    var jobs = data("jobs"), packs = data("packs"), paces = data("paces"), days = Number(form.getAttribute("data-days")) || 30;
    var draw = function () {
      var picked = [].slice.call(form.querySelectorAll('input[name="jobs"]:checked')).map(function (i) { return i.value; });
      var paceIn = form.querySelector('input[name="pace"]:checked');
      var r = recommend(jobs, packs, paces, days, picked, paceIn ? paceIn.value : "dozens");
      document.querySelectorAll(".cr-pack").forEach(function (li) {
        var on = !!r && li.getAttribute("data-pack") === r.pack;
        li.classList.toggle("sel", on);
        var b = li.querySelector("[data-pack-buy]");
        if (b) { b.classList.toggle("btn-primary", on); b.classList.toggle("btn-secondary", !on); }
      });
      out.textContent = "";
      if (!r) return;
      var w = parts(r);
      var a = document.createElement("a"); a.href = "#pack-" + r.pack; a.textContent = w.link;
      out.appendChild(document.createTextNode(w.lead)); out.appendChild(a);
      out.appendChild(document.createTextNode(w.tail));
      try { if (window.a402BindWidows) window.a402BindWidows(out); } catch (e) {}
    };
    form.addEventListener("change", draw);
    form.addEventListener("submit", function (e) { e.preventDefault(); draw(); if (history.replaceState) { var q = new URLSearchParams(new FormData(form)).toString(); history.replaceState(null, "", "/credits?" + q + "#pick"); } });
  }

  document.querySelectorAll("[data-pack-buy]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      var pack = btn.dataset.packBuy;
      var errEl = document.getElementById("err-" + pack);
      if (errEl) errEl.textContent = "";
      btn.disabled = true; var old = btn.textContent; btn.textContent = "Opening checkout…";
      try {
        // A purchase is made signed in to the balance page; a buyer who is
        // not signed in goes there first, with the pack chosen.
        // The page's utm_source (site-chrome.js) rides with the request and
        // with the way to the balance page (src/sale-source.js).
        var src = typeof window.a402Source === "function" ? window.a402Source() : "";
        // The tool the buyer came from, which the server put on the page.
        var from = document.getElementById("back-to-tool"), tool = from ? from.getAttribute("data-back-tool") : "";
        var body = { pack: pack }; if (src) body.source = src; if (tool) body.tool = tool;
        var r = await fetch("/credits/account/buy", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        if (r.status === 401) { location.href = "/credits/account?pack=" + encodeURIComponent(pack) + (src ? "&utm_source=" + src : "") + (tool ? "&tool=" + encodeURIComponent(tool) : ""); return; }
        var j = await r.json();
        if (!r.ok || !j.url) throw new Error(j.error || "Could not start checkout");
        location.href = j.url;
      } catch (e) {
        if (errEl) errEl.textContent = e.message || "Something went wrong.";
        btn.disabled = false; btn.textContent = old;
      }
    });
  });
})();
