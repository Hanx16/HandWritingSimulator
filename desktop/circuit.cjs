'use strict';

// Node positions are in grid cells. Every component emits pen centre lines in page units.
const steps = {right:[1,0], left:[-1,0], up:[0,-1], down:[0,1]};
const ground = n => /^(?:gnd|0)$/i.test(n);
const add = ([x,y],[u,v],k=1) => [x+k*u,y+k*v];
const stepX = 218, stepY = 126;
const pixels = ([x,y]) => [x*stepX,y*stepY];
const fail = (line,msg) => { throw Error('第 '+line+' 行：'+msg); };
const sourceKinds = {V:'voltage', E:'voltage', H:'voltage', I:'current', F:'current', G:'current'};
const units = {R:'\\Omega',C:'F',L:'H',I:'A',V:'V'};
function caption(id, value) {
  const name = id.length > 1 ? id[0]+'_{'+id.slice(1)+'}' : id;
  const unit = units[id[0].toUpperCase()];
  if (!value) return name;
  const suffix = unit && /^\d*\.?\d+[pnuμµmkKMGT]?$/.test(value) ? unit : '';
  return name+'\\, '+value.replace(/[μµ]|u(?=F|H|A|V|$)/g,'\\mu ').replace(/Ω/g,'\\Omega ')+suffix;
}

