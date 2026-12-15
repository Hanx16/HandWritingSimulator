const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {DatabaseSync} = require('node:sqlite');
const groupsAll = require('./tasks.cjs');
const filterKey = (process.env.INK_TASK_FILTER || 'all').trim();
const groups = filterKey === 'all' ? groupsAll : groupsAll.filter(g => filterKey.split(',').includes(g.key));
const tasks = new Map(groups.flatMap(g=>g.pages.map(p=>[p.id,p])));
const clientConfig = {
  inputMode: ['pen', 'stylus-compat', 'all'].includes(process.env.INK_INPUT_MODE) ? process.env.INK_INPUT_MODE : 'pen',
  penWidth: Math.min(6, Math.max(1.2, Number(process.env.INK_PEN_WIDTH || 2.65) || 2.65)),
  palmCooldownMs: Math.min(2000, Math.max(0, Number(process.env.INK_PALM_COOLDOWN_MS ?? 500) || 0)),
};
const dir = path.resolve(process.env.INK_DATA||path.join(__dirname,'data'));
fs.mkdirSync(dir,{recursive:true});
const db = new DatabaseSync(path.join(dir,'ink.sqlite'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS pages(id TEXT PRIMARY KEY,rev INTEGER,uid TEXT,updated TEXT,body TEXT);');
const read = db.prepare('SELECT * FROM pages WHERE id=?');
const save = db.prepare('INSERT OR REPLACE INTO pages VALUES (?,?,?,?,?)');
const all = db.prepare('SELECT * FROM pages ORDER BY updated');
const empty = id=>({id,rev:0,uid:'',body:{samples:[]}});
const load = id=>{
  const row=read.get(id);
  return row ? {...row,body:JSON.parse(row.body)} : empty(id);
};
function status(row){
  const {samples}=row.body;
  const weak=samples.filter(s=>s.strokes.length&&s.strokes.every(t=>t.points.length<3 ||
    t.points.every(p=>Math.hypot(p[0]-t.points[0][0],p[1]-t.points[0][1])<3))).length;
  return {id:row.id,rev:row.rev,n:samples.filter(s=>s.strokes.length).length,weak};
}
if(process.argv.includes('--export')){
  const file=path.join(dir,'samples.jsonl');
  const fd=fs.openSync(file+'.tmp','w');
  let count=0;
  for(const row of all.all()){
    const {samples,device}=JSON.parse(row.body);
    for(const sample of samples)if(sample.strokes.length){
      const record={...sample,mode:row.id.split('-')[0],device,updated:row.updated,revision:row.rev,
        pointFields:['x','y','timeMs','pressure','tiltX','tiltY','twist','altitude','azimuth']};
      fs.writeSync(fd,JSON.stringify(record)+'\n');
      count++;
    }
  }
  fs.closeSync(fd);
  fs.renameSync(file+'.tmp',file);
  console.log(count,'samples ->',file);
  process.exit();
}
const ip=process.argv[2]||'127.0.0.1';
const port=Number(process.argv[3]||8765);
const secretFile=path.join(dir,'key');
if(!fs.existsSync(secretFile))fs.writeFileSync(secretFile,crypto.randomBytes(16).toString('base64url'),{flag:'wx'});
const token=fs.readFileSync(secretFile,'utf8').trim();
const root='http://'+ip+':'+port;
const link=root+'/#'+token;
const allowedHosts=new Set([ip+':'+port,'127.0.0.1:'+port,'localhost:'+port]);
const allowedOrigins=new Set([root,'http://127.0.0.1:'+port,'http://localhost:'+port]);
const mathjaxPath = process.env.INK_MATHJAX_PATH || path.resolve(__dirname,'../renderer/node_modules/mathjax/es5/tex-svg-full.js');
const routes=new Map([
  ['/', ['text/html; charset=utf-8',path.join(__dirname,'index.html')]],
  ['/style.css',['text/css; charset=utf-8',path.join(__dirname,'style.css')]],
  ['/app.js',['text/javascript; charset=utf-8',path.join(__dirname,'app.js')]],
  ['/mathjax.js',['text/javascript; charset=utf-8',mathjaxPath]]
]);
function valid(page,body){
  if(!body||!Array.isArray(body.samples)||body.samples.length!==page.items.length)return false;
  return body.samples.every((s,i)=>s.id===page.items[i].id && s.label===page.items[i].label &&
    Number.isFinite(s.width)&&s.width>0&&Number.isFinite(s.height)&&s.height>0&&
    Array.isArray(s.strokes)&&s.strokes.every(t=>['pen','mouse','touch'].includes(t.type)&&
      Number.isFinite(t.start)&&Array.isArray(t.points)&&t.points.length>0&&
      t.points.every((p,n)=>Array.isArray(p)&&p.length===9&&p.slice(0,3).every(Number.isFinite)&&
        p.slice(3).every(v=>v===null||Number.isFinite(v))&&p[2]>=0&&(!n||p[2]>=t.points[n-1][2]))));
}
const server=http.createServer(async(req,res)=>{
  const reply=(code,data)=>{
    res.writeHead(code,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
    res.end(JSON.stringify(data));
  };
  res.setHeader('Referrer-Policy','no-referrer');
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('X-Frame-Options','DENY');
  try{
    if(!allowedHosts.has(req.headers.host) || (req.headers.origin && !allowedOrigins.has(req.headers.origin)))return reply(403,{});
    if(req.method==='GET' && routes.has(req.url)){
      const [mime,file]=routes.get(req.url);
      const bytes=fs.readFileSync(file);
      res.writeHead(200,{'Content-Type':mime,'Cache-Control':req.url==='/mathjax.js'?'private, max-age=86400':'no-store'});
      return res.end(bytes);
    }
    if(req.headers.authorization!=='Bearer '+token)return reply(401,{});
    if(req.method==='GET'&&req.url==='/api/state'){
      const rows=all.all().map(r=>({...r,body:JSON.parse(r.body)}));
      const progress=rows.map(r=>status(r));
      let totalStrokes=0,totalPoints=0,doneSamples=0,lastDevice=null,lastUpdated=null;
      for(const r of rows){
        lastUpdated=r.updated;
        if(r.body.device)lastDevice=r.body.device;
        for(const s of (r.body.samples||[])){
          if(s.strokes&&s.strokes.length){
            doneSamples++;
            totalStrokes+=s.strokes.length;
            for(const st of s.strokes)totalPoints+=st.points.length;
          }
        }
      }
      const totalItems=groups.reduce((a,g)=>a+g.pages.reduce((b,p)=>b+p.items.length,0),0);
      return reply(200,{groups,progress,config:clientConfig,summary:{doneSamples,totalItems,totalStrokes,totalPoints,lastUpdated,lastDevice}});
    }
    const id=req.url.split('/')[3];
    if(req.url!=='/api/page/'+id||!tasks.has(id))return reply(404,{});
    if(req.method==='GET')return reply(200,load(id));
    if(req.method!=='PUT')return reply(405,{});
    let size=0,buffers=[];
    for await(const chunk of req){
      size+=chunk.length;
      if(size>8e6)return reply(413,{});
      buffers.push(chunk);
    }
    const {body,rev,uid}=JSON.parse(Buffer.concat(buffers));
    if(!valid(tasks.get(id),body)||typeof uid!=='string'||uid.length<10)return reply(422,{});
    const current=load(id);
    if(current.uid!==uid){
      if(current.rev!==rev)return reply(409,{});
      save.run(id,rev+1,uid,new Date().toISOString(),JSON.stringify(body));
    }
    return reply(200,status({id,rev:rev+1,body}));
  }catch(e){
    console.error(e.message);
    if(!res.headersSent)reply(400,{});
  }
});
server.on('error',err=>{console.error(err.message);process.exit(1)});
server.listen(port,ip,()=>{
  fs.writeFileSync(path.join(dir,'link.txt'),link);
  fs.writeFileSync(path.join(dir,'pid.txt'),String(process.pid));
  console.log('Capturing on',root);
});
function shutdown(){
  server.close(()=>{
    try{db.exec('PRAGMA wal_checkpoint(TRUNCATE);');db.close()}catch{}
    process.exit(0);
  });
  setTimeout(()=>process.exit(0),1500).unref();
}
process.on('SIGINT',shutdown);
process.on('SIGTERM',shutdown);
