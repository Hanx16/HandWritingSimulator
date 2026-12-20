'use strict';

const $ = id => document.getElementById(id);

// --- Custom frameless window controls ---
function syncMaxIcon(isMax) {
  if ($('iconMax')) $('iconMax').hidden = isMax;
  if ($('iconRestore')) $('iconRestore').hidden = !isMax;
}
$('btnWinMin')?.addEventListener('click', () => window.hwApi.winMinimize());
$('btnWinMax')?.addEventListener('click', async () => syncMaxIcon(await window.hwApi.winToggleMaximize()));
$('btnWinClose')?.addEventListener('click', () => window.hwApi.winClose());
window.hwApi.onWinMaximized(syncMaxIcon);
window.hwApi.winIsMaximized().then(syncMaxIcon);

const SAMPLE_MD = String.raw`数学随笔

1-1 长方形的周长是 $20$，长比宽多 $2$。设长和宽分别为 $x$ 和 $y$。

$\begin{cases}x+y=10\\x-y=2\end{cases}\implies x=6,\quad y=4$

所以面积为 $S=xy=24$。

1-2 等差数列的前 $n$ 项之和为 $S_n=\dfrac{n(a_1+a_n)}{2}$。

取 $a_k=k$，得到 $\sum_{k=1}^{n}k=\dfrac{n(n+1)}{2}$。`;

let profiles = [];
let currentSourcePath = null;
let currentSourceName = 'handwriting.md';
let currentJobDir = null;
let currentResult = null; // { pdf, zip, pages, coverage }
let currentPageIdx = 0;
let previewPages = [];
let capPollTimer = null;
let trainEnvInfo = null;
let trainRunning = false;
let trainLogLines = [];
let lastTrainedProfile = null;
let lastTrainedDir = null;

// --- Ink color & opacity state (HSV + Alpha) ---
const inkState = { h: 211, s: 100, v: 100, alpha: 100, hex: '#007AFF' };

function hsvToRgb(h, s, v) {
  const sf = s / 100, vf = v / 100;
  const c = vf * sf;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = vf - c;
  let r = 0, g = 0, b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  return [Math.round((r + m) * 255), Math.round((g + m) * 255), Math.round((b + m) * 255)];
}

function rgbToHsv(r, g, b) {
  const rf = r / 255, gf = g / 255, bf = b / 255;
  const max = Math.max(rf, gf, bf), min = Math.min(rf, gf, bf);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === rf) h = 60 * (((gf - bf) / d) % 6);
    else if (max === gf) h = 60 * ((bf - rf) / d + 2);
    else h = 60 * ((rf - gf) / d + 4);
  }
  if (h < 0) h += 360;
  const s = max === 0 ? 0 : (d / max) * 100;
  const v = max * 100;
  return { h, s, v };
}

function rgbToHex(r, g, b) {
  return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('').toUpperCase();
}

function hexToRgb(hex) {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  return [parseInt(clean.slice(0, 2), 16), parseInt(clean.slice(2, 4), 16), parseInt(clean.slice(4, 6), 16)];
}

function drawColorMap() {
  const canvas = $('colorMapCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  const w = canvas.width, h = canvas.height;
  // Horizontal rainbow Hue gradient
  const hueGrad = ctx.createLinearGradient(0, 0, w, 0);
  const stops = ['#ff0000', '#ffff00', '#00ff00', '#00ffff', '#0000ff', '#ff00ff', '#ff0000'];
  stops.forEach((col, i) => hueGrad.addColorStop(i / (stops.length - 1), col));
  ctx.fillStyle = hueGrad;
  ctx.fillRect(0, 0, w, h);

  // Vertical Saturation gradient (100% top -> 0% white bottom)
  const satGrad = ctx.createLinearGradient(0, 0, 0, h);
  satGrad.addColorStop(0, 'rgba(255,255,255,0)');
  satGrad.addColorStop(1, 'rgba(255,255,255,1)');
  ctx.fillStyle = satGrad;
  ctx.fillRect(0, 0, w, h);

  // Brightness (Value) dimming overlay so the 2D RGB map reflects current brightness live
  const dim = 1 - inkState.v / 100;
  if (dim > 0.001) {
    ctx.fillStyle = `rgba(0,0,0,${dim.toFixed(3)})`;
    ctx.fillRect(0, 0, w, h);
  }
}

function syncInkUi(redrawMap = true) {
  const [r, g, b] = hsvToRgb(inkState.h, inkState.s, inkState.v);
  inkState.hex = rgbToHex(r, g, b);
  const aFrac = (inkState.alpha / 100).toFixed(2);
  $('inkSwatchMini').style.background = `rgba(${r},${g},${b},${aFrac})`;
  $('inkReadoutText').textContent = `${inkState.hex} · ${Math.round(inkState.alpha)}%`;
  $('colorBrightSlider').value = String(Math.round(inkState.v));
  $('colorBrightVal').textContent = `${Math.round(inkState.v)}%`;
  $('colorAlphaSlider').value = String(Math.round(inkState.alpha));
  $('colorAlphaVal').textContent = `${Math.round(inkState.alpha)}%`;
  if (document.activeElement !== $('colorHexInput')) {
    $('colorHexInput').value = inkState.hex;
  }
  document.querySelectorAll('.ink-chip').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.hex.toUpperCase() === inkState.hex);
  });
  const cursor = $('colorCursor');
  if (cursor) {
    cursor.style.left = `${(inkState.h / 360) * 100}%`;
    cursor.style.top = `${(1 - inkState.s / 100) * 100}%`;
    cursor.style.background = inkState.hex;
  }
  if (redrawMap) drawColorMap();
}

