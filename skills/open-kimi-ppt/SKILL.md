---
name: open-kimi-ppt
description: Create, edit, replicate, inspect, and export presentations (PPT/PPTX/slides) AND editable visual design assets (infographics, posters, social media covers, diagrams, resumes, brand identity, product visuals, UI mockups, invitations). Supports lossless in-place surgical text editing for existing .pptx files (preserving think-cell, embedded Excel workbooks, embedded fonts, and masters), PPTX-to-PPTD conversion, automated PPTD validation/repair, offline local browser editing, and zero-Python Node.js export to both an editable PPTD project and a .pptx (or high-res PNG/JPG for posters/infographics). Use for any presentation, PPT/PPTX modification, infographic, poster, diagram, or slide task unless the user explicitly asks for HTML or another format; never drop a single full-page generated bitmap as an infographic or poster.
---

# Definition
`open-kimi-ppt` is a presentation and visual-design skill built around Moonshot AI's YAML-based `.pptd` DSL, a zero-Python Node.js toolchain (`check`, `convert`, `export`, `screenshot`, `surgical`), and an offline local editor.

**Default deliverables**:
- **New / redesigned presentations**: produce BOTH (1) a self-contained PPTD project directory (`.pptd` + `pages/` + `media/`) AND (2) a locally generated `.pptx` with font embedding and `fade` slide transitions (unless the user explicitly opts out of `.pptx`).
- **Localized text edits on an existing `.pptx` (no aligned `.pptd`)**: edit the `.pptx` **in place losslessly** via `surgical` (do NOT convert to `.pptd`).
- **Infographics, posters, social media visuals, diagrams, resumes, etc.**: build as editable PPTD (`.kanva.pptd` or `.pptd`), then deliver the PPTD project plus high-resolution PNG/JPG image(s) (via `screenshot --no-overview`) and/or `.pptx` as requested.

