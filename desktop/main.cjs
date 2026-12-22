const { parseDocument } = require('./markdown.cjs');
const { app, clipboard, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { pathToFileURL } = require('node:url');
const { spawn, execFileSync } = require('node:child_process');
const QRCode = require('qrcode');

// Unified path resolver: seamlessly supports both dev mode and packaged portable Release.
const IS_PACKAGED = app.isPackaged;
const SINGLE_INSTANCE_OK = !IS_PACKAGED || process.env.HWS_ALLOW_MULTI === '1' || app.requestSingleInstanceLock();
if (!SINGLE_INSTANCE_OK) {
  app.quit();
} else if (IS_PACKAGED) {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}
const RES_ROOT = IS_PACKAGED ? process.resourcesPath : path.resolve(__dirname, '..');

function resolvePortableUserRoot() {
  if (!IS_PACKAGED) return RES_ROOT;
  // Prefer a portable `userdata/` folder right next to HandWritingSimulator.exe
  const exeDir = path.dirname(app.getPath('exe'));
  const portableDir = path.join(exeDir, 'userdata');
  try {
    fs.mkdirSync(portableDir, { recursive: true });
    const probe = path.join(portableDir, '.write_probe');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return portableDir;
  } catch {
    return app.getPath('userData');
  }
}

const USER_ROOT = resolvePortableUserRoot();
const ENGINE_EXE = IS_PACKAGED
  ? path.join(RES_ROOT, 'engine', 'render_v2', 'render_v2.exe')
  : path.join(RES_ROOT, 'desktop', 'build_engine', 'render_v2', 'render_v2.exe');
const VENV_PY = path.join(RES_ROOT, '.venv', 'Scripts', 'python.exe');
const RENDER_SCRIPT = path.join(RES_ROOT, 'renderer', 'render_v2.py');
const CAPTURE_SERVER = path.join(RES_ROOT, 'capture', 'server.cjs');
const MATHJAX_JS = IS_PACKAGED
  ? path.join(RES_ROOT, 'mathjax', 'tex-svg-full.js')
  : path.join(RES_ROOT, 'renderer', 'node_modules', 'mathjax', 'es5', 'tex-svg-full.js');
const CAPTURE_DATA_ROOT = IS_PACKAGED
  ? path.join(USER_ROOT, 'capture_data')
  : path.join(RES_ROOT, 'capture', 'data');
const PROFILES_DIR = path.join(RES_ROOT, 'models', IS_PACKAGED ? 'profiles' : 'release_profiles');
const USER_PROFILES_DIR = IS_PACKAGED
  ? path.join(USER_ROOT, 'profiles')
  : path.join(RES_ROOT, 'output', 'desktop_training', 'profiles');
const TRAIN_OUT_ROOT = IS_PACKAGED
  ? USER_ROOT
  : path.join(RES_ROOT, 'output', 'desktop_training');
const TRAIN_VENV_DIR = IS_PACKAGED
  ? path.join(USER_ROOT, 'train_venv')
  : path.join(RES_ROOT, 'output', 'desktop_training', 'train_venv');
const TRAIN_SCRIPT = IS_PACKAGED
  ? path.join(RES_ROOT, 'training', 'train_pipeline.py')
  : path.join(RES_ROOT, 'experiments', 'train_pipeline.py');
const TRAIN_SETTINGS_FILE = path.join(TRAIN_OUT_ROOT, 'train_settings.json');
const JOBS_ROOT = IS_PACKAGED
  ? path.join(USER_ROOT, 'jobs')
  : path.join(RES_ROOT, 'output', 'desktop_jobs');
const UPDATE_CACHE_DIR = path.join(USER_ROOT, 'update-cache');

let mainWindow = null;
let mathjaxWin = null;
let renderWorker = null;
let captureProc = null;
let captureMeta = null;
let trainProc = null;
let envSetupProc = null;
let lastTrainContext = { phase: '', cmd: '', exitCode: null, logs: [] };

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// Built-in Chromium MathJax layout worker: zero external Chrome/Playwright dependency.
async function ensureMathJaxWorker() {
  if (mathjaxWin && !mathjaxWin.isDestroyed()) return mathjaxWin;
  const win = new BrowserWindow({
    show: false,
    width: 1200,
    height: 800,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: false,
      webSecurity: true,
    },
  });
  await win.loadFile(path.join(__dirname, 'mathjax_worker.html'));
  const scriptUrl = pathToFileURL(MATHJAX_JS).href;
  await win.webContents.executeJavaScript(`window.__initMathJax(${JSON.stringify(scriptUrl)})`, true);
  win.on('closed', () => {
    if (mathjaxWin === win) mathjaxWin = null;
  });
  mathjaxWin = win;
  return win;
}

async function parseMarkdownLayoutBuiltIn(content) {
  const win = await ensureMathJaxWorker();
  return win.webContents.executeJavaScript(
    `window.__parseMarkdownToLayout(${JSON.stringify(content)})`,
    true
  );
}

function listPrivateIpv4() {
  const ifaces = os.networkInterfaces();
  const out = [];
  for (const [name, addrs] of Object.entries(ifaces)) {
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' || a.internal) continue;
      if (/^(192\.168\.|10\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(a.address)) {
        const isWlan = /wi-?fi|wlan|wireless/i.test(name);
        out.push({ name, address: a.address, isWlan });
      }
    }
  }
  out.sort((a, b) => Number(b.isWlan) - Number(a.isWlan) || a.name.localeCompare(b.name));
  out.push({ name: '本地回环 (USB adb reverse)', address: '127.0.0.1', isWlan: false });
  return out;
}

