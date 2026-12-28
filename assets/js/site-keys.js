/* Keyboard shortcuts on every page (loaded by ledgerShell, ledger-chrome.js):
   "/" or Ctrl-K (Cmd-K on a Mac) opens the tool search, "?" opens the list of
   shortcuts. A key pressed while typing in a field, a text area, a select or
   an editable region is never taken. Each sheet is a modal <dialog>: focus
   stays inside it (Tab and Shift-Tab wrap), Escape closes it and focus returns
   to where it was. The search reads the free GET /api/find, the same search
   the /tools box uses; Enter with no result chosen opens /search for the
   words. Everything is built with textContent and classes (no HTML strings,
   no style attributes). */
(function(){
  if(typeof document==='undefined'||typeof HTMLDialogElement==='undefined')return;
  var isMac=/Mac|iPhone|iPad/.test(String(navigator.platform||navigator.userAgent||''));

  function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!=null)n.textContent=String(text);return n}
  function typing(t){
    if(!t||t.nodeType!==1)return false;
    if(t.isContentEditable)return true;
    var tag=t.tagName;
    if(tag==='TEXTAREA'||tag==='SELECT')return true;
    if(tag==='INPUT')return true;
    var role=t.getAttribute&&t.getAttribute('role');
    return role==='textbox'||role==='searchbox'||role==='combobox';
  }
  function focusables(d){
    return Array.prototype.filter.call(d.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),[tabindex]:not([tabindex="-1"])'),function(n){return !n.hidden&&n.offsetParent!==null});
  }
  var opener=null;
  function openDialog(d,first){
    if(d.open)return;
    opener=document.activeElement;
    d.showModal();
    if(first)first.focus();
  }
  function trap(d){
    d.addEventListener('keydown',function(e){
      /* Escape closes at once, also from a search field that holds text (whose own Escape would only clear it) */
      if(e.key==='Escape'){e.preventDefault();d.close();return}
      if(e.key!=='Tab')return;
      var f=focusables(d);if(!f.length)return;
      var a=f[0],z=f[f.length-1];
      if(e.shiftKey&&document.activeElement===a){e.preventDefault();z.focus()}
      else if(!e.shiftKey&&document.activeElement===z){e.preventDefault();a.focus()}
    });
    d.addEventListener('close',function(){var o=opener;opener=null;if(o&&typeof o.focus==='function'&&document.contains(o))o.focus()});
    /* a click on the backdrop (the dialog box itself, outside its content) closes it */
    d.addEventListener('click',function(e){if(e.target===d)d.close()});
  }
  function closeButton(d){
    var b=el('button','btn btn-secondary btn-sm ml-dlg-close','Close');
    b.type='button';
    b.addEventListener('click',function(){d.close()});
    return b;
  }

  /* ---- the search ---- */
  var search=null;
  function buildSearch(){
    var d=el('dialog','ml-dlg');
    d.id='ml-ks-search';
    d.setAttribute('aria-labelledby','ml-ks-search-h');
    var head=el('div','ml-dlg-head');
    var h=el('h2','ml-dlg-h','Search tools');h.id='ml-ks-search-h';
    head.appendChild(h);head.appendChild(closeButton(d));
    d.appendChild(head);
    var form=el('form','ml-dlg-form');
    form.setAttribute('role','search');form.action='/search';form.method='get';
    var label=el('label','ml-sr','Search tools by task');label.htmlFor='ml-ks-q';
    var input=el('input','ml-dlg-input');
    input.id='ml-ks-q';input.name='q';input.type='search';input.placeholder='Search by task';
    input.autocomplete='off';input.spellcheck=false;input.setAttribute('aria-controls','ml-ks-list');
    form.appendChild(label);form.appendChild(input);
    d.appendChild(form);
    var list=el('ul','ml-dlg-list');list.id='ml-ks-list';list.setAttribute('aria-label','Matching tools');
    d.appendChild(list);
    var status=el('p','ml-dlg-status');status.setAttribute('role','status');status.setAttribute('aria-live','polite');
    d.appendChild(status);
    trap(d);
    var timer=null,ctl=null;
    function render(data,q){
      list.textContent='';
      var rows=(data&&data.results)||[];
      rows.slice(0,8).forEach(function(t){
        var li=el('li');
        var a=el('a','ml-dlg-row');a.href='/tools/'+encodeURIComponent(t.slug);
        a.appendChild(el('span','ml-dlg-name',t.name||t.slug));
        a.appendChild(el('span','ml-dlg-route',t.route||''));
        li.appendChild(a);list.appendChild(li);
      });
      status.textContent=rows.length?(rows.length===1?'1 tool':Math.min(rows.length,8)+' tools'):'No tool matches "'+q+'".';
    }
    function find(){
      var q=String(input.value||'').trim();
      if(ctl)ctl.abort();
      if(q.length<2){list.textContent='';status.textContent='';return}
      ctl=typeof AbortController==='function'?new AbortController():null;
      fetch('/api/find?record=false&q='+encodeURIComponent(q),ctl?{signal:ctl.signal}:{}).then(function(r){return r.ok?r.json():null}).then(function(data){if(data)render(data,q)}).catch(function(){});
    }
    input.addEventListener('input',function(){if(timer)clearTimeout(timer);timer=setTimeout(find,250)});
    /* ArrowDown from the field moves into the results; arrows walk them; ArrowUp from the first returns to the field */
    d.addEventListener('keydown',function(e){
      if(e.key!=='ArrowDown'&&e.key!=='ArrowUp')return;
      var links=Array.prototype.slice.call(list.querySelectorAll('a'));
      if(!links.length)return;
      var i=links.indexOf(document.activeElement);
      if(document.activeElement===input){if(e.key==='ArrowDown'){e.preventDefault();links[0].focus()}return}
      if(i<0)return;
      e.preventDefault();
      if(e.key==='ArrowDown')links[Math.min(i+1,links.length-1)].focus();
      else if(i===0)input.focus();
      else links[i-1].focus();
    });
    document.body.appendChild(d);
    return {d:d,input:input};
  }
  function openSearch(){
    if(!search)search=buildSearch();
    openDialog(search.d,search.input);
    search.input.select();
  }

  /* ---- the shortcuts sheet ---- */
  var sheet=null;
  function keys(names){var s=el('span','ml-dlg-keys');names.forEach(function(k,i){if(i)s.appendChild(document.createTextNode(' or '));s.appendChild(el('kbd',null,k))});return s}
  function buildSheet(){
    var d=el('dialog','ml-dlg ml-dlg-sm');
    d.id='ml-ks-help';
    d.setAttribute('aria-labelledby','ml-ks-help-h');
    var head=el('div','ml-dlg-head');
    var h=el('h2','ml-dlg-h','Keyboard shortcuts');h.id='ml-ks-help-h';
    var close=closeButton(d);
    head.appendChild(h);head.appendChild(close);
    d.appendChild(head);
    var dl=el('dl','ml-dlg-keylist');
    [[['/',isMac?'⌘ K':'Ctrl K'],'Search tools'],[['?'],'Show these shortcuts'],[['Esc'],'Close']].forEach(function(r){
      var row=el('div');var dt=el('dt');dt.appendChild(keys(r[0]));row.appendChild(dt);row.appendChild(el('dd',null,r[1]));dl.appendChild(row);
    });
    d.appendChild(dl);
    trap(d);
    document.body.appendChild(d);
    return {d:d,first:close};
  }
  function openSheet(){
    if(!sheet)sheet=buildSheet();
    openDialog(sheet.d,sheet.first);
  }

  document.addEventListener('keydown',function(e){
    if(e.defaultPrevented||e.isComposing||e.repeat)return;
    if(typing(e.target))return;
    if(document.querySelector('dialog[open]'))return;
    var k=e.key;
    if((k==='k'||k==='K')&&(e.metaKey||e.ctrlKey)&&!e.altKey&&!e.shiftKey){e.preventDefault();openSearch();return}
    if(e.ctrlKey||e.metaKey||e.altKey)return;
    if(k==='/'){e.preventDefault();openSearch();return}
    if(k==='?'){e.preventDefault();openSheet()}
  });
})();
