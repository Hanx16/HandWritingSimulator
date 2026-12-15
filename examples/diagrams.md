1-1 :icon[lightbulb] 一阶低通滤波器
```circuit
R1 in out 10k right
C1 out GND 100n down
input in label="V_i"
output out label="V_o"
```
由分压关系可得 $H(s)=\dfrac{V_o(s)}{V_i(s)}=\dfrac{1}{1+sR_1C_1}$。
:icon[check] 截止频率 $f_c=\dfrac{1}{2\pi R_1C_1}\approx 159.2\,\mathrm{Hz}$。
1-2 阶跃响应
```svg width=730
<svg viewBox="0 0 400 148">
  <g transform="translate(24 12)" fill="none" stroke="black">
    <path d="M0 0 V110 H350 M344 106 L350 110 L344 114 M-4 6 L0 0 L4 6"/>
    <path d="M0 110 C35 32 95 13 320 13"/>
    <text x="82" y="57" font-size="16">$1-e^{-t/\tau}$</text>
    <text x="364" y="119">t</text>
    <text x="-8" y="8" text-anchor="end">y</text>
  </g>
</svg>
```
1-3 共射放大电路
```circuit
VCC vcc 12V
Q1 c b e NPN
RC vcc c 3k
RE e GND 1k
RB1 vcc b 47k
RB2 b GND 10k
C1 in b 10u
C2 c out 10u
input in
output out
```
:icon[triangle-alert] 交流分析时需考虑信号的频率。
1-4 信号流向
![信号流向](./signal.svg)