function resolveSessionDir(sessionName) {
  const clean = String(sessionName || 'default').trim();
  if (!clean || clean === 'default') return CAPTURE_DATA_ROOT;
  if (!/^[a-zA-Z0-9_-]{1,40}$/.test(clean)) {
    throw new Error('会话名称仅支持字母、数字、下划线与连字符。');
  }
  if (clean.toLowerCase() === 'round1' || clean.toLowerCase() === 'backups') {
    throw new Error('round1 为已冻结数据快照，禁止作为在线采集写入目录。');
  }
  return path.join(CAPTURE_DATA_ROOT, clean);
}

function listSessions() {
  const label = IS_PACKAGED ? '默认采集库 (userdata/capture_data)' : '默认工作库 (capture/data)';
  const sessions = [{ id: 'default', label, frozen: false }];
  if (fs.existsSync(CAPTURE_DATA_ROOT)) {
    for (const entry of fs.readdirSync(CAPTURE_DATA_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === 'backups') continue;
      const frozen = entry.name === 'round1';
      sessions.push({
        id: entry.name,
        label: frozen ? `${entry.name} (冻结快照 · 只读保护)` : entry.name,
        frozen,
      });
    }
  }
  return sessions;
}

function listProfiles() {
  const dirs = [
    { dir: USER_PROFILES_DIR, isUser: true },
    { dir: PROFILES_DIR, isUser: false },
  ];
  const seen = new Map();
  for (const { dir, isUser } of dirs) {
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort();
    for (const file of files) {
      try {
        const fullPath = path.join(dir, file);
        const data = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const key = data.id || file;
        if (!seen.has(key)) {
          seen.set(key, { ...data, filePath: fullPath, isUserTrained: isUser });
        }
      } catch {}
    }
  }
  return Array.from(seen.values());
}

function tryExecText(cmd, args, timeoutMs = 4500) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }).trim();
  } catch {
    return '';
  }
}

function loadTrainSettings() {
  try {
    if (fs.existsSync(TRAIN_SETTINGS_FILE)) {
      return JSON.parse(fs.readFileSync(TRAIN_SETTINGS_FILE, 'utf8'));
    }
  } catch {}
  return {};
}

function saveTrainSettings(obj) {
  fs.mkdirSync(path.dirname(TRAIN_SETTINGS_FILE), { recursive: true });
  fs.writeFileSync(TRAIN_SETTINGS_FILE, JSON.stringify(obj, null, 2), 'utf8');
}

function probePythonTorch(pyPath) {
  if (!pyPath || !fs.existsSync(pyPath)) return null;
  const code = "import json,os,sys; out={'py':sys.executable,'py_ver':sys.version.split()[0],'torch':None,'cuda':False,'gpu':None,'pil':False,'numpy':False}; "
    + "exec(\"try:\\n import numpy; out['numpy']=True\\nexcept: pass\\ntry:\\n import PIL; out['pil']=True\\nexcept: pass\\ntry:\\n import torch; out['torch']=torch.__version__; out['cuda']=bool(torch.cuda.is_available()); out['gpu']=torch.cuda.get_device_name(0) if out['cuda'] else None\\nexcept Exception as e: out['torch_err']=str(e)\"); "
    + "print(json.dumps(out)); sys.stdout.flush(); os._exit(0)";
  const raw = tryExecText(pyPath, ['-c', code], 12000);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.split(/\r?\n/).pop());
    return { ...parsed, ok: Boolean(parsed.torch && parsed.pil && parsed.numpy) };
  } catch {
    return null;
  }
}

