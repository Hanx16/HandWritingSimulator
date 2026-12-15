// Synthetic data stays in a disposable directory, never the production database.
const {chromium}=require('../renderer/node_modules/playwright-core');
const {spawn,execFileSync}=require('node:child_process');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const assert=require('node:assert/strict');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'ink-test-'));
const env={...process.env,INK_DATA:tmp};
const app=path.join(__dirname,'server.cjs');
const server=spawn(process.execPath,[app,'127.0.0.1','18765'],{env,stdio:['ignore','pipe','inherit']});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const test=async()=>{
 const browser=await chromium.launch({channel:'chrome'});
 try{
  const p=await browser.newPage({viewport:{width:1180,height:820},hasTouch:true,deviceScaleFactor:1});
  p.setDefaultTimeout(5000);
  const errors=[];
  p.on('pageerror',e=>errors.push(String(e)));
  p.on('console',m=>{if(m.type()==='error')console.log(m.text())});
  const shot=async name=>p.screenshot({path:path.join(tmp,name+'.png')});
  const linkfile=path.join(tmp,'link.txt');
  for(let i=0;i<40&&!fs.existsSync(linkfile);i++)await pause(100);
  const link=fs.readFileSync(linkfile,'utf8');
  const origin=link.split('/#')[0];
  const headers={Authorization:'Bearer '+link.split('#')[1]};
  const read=async id=>(await fetch(origin+'/api/page/'+id,{headers})).json();
  assert.equal((await fetch(origin+'/api/state')).status,401);
  assert.equal((await fetch(origin+'/README.md',{headers})).status,404);
  await p.goto(link);await p.waitForSelector('#sheet canvas');await shot('desk');
  const pen=await p.context().newCDPSession(p);
  async function write(i,offset=0) {
   const box=await p.locator('canvas').nth(i).boundingBox();
   const x=box.x+box.width*.30+offset,y=box.y+box.height*.35;
   for(let j=0;j<14;j++)await pen.send('Input.dispatchMouseEvent',{type:j===0?'mousePressed':j===13?'mouseReleased':'mouseMoved',pointerType:'pen',button:'left',buttons:j===13?0:1,x:x+j*1.9,y:y+Math.sin(j*.34)*12,force:j===13?0:j/14,tiltX:23,tiltY:10,clickCount:1});
  }
  const saved=()=>p.waitForFunction(()=>document.querySelector('#sync').textContent==='已保存');
  await p.locator('canvas').first().tap();
  assert.equal(await p.textContent('#filled'),'本组 0 / 2');
  // Safari sends both touch and pointer streams. Only the paper should cancel gestures.
  const preventions=await p.evaluate(()=>['canvas','#settings'].map(selector=>
   ['touchstart','touchmove','touchend'].map(type=>{
    const event=new Event(type,{cancelable:true,bubbles:true});
    document.querySelector(selector).dispatchEvent(event);return event.defaultPrevented;
   })));
  assert.deepEqual(preventions,[[true,true,true],[false,false,false]]);
  const paper=await p.locator('canvas').first().boundingBox();
  for(let k=0;k<12;k++){
   for(const type of ['mousePressed','mouseMoved','mouseReleased']){
    const up=type==='mouseReleased';
    await pen.send('Input.dispatchMouseEvent',{type,pointerType:'pen',button:'left',buttons:up?0:1,
     x:paper.x+80+k*10,y:paper.y+(type==='mousePressed'?30:70),force:up?0:.5,clickCount:1});
   }
  }
  await saved();
  const fast=(await read('intro-1')).body.samples[0].strokes;
  assert.equal(fast.length,12);
  assert(fast.every(t=>!t.interrupted&&t.points.length>=2));
  const gaps=fast.slice(1).map((s,i)=>s.start-fast[i].start-fast[i].points.at(-1)[2]);
  console.log('Consecutive strokes:',fast.length,'min/max gap (ms)',Math.min(...gaps),Math.max(...gaps));
  await p.click('#clear');await saved();
  await p.locator('canvas').first().evaluate(c=>{
   function emit(type,id,buttons){
    const r=c.getBoundingClientRect();
    c.dispatchEvent(new PointerEvent(type,{pointerId:id,pointerType:'pen',button:type==='pointermove'?-1:0,
     buttons,pressure:buttons?.4:0,clientX:r.left+50,clientY:r.top+50,cancelable:true}));
   }
   emit('pointermove',70,0); // hover
   emit('pointerdown',71,1); // missing up
   emit('pointerdown',72,1);
   emit('pointerup',71,0); // stale up
   emit('pointerup',72,0);
   emit('pointermove',73,1); // missing down
   emit('pointerup',73,0);
  });
  await saved();
  assert.deepEqual((await read('intro-1')).body.samples[0].strokes.map(s=>s.interrupted),[true,false,false]);
  await p.click('#clear');await saved();
  await write(0);await saved();
  let record=await read('intro-1');let t=record.body.samples[0].strokes[0];
  assert.equal(t.type,'pen');assert(t.points.length>=12);assert(t.points.some(pt=>pt[3]>.35));
  console.log('Recorded',t.type,t.points.length,t.points.at(-3));
  await p.click('#undo');await saved();assert.equal((await read('intro-1')).body.samples[0].strokes.length,0);
  await p.click('#redo');await saved();
  await p.reload();await p.waitForSelector('canvas');assert.equal(await p.textContent('#filled'),'本组 1 / 2');
  await p.route('**/api/page/intro-1',r=>r.request().method()==='PUT'?r.abort():r.continue());
  await write(1);await pause(540);assert.equal(await p.textContent('#sync'),'正在重连');
  await p.unroute('**/api/page/intro-1');await p.reload();await saved();
  assert.equal((await read('intro-1')).body.samples[1].strokes.length,1);
  await p.locator('.prompt').first().tap();assert.equal(await p.textContent('#scope'),'第 1 行');
  await p.click('#play');await pause(500);
  await p.click('#next');await p.waitForSelector('#sheet:not(.lines) canvas');await shot('gridlab');
  await write(0);await saved();await p.click('#clear');await saved();await p.click('#undo');await saved();
  await p.click('#menu');await shot('catalog');await p.locator('#catalog .sets').last().locator('button').first().click();
  await p.waitForSelector('.prompt svg');await shot('formula');
  // The toolbar's 20px icon dimensions must never apply to a MathJax prompt.
  assert((await p.locator('.formula .prompt svg').first().boundingBox()).width>200);
  await p.setViewportSize({width:820,height:1050});await pause(150);await shot('tablet');
  await p.setViewportSize({width:1024,height:690});await pause(150);
  const metrics=await p.evaluate(()=>[document.body.scrollWidth,document.body.scrollHeight,document.querySelector('footer').getBoundingClientRect().bottom]);
  console.log(metrics);assert(metrics[2]<693);
  await write(0);await saved();
  const argv=[app,'--export'];
  console.log(execFileSync(process.execPath,argv,{env,encoding:'utf8'}));
  const savedRows=fs.readFileSync(path.join(tmp,'samples.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(savedRows.length,4);assert.equal(savedRows[3].label,'x(t)=2e^{-3t}u(t)');
  assert.deepEqual(errors,[]);
  console.log('OK');
 }finally{await browser.close();server.kill()}
};
test().catch(e=>{console.error(e);server.kill();process.exitCode=1});
