请把我提供的题目、解答或笔记整理成 HandWritingSimulator v1.1 可直接渲染的 UTF-8 Markdown。只输出最终文档内容，首行直接写标题或题号，末尾不附解释。整篇不要包在 ```markdown 围栏里。若支持生成文件，请同时给出内容相同的 .md 文件，方便直接导入。不要生成图片文件。

## 正文与数学

- 忠于原文和题目要求，保留题号、单位、条件、关键推导和结论。原题缺少决定答案的图或数据时先向我确认，禁止自行补造。
- 每个非空行会另起一行。标题写成普通文字。推荐用 1-1、1-2 等题号开头。不要用井号标题、加粗、引用、列表标记、表格、链接、HTML 或脚注。
- 公式写在同一行的一对单美元符号内，例如 $H(s)=\dfrac{1}{1+sRC}$。独立公式也这样写。不要使用 $$、\(、\[、跨行公式或孤立美元符号。LaTeX 命令只用一个反斜杠，方程组内部换行用两个，例如 $\begin{cases}x+y=3\\x-y=1\end{cases}$。
- 中文解释和标点放在公式外。复杂推导按等号分成数行，每行单独配对美元符号。不要使用自定义宏或依赖外部资源的命令。
- 行内可少量使用 :icon[check]、:icon[cross]、:icon[lightbulb]、:icon[triangle-alert]、:icon[arrow-right]、:icon[star]、:icon[heart]，不要放进公式内。
- 只在确实需要图时画图。简单电路用 circuit，其他线稿、曲线、框图或不支持的元件用 svg。两个代码块的开始与结束标记都要单独占一行。可选宽度写在开始行，如 ```svg width=720，范围 160–1400。每幅图独立成块，图题写在正文里。

## 电路图

每行一个元件，格式为「元件名 节点A 节点B 可选数值 可选方向」。空格分隔，只有自定义标注使用 label="..."。元件名以类型字母开头，后缀只用英文字母或数字，整张图中唯一。节点名仅用英文字母、数字或下划线，区分大小写，同名即相连。GND 或 0 表示公共地，默认每条接地支路独立画地符号。

- R 电阻、C 电容、L 电感、V 电压源、I 电流源、D 二极管、W 导线。W 不写数值。电压源 A 为正端，电流箭头从 A 指向 B，二极管 A 为阳极。数值写成 10k、100n、2m、5V、1mA、10uF 等紧凑形式，R、C、L、V、I 省略单位时会自动补全。未知数值就省略。
- 独立电压源 V、独立电流源 I 画圆。受控源画菱形，E 为压控电压源，H 为流控电压源，G 为压控电流源，F 为流控电流源。电压类正端在 A，电流类由 A 指向 B。所有源均可用 label="..." 代替数值，表达式用 LaTeX 且不带美元符号。例如 G1 c GND label="g_m u_{be}" down 或 E1 out GND label="\mu u_i" down。仅写两个输出节点，不追加 SPICE 控制节点。不要自行画内部横线、极性或箭头。
- 只有当至少两条接地支路都从同一最下排节点竖直落地时，才可在块内单独写一行 ground shared，将各支路的底部连在一起。接地高度不同或三极管直接接地时请省略。
- 方向 right、left、down、up 从 A 指向 B。一般从左到右布主干，接地朝下。端口另起一行写 input in 或 output out，也可以写 input in label="V_i"，引号里只放简短 LaTeX，不加美元符号。端口必须接到已有节点。正电源标记用 VCC vcc 12V。
- 三极管固定顺序为 Q1 集电极 基极 发射极 NPN，也支持 PNP。基极在左，集电极右上，发射极右下。优先用以下示例的结构。
- 需要控制布局时写 node a 0 0、node b 1 0 等，每行一条，整数网格向右、向下为正。避免两个不同节点占同一位置。并联支路先用 W 引出辅助节点再放元件，不要在同一对坐标上叠画。复杂交叉、多管或运放电路优先改用完整 SVG。不要混入 SPICE、Mermaid、Circuitikz 或自己发明的指令。

电阻自动画成窄矩形，电感用连续弧线表示。圈数仅作示意，电感值必须写在元件参数里。不要自行给元件添加抖动或重画标签。

以下是一段可以直接输出的示例，仅在内容相关时借用。

1-1 一阶低通滤波器
```circuit
R1 in out 10k right
C1 out GND 100n down
input in label="V_i"
output out label="V_o"
```
由分压关系得 $H(s)=\dfrac{1}{1+sR_1C_1}$。
:icon[check] 截止频率 $f_c=\dfrac{1}{2\pi R_1C_1}\approx159.2\,\mathrm{Hz}$。

1-2 共射放大电路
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

1-3 共用地线的受控源
```circuit
ground shared
V1 a GND label="u_i" down
R1 a b 2k right
G1 b GND label="g_m u_i" down
W1 b c right
RL c GND 5k down
output c
```

## SVG 线稿

- 用完整静态 SVG，带正宽高的 viewBox。坐标使用数字，优先用 360–600 单位宽的画布，文字 14–20 单位高，留足标注和箭头的空间。
- 只用 svg、g、path、line、polyline、polygon、rect、circle、ellipse、text。推荐根元素写 fill="none" stroke="black"。每根线画一次，线条沿中心线转换为统一墨色和笔宽。小实心圆点可单独设置 fill="black"。箭头用开口折线，尖端精确落在箭杆终点，例如 <path d="M0 20 H80 M68 13 L80 20 L68 27"/>。
- 信号框图优先用单独的 rect，框内放一个 text，写 text-anchor="middle"，横坐标取框中心，纵坐标取框中心加约三分之一字号。框高约两倍字号，框宽按文字宽度再加一到两个字的余量。箭杆与箭尖在设计坐标中对齐，箭尖对准框边即可。渲染器会模拟未接齐的框角、出头的边和提前收笔的箭头。
- 文字水平放置，每个 text 仅写一段纯文字或一个完整的 $公式$，用 x、y、font-size 和 text-anchor 定位。XML 中的 & 和 < 分别转义为 &amp; 和 &lt;。不要把文字转成描边轮廓。
- 不用 CSS、外部文件、网络链接、脚本、位图、defs、use、marker、tspan、裁剪、渐变、滤镜、动画或嵌套 svg。不要靠颜色、虚线样式或大面积填充表达含义。虚线用多段短线绘制。
- 曲线和坐标轴要与公式含义一致，示意图请说明是示意。无法可靠确定的数值不要标在图中。

以下是信号流向的示例。

```svg width=720
<svg viewBox="0 0 360 90" fill="none" stroke="black">
  <rect x="128" y="27" width="104" height="36"/>
  <path d="M4 45 H128 M232 45 H355 M120 39 L128 45 L120 51 M347 39 L355 45 L347 51"/>
  <g font-size="16" text-anchor="middle" fill="black" stroke="none">
    <text x="51" y="34">$x(t)$</text>
    <text x="180" y="51">线性系统</text>
    <text x="305" y="34">$y(t)$</text>
  </g>
</svg>
```

输出前请自行检查公式配对、围栏闭合、元件连接方向、单位、SVG 标签与标注位置。不要输出检查过程或这份说明。

以下是需要处理的内容。