function setInkFromHex(hex, alphaPct = null) {
  const rgb = hexToRgb(hex);
  if (!rgb) return;
  const hsv = rgbToHsv(rgb[0], rgb[1], rgb[2]);
  inkState.h = hsv.h;
  inkState.s = hsv.s;
  inkState.v = hsv.v;
  if (alphaPct != null) inkState.alpha = Math.max(10, Math.min(100, alphaPct));
  syncInkUi(true);
}

function switchTab(tabName) {
  document.querySelectorAll('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.tab === tabName));
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + tabName));
  if (tabName === 'capture') refreshCaptureInfo();
  if (tabName === 'train') refreshTrainEnv();
}

// --- About and updates ---
let portable = false;
window.hwApi.about().then(info=>{
  portable = info.packaged && info.arch==='x64';
  $('brandVersion').textContent = 'v'+info.version+' · 统一中心线';
  $('aboutVersion').textContent = 'v'+info.version+'  ·  Windows '+info.arch+'  ·  '+
    (info.packaged?'便携版':'源码版')+'  ·  MIT 许可';
  $('autoUpdateOption').hidden = !portable;
  $('autoUpdate').checked = localStorage.getItem('autoUpdate')!=='off';
  $('autoUpdate').onchange = ()=>localStorage.setItem('autoUpdate',$('autoUpdate').checked?'on':'off');
  if (portable && $('autoUpdate').checked) $('checkUpdate').click();
  else updateStatus('点击「检查更新」查询 GitHub 稳定版。');
});
$('openReleases').onclick = ()=>window.hwApi.openReleases();
const updateLine = $('updateLine');
function updateStatus(text,error=false) {
  $('updateStatus').textContent = text;
  $('updateStatus').classList.toggle('error',error);
}
async function updateTask(task) {
  const controls = [$('checkUpdate'),$('probeUpdate'),$('installUpdate'),updateLine];
  controls.forEach(el=>el.disabled=true);
  try { await task(); }
  catch (err) {
    const reason = err.message.split('Error: ').pop();
    updateStatus('操作未完成。'+reason+' 可检查网络、切换线路或打开 GitHub 发布页。',true);
  } finally {
    controls.forEach(el=>el.disabled=false);
    $('cancelUpdate').hidden = true;
  }
}
const probeHint = $('probeStatus').textContent;
$('checkUpdate').onclick = ()=>updateTask(async ()=>{
  $('releaseInfo').hidden = true;
  updateStatus('正在查询 GitHub 最新稳定版…');
  const {tag,notes,newer,asset} = await window.hwApi.checkUpdates();
  updateStatus((newer?'发现新版 '+tag:'当前已是最新版本或更高版本，稳定版为 '+tag)+
    (asset?' · '+(asset.size/1048576).toFixed(1)+' MiB':' · 官方文件或摘要不可用，已禁用安装。'));
  $('releaseNotes').textContent = notes || '此版本暂无更新说明。';
  $('releaseInfo').hidden = false;
  $('updateAsset').hidden = !asset;
  $('installUpdate').hidden = !newer || !portable;
  $('navUpdateDot').hidden = !newer;
  if (newer && !portable) $('updateStatus').textContent += ' · 源码版请使用 Git 更新。';
  $('probeStatus').textContent = probeHint;
  updateLine.replaceChildren(new Option('GitHub','GitHub'));
  $('updateHash').textContent = asset ? 'SHA-256  '+asset.sha : '';
});
$('probeUpdate').onclick = ()=>updateTask(async ()=>{
  $('probeStatus').textContent = '正在探测三条线路…';
  const results = await window.hwApi.probeUpdates();
  results.sort((a,b)=>(a.ms??Infinity)-(b.ms??Infinity));
  const labels = results.map(r=>r.line+' · '+(r.ms===null?'未连通':r.ms+' ms'));
  updateLine.replaceChildren(...results.map((r,i)=>{
    const option = new Option(labels[i],r.line);
    option.disabled = r.ms===null && r.line!=='GitHub';
    return option;
  }));
  $('probeStatus').textContent = labels.join('　')+'。可手动切换线路。';
});
$('installUpdate').onclick = ()=>updateTask(async ()=>{
  updateStatus('正在重新核实 GitHub 官方版本…');
  $('cancelUpdate').hidden = false;
  const restarting = await window.hwApi.installUpdate(updateLine.value);
  updateStatus(restarting?'正在重启更新…':'已取消安装。');
});
$('cancelUpdate').onclick = ()=>window.hwApi.cancelUpdate();
window.hwApi.onUpdateProgress(data=>{
  if (data.cached) updateStatus('已命中本地缓存且 SHA-256 校验通过，正在解压…');
  else updateStatus(data.unpacking?'SHA-256 校验通过，正在解压…':'正在从 '+updateLine.value+' 下载 · '+data.percent+'%');
});

// --- Tab navigation ---
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

function toFileUrl(absPath) {
  return 'file:///' + absPath.replace(/\\/g, '/').replace(/^\/+/, '') + '?t=' + Date.now();
}

function setRenderStatus(msg, cls = '') {
  const el = $('renderStatus');
  el.textContent = msg;
  el.className = 'status-box' + (cls ? ' ' + cls : '');
}

function setCapLog(msg, cls = '') {
  const el = $('capLogBox');
  el.textContent = msg;
  el.className = 'status-box' + (cls ? ' ' + cls : '');
}

// --- Generate page ---
async function initProfiles() {
  profiles = await window.hwApi.listProfiles();
  const sel = $('profileSelect');
  sel.replaceChildren();
  for (const p of profiles) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    sel.appendChild(opt);
  }
  applySelectedProfile();
}

