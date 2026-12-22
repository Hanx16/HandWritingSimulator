# HandWritingSimulator

将中文文本和 LaTeX 公式排成横格手写页，导出为 PDF、PNG 或多页图片压缩包。Windows 桌面工作台集成了渲染、平板笔迹采集和本地模型训练。

**v2.0.0-beta.2 开发分支 · Windows x64 · [MIT](LICENSE) · [完整使用指南](docs/USER_GUIDE.md) · [AI 提示词](AI_PROMPT.md)**

[下载旧版 v1.3 Windows x64 便携包](https://github.com/Hanx16/HandWritingSimulator/releases/tag/v1.3)　选择 `HandWritingSimulator-1.3.0-win.zip`，完整解压到可写文件夹，双击 `HandWritingSimulator.exe`。已有 v1.1 或 v1.2 系列的用户可直接在「关于与更新」中检查更新。从 v1.0 升级请先备份旧版 `userdata`，解压新版后再迁移。

![使用系统字体生成的数学笔记示例](docs/demo.png)

上图由 [示例文档](examples/demo.md) 和本机系统字体生成。仓库不附带个人笔迹、个人模型、课程笔记或字体文件。无需采集或训练就能试用。

便携版启动时自动检查 GitHub 稳定版，可在「关于与更新」页关闭或手动检查。默认直连，可选「探测线路」比较 GitHub 和两个第三方镜像。程序按官方文件大小和 SHA-256 校验，确认重启后原位替换程序文件，保留 `userdata`。详见[更新说明](docs/USER_GUIDE.md#q7如何检查更新并保留个人数据)。

## v1.3 排版与自然手绘

- 连续插图用「图 3-1(a)」「图 3-1(b)」这样的图题，软件会优先把它们排在同一页。为减少页尾留白，会先收紧间距、适当缩小插图，再考虑分开排版。
- 独立题号尽量跟随下一行正文。行末只剩几个字符时，软件会尝试小幅压缩行宽。
- 函数图默认采用「自然手绘」，波形和折线带有轻微偏差，实心点用小圈涂成。需要核对坐标时可切换到「精确作图」。

## v1.2 新增系统框图和波形图

点「插入框图」，用 `series` 表示串联，用 `parallel` 表示并联，可选 `feedback` 加一条反馈支路。下面的上路先经过 A 和 B，下路经过 C，两路相加后作单位负反馈。见[六个框图示例](examples/blocks.md)。

````markdown
```block
parallel: A -> B | C
feedback: - 1
```
````

点「插入函数图」，填写表达式和区间即可画连续波形。点「插入折线图」可用 `points` 连接坐标，改用 `stem` 可画离散序列。见[函数示例](examples/functions.md)、[折线和离散序列示例](examples/plots.md)和[给 AI 的绘图短提示词](docs/PLOT_PROMPT.md)。

````markdown
```plot
ylabel: $h(t)$
fn: exp(-0.5*t)*sin(2*pi*t), 0, 4
```
````

分段函数每段单写一行，`fn: t, [0, 1)` 表示左端实心、右端空心。也可用 `open: (0,0)`、`closed: (0,1)` 单独标点。见[四种分段波形](examples/piecewise.md)。

冲激和箭头谱线用 `impulse`，每对坐标表示位置和权重。单位冲激写 `impulse: (0,1)`。等间隔冲激串写 `train: -6, 6, 2`，从 −6 到 6，每隔 2 画一个单位冲激。见[冲激与双边频谱示例](examples/impulses.md)。

## 手绘插图

打开 [图文示例](examples/diagrams.md) 可以试用电路、曲线、系统框图和行内图标。使用相对路径时请把 [signal.svg](examples/signal.svg) 放在示例旁边。也可以直接点桌面端「载入示例」。想让 AI 代写时，点「复制 AI 提示词」，粘贴后在末尾加上题目。

````markdown
:icon[lightbulb] 一阶低通滤波器
```circuit
R1 in out 10k right
C1 out GND 100n down
input in label="V_i"
output out label="V_o"
```
:icon[check] 传递函数 $H(s)=\dfrac{1}{1+sR_1C_1}$。
````

`svg` 代码块和本地 SVG 会转换为单色手绘线稿，图内标注使用当前字体。`circuit` 支持独立源、受控源和公共地线，见[电源与受控源示例](examples/sources.md)。当前只绘制原理图，不做电路仿真。语法和限制见[插图指南](docs/USER_GUIDE.md#插入手绘图和电路)。

## 从源码运行

准备 Windows 10/11 x64、WebView2 Runtime、Rust stable MSVC、Visual Studio C++ 构建工具、Windows SDK、Python 3.12、Node.js 24 和 npm。请安装 Windows 中文字体，推荐楷体和微软雅黑。以下命令在仓库根目录使用 PowerShell 执行。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci --prefix renderer
npm.cmd ci --prefix desktop
npm.cmd start --prefix desktop
```

首次安装需要联网下载依赖并编译 Rust 桌面端。启动后，点击「载入示例」，选择「内置标准正楷」，点击「开始生成手写页」。再次启动可以双击 `desktop/start.cmd`。

## 能做什么

- **文档排版**　按行读取 Markdown 文本，解析单美元符号包裹的数学式，支持分式、根式、上下标、矩阵和方程组。用逐列轮廓检测避开相邻行的墨迹。暂不支持完整 Markdown 语法。
- **书写效果**　调节墨色、透明度、笔宽、字距、扰动和纸张。可固定随机种子。桌面端使用 系统 WebView2 和 MathJax 排版，Python、NumPy 和 Pillow 渲染。
- **素材采集**　在可信局域网内用平板扫码书写，可选触控笔过滤、断点续写、撤销和回放。记录坐标、时间及设备可提供的压感、倾角。使用 SQLite 保存，可导出 JSONL。
- **个人模型**　用自己的单字符样本训练轨迹变化模型，也可利用汉字笔顺先验尝试生成未见字。训练使用 Python 和 PyTorch，Split A 和 Split B 默认由 Rust 推理。已有 NPZ 模型可直接使用。仅导入可信来源的模型。

## 2.0 开发分支 · 第二阶段

Tauri 2 使用系统 WebView2 加载原有 HTML、CSS 和 JavaScript。Rust 管理文件、渲染任务、SQLite 采集服务、训练进程和更新。便携版使用自带的 Python 渲染器，无需另装 Python 或 Node.js。桌面端按需启动 `render_v2 --worker`，每行输入一组 JSON 格式的命令行参数，输出逐行 JSON 事件。原有单次命令行用法保持可用。训练仍由独立的 Python 和 PyTorch 环境完成。

Windows x64 版在启动开发环境或打包时自动构建 `renderer/native`。渲染器读取原有 NPZ 权重、标签和参考笔迹，按原有顺序抽取随机数。Rust 库执行双向 GRU、注意力、轨迹变换及抬笔预测，复用 NumPy 提供的 OpenBLAS 和向量函数。标准模型无需转换或重训。缺少原生库、数学库接口不兼容或模型维度不匹配时，自动切回原有 NumPy 实现。内置正楷和直接取样的笔迹无需模型推理。

桌面渲染进程使用单线程 OpenBLAS，批量推理时 Rust 并行计算 GRU 的两个方向。进程复用最近一个档位的模型和最多 1024 批推理结果。更换档位或模型文件发生变化时重新加载。每次渲染按种子重置随机状态，命中缓存也照常抽取随机数。取消渲染、退出应用或空闲 5 分钟会释放进程及缓存。缓存仅存于内存，任务目录的 `coverage.json` 记录已加载模型的后端 `inference_backend`、本次推理耗时 `inference_seconds` 和缓存统计 `inference_cache`。

## 可选笔顺数据

默认的 Split A 同字训练不需要额外数据。Split B 和完整训练使用 [MakeMeAHanzi](https://github.com/skishore/makemeahanzi/tree/bddc96d41bef78427ed0e034e9f7e31d71fd1b92) 的 `graphics.txt`。如需使用，在源码运行或打包前安装 Git 并执行以下命令。

```powershell
.\.venv\Scripts\python.exe scripts/fetch_prior.py
```

脚本下载固定版本，将笔顺和对应许可文件放入 `experiments/priors/makemeahanzi/`。此目录不进入 Git。打包时保留训练和推理使用的 `character`、`medians`，在首条记录注明修改内容和日期，同时附带上游许可。原始文件不变。发布检查会逐条核对笔顺。数据遵循 [Arphic Public License](https://github.com/skishore/makemeahanzi/blob/bddc96d41bef78427ed0e034e9f7e31d71fd1b92/APL/english/ARPHICPL.TXT)，详见 [上游声明](https://github.com/skishore/makemeahanzi/blob/bddc96d41bef78427ed0e034e9f7e31d71fd1b92/COPYING)。

## 验证和打包

桌面测试会启动应用，用自带示例生成预览，并短暂开启本机回环采集。独立采集测试和命令行渲染还需要本机安装 Google Chrome。测试使用模拟输入。

```powershell
node capture/smoke.cjs
node scripts/test_diagrams.cjs
node scripts/test_updates.cjs
.\.venv\Scripts\python.exe scripts/test_sketch.py
.\.venv\Scripts\python.exe scripts/test_render_worker.py
npm.cmd run build:native --prefix desktop
.\.venv\Scripts\python.exe scripts/test_native_inference.py
.\.venv\Scripts\python.exe renderer/render_v2.py examples/demo.md output/demo
.\.venv\Scripts\python.exe scripts/benchmark_render.py output/demo
.\.venv\Scripts\python.exe renderer/render_v2.py examples/diagrams.md output/diagrams
```

`benchmark_render.py` 复用已有任务的排版和参数，在临时目录中连续渲染两次，报告首张预览、总耗时和相对原样张的变化像素数。计时包含文件输出，跳过 MathJax 排版。冷、热两次 PNG 必须逐字节一致。可用 `--profile`、`--root` 和 `--engine` 指定原档位、资源根目录和打包版引擎。对照旧版时保留原任务目录及源文件。

要对照同一份个人模型，可分别设置 `$env:HWS_INFERENCE="numpy"` 和 `$env:HWS_INFERENCE="rust"` 后运行上述基准。后者在无法使用原生实现时直接报错。运行 `Remove-Item Env:HWS_INFERENCE` 恢复自动选择。

构建 Windows 便携版需使用 Windows 10/11 自带的 .NET Framework 4.x C# 编译器构建更新助手。建议使用独立的轻量渲染环境，避免把训练依赖带入包内。

```powershell
python -m venv .pack_venv
.\.pack_venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
.\.pack_venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --onedir --name render_v2 --distpath desktop/build_engine --workpath tmp/pyi_work --specpath tmp --paths renderer renderer/render_v2.py
npm.cmd run build:release --prefix desktop
cargo test --locked --release --manifest-path desktop/src-tauri/Cargo.toml
$exe = Get-ChildItem release/tauri/win-*/HandWritingSimulator.exe | Sort-Object LastWriteTime -Descending | Select-Object -First 1
node scripts/smoke_desktop.cjs $exe.FullName
```

构建产物位于 `release/tauri/`，每次生成新的解包目录和经校验的 ZIP，默认没有代码签名。兼容旧版更新器的 `resources/app.asar` 仅包含版本信息。桌面测试使用临时副本、隔离的 WebView2 用户目录和合成笔迹。可设置 `HWS_TEST_PYTHON` 为装有 PyTorch 的 Python 路径，额外测试一轮训练和个人笔迹渲染。

## 隐私与许可

笔迹、训练模型、配对码、诊断日志和渲染缓存可能含敏感信息。使用前请阅读[本地数据说明](docs/USER_GUIDE.md#六文件存放位置备份与隐私说明)。采集服务使用 HTTP，仅在可信网络按需开启。提交反馈请使用合成样本，避免发送真实笔迹和访问链接。

项目代码采用 [MIT 许可](LICENSE)。Tauri、MathJax、NumPy、Pillow、PyTorch 等依赖按各自的许可证使用。系统字体由本机提供。
