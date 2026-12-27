document.addEventListener('DOMContentLoaded',function(){
  var rows=Array.prototype.slice.call(document.querySelectorAll('[data-mfb-row]'));
  if(!rows.length)return;
  var parent=rows[0].parentNode;
  var num=function(el,k){var v=Number(el.getAttribute('data-'+k));return isFinite(v)?v:0;};
  var sortSel=document.querySelector('select[data-mfb-sort]');
  if(sortSel)sortSel.addEventListener('change',function(){
    var k=sortSel.value;
    rows.slice().sort(function(a,b){
      if(k==='health'&&num(a,'health')!==num(b,'health'))return num(b,'health')-num(a,'health');
      var m=k==='health'?'calls':k;
      return num(b,m)-num(a,m);
    }).forEach(function(r){parent.appendChild(r);});
  });
  var searchIn=document.querySelector('input[data-mfb-search]');
  var healthSel=document.querySelector('select[data-mfb-health]');
  var empty=document.querySelector('[data-mfb-empty]');
  var show=function(){
    var q=searchIn?searchIn.value.trim().toLowerCase():'';
    var h=healthSel?healthSel.value:'';
    var shown=0;
    rows.forEach(function(r){
      var on=(!q||(r.textContent||'').toLowerCase().indexOf(q)>-1)&&(!h||r.getAttribute('data-health')===h);
      r.style.display=on?'':'none';
      if(on)shown++;
    });
    if(empty)empty.hidden=shown>0;
  };
  if(searchIn)searchIn.addEventListener('input',show);
  if(healthSel)healthSel.addEventListener('change',show);
});