function applySelectedProfile() {
  const p = profiles.find(x => x.id === $('profileSelect').value);
  if (!p) return;
  $('profileDesc').textContent = p.description || '';
  const d = p.defaults || {};
  if (d.pen_px != null) { $('penSlider').value = d.pen_px; $('penVal').textContent = Number(d.pen_px).toFixed(1); }
  if (d.han_gap != null) { $('gapSlider').value = d.han_gap; $('gapVal').textContent = Number(d.han_gap).toFixed(1); }
  if (d.jitter != null) { $('jitterSlider').value = d.jitter; $('jitterVal').textContent = Number(d.jitter).toFixed(2); }
  if (d.seed != null) $('seedInput').value = d.seed;
  if (d.paper) $('paperSelect').value = d.paper;
  if (typeof d.dot_period === 'boolean') $('dotPeriodChk').checked = d.dot_period;
  if (d.ink_color) setInkFromHex(d.ink_color, d.ink_alpha != null ? Math.round(Number(d.ink_alpha) * 100) : null);
}

$('btnImportModel').addEventListener('click', async () => {
  try {
    const res = await window.hwApi.importModelPack();
    if (!res) return;
    await initProfiles();
    const first = res.imported?.[0];
    if (first?.id) {
      $('profileSelect').value = first.id;
      applySelectedProfile();
    }
    const names = (res.imported || []).map(x => x.name).join('、');
    setRenderStatus(`已成功导入字体模型：${names}，可直接生成试写！`, 'ok');
  } catch (err) {
    setRenderStatus(`导入模型失败：${err.message || String(err)}`, 'err');
  }
});

// Ink preset chips & 2D RGB color map interaction
document.querySelectorAll('.ink-chip').forEach(btn => {
  btn.addEventListener('click', () => setInkFromHex(btn.dataset.hex));
});

$('btnToggleColorPanel').addEventListener('click', () => {
  const panel = $('colorPanel');
  const nextHidden = !panel.hidden;
  panel.hidden = nextHidden;
  $('btnToggleColorPanel').textContent = nextHidden ? 'RGB 调色板 ▾' : '收起调色板 ▴';
  if (!nextHidden) syncInkUi(true);
});

let pickingColor = false;
function pickColorAtEvent(e) {
  const rect = $('colorMapCanvas').getBoundingClientRect();
  const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
  const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
  inkState.h = nx * 360;
  inkState.s = (1 - ny) * 100;
  if (inkState.v < 5) inkState.v = 100; // lift out of pure black when picking a new hue
  syncInkUi(false);
}
$('colorMapCanvas').addEventListener('pointerdown', e => {
  pickingColor = true;
  $('colorMapCanvas').setPointerCapture(e.pointerId);
  pickColorAtEvent(e);
});
$('colorMapCanvas').addEventListener('pointermove', e => {
  if (pickingColor) pickColorAtEvent(e);
});
$('colorMapCanvas').addEventListener('pointerup', () => { pickingColor = false; });

$('colorBrightSlider').addEventListener('input', () => {
  inkState.v = Number($('colorBrightSlider').value);
  syncInkUi(true);
});
$('colorAlphaSlider').addEventListener('input', () => {
  inkState.alpha = Number($('colorAlphaSlider').value);
  syncInkUi(false);
});
$('colorHexInput').addEventListener('input', () => {
  const val = $('colorHexInput').value.trim();
  if (/^#?[0-9a-fA-F]{6}$/.test(val)) {
    setInkFromHex(val.startsWith('#') ? val : '#' + val);
  }
});

$('profileSelect').addEventListener('change', applySelectedProfile);
$('penSlider').addEventListener('input', () => { $('penVal').textContent = Number($('penSlider').value).toFixed(1); });
$('gapSlider').addEventListener('input', () => { $('gapVal').textContent = Number($('gapSlider').value).toFixed(1); });
$('jitterSlider').addEventListener('input', () => { $('jitterVal').textContent = Number($('jitterSlider').value).toFixed(2); });
$('btnRandSeed').addEventListener('click', () => { $('seedInput').value = Math.floor(Math.random() * 900000) + 100; });

const plotSample = [
  '```plot', 'xlabel: t', 'ylabel: $x(t)$',
  'points: (-1,0) (0,2) (1,1) (2,1) (3,0)', '```',
].join('\n');
const functionSample = [
  '```plot', 'ylabel: $x(t)$', 'fn: exp(-0.5*t)*sin(2*pi*t), 0, 4', '```',
].join('\n');
const blockSample = [
  '```block', 'input: R(s)', 'series: G(s)', 'feedback: - H(s)', 'output: Y(s)', '```',
].join('\n');
const circuitSample = [
  '```circuit', 'R1 in out 10k right', 'C1 out GND 100n down',
  'input in label="V_i"', 'output out label="V_o"', '```',
].join('\n');

function insertBlock(block) {
  const editor = $('mdEditor');
  const pos = editor.selectionEnd;
  const prefix = pos && editor.value[pos-1] !== '\n' ? '\n' : '';
  editor.setRangeText(prefix + block + '\n',pos,pos,'end');
  editor.focus();
}
function insertSvg(text) {
  insertBlock('```svg\n' + text.trim() + '\n```');
}
$('btnCircuit').addEventListener('click', () => insertBlock(circuitSample));
$('btnBlock').addEventListener('click', () => insertBlock(blockSample));
$('btnPlot').addEventListener('click', () => insertBlock(plotSample));
$('btnFunction').addEventListener('click', () => insertBlock(functionSample));
$('btnSvg').addEventListener('click', async () => {
  try {
    const text = await window.hwApi.pickSvg();
    if (text) insertSvg(text);
  } catch (err) { setRenderStatus(err.message,'err'); }
});
$('btnAiPrompt').addEventListener('click', async () => {
  try {
    await window.hwApi.copyPrompt();
    $('btnAiPrompt').textContent = '已复制';
    setTimeout(() => { $('btnAiPrompt').textContent = '复制 AI 提示词'; },1800);
  } catch (err) { setRenderStatus(err.message,'err'); }
});

