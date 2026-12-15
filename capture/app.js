'use strict';
const $=id=>document.getElementById(id);
const make=(tag,text='',cls='')=>{const e=document.createElement(tag);e.className=cls;e.textContent=text;return e};
const icons={
 list:'M8 6h13M8 12h13M8 18h13M3 6h.3M3 12h.3M3 18h.3',
 settings:'M3 6h8m5 0h5M3 18h3m5 0h10M3 12h12m5 0h1M11 4h5v4h-5zM6 16h5v4H6zM15 10h5v4h-5z',
 undo:'M9 4 3 10l6 6M3 10h11a7 7 0 0 1 7 7v2',
 redo:'M15 4l6 6-6 6M21 10H10a7 7 0 0 0-7 7v2',
 erase:'m3 14 11-11 7 7-10 10H9zM7 10l7 7m-3 3h10',
 pen:'M4 20l1-5L17 3a3 3 0 0 1 4 4L9 19zM14 6l4 4M4 20h16',
 play:'M6 4v16l14-8z',left:'M15 5l-7 7 7 7',right:'M9 5l7 7-7 7',close:'M5 5l14 14M5 19 19 5'
};
document.querySelectorAll('[data-icon]').forEach(e=>{
 e.innerHTML='<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="'+icons[e.dataset.icon]+'"/></svg>';
});
const access=location.hash.slice(1)||localStorage.getItem('access');
const draftKey='ink-v1-'+access;
const captions={intro:'按平时的速度写两行字',han:'汉字采集',freq:'常用字复写',latin:'字母与数字',math:'数学符号',line:'自然短句',formula:'公式书写'};
const hints={intro:'使用触控笔（Apple Pencil / 华为 / 小米 / 一加等）在提示下方连续落笔，按平时的习惯写。写完可回放。',line:'一行一条，照平时的字距和连笔习惯书写。',formula:'在提示下方写完整公式，保留你惯用的上下标和分式间距。'};
const uaStr=navigator.userAgent||'';
const vendorHint=/iPad|Macintosh/.test(uaStr)?'iPad / Safari':/HUAWEI|HarmonyOS|HMSCore|MatePad/i.test(uaStr)?'华为 / 鸿蒙平板':/Xiaomi|MIUI|HyperOS|Redmi|Pad/i.test(uaStr)?'小米平板':/OnePlus|OPPO|ColorOS/i.test(uaStr)?'一加 / OPPO 平板':/Android/i.test(uaStr)?'Android 平板':'桌面浏览器';
const device={inputVersion:3,ua:uaStr,vendorHint,pixelRatio:devicePixelRatio,secure:isSecureContext,
 coalescedAvailable:typeof PointerEvent!=='undefined' && !!PointerEvent.prototype.getCoalescedEvents};