function detectTrainingEnv() {
  const nvidiaSmi = tryExecText('nvidia-smi', ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader'], 3500);
  const uvPath = tryExecText('where', ['uv'], 2500).split(/\r?\n/)[0] || '';
  const sysPyList = tryExecText('where', ['python'], 2500).split(/\r?\n/).filter(p => p && !p.includes('WindowsApps'));
  const sysPython = sysPyList[0] || '';
  const settings = loadTrainSettings();

  const candidatePaths = [];
  if (settings.customPython) {
    candidatePaths.push({ tag: '手动指定 Python', path: settings.customPython, preferred: true });
  }
  candidatePaths.push(
    { tag: '应用训练环境 (train_venv)', path: path.join(TRAIN_VENV_DIR, 'Scripts', 'python.exe') },
    { tag: '项目 GPU 环境 (.gpu)', path: path.join(RES_ROOT, '.gpu', 'Scripts', 'python.exe') },
    { tag: '项目环境 (.venv)', path: path.join(RES_ROOT, '.venv', 'Scripts', 'python.exe') },
  );
  if (sysPython) candidatePaths.push({ tag: '系统 Python', path: sysPython });

  const seenPaths = new Set();
  const candidates = [];
  let best = null;
  for (const c of candidatePaths) {
    const norm = path.resolve(c.path).toLowerCase();
    if (seenPaths.has(norm) || !fs.existsSync(c.path)) continue;
    seenPaths.add(norm);
    const info = probePythonTorch(c.path);
    if (!info) continue;
    const rec = { ...info, tag: c.tag, path: c.path, preferred: Boolean(c.preferred) };
    candidates.push(rec);
    if (rec.ok) {
      if (rec.preferred) best = rec;
      else if (!best || (!best.preferred && rec.cuda && !best.cuda)) best = rec;
    }
  }

  return {
    ready: Boolean(best),
    active: best,
    nvidiaSmi,
    hasNvidiaGpu: Boolean(nvidiaSmi),
    uvPath,
    sysPython,
    targetVenvDir: TRAIN_VENV_DIR,
    candidates,
    platform: `${os.platform()} ${os.release()} (${os.arch()})`,
    isPackaged: IS_PACKAGED,
    resRoot: RES_ROOT,
    userRoot: USER_ROOT,
  };
}

function listTrainDatasets() {
  const out = [];
  // Scan user capture sessions (root + subdirs)
  const scanDirs = [{ id: 'default', label: '默认采集会话', dir: CAPTURE_DATA_ROOT }];
  if (fs.existsSync(CAPTURE_DATA_ROOT)) {
    for (const entry of fs.readdirSync(CAPTURE_DATA_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'backups' || entry.name === 'round1') continue;
      scanDirs.push({ id: entry.name, label: `采集会话：${entry.name}`, dir: path.join(CAPTURE_DATA_ROOT, entry.name) });
    }
  }
  for (const item of scanDirs) {
    const dbFile = path.join(item.dir, 'ink.sqlite');
    const jsonlFile = path.join(item.dir, 'samples.jsonl');
    if (!fs.existsSync(dbFile) && !fs.existsSync(jsonlFile)) continue;
    const n = fs.existsSync(jsonlFile) ? fs.readFileSync(jsonlFile, 'utf8').split(/\r?\n/).filter(Boolean).length : null;
    out.push({
      id: `session_${item.id}`,
      label: n != null ? `${item.label} (已导出 ${n} 份)` : `${item.label} (训练前自动从 SQLite 导出)`,
      samplesPath: jsonlFile,
      sessionDir: item.dir,
      needsExport: fs.existsSync(dbFile),
      count: n,
    });
  }
  return out;
}

function appendTrainLog(line) {
  if (!line) return;
  lastTrainContext.logs.push(line);
  if (lastTrainContext.logs.length > 140) {
    lastTrainContext.logs.splice(0, lastTrainContext.logs.length - 140);
  }
}

function buildHarnessFixPrompt(envInfo, extraError = '') {
  const logsTail = lastTrainContext.logs.slice(-90).join('\n') || '(暂无日志输出)';
  return [
    '我正在使用本地桌面应用 HandWritingSimulator 的「模型训练」功能，环境准备或训练过程遇到报错。请你作为本地开发修复代理（Harness），帮我诊断根因并直接修复环境或依赖问题。',
    '',
    '## 1. 运行环境信息',
    `- 操作系统：${envInfo.platform}`,
    `- 运行模式：${envInfo.isPackaged ? '绿色免安装 Release 版' : '源码开发态'}`,
    `- 资源目录 (RES_ROOT)：\`${envInfo.resRoot}\``,
    `- 用户数据目录 (USER_ROOT)：\`${envInfo.userRoot}\``,
    `- 目标训练虚拟环境 (TRAIN_VENV_DIR)：\`${envInfo.targetVenvDir}\``,
    `- 训练入口脚本：\`${TRAIN_SCRIPT}\``,
    `- NVIDIA GPU (nvidia-smi)：${envInfo.nvidiaSmi || '未检测到或命令不可用'}`,
    `- uv 路径：${envInfo.uvPath || '未安装'}`,
    `- 系统 Python：${envInfo.sysPython || '未检测到'}`,
    `- 已探测 Python 环境：${envInfo.candidates.length ? JSON.stringify(envInfo.candidates) : '无可用 PyTorch 环境'}`,
    '',
    '## 2. 失败上下文',
    `- 阶段：${lastTrainContext.phase || '环境检查 / 未知'}`,
    `- 执行命令：\`${lastTrainContext.cmd || '(未执行命令)'}\``,
    `- 退出码：${lastTrainContext.exitCode ?? 'N/A'}`,
    extraError ? `- 错误摘要：${extraError}` : '',
    '',
    '## 3. 最近报错日志',
    '```text',
    logsTail,
    '```',
    '',
    '## 4. 请你执行的修复目标与约束',
    `1. 在 \`${envInfo.targetVenvDir}\`（或项目现有可用虚拟环境）中配置好能正常运行的 Python 3.11/3.12 + PyTorch（若有 NVIDIA GPU 优先匹配驱动的 CUDA 版，否则装 CPU 版）+ numpy + pillow。`,
    '2. 请运行最小自检命令验证：`python -c "import torch, numpy, PIL; print(torch.__version__, torch.cuda.is_available())"`。',
    '3. **严禁修改或删除** `capture/data/round1/` 下的冻结手写数据快照与原始 SQLite 数据库。',
    '4. 修复完成后，请简要告诉我问题根因、你做了哪些改动，我再回到桌面端点击「重新检测」即可继续训练。',
  ].filter(Boolean).join('\n');
}

async function stopCaptureProcess() {
  if (!captureProc) return;
  const proc = captureProc;
  captureProc = null;
  await new Promise(resolve => {
    let settled = false;
    const done = () => {
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    proc.once('exit', done);
    try { proc.kill('SIGTERM'); } catch { done(); }
    setTimeout(() => {
      try { proc.kill(); } catch {}
      done();
    }, 1800);
  });
  captureMeta = null;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 850,
    minWidth: 1040,
    minHeight: 700,
    frame: false,
    icon: path.join(__dirname, 'icon.ico'),
    backgroundColor: '#f1f4f8',
    title: 'HandWritingSimulator',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.on('close',e=>{
    if (installing) {
      e.preventDefault();
      installing.abort();
    }
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
    if (mathjaxWin && !mathjaxWin.isDestroyed()) {
      mathjaxWin.destroy();
      mathjaxWin = null;
    }
  });
  mainWindow.on('maximize', () => send('win:maximized', true));
  mainWindow.on('unmaximize', () => send('win:maximized', false));
  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

// Keep the release identity, destination and network requests in the main process.
const updates = require('./updates.cjs');
let release = null, installing = null, updateFetch, layingOut = false;
function checkIdle() {
  if (captureProc || renderWorker?.busy || layingOut || trainProc || envSetupProc)
    throw Error('请先停止采集，并等待渲染、训练或环境准备完成。');
}
function updateHandler(action,handler) {
  ipcMain.handle('updates:'+action,async (event,...args)=>{
    if (event.senderFrame!==mainWindow?.webContents.mainFrame) throw Error('无效的窗口。');
    return handler(...args);
  });
}
updateHandler('about',()=>({version:app.getVersion(),packaged:IS_PACKAGED,arch:process.arch}));
updateHandler('releases',()=>shell.openExternal(updates.releases));
updateHandler('check',async ()=>{
  if (installing) throw Error('请先完成当前下载。');
  updateFetch ||= updates.network(require('electron').session);
  release = null;
  release = await updates.latest(updateFetch,app.getVersion());
  return release;
});
updateHandler('probe',()=>{
  if (!release?.asset || installing) throw Error('请先检查更新。');
  return updates.probe(updateFetch,release.asset);
});
updateHandler('cancel',()=>installing?.abort());
updateHandler('install',async line=>{
  if (!IS_PACKAGED || process.platform!=='win32' || process.arch!=='x64') throw Error('仅支持 Windows x64 便携版原位更新。');
  checkIdle();
  if (!release?.newer || !release.asset || installing || !updates.sources.includes(line))
    throw Error('请先检查更新并选择有效线路。');
  const target = release;
  installing = new AbortController();
  const root = path.dirname(app.getPath('exe'));
  let stage;
  try {
    const current = await updates.latest(updateFetch,app.getVersion());
    if (current.tag!==target.tag || current.asset?.sha!==target.asset.sha)
      throw Error('发布信息已变化，请重新检查。');
    const signal = AbortSignal.any([installing.signal,AbortSignal.timeout(15*60*1000)]);
    stage = await updates.prepare(updateFetch,target,line,root,signal,
      data=>send('updates:progress',data),UPDATE_CACHE_DIR);
    signal.throwIfAborted();
    checkIdle();
    const answer = await dialog.showMessageBox(mainWindow,{
      type:'question',title:'重启更新',message:'已验证 '+target.tag+'，现在重启并替换程序文件？',
      detail:'保留 userdata 和其他个人文件。未保存的编辑内容会丢失，请先保存。安装包已缓存在本地，若取消或重试无需重新下载。',
      buttons:['重启并更新','取消'],defaultId:1,cancelId:1
    });
    if (answer.response!==0 || signal.aborted) return false;
    checkIdle();
    mainWindow.setEnabled(false);
    await updates.launchWorker(stage);
    stage = null;
    installing = null;
    if (mathjaxWin && !mathjaxWin.isDestroyed()) {
      mathjaxWin.destroy();
      mathjaxWin = null;
    }
    app.quit();
    return true;
  } catch (error) {
    mainWindow?.setEnabled(true);
    if (!installing?.signal.aborted) throw error;
  } finally {
    installing = null;
    if (stage) await fs.promises.rm(stage,{recursive:true,force:true,maxRetries:3});
  }
});

// --- Window control IPC (frameless titlebar) ---
ipcMain.handle('win:minimize', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.minimize();
});
ipcMain.handle('win:toggleMaximize', () => {
  if (!mainWindow || mainWindow.isDestroyed()) return false;
  if (mainWindow.isMaximized()) mainWindow.unmaximize();
  else mainWindow.maximize();
  return mainWindow.isMaximized();
});
ipcMain.handle('win:isMaximized', () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()));
ipcMain.handle('win:close', () => {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close();
});

// --- Generate page IPC ---
ipcMain.handle('profiles:list', () => listProfiles());

function importedProfilePath(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || id === 'builtin_kaiti') {
    throw new Error('模型 ID 无效或已保留。');
  }
  return path.join(USER_PROFILES_DIR, id + '.json');
}