$('btnLoadSample').addEventListener('click', () => {
  currentSourcePath = null;
  currentSourceName = 'sample_demo.md';
  $('mdFileLabel').textContent = '已载入示例（公式、电路、框图、波形与 SVG）';
  $('mdEditor').value = [
    SAMPLE_MD, '1-3 :icon[lightbulb] 一阶低通滤波器', circuitSample,
    ':icon[check] 传递函数 $H(s)=\\dfrac{1}{1+sR_1C_1}$。', '阶跃响应',
    '```svg', '<svg viewBox="0 0 360 130" fill="none" stroke="black">',
    '  <path d="M10 0 V110 H320 M312 105 L320 110 L312 115 M5 8 L10 0 L15 8"/>',
    '  <path d="M10 110 C50 28 116 14 300 14"/>',
    '  <text x="120" y="60">$1-e^{-t/\\tau}$</text><text x="332" y="114">t</text>',
    '</svg>', '```',
    '1-4 分段线性信号', plotSample,
    '1-5 阻尼振荡', functionSample,
    '1-6 负反馈系统', blockSample,
    '1-7 分段信号', '```plot', 'ylabel: $f(t)$',
    'fn: t+1, [-1, 0)', 'fn: t, [0, 1]', '```',
    '1-8 冲激信号', '```plot', 'ylabel: $x(t)$',
    'impulse: (-2,2) (0,-1) (1,1)', '```',
  ].join('\n');
});

$('btnPickMd').addEventListener('click', async () => {
  const res = await window.hwApi.pickMarkdown();
  if (!res) return;
  currentSourcePath = res.filePath;
  currentSourceName = res.name;
  $('mdFileLabel').textContent = `已导入：${res.name}`;
  $('mdEditor').value = res.content;
});

// Drag & drop Markdown files
const dropZone = $('dropZone');
dropZone.addEventListener('dragover', e => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', async e => {
  e.preventDefault();
  dropZone.classList.remove('dragover');
  const file = e.dataTransfer?.files?.[0];
  if (!file) return;
  if (/\.svg$/i.test(file.name)) {
    if (file.size > 1048576) return setRenderStatus('SVG 文件需小于 1 MiB','err');
    insertSvg(await file.text());
    return;
  }
  const text = await file.text();
  currentSourcePath = window.hwApi.filePath(file) || null;
  currentSourceName = file.name || 'dropped.md';
  $('mdFileLabel').textContent = `已拖入：${currentSourceName}`;
  $('mdEditor').value = text;
});

function setExportEnabled(enabled) {
  $('btnExportPdf').disabled = !enabled;
  $('btnExportZip').disabled = !enabled;
  $('btnExportPng').disabled = !enabled;
  $('btnOpenJobDir').disabled = !currentJobDir;
}

function showPreviewPage(index) {
  if (!previewPages.length) {
    $('emptyPreview').hidden = false;
    $('previewImg').hidden = true;
    $('pageIndicator').textContent = '0 / 0';
    $('btnPrevPage').disabled = true;
    $('btnNextPage').disabled = true;
    return;
  }
  currentPageIdx = Math.max(0, Math.min(previewPages.length - 1, index));
  $('emptyPreview').hidden = true;
  $('previewImg').hidden = false;
  $('previewImg').src = toFileUrl(previewPages[currentPageIdx]);
  $('pageIndicator').textContent = `${currentPageIdx + 1} / ${previewPages.length}`;
  $('btnPrevPage').disabled = currentPageIdx === 0;
  $('btnNextPage').disabled = currentPageIdx === previewPages.length - 1;
  [...$('thumbStrip').children].forEach((el, i) => el.classList.toggle('active', i === currentPageIdx));
}

function appendThumb(pagePath, index) {
  const btn = document.createElement('button');
  btn.className = 'thumb-btn';
  const img = document.createElement('img');
  img.src = toFileUrl(pagePath);
  const label = document.createElement('span');
  label.textContent = `第 ${index} 页`;
  btn.append(img, label);
  btn.addEventListener('click', () => showPreviewPage(index - 1));
  $('thumbStrip').appendChild(btn);
}

$('btnPrevPage').addEventListener('click', () => showPreviewPage(currentPageIdx - 1));
$('btnNextPage').addEventListener('click', () => showPreviewPage(currentPageIdx + 1));

$('btnRender').addEventListener('click', async () => {
  const content = $('mdEditor').value;
  if (!content.trim()) {
    setRenderStatus('请先导入或输入 Markdown 内容。', 'err');
    return;
  }
  const prof = profiles.find(x => x.id === $('profileSelect').value);
  previewPages = [];
  currentResult = null;
  $('thumbStrip').replaceChildren();
  showPreviewPage(0);
  setExportEnabled(false);
  $('btnRender').disabled = true;
  $('btnCancelRender').hidden = false;
  setRenderStatus('正在启动渲染管线...');
  $('previewMeta').textContent = '渲染进行中...';

  try {
    const res = await window.hwApi.startRender({
      content,
      sourcePath: currentSourcePath,
      sourceName: currentSourceName,
      profilePath: prof ? prof.filePath : null,
      penPx: Number($('penSlider').value),
      hanGap: Number($('gapSlider').value),
      jitter: Number($('jitterSlider').value),
      plotStyle: $('plotStyle').value,
      dotPeriod: $('dotPeriodChk').checked,
      paper: $('paperSelect').value,
      inkColor: inkState.hex,
      inkAlpha: Number((inkState.alpha / 100).toFixed(2)),
      seed: Number($('seedInput').value || 810),
    });
    currentJobDir = res.jobDir;
  } catch (err) {
    $('btnRender').disabled = false;
    $('btnCancelRender').hidden = true;
    setRenderStatus(err.message || String(err), 'err');
  }
});

