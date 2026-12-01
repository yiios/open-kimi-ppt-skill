# Kimi Slides Rust Binary Reverse Engineering Notes

This note records the evidence used to implement the Node.js `check`, `convert`, `export`, and `surgical` core commands.

## Target

- App: `/Applications/Kimi.app`
- App version: `3.2.30 (3.2.30.36)`
- Bundled CLI: `/Applications/Kimi.app/Contents/Resources/resources/kimi-slides`
- CLI version: `2.2.18`
- Binary format: Mach-O 64-bit arm64
- SHA-256: `964a5ee7bac3d792f9777cf7f7191c63ea571f038bd4e6496c8b3056c2c5b2dc`

## Method

The analysis followed the Rust reverse-engineering workflow from `jingjing2222/rust-reverse-engineering-skill` and the evidence-first workflow from `zhaoxuya520/reverse-skill`:

1. Fingerprint the binary and confirm Rust/Mach-O characteristics.
2. Extract strings, Rust source paths, panic messages, and application-specific error strings.
3. Map CLI commands and options through stable observable behavior.
4. Use the original CLI as a black-box oracle for valid and invalid PPTD fixtures.
5. Convert a real PPTX, validate the result with the original checker, render pages, and inspect the output.
6. Re-implement the behavior in Node and keep the App-specific delivery/work-copy protocols out of the core.

The binary is stripped. Static evidence therefore comes primarily from source-path strings, error strings, embedded field names, and observable command behavior. Decompiler output was not treated as source truth.

## Runtime independence

The Kimi CLI binary is an analysis oracle only. It is not shipped, invoked, loaded, or required by any `check`, `convert`, `export`, or `surgical` runtime path.

The runtime implementation is:

- pure Node.js
- platform-neutral
- CPU-architecture-neutral
- implemented with pure-JavaScript dependencies only (`yaml`, `fflate`, `@xmldom/xmldom`)
- free of native addons, FFI, Mach-O parsing, and App bundle paths

PPTX files are OOXML ZIP packages, so conversion and surgical editing operate entirely on ZIP entries and XML text. This keeps the same implementation usable on macOS, Linux, and Windows across arm64, x64, and other Node-supported architectures.

## Recovered Rust modules

The binary retains these application source paths:

- `rust/convert.rs`
- `rust/convert/shapes.rs`
- `rust/convert/richtext.rs`
- `rust/convert/charts.rs`
- `rust/checker.rs`
- `rust/richtext.rs`
- `rust/font_registry.rs`
- `rust/fa_icons.rs`
- `rust/render/*`

This establishes the presence of separate conversion, shape, rich-text, chart, checker, font, icon, and rendering subsystems.

## CLI behavior

The bundled CLI exposes three commands:

```text
kimi-slides convert <file.pptx> [-o <outputDir>]
kimi-slides check <dirPath> [options]
kimi-slides screenshot <input> [-o <outputDir>] [options]
```

The `check` command reports issue lines in this form:

```text
[fixed: false][Error:InvalidField] deck.pptd id="unknown" version must be a string
[fixed: false][Warning:BoundsOutside] pages/1.page id="x" Element bounds are outside page size
```

Warnings leave exit status `0`; errors produce exit status `1`.

## Checker evidence

Embedded checker strings identify rules for:

- YAML parse errors and file access errors
- missing fields and invalid types
- invalid color/theme references
- unsafe page paths
- invalid element types
- bounds outside page size
- non-positive element width/height
- opacity outside `[0, 1]`
- invalid `flip`
- line viewBox and arrow shape
- chart data/series requirements
- table rows/column widths/row heights
- animation element references, effects, triggers, easing, timing, path, color, and transparency
- image/font source lookup

The Node checker mirrors the observed error/warning classes and line format.

## Conversion evidence

The real YU7 PPTX conversion established these mappings:

- PPTX slide order follows `ppt/presentation.xml` and its relationships.
- The PPTD manifest is written as `presentation.pptd`.
- Slides are written as `pages/page-N.page`.
- Referenced images are extracted into `media/`.
- Theme colors are copied from `ppt/theme/theme1.xml`.
- Shape/text bounds convert from EMU to PPTD px.
- Text runs are converted to HTML-like rich text with paragraph alignment, font size, font family, letter spacing, color, bold, italic, underline, strike, links, and line height.
- Gradient/solid/image fills, borders, shadows, groups, pictures, tables, connectors, and common chart series are mapped to PPTD elements.

The Node converter output for `example/yu7-ppt/yu7.pptx` passes the original `kimi-slides check` command with exit status `0`, and the resulting pages render through the original screenshot command.

## PPTX surgical editing

The App’s `pptx-surgical` behavior establishes the safety requirements:

- stable paragraph IDs (`sN#pM`) from the original PPTX
- dry-run before writing
- no-match is an error
- automatic backup for in-place edits
- only the selected slide XML parts may change
- changed XML must remain parseable
- unchanged package parts must retain identical uncompressed bytes
- page count and part list must remain stable

The Node implementation follows these invariants and is covered by tests that verify only `ppt/slides/slide1.xml` changes for a slide-one text edit.

## Current verification

- Node tests: `npm test`
- Checker differential matrix: 42 valid/invalid fixtures checked against both the Rust CLI and Node implementation; 0 output/exit-code differences (`npm run test:oracle`)
- App checker on Node-converted YU7 deck: exit `0`
- Node checker on the same deck: exit `0`
- Structural parity across the three real fixtures: YU7 8/8 pages, Xiaomi animation 8/8 pages, DJI Pocket 4 18/18 pages, with zero element ID/type/bounds mismatches
- App screenshot on Node-converted pages: successful
- YU7 render comparison at 1920x1080: page 1 RMSE 0.00%, page 2 RMSE 1.97% versus the original PPTX screenshot
- Surgical prep parity on YU7: 113/113 paragraph IDs and 8/8 slide mappings match the App `pptx-surgical prep.py`
- Surgical edit parity on YU7: `s1#p1` changed from `小米 YU7` to `小米 YU7 TEST` with both the App editor and Node editor; package part counts remain identical
- Surgical verifier: only the targeted slide part changes
- Installed skill: contains `bin/`, `lib/`, and Node dependencies and runs `check`/`export` without Python

## Known limits

- Chart conversion covers common bar/line/area/pie/scatter/radar families, cached series names, series colors, point colors, data labels, and legend presence; mixed/stacked/advanced subtype styling still needs more oracle fixtures.
- Table conversion covers row/column sizing, rich cell text, spans, solid cell fill, and common text styles; theme-level table styles need more differential fixtures.
- Text overflow/underfill/occlusion heuristics are not yet pixel-equivalent to the Rust renderer.
- `--level auto` now matches the observed opacity/flip cleanup and line-arrow normalization behavior; other deterministic repairs still need further oracle coverage.
- Image QA still uses the legacy optional Python script; the main `check`, `convert`, `export`, and `surgical` paths do not depend on Python.

## Compatibility entry points

The historical `convert_pptx.py` and `check_pptd.py` names remain as thin compatibility wrappers. They resolve and invoke the Node CLI, so there is still only one core implementation.
