(function() {
  var search = document.getElementById('cat-search');
  var rows = document.querySelectorAll('.cat-row');
  var empty = document.getElementById('cat-empty');
  var emptyQ = document.getElementById('cat-empty-q');
  var resultsBox = document.getElementById('cat-results');
  var resultsShown = 0;
  // The search's own answer under the box, announced to a screen reader:
  // "no tool matches" when /api/find returns nothing (the box stays hidden).
  var status = document.getElementById('cat-find-status');
  function say(text) { if (status) { status.textContent = text; status.style.display = text ? 'block' : 'none'; } }

  function applyFilter() {
    var q = (search.value || '').toLowerCase().trim();
    var visible = 0;
    rows.forEach(function(row) {
      var label = row.querySelector('th a').textContent.toLowerCase();
      var blurb = row.querySelector('.cat-blurb').textContent.toLowerCase();
      var match = !q || label.indexOf(q) !== -1 || blurb.indexOf(q) !== -1;
      row.style.display = match ? '' : 'none';
      if (match) visible++;
    });
    empty.style.display = (visible === 0 && resultsShown === 0) ? 'block' : 'none';
    if (visible === 0) emptyQ.textContent = search.value;
  }

  // Tool-level search: the same free GET /api/find the page tells agents to
  // call. Progressive enhancement - if the fetch fails or the container is
  // missing, the category filter above still works exactly as before.
  var timer = null;
  var controller = null;
  function el(tag, style, text) {
    var n = document.createElement(tag);
    if (style) n.style.cssText = style; // through the style object: the page policy applies no style attribute
    if (text != null) n.textContent = text;
    return n;
  }
  function renderResults(data, q) {
    if (!resultsBox) return;
    resultsBox.textContent = '';
    var tools = (data && data.results) || [];
    var packs = (data && data.packs) || [];
    // weakMatches: /api/find found word matches only, which may or may not do
    // the task, so the rows are labeled closest matches, never as answers.
    // When an indexed seller does it (routeAcross), a link to the seller
    // directory's search for the same words follows the rows.
    var weak = !!(data && data.weakMatches === true);
    var sellers = weak && data.routeAcross;
    resultsShown = tools.length + packs.length + (sellers ? 1 : 0);
    if (resultsShown === 0) { resultsBox.style.display = 'none'; say('No tool matches "' + q + '". Try other words, or ask for it with POST /api/wish: requests are grouped by need and the frequent ones get built.'); applyFilter(); return; }
    say('');
    var head = el('div', 'font-family:var(--font-mono);font-size:var(--fs-2xs);letter-spacing:.12em;text-transform:uppercase;color:var(--faint);padding:var(--sp-2) var(--sp-4);border-bottom:1px solid var(--hairline);', (weak ? 'closest matches for "' : 'tools matching "') + q + '" · GET /api/find');
    resultsBox.appendChild(head);
    tools.slice(0, 8).forEach(function(t) {
      var row = el('a', 'display:flex;align-items:baseline;gap:var(--sp-3);padding:var(--sp-2) var(--sp-4);text-decoration:none;border-bottom:1px solid var(--hairline);color:var(--ink);');
      row.href = '/tools/' + encodeURIComponent(t.slug);
      row.appendChild(el('span', 'font-weight:700;font-size:var(--fs-md);white-space:nowrap;', t.name || t.slug));
      row.appendChild(el('span', 'font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--faint);white-space:nowrap;', t.route || ''));
      var desc = String(t.description || '');
      if (desc.length > 90) desc = desc.slice(0, 87) + '…';
      row.appendChild(el('span', 'font-size:var(--fs-sm);color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;', desc));
      row.appendChild(el('span', 'font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--accent);white-space:nowrap;margin-left:auto;', t.price || ''));
      resultsBox.appendChild(row);
    });
    packs.slice(0, 2).forEach(function(p) {
      var row = el('a', 'display:flex;align-items:baseline;gap:var(--sp-3);padding:var(--sp-2) var(--sp-4);text-decoration:none;border-bottom:1px solid var(--hairline);color:var(--ink);');
      row.href = '/skills/' + encodeURIComponent(p.slug);
      row.appendChild(el('span', 'font-weight:700;font-size:var(--fs-md);white-space:nowrap;', p.title || p.slug));
      row.appendChild(el('span', 'font-family:var(--font-mono);font-size:var(--fs-xs);color:var(--ok);white-space:nowrap;', 'skill pack'));
      var tag = String(p.tagline || '');
      if (tag.length > 90) tag = tag.slice(0, 87) + '…';
      row.appendChild(el('span', 'font-size:var(--fs-sm);color:var(--muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1;min-width:0;', tag));
      resultsBox.appendChild(row);
    });
    if (sellers) {
      var more = el('a', 'display:block;padding:var(--sp-2) var(--sp-4);font-size:var(--fs-sm);color:var(--accent);', 'Search indexed sellers');
      more.href = '/marketplace/tools?q=' + encodeURIComponent(q);
      resultsBox.appendChild(more);
    }
    var last = resultsBox.lastChild;
    if (last) last.style.borderBottom = 'none';
    resultsBox.style.display = 'block';
    applyFilter();
  }
  function fetchTools() {
    var q = (search.value || '').trim();
    if (controller) controller.abort();
    if (!resultsBox || q.length < 2) {
      resultsShown = 0;
      if (resultsBox) { resultsBox.style.display = 'none'; resultsBox.textContent = ''; }
      say('');
      applyFilter();
      return;
    }
    controller = ('AbortController' in window) ? new AbortController() : null;
    fetch('/api/find?record=false&q=' + encodeURIComponent(q), controller ? { signal: controller.signal } : {})
      .then(function(r) { return r.ok ? r.json() : null; })
      .then(function(data) { if (data) renderResults(data, q); })
      .catch(function() { /* category filter keeps working */ });
  }

  search.addEventListener('input', function() {
    applyFilter();
    if (timer) clearTimeout(timer);
    timer = setTimeout(fetchTools, 250);
  });
  try {
    var params = new URLSearchParams(window.location.search);
    var q0 = params.get('q');
    if (q0) { search.value = q0; applyFilter(); fetchTools(); }
  } catch (e) {}
})();
// Tool filters (src/ledger-catalog.js): Free or Paid, and Works on phone.
// The server renders the same choice from the query, so the form works with
// no script; here a change applies it in place and keeps the address in step.
(function() {
  var form = document.querySelector('.tl-filter');
  var box = document.getElementById('tl-results');
  var count = document.getElementById('tl-count');
  if (!form || !box || !count) return;
  var rows = box.querySelectorAll('.tl-row');
  var submit = form.querySelector('[data-tl-submit]');
  if (submit) submit.hidden = true;
  function apply() {
    var payEl = form.querySelector('input[name="pay"]:checked');
    var pay = payEl ? payEl.value : 'all';
    var phone = !!form.querySelector('input[name="phone"]:checked');
    var active = pay !== 'all' || phone, n = 0;
    rows.forEach(function(r) {
      var hit = active && (pay === 'all' || r.getAttribute('data-pay') === pay) && (!phone || r.getAttribute('data-phone') === '1');
      r.hidden = !hit;
      if (hit) n++;
    });
    box.hidden = !active;
    count.textContent = n ? n.toLocaleString('en-US') + (n === 1 ? ' tool' : ' tools') : 'No tool matches these filters.';
    try {
      var q = new URLSearchParams();
      if (pay !== 'all') q.set('pay', pay);
      if (phone) q.set('phone', '1');
      var s = q.toString();
      history.replaceState(null, '', location.pathname + (s ? '?' + s : '') + location.hash);
    } catch (e) { /* the list is right whatever the address says */ }
  }
  form.addEventListener('change', apply);
  form.addEventListener('submit', function(e) { e.preventDefault(); apply(); });
})();
