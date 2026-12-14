/* The credits key panel on /start (src/start-page.js, #credits-key): a key
   pasted in the field takes the placeholder's place in the command above the
   copy button, and the state block says whether the command holds a key.
   The key goes nowhere else: this file makes no request and reads or writes
   no storage (no cookie, localStorage or sessionStorage), and the field is
   not in a form, so nothing submits it. A key that does not have a credits
   key's form leaves the placeholder in place and says so. */
(function(){
  var field=document.getElementById('st-key');
  var box=document.querySelector('[data-st-cmd]');
  var state=document.querySelector('[data-st-keystate]');
  var err=document.getElementById('st-key-err');
  if(!field||!box)return;
  var pre=box.querySelector('pre');
  if(!pre)return;
  var placeholder=box.getAttribute('data-placeholder')||'';
  var template=pre.textContent;
  var KEY=/^a402_[A-Za-z0-9_-]{32,64}$/;
  var offText=state?state.textContent:'';
  var onText=state?state.getAttribute('data-on')||offText:'';
  /* the command as whole tokens, the way the page renders it (a token never splits) */
  function draw(text){
    var code=document.createElement('code');
    text.split(/(\s+)/).forEach(function(part){
      if(!part)return;
      if(/^\s+$/.test(part)){code.appendChild(document.createTextNode(part));return}
      var t=document.createElement('span');t.className='st-tok';t.textContent=part;code.appendChild(t);
    });
    pre.textContent='';
    pre.appendChild(code);
  }
  function update(){
    var v=String(field.value||'').trim().replace(/^["']|["']$/g,'');
    var ok=KEY.test(v);
    draw(ok?template.split(placeholder).join(v):template);
    field.setAttribute('aria-invalid',v&&!ok?'true':'false');
    if(err)err.textContent=v&&!ok?'A credits key is a402_ followed by 32 to 64 letters, digits, hyphens or underscores.':'';
    if(state){state.textContent=ok?onText:offText;state.classList.toggle('is-set',ok)}
  }
  field.addEventListener('input',update);
})();