ipcMain.handle('profiles:import', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '导入字体模型包 (.hwmodel.zip / .zip / .json)',
    filters: [
      { name: '手写字体模型包', extensions: ['zip', 'json'] },
      { name: '全部文件', extensions: ['*'] },
    ],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const picked = res.filePaths[0];
  fs.mkdirSync(USER_PROFILES_DIR, { recursive: true });

  const imported = [];
  if (picked.toLowerCase().endsWith('.zip')) {
    const baseName = path.basename(picked).replace(/(\.hwmodel)?\.zip$/i, '').replace(/[^a-zA-Z0-9_-]/g, '_') || ('pack_' + Date.now().toString(36));
    const destDir = path.join(TRAIN_OUT_ROOT, 'imported_models', baseName);
    if (fs.existsSync(destDir)) throw new Error('同名模型包已存在，请重命名压缩包再导入。');
    fs.mkdirSync(destDir, { recursive: true });

    const psCmd = `Expand-Archive -LiteralPath '${picked.replace(/'/g, "''")}' -DestinationPath '${destDir.replace(/'/g, "''")}' -Force`;
    execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psCmd], {
      encoding: 'utf8',
      windowsHide: true,
    });

    const manifestPath = path.join(destDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error('所选压缩包缺少 manifest.json，不是有效的 HandWritingSimulator 字体模型包。');
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const profList = Array.isArray(manifest.profiles) ? manifest.profiles : [];
    if (!profList.length) throw new Error('模型包 manifest.json 中未包含任何字体档位。');

    for (const p of profList) {
      const assets = {};
      for (const [k, v] of Object.entries(p.assets || {})) {
        if (!v) continue;
        const abs = path.isAbsolute(v) ? v : path.join(destDir, v);
        if (fs.existsSync(abs)) assets[k] = abs;
      }
      if (!assets.paper_ruled) assets.paper_ruled = 'assets/paper_ruled.png';
      if (!assets.mmah_graphics) assets.mmah_graphics = 'experiments/priors/makemeahanzi/graphics.txt';
      const outProf = {
        ...p,
        id: p.id || `${baseName}_${imported.length + 1}`,
        engine_mode: p.engine_mode || 'personal',
        assets,
        imported_from: picked,
      };
      const outPath = importedProfilePath(outProf.id);
      fs.writeFileSync(outPath, JSON.stringify(outProf, null, 2), 'utf8');
      imported.push(outProf);
    }
  } else {
    const raw = JSON.parse(fs.readFileSync(picked, 'utf8'));
    const baseDir = path.dirname(picked);
    const assets = {};
    for (const [k, v] of Object.entries(raw.assets || {})) {
      if (!v) continue;
      const cand = path.isAbsolute(v) ? v : path.resolve(baseDir, v);
      assets[k] = fs.existsSync(cand) ? cand : v;
    }
    const outProf = {
      ...raw,
      id: raw.id || ('imported_' + Date.now().toString(36)),
      assets,
      imported_from: picked,
    };
    const outPath = importedProfilePath(outProf.id);
    fs.writeFileSync(outPath, JSON.stringify(outProf, null, 2), 'utf8');
    imported.push(outProf);
  }

  return { imported, profiles: listProfiles() };
});