## Step 0. Check local prerequisites
All core commands (`check`, `convert`, `export`, `surgical`, `screenshot`, `serve`) run on **Node.js 18+ with zero Python required**.
Set `SKILL_DIR` to this skill's root directory and `CLI="$SKILL_DIR/bin/open-kimi-ppt-skill.js"`.
1. Verify `node --version` (must be **18+**; stop and ask the user to install from https://nodejs.org if missing/old) and `npm --version`.
2. **Chromium / Chrome / Edge**: required only for visual QA (`screenshot`), poster image rendering, and optional `--browser` PPTX export (automatically triggered when a deck uses `heatmap`/`sankey`/`treemap`/`sunburst` charts or LaTeX formulas). Standard WASM PPTX export, `check`, `convert`, and `surgical` need **Node.js 18+ only**.
3. Everything runs offline against the bundled `editor/` mirror and patched WASM. Network is only used when the deck references remote images or CDN/Google fonts.

## Step 1. Read the context thoroughly
Read **all files uploaded by the user**, mentioned URLs, `reference/pptd.md`, `reference/fonts.md`, and `reference/cli.md` as needed.

## Step 2. Route the request
1. **Determine the request type & edit route**:
   - **Edit an existing `.pptx` without an aligned `.pptd` folder**: ALWAYS run `node "$CLI" surgical prep "<file.pptx>"` first.
     - If the edit is text, titles, copy, or numbers (especially if `prep` reports `think-cell`, `unknown-addin`, `web-extension`, `ppt/embeddings/`, or `ppt/fonts/`) → load **`reference/pptx-surgical.md`** and perform a lossless surgical edit. **Never** run `convert` just to change text.
     - If the edit requires adding/deleting/reordering slides, moving layouts, or swapping imagery → warn the user if `prep` found add-ins/embeddings/fonts that cannot survive PPTX→PPTD conversion; once confirmed, run `node "$CLI" convert "<file.pptx>"` and edit the resulting PPTD.
   - **Edit an existing `.pptd` project**: edit the `.pptd` / `.page` files directly, validate, and re-export `.pptx`.
   - **Create a visual design asset** (poster, infographic, social media cover/carousel, architecture/mechanism diagram, resume/document, brand/logo, e-commerce visual, UI mockup, invitation/card): follow the **Visual Design** branch below.
   - **Create a presentation** (from scratch or from a `.pptx` template): follow the **Presentation** branch below.
   - **Replicate** an image/PDF into editable PPTD/PPTX: follow the **Replicate** branch below.
2. **Determine design direction (presentations)**:
   - *Self-directed*: read `reference/slides_categories.md` + matching scenario doc under `reference/slides_categories/`. Do **not** auto-pick a preset from `reference/design_system/`.
   - *Preset design system*: ONLY when explicitly requested by user, read `reference/slides_categories.md` (general constraints) + scenario doc + the requested preset under `reference/design_system/` (prefer `design.md`). Never mix styles.
   - *Template*: run `node "$CLI" convert "<template.pptx>"`, visually inspect pages (`screenshot`), extract layouts/components/illustrations/backgrounds/styles from cover, dividers, and summary pages, then author the deck.
   - *Style transfer*: analyze colors, fonts, density, layout grammar, and reusable components from the reference image/PDF/URL (inspect visually, not text only).
3. **Determine input type & page count**:
   - Respect explicit user page counts; match outline/script page counts.
   - For full documents or outlines without an explicit "do not expand" constraint, enrich with relevant searched facts/cases where helpful.
   - Clarify with the user whenever requirements are ambiguous, source files/URLs are inaccessible, or intents conflict (e.g. "McKinsey dense style" vs "lots of whitespace", or conflicting page counts).

## Step 3. Produce the artifact

### Branch A: Presentations (`reference/pptd.md` + `reference/fonts.md`)
- Use the 3-tier font system in `reference/fonts.md`: avoid default system fonts unless requested or preserving an uploaded deck; declare preset CDN fonts (`https://statics.kimi.ai/neo-design-static/p-font/<value>.ttf`, `%20`-encoded spaces) or Google Fonts in `customFonts` with exact matching `family` names.
- Note chart default palette (built-in 10-color palette) and `MiSans` fallback in `reference/pptd.md`.
- Write multiple `.page` files in parallel tool calls to minimize turns. For repetitive edits across pages, batch safely with a dry run first.
- **Element animations (`page.animations`)**: add ONLY when explicitly requested or clearly for live presentation/slideshow playback where staged disclosure helps; omit by default for reading/self-study/print decks. Prefer 1–3 simple groups per page (fade, fly, zoom).
- **Speaker notes (`notes`)**: add ONLY when explicitly requested; omit otherwise.

### Branch B: Visual Design Assets (`reference/design.md` + `reference/profiles/`)
1. Read `reference/design.md` in full AND the matching genre profile under `reference/profiles/` (`art-poster`, `brand-identity`, `campaign-poster`, `diagram`, `document`, `general`, `illustration`, `infographic`, `invitation-card`, `product-commerce`, `social-media`, `ui-design`).
2. Establish the value orientation (Visual expression / Communication & conversion / Information explanation) and complete visual decisions (core message, dominant metaphor, color/font/grid, image treatment) before authoring.
3. **`pptd.md` is the capability floor, not the boundary**: use native PPTD elements for crisp editable text, shapes, charts, tables, and vectors; combine shell/Node/image tools for background removal, color grading, complex textures, or generating precise repeated geometric coordinates.
4. **Strict prohibition**: never generate a full-page raster image with an image-generation tool and drop it into the canvas as a single bitmap element.
5. Prefer full-resolution canvas sizes from `reference/design.md` (`[1280,720]`, `[720,1280]`, `[1280,960]`, `[960,1280]`, `[1080,1080]`, or user-requested dimensions). Name standalone design manifests `<name>.kanva.pptd` (or `<name>.pptd`).

### Branch C: Replicating from Images / PDF
- Measure and replicate 1:1 (positions, hierarchy, colors, fonts); use gridlines/zoom-ins for dense areas.
- Recreate simple graphics with native shapes/text and Font Awesome icons (`elementType: icon`). Crop real photos/avatars from source images into `media/`.
- **Strictly prohibited**: inserting the uploaded bitmap directly as a single full-page element.

### Images, Visual Materials & Copywriting
- Use substantive real photos/screenshots/evidence imagery on covers, dividers, and body pages where concrete subjects exist (logos/icons/tiny thumbnails do not count). Priority: user-supplied > official/credible sources > relevant search > generated imagery. Batch-download all images into `media/` first, then compose around their real aspect ratios; never stretch/distort.
- Reuse consistent base assets when the same product/person/logo appears across pages; check contrast over the actual text overlay region.
- Avoid abstract buzzwords, empty slogans, AI clichés ("not X, but Y", "X is Y", "key takeaway", "N battlefronts/paths", "closed loop"), and overly colloquial filler.

## Step 4. Validate and Visually QA (Two-Stage Loop)
1. **Stage 1 — Automated check & deterministic repair**:
   ```bash
   node "$CLI" check /abs/path/project --level auto
   node "$CLI" check /abs/path/project --level keep
   ```
   Fix all reported `Error` items and inspect `Warning` items carefully (heuristic text warnings and intentional bleed/overlap should be judged against actual layout).
2. **Stage 2 — Visual review (required before PPTX export when multimodal)**:
   ```bash
   node "$CLI" screenshot /abs/path/project/deck.pptd -o /abs/path/project/.qa-images --force
   ```
   - Inspect `.qa-images/overview.jpg` against: (1) crisp, undistorted images, (2) text not colliding with faces/products/logos, (3) bounds inside canvas, (4) sufficient text/background contrast, (5) unified alignment/spacing/hierarchy/margins, (6) no text overflow/clipping, (7) no unintended occlusion.
   - Inspect individual full-res pages in `.qa-images/pages/` for any suspect slide.
   - Fix issues in the `.page` files, re-run `check` + selective `screenshot -p <fixed-pages>`, and repeat until clean. `.qa-images/` may be cleaned up after delivery.
   - If the model cannot read images, perform multi-round structural checks via `check` and state that visual QA was skipped.

## Step 5. Export and Deliver
1. **Self-contained project layout** (never write `.pptd` into `/tmp` or `/work`):
   ```text
   deck/
     deck.pptd          # or design.kanva.pptd
     pages/*.page
     media/*            # when local media exists
     deck.pptx          # generated by default for presentations
   ```
2. **Export `.pptx` (zero Python)**:
   ```bash
   node "$CLI" export /abs/path/project/deck.pptd -o /abs/path/project/deck.pptx --force
   ```
   - Default options: `--transition fade` (written in valid `CT_Slide` order after `cSld`/`clrMapOvr` and before `timing`/`extLst`), local EOT font embedding enabled, offline FA7 icon resolution enabled, OPC integrity verified.
   - Decks with `heatmap`/`sankey`/`treemap`/`sunburst` charts or LaTeX formulas automatically route through the local offline browser bridge (`--browser`) for full ECharts/KaTeX fidelity (still offline, no `www.kimi.com`).
   - For poster/infographic image delivery: `node "$CLI" screenshot /abs/path/project/poster.kanva.pptd -o /abs/path/project/export --format png --no-overview --force`.
3. **Deliver with clickable absolute local links** to the project directory, manifest (`.pptd`/`.kanva.pptd`), `pages/` (and `media/` if present), and generated `.pptx` / image files.
4. **Always close with a brief optional next step** reminding the user they can run `npx open-kimi-ppt-skill serve` (opening `http://127.0.0.1:55173/`) to preview, visually edit, adjust transitions, and manually export locally.
