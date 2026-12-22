'use strict';
const fs = require('node:fs');
const path = require('node:path');
process.chdir(__dirname);
fs.mkdirSync('dist',{recursive:true});
for (const file of ['icon.png','mathjax_worker.html','figures.js','renderer/app.js','renderer/index.html','renderer/style.css']) {
  fs.copyFileSync(file, path.join('dist',path.basename(file)));
}
fs.copyFileSync('../renderer/node_modules/mathjax/es5/tex-svg-full.js','dist/mathjax.js');
fs.writeFileSync('dist/tasks.json',JSON.stringify(require('../capture/tasks.cjs')));
require('esbuild').buildSync({entryPoints:['renderer/bridge.js'],bundle:true,outfile:'dist/bridge.js',platform:'browser'});
