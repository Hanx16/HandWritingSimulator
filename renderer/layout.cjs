// The chapter uses blank-line paragraphs with inline TeX. Keep the input as data.
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
async function parse(source) {
 const browser=await chromium.launch({channel:'chrome',headless:true});
 try {
  const page=await browser.newPage();
  await page.evaluate(()=>{window.MathJax={startup:{typeset:false},svg:{fontCache:'none'}}});
  await page.addScriptTag({path:require.resolve('mathjax/es5/tex-svg-full.js')});
  await page.evaluate(()=>MathJax.startup.promise);
  return await page.evaluate(async source=>{
   async function formula(tex){
    const container=await MathJax.tex2svgPromise(tex,{display:true});
    document.body.append(container);
    const fail=container.querySelector('[data-mml-node="merror"]');
    if(fail)throw Error(tex+' '+fail.getAttribute('data-mjx-error'));
    const svg=container.querySelector('svg'),v=svg.viewBox.baseVal;
    const inv=svg.getScreenCTM().inverse();
    let glyphs=[];
    for(const elem of svg.querySelectorAll('path,rect,line,polygon,polyline,text')){
     if(elem.closest('defs'))continue;
     let box=elem.getBBox(),m=inv.multiply(elem.getScreenCTM());
     let a=new DOMPoint(box.x,box.y).matrixTransform(m);
     let b=new DOMPoint(box.x+box.width,box.y+box.height).matrixTransform(m);
     const code=elem.getAttribute('data-c');
     let char=code?String.fromCodePoint(parseInt(code,16)).normalize('NFKC'):elem.tagName;
     let level=elem.closest('svg > g > g') || elem;
     glyphs.push({char,code,x:Math.min(a.x,b.x)-v.x,y:Math.min(a.y,b.y),
         w:Math.abs(b.x-a.x),h:Math.abs(b.y-a.y),top:level.getAttribute('data-mml-node')});
    }
    const result={tex,width:v.width,asc:-v.y,desc:v.height+v.y,glyphs};
    container.remove();return result;
   }
   const lines=[];
   for(const line of source.split(/\r?\n/)){
    if(!line.trim())continue;
    const chunks=line.split('$');
    if(chunks.length%2!==1)throw Error('Unbalanced $ in '+line);
    let spans=[];
    for(let i=0;i<chunks.length;i++){
     if(chunks[i])spans.push(i%2?await formula(chunks[i]):chunks[i]);
    }
    lines.push(spans);
   }
   return lines;
  },source);
 }finally{await browser.close()}
}
const file=process.argv[2];
parse(fs.readFileSync(file,'utf8')).then(result=>fs.writeFileSync(process.argv[3],JSON.stringify(result))).catch(e=>{console.error(e);process.exitCode=1});
