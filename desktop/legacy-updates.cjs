'use strict';
// Frozen v1 updater fixture for scripts/test_updates.cjs. Not part of the Tauri application.
const fs = process.versions.electron ? require('original-fs') : require('node:fs');
const path = require('node:path');
const {createHash} = require('node:crypto');
const {pipeline} = require('node:stream/promises');
const yauzl = require('yauzl');

const repo = 'Hanx16/HandWritingSimulator';
const releases = 'https://github.com/' + repo + '/releases';
const api = 'https://api.github.com/repos/' + repo + '/releases/latest';
const sources = ['GitHub','ghproxy.net','gh-proxy.com'];
const MiB = 1024 * 1024;

function version(tag) {
  const match = /^v?(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})(?:\.(0|[1-9]\d{0,5}))?$/.exec(tag);
  if (!match) throw Error('版本号格式不受支持。');
  return [+match[1],+match[2],+(match[3] || 0)];
}

function parseRelease(data, current) {
  if (data.draft !== false || data.prerelease !== false || typeof data.tag_name !== 'string')
    throw Error('未找到正式发布的版本。');
  const tag = data.tag_name;
  const next = version(tag);
  const local = version(current);
  const diff = next.findIndex((n,i)=>n!==local[i]);
  const newer = diff>=0 && next[diff]>local[diff];
  const name = 'HandWritingSimulator-' + next.join('.') + '-win.zip';
  const asset = data.assets?.find(a=>a.name===name);
  const url = releases + '/download/' + tag + '/' + name;
  const verified = asset?.state==='uploaded' && asset.browser_download_url===url &&
    Number.isSafeInteger(asset.size) && asset.size>0 && asset.size<=512*MiB &&
    /^sha256:[a-f0-9]{64}$/.test(asset.digest);
  return {tag, newer, notes:String(data.body || '').slice(0,6000),
    asset: verified ? {url, size:asset.size, sha:asset.digest.slice(7)} : null};
}

// Use an isolated Electron session. Apply this check to every hop, including redirects.
function allowed(raw) {
  const url = new URL(raw);
  if (url.protocol!=='https:' || url.port || url.username || url.password) return false;
  if (['release-assets.githubusercontent.com','objects.githubusercontent.com'].includes(url.hostname))
    return /^\/github-production-release-asset(?:-[a-f0-9]+)?\//.test(url.pathname);
  const direct = sources.slice(1).includes(url.hostname) ? url.pathname.slice(1) : raw;
  return direct.startsWith(releases+'/download/');
}

function network(session) {
  const metadata = session.fromPartition('release-metadata',{cache:false});
  metadata.webRequest.onBeforeRequest((details,done)=>done({cancel:details.url!==api}));
  const web = session.fromPartition('release-updates',{cache:false});
  web.webRequest.onBeforeRequest((details,done)=>done({cancel:!allowed(details.url)}));
  return (url,opts)=>(url===api ? metadata : web).fetch(url,{credentials:'omit',cache:'no-store',...opts});
}

async function latest(fetcher,current) {
  const res = await fetcher(api,{redirect:'error',signal:AbortSignal.timeout(15000),
    headers:{Accept:'application/vnd.github+json'}});
  if (res.status===404) throw Error('仓库暂未发布稳定版。');
  // Electron's net.fetch returns an empty response.url. The dedicated session pins the URL.
  if (res.status!==200) throw Error('GitHub 版本查询失败（HTTP '+res.status+'）。');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    if ((size+=chunk.length)>MiB) throw Error('版本信息过大。');
    chunks.push(chunk);
  }
  return parseRelease(JSON.parse(Buffer.concat(chunks).toString('utf8')),current);
}

function address(asset,line) {
  if (!sources.includes(line)) throw Error('未知的下载线路。');
  return line==='GitHub' ? asset.url : 'https://'+line+'/'+asset.url;
}

