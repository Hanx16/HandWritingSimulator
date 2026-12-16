1-1 单位冲激 $x(t)=\delta(t)$
```plot
impulse: (0,1)
```
1-2 冲激组合 $x(t)=2\delta(t+2)-\delta(t)+\delta(t-1)$
```plot
xlabel: t
ylabel: $x(t)$
impulse: (-2,2) (0,-1) (1,1)
```
1-3 周期冲激串 $p(t)=\sum_{k=-\infty}^{\infty}\delta(t-2k)$，只画 $-6\le t\le 6$
```plot
ylabel: $p(t)$
train: -6, 6, 2
```
1-4 余弦信号 $x(t)=\cos(2\pi t)$ 的双边频谱
$X(\omega)=\pi[\delta(\omega+2\pi)+\delta(\omega-2\pi)]$
```plot
xlabel: $\omega$
ylabel: $X(\omega)$
impulse: (-2*pi,pi) (2*pi,pi)
```
