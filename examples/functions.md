1-1 正弦信号 $x(t)=\sin t$
```plot
ylabel: $x(t)$
fn: sin(t), 0, 2*pi
```
1-2 指数衰减 $y(t)=e^{-t}$
```plot
ylabel: $y(t)$
fn: exp(-t), 0, 5
```
1-3 阻尼振荡 $h(t)=e^{-0.5t}\sin(2\pi t)$
```plot
ylabel: $h(t)$
fn: exp(-0.5*t)*sin(2*pi*t), 0, 4
```
1-4 一阶系统的阶跃响应 $s(t)=(1-e^{-t})u(t)$
```plot
ylabel: $s(t)$
points: (-1,0) (0,0)
fn: 1-exp(-t), 0, 5
```