let groups,pages,progress,page,samples,active=0,writing=null,undo=[],redo=[],playing=false,loading=false;
let rev=0,dirty=false,inflight=null,sending=null,timer,playFrame,mathLoad,observer;
let draftIssue=false,conflict=false;
let inputMode='pen',penPreviewWidth=2.65,palmCooldownMs=500,lastPenTime=0,palmRejected=0;
const uid=()=>Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
function sync(msg,css=''){$('sync').textContent=msg;$('sync').className=css}
function note(msg){$('notice').textContent=msg}
function api(url,body){
 const controller=new AbortController();
 const timeout=setTimeout(()=>controller.abort(),6500);
 return fetch('/api/'+url,{method:body?'PUT':'GET',body:body&&JSON.stringify(body),
  signal:controller.signal,cache:'no-store',headers:{Authorization:'Bearer '+access,'Content-Type':'application/json'}})
 .then(r=>{if(!r.ok)throw Error(String(r.status));return r.json()}).finally(()=>clearTimeout(timeout));
}
function cache(){
 try{
  if(!dirty&&!inflight)localStorage.removeItem(draftKey);
  else localStorage.setItem(draftKey,JSON.stringify({id:page.id,rev,samples,pending:inflight?.uid}));
  draftIssue=false;
 }catch{draftIssue=true;note('本地暂存空间不足，请等电脑确认保存后再关闭。')}
}
function changed(){
 dirty=true;sync('保存中','wait');cache();refresh();
 clearTimeout(timer);timer=setTimeout(flush,260);
}
async function flush(){
 if(sending)return sending;
 if(!page||conflict||(!dirty&&!inflight))return !conflict;
 if(writing)return false;
 clearTimeout(timer);
 sending=(async()=>{
  try{
   while((dirty||inflight)&&!writing){
    if(!inflight){
     inflight={rev,uid:uid(),body:{device,samples:JSON.parse(JSON.stringify(samples))}};
     dirty=false;cache();
    }
    const saved=await api('page/'+page.id,inflight);
    rev=saved.rev;progress.set(page.id,saved);inflight=null;cache();
   }
   if(!dirty&&!inflight){
    sync('已保存');
    if($('notice').textContent.startsWith('连接中断'))note('');
   }
   return !dirty&&!inflight;
  }catch(e){
   if(e.message==='409'){
    conflict=true;sync('版本冲突','fail');
    note('另一台设备已改动本组。请先从设置下载当前组备份，再刷新处理。');
   }else{
    sync('正在重连','fail');note('连接中断，'+(draftIssue?'请留在本页。':'笔迹暂存在本机。')+'恢复连接后会自动重试。');
    clearTimeout(timer);timer=setTimeout(flush,3200);
   }
   return false;
  }finally{sending=null}
 })();
 return sending;
}
function finishPending(){
 if(writing)finish(true);
 if(dirty||inflight)flush();
}
document.addEventListener('visibilitychange',()=>{if(document.hidden)finishPending()});
window.addEventListener('online',flush);
window.addEventListener('pagehide',finishPending);
const count=()=>samples.filter(s=>s.strokes.length).length;
function stats(){
 const strokes=samples.flatMap(s=>s.strokes),points=strokes.flatMap(s=>s.points);
 const inputs=[...new Set(strokes.map(t=>({pen:'触控笔',touch:'手指',mouse:'鼠标'})[t.type]))];
 let lo=1,hi=0,hasPos=false;
 for(const p of points)if(p[3]>0){hasPos=true;lo=Math.min(lo,p[3]);hi=Math.max(hi,p[3])}
 const range=!hasPos?'无压感上报（仅坐标）':hi>lo?lo.toFixed(2)+' – '+hi.toFixed(2):'恒定压感 ('+hi.toFixed(2)+')';
 const ms=strokes.reduce((s,t)=>s+t.points.at(-1)[2],0);
 const hz=ms>150?Math.round((points.length-strokes.length)*1000/ms)+' 点/秒':'待测';
 const modeLabel={pen:'仅触控笔',all:'允许手指','stylus-compat':'安卓兼容笔'}[inputMode]||inputMode;
 return {n:strokes.length,desc:inputs.join(' / ')+' · '+strokes.length+' 笔 · '+points.length+' 点',
 report:['识别平台  '+device.vendorHint,'过滤模式  '+modeLabel+'（已拦截手掌/误触 '+palmRejected+' 次）',
 '输入设备  '+(inputs.join(' / ')||'待落笔'),'平均采样  '+hz,'压感范围  '+range,
 '安全上下文  '+(device.secure?'是（支持高频合并事件）':'否（局域网 HTTP，使用常规高频事件）'),
 '合并事件  '+(strokes.some(t=>t.coalesced)?'已收到':device.coalescedAvailable?'接口可用，尚未收到':'使用普通笔迹事件')].join('\n')};
}
function refresh(){
 const n=count(),s=stats();
 $('prev').disabled=page.index===0;
 $('next').disabled=n!==samples.length;
 $('nextText').textContent=page.key==='intro'?'开始采集':page.index===pages.length-1?'查看进度':'下一组';
 $('undo').disabled=!undo.length;$('redo').disabled=!redo.length;
 $('play').disabled=!s.n;
 $('clear').disabled=!samples[active].strokes.length;
 $('scope').textContent='第 '+(active+1)+(page.size===2?' 行':' 格');
 $('device').textContent=s.n?s.desc:'等待落笔 · '+({pen:'仅触控笔（已防手掌误触）','stylus-compat':'安卓兼容笔模式',all:'允许手指书写'}[inputMode]);
 $('filled').textContent='本组 '+n+' / '+samples.length;
 $('ratio').textContent=Math.round(100*n/samples.length)+'%';
 $('meter').value=n/samples.length;
 [...$('sheet').children].forEach((el,i)=>{
  el.classList.toggle('active',i===active);
  el.querySelector('b').textContent=samples[i].strokes.length?'✓':'';
 });
}
const canvases=()=>[...document.querySelectorAll('#sheet canvas')];
function paint(i,limit=Infinity){
 const canvas=canvases()[i],s=samples[i];
 const ctx=canvas.getContext('2d');
 ctx.setTransform(1,0,0,1,0,0);
 ctx.clearRect(0,0,canvas.width,canvas.height);
 ctx.setTransform(canvas.width/s.width,0,0,canvas.height/s.height,0,0);
 ctx.strokeStyle=ctx.fillStyle='#007aff';ctx.lineWidth=penPreviewWidth;ctx.lineCap=ctx.lineJoin='round';
 for(const stroke of s.strokes){
  if(limit<=0)break;
  const pts=stroke.points,n=Math.min(limit,pts.length);
  ctx.beginPath();ctx.moveTo(pts[0][0],pts[0][1]);
  for(let k=1;k<n;k++)ctx.lineTo(pts[k][0],pts[k][1]);
  if(n===1){ctx.arc(pts[0][0],pts[0][1],1.35,0,Math.PI*2);ctx.fill()}else ctx.stroke();
  limit-=n;
 }
}
function resize(){
 canvases().forEach((canvas,i)=>{
  const {width,height}=canvas.getBoundingClientRect();
  if(!width||!height)return;
  canvas.width=Math.round(width*devicePixelRatio);canvas.height=Math.round(height*devicePixelRatio);
  if(!samples[i].strokes.length){samples[i].width=width;samples[i].height=height}
  paint(i);
 });
}
function stop(){
 cancelAnimationFrame(playFrame);playing=false;$('playLabel').textContent='回放';
 canvases().forEach((_,i)=>paint(i));
}
$('play').onclick=()=>{
 if(writing||loading)return;
 if(playing)return stop();
 const times=[];let offset=0;
 for(const s of samples){
  const pts=[];
  for(const t of s.strokes){for(const p of t.points)pts.push(offset+p[2]);offset+=t.points.at(-1)[2]+75}
  times.push(pts);
 }
 playing=true;$('playLabel').textContent='停止';const start=performance.now();
 function tick(now){
  const elapsed=(now-start)*Math.max(1.8,offset/13000);
  if(elapsed>offset)return stop();
  times.forEach((arr,i)=>{let k=0;while(k<arr.length&&arr[k]<=elapsed)k++;paint(i,k)});
  playFrame=requestAnimationFrame(tick);
 }
 playFrame=requestAnimationFrame(tick);
};
function point(e){
 const {rect,stroke,t}=writing,s=samples[active],pts=stroke.points;
 const x=(e.clientX-rect.left)*s.width/rect.width,y=(e.clientY-rect.top)*s.height/rect.height;
 const dt=Math.max(0,e.timeStamp-t,pts.at(-1)?.[2]||0);
 if(pts.length&&pts.at(-1)[0]===x&&pts.at(-1)[1]===y&&dt===pts.at(-1)[2])return;
 pts.push([x,y,dt,e.pressure??null,e.tiltX??null,e.tiltY??null,e.twist??null,e.altitudeAngle??null,e.azimuthAngle??null]);
}
function finish(cancelled){
 if(!writing)return;
 const {before,stroke}=writing;writing=null;
 stroke.interrupted=cancelled;
 undo.push({i:active,before,after:samples[active].strokes});redo=[];
 paint(active);changed();
 if(cancelled)note('上一笔被系统中断，已保留轨迹。可撤销后再写。');
}
function bind(canvas,i){
 canvas.oncontextmenu=e=>e.preventDefault();
 // Safari also emits TouchEvents for Pencil. Cancel its handwriting/double-tap
 // gestures on the paper only. PointerEvents remain the sole source of ink.
 for(const name of ['touchstart','touchmove','touchend']){
  canvas.addEventListener(name,e=>{if(e.cancelable)e.preventDefault()},{passive:false});
 }
 function begin(e){
  e.preventDefault();if(playing)stop();active=i;
  if(!conflict&&!dirty&&!inflight)note('');
  const s=samples[i],before=s.strokes,rect=canvas.getBoundingClientRect();
  const stroke={type:e.pointerType||'mouse',start:Number.isFinite(performance.timeOrigin)?Math.round(performance.timeOrigin+e.timeStamp):Date.now(),
   view:[rect.width,rect.height],coalesced:false,points:[]};
  writing={pointer:e.pointerId,t:e.timeStamp,stroke,before,rect};
  s.strokes=[...before,stroke];
  if(canvas.hasPointerCapture(e.pointerId)===false){
   try{canvas.setPointerCapture(e.pointerId)}catch(err){if(err.name!=='NotFoundError')throw err}
  }
  point(e);paint(i);
  if(!conflict)sync('书写中','wait');
 }
 function acceptContact(e){
  const ptype=e.pointerType||'mouse';
  // Ignore stylus eraser / barrel secondary buttons (e.g. Huawei/Xiaomi/S-Pen side button)
  if(e.button===2||e.button===5)return false;
  if(ptype==='pen'){
   lastPenTime=performance.now();
   return e.button===0||e.button===-1||((e.buttons&1)!==0);
  }
  if(ptype==='mouse')return e.button===0;
  // Touch contact handling with palm rejection cooldown
  if(lastPenTime && (performance.now()-lastPenTime)<palmCooldownMs){palmRejected++;return false}
  if(inputMode==='pen'){palmRejected++;return false}
  if(inputMode==='stylus-compat'){
   const contactSize=Math.max(e.width||0,e.height||0);
   if(contactSize>14){palmRejected++;return false}
   return true;
  }
  return true;
 }
 canvas.onpointerdown=e=>{
  if(loading||!acceptContact(e))return;
  if(writing){
   // A new stylus contact supersedes a stroke whose pen-up was lost.
   if(e.pointerType!=='pen')return;
   finish(true);
  }
  begin(e);
 };
 canvas.onpointermove=e=>{
  if(e.pointerType==='pen')lastPenTime=performance.now();
  if(!writing){
   // Recover a missing down for a pressed pen tip (also works on Android tablets reporting pressure=0).
   if(!loading&&e.pointerType==='pen'&&((e.buttons&1)!==0)&&e.button!==2&&e.button!==5)begin(e);
   return;
  }
  if(active!==i||writing.pointer!==e.pointerId)return;
  e.preventDefault();
  const batch=e.getCoalescedEvents?.()||[];
  if(batch.length>1)writing.stroke.coalesced=true;
  for(const p of batch)point(p);
  point(e);paint(i);
 };
 canvas.onpointerup=e=>{if(active===i&&writing?.pointer===e.pointerId){point(e);finish(false)}};
 canvas.onpointercancel=canvas.onlostpointercapture=e=>{if(active===i&&writing?.pointer===e.pointerId)finish(true)};
}
function historyAction(from,to,side){
 if(writing||loading||!from.length)return;
 if(playing)stop();
 const edit=from.pop();active=edit.i;to.push(edit);
 samples[active].strokes=edit[side];paint(active);changed();
}
$('undo').onclick=()=>historyAction(undo,redo,'before');
$('redo').onclick=()=>historyAction(redo,undo,'after');
$('clear').onclick=()=>{
 if(writing||loading)return;if(playing)stop();
 const s=samples[active];undo.push({i:active,before:s.strokes,after:[]});redo=[];
 s.strokes=[];paint(active);changed();
};
async function equation(label,el){
 if(!mathLoad){
  window.MathJax={startup:{typeset:false},svg:{fontCache:'none'}};
  mathLoad=new Promise((resolve,reject)=>{
   const script=make('script');script.src='/mathjax.js';
   script.onload=()=>resolve(MathJax.startup.promise);script.onerror=reject;
   document.head.append(script);
  });
 }
 try{
  await mathLoad;
  const box=await MathJax.tex2svgPromise(label,{display:true});
  el.replaceChildren(box.querySelector('svg'));
 }catch{el.textContent=label;mathLoad=null;note('公式排版未加载，请检查连接后重新打开本组。')}
}
async function openPage(target,draft){
 if(!target||loading||writing)return;
 if(playing)stop();
 loading=true;
 try{
  if(page&&!(await flush()))return;
  sync('读取中','wait');
  const row=await api('page/'+target.id);
  rev=row.rev;page=target;undo=[];redo=[];conflict=false;
  const restore=draft&&draft.id===page.id;
  samples=restore?draft.samples:row.body.samples.length?row.body.samples:
    page.items.map(item=>({...item,width:1,height:1,strokes:[]}));
  active=Math.max(0,samples.findIndex(s=>!s.strokes.length));
  $('desk').hidden=false;$('error').hidden=true;$('panel').close();
  $('title').textContent=captions[page.key];
  $('tip').textContent=hints[page.key]||'每格写一个字符，不需要描红。保持平时的大小和连笔习惯。';
  $('eyebrow').textContent=page.title+'  /  第 '+page.num+' 组，共 '+page.total+' 组';
  const sheet=$('sheet');
  sheet.className=page.size===2?'lines '+page.key:'';
  observer?.disconnect();sheet.replaceChildren();
  samples.forEach((s,i)=>{
   const el=make('div','','slot'),prompt=make('button',s.label,'prompt'),pad=make('div','','paper'),canvas=make('canvas');
   prompt.setAttribute('aria-label','选中第 '+(i+1)+' 项 '+s.label);
   prompt.onclick=()=>{if(!writing&&!loading){active=i;refresh()}};
   prompt.dataset.num=i+1;canvas.ariaLabel='书写区 '+(i+1)+' '+s.label;
   if(page.key==='formula')equation(s.label,prompt);
   bind(canvas,i);pad.append(canvas);el.append(prompt,pad,make('b'));sheet.append(el);
  });
  observer=new ResizeObserver(resize);observer.observe(sheet);resize();refresh();note('');
  sync(rev?'已保存':'已连接');
  if(restore){
   if(draft.rev===rev||draft.pending===row.uid){changed();note('已恢复本机暂存的笔迹。')}
   else{
    conflict=true;sync('版本冲突','fail');
    note('电脑上已有另一版本。请从设置下载本机备份，再选择使用电脑版本。');
   }
  }
  window.scrollTo(0,0);
 }catch(e){
  if(!page)throw e;
  sync('读取失败','fail');note('本组仍在，请检查局域网连接后再切换。');
 }finally{loading=false}
}
function nextPending(start,skipCurrent=false){
 for(let step=0;step<pages.length;step++){
  const p=pages[(start+step)%pages.length];
  if(skipCurrent&&p===page)continue;
  if((progress.get(p.id)?.n||0)<p.items.length)return p;
 }
 return null;
}
async function advance(skip){
 if(loading||writing||!await flush())return;
 const next=nextPending(page.index+1,true);
 if(next)openPage(next);else catalog();
}
$('prev').onclick=()=>openPage(pages[page.index-1]);
$('next').onclick=()=>advance(false);$('skip').onclick=()=>advance(true);
function showPanel(name){
 $('catalog').hidden=name!=='catalog';$('options').hidden=name!=='options';
 $('panelTitle').textContent=name==='catalog'?'任务目录':'书写设置';
 $('panel').showModal();
}
function catalog(){
 if(loading||!page||writing)return;
 if(playing)stop();
 const el=$('catalog');el.replaceChildren();
 const n=p=>p===page?count():progress.get(p.id)?.n||0;
 const total=pages.reduce((s,p)=>s+p.items.length,0);
 const done=pages.reduce((s,p)=>s+n(p),0);
 const weak=pages.filter(p=>progress.get(p.id)?.weak);
 el.append(make('p','已录入 '+done+' / '+total+' 份 · 绿色已写满，橙色待补写'));
 const suggested=weak[0]||pages.find(p=>n(p)<p.items.length);
 if(suggested){
  const b=make('button',(weak.length?'检查疑似点触':'继续采集')+' · '+suggested.title+' 第 '+suggested.num+' 组','primary');
  b.id='suggest';b.onclick=()=>openPage(suggested);el.append(b);
 }else el.append(make('p','本轮已完成。请等保存成功后关闭页面。'));
 for(const g of groups){
  const ps=pages.filter(p=>p.key===g.key);
  const cat=make('button',g.title,'cat'),sets=make('div','','sets');
  cat.append(make('small',ps.reduce((sum,p)=>sum+n(p),0)+' / '+ps.reduce((sum,p)=>sum+p.items.length,0)+' 份'));
  cat.onclick=()=>{sets.hidden=!sets.hidden};
  for(const p of ps){
   const b=make('button',p.num+(weak.includes(p)?'!':''),n(p)===p.items.length?'done':n(p)?'partial':'');
   if(p===page)b.classList.add('current');
   b.onclick=()=>openPage(p);sets.append(b);
  }
  el.append(cat,sets);
 }
 showPanel('catalog');
}
$('menu').onclick=catalog;
$('settings').onclick=()=>{if(!page||writing||loading)return;$('report').textContent=stats().report;showPanel('options')};
$('close').onclick=()=>$('panel').close();
function setInputMode(mode){
 inputMode=mode;
 if($('inputMode'))$('inputMode').value=mode;
 $('touch').checked=(mode==='all');
 refresh();
}
$('touch').onchange=()=>setInputMode($('touch').checked?'all':'pen');
if($('inputMode'))$('inputMode').onchange=()=>setInputMode($('inputMode').value);
$('download').onclick=()=>{
 const link=make('a');link.download=page.id+'.json';link.href=URL.createObjectURL(new Blob([JSON.stringify({id:page.id,samples,device})],{type:'application/json'}));link.click();
 if(conflict&&confirm('请确认本机备份已下载。是否清除本机暂存并读取电脑版本？')){localStorage.removeItem(draftKey);location.reload()}
 setTimeout(()=>URL.revokeObjectURL(link.href),3000);
};
$('retry').onclick=()=>location.reload();
async function start(){
 if(!access)throw Error('401');
 const state=await api('state');groups=state.groups;localStorage.setItem('access',access);
 if(state.config){
  if(state.config.penWidth)penPreviewWidth=state.config.penWidth;
  if(typeof state.config.palmCooldownMs==='number')palmCooldownMs=state.config.palmCooldownMs;
  if(state.config.inputMode){
   inputMode=state.config.inputMode;
   if($('inputMode'))$('inputMode').value=inputMode;
   $('touch').checked=(inputMode==='all');
  }
 }
 pages=groups.flatMap(g=>g.pages.map((p,i)=>({...p,key:g.key,title:g.title,size:g.size,num:i+1,total:g.pages.length})));
 pages.forEach((p,i)=>p.index=i);
 progress=new Map(state.progress.map(s=>[s.id,s]));
 const draft=JSON.parse(localStorage.getItem(draftKey)||'null');
 const recent=progress.get(state.progress.at(-1)?.id);
 const last=pages.find(p=>p.id===recent?.id);
 const next=nextPending(last?.index||0);
 await openPage(pages.find(p=>p.id===draft?.id)||next||last||pages[0],draft);
 if(!next&&!draft)catalog();
}
start().catch(e=>{
 $('error').hidden=false;$('why').textContent=e.message==='401'?'请扫描电脑上的采集二维码或打开完整的配对链接。':'检查电脑服务与 Wi-Fi 连接，随后重试。';
 sync('未连接','fail');console.error(e.message);
});
