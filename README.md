# open-kimi-ppt-skill

[简体中文](README.md) | [English](README_EN.md)

[![npm version](https://img.shields.io/npm/v/open-kimi-ppt-skill)](https://www.npmjs.com/package/open-kimi-ppt-skill)
[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)

逆向 Kimi Slides（对齐 Kimi.app v3.2.30）实现的非官方演示文稿与视觉设计 Skill，让 AI Coding Agent 可以创建、编辑、复刻、质检并导出 PPT/PPTX，以及海报、信息图、社媒配图、架构图、简历、UI 原型等 12 类可编辑视觉设计稿。每次生成默认产出两份文件：可继续编辑的 PPTD 项目，以及嵌字体、带淡入淡出翻页切换的 PPTX（设计稿可直出高分 PNG/JPG）。支持页内元素动画、[预设主题](theme.md)、已有 `.pptx` 原位无损文本编辑（保留 think-cell 与嵌入表格）以及本地离线浏览器编辑器。支持 Codex、Claude Code、Cursor、WorkBuddy 等任何兼容 SKILL.md 规范的 Agent。

> [!IMPORTANT]
> 本项目通过逆向分析 Kimi Slides Skill、PPTD 格式以及公开网页编辑器的前端行为与通信协议实现，并非 Kimi 或 Moonshot AI 的官方项目，也未获得其认可或支持。项目依赖的公开前端资源和兼容协议可能随 Kimi 更新而失效，仅供学习与研究使用。

全链路核心命令（`check` / `convert` / `export` / `screenshot` / `surgical` / `serve`）已收口到**零 Python 纯 Node.js**，运行时不调用 Python、Pillow、agent-browser 或 Kimi App 的 Rust 原生二进制；跨平台实现仅依赖 OOXML ZIP/XML、YAML、离线 WebAssembly、离线 FA7 图标库与本地 Chromium（仅截图质检和特殊图表/公式浏览器导出需要）。

## 安装

需要 Node.js 18 或更高版本。**请用 `npx` 安装，不要 clone 仓库**：仓库图片多、体积大，`npx` 只取打包后的 Skill 文件。默认装到共享目录 `~/.agents/skills/open-kimi-ppt`（Windows 为 `%USERPROFILE%\.agents\skills\open-kimi-ppt`），多数 Agent 装一次即可发现。

### 方式一：让 AI 安装（推荐）

对 AI 说「帮我用 npx 安装 open-kimi-ppt skill」，或直接让它执行：

```bash
npx open-kimi-ppt-skill@latest install -y
```

**WorkBuddy 用户**：它发现不了共享目录，对 AI 说「帮我用 npx 安装 open-kimi-ppt skill 到 WorkBuddy」，或让它执行：

```bash
# macOS / Linux
npx open-kimi-ppt-skill@latest install --target ~/.workbuddy/skills
# Windows
npx open-kimi-ppt-skill@latest install --target %USERPROFILE%\.workbuddy\skills
```

### 方式二：终端手动安装

```bash
# 交互多选目录（空格选择、回车确认）
npx open-kimi-ppt-skill install

# 非交互：只装共享目录
npx open-kimi-ppt-skill install -y

# 装到全部已检测到的 Agent 目录（不存在的会跳过）
npx open-kimi-ppt-skill install --all
```

`--all` 与交互多选会检测以下目录：`~/.agents/skills`、`~/.codex/skills`、`~/.claude/skills`、`~/.cursor/skills`、`~/.workbuddy/skills`。

### Agent 发现不了 Skill 时

先用共享目录，不要默认对每个 Agent 各装一遍；确认某个 Agent 发现不了时，再为它单独指定目录（`--target` 可重复，Windows 下用 `%USERPROFILE%` 代替 `~`）：

```bash
npx open-kimi-ppt-skill@latest install --target ~/.codex/skills --target ~/.claude/skills
```

### 更新

再执行一次 `npx open-kimi-ppt-skill@latest install -y` 即可覆盖更新；当初用过 `--target` / `--all` 就带上相同参数。更新只替换 Skill 文件，不影响已生成的 PPTD / PPTX 项目。

## 使用

### 纯 Node 零 Python 核心命令

安装后的 Skill 自带 Node CLI、本地离线编辑器镜像、patched WASM 与运行时依赖，全程不需要 Python：

```bash
CLI="$HOME/.agents/skills/open-kimi-ppt/bin/open-kimi-ppt-skill.js"

# 1. 校验与确定性自动修复 PPTD
node "$CLI" check /path/to/deck --level auto
node "$CLI" check /path/to/deck -p 1,3 -s MissingField,SrcNotFound

# 2. PPTX -> PPTD 转换（遵循 p:sldIdLst 放映顺序，保留主题/表格/图表/备注）
node "$CLI" convert /path/to/input.pptx -o /path/to/pptd

# 3. 视觉质检截图与像素对比（纯 Node CDP + 浏览器 Canvas，零 Python/Pillow）
node "$CLI" screenshot /path/to/deck.pptd -o /path/to/deck/.qa-images --force
node "$CLI" screenshot /path/to/deck.pptd -p 2,5 -o /path/to/deck/.qa-images --force
node "$CLI" screenshot /path/to/poster.kanva.pptd -o /path/to/out --format png --no-overview --force
node "$CLI" screenshot /path/to/deck.pptd -o /path/to/out --compare /path/to/ref --threshold 0.02 --diff-out /path/to/diff --force

# 4. 离线导出 PPTX（离线 FA7 图标 + EOT 字体嵌入 + fade 切换 + OPC 校验）
node "$CLI" export /path/to/deck.pptd -o /path/to/deck.pptx --force
node "$CLI" export /path/to/deck.pptd -o /path/to/deck.pptx --transition none --no-embed-fonts --force

# 5. 已有 .pptx 原位无损文本编辑（保留 think-cell / 嵌入 Excel / 嵌入字体 / 未改页原始字节）
node "$CLI" surgical prep /path/to/report.pptx [--slide 4] [--json]
node "$CLI" surgical edit /path/to/report.pptx --ops /path/to/ops.json --dry-run
node "$CLI" surgical edit /path/to/report.pptx --ops /path/to/ops.json
node "$CLI" surgical verify --self /path/to/report.pptx
node "$CLI" surgical verify --before /path/to/.report.pptx.before.pptx --after /path/to/report.pptx
```

旧 Python 脚本入口（`check_pptd.py`、`convert_pptx.py`、`export_pptx.py`、`export_images.py`）保留为兼容层，存在 Node 环境时自动转发到上述纯 Node CLI。

### 让 Agent 生成 PPT

安装完成后，直接向 Agent 描述需求即可。默认会同时生成完整的 PPTD 项目目录（可继续编辑）和对应的 PPTX 文件；只有明确要求只输出 PPTD 时才会跳过 PPTX 生成。

为了更稳定的出品，Prompt 里最好带上风格（如「深色产品发布风」），或附上参考 PPT 模板；只写主题、不给风格时效果更容易波动。

#### Prompt 示例

**示例 1：小米 YU7（约 8 页，图片作背景）**

```text
使用 open-kimi-ppt 做一个介绍小米 yu7的 PPT,要求图片做背景,素材从网上找,8 页左右
```

| 在线编辑 PPTD | 导出 PPTX |
| :---: | :---: |
| [![小米 YU7 在线编辑](docs/images/example-yu7-editor.png)](docs/images/example-yu7-editor.png) | [![小米 YU7 导出 PPTX](docs/images/example-yu7-pptx.png)](docs/images/example-yu7-pptx.png) |

[![WorkBuddy 生成小米 YU7 PPT](docs/images/example-workbuddy-yu7.png)](docs/images/example-workbuddy-yu7.png)

**示例 2：DJI Pocket 4（图片作背景）**

```text
使用 open-kimi-ppt 帮我生成DJI Pocket4 的 PPT,要求图片做背景,素材从网上找
```

| 在线编辑 PPTD | 导出 PPTX |
| :---: | :---: |
| [![DJI Pocket 4 在线编辑](docs/images/example-dji-pocket4-editor.png)](docs/images/example-dji-pocket4-editor.png) | [![DJI Pocket 4 导出 PPTX](docs/images/example-dji-pocket4-pptx.png)](docs/images/example-dji-pocket4-pptx.png) |

**示例 3：iPhone 17 Pro（约 8 页）**

```text
使用 open-kimi-ppt 制作 iPhone 17 Pro 介绍 PPT
```

[![iPhone 17 Pro](docs/images/example-iphone-17pro.png)](docs/images/example-iphone-17pro.png)

**示例 4：带页内元素动画（现场演示）**

```text
使用 open-kimi-ppt 做一个介绍小米 yu7的 PPT,要求图片做背景,素材从网上找,8 页左右
要求带元素入场动画
```

成品示例见 [example/xiaomi-yu7-ppt-animation](example/xiaomi-yu7-ppt-animation)（含 PPTD 项目与 PPTX，可用 `npx open-kimi-ppt-skill serve` 打开预览动画）。

### 在线编辑与手动导出

建议直接让 AI 启动本地编辑器，例如说：

```text
帮我执行 npx open-kimi-ppt-skill serve
```

也可以自己在终端运行：

```bash
npx open-kimi-ppt-skill serve
```

然后打开 <http://127.0.0.1:55173/>，选择包含 `.pptd` 清单、`pages/` 和 `media/` 的完整项目文件夹，即可在浏览器中查看、编辑项目并导出 PPTX。仓库自带的 [example/dji-pocket4](example/dji-pocket4) 是一个完整的 18 页示例项目，可直接打开体验。

```bash
# 启动后自动打开浏览器
npx open-kimi-ppt-skill serve --open

# 使用其他端口
npx open-kimi-ppt-skill serve --port 56000
```

可写目录需要使用支持 File System Access API 的 Chromium 系浏览器；其他浏览器会回退为只读文件夹上传。按 `Ctrl+C` 停止服务。

### 浏览器发现与自定义 Chromium（`screenshot` / `--browser`）

标准 `check`、`convert`、`surgical` 以及默认本地 WASM `export` 仅需 Node.js 18+，**不启动浏览器**。仅在视觉质检截图（`screenshot`）、海报导出图片或使用 `--browser`（含 `heatmap`/`sankey`/`treemap`/`sunburst` 图表或 LaTeX 公式时自动启用）时需要本机 Chromium 系浏览器（Chrome / Edge / Chromium）。

- 纯 Node CDP 引擎在 macOS / Linux / Windows 上自动发现本机 Chrome / Edge / Chromium 并以无头模式启动，不再依赖 Python 或 `agent-browser`。
- 如需手动指定浏览器可执行文件路径，设置环境变量 `CHROME_PATH`；如需复用已启动的远程调试浏览器，自行以 `--remote-debugging-port=<端口>` 启动并设置 `AGENT_BROWSER_CDP=<端口>`，CLI 会优先接入该实例。

## 功能特性

- **零 Python 纯 Node 全链路**：`check`、`convert`、`export`、`screenshot`、`surgical`、`serve` 均在 macOS / Linux / Windows 上仅凭 Node.js 18+ 运行，不依赖 Python、Pillow、agent-browser 或 Kimi App 原生二进制。
- **12 类视觉设计体裁**：对齐 Kimi.app v3.2.30 设计系统，除演示文稿外还支持海报、信息图、社媒封面/轮播、架构与机制图、文档/简历、品牌视觉、商品详情、UI 原型、插画、邀请函等可编辑 `.kanva.pptd` 设计资产，支持直出高清 PNG/JPG 或 PPTX。
- **三层字体体系与离线图标**：内置系统字体、18 款预设 CDN 字体与 Google Fonts 三层字体指南；WASM 导出内置离线 Font Awesome 7 Free 图标解析与本地 EOT（`.fntdata`）字体嵌入。
- **高保真 PPTX 导出**：默认离线 patched WASM 导出，自动写入符合 `CT_Slide` 规范的淡入淡出翻页切换与 OPC 完整性检查；含 `heatmap`/`sankey`/`treemap`/`sunburst` 图表或 LaTeX 公式的文稿自动切到本地离线浏览器桥接导出。
- **纯 Node 视觉质检（`screenshot`）**：直接驱动本地离线 neo-ppt 镜像与浏览器 Canvas，零 `~/Downloads` 轮询，支持按页渲染（`-p`）、总览图拼接（`overview.jpg`）、无总览直出（`--no-overview`）、`.pptx` 渲染以及像素级差异对比（`--compare`）。
- **PPTX 原位无损编辑（`surgical`）**：针对已有 `.pptx` 的文案/数字修改，按 `p:sldIdLst` 放映顺序索引稳定段落 ID，保留 think-cell、嵌入 Excel、嵌入字体及未改动页原始 ZIP 字节不变，支持软换行校验、自动字段保护、编辑锁、隐藏备份与清单精确复放校验。
- **PPTD 校验与格式互转**：`check` 对齐 14+ 诊断类别、启发式排版/溢出检测与 `--level auto` 确定性修复；`convert` 精准提取放映顺序、主题色映射、母版背景、合并单元格、自定义路径、连接线箭头、图表与演讲者备注。
- **预设主题与元素动画**：内置约 30 套官方同款 preset（点名即可套用，见 [theme.md](theme.md)）；提示词要求「带元素入场动画」时自动编排页内动画。
- **在线编辑与安全可控**：通过本地浏览器编辑 PPTD 并自动保存，仅在用户授权目录内读写。

## 为什么选 open-kimi-ppt

常见 PPT Skill 大致分三类：用代码库直接拼 OOXML / pptxgenjs、整页生成图片再塞进 PPTX、或输出网页 HTML 翻页。open-kimi-ppt 走的是 PPTD 中间层 + 真实可编辑 PPTX 这条路线，想让 Agent 好写、人好看、PowerPoint 能改。

| | open-kimi-ppt | 代码拼 PPTX（如 pptxgenjs） | 整页图片 PPT | 网页 HTML PPT |
| --- | --- | --- | --- | --- |
| 交付物 | PPTD 项目 + PPTX | 多为仅 PPTX | 多为仅 PPTX | 单文件 HTML |
| Agent 友好度 | YAML 逐页描述，结构清晰 | 坐标/API 细节多，易排版翻车 | 依赖出图模型与提示词 | HTML/CSS 模板约束强 |
| PowerPoint 可编辑 | 文本、形状、图片可继续改 | 可编辑，但难二次精修 | 整页位图，难改字 | 不是原生 PPTX |
| 视觉质量 | 真实版式 + 导出前多模态质检 | 依赖 Agent 手调布局 | 画面统一，偏海报感 | 动效强，适合演示分享 |
| 二次编辑 | 浏览器可视化编辑 + 自动保存 | 主要靠改代码重导出 | 基本需重新出图 | 改 HTML 源码 |
| 适用场景 | 要交可改的正式 PPTX，又要好看 | 结构化汇报、模板填充 | 视觉统一的海报风讲稿 | 浏览器内演讲 / 发布会 |

具体来说：

- PPTD 用 YAML 描述主题、布局与元素，比直接写 OOXML / pptxgenjs 更稳，也比整页渲一张图更方便局部修改。
- 默认同时交付两份文件：可继续迭代的 PPTD 项目，加上嵌字体、带淡入淡出翻页的 PPTX，不是只给半成品。
- 提示词写「要求带元素入场动画」即可启用元素动画，具体效果与节奏由 AI 处理，不用自己点名动画类型。
- 导出的 PPTX 里，文本框、形状仍可在 PowerPoint / WPS 中编辑，不像图片型 PPT 只能当海报。
- 浏览器里可以预览、微调、配置切换动画并再次导出，不用每次都让 Agent 重跑全流程。
- 导出前会做视觉质检：整页截图加总览图，检查遮挡、出界、对比度、溢出等问题，修完再出 PPTX。
- 不绑定官方模型，成本更低。相对官方 Kimi Slides，可以在任意兼容 Agent 里使用 DeepSeek 等低成本模型；模型不支持多模态时，按 PPTD 规范生成也能做出像样的成品，有多模态时再做一遍视觉质检会更稳。

[![DeepSeek 生成 Liquid Glass 风格 PPT](docs/images/example-deepseek-liquid-glass.png)](docs/images/example-deepseek-liquid-glass.png)

*上图：在 WorkBuddy 中用 DeepSeek-V4-Flash 生成的 Apple Liquid Glass 风格 PPT。*

[![Reasonix + DeepSeek 生成 DJI Pocket 4 Pro PPT](docs/images/example-reasonix-deepseek.png)](docs/images/example-reasonix-deepseek.png)

*上图：在 Reasonix 中使用 DeepSeek-V4-Flash 生成 DJI Pocket 4 Pro PPT。*

[![ChatGPT / Codex 使用 5.6 Luna 生成 iPhone 17 Pro PPT](docs/images/example-codex-iphone17pro.png)](docs/images/example-codex-iphone17pro.png)

*上图：在 ChatGPT / Codex 中使用 5.6 Luna 模型生成的 iPhone 17 Pro PPT。*

### 关于风格与主题

默认 **不会** 自动套用固定主题：未指定风格时由 Agent 按场景指南自行发挥。Skill 内另附约 30 套官方同款 preset，**仅在你点名时**才会使用（例如「用 pine-green-strategy」）。

完整主题名、风格说明与预览图见 **[theme.md](theme.md)**。

> [!TIP]
> 建议在 Prompt 里写明 PPT 风格、点名一套 preset，或直接附上参考 PPT / PPTX 模板。有风格约束或模板参照时，效果会稳定不少；只给主题不给风格时，Agent 只能自行发挥，容易波动。

常见用法：

1. **在 Prompt 里描述风格**：例如「深色科技风」「杂志排版」「苹果 liquid glass」「极简留白 + 大字报」等；
2. **点名预设主题**：例如「用 `pine-green-strategy`」——主题列表见 [theme.md](theme.md)；
3. **提供参考模板**：上传现有 PPT / PPTX / 截图，让 Agent 迁移配色、版式与风格。

可组合使用：先点名 preset 或给模板定调，再用一句话补充本次要强化的风格。

## 界面预览

| 在线编辑 PPTD | 导出 PPTX |
| :---: | :---: |
| [![在线编辑 PPTD](docs/images/editor-overview.png)](docs/images/editor-overview.png) | [![导出 PPTX](docs/images/export-pptx.png)](docs/images/export-pptx.png) |

## 什么是 PPTD

PPTD 是一种基于 YAML 的演示文稿 DSL，是 OOXML 之上的简化抽象层：保留主题、页面布局、元素位置等核心信息，去除了 Master 等复杂嵌套，每页自包含、所见即所得。完整的格式定义见 [reference/pptd.md](skills/open-kimi-ppt/reference/pptd.md)。

一个完整的 PPTD 项目目录结构如下：

```text
deck/
  deck.pptd     # 清单文件
  pages/        # 每页一个 .page 文件
  media/        # 本地媒体资源（如有）
  deck.pptx     # 默认同步生成的 PPTX 成品
```

## 工作原理与安全边界

- CLI 只在 `127.0.0.1` 启动静态文件服务，不会监听局域网地址。
- 浏览器只在用户主动授权后读取完整 PPTD 项目目录。
- 保存回调只允许修改 `.pptd` 和 `.page` 文件，并拒绝绝对路径与 `..` 路径越界。
- 默认编辑与 PPTX / 图片导出使用本地 neo-ppt 镜像 + patched WASM，**不依赖** `www.kimi.com`；远程图片、字体若被文稿引用仍可能从对应服务器加载。
- 视觉质检（`screenshot`）与 `--browser` 路径通过纯 Node CDP 驱动同一套本地离线编辑器（需本机 Chromium/Chrome/Edge），不再访问公开 Kimi 站；旧 `export_pptx.py`/`export_images.py` 仅作为转发兼容入口。
- 本项目不会提供或注入 Kimi 登录令牌，也不会访问用户的 Kimi 私有文稿。

## 本地开发

```bash
npm install --global .
npm test
npm run pack:check
```

## 声明

Kimi、Kimi Slides 及相关商标归其权利人所有。
