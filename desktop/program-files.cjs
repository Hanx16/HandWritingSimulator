'use strict';
// electron-builder runs this in a fresh output tree, before the first launch.
const fs = require('node:fs');
const path = require('node:path');

module.exports = async ({appOutDir})=>{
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