$('btnCancelRender').addEventListener('click', async () => {
  await window.hwApi.cancelRender();
});

window.hwApi.onRenderEvent(evt => {
  if (evt.event === 'stage') {
    setRenderStatus(evt.message);
  } else if (evt.event === 'layout_done') {
    setRenderStatus(`排版完成（${evt.formulas} 个公式 / ${evt.diagrams || 0} 张图 / ${evt.icons || 0} 个图标），正在逐页绘制中心线...`);
  } else if (evt.event === 'page') {
    previewPages.push(evt.path);
    appendThumb(evt.path, evt.index);
    if (previewPages.length === 1) showPreviewPage(0);
    else $('pageIndicator').textContent = `${currentPageIdx + 1} / ${previewPages.length}`;
    $('btnNextPage').disabled = currentPageIdx >= previewPages.length - 1;
    setRenderStatus(`已完成第 ${evt.index} 页渲染...`);
  } else if (evt.event === 'done') {
    currentResult = evt;
    $('btnRender').disabled = false;
    $('btnCancelRender').hidden = true;
    setExportEnabled(true);
    const cov = evt.coverage || {};
    const unseenCount = Object.values(cov.unseen_han_generated || {}).reduce((a, b) => a + b, 0);
    $('previewMeta').textContent = `共 ${cov.pages} 页 · ${cov.rows} 行 · 跳格 ${cov.skipped_grid_rows} · 用时 ${cov.elapsed_s}s` +
      (unseenCount ? ` · 未见字补全 ${unseenCount} 次` : '');
    setRenderStatus(`生成完成！共 ${cov.pages} 页，用时 ${cov.elapsed_s} 秒，可点击右上角导出 PDF 或图片 ZIP。`, 'ok');
    $('sidebarStatus').textContent = `最近生成：${cov.pages} 页 (${cov.elapsed_s}s)`;
  } else if (evt.event === 'cancelled') {
    $('btnRender').disabled = false;
    $('btnCancelRender').hidden = true;
    setRenderStatus('渲染任务已取消。');
  } else if (evt.event === 'error') {
    $('btnRender').disabled = false;
    $('btnCancelRender').hidden = true;
    setRenderStatus(`渲染失败：${evt.message}`, 'err');
  }
});

$('btnExportPdf').addEventListener('click', async () => {
  if (!currentResult?.pdf) return;
  const base = currentSourceName.replace(/\.[^.]+$/, '');
  const saved = await window.hwApi.exportFile({ sourcePath: currentResult.pdf, defaultName: `${base}.pdf`, kind: 'pdf' });
  if (saved) setRenderStatus(`PDF 已导出至：${saved}`, 'ok');
});

$('btnExportZip').addEventListener('click', async () => {
  if (!currentResult?.zip) return;
  const base = currentSourceName.replace(/\.[^.]+$/, '');
  const saved = await window.hwApi.exportFile({ sourcePath: currentResult.zip, defaultName: `${base}-png.zip`, kind: 'zip' });
  if (saved) setRenderStatus(`多页图片 ZIP 已导出至：${saved}`, 'ok');
});

$('btnExportPng').addEventListener('click', async () => {
  if (!previewPages.length) return;
  const base = currentSourceName.replace(/\.[^.]+$/, '');
  const saved = await window.hwApi.exportFile({
    sourcePath: previewPages[currentPageIdx],
    defaultName: `${base}-page-${String(currentPageIdx + 1).padStart(2, '0')}.png`,
    kind: 'png',
  });
  if (saved) setRenderStatus(`第 ${currentPageIdx + 1} 页 PNG 已导出至：${saved}`, 'ok');
});

$('btnOpenJobDir').addEventListener('click', () => {
  if (currentJobDir) window.hwApi.openPath(currentJobDir);
});

// --- Capture page ---
$('capPenWidth').addEventListener('input', () => { $('capPenWidthVal').textContent = Number($('capPenWidth').value).toFixed(2); });
$('capPalmCooldown').addEventListener('input', () => { $('capPalmVal').textContent = $('capPalmCooldown').value; });

function getSelectedSession() {
  const typed = $('capNewSession').value.trim();
  if (typed) return typed;
  return $('capSessionSelect').value || 'default';
}

function renderCaptureState(running, meta) {
  $('capMasterSwitch').checked = running;
  $('navCaptureDot').hidden = !running;
  const pill = $('capStatePill');
  pill.className = 'status-pill ' + (running ? 'on' : 'off');
  pill.textContent = running ? `采集服务运行中 (${meta.ip}:${meta.port})` : '采集服务未启动';
  $('capStateDesc').textContent = running
    ? `当前会话目录：${meta.sessionDir} · 平板扫码或打开下方链接即可书写，关闭开关前请确认平板显示「已保存」。`
    : '打开右侧开关后将自动生成配对二维码，使用平板浏览器扫码即可开始书写采集。';

  $('qrPlaceholder').hidden = running;
  $('qrImg').hidden = !running;
  $('linkArea').hidden = !running;
  $('adbTip').hidden = !running;

  if (running && meta) {
    $('qrImg').src = meta.qrDataUrl;
    $('capLinkInput').value = meta.link;
    $('adbCmd').textContent = `adb reverse tcp:${meta.port} tcp:${meta.port}`;
    $('adbLinkCode').textContent = meta.adbLink;
    $('sidebarStatus').textContent = `采集运行中 :${meta.port}`;
    startCapPolling();
  } else {
    stopCapPolling();
    $('sidebarStatus').textContent = '本地引擎就绪';
  }
}

