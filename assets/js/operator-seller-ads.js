(function(){
  // Approve and Decline on /__operator/seller-ads: the button inside an opened
  // section is the confirmation. Every button of the ad is off until an answer.
  var DONE={'approve':'Approved. It runs now.','decline':'Declined.','publish-stop':'Recorded.','approve-words':'The new words are shown now.','decline-words':'The ad keeps its old words.'};
  document.addEventListener('click', function(ev){
    var b=ev.target.closest&&ev.target.closest('button[data-act]');
    if(!b||b.disabled){ return; }
    if(!DONE[b.getAttribute('data-act')]){ return; }
    var ad=b.closest('[data-ad]'), said=ad.querySelector('.oa-said'), all=ad.querySelectorAll('button[data-act]');
    var act=b.getAttribute('data-act'), body={id:b.getAttribute('data-id')};
    if(b.getAttribute('data-of')){ body.of=b.getAttribute('data-of'); }
    if(act==='decline'){
      body.reason=ad.querySelector('[data-reason]').value;
      if(!body.reason){ said.textContent='Choose a reason first.'; return; }
      var words=ad.querySelector('[data-words]').value.trim();
      if(body.reason==='words'&&!words){ said.textContent='Copy the words at fault from the ad first.'; return; }
      if(words){ body.words=words; }
      var note=ad.querySelector('[data-note]').value.trim();
      if(note){ body.note=note; }
    }
    if(act==='approve'){
      var tick=ad.querySelector('[data-number]');
      if(tick&&tick.checked){ body.numberChecked=true; }
      else if(tick&&tick.hasAttribute('data-needed')){ said.textContent='Look the number up and tick the box first, or decline the ad.'; return; }
    }
    function off(v){ for(var i=0;i<all.length;i++){ all[i].disabled=v; } }
    off(true); said.textContent='Working...';
    fetch('/__operator/seller-ads/'+act,{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)})
      .then(function(r){ return r.json().then(function(j){ if(!r.ok&&!(j&&j.error)) throw new Error('answer'); return {ok:r.ok,status:r.status,j:j}; }); })
      .then(function(r){
        if(r.ok){ said.textContent=DONE[act]; setTimeout(function(){ location.reload(); }, 900); return; }
        said.textContent=r.status===404?'You are signed out. Sign in again, then retry.':String(r.j&&r.j.error||'It was refused.'); off(false);
      })
      .catch(function(){ said.textContent='No answer came. Reload the page to see whether it was done.'; });
  });
})();
