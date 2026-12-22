'use strict';
// electron-builder runs this in a fresh output tree, before the first launch.
const fs = require('node:fs');
const path = require('node:path');

// Keep the same JSONL interface for training and rendering. Only the package
// copy is reduced, never the original checkout or a user's custom prior.
function packagePrior(appOutDir) {
  const dir = 'experiments/priors/makemeahanzi';
  const source = fs.readFileSync(path.join(__dirname,'..',dir,'graphics.txt'),'utf8');
  const date = new Date().toISOString().slice(0,10);
  const rows = source.trim().split(/\r?\n/).map((line,i)=>{
    const {character,medians} = JSON.parse(line);
    const notice = i === 0 ? {
      _notice: 'HandWritingSimulator ' + date + ' UTC: reduced MakeMeAHanzi to character and medians. Arphic Public License, see COPYING and APL/.'
    } : {};
    return JSON.stringify({...notice,character,medians});
  });
  fs.writeFileSync(path.join(appOutDir,'resources',dir,'graphics.txt'),rows.join('\n')+'\n');
}

module.exports = async ({appOutDir})=>{
  packagePrior(appOutDir);
  const compiler = path.join(process.env.SystemRoot,'Microsoft.NET','Framework64','v4.0.30319','csc.exe');
  require('node:child_process').execFileSync(compiler,[
    '/nologo','/target:winexe','/optimize+','/out:'+path.join(appOutDir,'resources','UpdateWorker.exe'),
    path.join(__dirname,'UpdateWorker.cs')
  ],{windowsHide:true});
  const name = 'program-files.json';
  const files = fs.readdirSync(appOutDir,{recursive:true,withFileTypes:true})
    .filter(e=>e.isFile())
    .map(e=>path.relative(appOutDir,path.join(e.parentPath,e.name)).split(path.sep).join('/'))
    .filter(p=>p!==name);
  if (files.some(p=>/^userdata(\/|$)/i.test(p))) throw Error('Build directory contains user data');
  fs.writeFileSync(path.join(appOutDir,name),JSON.stringify([...files.sort(),name]));
};
