'use strict';

const iconShapes = {
  check: 'M3 12 L9 18 L21 5',
  'arrow-right': 'M2 12 H22 M14 4 L22 12 L14 20',
  'triangle-alert': 'M12 2 L23 21 H1 Z M12 9 V14 M12 17 V18',
  lightbulb: 'M9 17 C9 14 5 13 5 8 A7 7 0 1 1 19 8 C19 13 15 14 15 17 Z M9 20 H15 M11 23 H13',
  star: 'M12 1 L15 9 L23 9 L17 14 L19 22 L12 17 L5 22 L7 14 L1 9 L9 9 Z',
  heart: 'M12 21 C-10 7 7 -2 12 7 C17 -2 34 7 12 21 Z',
  cross: 'M4 4 L20 20 M4 20 L20 4'
};
function inlineIcon(name) {
  if (!Object.hasOwn(iconShapes,name)) throw Error('未知图标 '+name+'，可用 '+Object.keys(iconShapes).join('、'));
  return {icon:name, ...readSVG('<svg viewBox="0 0 24 24"><path d="'+iconShapes[name]+'"/></svg>',40)};
}

const ns = 'http://www.w3.org/2000/svg';
const geometry = {
  path:['d'], polyline:['points'], polygon:['points'], circle:['cx','cy','r'],
  ellipse:['cx','cy','rx','ry'], rect:['x','y','width','height','rx','ry'],
  line:['x1','y1','x2','y2']
};
const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?(?:px)?$/i;
function number(raw,fallback) {
  if (raw == null) return fallback;
  if (!numeric.test(raw.trim())) throw Error('只支持数字或 px 单位，收到 '+raw);
  return parseFloat(raw);
}

// Separate move commands before sampling so disconnected paths never acquire a bridge.
function* contours(el) {
  if (el.localName !== 'path') { yield el; return; }
  let last = {x:0,y:0};
  const data = (el.getAttribute('d') || '').trim();
  if (!/^[mM]/.test(data)) throw Error('path 必须从 M 或 m 开始');
  for (let part of data.split(/(?=[mM])/)) {
    if (part.startsWith('m')) {
      const pair = /^m\s*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)[\s,]*([-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?)/i.exec(part);
      if (!pair) throw Error('无效的相对移动命令');
      // Subsequent pairs after m are relative line commands.
      const tail = part.slice(pair[0].length).replace(/^[,\s]+/,'');
      part = 'M'+(last.x+Number(pair[1]))+' '+(last.y+Number(pair[2]))+' '+(/^[.+\d-]/.test(tail)?'l':'')+tail;
    }
    el.setAttribute('d',part);
    last = el.getPointAtLength(el.getTotalLength());
    yield el;
  }
}

// Only open a triangular arrowhead when a separate shaft actually reaches its tip.
function openArrows(paths) {
  const distance = (a,b) => Math.hypot(a[0]-b[0],a[1]-b[1]);
  const ends = new Map();
  const key = ([x,y]) => Math.round(x*10)+','+Math.round(y*10);
  for (const {points,vertices} of paths) {
    for (const step of [1,-1]) {
      const origin=step===1 ? 0 : points.length-1;
      const end=points[origin];
      const k=key(end);
      if (vertices && ends.has(k)) continue;
      for (let i=origin+step; i>=0 && i<points.length; i+=step) {
        if (distance(points[i],end)>3) {
          ends.set(k,{dir:points[i],points});
          break;
        }
      }
    }
  }
  for (const path of paths) {
    const triangle = path.vertices;
    delete path.vertices;
    if (!triangle) continue;
    for (let i=0; i<3; i++) {
      const tip=triangle[i], a=triangle[(i+1)%3], b=triangle[(i+2)%3];
      const hit=ends.get(key(tip));
      if (!hit || hit.points===path.points) continue;
      const shaft=hit.dir;
      const u=(a[0]+b[0])/2-tip[0], v=(a[1]+b[1])/2-tip[1];
      const dx=shaft[0]-tip[0], dy=shaft[1]-tip[1];
      if (u*dx+v*dy < 0.95*Math.hypot(u,v)*Math.hypot(dx,dy)) continue;
      if (distance(a,b)>2*Math.hypot(u,v)) continue;
      Object.assign(path,{role:'arrow',points:[a,tip,b],fill:false});
      break;
    }
  }
}