async function refreshCaptureInfo() {
  const info = await window.hwApi.getCaptureInfo();
  const ifSel = $('capIface');
  const prevIp = ifSel.value;
  ifSel.replaceChildren();
  for (const item of info.interfaces) {
    const opt = document.createElement('option');
    opt.value = item.address;
    opt.textContent = `${item.name} · ${item.address}`;
    ifSel.appendChild(opt);
  }
  if (prevIp && info.interfaces.some(x => x.address === prevIp)) ifSel.value = prevIp;

  const sSel = $('capSessionSelect');
  const prevSess = sSel.value;
  sSel.replaceChildren();
  for (const s of info.sessions) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.label;
    opt.disabled = s.frozen;
    sSel.appendChild(opt);
  }
  if (prevSess && info.sessions.some(x => x.id === prevSess && !x.frozen)) sSel.value = prevSess;

  renderCaptureState(info.running, info.meta);
}

function startCapPolling() {
  stopCapPolling();
  const tick = async () => {
    const st = await window.hwApi.pollCapture();
    if (!st.running) {
      renderCaptureState(false, null);
      return;
    }
    if (st.summary) {
      $('statSamples').textContent = `${st.summary.doneSamples} / ${st.summary.totalItems}`;
      $('statStrokes').textContent = String(st.summary.totalStrokes);
      $('statPoints').textContent = String(st.summary.totalPoints);
      const dev = st.summary.lastDevice;
      $('statDevice').textContent = dev ? (dev.vendorHint || `v${dev.inputVersion || 2} 已连接`) : '等待落笔';
    }
  };
  tick();
  capPollTimer = setInterval(tick, 2200);
}

function stopCapPolling() {
  if (capPollTimer) {
    clearInterval(capPollTimer);
    capPollTimer = null;
  }
}

$('capMasterSwitch').addEventListener('change', async () => {
  const wantOn = $('capMasterSwitch').checked;
  $('capMasterSwitch').disabled = true;
  try {
    if (wantOn) {
      setCapLog('正在启动局域网采集服务...');
      const meta = await window.hwApi.startCapture({
        ip: $('capIface').value,
        port: Number($('capPort').value || 8765),
        session: getSelectedSession(),
        taskFilter: $('capTaskFilter').value,
        inputMode: $('capInputMode').value,
        penWidth: Number($('capPenWidth').value),
        palmCooldownMs: Number($('capPalmCooldown').value),
      });
      renderCaptureState(true, meta);
      setCapLog(`服务已启动：${meta.link}`, 'ok');
    } else {
      await window.hwApi.stopCapture();
      renderCaptureState(false, null);
      setCapLog('采集服务已安全关闭，SQLite WAL 已落盘。');
    }
  } catch (err) {
    $('capMasterSwitch').checked = !wantOn;
    setCapLog(`操作失败：${err.message || String(err)}`, 'err');
  } finally {
    $('capMasterSwitch').disabled = false;
  }
});

window.hwApi.onCaptureStopped(({ error }) => {
  renderCaptureState(false, null);
  if (error) setCapLog(`采集服务意外退出：${error}`, 'err');
});

$('btnRefreshCap').addEventListener('click', () => {
  refreshCaptureInfo();
  setCapLog('已刷新网卡与会话列表。');
});

$('btnCopyLink').addEventListener('click', async () => {
  const val = $('capLinkInput').value;
  if (!val) return;
  await navigator.clipboard.writeText(val);
  setCapLog('已复制配对链接到剪贴板。', 'ok');
});

$('btnRotateKey').addEventListener('click', async () => {
  try {
    await window.hwApi.rotateCaptureKey(getSelectedSession());
    setCapLog('已清除旧配对密钥，下次开启服务将生成全新二维码与令牌。', 'ok');
  } catch (err) {
    setCapLog(err.message || String(err), 'err');
  }
});

$('btnExportCapture').addEventListener('click', async () => {
  try {
    const res = await window.hwApi.exportCapture(getSelectedSession());
    setCapLog(`导出完成：${res.output}`, 'ok');
  } catch (err) {
    setCapLog(`导出失败：${err.message || String(err)}`, 'err');
  }
});

// --- Training page ---
function setTrainStatus(msg, cls = '') {
  const el = $('trainStatusBox');
  el.textContent = msg;
  el.className = 'status-box' + (cls ? ' ' + cls : '');
}

function appendTrainLogLine(line) {
  if (!line) return;
  trainLogLines.push(line);
  if (trainLogLines.length > 350) trainLogLines.splice(0, trainLogLines.length - 350);
  const pre = $('trainLogPre');
  pre.textContent = trainLogLines.join('\n');
  pre.scrollTop = pre.scrollHeight;
}

function setTrainBusy(busy, stageText = '') {
  trainRunning = busy;
  $('navTrainDot').hidden = !busy;
  $('btnStartTrain').disabled = busy || !trainEnvInfo?.ready;
  $('btnSetupTrainEnv').disabled = busy;
  $('btnPickTrainPy').disabled = busy;
  $('btnTrainRecheck').disabled = busy;
  $('btnCancelTrain').hidden = !busy;
  if (stageText) $('trainStageText').textContent = stageText;
}

function setTrainProgress(pct, indeterminate = false, metricsText = '') {
  const fill = $('trainProgressFill');
  fill.classList.toggle('indeterminate', Boolean(indeterminate));
  if (!indeterminate) fill.style.width = `${Math.max(0, Math.min(100, pct))}%`;
  $('trainMetricsBadge').textContent = metricsText || (indeterminate ? '处理中...' : `${Math.round(pct)}%`);
}

