'use strict';
// Run with Node and Chrome. Use only the checked-in, synthetic examples.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseDocument} = require('../desktop/markdown.cjs');
const {sampleFunction} = require('../desktop/plot-function.cjs');
const {parse} = require('../renderer/layout.cjs');
const root = path.resolve(__dirname,'..');
const file = path.join(root,'examples','diagrams.md');
const fence = (kind,body) => '```'+kind+'\n'+body+'\n```';

async function test() {
  const layout = (await parse(file)).flat();
  assert.deepEqual(layout.filter(s=>s.diagram).map(s=>s.diagram),['circuit','svg','circuit','svg']);
  assert.equal(layout.filter(s=>s.icon).length,3);
  const [rc,graph,amp,flow] = layout.filter(s=>s.diagram);
  assert.equal(rc.paths.filter(p=>p.fill).length,1);
  assert(rc.labels.every(l=>l.formula.glyphs.length));
  assert.equal(graph.paths.length,4);
  assert.equal(rc.paths.filter(p=>p.role==='resistor').length,1);
  assert.equal(amp.paths.filter(p=>p.role==='arrow' && !p.fill).length,1);
  assert.equal(flow.paths.filter(p=>p.rect).length,1);
  assert.equal(flow.paths.filter(p=>p.role==='arrow' && !p.fill).length,2);
  assert(amp.labels.some(l=>l.tex==='Q_{1}'));
  assert(flow.labels.some(l=>l.text==='线性系统'));

  const plots = (await parse(path.join(root,'examples','plots.md'))).flat().filter(s=>s.diagram==='plot');
  assert.equal(plots.length,6);
  const paths = (fig,role)=>fig.paths.filter(p=>p.role===role).map(p=>p.points);
  const [wave,pulse,seq,,spectrum,diode] = plots;
  const [horizontal,vertical] = paths(wave,'axis');
  const [trace] = paths(wave,'trace');
  const zero = horizontal[0][1];
  assert.equal(trace[0][1],zero);
  assert.equal(trace[4][1],zero);
  assert.equal(trace[1][0],vertical[0][0]);
  assert(trace[1][1]<trace[2][1]);
  assert.equal(zero-trace[1][1],2*(zero-trace[2][1]));
  assert.equal(trace[2][1],trace[3][1]);
  assert(wave.labels.some(l=>l.tex==='x(t)' && l.formula.glyphs.length));
  assert.equal(paths(pulse,'trace')[0][1][0],paths(pulse,'trace')[0][2][0]);
  assert.equal(paths(seq,'dot').length,8);
  assert.equal(paths(seq,'stem').length,6);
  assert.equal(paths(spectrum,'trace').length,2);
  assert(diode.labels.some(l=>l.text==='0.7'));
  const short = parseDocument(fence('plot width=650','points: (2,-1) (0,1) (2,0)'))[0];
  assert.equal(short.width,650);
  const [reversed] = paths(short.payload,'trace');
  assert(reversed[0][0]>reversed[1][0] && reversed[1][0]<reversed[2][0]);
  const many = Array.from({length:100},(_,i)=>'('+i+',0)').join(' ');
  const dense = parseDocument(fence('plot','points: '+many))[0].payload;
  assert(dense.labels.length<12);
  assert(dense.paths.every(p=>p.points.flat().every(Number.isFinite)));
  for (const body of ['','points: (0,1)','points: (1,1) extra','points: (1,1) (2,NaN)',
    'points: (1,1) (2,1e999)','xlabel: $x','xlabel: t\nxlabel: t','points: '+many.repeat(6)])
    assert.throws(()=>parseDocument(fence('plot',body)),/第 \d+ 行/);

  const functions = (await parse(path.join(root,'examples','functions.md'))).flat().filter(s=>s.diagram);
  assert.equal(functions.length,4);
  const [sine,decay,damped,step] = functions;
  assert(sine.labels.some(l=>l.tex==='\\pi/2' && l.formula.glyphs.length));
  assert.equal(sine.labels.filter(l=>l.text==='0').length,1);
  assert(decay.labels.some(l=>l.text==='t'));
  assert.equal(paths(step,'trace').length,2);
  assert.deepEqual(paths(step,'trace')[0].at(-1),paths(step,'trace')[1][0]);
  const [waveform] = paths(damped,'trace');
  const mid = paths(damped,'axis')[0][0][1];
  assert(Math.abs(waveform[0][1]-mid)<1e-9);
  assert(waveform[16][1]<waveform[80][1] && waveform[80][1]<mid);
  const sample = s=>sampleFunction(s,2).points;
  const near = (a,b)=>assert(Math.abs(a-b)<1e-9, a+' != '+b);
  const sinusoid = sample('sin(t)，0，2*π');
  near(sinusoid[64][1],1);
  near(sinusoid[192][1],-1);
  near(sinusoid.at(-1)[0],2*Math.PI);
  near(sample('e^(-x)*cos(2*pi*x),0,1').at(-1)[1],Math.exp(-1));
  near(sample('-t^2+2^-2+2^3^2,0,2').at(-1)[1],508.25);
  near(sample('abs(-1)+sqrt(4)+ln(e)+log10(1e2),0,1')[0][1],6);
  const pieces = parseDocument(fence('plot','fn: x, 0, 1\nfn: -x, 1, 2\nstem: (1,0)'))[0].payload;
  assert.equal(paths(pieces,'trace').length,2);
  assert.equal(paths(pieces,'dot').length,1);
  assert(!pieces.paths.some(p=>p.role==='open' || p.role==='closed'));
  const marked = body=>parseDocument(fence('plot',body))[0].payload;
  const impulses = (await parse(path.join(root,'examples','impulses.md'))).flat().filter(s=>s.diagram==='plot');
  assert.equal(impulses.length,4);
  const [unit,signed,train,lines] = impulses;
  assert.equal(paths(unit,'axis').length,1);
  assert.equal(paths(unit,'arrow').length,2);
  assert.equal(paths(unit,'impulse').length,1);
  assert.equal(paths(unit,'dot').length,0);
  const [positive,negative,last] = paths(signed,'impulse');
  const base = paths(signed,'axis')[0][0][1];
  for (const [foot,tip] of [positive,negative,last]) {
    assert.equal(foot[0],tip[0]);
    assert.equal(foot[1],base);
    const head = paths(signed,'arrow').find(p=>(p[1][0]===tip[0] && p[1][1]===tip[1]));
    assert(head && (head[0][0]-tip[0])*(head[2][0]-tip[0])<0);
    assert((head[0][1]-tip[1])*(foot[1]-tip[1])>0);
  }
  assert(positive[1][1]<base && negative[1][1]>base);
  near(base-positive[1][1],2*(negative[1][1]-base));
  const comb = paths(train,'impulse');
  assert.equal(comb.length,7);
  comb.forEach(([p],i)=>near(p[0],comb[0][0][0]+i*(comb[1][0][0]-comb[0][0][0])));
  assert.equal(paths(lines,'impulse').length,2);
  for (const tex of ['-2\\pi','2\\pi','\\pi','\\omega'])
    assert(lines.labels.some(l=>l.tex===tex && l.formula.glyphs.length));
  const mixed = marked('fn: exp(-t),0,3\nimpulse: (1,0) (2,1/2)\nstem: (3,1)');
  for (const role of ['trace','impulse','stem','dot']) assert.equal(paths(mixed,role).length,1);
  const sums = marked('train: -π, π, π/2, -1/2\nimpulse: (0,0.5) (π,1)');
  assert.equal(paths(sums,'impulse').length,4);
  assert.equal(paths(marked('impulse: (0,0.1) (0,0.2) (0,-0.3)'),'impulse').length,0);
  assert.equal(paths(marked('train: -0.3,0.3,0.1'),'impulse').length,7);
  const high = marked('impulse: (0,99) (1,100)');
  assert.equal(paths(high,'impulse')[0][0][1],paths(high,'axis')[0][0][1]);
  for (const body of ['impulse: (0,1/0)','impulse: (0,NaN)','impulse: (0,1) extra','impulse: (t,1)',
    'train: 0,2','train: 1,0,1','train: 0,1,0','train: 0,1,-1','train: 0,512,1','train: 0,511,1\nstem: (1,0)'])
    assert.throws(()=>marked(body),/第 \d+ 行/);
  const examples = (await parse(path.join(root,'examples','piecewise.md'))).flat().filter(s=>s.diagram==='plot');
  assert.equal(examples.length,4);
  const [jump,cut,saw,redefined] = examples;
  assert.equal(paths(jump,'trace').length,2);
  assert.deepEqual(jump.paths.slice(-2).map(p=>p.role),['open','closed']);
  assert.equal(paths(cut,'open').length,2);
  assert.equal(paths(cut,'closed').length,2);
  assert.equal(paths(saw,'open').length,3);
  assert.equal(paths(saw,'closed').length,3);
  assert.equal(paths(redefined,'trace').length,1);
  assert.equal(paths(redefined,'closed').length,3);
  for (const interval of ['[0,1]', '[0,1)', '(0,1]', '(0,1)']) {
    const fig = marked('fn: t, '+interval);
    const [left,right] = fig.paths.slice(-2);
    assert.equal(left.fill,interval.startsWith('['));
    assert.equal(right.fill,interval.endsWith(']'));
    const [line] = paths(fig,'trace');
    for (const [marker,point] of [[left,line[0]],[right,line.at(-1)]]) {
      for (const i of [0,1]) near((marker.points[0][i]+marker.points[12][i])/2,point[i]);
    }
  }
  const joins = marked('fn: t, [-1, 0.25)\nfn: t, [0.25, 2]');
  assert(joins.labels.some(l=>l.text==='0.25'));
  assert(joins.labels.some(l=>l.text==='0' && l.crowdedOrigin));
  assert.equal(paths(joins,'open').length,0);
  assert.equal(paths(joins,'closed').length,3);
  assert.equal(paths(marked('closed: (0,1)\nopen: (0,1)'),'open').length,0);
  assert.equal(paths(marked('fn: sin(t), (0), (pi/2)'),'closed').length,0);
  assert.deepEqual(sampleFunction('cos(x), (-(pi/2), pi/2]',1).ends,['open','closed']);
  for (const body of ['fn: t, [0, 1','fn: x, 0, 1]','fn: t, [, 2)','open: (0,)','closed: x'])
    assert.throws(()=>marked(body),/第 2 行/);
  for (const expr of ['sin(t),0','sin(t),1,0','sin(t),0,t','sqrt(-t),0,1','t+x,0,1',
    'cos(t,0,1','2t,0,1','1/t,-1,1','1/(t-0.1),0,1','exp(t),0,1000',
    'sin(2*pi*256*t),0,1','t;process.exit(),0,1','Math.sin(t),0,1','constructor(t),0,1',
    't=>t,0,1','t[0],0,1','1+'.repeat(130)+'1,0,1'])
    assert.throws(()=>parseDocument(fence('plot','ylabel: y\nfn: '+expr)),/第 3 行/);
  assert.throws(()=>parseDocument(fence('plot',Array(5).fill('fn: t,0,1').join('\n'))),/最多 4/);

  const blocks = (await parse(path.join(root,'examples','blocks.md'))).flat().filter(s=>s.diagram==='block');
  assert.equal(blocks.length,6);
  const [cascade,difference,closed,unity,combined,three] = blocks;
  assert.deepEqual(cascade.channels[0].boxes.map(i=>cascade.labels[i].tex),['H_1(s)','H_2(s)']);
  assert(cascade.labels.every(l=>l.formula.glyphs.length));
  assert.deepEqual(difference.channels.map(c=>c.sign),['+','-']);
  assert.equal(closed.labels[closed.input].tex,'R(s)');
  assert.equal(closed.loop.sign,'-');
  assert.equal(closed.labels[closed.loop.boxes[0]].tex,'H(s)');
  assert.deepEqual(unity.loop,{sign:'+',boxes:[]});
  assert.deepEqual(combined.channels.map(c=>c.boxes.length),[2,1]);
  assert.deepEqual(three.channels.map(c=>c.boxes.length),[0,1,1]);
  const chinese = parseDocument(fence('block width=580','series：滤波器 → 放大器\nfeedback: 1'))[0];
  assert.equal(chinese.width,580);
  assert.equal(chinese.payload.loop.sign,'-');
  assert.equal(chinese.payload.labels[0].text,'滤波器');
  for (const body of ['','feedback: H','parallel: A','series: A\nparallel: B | C','series: A ->',
    'series: A -> B -> C -> D -> E','parallel: A | | B','parallel: A | B | C | D',
    'series: H\nfeedback: -','series: H\nfeedback: H\nfeedback: J','series: $H','wire: A B'])
    assert.throws(()=>parseDocument(fence('block',body)),/第 \d+ 行/);

  const sources = (await parse(path.join(root,'examples','sources.md'))).flat().filter(s=>s.diagram);
  assert.equal(sources.length,4);
  assert.equal(sources[1].paths.filter(p=>p.role==='diamond').length,2);
  assert(sources[1].labels.some(l=>l.tex==='g_m u_i' && l.formula.glyphs.length));
  assert.throws(()=>parseDocument(fence('circuit','ground shared\nR1 a GND down')),/公共地线/);
  assert.throws(()=>parseDocument(fence('circuit','ground shared\nR1 a GND down\nR2 b GND right')),/公共地线/);
  const input = fs.readFileSync(path.join(root,'AI_PROMPT.md'),'utf8');
  const samples = input.match(/^```(?:block|circuit|svg|plot).*?\n```$/gms);
  assert(samples.some(s=>s.startsWith('```block')));
  assert(samples.some(s=>s.startsWith('```circuit')));
  assert(samples.some(s=>s.includes('points:')) && samples.some(s=>s.includes('stem:')));
  assert(samples.some(s=>s.includes('fn:')));
  assert(samples.some(s=>s.includes('impulse:')));
  const shortPrompt = fs.readFileSync(path.join(root,'docs','PLOT_PROMPT.md'),'utf8');
  samples.push(shortPrompt.match(/^```plot.*?\n```$/ms)[0]);
  const tmp = path.join(root,'tmp','diagram-tests');
  fs.mkdirSync(tmp,{recursive:true});
  const draft = path.join(tmp,'prompt.md');
  fs.writeFileSync(draft,samples.join('\n')+'\n'+[
    ':icon[heart] :icon[star] :icon[arrow-right] :icon[cross]',
    fence('circuit','node a 0 0\nV1 a 0 5V down\nL1 a b 2m right\nD1 b c right\nW1 c d right\nI1 d GND 1mA down'),
    fence('svg','<svg viewBox="0 0 100 100"><ellipse cx="20" cy="10" rx="5" ry="7"/><line x2="30" y2="50"/><path d="M5 5h10 m10 0 h10"/></svg>')
  ].join('\n'));
  const demo = (await parse(draft)).flat();
  assert.equal(demo.filter(s=>s.diagram).length,samples.length+2);
  assert(demo.at(-2).paths.some(p=>p.role==='coil'));
  assert.equal(demo.at(-1).paths.length,4);
  assert(Math.abs(demo.at(-1).paths.at(-1).points[0][0]-190)<0.001);

  for (const body of ['R1 a b 1k\nR1 b c 3k','R1 a a 2k','R1 a b\nC1 a b','Z1 a b','node a 0 0\nnode b 0 0']) {
    assert.throws(()=>parseDocument(fence('circuit',body)),/第 \d+ 行/);
  }
  assert.throws(()=>parseDocument('```svg\n<svg/>'),/缺少结束/);
  assert.throws(()=>parseDocument('正文\n$x'),/第 2 行/);
  assert.throws(()=>parseDocument('![a](../secret.svg)',file),/相对/);
  assert.throws(()=>parseDocument('![a](https://example.org/a.svg)',file),/相对/);
  const bad = path.join(tmp,'invalid.md');
  for (const node of ['<script/>','<image href="file.svg"/>','<path onclick="x"/>']) {
    fs.writeFileSync(bad,fence('svg','<svg>'+node+'</svg>'));
    await assert.rejects(parse(bad),/第 1 行：不支持 SVG/);
  }
  console.log('Plots, diagrams, prompt, symbols, validation and local SVG restrictions OK');
}
test().catch(err=>{console.error(err);process.exitCode=1;});