function readSVG(source, width) {
  if (source.length > 1048576 || /<!DOCTYPE|<!ENTITY|<\?(?!xml\s)/i.test(source))
    throw Error('请使用小于 1 MiB 的静态 SVG，去掉 DTD、实体声明与外部引用');
  const doc = new DOMParser().parseFromString(source,'image/svg+xml');
  const root = doc.documentElement;
  if (doc.querySelector('parsererror') || root.localName !== 'svg') throw Error('SVG XML 格式错误，请检查根标签和闭合标签');
  const box = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (box && (box.length!==4 || !box.every(Number.isFinite) || box[2]<=0 || box[3]<=0))
    throw Error('viewBox 需要四个数字，宽高必须为正');
  const reference = box ? box[2] : number(root.getAttribute('width'),width);
  if (!(reference>0)) throw Error('SVG 宽度必须为正');
  const paths = [], labels = [];
  const scratch = document.createElementNS(ns,'svg');
  scratch.style.position = 'absolute';
  scratch.style.visibility = 'hidden';
  let budget = 100000;
  function visit(node,parent,font,anchor,fill,depth) {
    const tag = node.localName;
    if (['title','desc'].includes(tag)) return;
    if (depth>48 || !(node===root || tag==='g' || tag==='text' || Object.hasOwn(geometry,tag)))
      throw Error('不支持 SVG 元素 <'+tag+'> 或嵌套过深，请展开为基础路径');
    for (const a of node.attributes) {
      if (/^(?:on|href$|src$|marker|clip-path|mask$|filter$)/i.test(a.localName) || /url\s*\(/i.test(a.value))
        throw Error('不支持 SVG 属性 '+a.name+'，请展开为静态路径');
    }
    // Copy only numeric geometry into detached native SVG objects. Never mount input DOM.
    const el = document.createElementNS(ns,tag);
    if (node.hasAttribute('transform')) el.setAttribute('transform',node.getAttribute('transform'));
    const local = el.transform.baseVal.consolidate();
    if (node.hasAttribute('transform') && !local) throw Error('无效的 transform');
    const m = local ? parent.multiply(local.matrix) : parent;
    const scale = Math.max(Math.hypot(m.a,m.b),Math.hypot(m.c,m.d));
    const point = (x,y) => {
      const p = new DOMPoint(x,y).matrixTransform(m);
      if (!(Math.abs(p.x)<1e7 && Math.abs(p.y)<1e7)) throw Error('SVG 坐标超出范围');
      return [p.x,p.y];
    };
    const style = Object.fromEntries((node.getAttribute('style')||'').split(';').map(kv=>kv.split(':').map(x=>x.trim())));
    const attr = key=>style[key] || node.getAttribute(key);
    if (attr('display')==='none' || attr('visibility')==='hidden' || scale===0) return;
    font = number(attr('font-size'),font);
    anchor = attr('text-anchor') || anchor;
    fill = attr('fill') || fill;
    if (tag==='svg' || tag==='g') {
      for (const child of node.children) visit(child,m,font,anchor,fill,depth+1);
      return;
    }
    if (tag==='text') {
      if (node.children.length || Math.abs(m.b)>0.001 || Math.abs(m.c)>0.001) throw Error('请用水平、单行的 <text> 标注');
      const [x,y] = point(number(attr('x'),0),number(attr('y'),0));
      const text = node.textContent.trim();
      if (!text) return;
      if (text.includes('$') && !/^\$[^$]+\$$/.test(text)) throw Error('每个 text 只放一条 $公式$ 或一段纯文字');
      labels.push({x,y,size:font*scale,anchor,baseline:true,...(text.startsWith('$')?{tex:text.slice(1,-1)}:{text})});
      return;
    }
    for (const key of geometry[tag]) {
      const v=node.getAttribute(key);
      if (v!==null) el.setAttribute(key,['d','points'].includes(key)?v:String(number(v)));
    }
    scratch.replaceChildren(el);
    for (const curve of contours(el)) {
      const length=curve.getTotalLength();
      if (length===0) continue;
      const count=Math.max(2,Math.ceil(length*scale/1.7));
      budget -= count;
      if (!(budget>=0)) throw Error('SVG 路径过长，请先简化图形');
      const points = Array.from({length:count+1},(_,i)=>{
        const p=curve.getPointAtLength(length*i/count);
        return point(p.x,p.y);
      });
      const solid = fill && fill!=='none' && fill!=='transparent' && length*scale<105 &&
        ['circle','ellipse','polygon','path','rect'].includes(tag);
      const path = {points,fill:Boolean(solid)};
      // Keep the exact sides for reconnecting block-diagram arrows after text layout.
      if (tag==='rect' && !solid && !m.b && !m.c && m.a>0 && m.d>0) {
        const {x,y,width:w,height:h}=el.getBBox();
        if (Math.max(el.rx.baseVal.value,el.ry.baseVal.value)<=Math.min(w,h)*0.15)
          path.rect = [...point(x,y), ...point(x+w,y+h)];
      }
      if ((tag==='polygon' || tag==='polyline') && el.points.length===3) {
        path.vertices = Array.from(el.points,p=>point(p.x,p.y));
      } else if (tag==='path') {
        const d = el.getAttribute('d');
        const nums = d.match(/[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/ig);
        if (/^M[\s\d.,+LeE-]+[zZ]?\s*$/.test(d) && nums?.length===6)
          path.vertices = [0,2,4].map(i=>point(+nums[i],+nums[i+1]));
      }
      paths.push(path);
    }
  }
  document.body.append(scratch);
  try {
    visit(root,new DOMMatrix().scale(width/reference),16,'start','none',0);
  } finally {
    scratch.remove();
  }
  if (!paths.length) throw Error('SVG 没有可绘制的线条');
  openArrows(paths);
  return {paths,labels};
}