ipcMain.handle('md:copyPrompt', () => {
  const dir = IS_PACKAGED ? path.dirname(process.execPath) : RES_ROOT;
  clipboard.writeText(fs.readFileSync(path.join(dir, 'AI_PROMPT.md'), 'utf8'));
});

ipcMain.handle('md:pickSvg', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title:'插入静态 SVG', filters:[{name:'SVG', extensions:['svg']}], properties:['openFile'],
  });
  if (result.canceled) return null;
  const file = result.filePaths[0];
  if (fs.statSync(file).size > 1048576) throw Error('SVG 文件需小于 1 MiB');
  return fs.readFileSync(file,'utf8');
});

ipcMain.handle('md:pick', async () => {
  const defaultDir = IS_PACKAGED ? app.getPath('documents') : path.join(RES_ROOT, 'testsets');
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择 Markdown 文档',
    defaultPath: fs.existsSync(defaultDir) ? defaultDir : app.getPath('documents'),
    filters: [{ name: 'Markdown 文档', extensions: ['md', 'txt'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const filePath = res.filePaths[0];
  return {
    filePath,
    name: path.basename(filePath),
    content: fs.readFileSync(filePath, 'utf8'),
  };
});

ipcMain.handle('md:read', async (_, filePath) => {
  if (!filePath || !fs.existsSync(filePath)) throw new Error('文件不存在');
  return {
    filePath,
    name: path.basename(filePath),
    content: fs.readFileSync(filePath, 'utf8'),
  };
});

ipcMain.handle('render:start', async (_, opts) => {
  if (layingOut || renderWorker?.busy) throw new Error('已有渲染任务正在运行，请先等待或取消。');
  const content = String(opts.content || '');
  if (!content.trim()) throw new Error('Markdown 内容不能为空。');

  const blocks = parseDocument(content, opts.sourcePath);

  fs.mkdirSync(JOBS_ROOT, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const baseName = (opts.sourceName || 'handwriting').replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9\u4e00-\u9fff_-]/g, '_');
  const jobDir = fs.mkdtempSync(path.join(JOBS_ROOT, baseName + '_' + stamp + '-'));

  const inputMd = path.join(jobDir, 'input.md');
  const layoutJson = path.join(jobDir, 'layout.json');
  fs.writeFileSync(inputMd, content, 'utf8');

  // Step 1: Parse Markdown + LaTeX via Electron's built-in hidden Chromium MathJax worker
  send('render:event', { event: 'stage', stage: 'layout', message: '正在使用内置引擎解析 Markdown 与 LaTeX 公式...' });
  layingOut = true;
  let parsedLines;
  try { parsedLines = await parseMarkdownLayoutBuiltIn(blocks); }
  finally { layingOut = false; }
  fs.writeFileSync(layoutJson, JSON.stringify(parsedLines), 'utf8');

  // Step 2: Run standalone render_v2.exe (zero Python required) or fallback to .venv python in dev
  const commonArgs = [
    '--input', inputMd,
    '--out', jobDir,
    '--root', RES_ROOT,
    '--layout-json', layoutJson,
    '--pen', String(opts.penPx ?? 3.6),
    '--han-gap', String(opts.hanGap ?? 4.2),
    '--jitter', String(opts.jitter ?? 1.0),
    '--plot-style', opts.plotStyle ?? 'natural',
    '--dot-period', opts.dotPeriod === false ? '0' : '1',
    '--paper', opts.paper === 'blank' ? 'blank' : 'ruled',
    '--ink-color', String(opts.inkColor || '#007AFF'),
    '--ink-alpha', String(opts.inkAlpha ?? 1.0),
    '--seed', String(opts.seed ?? 810),
    '--progress-jsonl',
  ];
  if (opts.profilePath && fs.existsSync(opts.profilePath)) {
    commonArgs.push('--profile', opts.profilePath);
  }

  const worker = renderWorker ??= startRenderWorker();
  clearTimeout(worker.timer);
  worker.busy = true;
  worker.stderr = '';
  worker.proc.stdin.write(JSON.stringify(commonArgs) + '\n');
  return { jobDir };
});

ipcMain.handle('render:cancel', () => {
  if (!renderWorker?.busy) return false;
  stopRenderWorker();
  send('render:event', { event: 'cancelled' });
  return true;
});

function stopRenderWorker() {
  const worker = renderWorker;
  if (!worker) return;
  renderWorker = null;
  clearTimeout(worker.timer);
  worker.proc.kill();
}

function startRenderWorker() {
  const dev = !IS_PACKAGED && fs.existsSync(VENV_PY);
  if (!dev && !fs.existsSync(ENGINE_EXE))
    throw new Error('未找到内置渲染引擎 render_v2.exe，请检查程序完整性。');
  const proc = spawn(dev ? VENV_PY : ENGINE_EXE, dev ? ['-u', '-X', 'utf8', RENDER_SCRIPT, '--worker'] : ['--worker'], {
    cwd: RES_ROOT,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', OPENBLAS_NUM_THREADS: '1' },
    windowsHide: true,
  });
  const worker = { proc, busy: false, timer: null, stderr: '' };
  function fail(message) {
    if (renderWorker !== worker) return;
    stopRenderWorker();
    if (worker.busy) send('render:event', { event: 'error', message });
  }
  proc.once('error', err => fail(err.message));
  proc.stdin.on('error', err => fail(err.message));
  proc.stderr.setEncoding('utf8').on('data', chunk => {
    worker.stderr = (worker.stderr + chunk).slice(-4096);
  });
  proc.once('close', code => fail(worker.stderr.trim() || '渲染进程异常退出 (code=' + code + ')'));
  require('node:readline').createInterface({input:proc.stdout}).on('line', line => {
    if (renderWorker !== worker || !worker.busy) return;
    let evt;
    try { evt = JSON.parse(line); }
    catch { return send('render:event', { event: 'log', message: line }); }
    if (evt.event === 'done' || evt.event === 'error') {
      worker.busy = false;
      worker.timer = setTimeout(stopRenderWorker, 5 * 60 * 1000);
    }
    send('render:event', evt);
  });
  return worker;
}

ipcMain.handle('export:file', async (_, { sourcePath, defaultName, kind }) => {
  if (!sourcePath || !fs.existsSync(sourcePath)) throw new Error('待导出的文件不存在，请先生成。');
  const filterMap = {
    pdf: [{ name: 'PDF 文档', extensions: ['pdf'] }],
    zip: [{ name: 'PNG 图片压缩包', extensions: ['zip'] }],
    png: [{ name: 'PNG 图片', extensions: ['png'] }],
  };
  const res = await dialog.showSaveDialog(mainWindow, {
    title: kind === 'pdf' ? '导出 PDF 文档' : kind === 'zip' ? '导出图片压缩包 (ZIP)' : '导出当前页 PNG',
    defaultPath: defaultName,
    filters: filterMap[kind] || [],
  });
  if (res.canceled || !res.filePath) return null;
  fs.copyFileSync(sourcePath, res.filePath);
  return res.filePath;
});

ipcMain.handle('shell:openPath', async (_, targetPath) => {
  if (targetPath && fs.existsSync(targetPath)) {
    await shell.openPath(targetPath);
    return true;
  }
  return false;
});

// --- Capture page IPC (powered by Electron's built-in Node 22 + node:sqlite) ---
ipcMain.handle('capture:info', () => ({
  interfaces: listPrivateIpv4(),
  sessions: listSessions(),
  running: Boolean(captureProc && captureMeta),
  meta: captureMeta,
}));

ipcMain.handle('capture:start', async (_, cfg) => {
  await stopCaptureProcess();
  const ip = String(cfg.ip || '127.0.0.1').trim();
  const port = Math.min(65535, Math.max(1024, Number(cfg.port || 8765)));
  const sessionDir = resolveSessionDir(cfg.session);
  fs.mkdirSync(sessionDir, { recursive: true });

  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    INK_DATA: sessionDir,
    INK_MATHJAX_PATH: MATHJAX_JS,
    INK_INPUT_MODE: cfg.inputMode || 'pen',
    INK_PEN_WIDTH: String(cfg.penWidth ?? 2.65),
    INK_PALM_COOLDOWN_MS: String(cfg.palmCooldownMs ?? 500),
    INK_TASK_FILTER: cfg.taskFilter || 'all',
  };

  const linkFile = path.join(sessionDir, 'link.txt');
  const prevMtime = fs.existsSync(linkFile) ? fs.statSync(linkFile).mtimeMs : 0;

  let errOut = '';
  const proc = spawn(process.execPath, [CAPTURE_SERVER, ip, String(port)], {
    cwd: path.dirname(CAPTURE_SERVER),
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  captureProc = proc;
  proc.stderr.on('data', d => { errOut += d.toString('utf8'); });
  proc.once('exit', code => {
    if (captureProc === proc) {
      captureProc = null;
      captureMeta = null;
      send('capture:stopped', { code, error: errOut.trim() });
    }
  });

  let ready = false;
  for (let i = 0; i < 40; i++) {
    await new Promise(r => setTimeout(r, 100));
    if (!captureProc) throw new Error(errOut.trim() || '采集服务启动失败（可能端口被占用）。');
    if (fs.existsSync(linkFile) && fs.statSync(linkFile).mtimeMs > prevMtime) {
      ready = true;
      break;
    }
  }
  if (!ready && !fs.existsSync(linkFile)) {
    await stopCaptureProcess();
    throw new Error(errOut.trim() || '等待采集服务就绪超时。');
  }

  const link = fs.readFileSync(linkFile, 'utf8').trim();
  const token = link.split('/#')[1] || '';
  const qrDataUrl = await QRCode.toDataURL(link, {
    width: 320,
    margin: 2,
    color: { dark: '#102338', light: '#ffffff' },
  });

  captureMeta = {
    ip,
    port,
    session: cfg.session || 'default',
    sessionDir,
    link,
    token,
    qrDataUrl,
    adbLink: `http://localhost:${port}/#${token}`,
    config: {
      inputMode: env.INK_INPUT_MODE,
      penWidth: Number(env.INK_PEN_WIDTH),
      palmCooldownMs: Number(env.INK_PALM_COOLDOWN_MS),
      taskFilter: env.INK_TASK_FILTER,
    },
  };
  return captureMeta;
});

ipcMain.handle('capture:stop', async () => {
  await stopCaptureProcess();
  return true;
});

ipcMain.handle('capture:poll', async () => {
  if (!captureProc || !captureMeta) return { running: false };
  try {
    const url = `http://${captureMeta.ip}:${captureMeta.port}/api/state`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${captureMeta.token}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { running: true, error: `HTTP ${res.status}` };
    const data = await res.json();
    return { running: true, summary: data.summary, config: data.config };
  } catch (e) {
    return { running: true, error: e.message };
  }
});

ipcMain.handle('capture:rotateKey', async (_, sessionName) => {
  if (captureProc) throw new Error('请先关闭采集服务再轮换配对密钥。');
  const sessionDir = resolveSessionDir(sessionName);
  for (const name of ['key', 'link.txt', 'qr.png']) {
    const f = path.join(sessionDir, name);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
  return true;
});

ipcMain.handle('capture:export', async (_, sessionName) => {
  const sessionDir = resolveSessionDir(sessionName);
  if (!fs.existsSync(path.join(sessionDir, 'ink.sqlite'))) {
    throw new Error('该会话尚无采集数据库。');
  }
  const out = execFileSync(process.execPath, [CAPTURE_SERVER, '--export'], {
    cwd: path.dirname(CAPTURE_SERVER),
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', INK_DATA: sessionDir, INK_MATHJAX_PATH: MATHJAX_JS },
    encoding: 'utf8',
    windowsHide: true,
  });
  return { output: out.trim(), file: path.join(sessionDir, 'samples.jsonl') };
});

// --- Training & Environment Automation IPC ---
ipcMain.handle('train:envCheck', () => ({
  env: detectTrainingEnv(),
  datasets: listTrainDatasets(),
  running: Boolean(trainProc || envSetupProc),
}));

ipcMain.handle('train:buildFixPrompt', (_, extraError) => {
  const envInfo = detectTrainingEnv();
  return buildHarnessFixPrompt(envInfo, extraError || '');
});

ipcMain.handle('train:pickPython', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: '选择已安装 PyTorch 的 python.exe',
    filters: [{ name: 'Python 解释器', extensions: ['exe'] }],
    properties: ['openFile'],
  });
  if (res.canceled || !res.filePaths.length) return null;
  const picked = res.filePaths[0];
  const info = probePythonTorch(picked);
  if (!info) {
    throw new Error(`无法执行所选解释器：${picked}`);
  }
  if (!info.ok) {
    const missing = [];
    if (!info.torch) missing.push('torch');
    if (!info.numpy) missing.push('numpy');
    if (!info.pil) missing.push('pillow');
    throw new Error(`所选 Python (${info.py_ver}) 缺少依赖：${missing.join(', ')}。可改用「一键准备训练环境」或复制提示词修复。`);
  }
  const settings = loadTrainSettings();
  settings.customPython = picked;
  saveTrainSettings(settings);
  return { env: detectTrainingEnv(), picked };
});

ipcMain.handle('train:envSetup', async (_, opts) => {
  if (envSetupProc || trainProc) throw new Error('已有环境安装或训练任务正在运行。');
  const envInfo = detectTrainingEnv();
  const accel = opts?.accel === 'cpu' ? 'cpu' : (opts?.accel === 'cuda' ? 'cuda' : (envInfo.hasNvidiaGpu ? 'cuda' : 'cpu'));
  const torchIndex = accel === 'cuda'
    ? 'https://download.pytorch.org/whl/cu126'
    : 'https://download.pytorch.org/whl/cpu';

  lastTrainContext = { phase: `自动准备训练环境 (${accel.toUpperCase()})`, cmd: '', exitCode: null, logs: [] };
  fs.mkdirSync(path.dirname(TRAIN_VENV_DIR), { recursive: true });

  const pyInVenv = path.join(TRAIN_VENV_DIR, 'Scripts', 'python.exe');
  let shellCmd = '';
  if (envInfo.uvPath) {
    shellCmd = `& "${envInfo.uvPath}" venv "${TRAIN_VENV_DIR}" --python 3.12 ; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ; & "${envInfo.uvPath}" pip install --python "${pyInVenv}" numpy pillow ; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ; & "${envInfo.uvPath}" pip install --python "${pyInVenv}" torch --index-url ${torchIndex}`;
  } else if (envInfo.sysPython) {
    shellCmd = `& "${envInfo.sysPython}" -m venv "${TRAIN_VENV_DIR}" ; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ; & "${pyInVenv}" -m pip install --upgrade pip ; & "${pyInVenv}" -m pip install numpy pillow ; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE } ; & "${pyInVenv}" -m pip install torch --index-url ${torchIndex}`;
  } else {
    const errMsg = '未在系统中检测到 uv 或 Python 3.11/3.12，无法自动创建虚拟环境。请点击下方按钮复制修复提示词交给本地 AI Harness 处理，或先安装 Python 3.12 / uv。';
    appendTrainLog(errMsg);
    throw new Error(errMsg);
  }

  lastTrainContext.cmd = shellCmd;
  send('train:event', { event: 'stage', stage: 'env_setup', message: `正在后台自动准备训练环境（${accel.toUpperCase()}）...` });

  envSetupProc = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', shellCmd], {
    cwd: USER_ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const pipeLines = chunk => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      appendTrainLog(line);
      send('train:event', { event: 'log', message: line });
    }
  };
  envSetupProc.stdout.on('data', pipeLines);
  envSetupProc.stderr.on('data', pipeLines);

  envSetupProc.once('close', code => {
    const cancelled = !envSetupProc;
    envSetupProc = null;
    lastTrainContext.exitCode = code;
    if (cancelled) {
      send('train:event', { event: 'cancelled' });
    } else if (code === 0) {
      const updated = detectTrainingEnv();
      send('train:event', { event: 'env_ready', env: updated });
    } else {
      const updated = detectTrainingEnv();
      send('train:event', {
        event: 'error',
        message: `环境自动安装失败（退出码 ${code}）。可一键复制下方诊断提示词交给本地 AI Harness 自动修复。`,
        fixPrompt: buildHarnessFixPrompt(updated, `自动安装退出码 ${code}`),
      });
    }
  });
  return true;
});

