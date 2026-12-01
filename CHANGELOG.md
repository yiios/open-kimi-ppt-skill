# 更新日志

[简体中文](CHANGELOG.md) | [English](CHANGELOG_EN.md)

本项目遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

## [1.4.0] - 2026-12-01

### 新增

- **零 Python 纯 Node.js 统一 CLI**：覆盖全链路 `check`、`convert`、`export`、`screenshot`（别名 `images`）、`surgical prep/edit/verify`、`serve` 与 `install`
- **纯 Node 视觉质检引擎（`screenshot`）**：基于内置离线 `editor/` 镜像 + Node 原生 CDP + 浏览器 Canvas，零 Python / 零 Pillow / 零 `agent-browser` / 零 `~/Downloads` 轮询；支持按页渲染（`-p`）、`png`/`jpg` 格式、`--scale`、总览图拼接（`overview.jpg`）、`--no-overview`、`.pptx` 渲染以及像素级差异对比（`--compare` / `--threshold` / `--diff-out`）
- **高保真本地 PPTX 导出（`export`）**：
  - 内置离线 Font Awesome 7 Free 图标解析（`elementType: icon`）
  - 内置纯 JS TTF → 非压缩 EOT v2.2（`.fntdata`）编码器与本地字体嵌入（`--embed-fonts` / `--no-embed-fonts`）
  - 含 `heatmap`/`sankey`/`treemap`/`sunburst` 图表或 LaTeX 公式的文稿自动切到本地离线浏览器桥接导出（支持 `--browser` 强制开启）
  - 规范 `.kanva.pptd` 默认输出文件名（`<name>.kanva.pptd` → `<name>.pptx`）
  - 原始 ZIP 重打包写入符合 `CT_Slide` 顺序的 `fade`/`none` 翻页切换并执行 OPC 完整性校验
- **对齐 Kimi.app v3.2.30 技能与设计体系**：新增 12 类视觉设计体裁指南（`reference/design.md` 与 `reference/profiles/*.md`）、三层字体体系指南（系统字体 / 18 款预设 CDN 字体 / Google Fonts，`reference/fonts.md`）、更新 `SKILL.md` 两阶段校验质检工作流及 CLI / Surgical 参考手册
- **PPTX 原位无损编辑（`surgical`）**：按 `p:sldIdLst` 放映顺序索引稳定段落 ID，保留 think-cell / `ppt/tags/` / `ppt/embeddings/` / `ppt/fonts/` 及未改动页原始 ZIP 字节不变；支持 `<a:br/>` 软换行行数校验、`<a:fld>` 自动字段保护、表格单元格索引、编辑锁、隐藏 `.before.pptx` 备份、`--merge-candidate` + `--manifest` 精确复放校验、`verify --self` OPC 校验，以及类 `prep.py` 可读输出（支持 `--json`）
- **升级 PPTX → PPTD 转换（`convert`）**：严格遵循 `p:sldIdLst` 放映顺序，支持 `clrMap` 与色彩修饰符、页面/版式/母版背景继承、带填充形状+文本拆分、合并单元格（忽略 `hMerge`/`vMerge`）、`custGeom`、连接线箭头、演讲者备注与不支持特性预警
- **升级 PPTD 校验（`check`）**：支持逗号分隔 `-s`/`--severity` 列表、更完整的 `background`/`customFonts`/`image`/`table`/`chart` 规则、可配置阈值的启发式排版预警（`TextOverflow`/`TextUnderFill`/`TextOcclusion`/`TextDrift`）以及扩展 `--level auto` 确定性修复
- 安装后的 Skill 自带 `bin/`、`lib/`、`editor/`、patched WASM 和纯 JS Node 依赖，可离线执行全链路命令

### 变更

- 全链路 `check` / `convert` / `export` / `screenshot` / `surgical` 彻底移除 Python 运行时依赖
- `export_pptx.py`、`export_images.py`、`convert_pptx.py`、`check_pptd.py` 统一作为兼容层，存在 Node 与 CLI 时自动转发到纯 Node CLI（同时保留原 Python 辅助函数兼容现有单测）
- 本地离线编辑器放行预设 CDN 与 Google Fonts 字体资源、补全字体/图片 MIME 类型，同时继续拦截 Kimi 云端业务 API 与 Google Drive 请求
- 逆向分析仅将 Kimi arm64 Rust CLI 作为开发期行为 oracle，不作为运行时依赖

### 修复

- 修复 `npx open-kimi-ppt-skill@latest install -y` 在 npm 将依赖提升（hoist）到父级 `node_modules` 时找不到运行时依赖导致安装失败的严重问题（改用 `createRequire(import.meta.url).resolve` 解析真实包路径）
- 修复 `__pycache__` / `*.pyc` / `*.pyo` 泄漏进入 npm 发布包与已安装 Skill 目录的问题

## [1.3.0] - 2026-08-07

### 新增

- 本地离线 neo-ppt 编辑器镜像（`editor/`）：无 iframe、无 `www.kimi.com`，支持打开 PPTD 文件夹编辑与官方 UI 内导出
- Skill install 同步拷贝完整 `editor/` 与 patched WASM，供已安装的 skill 树离线使用
- 图片 QA / `--browser` 导出改为打本地编辑器（`?ndExport=1` + `payload.json`），不再依赖 kimi.com

