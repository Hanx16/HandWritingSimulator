'use strict';

// Only the arithmetic below can run. Markdown is never interpreted as JS.
const functions = new Map([
  ['sin',Math.sin], ['cos',Math.cos], ['exp',Math.exp], ['abs',Math.abs],
  ['sqrt',Math.sqrt], ['ln',Math.log], ['log10',Math.log10],
]);
const operators = new Map([
  ['+', [1,(a,b)=>a+b]], ['-', [1,(a,b)=>a-b]],
  ['*', [2,(a,b)=>a*b]], ['/', [2,(a,b)=>a/b]],
  ['^', [4,(a,b)=>a**b]],
]);

function compile(source, fail, constant=false) {
  const lexer = /\s*((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z][a-z0-9]*|\S)/iy;
  let token, variable;
  function next() {
    token = lexer.exec(source)?.[1].toLowerCase();
  }
  function expression(min=0) {
    const first = token;
    next();
    let left;
    if (first==='-' || first==='+') {
      const arg = expression(3); // -t^2 is -(t^2), and 2^-t is valid.
      left = first==='-' ? t=>-arg(t) : arg;
    } else if (first==='(' || functions.has(first)) {
      if (first!=='(') {
        if (token!=='(') fail('函数参数请加括号，如 sin(t)');
        next();
      }
      const arg = expression();
      if (token!==')') fail('请检查括号和乘号，如 sin(2*pi*t)');
      next();
      const fn = functions.get(first);
      left = fn ? t=>fn(arg(t)) : arg;
    } else if (first==='x' || first==='t') {
      if (constant) fail('区间端点只能是常数');
      if (variable && first!==variable) fail('同一表达式请只用 t 或 x 作变量');
      variable = first;
      left = t=>t;
    } else {
      const value = first==='pi' ? Math.PI : first==='e' ? Math.E : Number(first);
      if (!Number.isFinite(value)) fail('不支持的符号或缺少操作数：'+(first || '表达式末尾'));
      left = ()=>value;
    }
    while (operators.has(token)) {
      const op = token;
      const [priority,apply] = operators.get(op);
      if (priority<min) break;
      next();
      const right = expression(priority+(op==='^' ? 0 : 1));
      const previous = left;
      left = t=>apply(previous(t),right(t));
    }
    return left;
  }
  next();
  const evaluate = expression();
  if (token) fail('无法解析 '+token+'，请显式写乘号 *，如 2*pi*t');
  return {evaluate,variable};
}

function sampleFunction(value,line) {
  function fail(reason) { throw Error('第 '+line+' 行：'+reason); }
  if (value.length>256) fail('fn 一行最多 256 个字符');
  const fields = value.replaceAll('π','pi').replaceAll('−','-').split(/[,，]/).map(s=>s.trim());
  if (fields.length!==3 || fields.some(s=>!s)) fail('请写 fn: sin(t), 0, 2*pi');
  const [formula,...bounds] = fields;
  // A parenthesis can also belong to a legacy endpoint expression, e.g. (pi/2).
  // Only an unmatched opening parenthesis encloses the interval itself.
  const left = bounds[0][0], right = bounds[1].at(-1);
  const depth = [...bounds[0]].reduce((n,c)=>n+(c==='('?1:c===')'?-1:0),0);
  let ends;
  if (left==='[' || right===']' || (left==='(' && depth===1)) {
    if (!'[('.includes(left) || !'])'.includes(right)) fail('请写完整区间，如 [0, 2)');
    ends = [left==='['?'closed':'open', right===']'?'closed':'open'];
    bounds[0] = bounds[0].slice(1).trim();
    bounds[1] = bounds[1].slice(0,-1).trim();
  }
  const [a,b] = bounds.map(s=>compile(s,fail,true).evaluate());
  if (!(a<b) || Math.max(Math.abs(a),Math.abs(b))>1e12) fail('请按从小到大填写有效的区间端点');
  const {evaluate,variable} = compile(formula,fail);
  const at = x=>{
    const y = evaluate(x);
    if (!Number.isFinite(y) || Math.abs(y)>1e12)
      fail('函数在 '+Number(x.toPrecision(6))+' 处无定义或超出范围，请检查定义域或分段绘制');
    return y;
  };
  const n = 256;
  const points = Array.from({length:n+1},(_,i)=>{
    const x = i===n ? b : a+(b-a)*i/n;
    return [x,at(x)];
  });
  // Off-grid probes catch poles and oscillations that a regular grid can alias
  // to a misleading straight line. Do not draw across an unresolved interval.
  const ys = points.map(p=>p[1]);
  const tolerance = 0.035*(Math.max(...ys)-Math.min(...ys))+1e-12;
  const f = 0.381966;
  for (let i=1;i<=n;i++) {
    const [x,y] = points[i-1], [u,v] = points[i];
    if (u===x) fail('区间过窄，请换用更合适的单位');
    if (Math.abs(at(x+(u-x)*f)-(y+(v-y)*f))>tolerance)
      fail('区间内可能有间断或变化过快，请缩短区间或分段绘制');
  }
  return {points,ends,variable,piAxis:bounds.some(s=>/pi/i.test(s))};
}

module.exports = {sampleFunction};
