'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const {allowed,parseRelease,latest,probe,prepare,planUpdate,releases} = require('../desktop/legacy-updates.cjs');

function zip(extra) {
  const code = [
    'import io, sys, zipfile',
    'buf = io.BytesIO()',
    'with zipfile.ZipFile(buf, "w") as z:',
    '    for name in sys.argv[1:]: z.writestr(name, "example")',
    'sys.stdout.buffer.write(buf.getvalue())'
  ].join('\n');
  return execFileSync('python',['-c',code,'HandWritingSimulator.exe','resources/app.asar',extra]);
}

async function test() {
  const bytes = zip('LICENSE.txt');
  const name = 'HandWritingSimulator-1.10.0-win.zip';
  const url = releases+'/download/v1.10/'+name;
  const asset = {name,state:'uploaded',browser_download_url:url,size:bytes.length,
    digest:'sha256:'+createHash('sha256').update(bytes).digest('hex')};
  const data = {draft:false,prerelease:false,tag_name:'v1.10',assets:[asset]};
  const target = await latest(async requested=>{
    const res = new Response(JSON.stringify(data));
    Object.defineProperty(res,'url',{value:requested});
    return res;
  },'1.9.9');
  assert(target.newer);
  assert(!parseRelease(data,'1.10.0').newer);
  assert(!parseRelease(data,'2.0.0').newer);
  for (const change of [{prerelease:true},{draft:true},{tag_name:'v2.0/../x'}])
    assert.throws(()=>parseRelease({...data,...change},'1.1.0'));
  for (const change of [{digest:null},{browser_download_url:'https://example.org'},{size:2**30}])
    assert.equal(parseRelease({...data,assets:[{...asset,...change}]},'1.1.0').asset,null);
  assert(allowed(url));
  assert(allowed('https://release-assets.githubusercontent.com/github-production-release-asset/123/file'));
  assert(allowed('https://objects.githubusercontent.com/github-production-release-asset-2e65be/123/file'));
  assert(allowed('https://ghproxy.net/'+url));
  for (const bad of ['https://ghproxy.net/http://localhost','https://github.com.evil.invalid/test',
    'http://github.com/','https://127.0.0.1/','https://github.com@127.0.0.1/','file:///tmp/a'])
    assert(!allowed(bad));
  const routes = await probe(async u=>new Response(u===url ? bytes : '<html>'),target.asset);
  assert(routes[0].ms!==null && routes.slice(1).every(r=>r.ms===null));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sim-update-test-'));
  try {
    const run = (payload,release=target,line='GitHub',signal=new AbortController().signal)=>
      prepare(async ()=>new Response(payload),release,line,dir,signal,()=>{});
    await assert.rejects(run(bytes,target,'https://localhost'),/未知/);
    await assert.rejects(run(Buffer.alloc(bytes.length)),/SHA-256/);
    await assert.rejects(run(bytes.subarray(0,3)),/SHA-256/);
    await assert.rejects(run(bytes,target,'GitHub',AbortSignal.abort()),{name:'AbortError'});
    for (const extra of ['../escape','userdata/test','D:/escape','aux.txt','file:stream']) {
      const bad = zip(extra);
      await assert.rejects(run(bad,{...target,asset:{...target.asset,size:bad.length,
        sha:createHash('sha256').update(bad).digest('hex')}}));
    }
    assert.deepEqual(fs.readdirSync(dir),[]);
    const folder = await run(bytes,target,'ghproxy.net');
    assert.equal(fs.readFileSync(path.join(folder,'next','HandWritingSimulator.exe'),'utf8'),'example');
    assert(!fs.existsSync(path.join(folder,'download.zip.part')));

    // Verify local update cache reuse, stale pruning, and corrupt cache recovery
    const cacheDir = path.join(dir,'cache');
    fs.mkdirSync(cacheDir,{recursive:true});
    fs.writeFileSync(path.join(cacheDir,'0'.repeat(64)+'.zip'),'stale');
    let fetchCalls = 0;
    const countingFetch = async ()=>{ fetchCalls++; return new Response(bytes); };
    const folder1 = await prepare(countingFetch,target,'GitHub',dir,new AbortController().signal,()=>{},cacheDir);
    assert.equal(fetchCalls,1);
    assert(!fs.existsSync(path.join(cacheDir,'0'.repeat(64)+'.zip')));
    assert(fs.existsSync(path.join(cacheDir,target.asset.sha+'.zip')));
    fs.rmSync(folder1,{recursive:true,force:true});

    let sawCached = false;
    const folder2 = await prepare(countingFetch,target,'GitHub',dir,new AbortController().signal,e=>{ if (e.cached) sawCached=true; },cacheDir);
    assert.equal(fetchCalls,1,'Expected cached zip reuse without re-downloading');
    assert(sawCached);
    assert.equal(fs.readFileSync(path.join(folder2,'next','HandWritingSimulator.exe'),'utf8'),'example');
    fs.rmSync(folder2,{recursive:true,force:true});

    // Corrupt cached zip should automatically re-download and verify
    fs.writeFileSync(path.join(cacheDir,target.asset.sha+'.zip'),Buffer.alloc(bytes.length));
    const folder3 = await prepare(countingFetch,target,'GitHub',dir,new AbortController().signal,()=>{},cacheDir);
    assert.equal(fetchCalls,2);
    assert.equal(fs.readFileSync(path.join(folder3,'next','HandWritingSimulator.exe'),'utf8'),'example');
    fs.rmSync(folder3,{recursive:true,force:true});

    // Compile UpdateWorker.cs on Windows to ensure .NET 4.x compatibility
    if (process.platform==='win32') {
      const compiler = path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
      if (fs.existsSync(compiler)) {
        const outExe = path.join(dir,'UpdateWorker.exe');
        execFileSync(compiler,['/nologo','/target:winexe','/optimize+','/out:'+outExe,path.join(__dirname,'..','desktop','UpdateWorker.cs')],{windowsHide:true});
        assert(fs.statSync(outExe).size > 0);
      }
    }

    if (process.argv[2]) {
      // Use the actual v1 installer against the v2 ZIP without launching or modifying an installation.
      const archive=fs.readFileSync(process.argv[2]);
      const meta={asset:{size:archive.length,sha:createHash('sha256').update(archive).digest('hex'),url}};
      const stage=await run(archive,meta);
      fs.mkdirSync(path.join(dir,'resources'));
      const inventory=['program-files.json','HandWritingSimulator.exe','resources/app.asar','chrome_100_percent.pak'];
      for(const name of inventory)fs.writeFileSync(path.join(dir,name),'legacy');
      fs.writeFileSync(path.join(dir,'program-files.json'),JSON.stringify(inventory));
      const plan=planUpdate(stage);
      assert(plan.next.includes('resources/app.asar')&&!plan.next.includes('chrome_100_percent.pak'));
      console.log('Legacy updater accepted Tauri files and planned removal of Chromium');
    }
    console.log('Release validation, probes, integrity, cache reuse, worker compile and isolated extraction OK');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
}
test().catch(err=>{console.error(err);process.exitCode=1;});
