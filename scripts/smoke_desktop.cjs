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
    await win.locator('#profileSelect option[value="builtin_kaiti"]').waitFor({ state: 'attached' });
    await win.selectOption('#profileSelect', 'builtin_kaiti');
    await win.click('#btnLoadSample');
    await win.click('#btnRender');
    await win.waitForFunction(() => !document.querySelector('#btnRender').disabled, null, {timeout:45000});
    assert(await win.isEnabled('#btnExportPdf'), await win.textContent('#renderStatus'));
    await win.waitForFunction(() => document.querySelector('#previewImg').naturalWidth > 0);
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
