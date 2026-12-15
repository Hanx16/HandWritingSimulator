// Keep labels and IDs stable once recorded.
const groups=[];
function add(key,title,size,items){
  const pages=[];
  for(let i=0;i<items.length;i+=size) {
    const id=key+'-'+(pages.length+1);
    pages.push({id,items:items.slice(i,i+size).map((label,k)=>({id:id+'-'+k,label}))});
  }
  groups.push({key,title,size,pages});
}
const unique=s=>Array.from(new Set(s));
function repeat(chars,n){
  // Space repetitions apart and change their neighbours.
  const a=Array.from(chars);
  return Array.from({length:n},(_,i)=>a.map((_,j)=>a[(j+i*17)%a.length])).flat();
}
add('intro','试写',2,['系统的响应随时间变化','由初始条件可以求得输出']);
const han=unique('天地日月山水大小人文上下左右前后里外多少春夏秋冬年月日记笔书写练习学习数学长度面积和圆心半径系统响应单元冲激阶跃信号状态输出入解求由得可已知设令故当则若代方程特征根为零点极时域变换序列收线性稳定有限无边左 右因果条件初始下同上分之有理实虚部数值函数幅频相位周期采样滤波器叠加卷积微积分导连续离散对称奇偶图示等式化简整理结果存在电压流阻容感源接地正负反馈路放大倍静态工作开关截止饱和基射集管结反向偏置增益通带宽高低失真共模差动直接耦合近似取其根据题意从因此满足将把在与并及的了不也这一个于可以说明如所需只要得到原中间前后项常量大小长短频率能功率矩形脉宽展开得到分别两处均包含内外比举例判断对应次特解通解自由迫全总角速度传播距离'.replaceAll(' ','')).slice(0,200);
if(han.length!==200)throw Error('Expected 200 distinct characters');
add('han','汉字',10,han);
add('freq','常用字',10,repeat('系统响应信号电压流输出入为时由可得解方程单位变换函数',4));
add('latin','字母数字',10,repeat('0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ',3));
add('math','数学符号',10,repeat('αβγδεθλμπσφωΩΔτ∑∫√∞±×÷=≠≈≤≥+−→⇒∴∵()[]{}∗',3));
add('line','短句',2,[
'先看输入信号的周期','令初始状态为零','对等式两边同时求导','用箭头标出变化方向',
'在频域内计算更方便','代入上式并整理可得','因此输出电压保持不变','由图判断二极管的工作状态',
'考虑电容两端的电压','求放大电路的静态工作点','在开关接通的瞬间','取参考方向如图所示',
'系统满足线性叠加原理','把积分区间分成两段','若实部小于零则逐渐衰减','观察零输入响应的变化',
'对应的特征根互不相同','将系数分别记为常数','根据边界条件确定参数','化简后得到时域表达式',
'理解函数的基本概念','计算卷积时注意翻转和平移','周期内的平均功率为零','求单位阶跃响应并作图',
'负反馈可以改善稳定性','当频率升高时增益下降','在正半周二极管导通','此时三极管处于放大区',
'分别计算输入和输出电阻','最后验证结果是否合理']);
add('formula','公式',2,[
  'x(t)=2e^{-3t}u(t)','v_o=-g_m R_L v_i',
  'a_n=\\frac{2}{T}\\int_0^T f(t)\\cos(n\\omega_0t)\\,dt','y[n]=\\sum_{m=0}^{n} x[m]h[n-m]',
  'G(s)=\\frac{s+3}{s^2+4s+8}','I_E=(1+\\beta) I_B',
  'z_1=0.25,\\quad z_2=-0.75','i_C=C\\frac{\\mathrm{d}v_C}{\\mathrm{d}t}',
  'R_i=R_1\\parallel R_2=12\\,\\mathrm{k}\\Omega','f(t)=\\delta(t+2)-\\delta(t-2)',
  'X(\\omega)=\\int_{-\\infty}^{+\\infty}x(t)e^{-j\\omega t}\\,dt','v(t)=\\sqrt{2}V\\sin(\\omega t+\\varphi)',
  'i(t)=\\frac{V}{R}\\left(1-e^{-t/\\tau}\\right)','k=0,1,2,\\ldots,\\quad |z|<r',
  'F(z)=\\sum_{k=0}^{\\infty}a_kz^{-k}']);
module.exports=groups;
