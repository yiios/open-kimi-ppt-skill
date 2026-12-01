# Open Kimi PPT Node CLI Reference

All commands run purely on **Node.js 18+** with zero Python runtime dependency.
When invoked from an installed skill tree, set:

```bash
CLI="$SKILL_DIR/bin/open-kimi-ppt-skill.js"
```

(Or use `npx open-kimi-ppt-skill <command>` when invoking the npm package directly.)

## `check` — Validate and Auto-Repair PPTD

```bash
node "$CLI" check path/deck
node "$CLI" check path/deck -p 1,3 -s all
node "$CLI" check path/deck -p 2-10 --level keep
node "$CLI" check path/deck --level auto
```

Options:
- `-i, --input <dirOr.pptd>`: PPTD project directory or `.pptd` manifest.
- `-p, --page <spec>`: 1-based page filter (`all`, `1`, `1,3`, `2-5`).
- `-s, --severity <spec>`: `all`, `error`, `warning`, or comma-separated issue types (e.g. `MissingField,SrcNotFound`).
- `--level <keep|auto>`: `keep` (default) reports only; `auto` performs deterministic safe repairs (type coercion, invalid optional field removal, arrow normalization `triangle -> arrow` / `none -> null`, YAML rewrite).
- `--text-overflow-width-ratio <n>`, `--text-overflow-height-ratio <n>`, `--text-overflow-min-overflow-px <n>`: heuristic text-overflow tolerances.

Checked diagnostics (14+ categories):
`YamlParseError`, `FileReadError`, `InvalidPPTDFile`, `MissingField`, `InvalidField`, `InvalidType`, `InvalidElement`, `InvalidValueError`, `OutOfRange`, `InvalidTheme`, `PageNotFound`, `UnknownField`, `BoundsOutside`, `SrcNotFound`, `TextOverflow`, `TextUnderFill`, `TextOcclusion`, `TextDrift`.

Output format:
```text
[fixed: false][Error:InvalidType] pages/page-1.page id="title" Expected 4 numbers for bounds
[fixed: false][Warning:TextOverflow] pages/page-2.page id="body" Text may overflow its bounds
```

Warnings exit `0`; unfixed errors exit `1`. Heuristic layout warnings (`TextOverflow`, `TextUnderFill`, `TextOcclusion`, `TextDrift`) and intentional design choices (bleed, deliberate overlap) should be judged visually.

## `convert` — Convert `.pptx` to PPTD

```bash
node "$CLI" convert path/deck.pptx
node "$CLI" convert path/deck.pptx -o path/output/
```

Extracts slides in presentation order (`p:sldIdLst`), theme colors and `clrMap` transforms, layout/master backgrounds, grouped shapes, shapes + text, connectors/arrows, images (to `media/`), merged tables, charts, and speaker notes into a valid PPTD v2 directory (`presentation.pptd`, `pages/page-N.page`, `media/`). Reports any unsupported OOXML features (e.g. SmartArt, 3D, add-ins).

## `screenshot` — Render PPTD / PPTX to Images & Visual QA Overview

```bash
# Render all pages + stitched overview.jpg (for multimodal QA)
node "$CLI" screenshot path/deck.pptd -o path/deck/.qa-images

# Render specific pages only (fast iteration after fixing pages 2 and 5)
node "$CLI" screenshot path/deck.pptd -p 2,5 -o path/deck/.qa-images --force

# Export clean single-page poster PNG/JPG without overview stitching
node "$CLI" screenshot path/poster.kanva.pptd -o path/out --format png --no-overview --force

# Compare against reference screenshots (writes red pixel diff images)
node "$CLI" screenshot path/deck.pptd -o path/out --compare path/ref --threshold 0.02 --diff-out path/diff --force

# Render an existing .pptx (for visual check after surgical edits)
node "$CLI" screenshot path/report.pptx -p 4 -o path/.qa-images --force
```

Uses the bundled offline `editor/` mirror + local Chromium via pure Node CDP (no Python, no Pillow, no `www.kimi.com`, no `~/Downloads` polling). Requires a Chromium-based browser on the machine.

## `export` — Export PPTD to PPTX

```bash
# Default: offline local patched WASM (with offline FA7 icons + EOT font embedding + fade transitions + OPC check)
node "$CLI" export path/deck.pptd -o path/deck.pptx --force

# Override transition or font embedding
node "$CLI" export path/deck.pptd -o path/deck.pptx --transition none --no-embed-fonts --force

# Force local offline browser renderer (auto-selected when deck contains heatmap/sankey/treemap/sunburst or LaTeX)
node "$CLI" export path/deck.pptd -o path/deck.pptx --browser --force
```

## `surgical` — Lossless In-Place PPTX Text Editing

```bash
node "$CLI" surgical prep path/report.pptx [--slide N] [--json]
node "$CLI" surgical edit path/report.pptx --ops .report.pptx.ops.json [--dry-run] [-o out.pptx] [--merge-candidate]
node "$CLI" surgical verify --self path/report.pptx
node "$CLI" surgical verify --before .report.pptx.before.pptx --after path/report.pptx [--manifest out.pptx.verify.json]
```

See `reference/pptx-surgical.md` for complete safety rules and op schemas.

## `serve` — Local Offline Browser Editor

```bash
npx open-kimi-ppt-skill serve [--port 55173] [--open]
```
