1-1 独立电压源与独立电流源
```circuit
V1 a GND 5V down
R1 a b 2k right
I1 GND b 1mA up
```
1-2 压控电压源与压控电流源
```circuit
ground shared
E1 a GND label="\mu u_i" down
R1 a b 3k right
G1 b GND label="g_m u_i" down
W1 b out right
RL out GND 2k down
output out
```
1-3 流控电压源与流控电流源
```circuit
ground shared
H1 a GND label="r_m i_b" down
R1 a b 1k right
F1 GND b label="\beta i_b" up
```
1-4 水平支路的参考方向
```circuit
V1 a b label="u_s" right
R1 b c 5k right
I1 c d label="i_s" right
```