ipcMain.handle('train:start', async (_, opts) => {
  if (trainProc || envSetupProc) throw new Error('已有训练或环境任务正在运行。');
  const envInfo = detectTrainingEnv();
  if (!envInfo.ready || !envInfo.active) {
    throw new Error('尚未检测到可用的 PyTorch 训练环境，请先点击「一键准备训练环境」。');
  }
  const datasets = listTrainDatasets();
  const ds = datasets.find(d => d.id === opts.datasetId) || datasets[0];
  if (!ds) throw new Error('未找到可用的训练素材，请先完成素材采集。');

  // Auto-export SQLite -> samples.jsonl for user capture sessions before training
  let samplesPath = ds.samplesPath;
  if (ds.needsExport && ds.sessionDir) {
    send('train:event', { event: 'stage', stage: 'export', message: '正在从采集数据库自动导出最新训练样本...' });
    execFileSync(process.execPath, [CAPTURE_SERVER, '--export'], {
      cwd: path.dirname(CAPTURE_SERVER),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', INK_DATA: ds.sessionDir, INK_MATHJAX_PATH: MATHJAX_JS },
      encoding: 'utf8',
      windowsHide: true,
    });
    samplesPath = path.join(ds.sessionDir, 'samples.jsonl');
  }

  const profileName = String(opts.profileName || '').trim() || `自定义手写_${new Date().toISOString().slice(5, 16).replace(/[:T-]/g, '')}`;
  const safeId = 'custom_' + Date.now().toString(36);
  const cli = [
    '-u', '-X', 'utf8', TRAIN_SCRIPT,
    '--samples', samplesPath,
    '--res-root', RES_ROOT,
    '--out-root', TRAIN_OUT_ROOT,
    '--profile-id', safeId,
    '--profile-name', profileName,
    '--mode', opts.mode || 'both',
    '--epochs-a', String(opts.epochsA ?? 220),
    '--epochs-b', String(opts.epochsB ?? 180),
    '--use-legacy', opts.useLegacy ? '1' : '0',
    '--progress-jsonl',
  ];

  lastTrainContext = {
    phase: `模型训练 (${opts.mode || 'both'})`,
    cmd: `"${envInfo.active.path}" ${cli.join(' ')}`,
    exitCode: null,
    logs: [],
  };

  trainProc = spawn(envInfo.active.path, cli, {
    cwd: RES_ROOT,
    env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let outBuf = '';
  let sawDone = false;
  trainProc.stdout.on('data', chunk => {
    outBuf += chunk.toString('utf8');
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      appendTrainLog(line);
      try {
        const evt = JSON.parse(line);
        if (evt.event === 'done') sawDone = true;
        send('train:event', evt);
      } catch {
        send('train:event', { event: 'log', message: line });
      }
    }
  });
  trainProc.stderr.on('data', chunk => {
    for (const line of chunk.toString('utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      appendTrainLog(line);
      send('train:event', { event: 'log', message: line });
    }
  });

  trainProc.once('close', code => {
    const cancelled = !trainProc;
    trainProc = null;
    lastTrainContext.exitCode = sawDone ? 0 : code;
    if (cancelled) {
      send('train:event', { event: 'cancelled' });
    } else if (!sawDone && code !== 0) {
      const curEnv = detectTrainingEnv();
      send('train:event', {
        event: 'error',
        message: `训练进程异常退出（退出码 ${code}）。可一键复制下方诊断提示词交给本地 AI Harness 修复。`,
        fixPrompt: buildHarnessFixPrompt(curEnv, `训练进程退出码 ${code}`),
      });
    }
  });
  return { profileId: safeId, profileName };
});

ipcMain.handle('train:cancel', async () => {
  let stopped = false;
  if (trainProc) {
    const p = trainProc;
    trainProc = null;
    try { p.kill(); } catch {}
    stopped = true;
  }
  if (envSetupProc) {
    const p = envSetupProc;
    envSetupProc = null;
    try { p.kill(); } catch {}
    stopped = true;
  }
  return stopped;
});

if (SINGLE_INSTANCE_OK) app.whenReady().then(() => {
  const previousStage = process.env.HWS_CLEANUP;
  const rolledBack = process.env.HWS_ROLLBACK === '1';
  delete process.env.HWS_CLEANUP;
  if (IS_PACKAGED && /^\.hws-update-[a-zA-Z0-9]{6}$/.test(previousStage || '')) {
    const folder = path.join(path.dirname(app.getPath('exe')),previousStage);
    // Only remove the helper and an empty directory. Never delete a pending backup.
    setTimeout(async ()=>{
      try {
        if ((await fs.promises.lstat(folder)).isSymbolicLink()) return;
        await fs.promises.unlink(path.join(folder,'UpdateWorker.exe'));
        await fs.promises.rmdir(folder);
      } catch { /* Leave a busy or non-empty staging folder intact. */ }
    },4000);
    if (!rolledBack) {
      fs.promises.rm(UPDATE_CACHE_DIR,{recursive:true,force:true}).catch(()=>{});
    }
  }
  createWindow();
  if (rolledBack) {
    delete process.env.HWS_ROLLBACK;
    dialog.showErrorBox('更新未完成','已恢复旧版。请关闭其他正在使用程序文件的窗口，确认目录可写后重试（已下载的安装包已保留在本地，重试无需重新下载）。');
  }
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', async e => {
  if (captureProc || renderWorker || trainProc || envSetupProc || (mathjaxWin && !mathjaxWin.isDestroyed())) {
    e.preventDefault();
    stopRenderWorker();
    if (trainProc) { try { trainProc.kill(); } catch {} trainProc = null; }
    if (envSetupProc) { try { envSetupProc.kill(); } catch {} envSetupProc = null; }
    if (mathjaxWin && !mathjaxWin.isDestroyed()) {
      mathjaxWin.destroy();
      mathjaxWin = null;
    }
    await stopCaptureProcess();
    app.quit();
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
