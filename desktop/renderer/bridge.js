'use strict';
const {parseDocument} = require('../parse.cjs');
const {core, event, window:windows} = window.__TAURI__;
const win = windows.getCurrentWindow();
const call = (action, data=null) => core.invoke('desktop', {action, data})
  .catch(reason => { throw new Error(String(reason)); });

// A separate, laid-out document preserves SVG geometry without leaking MathJax styles.
let frame;
function layoutFrame() {
  if (!frame) frame = new Promise((resolve,reject)=>{
    const el = document.createElement('iframe');
    el.style.cssText = 'position:fixed;left:-2000px;top:0;width:1200px;height:800px;visibility:hidden;pointer-events:none';
    el.tabIndex = -1;
    el.src = 'mathjax_worker.html';
    el.onload = async () => {
      try {
        await el.contentWindow.__initMathJax('./mathjax.js');
        resolve(el.contentWindow);
      } catch (err) { reject(err); }
    };
    el.onerror = reject;
    document.body.appendChild(el);
  });
  return frame;
}

const listeners = {};
function subscribe(name) {
  const callbacks = new Set();
  listeners[name] = callbacks;
  event.listen(name, e=>publish(name,e.payload));
  return cb => { callbacks.add(cb); return ()=>callbacks.delete(cb); };
}
function publish(name,payload) {
  for (const cb of [...listeners[name]]) cb(payload);
}

let layout;
async function startRender(opts) {
  if (layout) throw Error('正在排版，请稍候。');
  const job = layout = {cancelled:false};
  try {
    publish('render-event',{event:'stage',message:'正在解析 Markdown 与 LaTeX 公式...'});
    const blocks = parseDocument(opts.content,opts.sourcePath,name=>({name}));
    for (const block of blocks) {
      if (block.type==='svg' && typeof block.payload==='object') {
        try { block.payload = await call('svg',{source:opts.sourcePath,name:block.payload.name}); }
        catch(err) { throw Error('第 '+block.line+' 行：'+err.message); }
      }
    }
    const worker = await layoutFrame();
    const parsed = await worker.__parseMarkdownToLayout(blocks);
    if (!job.cancelled) {
      layout = null;
      return await call('render',{...opts,layout:parsed});
    }
  } catch (err) {
    if (!job.cancelled) throw err;
  } finally {
    if (layout===job) layout = null;
  }
  publish('render-event',{event:'cancelled'});
  return {};
}

window.hwApi = {
  about:()=>call('about'), checkUpdates:()=>call('check'), probeUpdates:()=>call('probe'),
  installUpdate:line=>layout ? Promise.reject(Error('请先等待排版完成。')) : call('install',line), cancelUpdate:()=>call('cancelUpdate'),
  openReleases:()=>call('releases'), onUpdateProgress:subscribe('update-progress'),
  winMinimize:()=>win.minimize(), winClose:()=>win.close(),
  winToggleMaximize:async()=>{await win.toggleMaximize(); return win.isMaximized();},
  winIsMaximized:()=>win.isMaximized(),
  onWinMaximized:cb=>win.onResized(async()=>cb(await win.isMaximized())),
  listProfiles:()=>call('profiles'), importModelPack:()=>call('import'),
  copyPrompt:async()=>navigator.clipboard.writeText(await call('prompt')),
  pickMarkdown:()=>call('pickMarkdown'), pickSvg:()=>call('pickSvg'),
  readMarkdown:path=>call('read',path), exportFile:opts=>call('export',opts),
  openPath:path=>call('open',path), startRender,
  cancelRender:()=>layout ? (layout.cancelled=true) : call('cancelRender'),
  onRenderEvent:subscribe('render-event'),
  getCaptureInfo:()=>call('captureInfo'), startCapture:cfg=>call('captureStart',cfg),
  stopCapture:()=>call('captureStop'), pollCapture:()=>call('capturePoll'),
  rotateCaptureKey:id=>call('rotateKey',id), exportCapture:id=>call('exportCapture',id),
  onCaptureStopped:subscribe('capture-stopped'),
  checkTrainEnv:()=>call('trainEnv'), pickTrainPython:()=>call('pickPython'),
  setupTrainEnv:opts=>call('setup',opts), startTraining:opts=>call('train',opts),
  cancelTraining:()=>call('cancelTrain'), buildFixPrompt:msg=>call('fixPrompt',msg),
  onTrainEvent:subscribe('train-event')
};
