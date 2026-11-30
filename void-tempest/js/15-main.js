// Void Tempest · Main loop
// ---------- loop ----------
let last=performance.now();
function frame(now){const dt=Math.min(0.033,(now-last)/1000);last=now;try{pollPad();if(state==='play')update(dt*(SET.speed||1));else if(state!=='pause'&&state!=='draft'&&state!=='event')bgUpdate(dt);render()}catch(err){console.error(err)}requestAnimationFrame(frame)}
fit();requestAnimationFrame(frame);
// ---- installable app + offline play (GitHub Pages / localhost only; skipped in sandboxed previews) ----
let installEvt=null;
addEventListener('beforeinstallprompt',e=>{e.preventDefault();installEvt=e;$('#bInstall').hidden=false});
addEventListener('appinstalled',()=>{installEvt=null;$('#bInstall').hidden=true;toast('Void Tempest installed')});
$('#bInstall').onclick=async()=>{if(!installEvt)return;installEvt.prompt();try{await installEvt.userChoice}catch(e){}installEvt=null;$('#bInstall').hidden=true};
