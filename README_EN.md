# open-kimi-ppt-skill

[简体中文](README.md) | [English](README_EN.md)

[![npm version](https://img.shields.io/npm/v/open-kimi-ppt-skill)](https://www.npmjs.com/package/open-kimi-ppt-skill)
[![node](https://img.shields.io/badge/node-%3E%3D18-brightgreen)](https://nodejs.org)

An unofficial presentation and visual-design skill for AI coding agents, reverse-engineered from Kimi Slides (aligned with Kimi.app v3.2.30). It lets your agent create, edit, replicate, visually QA, and export PPT/PPTX decks as well as 12 genres of editable visual design assets (posters, infographics, social media visuals, architecture/mechanism diagrams, resumes/documents, brand identity, product/e-commerce visuals, UI mockups, illustrations, invitations). Each presentation produces two outputs by default: an editable PPTD project and a PPTX with embedded fonts and fade page transitions (visual designs can export crisp high-res PNG/JPG directly). Supports on-slide element animations, [preset themes](theme_EN.md), lossless in-place surgical text editing for existing `.pptx` files (preserving think-cell and embedded Excel workbooks), and an offline local browser editor. Works with Codex, Claude Code, Cursor, WorkBuddy, and any agent that supports the SKILL.md format.

> [!IMPORTANT]
> This project is implemented by reverse-engineering the Kimi Slides skill, the PPTD format, and the frontend behavior and communication protocol of the publicly accessible web editor. It is not an official Kimi or Moonshot AI project and is not endorsed or supported by them. Public frontend resources and compatibility contracts used by this project may change without notice. Provided for learning and research purposes only.

The full workflow (`check`, `convert`, `export`, `screenshot`, `surgical`, `serve`) runs in **zero-Python pure Node.js**. It never invokes Python, Pillow, `agent-browser`, or the Kimi App Rust native binary at runtime; the cross-platform toolchain relies only on OOXML ZIP/XML, YAML, offline WebAssembly, an offline Font Awesome 7 icon bundle, and local Chromium (needed only for screenshot QA and optional browser-bridged export).

## Install

Node.js 18 or later is required. **Install with `npx` — do not clone the repository**: the repo ships many images and is heavy, while `npx` only fetches the packaged skill files. The default location is the shared directory `~/.agents/skills/open-kimi-ppt` (Windows: `%USERPROFILE%\.agents\skills\open-kimi-ppt`), which most agents discover with a single install.

### Option 1: Ask your agent (recommended)

Say "Install the open-kimi-ppt skill for me with npx", or have it run:

```bash
npx open-kimi-ppt-skill@latest install -y
```

**WorkBuddy users**: WorkBuddy can't discover the shared directory. Say "Install the open-kimi-ppt skill for me with npx into WorkBuddy", or have it run:

```bash
# macOS / Linux
npx open-kimi-ppt-skill@latest install --target ~/.workbuddy/skills
# Windows
npx open-kimi-ppt-skill@latest install --target %USERPROFILE%\.workbuddy\skills
```

### Option 2: Manual install

```bash
# Interactive checklist (space to select, Enter to confirm)
npx open-kimi-ppt-skill install

# Non-interactive: shared directory only
npx open-kimi-ppt-skill install -y

# All detected agent skill directories (missing ones are skipped)
npx open-kimi-ppt-skill install --all
```

Directories detected by `--all` and the interactive checklist: `~/.agents/skills`, `~/.codex/skills`, `~/.claude/skills`, `~/.cursor/skills`, `~/.workbuddy/skills`.

### When an agent can't discover the skill

Start with the shared directory instead of installing once per agent. If a specific agent can't discover the skill there, pass its directory explicitly (`--target` may be repeated; on Windows use `%USERPROFILE%` instead of `~`):

```bash
npx open-kimi-ppt-skill@latest install --target ~/.codex/skills --target ~/.claude/skills
```

### Update

Run `npx open-kimi-ppt-skill@latest install -y` again to overwrite the local installation; if you originally used `--target` / `--all`, pass the same flags. Updating only replaces the skill files and does not touch PPTD / PPTX projects you already generated.

## Usage

### Pure Node zero-Python core commands

The installed skill bundles its Node CLI, offline editor mirror, patched WASM, and pure-JS runtime dependencies — Python is not required anywhere in the workflow:

```bash
CLI="$HOME/.agents/skills/open-kimi-ppt/bin/open-kimi-ppt-skill.js"

# 1. Validate and deterministically auto-repair PPTD
node "$CLI" check /path/to/deck --level auto
node "$CLI" check /path/to/deck -p 1,3 -s MissingField,SrcNotFound

# 2. Convert PPTX -> PPTD (follows p:sldIdLst presentation order, preserves themes/tables/charts/notes)
node "$CLI" convert /path/to/input.pptx -o /path/to/pptd

# 3. Render screenshots, overview sheet, and pixel diffs (pure Node CDP + browser Canvas, zero Python/Pillow)
node "$CLI" screenshot /path/to/deck.pptd -o /path/to/deck/.qa-images --force
node "$CLI" screenshot /path/to/deck.pptd -p 2,5 -o /path/to/deck/.qa-images --force
node "$CLI" screenshot /path/to/poster.kanva.pptd -o /path/to/out --format png --no-overview --force
node "$CLI" screenshot /path/to/deck.pptd -o /path/to/out --compare /path/to/ref --threshold 0.02 --diff-out /path/to/diff --force

# 4. Offline PPTX export (offline FA7 icons + EOT font embedding + fade transitions + OPC check)
node "$CLI" export /path/to/deck.pptd -o /path/to/deck.pptx --force
node "$CLI" export /path/to/deck.pptd -o /path/to/deck.pptx --transition none --no-embed-fonts --force

# 5. Lossless in-place surgical text edits on existing .pptx (preserves think-cell, embedded Excel, fonts, untouched ZIP bytes)
node "$CLI" surgical prep /path/to/report.pptx [--slide 4] [--json]
node "$CLI" surgical edit /path/to/report.pptx --ops /path/to/ops.json --dry-run
node "$CLI" surgical edit /path/to/report.pptx --ops /path/to/ops.json
node "$CLI" surgical verify --self /path/to/report.pptx
node "$CLI" surgical verify --before /path/to/.report.pptx.before.pptx --after /path/to/report.pptx
```

Legacy Python script entry points (`check_pptd.py`, `convert_pptx.py`, `export_pptx.py`, `export_images.py`) remain as compatibility shims that automatically delegate to the Node CLI above when Node is present.

### Generate a presentation with your agent

Once installed, just describe what you need. By default you get both the complete, editable PPTD project directory and the matching PPTX file. PPTX generation is skipped only when you explicitly ask for PPTD-only output.

For more stable quality, put a style in the prompt (e.g. “dark product-launch look”) or attach a reference PPT template; topic-only prompts without style guidance tend to vary more.

```text
Use open-kimi-ppt to create a liquid-glass-style deck about the history of Apple.
```

**Example: Xiaomi YU7 (~8 pages, images as backgrounds)**

```text
Use open-kimi-ppt to create a Xiaomi YU7 intro PPT, with images as backgrounds from the web, about 8 pages.
```

[![WorkBuddy generating Xiaomi YU7 PPT](docs/images/example-workbuddy-yu7.png)](docs/images/example-workbuddy-yu7.png)

**Example: iPhone 17 Pro (~8 pages)**

```text
Use open-kimi-ppt to create an iPhone 17 Pro intro PPT.
```

[![iPhone 17 Pro](docs/images/example-iphone-17pro.png)](docs/images/example-iphone-17pro.png)

**Example: on-slide element animations (live presentation)**

```text
Use open-kimi-ppt to create a Xiaomi YU7 intro PPT, with images as backgrounds from the web, about 8 pages.
Require element entrance animations.
```

See the sample deck at [example/xiaomi-yu7-ppt-animation](example/xiaomi-yu7-ppt-animation) (PPTD project + PPTX; open with `npx open-kimi-ppt-skill serve` to preview animations).

### Edit online and export manually

Prefer asking your agent to start the local editor, for example:

```text
Run npx open-kimi-ppt-skill serve for me.
```

Or run it yourself in a terminal:

```bash
npx open-kimi-ppt-skill serve
```

Then open <http://127.0.0.1:55173/> and choose a complete project folder containing the `.pptd` manifest, `pages/`, and `media/` to view, edit, and export PPTX in the browser. The bundled [example/dji-pocket4](example/dji-pocket4) project — a complete 18-page deck — is ready to open for a quick tour.

```bash
# Open the browser after startup
npx open-kimi-ppt-skill serve --open

# Use another port
npx open-kimi-ppt-skill serve --port 56000
```

Writable folder access requires a Chromium-based browser with the File System Access API. Other browsers fall back to read-only folder upload. Press `Ctrl+C` to stop the server.

### Browser discovery & custom Chromium (`screenshot` / `--browser`)

Standard `check`, `convert`, `surgical`, and default local WASM `export` need **Node.js 18+ only** and never launch a browser. A local Chromium-based browser (Chrome / Edge / Chromium) is only needed for visual QA (`screenshot`), poster image rendering, or `--browser` PPTX export (auto-triggered when a deck uses `heatmap`/`sankey`/`treemap`/`sunburst` charts or LaTeX formulas).

- The built-in pure-Node CDP engine automatically discovers and launches headless Chrome / Edge / Chromium on macOS, Linux, and Windows — no Python or `agent-browser` required.
- To point to a specific browser binary, set `CHROME_PATH`; to attach to a browser you launched yourself with `--remote-debugging-port=<port>`, set `AGENT_BROWSER_CDP=<port>`.

## Features

- **Zero-Python pure Node toolchain**: `check`, `convert`, `export`, `screenshot`, `surgical`, and `serve` run on macOS, Linux, and Windows with Node.js 18+ only — no Python, Pillow, `agent-browser`, or Kimi App native binary.
- **12-genre visual design system**: aligned with Kimi.app v3.2.30, supporting editable `.kanva.pptd` posters, infographics, social media covers/carousels, architecture/mechanism diagrams, documents/resumes, brand identity, product/e-commerce visuals, UI mockups, illustrations, and invitations, exporting directly to high-res PNG/JPG or PPTX.
- **3-tier font system & offline icons**: system fonts + 18 preset CDN fonts + Google Fonts; local WASM export bundles an offline Font Awesome 7 Free icon resolver and pure-JS EOT (`.fntdata`) font embedding.
- **High-fidelity PPTX export**: offline patched WASM export with `CT_Slide`-compliant fade transitions and OPC integrity verification; decks containing `heatmap`/`sankey`/`treemap`/`sunburst` charts or LaTeX formulas automatically route through the local offline browser bridge.
- **Pure-Node visual QA (`screenshot`)**: drives the bundled offline neo-ppt mirror over built-in CDP + browser Canvas with zero `~/Downloads` polling; supports selective page rendering (`-p`), `overview.jpg` stitching, `--no-overview`, `.pptx` rendering, and pixel-level diffing (`--compare`).
- **Lossless in-place PPTX surgical editing (`surgical`)**: edits localized text on existing `.pptx` files in `p:sldIdLst` presentation order while keeping think-cell tags, embedded Excel workbooks, embedded fonts, and untouched slides byte-identical at the raw ZIP entry level, with soft-break protection, auto-field rejection, edit locking, hidden backups, and manifest replay verification.
- **Validation & PPTX conversion**: `check` covers 14+ diagnostic categories, heuristic text layout warnings, and `--level auto` deterministic repairs; `convert` preserves presentation order, `clrMap` color transforms, master/layout backgrounds, merged tables, custom geometries, connector arrows, charts, and speaker notes.
- **Preset themes & element animations**: ~30 official-style presets invoked only when named (see [theme_EN.md](theme_EN.md)); add `Require element entrance animations` to enable staged on-slide animations.
- **Online editor & secure boundaries**: edit local PPTD projects in the browser with autosave, strictly scoped to user-authorized folders.

## Why open-kimi-ppt

Most PPT skills fall into three buckets: assemble OOXML / pptxgenjs in code, render each slide as a full-bleed image, or ship a swipeable HTML deck. open-kimi-ppt takes a different path: a PPTD intermediate layer plus real editable PPTX output, meant to be easy for agents to write and still editable in PowerPoint.

| | open-kimi-ppt | Code-built PPTX (e.g. pptxgenjs) | Full-slide image PPT | Web HTML PPT |
| --- | --- | --- | --- | --- |
| Deliverable | PPTD project + PPTX | Usually PPTX only | Usually PPTX only | Single HTML file |
| Agent-friendly | Clear per-page YAML | Lots of coordinates/API detail | Depends on image models & prompts | Strong HTML/CSS template constraints |
| Editable in PowerPoint | Text, shapes, images stay editable | Editable, but hard to refine later | Flat bitmaps — hard to reword | Not native PPTX |
| Visual quality | Real layouts + multimodal QA before export | Relies on agent layout tuning | Cohesive, poster-like | Strong motion; great for live demos |
| Re-editing | Browser visual editor + autosave | Mostly re-run code | Usually regenerate images | Edit HTML source |
| Best for | Formal PPTX you still need to tweak | Structured reports / template fills | Visually unified poster decks | In-browser talks / launches |

Specifically:

- PPTD describes theme, layout, and elements in YAML, which is more stable than raw OOXML / pptxgenjs and easier to edit locally than full-slide images.
- You get both deliverables by default: an iterable PPTD project plus a ready-to-open PPTX with embedded fonts and fade page transitions.
- Add `Require element entrance animations` to the prompt and the agent chooses effects and timing for you.
- Text boxes and shapes in the exported PPTX remain editable in PowerPoint / WPS, unlike image-only decks.
- You can preview, tweak, set transitions, and re-export in the browser without rerunning the whole agent flow.
- Before export, full-page screenshots plus an overview sheet are used to catch occlusion, overflow, contrast, and layout issues.
- It is not locked to the official model, so it costs less. Unlike official Kimi Slides, you can run this in any compatible agent with cheaper models such as DeepSeek. Even without multimodal vision, a model that follows the PPTD spec can still produce decent decks; with a multimodal model you additionally get the visual QA pass.

[![DeepSeek generating a Liquid Glass-style PPT](docs/images/example-deepseek-liquid-glass.png)](docs/images/example-deepseek-liquid-glass.png)

*Above: an Apple Liquid Glass-style deck generated with DeepSeek-V4-Flash in WorkBuddy.*

[![Reasonix + DeepSeek generating DJI Pocket 4 Pro PPT](docs/images/example-reasonix-deepseek.png)](docs/images/example-reasonix-deepseek.png)

*Above: a DJI Pocket 4 Pro deck generated with DeepSeek-V4-Flash in Reasonix.*

[![ChatGPT / Codex with 5.6 Luna generating an iPhone 17 Pro PPT](docs/images/example-codex-iphone17pro.png)](docs/images/example-codex-iphone17pro.png)

*Above: an iPhone 17 Pro deck generated with the 5.6 Luna model in ChatGPT / Codex.*

### Style and themes

By default the agent **does not** auto-apply a fixed theme: without a style cue it follows the scenario guides. The skill also ships ~30 official-style presets, used **only when you name one** (e.g. “use pine-green-strategy”).

Browse theme IDs, descriptions, and preview images in **[theme_EN.md](theme_EN.md)**.

> [!TIP]
> It helps to state a PPT style in the prompt, name a preset, or attach a reference PPT / PPTX template. With a style constraint or template to follow, output is noticeably more consistent. Topic-only prompts leave the agent to invent a look, so results vary more.

Common approaches:

1. **Describe the style in the prompt** — e.g. dark tech, magazine layout, Apple liquid glass, minimal big-type poster slides;
2. **Name a preset theme** — e.g. “use `pine-green-strategy`”; see the catalog in [theme_EN.md](theme_EN.md);
3. **Provide a reference template** — upload an existing PPT / PPTX / screenshot and ask the agent to transfer colors, layout, and overall style.

You can combine these: lock the look with a preset or template, then add one line about the style you want to emphasize.

## Screenshots

| Edit PPTD online | Export PPTX |
| :---: | :---: |
| [![Edit PPTD online](docs/images/editor-overview.png)](docs/images/editor-overview.png) | [![Export PPTX](docs/images/export-pptx.png)](docs/images/export-pptx.png) |

## What is PPTD

PPTD is a YAML-based presentation DSL — a simplified abstraction layer over OOXML. It preserves the essentials (theme, page layout, element positions) while dropping complex nesting such as Masters; every page is self-contained — what you see is what you get. See [reference/pptd.md](skills/open-kimi-ppt/reference/pptd.md) for the complete definition.

A complete PPTD project looks like this:

```text
deck/
  deck.pptd     # manifest
  pages/        # one .page file per slide
  media/        # local media assets (if any)
  deck.pptx     # PPTX generated by default
```

## How it works and security boundaries

- The CLI serves static files on `127.0.0.1` only and does not listen on LAN interfaces.
- The browser reads a complete PPTD project directory only after explicit user authorization.
- Save callbacks may only modify `.pptd` and `.page` files; absolute paths and `..` traversal are rejected.
- Default editing and PPTX/image export use the local neo-ppt mirror plus patched WASM and do **not** depend on `www.kimi.com`. Remote images or fonts referenced by the deck may still be fetched from their hosts.
- Visual QA (`screenshot`) and `--browser` export drive that same local offline editor via pure-Node CDP (local Chromium/Chrome/Edge required) and never hit the public Kimi site; legacy `export_pptx.py` / `export_images.py` act as thin forwarding shims.
- This project does not provide or inject Kimi login tokens and does not access private Kimi documents.

## Local development

```bash
npm install --global .
npm test
npm run pack:check
```

## Legal

Kimi, Kimi Slides, and related trademarks belong to their respective owners.
