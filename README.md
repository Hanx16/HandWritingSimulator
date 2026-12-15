# HandWritingSimulator

将中文文本和 LaTeX 公式排成横格手写页，导出为 PDF、PNG 或多页图片压缩包。Windows 桌面工作台集成了渲染、平板笔迹采集和本地模型训练。

**v1.0 · Windows x64 · [MIT](LICENSE) · [完整使用指南](docs/USER_GUIDE.md)**

![使用系统字体生成的数学笔记示例](docs/demo.png)

上图由 [示例文档](examples/demo.md) 和本机系统字体生成。仓库不附带个人笔迹、个人模型、课程笔记或字体文件。无需采集或训练就能试用。

## 从源码运行

准备 Windows 10/11 x64、Python 3.12、Node.js 24 和 npm。请安装 Windows 中文字体，推荐楷体和微软雅黑。以下命令在仓库根目录使用 PowerShell 执行。

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci --prefix renderer
npm.cmd ci --prefix desktop
npm.cmd start --prefix desktop
```

首次安装需要联网下载依赖和 Electron。启动后，点击「载入示例」，选择「内置标准正楷」，点击「开始生成手写页」。再次启动可以双击 `desktop/start.cmd`。

## 能做什么

- **文档排版**　按行读取 Markdown 文本，解析单美元符号包裹的数学式，支持分式、根式、上下标、矩阵和方程组。用逐列轮廓检测避开相邻行的墨迹。暂不支持完整 Markdown 语法。
- **书写效果**　调节墨色、透明度、笔宽、字距、扰动和纸张。可固定随机种子。桌面端使用 Electron 内置 Chromium 布局，Python、NumPy 和 Pillow 渲染。
- **素材采集**　在可信局域网内用平板扫码书写，可选触控笔过滤、断点续写、撤销和回放。记录坐标、时间及设备可提供的压感、倾角。使用 SQLite 保存，可导出 JSONL。
- **个人模型**　用自己的单字符样本训练轨迹变化模型，也可利用汉字笔顺先验尝试生成未见字。训练需要 PyTorch，推理使用 NumPy。仅导入可信来源的模型。

## 可选笔顺数据

默认的 Split A 同字训练不需要额外数据。Split B 和完整训练使用 [MakeMeAHanzi](https://github.com/skishore/makemeahanzi/tree/bddc96d41bef78427ed0e034e9f7e31d71fd1b92) 的 `graphics.txt`。如需使用，在源码运行或打包前安装 Git 并执行以下命令。

```powershell
.\.venv\Scripts\python.exe scripts/fetch_prior.py
```

脚本下载固定版本，将笔顺和对应许可文件放入 `experiments/priors/makemeahanzi/`。此目录不进入 Git。安装后打包会包含这些资源及其许可证。数据遵循 [Arphic Public License](https://github.com/skishore/makemeahanzi/blob/bddc96d41bef78427ed0e034e9f7e31d71fd1b92/APL/english/ARPHICPL.TXT)，详见 [上游声明](https://github.com/skishore/makemeahanzi/blob/bddc96d41bef78427ed0e034e9f7e31d71fd1b92/COPYING)。

## 验证和打包

桌面测试会启动应用，用自带示例生成预览，并短暂开启本机回环采集。独立采集测试和命令行渲染还需要本机安装 Google Chrome。测试使用模拟输入。

```powershell
node scripts/smoke_desktop.cjs
node capture/smoke.cjs
.\.venv\Scripts\python.exe renderer/render_v2.py examples/demo.md output/demo
```

构建 Windows 便携版时，建议使用独立的轻量渲染环境，避免把训练依赖带入包内。

```powershell
python -m venv .pack_venv
.\.pack_venv\Scripts\python.exe -m pip install -r requirements.txt pyinstaller
.\.pack_venv\Scripts\python.exe -m PyInstaller --noconfirm --clean --onedir --name render_v2 --distpath desktop/build_engine --workpath tmp/pyi_work --specpath tmp --paths renderer renderer/render_v2.py
npm.cmd run build:release --prefix desktop
```

构建产物位于 `release/`，默认没有代码签名。可执行 `node scripts/smoke_desktop.cjs release/win-unpacked/HandWritingSimulator.exe` 验证解包版。测试会写入本地工作目录，请勿分发测试或使用过的目录。

## 隐私与许可

笔迹、训练模型、配对码、诊断日志和渲染缓存可能含敏感信息。使用前请阅读[本地数据说明](docs/USER_GUIDE.md#六文件存放位置备份与隐私说明)。采集服务使用 HTTP，仅在可信网络按需开启。提交反馈请使用合成样本，避免发送真实笔迹和访问链接。

项目代码采用 [MIT 许可](LICENSE)。Electron、MathJax、NumPy、Pillow、PyTorch 等依赖按各自的许可证使用。系统字体由本机提供。
