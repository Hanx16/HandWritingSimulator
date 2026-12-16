'use strict';

// Keep topology separate from geometry. The renderer measures the selected
// handwriting before deciding where the frames and their ports belong.
function block(lines, start) {
  const labels = [];
  const seen = new Set();
  let channels, loop, input, output;
  function fail(line, reason) { throw Error('第 '+line+' 行：'+reason); }
  function label(value,line) {
    let s = value.trim();
    if (s.startsWith('$') && s.endsWith('$')) s = s.slice(1,-1).trim();
    if (!s || s.length>80 || /[$|→]|->/.test(s))
      fail(line,'框图标签请用短文字或单个公式，模块间用 ->，并联支路间用 |');
    const content = /[\u3400-\u9fff]/.test(s) ? {text:s} : {tex:s};
    return labels.push({...content,anchor:'middle',block:true,size:30})-1;
  }
  function branch(value,line,kind) {
    let sign = '+';
    let s = value.trim();
    if (s.startsWith('->')) fail(line,'箭头前缺少模块');
    if (kind!=='series') {
      sign = kind==='feedback' ? '-' : '+';
      if (/^[+−-]/.test(s)) {
        sign = s[0]==='+' ? '+' : '-';
        s = s.slice(1).trim();
      }
      if (/^[+−-]/.test(s)) fail(line,'支路开头只能写一个正负号');
      if (s==='1' || s==='$1$') return {sign,boxes:[]};
    }
    const parts = s.split(/->|→/);
    if (parts.length>4) fail(line,'每条支路最多串联 4 个模块');
    return {sign,boxes:parts.map(part=>label(part,line))};
  }
  lines.forEach((raw,index)=>{
    if (!raw.trim()) return;
    const line = start+index+1;
    const match = /^(series|parallel|feedback|input|output)\s*[:：]\s*(.+)$/i.exec(raw.trim());
    if (!match) fail(line,'block 支持 series、parallel、feedback、input 和 output，键和值用冒号分隔');
    const key = match[1].toLowerCase(), value = match[2];
    if (seen.has(key)) fail(line,key+' 只能写一行');
    seen.add(key);
    if (key==='input') input = label(value,line);
    else if (key==='output') output = label(value,line);
    else if (key==='feedback') loop = branch(value,line,key);
    else {
      if (channels) fail(line,'前向通路请选择 series 或 parallel，支路内可用 -> 串联');
      const parts = value.split('|');
      if (key==='parallel' && (parts.length<2 || parts.length>3)) fail(line,'parallel 用 | 分隔 2 至 3 条支路');
      if (key==='series' && parts.length!==1) fail(line,'并联请用 parallel');
      channels = parts.map(part=>branch(part,line,key));
    }
  });
  if (!channels) fail(start,'block 需要 series 或 parallel 前向通路');
  input ??= label('x(t)',start);
  output ??= label('y(t)',start);
  return {labels,channels,loop,input,output};
}

module.exports = {block};
