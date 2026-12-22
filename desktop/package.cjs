'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {version} = require('./package.json');
const root = path.resolve(__dirname,'..');
const output = path.join(root,'release','tauri');
const engine = process.env.HWS_ENGINE_EXE || path.join(root,'renderer','native','target','release','render_v2.exe');
const archive = path.join(output,'HandWritingSimulator-'+version+'-win.zip');

// The 1.x updater checks for an ASAR even though WebView2 assets live in the EXE.
// Store only a version manifest, with Chromium pickle framing for old readers.
function legacyManifest() {
  const payload = Buffer.from(JSON.stringify({name:'handwriting-simulator-desktop',version,runtime:'tauri'}));
  const header = Buffer.from(JSON.stringify({files:{'package.json':{offset:'0',size:payload.length}}}));
  const size = (header.length+3)&~3;
  const pickle = Buffer.alloc(16+size);
  [4,size+8,size+4,header.length].forEach((n,i)=>pickle.writeUInt32LE(n,i*4));
  header.copy(pickle,16);
  return Buffer.concat([pickle,payload]);
}

async function pack() {
  if (require('./src-tauri/tauri.conf.json').version!==version) throw Error('Tauri version mismatch');
  if (!fs.existsSync(engine)) throw Error('Build the Rust renderer first (npm run build:native).');
  fs.mkdirSync(output,{recursive:true});
  const folder=fs.mkdtempSync(path.join(output,'win-'));
  const resources=path.join(folder,'resources');
  const copy=(from,to)=>fs.cpSync(path.resolve(root,from),path.resolve(folder,to),{recursive:true});
  copy('desktop/src-tauri/target/release/HandWritingSimulator.exe','HandWritingSimulator.exe');
  for(const [from,to] of [['AI_PROMPT.md','AI_PROMPT.md'],['docs/PLOT_PROMPT.md','PLOT_PROMPT.md'],
      ['docs/USER_GUIDE.md','使用指南.md'],['LICENSE','LICENSE.txt'],['desktop/icon.ico','resources/icon.ico'],
      ['assets/paper_ruled.png','resources/assets/paper_ruled.png'],
      ['models/release_profiles/builtin_kaiti.json','resources/models/profiles/builtin_kaiti.json'],
      ['renderer/node_modules/mathjax/LICENSE','resources/mathjax/LICENSE'],
      [engine,'resources/engine/render_v2/render_v2.exe'],
      ['renderer/native/THIRD_PARTY.txt','resources/engine/render_v2/THIRD_PARTY.txt']]) copy(from,to);
  for (const name of ['train_pipeline.py','split_a_cvae.py','split_b_unseen.py'])
    copy('experiments/'+name,'resources/training/'+name);
  for (const file of ['COPYING','APL']) {
    const rel='experiments/priors/makemeahanzi/'+file;
    copy(rel,'resources/'+rel);
  }
  fs.writeFileSync(path.join(resources,'app.asar'),legacyManifest());
  await require('./program-files.cjs')({appOutDir:folder});
  console.log('Portable directory:',folder);
  execFileSync(process.env.HWS_PYTHON || 'python',[path.join(root,'scripts/check_release.py'),archive,'--pack',folder],{stdio:'inherit',windowsHide:true});
}
pack().catch(e=>{console.error(e);process.exitCode=1;});
