'use strict';
// The CLI and Tauri resolve external figures against the original document.
const fs = require('node:fs');
const path = require('node:path');
function localSvg(name, sourcePath) {
  if (!sourcePath) throw Error('引用 SVG 时请先打开所在的 Markdown 文件，或直接插入 SVG 代码块');
  if (!/\.svg$/i.test(name) || path.isAbsolute(name) || /[:?#\0]/.test(name) ||
      name.split(/[\\/]/).includes('..')) throw Error('仅可引用文档目录内的相对 .svg 路径');
  const root = fs.realpathSync(path.dirname(path.resolve(sourcePath)));
  const file = fs.realpathSync(path.join(root, name));
  const rel = path.relative(root, file);
  if (rel.startsWith('..') || path.isAbsolute(rel) || !/\.svg$/i.test(file)) throw Error('SVG 路径超出文档目录');
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('SVG 文件需小于 1 MiB');
  return fs.readFileSync(file, 'utf8');
}

const parser = require('./parse.cjs');
module.exports = {parseDocument: (source, file) => parser.parseDocument(source, file, localSvg)};