async function probe(fetcher,asset) {
  return Promise.all(sources.map(async line=>{
    const start = Date.now();
    const controller = new AbortController();
    try {
      const res = await fetcher(address(asset,line),{headers:{Range:'bytes=0-4095'},
        signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)])});
      if (![200,206].includes(res.status)) throw Error();
      const head = [];
      for await (const chunk of res.body) {
        head.push(...chunk.subarray(0,4-head.length));
        if (head.length===4) break;
      }
      if (Buffer.from(head).toString('hex')!=='504b0304') throw Error();
      return {line,ms:Date.now()-start};
    } catch { return {line,ms:null}; }
    finally { controller.abort(); }
  }));
}

async function download(fetcher,asset,line,target,signal,progress) {
  const res = await fetcher(address(asset,line),{signal});
  if (res.status!==200) throw Error('下载失败（HTTP '+res.status+'）。');
  const sha = createHash('sha256');
  let size = 0, percent = -1;
  async function* checked() {
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size>asset.size) throw Error('文件超过官方大小。');
      sha.update(chunk);
      const value = Math.floor(size*100/asset.size);
      if (value!==percent) progress(percent=value);
      yield chunk;
    }
  }
  await pipeline(checked(),fs.createWriteStream(target,{flags:'wx'}),{signal});
  if (size!==asset.size || sha.digest('hex')!==asset.sha)
    throw Error('下载大小或 SHA-256 与 GitHub 官方记录不符，已拒绝安装。');
}

async function unpack(file,dir,signal) {
  const zip = await yauzl.openPromise(file,{strictFileNames:true});
  let total = 0;
  try {
    if (zip.entryCount>12000) throw Error('压缩包内文件过多。');
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName.replace(/\/$/,'');
      const parts = name.split('/');
      if (parts.some(p=>!p || /[. ]$|[\\:*?"<>|\x00-\x1f]|^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i.test(p)) ||
          /^userdata$/i.test(parts[0]) || (entry.externalFileAttributes>>>28)===10 ||
          (total+=entry.uncompressedSize)>1500*MiB) throw Error('拒绝解压异常文件或路径。');
      if (entry.fileName.endsWith('/')) continue;
      const dest = path.join(dir,...parts);
      await fs.promises.mkdir(path.dirname(dest),{recursive:true});
      const stream = await zip.openReadStreamPromise(entry);
      await pipeline(stream,fs.createWriteStream(dest,{flags:'wx'}),{signal});
    }
  } finally { zip.close(); }
  for (const name of ['HandWritingSimulator.exe','resources/app.asar']) {
    if (!fs.existsSync(path.join(dir,name))) throw Error('便携版文件不完整。');
  }
}

async function verifyFile(file,expectedSize,expectedSha,signal) {
  try {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile() || stat.size!==expectedSize) return false;
    const sha = createHash('sha256');
    for await (const chunk of fs.createReadStream(file)) {
      signal?.throwIfAborted();
      sha.update(chunk);
    }
    return sha.digest('hex')===expectedSha;
  } catch (err) {
    if (err?.name==='AbortError') throw err;
    return false;
  }
}

async function prepare(fetcher,release,line,parent,signal,report,cacheDir=null) {
  const folder = await fs.promises.mkdtemp(path.join(parent,'.hws-update-'));
  let partFile = path.join(folder,'download.zip.part');
  let archiveFile = partFile;
  try {
    if (cacheDir && /^[a-f0-9]{64}$/.test(release.asset.sha || '')) {
      await fs.promises.mkdir(cacheDir,{recursive:true});
      const cachedName = release.asset.sha + '.zip';
      const cachedFile = path.join(cacheDir,cachedName);
      partFile = path.join(cacheDir,release.asset.sha + '.zip.part');
      // Remove stale cached zips from older releases.
      for (const entry of await fs.promises.readdir(cacheDir).catch(()=>[])) {
        if (entry!==cachedName && /\.(zip|part)$/i.test(entry)) {
          await fs.promises.rm(path.join(cacheDir,entry),{force:true}).catch(()=>{});
        }
      }
      if (await verifyFile(cachedFile,release.asset.size,release.asset.sha,signal)) {
        report({percent:100,cached:true,unpacking:true});
        archiveFile = cachedFile;
      } else {
        await fs.promises.rm(cachedFile,{force:true}).catch(()=>{});
        await fs.promises.rm(partFile,{force:true}).catch(()=>{});
        await download(fetcher,release.asset,line,partFile,signal,percent=>report({percent}));
        await fs.promises.rename(partFile,cachedFile);
        report({unpacking:true});
        archiveFile = cachedFile;
      }
      await unpack(archiveFile,path.join(folder,'next'),signal);
      return folder;
    }
    await download(fetcher,release.asset,line,partFile,signal,percent=>report({percent}));
    report({unpacking:true});
    await unpack(partFile,path.join(folder,'next'),signal);
    await fs.promises.unlink(partFile);
    return folder;
  } catch (err) {
    if (cacheDir) await fs.promises.rm(partFile,{force:true}).catch(()=>{});
    await fs.promises.rm(folder,{recursive:true,force:true,maxRetries:3});
    throw err;
  }
}

