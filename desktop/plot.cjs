'use strict';
const {sampleFunction} = require('./plot-function.cjs');

// Work in mathematical coordinates until the final projection to the drawing plane.
const magnitude = /(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?/i.source;
const number = '[+-]?'+magnitude;
const pair = new RegExp('\\(\\s*('+number+')\\s*,\\s*('+number+')\\s*\\)','iy');
const impulsePair = /\(([^,()]+),([^,()]+)\)/y;
const scalar = new RegExp('^([+-]?)('+magnitude+')?(\\*?pi)?(?:/('+magnitude+'))?$','i');

function impulseNumber(raw,line) {
  const match = scalar.exec(raw.trim().replaceAll('π','pi').replace(/\s*([*/])\s*/g,'$1'));
  if (!match || (!match[2] && (!match[3] || match[3].startsWith('*'))))
    throw Error('第 '+line+' 行：冲激位置和权重请写数值、分数或 pi 的倍数，如 -2*pi、pi/2');
  const [,sign,factor,pi,divisor] = match;
  const n = (sign==='-'?-1:1)*Number(factor || 1)*(pi?Math.PI:1)/Number(divisor || 1);
  if (!Number.isFinite(n) || Math.abs(n)>1e12 || !Number.isFinite(Number(divisor || 1)))
    throw Error('第 '+line+' 行：冲激数值超出范围');
  return n;
}

function parseTrain(value,line,remaining) {
  const fields = value.replaceAll('−','-').split(/[,，]/);
  if (fields.length<3 || fields.length>4) throw Error('第 '+line+' 行：请写 train: 起点, 终点, 间隔, 可选权重');
  const [start,end,step,weight=1] = fields.map(s=>impulseNumber(s,line));
  if (start>end || step<=0) throw Error('第 '+line+' 行：冲激串终点不能小于起点，间隔必须为正');
  const count = Math.floor((end-start)/step+1e-10)+1;
  if (count>remaining) throw Error('第 '+line+' 行：每张图最多 512 个点，请缩短冲激串');
  return Array.from({length:count},(_,i)=>{
    const t = start+i*step;
    return [Math.abs(t)<step*1e-12 ? 0 : t,weight];
  });
}

function parsePoints(value, line, remaining, impulse=false) {
  const points = [];
  const normalized = value.replaceAll('，',',').replaceAll('−','-');
  const gap = /\s*,?\s*/y;
  const pattern = impulse ? impulsePair : pair;
  let i = 0;
  while (i<normalized.length) {
    if (points.length>=remaining) throw Error('第 '+line+' 行：每张图最多 512 个点，请简化数据');
    pattern.lastIndex = i;
    const match = pattern.exec(normalized);
    if (!match) throw Error('第 '+line+' 行：请用 (x,y) 坐标对，例如 (-1,0), (0,2)');
    const point = impulse ? [impulseNumber(match[1],line),impulseNumber(match[2],line)] : [+match[1],+match[2]];
    if (point.some(n=>!Number.isFinite(n) || Math.abs(n)>1e12))
      throw Error('第 '+line+' 行：坐标超出范围');
    points.push(point);
    gap.lastIndex = pattern.lastIndex;
    gap.exec(normalized);
    i = gap.lastIndex;
  }
  return points;
}

function axis(values,limit,forceZero,line,roundExtremes=false) {
  let min = Math.min(...values), max = Math.max(...values);
  // Keep the origin for waveforms. For a small interval far from zero, put the
  // other axis outside the data instead of crushing all the points together.
  const offset = !forceZero && min!==max && (min>2*(max-min) || -max>2*(max-min));
  if (!offset) {
    min = Math.min(min,0);
    max = Math.max(max,0);
  }
  if (min===max) max = 1;
  let span = max-min;
  if (span<1e-12) throw Error('第 '+line+' 行：坐标间隔过小，请换用更合适的单位');
  const distinct = [...new Set(values)].sort((a,b)=>a-b);
  const ticks = [];
  const spacing = span/limit;
  if (distinct.length<=limit+1) {
    // Prefer the actual breakpoints. Reserve the origin and both extremes first.
    const priority = [distinct[0],distinct.at(-1),...distinct.slice(1,-1)];
    for (const v of priority) {
      if (!offset && Math.abs(v)<spacing*0.76) continue;
      if (ticks.every(other=>Math.abs(other-v)>=spacing*0.76)) ticks.push(v);
    }
    ticks.sort((a,b)=>a-b);
  } else {
    const unit = 10**Math.floor(Math.log10(spacing));
    const step = [1,2,2.5,5,10].find(k=>k*unit>=spacing)*unit;
    if (roundExtremes) {
      // Show the nearby limiting value, e.g. 1 for 1-exp(-t) on [0,5].
      const lo = Math.floor(min/step)*step, hi = Math.ceil(max/step)*step;
      if (min-lo<step*0.1) min = lo;
      if (hi-max<step*0.1) max = hi;
      span = max-min;
    }
    const first = Math.ceil(min/step-1e-9);
    for (let j=0;j<=limit+1;j++) {
      const value = (first+j)*step;
      if (value>max+step*1e-9) break;
      if (!offset && value===0) continue; // The origin has its own label.
      ticks.push(+value.toPrecision(12));
    }
  }
  return {min,span,ticks,offset};
}

// Radian intervals such as [-pi,pi] are easier to read in multiples of pi.
function radianTicks({min,span,offset}) {
  const unit = Math.PI/4;
  const step = [1,2,4,8,16,32].find(k=>k*unit>=span/6);
  if (!step || span<Math.PI/2 || offset) return null;
  const ticks = [];
  for (let i=Math.ceil(min/(step*unit)-1e-9);i*step*unit<=min+span+1e-9;i++) {
    if (!i) continue;
    const k = Math.abs(i)*step;
    const divisor = k%4===0 ? 4 : k%2===0 ? 2 : 1;
    const tex = (i<0 ? '-' : '')+(k===divisor ? '' : k/divisor)+'\\pi'+(divisor===4 ? '' : '/'+4/divisor);
    ticks.push([i*step*unit,{tex}]);
  }
  return ticks;
}

function spectralLabel(value) {
  // Keep common angular frequencies and Fourier weights in exact pi notation.
  for (const d of [1,2,3,4,6,8,12]) {
    const n = Math.round(Math.abs(value)*d/Math.PI);
    if (n>0 && Math.abs(Math.abs(value)-n*Math.PI/d)<1e-12*Math.abs(value))
      return {tex:(value<0?'-':'')+(n===1?'':n)+'\\pi'+(d===1?'':'/'+d)};
  }
  return {text:String(+value.toPrecision(10))};
}

function plot(lines, start, width) {
  const titles = {}, series = [];
  const impulses = new Map();
  let count = 0, functions = 0, variable;
  for (const [index,raw] of lines.entries()) {
    const line = start+index+1;
    if (!raw.trim()) continue;
    const match = /^(xlabel|ylabel|points|stem|fn|open|closed|impulse|train)\s*[:：]\s*(.+)$/i.exec(raw.trim());
    if (!match) throw Error('第 '+line+' 行：plot 支持 xlabel、ylabel、fn、points、stem、open、closed、impulse 和 train，键和值用冒号分隔');
    const key = match[1].toLowerCase(), value = match[2].trim();
    if (key==='xlabel' || key==='ylabel') {
      if (titles[key] || value.length>80 || (value.includes('$') && !/^\$[^$]+\$$/.test(value)))
        throw Error('第 '+line+' 行：每个轴只写一个短标签，可用纯文字或一条 $公式$');
      titles[key] = value.startsWith('$') ? {tex:value.slice(1,-1)} : {text:value};
    } else if (key==='fn') {
      if (++functions>4) throw Error('第 '+line+' 行：每张图最多 4 条 fn 曲线');
      const curve = sampleFunction(value,line);
      variable ||= curve.variable;
      series.push({key,...curve});
    } else if (key==='impulse' || key==='train') {
      const points = key==='train' ? parseTrain(value,line,512-count) : parsePoints(value,line,512-count,true);
      count += points.length;
      for (const [position,weight] of points) {
        const t = +position.toPrecision(14);
        const previous = impulses.get(t) || 0;
        const total = previous+weight;
        if (Math.abs(total)>1e12) throw Error('第 '+line+' 行：冲激权重之和超出范围');
        impulses.set(t,Math.abs(total)<=Number.EPSILON*(Math.abs(previous)+Math.abs(weight)) ? 0 : total);
      }
    } else {
      const points = parsePoints(value,line,512-count);
      if (key==='points' && points.length<2) throw Error('第 '+line+' 行：一条折线至少需要两个点');
      count += points.length;
      series.push({key,points});
    }
  }
  const impulseOnly = impulses.size>0 && !series.length;
  if (impulses.size) {
    series.push({key:'impulse',points:[...impulses]});
    if (!titles.xlabel && !variable) titles.xlabel = {text:'t'};
  }
  if (!series.length) throw Error('第 '+start+' 行：plot 需要函数、折线、序列、冲激或坐标点');
  if (variable && !titles.xlabel) titles.xlabel = {text:variable};
  const all = series.flatMap(s=>s.points);
  // For a piecewise waveform label the actual breaks, not arbitrary sample times.
  const piecewise = series.length>1 && series.some(s=>s.ends || s.key==='open' || s.key==='closed');
  const horizontal = piecewise ? series.flatMap(s=>s.key==='fn' ? [s.points[0],s.points.at(-1)] : s.points) : all;
  // A short list of explicit boundaries can use the space next to zero
  // (about 41 drawing units minimum), with label avoidance in the renderer.
  const tickLimit = piecewise && horizontal.length<=10 ? 10 : functions ? 6 : 8;
  const x = axis(horizontal.map(p=>p[0]),tickLimit,false,start);
  const y = axis(all.map(p=>p[1]),5,impulses.size>0 || series.some(s=>s.key==='stem'),start,functions>0);
  if (impulseOnly && impulses.size===1 && impulses.has(0)) {
    x.min = -1;
    x.span = 2;
  }
  // Shorter axes keep tick labels legible in a compact notebook sketch.
  const [w,h] = impulseOnly ? [impulses.size===1 ? 380 : 540, y.min<0 && y.min+y.span>0 ? 236 : 168]
                            : width > 640 ? [640,300] : [540,240];
  const X = u=>w*((u-x.min)/x.span), Y = v=>h*(1-(v-y.min)/y.span);
  const ox = x.offset ? -42 : X(0), oy = y.offset ? h+42 : Y(0);
  const paths = [], labels = [];
  const stroke = (role,points)=>paths.push({role,points});
  const label = (x,y,anchor,size,content,alternate)=>labels.push({x,y,anchor,size,...content,alternate});
  function arrow(a,b,dx,dy,role='axis') {
    stroke(role,[a,b]);
    const [u,v] = b;
    stroke('arrow',[[u-dx+dy/2,v-dy-dx/2],b,[u-dx-dy/2,v-dy+dx/2]]);
  }
  arrow([Math.min(-30,ox-20),oy],[w+62,oy],20,0);
  // At zero a second upward arrow would look like a second impulse.
  const central = impulseOnly && impulses.get(0);
  if (!central) arrow([ox,Math.max(h+30,oy+20)],[ox,-58],0,-20);
  if (titles.xlabel) label(w+78,oy,'start',30,titles.xlabel);
  if (titles.ylabel) {
    if (central>0) label(ox,Y(central)-72,'middle',30,titles.ylabel);
    else label(ox+22,central<0 ? oy-36 : -52,'start',30,titles.ylabel);
  }
  if (!x.offset && !y.offset) {
    const crowded = !impulses.size && piecewise && x.ticks.some(v=>Math.abs(X(v)-ox)<75);
    const dy = impulses.get(0)<0 ? -26 : 26;
    label(ox-14,oy+dy,'end',23,{text:'0',crowdedOrigin:crowded},[ox+14,oy+dy,'start']);
  }
  const radians = series.some(s=>s.piAxis) && radianTicks(x);
  for (const [v,content] of radians || x.ticks.map(v=>[v,impulses.size ? spectralLabel(v) : {text:String(v)}])) {
    const u = X(v);
    const side = impulses.get(v)<0 ? -1 : 1;
    if (!impulses.get(v)) stroke('tick',[[u,oy],[u,oy+10]]);
    label(u,oy+side*33,'middle',23,content,[u,oy-side*29,'middle']);
  }
  for (const v of impulseOnly ? [] : y.ticks) {
    const u = Y(v);
    stroke('tick',[[ox-10,u],[ox,u]]);
    label(ox-19,u,'end',23,{text:String(v)},[ox+18,u,'start']);
  }
  // Paint markers last so even an axis or a later trace cannot fill a hole.
  // At a shared endpoint the included value takes precedence over the limit.
  const markers = new Map();
  function mark(kind,[u,v]) {
    const a = X(u), b = Y(v);
    const id = a.toFixed(6)+','+b.toFixed(6);
    if (!markers.has(id) || kind==='closed') markers.set(id,{kind,a,b});
  }
  for (const {key,points,ends} of series) {
    if (key==='impulse') {
      let lastLabel = -Infinity;
      for (const [u,v] of points.sort((a,b)=>a[0]-b[0])) {
        if (!v) continue;
        const a = X(u), b = Y(v), sign = Math.sign(v);
        const head = Math.min(21,Math.abs(b-oy)*0.6,w/points.length*0.65);
        arrow([a,oy],[a,b],0,-sign*head,'impulse');
        if (a-lastLabel>=54) {
          label(a,b-sign*26,'middle',23,spectralLabel(v),[a+17,b,'start']);
          lastLabel = a;
        }
      }
    } else if (key==='open' || key==='closed') {
      for (const point of points) mark(key,point);
    } else if (key!=='stem') {
      stroke('trace',points.map(([u,v])=>[X(u),Y(v)]));
      if (ends) {
        mark(ends[0],points[0]);
        mark(ends[1],points.at(-1));
      }
    } else {
      for (const [u,v] of points) {
        const a=X(u), b=Y(v);
        if (v!==0) stroke('stem',[[a,oy],[a,b]]);
        paths.push({role:'dot',fill:true,points:Array.from({length:16},(_,i)=>
          [a+6*Math.cos(i*Math.PI/8),b+6*Math.sin(i*Math.PI/8)])});
      }
    }
  }
  for (const {kind,a,b} of markers.values()) {
    const r = kind==='open' ? 8 : 7;
    paths.push({role:kind,fill:kind==='closed',points:Array.from({length:25},(_,i)=>
      [a+r*Math.cos(i*Math.PI/12), b+r*Math.sin(i*Math.PI/12)])});
  }
  return {paths,labels};
}

module.exports = {plot};