### 变更

- 默认 PPTX 导出统一走本地 patched WASM（单一真源 `editor/neo-ppt/assets/pptd_wasm_bg-DPPWdROu.wasm`）
- 本地编辑器关闭分享 / 云盘 / Google Drive 入口；拦截相关云端与 Google API 请求
- 移除旧 iframe 壳（`app.js` / `styles.css`）、废弃的 `export_host.html` 与未接线的浏览器顶栏导出胶水
- **务必升级**：本版本已彻底本地化，编辑与导出均走本地 neo-ppt 镜像 + patched WASM，不再经过官方云端导出链路，也不会再触发「官方导出需要签名」问题；请运行 `npx open-kimi-ppt-skill@latest install -y`（或交互选择目标目录）重新安装，将完全本地化的资源同步到已安装目录。

### 修复

- 修复系统深色主题导致的白屏闪烁（强制 light）
- 修复 demo / 只读打开后无法编辑、演示、导出（`isCreate: false` + 可编辑配置）
- 浏览器会话剥离 `HTTP(S)_PROXY`，避免公司代理 403 本地回环地址

## [1.2.0] - 2026-08-06

### 新增

- CLI 支持 `-h` / `--help` 与 `-V` / `--version`

### 变更

- npm 包名与 CLI 由 `open-kimi-ppt-skills` 统一为 `open-kimi-ppt-skill`（与 GitHub 仓库名一致）。请改用 `npx open-kimi-ppt-skill@latest`；旧包名将不再更新

## [1.1.3] - 2026-08-06

### 新增

- `install` 在交互终端下列出 `.agents` / `.codex` / `.claude` / `.cursor` / `.workbuddy` 技能目录，支持空格多选
- 支持 `-y/--yes`（非交互默认目录）、可重复的 `--target`
- `--all` 仅装到已检测到的 Agent 目录；对应目录不存在的 Agent 会跳过并提示，不会新建目录
- Windows 导出自动启动一个常驻调试浏览器（Chrome，未安装时回退 Edge），规避 agent-browser 无法自行拉起 Chrome 导致的导出失败；实例导出后常驻、后续导出复用同一个，也可用 `AGENT_BROWSER_CDP` 指定自己启动的调试浏览器

### 修复

- 修复 `find_download` 在 Downloads 目录扫描时因 `.crdownload` 被 Chrome 重命名而触发 `FileNotFoundError` 导致导出中断（Related to #4）

### 变更

- README 默认指引 AI 通过 `npx open-kimi-ppt-skill@latest install -y` 安装，不再建议 clone 仓库

## [1.1.2] - 2026-08-06

### 修复

- 修复中文 Windows 下 `export_pptx.py` / `export_images.py` 导出卡住或 GBK 解码失败（stdout 改走临时文件 + UTF-8）
- 规避 agent-browser `--download-path` 导致 Chrome 静默取消下载：改为点击下载并轮询默认 Downloads
- 修复 npm 包误打入 `__pycache__/*.pyc`（`files` 仅列出脚本源文件）

## [1.1.1] - 2026-08-06

### 新增

- PPTD 对齐官方元素级 `animations` 规范；Skill 补充动画 / `notes` 使用边界
- 对齐配图优先级、文风禁令、澄清提问、复刻细则、并行写页等官方策略
- 内置约 30 套 preset design system，并支持点名使用
- 恢复 `customFonts`（Google Fonts）与海报推荐尺寸
- 根目录主题目录：`theme.md` / `theme_EN.md`（含预览图）
- 示例项目 `example/xiaomi-yu7-ppt-animation`（页内元素入场动画）

### 变更

- 场景文档同步官方动画细则与 `customFonts` 引用
- README 补充元素动画、预设主题说明与示例 Prompt

## [1.0.2] - 2026-08-06

### 变更

- `install` 默认直接覆盖已安装的 Skill，无需再加 `--force`（旧的 `--force` 仍可兼容传入）

## [1.0.1] - 2026-08-06

### 新增

- Skill 工作流增加 **step0 本地前置检测**：生成前检查 Node.js 18+、npm/npx、python3，并提示需要 Chromium 系浏览器
- 导出脚本在启动时检测 **Node.js 18+** 与 **npm**；缺失或版本过低时给出明确安装指引
- CLI（`open-kimi-ppt-skill`）启动时校验 Node.js 主版本 ≥ 18
- 缺失 **PyYAML** 时自动 `pip install --user pyyaml`（与 Pillow / websocket-client 行为一致）

### 文档

- 补充多 Agent / 多模型实测截图（ChatGPT·Codex + 5.6 Luna、Reasonix + DeepSeek、WorkBuddy 等）
- 安装说明改为「自动 / 手动二选一」，并补充 Windows 路径说明
- README 结构与示例图更新

## [1.0.0] - 2026-08-05

### 新增

- 首次发布 `open-kimi-ppt-skill`
- PPTD 生成 / 编辑 / 复刻，默认同时交付可编辑 PPTD 项目与 PPTX 成品
- 浏览器侧导出 PPTX（嵌字体、淡入淡出切换），导出前可选多模态视觉质检
- 本地在线 PPTD 编辑器（`npx open-kimi-ppt-skill serve`）
- CLI 安装 Skill 到 `~/.agents/skills`（可用 `--target` 指定其他 Agent 目录）