function circuit(body, header) {
  let sharedLine = null;
  const parts = [], ports = [], transistors = [], pos = new Map(), ids = new Set();
  const occupied = new Map(), paths = [], labels = [], degree = new Map();
  function place(n,p,line) {
    if (ground(n)) fail(line,'GND 和 0 由系统自动放置');
    if (pos.has(n) && String(pos.get(n)) !== String(p)) fail(line,'节点 '+n+' 的位置冲突');
    if (occupied.has(String(p)) && occupied.get(String(p)) !== n)
      fail(line,'节点 '+n+' 与 '+occupied.get(String(p))+' 重叠，请指定方向或用 node 调整位置');
    occupied.set(String(p),n);
    pos.set(n,p);
  }

  body.forEach((raw,index) => {
    const line = header+1+index, s = raw.trim();
    if (!s || s.startsWith('#')) return;
    if (/^ground\s+shared$/i.test(s)) {
      if (sharedLine) fail(line,'ground shared 只能写一次');
      sharedLine = line;
      return;
    }
    const port = /^(input|output|VCC)\s+(\w+)(?:\s+(?:label="([^"]+)"|(\S+)))?$/i.exec(s);
    if (port) {
      const [,kind,n,label,value] = port;
      if (ground(n) || (!label && value && (kind.toLowerCase() !== 'vcc' || !/^[+-]?[\d.]+[mk]?V?$/.test(value))))
        fail(line,'端口格式应为 input in label="V_i"、output out 或 VCC vcc 12V');
      ports.push({kind:kind.toLowerCase(),n,line,label,value});
      return;
    }
    const custom = /\s+label="([^"]+)"(?=\s|$)/.exec(s);
    const [id,a,b,...tail] = (custom ? s.replace(custom[0],'') : s).split(/\s+/);
    const type = id[0].toUpperCase();
    if (custom && (!sourceKinds[type] || custom[1].includes('$')))
      fail(line,'元件自定义标注仅用于源，请用 label="g_m u_{be}"，无需美元符号');
    if (!a || !b || !/^\w+$/.test(a)) fail(line,'请检查元件名称和节点');
    if (id.toLowerCase() === 'node') {
      if (tail.length !== 1 || ![b,tail[0]].every(t => /^-?\d{1,3}$/.test(t))) fail(line,'坐标格式为 node 节点名 整数x 整数y');
      place(a,[+b,+tail[0]],line);
      return;
    }
    if (!/^[RLCVIDWQEFGH][a-z0-9]*$/i.test(id) || ids.has(id)) fail(line,'未知或重复的元件 '+id);
    ids.add(id);
    if (!/^\w+$/.test(b) || a === b || (ground(a) && ground(b))) fail(line,'两个节点应不同，名称只用字母、数字、下划线');
    if (type === 'Q') {
      if (tail.length !== 2 || !/^\w+$/.test(tail[0]) || !/^(npn|pnp)$/i.test(tail[1]) ||
          ground(a) || ground(b) || [a,b].includes(tail[0]))
        fail(line,'三极管格式为 Q1 c b e NPN 或 Q1 c b e PNP');
      transistors.push({id,c:a,b,e:tail[0],pnp:tail[1].toLowerCase()==='pnp',line});
      return;
    }
    const dir = Object.hasOwn(steps,tail.at(-1)) ? tail.pop() : null;
    if (tail.length > (type === 'W' || custom ? 0 : 1) || (tail.length && !/^[a-zA-Z0-9.+μµΩ-]+$/.test(tail[0])))
      fail(line,'元件格式为 R1 in out 10k right 或 W1 a b down');
    parts.push({type,id,a,b,dir,value:tail[0],tex:custom?.[1],line});
  });
  if (!ids.size) fail(header,'电路中没有元件');

  // Retain the placement relationships for the seeded pen layout. Explicit node
  // coordinates keep their requested spacing, even when symbol variation is on.
  const grid = pos.size ? null : [stepX,stepY];
  const branches = [], terminals = [], runs = [];
  let penStart = 0;
  function finish(kind,nodes,captionIndex=null) {
    // Keep shared junctions, excluding local ground symbols, for the pen traversal.
    const pins = nodes.filter(n=>!ground(n)).map(n=>pixels(pos.get(n)));
    runs.push({kind,pins,first:penStart,end:paths.length,label:captionIndex});
    penStart = paths.length;
  }
  const mark = (role,...points) => paths.push({role,points});
  const stroke = (...points) => mark('line',...points);
  const wire = (...points) => mark('wire',...points);
  const label = (x,y,tex,anchor='middle',alternate=null) => labels.push({x,y,tex,anchor,size:26,alternate});
  function circle(x,y,r,fill=false) {
    const points = Array.from({length:33},(_,i)=>[x+r*Math.cos(i*Math.PI/16),y+r*Math.sin(i*Math.PI/16)]);
    paths.push({points,fill,role:'circle'});
  }
  function earth([x,y]) {
    for (let i=0;i<3;i++) {
      paths.push({role:'bar',ground:true,points:[[x-21+7*i,y+i*9],[x+21-7*i,y+i*9]]});
    }
  }
  function pin(n) {
    degree.set(n,(degree.get(n)||0)+1);
    return pixels(pos.get(n));
  }
  for (const {id,c,b,e,pnp,line} of transistors) {
    const base = pos.get(b) || (pos.has(c) ? add(pos.get(c),[-1,1]) :
      pos.has(e) ? add(pos.get(e),[-1,-1]) : [0,0]);
    place(b,base,line);
    place(c,add(base,[1,-1]),line);
    if (!ground(e)) place(e,add(base,[1,1]),line);
    const [x,y] = pixels(add(base,[1,0]));
    wire(pin(b),[x-42,y]);
    stroke([x-42,y-29],[x-42,y-24],[x-42,y],[x-42,y+24],[x-42,y+29]);
    terminals.push([c,paths.length]);
    mark('line',[x-42,y-24],[x,y-51],pin(c));
    const tip = pnp ? [x-38,y+26.57] : [x-4,y+48.43];
    terminals.push([e,paths.length]);
    mark('line',[x-42,y+24],tip,[x,y+51],ground(e)?[x,y+78]:pin(e));
    if (ground(e)) earth([x,y+78]);
    // The emitter arrow lies on the lead. Reverse its direction for PNP.
    if (pnp) mark('arrow',[x-19,y+25],tip,[x-31,y+44]);
    else mark('arrow',[x-23,y+50],tip,[x-11,y+31]);
    label(x+24,y,caption(id),'start');
    finish('Q',[c,b,e],labels.length-1);
  }

  const pending = new Set(parts);
  while (pending.size) {
    let next = [...pending].find(p=>pos.has(p.a)||pos.has(p.b));
    if (!next) {
      next = pending.values().next().value;
      const xs = [...pos.values()].map(p=>p[0]);
      place(ground(next.a)?next.b:next.a,[xs.length ? Math.max(...xs)+2 : 0,0],next.line);
    }
    pending.delete(next);
    const {a,b,dir,line} = next;
    const supply = n => ports.some(p=>p.kind==='vcc' && p.n===n);
    const delta = steps[dir || (ground(b)||supply(a) ? 'down' : ground(a)||supply(b) ? 'up' : 'right')];
    if (!pos.has(a) && !ground(a)) place(a,add(pos.get(b),delta,-1),line);
    if (!pos.has(b) && !ground(b)) place(b,add(pos.get(a),delta),line);
    next.start = ground(a) ? pixels(add(pos.get(b),delta,-1)) : pin(a);
    next.end = ground(b) ? pixels(add(pos.get(a),delta)) : pin(b);
    if (ground(a) || ground(b)) {
      const gp = ground(a)?next.start:next.end;
      if (occupied.has(String([gp[0]/stepX,gp[1]/stepY]))) fail(line,'接地点与其他节点重叠，请调整方向或位置');
    }
  }

  // A shared return is safe when every ground leg drops to the same free row.
  const taps = [];
  if (sharedLine) {
    const bottom = Math.max(...[...pos.values()].map(p=>pixels(p)[1]));
    for (const {a,b,start,end} of parts) {
      if (!ground(a) && !ground(b)) continue;
      const tip = ground(a) ? start : end;
      if (tip[1]!==bottom+stepY || start[0]!==end[0])
        fail(sharedLine,'公共地线需要所有接地支路从最下方一排节点竖直向下延伸');
      // Reserve writing room between the rails for the source and its notation.
      tip[1] += stepY*0.55;
      taps.push(tip);
    }
    if (taps.length<2 || transistors.some(q=>ground(q.e)))
      fail(sharedLine,'公共地线至少需要两条接地支路，三极管请用独立的发射极节点接出');
    taps.sort((a,b)=>a[0]-b[0]);
  }
  const edges = new Set();
  for (const {start,end,dir,id,type,a,b,value,tex,line} of parts) {
    const key = [String(start),String(end)].sort().join('|');
    if (edges.has(key)) fail(line,'支路重叠，请用 node 和 W 导线分开并联支路');
    edges.add(key);
    let [x1,y1] = start, [x2,y2] = end;
    if (x1!==x2 && y1!==y2) {
      if (dir==='left' || dir==='right') {
        wire([x2,y1],end);
        y2=y1;
      } else {
        wire(start,[x2,y1]);
        x1=x2;
      }
    }
    const dx=Math.sign(x2-x1), dy=Math.sign(y2-y1);
    if (dir && String(steps[dir])!==String([dx,dy])) fail(line,'方向与节点位置不符');
    const x=(x1+x2)/2,y=(y1+y2)/2;
    const p=(u,v=0)=>[x+dx*u-dy*v,y+dy*u+dx*v];
    const source = sourceKinds[type];
    const controlled = source && type!=='V' && type!=='I';
    const r = source ? (controlled ? 24 : 21) : {R:21,C:8,L:47,D:21,W:0}[type];
    const first = paths.length;
    if (type==='W') {
      wire([x1,y1],[x2,y2]);
    } else {
      wire([x1,y1],p(-r));
      wire(p(r),[x2,y2]);
    }
    switch(type) {
      case 'R':
        mark('resistor',p(-r),p(r));
        break;
      case 'C': for (const u of [-r,r]) mark('bar',p(u,-23),p(u,23)); break;
      case 'L':
        mark('coil',p(-r),p(r));
        break;
      case 'D':
        stroke(p(-r,-22),p(r),p(-r,22),p(-r,-22));
        mark('bar',p(r,-22),p(r,22));
        break;
      case 'V': case 'I': case 'E': case 'H': case 'F': case 'G': {
        // The longitudinal stroke passes through voltage sources only.
        if (source==='voltage') mark('through',p(-r),p(r));
        if (controlled) mark('diamond',p(-r),p(0,-20),p(r),p(0,20),p(-r));
        else {
          circle(x,y,r);
          paths.at(-1).role = 'source-ring';
        }
        if (source==='voltage') {
          for (const sign of [-1,1]) {
            const [u,v] = p(sign*(r+9));
            // Keep polarity marks upright when the branch is horizontal or reversed.
            const cx=u+Math.abs(dy)*18, cy=v-Math.abs(dx)*18;
            mark('polarity',[cx-7,cy],[cx+7,cy]);
            if (sign<0) mark('polarity',[cx,cy-7],[cx,cy+7]);
          }
        } else {
          const half = controlled ? 20 : r;
          mark('crossbar',p(0,-half),p(0,half));
          // Arrow sits on the outgoing wire, outside the outline.
          const tip = p(r+25);
          paths[first+1].points.splice(1,0,tip);
          mark('arrow',p(r+12,-8),tip,p(r+12,8));
        }
        break;
      }
    }
    if (type!=='W') {
      // Two leads, then the symbol strokes, followed by optional ground bars.
      branches.push({first, end:paths.length, label:labels.length, source,
                     ground:sharedLine ? 0 : ground(a) ? -1 : ground(b) ? 1 : 0});
    }
    if (!sharedLine && ground(a)) earth(start);
    if (!sharedLine && ground(b)) earth(end);
    if (type!=='W') {
      const offset = source ? 41 : {R:31,C:46,L:51,D:46}[type];
      const alternate = dy ? [x-offset,y,'end'] : [x,y+offset,'middle'];
      label(x+(dy?offset:0),y-(dx?offset:0),tex || caption(id,value),dy?'start':'middle',alternate);
    }
    finish(type,[a,b],type==='W' ? null : labels.length-1);
  }
  for (const {n,kind,line,label:tex,value} of ports) {
    if (!pos.has(n)) fail(line,'端口引用未知节点 '+n);
    const [x,y]=pin(n);
    if(kind==='vcc') {
      stroke([x,y],[x,y-42]);
      circle(x,y-48,6);
      label(x,y-78,tex || ('V_{CC}'+(value?'='+value:'')));
    } else {
      const sign = kind==='input'?-1:1;
      stroke([x,y],[x+sign*79,y]);
      circle(x+sign*86,y,7);
      label(x+sign*108,y,tex || (sign<0?'V_i':'V_o'),sign<0?'end':'start');
    }
    finish(kind,[n],labels.length-1);
  }
  if (sharedLine) {
    const y = taps[0][1], x = (taps[0][0]+taps.at(-1)[0])/2;
    const junction = [x,y];
    if (!taps.some(t=>t[0]===x)) taps.splice(taps.findIndex(p=>p[0]>x),0,junction);
    for (let i=1; i<taps.length; i++) mark('return',taps[i-1],taps[i]);
    stroke(junction,[x,y+22]);
    earth([x,y+22]);
  }
  for (const [n,count] of degree) if (count>=3) circle(...pixels(pos.get(n)),4,true);
  // A lone series element can be tucked nearer the transistor, but never move a tap.
  for (const [n,index] of terminals) {
    if (grid && degree.get(n) === 2) paths[index].role = 'terminal';
  }
  return {paths,labels,grid,branches,runs};
}
module.exports = {circuit};