function showFixPrompt(promptText) {
  $('fixPromptText').value = promptText || '';
  $('fixPromptPanel').hidden = false;
  $('fixPromptPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function renderTrainEnv(env, datasets) {
  trainEnvInfo = env;
  const pill = $('trainEnvPill');
  const desc = $('trainEnvDesc');
  const setupBtn = $('btnSetupTrainEnv');

  if (env.ready && env.active) {
    const a = env.active;
    pill.className = 'status-pill on';
    pill.textContent = a.cuda ? `训练环境就绪 · GPU 加速 (${a.gpu})` : '训练环境就绪 · CPU 模式';
    desc.textContent = `${a.tag} · Python ${a.py_ver} · PyTorch ${a.torch} · 路径：${a.path}`;
    setupBtn.textContent = '重建 / 更新独立环境';
    setupBtn.className = 'btn secondary';
  } else {
    pill.className = 'status-pill warn';
    pill.textContent = '尚未检测到 PyTorch 训练环境';
    const gpuHint = env.hasNvidiaGpu ? `检测到显卡：${env.nvidiaSmi}` : '未检测到 NVIDIA 显卡（将安装 CPU 版 PyTorch）';
    const toolHint = env.uvPath ? '已检测到 uv（可高速自动创建环境）' : (env.sysPython ? `已检测到系统 Python（${env.sysPython}）` : '未检测到系统 Python 或 uv，可一键生成 AI 修复提示词');
    desc.textContent = `${gpuHint} · ${toolHint}`;
    setupBtn.textContent = '一键准备训练环境';
    setupBtn.className = 'btn primary';
  }

  if (datasets) {
    const sel = $('trainDatasetSelect');
    const prev = sel.value;
    sel.replaceChildren();
    if (!datasets.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '暂无训练素材（请先在「素材采集」页采集样本）';
      sel.appendChild(opt);
    } else {
      for (const d of datasets) {
        const opt = document.createElement('option');
        opt.value = d.id;
        opt.textContent = d.label;
        sel.appendChild(opt);
      }
      if (prev && datasets.some(x => x.id === prev)) sel.value = prev;
    }
  }

  $('btnStartTrain').disabled = trainRunning || !env.ready || !$('trainDatasetSelect').value;
}

async function refreshTrainEnv() {
  try {
    const res = await window.hwApi.checkTrainEnv();
    renderTrainEnv(res.env, res.datasets);
  } catch (err) {
    setTrainStatus(`环境检测失败：${err.message || String(err)}`, 'err');
  }
}

$('btnTrainRecheck').addEventListener('click', async () => {
  setTrainStatus('正在重新检测本机 Python 与 PyTorch 环境...');
  await refreshTrainEnv();
  setTrainStatus(trainEnvInfo?.ready ? '环境检测完成，已就绪。' : '尚未检测到可用 PyTorch，可点击「一键准备训练环境」或「指定已有 Python」。', trainEnvInfo?.ready ? 'ok' : '');
});

$('btnRefreshDatasets').addEventListener('click', async () => {
  await refreshTrainEnv();
  setTrainStatus('已刷新可用训练素材列表。');
});

$('btnPickTrainPy').addEventListener('click', async () => {
  try {
    const res = await window.hwApi.pickTrainPython();
    if (!res) return;
    renderTrainEnv(res.env, null);
    setTrainStatus(`已绑定训练解释器：${res.picked}`, 'ok');
  } catch (err) {
    const msg = err.message || String(err);
    setTrainStatus(msg, 'err');
    const prompt = await window.hwApi.buildFixPrompt(msg);
    showFixPrompt(prompt);
  }
});

$('btnSetupTrainEnv').addEventListener('click', async () => {
  trainLogLines = [];
  $('trainLogPre').textContent = '正在启动后台环境安装任务...';
  $('fixPromptPanel').hidden = true;
  setTrainBusy(true, '正在后台自动创建虚拟环境并安装 PyTorch...');
  setTrainProgress(0, true, '安装中...');
  setTrainStatus('正在后台自动创建独立虚拟环境（首次下载 PyTorch 可能需要数分钟），请耐心等待...');
  try {
    await window.hwApi.setupTrainEnv({ accel: $('trainAccelSelect').value });
  } catch (err) {
    const msg = err.message || String(err);
    setTrainBusy(false, '环境准备未启动');
    setTrainProgress(0, false, '失败');
    setTrainStatus(msg, 'err');
    const prompt = await window.hwApi.buildFixPrompt(msg);
    showFixPrompt(prompt);
  }
});

$('btnStartTrain').addEventListener('click', async () => {
  const dsId = $('trainDatasetSelect').value;
  if (!dsId) {
    setTrainStatus('请先选择训练素材来源。', 'err');
    return;
  }
  trainLogLines = [];
  $('trainLogPre').textContent = '正在启动模型训练管线...';
  $('fixPromptPanel').hidden = true;
  $('trainPreviewWrap').hidden = true;
  $('trainPreviewGrid').replaceChildren();
  lastTrainedProfile = null;
  lastTrainedDir = null;

  setTrainBusy(true, '正在初始化训练任务...');
  setTrainProgress(2, false, '初始化');
  setTrainStatus('训练已启动，可在右侧实时查看损失曲线指标与日志。');
  $('sidebarStatus').textContent = '模型训练中...';

  try {
    await window.hwApi.startTraining({
      datasetId: dsId,
      profileName: $('trainProfileName').value.trim(),
      mode: $('trainModeSelect').value,
      epochsA: Math.max(1, Number($('trainEpochsA').value || 220)),
      epochsB: Math.max(1, Number($('trainEpochsB').value || 180)),
      useLegacy: $('trainUseLegacy').checked,
    });
  } catch (err) {
    const msg = err.message || String(err);
    setTrainBusy(false, '训练启动失败');
    setTrainProgress(0, false, '失败');
    setTrainStatus(msg, 'err');
    const prompt = await window.hwApi.buildFixPrompt(msg);
    showFixPrompt(prompt);
  }
});

$('btnCancelTrain').addEventListener('click', async () => {
  await window.hwApi.cancelTraining();
});

$('btnGenFixPrompt').addEventListener('click', async () => {
  const prompt = await window.hwApi.buildFixPrompt('');
  showFixPrompt(prompt);
});

$('btnCopyFixPrompt').addEventListener('click', async () => {
  const text = $('fixPromptText').value;
  if (!text) return;
  await navigator.clipboard.writeText(text);
  setTrainStatus('已复制 AI 修复提示词到剪贴板，直接粘贴给本地 AI Harness 即可。', 'ok');
});

$('btnCloseFixPrompt').addEventListener('click', () => {
  $('fixPromptPanel').hidden = true;
});

$('btnCopyTrainLogs').addEventListener('click', async () => {
  if (!trainLogLines.length) return;
  await navigator.clipboard.writeText(trainLogLines.join('\n'));
  setTrainStatus('已复制训练日志到剪贴板。', 'ok');
});

$('btnClearTrainLogs').addEventListener('click', () => {
  trainLogLines = [];
  $('trainLogPre').textContent = '日志已清空。';
});

$('btnUseTrainedProfile').addEventListener('click', async () => {
  await initProfiles();
  if (lastTrainedProfile?.id) {
    $('profileSelect').value = lastTrainedProfile.id;
    applySelectedProfile();
  }
  switchTab('generate');
  setRenderStatus(`已切换至新训练模型「${lastTrainedProfile?.name || ''}」，点击开始生成即可试写。`, 'ok');
});

$('btnOpenTrainedDir').addEventListener('click', () => {
  if (lastTrainedDir) window.hwApi.openPath(lastTrainedDir);
});

window.hwApi.onTrainEvent(async evt => {
  if (evt.event === 'stage') {
    $('trainStageText').textContent = evt.message || evt.stage;
    appendTrainLogLine(`[阶段] ${evt.message || evt.stage}`);
  } else if (evt.event === 'log') {
    appendTrainLogLine(evt.message);
  } else if (evt.event === 'epoch') {
    const mode = $('trainModeSelect').value;
    let pct = (evt.epoch / Math.max(1, evt.total)) * 100;
    if (mode === 'both') {
      pct = evt.stage === 'split_a' ? pct * 0.5 : 50 + pct * 0.5;
    }
    const stageName = evt.stage === 'split_a' ? 'Split A 同字变化' : 'Split B 未见汉字';
    $('trainStageText').textContent = `${stageName} · 第 ${evt.epoch}/${evt.total} 轮`;
    setTrainProgress(pct, false, `loss ${evt.loss} · chamfer ${evt.chamfer} · 预计剩 ${evt.eta_s}s`);
    appendTrainLogLine(`[${stageName}] ep ${evt.epoch}/${evt.total} | loss=${evt.loss} chamfer=${evt.chamfer} raster=${evt.raster} | ETA ${evt.eta_s}s`);
  } else if (evt.event === 'env_ready') {
    setTrainBusy(false, '训练环境已准备就绪');
    setTrainProgress(100, false, '环境就绪');
    renderTrainEnv(evt.env, null);
    setTrainStatus('虚拟环境与 PyTorch 安装完成！现在可以直接点击「开始训练模型」。', 'ok');
    appendTrainLogLine('[完成] 训练环境准备成功。');
  } else if (evt.event === 'done') {
    setTrainBusy(false, `训练完成（总耗时 ${evt.elapsed_s}s）`);
    setTrainProgress(100, false, '100% 完成');
    lastTrainedProfile = evt.profile || null;
    if (evt.previews?.length) {
      const firstPath = evt.previews[0].path;
      lastTrainedDir = firstPath.replace(/[\\/][^\\/]+$/, '');
      const grid = $('trainPreviewGrid');
      grid.replaceChildren();
      for (const pv of evt.previews) {
        const box = document.createElement('div');
        box.className = 'train-preview-item';
        const title = document.createElement('div');
        title.className = 'train-preview-title';
        title.textContent = pv.title;
        const img = document.createElement('img');
        img.src = toFileUrl(pv.path);
        img.alt = pv.title;
        box.append(title, img);
        grid.appendChild(box);
      }
      $('trainPreviewWrap').hidden = false;
    }
    await initProfiles();
    setTrainStatus(`模型「${evt.profile?.name || ''}」训练完成并已自动注册至生成页！`, 'ok');
    $('sidebarStatus').textContent = `训练完成 (${evt.elapsed_s}s)`;
    appendTrainLogLine(`[完成] 模型已导出并注册：${evt.profile_path}`);
  } else if (evt.event === 'cancelled') {
    setTrainBusy(false, '任务已中止');
    setTrainProgress(0, false, '已取消');
    setTrainStatus('后台任务已中止。');
    $('sidebarStatus').textContent = '本地引擎就绪';
    appendTrainLogLine('[中止] 用户取消了任务。');
  } else if (evt.event === 'error') {
    setTrainBusy(false, '任务失败');
    setTrainProgress(0, false, '出错');
    setTrainStatus(evt.message || '后台任务执行失败。', 'err');
    $('sidebarStatus').textContent = '训练任务异常';
    appendTrainLogLine(`[错误] ${evt.message || '未知错误'}`);
    if (evt.fixPrompt) showFixPrompt(evt.fixPrompt);
  }
});

// Boot
syncInkUi(true);
initProfiles();
refreshCaptureInfo();
refreshTrainEnv();
