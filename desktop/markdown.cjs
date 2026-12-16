'use strict';
// Both the CLI and Electron resolve external figures against the original document.
const fs = require('node:fs');
const path = require('node:path');
const { circuit } = require('./circuit.cjs');
const { plot } = require('./plot.cjs');
const { block } = require('./block.cjs');
const diagrams = {circuit, plot, block, svg:lines=>lines.join('\n')};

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

function parseDocument(source, sourcePath) {
  const input = source.split(/\r?\n/);
  const blocks = [];
  for (let i = 0; i < input.length; i++) {
    const raw = input[i], line = i + 1, s = raw.trim();
    if (!s) continue;
    const header = /^```(svg|circuit|plot|block)(?:\s+width=(\d+))?$/i.exec(s);
    if (header) {
      const type = header[1].toLowerCase(), width = header[2] ? Number(header[2]) : null;
      if (width !== null && (width < 160 || width > 1400)) throw Error('第 '+line+' 行：width 范围为 160–1400 像素');
      const body = [];
      while (++i < input.length && input[i].trim() !== '```') body.push(input[i]);
      if (i === input.length) throw Error('第 '+line+' 行：'+type+' 代码块缺少结束标记 ```');
      const payload = diagrams[type](body,line,width);
      blocks.push({type, line, width, payload});
    } else if (/^```/.test(s)) {
      throw Error('第 '+line+' 行：只支持 ```plot、```block、```svg 或 ```circuit，可选 width=800。请去掉外层 Markdown 围栏');
    } else if (s.startsWith('![')) {
      const image = /^!\[[^\]]*\]\((.+)\)$/.exec(s);
      if (!image) throw Error('第 '+line+' 行：SVG 图片引用需单独占一行');
      try {
        blocks.push({type:'svg', line, payload:localSvg(image[1].trim(), sourcePath)});
      } catch (err) {
        throw Error('第 '+line+' 行：'+(err.code ? '无法读取本地 SVG '+image[1] : err.message));
      }
    } else {
      if (raw.split('$').length % 2 !== 1) throw Error('第 '+line+' 行的行内公式 $ 符号未成对，请检查后重试。');
      blocks.push({type:'text', line, payload:raw});
    }
  }
  return blocks;
}
module.exports = {parseDocument};
