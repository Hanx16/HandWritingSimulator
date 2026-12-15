'use strict';
// Run with Node and Chrome. Use only the checked-in, synthetic examples.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {parseDocument} = require('../desktop/markdown.cjs');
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

  const sources = (await parse(path.join(root,'examples','sources.md'))).flat().filter(s=>s.diagram);
  assert.equal(sources.length,4);
  assert.equal(sources[1].paths.filter(p=>p.role==='diamond').length,2);
  assert(sources[1].labels.some(l=>l.tex==='g_m u_i' && l.formula.glyphs.length));
  assert.throws(()=>parseDocument(fence('circuit','ground shared\nR1 a GND down')),/公共地线/);
  assert.throws(()=>parseDocument(fence('circuit','ground shared\nR1 a GND down\nR2 b GND right')),/公共地线/);
  const input = fs.readFileSync(path.join(root,'AI_PROMPT.md'),'utf8');
  const samples = input.match(/^```(?:circuit|svg).*?\n```$/gms);
  assert.equal(samples.length,4);
  const tmp = path.join(root,'tmp','diagram-tests');
  fs.mkdirSync(tmp,{recursive:true});
  const draft = path.join(tmp,'prompt.md');
  fs.writeFileSync(draft,samples.join('\n')+'\n'+[
    ':icon[heart] :icon[star] :icon[arrow-right] :icon[cross]',
    fence('circuit','node a 0 0\nV1 a 0 5V down\nL1 a b 2m right\nD1 b c right\nW1 c d right\nI1 d GND 1mA down'),
    fence('svg','<svg viewBox="0 0 100 100"><ellipse cx="20" cy="10" rx="5" ry="7"/><line x2="30" y2="50"/><path d="M5 5h10 m10 0 h10"/></svg>')
  ].join('\n'));
  const demo = (await parse(draft)).flat();
  assert.equal(demo.filter(s=>s.diagram).length,6);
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
  console.log('Diagram examples, prompt, symbols, validation and local SVG restrictions OK');
}
test().catch(err=>{console.error(err);process.exitCode=1;});