function planUpdate(stage) {
  const root = path.dirname(stage);
  const nextRoot = path.join(stage,'next');
  const inventory = 'program-files.json';
  function list(dir) {
    const paths = JSON.parse(fs.readFileSync(path.join(dir,inventory),'utf8'));
    if (!Array.isArray(paths) || paths.length>12000 ||
        ![inventory,'HandWritingSimulator.exe','resources/app.asar'].every(p=>paths.includes(p)))
      throw Error('程序文件清单不完整。');
    for (const name of paths) {
      if (typeof name!=='string' || /[\\:*?"<>|\x00-\x1f]/.test(name) ||
          name.split('/').some(p=>!p || /[. ]$/.test(p)) ||
          (name.includes('/') && !/^(resources|locales)\//.test(name)) ||
          /^(userdata|\.hws-update-)/i.test(name))
        throw Error('程序文件清单包含不安全的路径。');
      let file = dir;
      for (const part of name.split('/')) {
        file = path.join(file,part);
        const stat = fs.lstatSync(file,{throwIfNoEntry:false});
        if (stat?.isSymbolicLink()) throw Error('程序目录中存在链接，停止更新。');
      }
      if (!fs.statSync(file).isFile()) throw Error('程序文件缺失。');
    }
    return paths;
  }
  const old = list(root), next = list(nextRoot);
  const known = new Set(old.map(n=>n.toLowerCase()));
  for (const name of next) {
    if (!known.has(name.toLowerCase()) && fs.existsSync(path.join(root,name)))
      throw Error('新程序文件与已有文件冲突，已保留原文件。');
    // A newly introduced subdirectory must not point outside the installation.
    let dir = path.dirname(path.join(root,name));
    while (dir!==root) {
      if (fs.lstatSync(dir,{throwIfNoEntry:false})?.isSymbolicLink()) throw Error('更新目标不能是链接。');
      dir = path.dirname(dir);
    }
  }
  return {old,next};
}

function launchWorker(stage) {
  const plan = planUpdate(stage);
  const worker = path.join(stage,'UpdateWorker.exe');
  fs.copyFileSync(path.join(path.dirname(stage),'resources','UpdateWorker.exe'),worker,fs.constants.COPYFILE_EXCL);
  const proc = require('node:child_process').spawn(worker,[],{
    windowsHide:true,detached:true,cwd:path.dirname(stage),stdio:['pipe','pipe','ignore']
  });
  return new Promise((resolve,reject)=>{
    const timer = setTimeout(()=>{ proc.kill(); reject(Error('更新进程启动超时。')); },15000);
    const fail = ()=>{ clearTimeout(timer); reject(Error('无法启动更新进程，已保留当前版本。')); };
    proc.once('error',fail);
    proc.once('exit',fail);
    proc.stdin.once('error',fail);
    proc.stdout.setEncoding('utf8');
    let reply = '';
    proc.stdout.on('data',chunk=>{
      reply += chunk;
      if (reply.trim()!=='READY') return;
      clearTimeout(timer);
      proc.stdout.destroy();
      proc.unref();
      resolve();
    });
    const encode = names=>Buffer.from(names.join('\n')).toString('base64');
    proc.stdin.end([process.pid,encode(plan.old),encode(plan.next),''].join('\n'));
  });
}

module.exports = {network,latest,probe,prepare,launchWorker,planUpdate,parseRelease,allowed,releases,sources};
