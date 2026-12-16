1-1 串联系统 $H(s)=H_1(s)H_2(s)$
```block
input: X(s)
series: H_1(s) -> H_2(s)
output: Y(s)
```
1-2 并联系统 $h(t)=h_1(t)-h_2(t)$
```block
parallel: h_1(t) | - h_2(t)
```
1-3 负反馈 $T(s)=\dfrac{G(s)}{1+G(s)H(s)}$
```block
input: R(s)
series: G(s)
feedback: - H(s)
output: Y(s)
```
1-4 单位正反馈
```block
input: X(z)
series: a -> z^{-1}
feedback: + 1
output: Y(z)
```
1-5 串并联组合
```block
parallel: h_1(t) -> h_2(t) | h_3(t)
feedback: - 1
```
1-6 三路求和 $y[k]=x[k]+x[k-1]+x[k-2]$
```block
input: x[k]
parallel: 1 | z^{-1} | z^{-2}
output: y[k]
```
