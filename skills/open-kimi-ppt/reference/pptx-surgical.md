# Surgical In-Place PPTX Editing (`pptx-surgical`)

Use this guide when editing an **existing `.pptx`** that has **no** aligned `.pptd` project folder, and the task is localized text, title, copy, or number edits (or whenever `prep` detects add-ins such as think-cell, embedded Excel workbooks, web extensions, or embedded fonts).

**Never convert an existing `.pptx` to `.pptd` just to fix text.** PPTX → PPTD → PPTX is lossy: it drops `ppt/tags/` (think-cell data), `ppt/embeddings/` (embedded Excel workbooks), `ppt/webextensions/`, `ppt/fonts/`, and master/layout details, and re-serializes every slide. Only run `convert` when the user needs structural/layout redesign (adding/deleting/reordering slides, replacing images, restyling) AND has been informed of potential loss when add-ins/embeddings/fonts are present.

## 1. Three-Step Loop (Zero Python, Pure Node CLI)

Set `CLI="$SKILL_DIR/bin/open-kimi-ppt-skill.js"` (always quote paths containing spaces).

```bash
# 1. Inspect: slide order (p:sldIdLst), stable paragraph IDs (sN#pM), part census & add-ins
node "$CLI" surgical prep "report.pptx"
node "$CLI" surgical prep "report.pptx" --slide 4        # inspect a single slide
node "$CLI" surgical prep "report.pptx" --json           # machine-readable JSON

# 2. Edit: write an ops JSON file, dry-run first, then apply
cat > ".report.pptx.ops.json" <<'JSON'
[
  {"id": "s4#p0", "text": "Architecture Breakdown: KDA and Attention Residuals"},
  {"slide": 4, "find": "1M context", "replace": "long context"}
]
JSON
node "$CLI" surgical edit "report.pptx" --ops ".report.pptx.ops.json" --dry-run
node "$CLI" surgical edit "report.pptx" --ops ".report.pptx.ops.json"

# 3. Verify: OPC integrity + untouched parts byte-identical
node "$CLI" surgical verify --self "report.pptx"
node "$CLI" surgical verify --before ".report.pptx.before.pptx" --after "report.pptx"

# Optional: save a separate merge candidate with an exact replay verification manifest
node "$CLI" surgical edit "report.pptx" --ops ".report.pptx.ops.json" -o "report_v2.pptx" --merge-candidate
node "$CLI" surgical verify --before "report.pptx" --after "report_v2.pptx" --manifest "report_v2.pptx.verify.json"
```

### Built-in Safety Protections
- **Exclusive edit lock**: prevents concurrent edits to the same `.pptx`. If locked, wait and retry; do not bypass.
- **Automatic backup**: before an in-place overwrite, creates hidden `.<filename>.before.pptx` in the same directory. Remove it and the `.ops.json` file only **after** `verify` passes (especially inside iCloud/OneDrive synced folders). Keep it if verification fails.
- **Pre-write concurrency check**: checks source `mtime` and `size` right before atomic rename; aborts without overwriting if PowerPoint/WPS modified the file mid-edit.
- **Three pre-write self-checks**: modified XML must parse cleanly; no OPC part category may decrease and slide count must stay unchanged; re-reads the written package to confirm every target paragraph matches its expected text.
- Ask the user to close the `.pptx` in PowerPoint/WPS before editing to avoid write conflicts.

## 2. Supported Operations (Exactly Two Forms)

| Form | Semantics |
|---|---|
| `{"id": "s4#p0", "text": "New text"}` | Replaces the entire paragraph identified by `prep`. Most precise. |
| `{"slide": 4, "find": "old", "replace": "new"}` | Substring replacement across all editable paragraphs on presentation-order slide `N`. Fails with non-zero exit if nothing matches (never silent no-op). |

Rules:
- Multiple ops across multiple slides can be combined in one `ops.json`; conflicting ops targeting the same paragraph ID are rejected.
- **Soft line breaks (`<a:br/>`, marked `{N lines}` / `⏎` in `prep`)**: `\n` represents each `<a:br/>`. Replacement text MUST have the **exact same number of lines** (`"Line 1\nLine 2"`). Line count mismatch is rejected so no orphaned `<a:br/>` blank lines are left behind.
- **Auto fields (`<a:fld>`, marked `{auto-field}` in `prep`)**: slide numbers and auto dates are rejected by `edit` because PowerPoint overwrites them on render.
- **Table cells (marked `{table}` in `prep`)**: indexed in full document order alongside shape paragraphs so indices never drift.

## 3. Guarantees and Trade-offs

- **Byte-identical untouched parts**: `ppt/tags/`, `ppt/embeddings/`, `ppt/webextensions/`, `ppt/fonts/`, `ppt/media/`, masters, layouts, and untouched slides are copied verbatim at the raw ZIP entry level (original compressed payload, compression method, flags, and timestamps preserved).
- **Presentation-order slide numbers**: `--slide N`, `sN#pM`, and `{"slide": N}` always follow `ppt/presentation.xml` `p:sldIdLst` order, never the numeric suffix of `slideM.xml`. Fail-closed if `p:sldIdLst` is missing or broken.
- **Byte-level `<a:t>` rewrite**: only `<a:t>` text payloads (and `xml:space="preserve"` when leading/trailing whitespace exists) change inside touched slides; runs, `a:rPr`, hyperlinks, and bookmarks are never deleted. When a line originally had mixed inline runs, the rewritten line inherits its first run's formatting.
- **Scope boundary**: text-only edits. Adding/removing slides, moving elements, or swapping images require explicit conversion to PPTD (`convert`) or editing an existing PPTD project.
- **Visual check**: after `verify` passes, optionally run `node "$CLI" screenshot "report.pptx" -p <edited-pages>` to visually confirm layout and line wrapping.
