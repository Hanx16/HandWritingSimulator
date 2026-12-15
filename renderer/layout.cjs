'use strict';
const fs = require('node:fs');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const {chromium} = require('playwright-core');
const {parseDocument} = require('../desktop/markdown.cjs');

async function parse(file) {
  const blocks = parseDocument(fs.readFileSync(file,'utf8'),path.resolve(file));
  const browser = await chromium.launch({channel:'chrome',headless:true});
  try {
    const page = await browser.newPage();
    await page.goto(pathToFileURL(path.resolve(__dirname,'../desktop/mathjax_worker.html')).href);
    await page.evaluate(url=>window.__initMathJax(url),pathToFileURL(require.resolve('mathjax/es5/tex-svg-full.js')).href);
    return await page.evaluate(data=>window.__parseMarkdownToLayout(data),blocks);
  } finally {
    await browser.close();
  }
}
if (require.main === module) {
  parse(process.argv[2]).then(result=>fs.writeFileSync(process.argv[3],JSON.stringify(result)))
    .catch(err=>{console.error(err);process.exitCode=1;});
}
module.exports = {parse};
