1-1 单位阶跃，取 $u(0)=1$
```plot
xlabel: t
ylabel: $u(t)$
points: (-2,0) (0,0)
points: (0,1) (2,1)
open: (0,0)
closed: (0,1)
```
1-2 截断指数信号 $x(t)=e^{-t/2}[u(t)-u(t-2)]$
```plot
ylabel: $x(t)$
points: (-1,0) (0,0)
fn: exp(-t/2), [0, 2)
points: (2,0) (3,0)
open: (0,0)
closed: (2,0)
```
1-3 锯齿波 $x(t)=t-\lfloor t\rfloor$，取 $-1\le t<2$
```plot
ylabel: $x(t)$
fn: t+1, [-1, 0)
fn: t, [0, 1)
fn: t-1, [1, 2)
```
1-4 单点改值 $x(t)=1-|t|$，$|t|\le 1$，另取 $x(0)=2$
```plot
xlabel: t
ylabel: $x(t)$
points: (-1,0) (0,1) (1,0)
open: (0,1)
closed: (-1,0) (0,2) (1,0)
```
