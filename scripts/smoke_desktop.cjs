// Test the built-in example and a loopback-only capture session.
const { chromium } = require('../renderer/node_modules/playwright-core');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const fs = require('node:fs');
const {spawn} = require('node:child_process');
const pause = ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function smoke() {
  const packaged = path.resolve(process.argv[2]);
  const test = fs.mkdtempSync(path.join(require('node:os').tmpdir(),'hws-smoke-'));
  const exe = path.join(test,'HandWritingSimulator.exe');
  for (const file of JSON.parse(fs.readFileSync(path.join(path.dirname(packaged),'program-files.json'),'utf8'))) {
    const dest = path.join(test,file);
    fs.mkdirSync(path.dirname(dest),{recursive:true});
    fs.copyFileSync(path.join(path.dirname(packaged),file),dest);
  }
  if (process.env.HWS_TEST_PYTHON) {
    fs.mkdirSync(path.join(test,'userdata'));
    fs.writeFileSync(path.join(test,'userdata','train_settings.json'),JSON.stringify({customPython:process.env.HWS_TEST_PYTHON}));
  }
  const port=19000+Math.floor(Math.random()*10000);
  const t=Date.now();
  const app=spawn(exe,[],{cwd:test,windowsHide:true,env:{...process.env,
    HWS_ALLOW_MULTI:'1',WEBVIEW2_USER_DATA_FOLDER:path.join(test,'webview'),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:'--remote-debugging-port='+port}});
  app.stderr.on('data',buf=>console.error(String(buf)));
  let browser, win;
  try {
    const endpoint='http://127.0.0.1:'+port;
    for(let i=0;i<120 && !win;i++) {
      if(app.exitCode!==null) throw Error('Exited: '+app.exitCode);
      if(!browser && await fetch(endpoint+'/json/version').catch(()=>false))
        browser=await chromium.connectOverCDP(endpoint);
      win=browser?.contexts()[0]?.pages().find(p=>p.url().includes('tauri.localhost'));
      if(!win) await pause(100);
    }
    assert(win,'No WebView2 page');
    win.setDefaultTimeout(12000);
    win.on('pageerror',err=>console.error('Page error:',err.message));
    win.on('console',m=>{if(m.type()==='error')console.error(m.text())});
    await win.waitForFunction(()=>document.querySelector('#profileSelect')?.options.length);
    console.log('Launch to usable WebView (ms)',Date.now()-t);
    await win.click('[data-tab="about"]');
    await win.waitForFunction(version=>document.getElementById('aboutVersion').textContent.includes(version), require('../desktop/package.json').version);
    assert(await win.isVisible('#checkUpdate'));
    assert(!await win.isVisible('#installUpdate'));
    await win.click('[data-tab="generate"]');
    await win.locator('#profileSelect option[value="builtin_kaiti"]').waitFor({ state: 'attached' });
    await win.selectOption('#profileSelect', 'builtin_kaiti');
    // Intercept the application's clipboard write to avoid modifying the user's clipboard.
    await win.evaluate(()=>{navigator.clipboard.writeText = async text=>{window.promptText=text;};});
    await win.click('#btnAiPrompt');
    await win.waitForFunction(()=>document.querySelector('#btnAiPrompt').textContent === '已复制');
    assert.match(await win.evaluate(()=>window.promptText),/HandWritingSimulator[\s\S]*```plot/);
    await win.fill('#mdEditor','before');
    await win.click('#btnCircuit');
    assert.match(await win.inputValue('#mdEditor'),/^before\n```circuit/);
    await win.click('#btnPlot');
    assert.match(await win.inputValue('#mdEditor'),/```plot\nxlabel: t/);
    await win.click('#btnFunction');
    assert((await win.inputValue('#mdEditor')).includes('fn: exp(-0.5*t)*sin(2*pi*t), 0, 4'));
    await win.click('#btnBlock');
    assert((await win.inputValue('#mdEditor')).includes('series: G(s)\nfeedback: - H(s)'));
    await win.click('#btnLoadSample');
    assert((await win.inputValue('#mdEditor')).includes('impulse: (-2,2) (0,-1) (1,1)'));
    await win.evaluate(()=>window.hwApi.onRenderEvent(evt=>{
      if (evt.event==='done') window.smokeCoverage=evt.coverage;
    }));
    assert.equal(await win.inputValue('#plotStyle'), 'natural');
    const renderStart=Date.now();
    await win.click('#btnRender');
    await win.waitForFunction(() => !document.querySelector('#btnRender').disabled, null, {timeout:45000});
    assert(await win.isEnabled('#btnExportPdf'), await win.textContent('#renderStatus'));
    await win.waitForFunction(() => document.querySelector('#previewImg').naturalWidth > 0);
    console.log('Sample end-to-end (ms)',Date.now()-renderStart);
    if(process.env.HWS_SCREENSHOT) {
      await win.evaluate(()=>{document.querySelector('.control-col').scrollTop=0;document.querySelector('#mdEditor').scrollTop=0;});
      await pause(400);
      await win.screenshot({path:process.env.HWS_SCREENSHOT});
    }
    const coverage = await win.evaluate(()=>window.smokeCoverage);
    assert.equal(coverage.config.plot_style, 'natural');
    assert.equal(coverage.diagrams,7);
    assert.equal(coverage.procedural_counts.block,1);
    assert.equal(coverage.procedural_counts.plot,4);
    assert.equal(coverage.icons,2);
    console.log('Built-in preview:', await win.textContent('#previewMeta'));
    await win.click('#btnNextPage');
    await win.waitForFunction(()=>document.querySelector('#previewImg').src.includes('page-02.png') && document.querySelector('#previewImg').naturalWidth>0);
    const repeat = await win.evaluate(async () => {
      const api = window.hwApi;
      const outcomes = [];
      const unsubscribe = api.onRenderEvent(evt => {
        if (['cancelled', 'error', 'done'].includes(evt.event)) outcomes.push(evt.event);
      });
      const submit = async opts => {
        const finished = new Promise(resolve => {
          const off = api.onRenderEvent(evt => {
            if (['cancelled', 'error', 'done'].includes(evt.event)) {
              off();
              resolve(evt);
            }
          });
        });
        const { jobDir } = await api.startRender({content:'重复预览',...opts});
        if (opts.cancel) await api.cancelRender();
        return { jobDir, result:await finished };
      };
      try {
        const a = await submit({});
        const b = await submit({});
        await submit({plotStyle:'invalid'});
        await submit({content:'取消测试\n'.repeat(100),cancel:true});
        const c = await submit({});
        return {outcomes, paths:[a,b,c].map(job=>job.result.pages?.[0])};
      } finally { unsubscribe(); }
    });
    assert.deepEqual(repeat.outcomes,['done','done','error','cancelled','done']);
    assert.equal(new Set(repeat.paths).size,3);
    const pages = repeat.paths.map(file=>require('node:fs').readFileSync(file));
    assert(pages[0].equals(pages[1]) && pages[0].equals(pages[2]));
    console.log('Repeated previews, error recovery, cancellation and restart OK');
    await assert.rejects(win.evaluate(()=>window.hwApi.startCapture({ip:'127.0.0.1',session:'round1'})),/冻结/);
    const meta=await win.evaluate(()=>window.hwApi.startCapture({ip:'127.0.0.1',port:18767,session:'smoke'}));
    const qrOK=await win.evaluate(async url=>{const img=new Image();img.src=url;await img.decode();return img.width>0},meta.qrDataUrl);
    assert(qrOK);
    const base=meta.link.split('/#')[0];
    const headers={Authorization:'Bearer '+meta.token};
    assert.equal((await fetch(base+'/api/state')).status,401);
    assert.equal((await fetch(base+'/api/state',{headers:{...headers,Origin:'http://example.org'}})).status,403);
    assert((await (await fetch(base)).text()).includes('id="sheet"'));
    assert((await fetch(base+'/mathjax.js')).ok);
    const state=await (await fetch(base+'/api/state',{headers})).json();
    assert.equal(state.summary.totalItems,657);
    const page=state.groups.find(g=>g.key==='han').pages[0];
    const samples=page.items.map(({id,label},i)=>({id,label,width:200,height:200,strokes:[{type:'pen',start:123,points:
      Array.from({length:12},(_,j)=>[30+j*6,30+i+Math.sin(j)*8,j*10,.5,0,0,0,null,null])}]}));
    const url=base+'/api/page/'+page.id;
    const put=(uid,rev,items)=>fetch(url,{headers,method:'PUT',body:JSON.stringify({uid,rev,body:{samples:items}})});
    assert.equal((await put('smoke-000001',0,[])).status,422);
    assert.equal((await put('smoke-000001',0,samples)).status,200);
    assert.equal((await put('smoke-000001',0,samples)).status,200);
    assert.equal((await put('smoke-000002',0,samples)).status,409);
    assert.equal((await win.evaluate(()=>window.hwApi.pollCapture())).summary.doneSamples,samples.length);
    await win.evaluate(()=>window.hwApi.stopCapture());
    const exported=await win.evaluate(()=>window.hwApi.exportCapture('smoke'));
    assert.equal(fs.readFileSync(exported.file,'utf8').trim().split('\n').length,samples.length);
    await win.evaluate(()=>window.hwApi.rotateCaptureKey('smoke'));
    const stats = await win.evaluate(async () => {
      await window.hwApi.startCapture({ip:'127.0.0.1',port:18767,session:'smoke'});
      try { return await window.hwApi.pollCapture(); }
      finally { await window.hwApi.stopCapture(); }
    });
    assert.equal(stats.summary?.totalItems, 657, stats.error);
    assert.equal(stats.summary.doneSamples,samples.length);
    console.log('Capture auth, validation, revisions, SQLite export and restart OK');
    console.log('Update UI:',await win.textContent('#updateStatus'));
    if (process.env.HWS_TEST_PYTHON) {
      const env=await win.evaluate(()=>window.hwApi.checkTrainEnv());
      assert(env.env.ready,JSON.stringify(env.env.candidates));
      const trained=await win.evaluate(async()=>{
        const result=new Promise(resolve=>window.hwApi.onTrainEvent(e=>{
          if(['done','error'].includes(e.event))resolve(e);
        }));
        await window.hwApi.startTraining({datasetId:'session_smoke',mode:'split_a',epochsA:1,profileName:'合成测试'});
        return result;
      });
      assert.equal(trained.event,'done',trained.fixPrompt||trained.message);
      await win.waitForFunction(()=>Array.from(document.querySelectorAll('#profileSelect option')).some(o=>o.textContent==='合成测试'));
      await win.waitForFunction(()=>document.querySelector('#trainPreviewGrid img')?.naturalWidth>0);
      const used=await win.evaluate(async()=>{
        const profile=(await window.hwApi.listProfiles()).find(p=>p.name==='合成测试');
        const result=new Promise(resolve=>window.hwApi.onRenderEvent(e=>{
          if(['done','error'].includes(e.event))resolve(e);
        }));
        await window.hwApi.startRender({profilePath:profile.filePath,content:'天地日月'});
        return result;
      });
      assert(used.coverage?.glyph_origins.cvae_a>0,JSON.stringify(used));
      assert.equal(used.coverage.inference_backend.split_a,'rust');
      console.log('Python training, preview, registration and personal rendering OK');
      console.log('Training process exit diagnostics:',await win.textContent('#trainLogPre').then(t=>t.split('\n').filter(l=>l.includes('退出状态'))));
    }
  } catch(err) {
    if(win) console.error(await win.evaluate(()=>[location.href,typeof window.hwApi,document.querySelector('#renderStatus')?.innerText,document.querySelector('#previewImg')?.src]).catch(()=>null));
    throw err;
  } finally {
    if (win) await win.evaluate(()=>window.hwApi.winClose()).catch(()=>{});
    if (browser) await browser.close().catch(()=>{});
    for(let i=0;i<20 && app.exitCode===null;i++) await pause(100);
    if(app.exitCode===null) app.kill();
    if (process.env.HWS_TEST_KEEP) console.log(test);
    else {
      await pause(1100); // WebView2 finishes closing its profile after the host exits.
      await fs.promises.rm(test,{recursive:true,force:true,maxRetries:12,retryDelay:200});
    }
  }
}
smoke().catch(err => { console.error(err); process.exitCode = 1; });
