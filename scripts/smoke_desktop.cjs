// Test the built-in example and a loopback-only capture session.
const { _electron } = require('../renderer/node_modules/playwright-core');
const path = require('node:path');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
async function smoke() {
  const packaged = process.argv[2];
  const app = await _electron.launch({
    executablePath: packaged ? path.resolve(packaged) : require('../desktop/node_modules/electron'),
    cwd: root, args: packaged ? [] : [path.join(root, 'desktop')]
  });
  try {
    const win = await app.firstWindow();
    await win.click('[data-tab="about"]');
    await win.waitForFunction(version=>document.getElementById('aboutVersion').textContent.includes(version), require('../desktop/package.json').version);
    assert(await win.isVisible('#checkUpdate'));
    assert(!await win.isVisible('#installUpdate'));
    await win.click('[data-tab="generate"]');
    await win.locator('#profileSelect option[value="builtin_kaiti"]').waitFor({ state: 'attached' });
    await win.selectOption('#profileSelect', 'builtin_kaiti');
    // Intercept the application's clipboard write to avoid modifying the user's clipboard.
    await app.evaluate(({clipboard})=>{clipboard.writeText = text => {global.promptText = text;};});
    await win.click('#btnAiPrompt');
    await win.waitForFunction(()=>document.querySelector('#btnAiPrompt').textContent === '已复制');
    assert.match(await app.evaluate(()=>global.promptText),/HandWritingSimulator[\s\S]*```plot/);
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
    await win.click('#btnRender');
    await win.waitForFunction(() => !document.querySelector('#btnRender').disabled, null, {timeout:45000});
    assert(await win.isEnabled('#btnExportPdf'), await win.textContent('#renderStatus'));
    await win.waitForFunction(() => document.querySelector('#previewImg').naturalWidth > 0);
    const coverage = await win.evaluate(()=>window.smokeCoverage);
    assert.equal(coverage.config.plot_style, 'natural');
    assert.equal(coverage.diagrams,7);
    assert.equal(coverage.procedural_counts.block,1);
    assert.equal(coverage.procedural_counts.plot,4);
    assert.equal(coverage.icons,2);
    console.log('Built-in preview:', await win.textContent('#previewMeta'));
    const stats = await win.evaluate(async () => {
      await window.hwApi.startCapture({ip:'127.0.0.1',port:18767,session:'smoke'});
      try { return await window.hwApi.pollCapture(); }
      finally { await window.hwApi.stopCapture(); }
    });
    assert.equal(stats.summary?.totalItems, 657, stats.error);
    console.log('Loopback capture OK');
  } finally {
    await app.close();
  }
}
smoke().catch(err => { console.error(err); process.exitCode = 1; });
