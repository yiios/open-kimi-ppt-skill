import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { PptxArchive, childElements, firstChild } from "./reader.mjs";
import { repackZip } from "./zip-repack.mjs";
import { packageProblems, selfCheckPptx, showOrder } from "./surgical.mjs";
import { ChromiumNotFoundError, exportPptxViaBrowser } from "./screenshot.mjs";

const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const CANONICAL_WASM = "pptd_wasm_bg-DPPWdROu.wasm";
const BROWSER_CHART_TYPES = new Set(["heatmap", "sankey", "treemap", "sunburst"]);
const CT_SLIDE_ORDER = ["cSld", "clrMapOvr", "transition", "timing", "extLst"];

// LaTeX formula patterns in plain text (after stripping HTML tags so `$primary` inside style="..." never triggers):
// - `\(...\)` (PPTD native inline formula delimiter)
// - `\[...\]` (LaTeX display formula delimiter)
// - `$$...$$` (Markdown display math delimiter)
// - `$...$` (Markdown inline math following Pandoc/KaTeX boundary rules, avoiding currency like "$100 and $200")
const LATEX_PAREN_RE = /\\\([\s\S]+?\\\)/;
const LATEX_BRACKET_RE = /\\\[[\s\S]+?\\\]/;
const LATEX_DOUBLE_DOLLAR_RE = /\$\$[\s\S]+?\$\$/;
const LATEX_SINGLE_DOLLAR_RE = /(?:^|[^\\$])\$(?!\s)(?:\\.|[^$\\\n])+?(?<!\s)\$(?![0-9$])/;

function packageRootFromLib() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

function stripPptdSuffix(fileName) {
  return String(fileName || "").replace(/(?:\.kanva)?\.pptd$/i, "");
}

function manifestPath(input) {
  const path = resolve(input);
  if (!existsSync(path)) throw new Error(`input not found: ${path}`);
  const st = statSync(path);
  if (st.isFile()) {
    if (path.toLowerCase().endsWith(".pptd")) return path;
    throw new Error(`input must be a .pptd/.kanva.pptd manifest or project directory: ${path}`);
  }
  const entries = readdirSync(path).filter((entry) => entry.toLowerCase().endsWith(".pptd"));
  if (entries.length === 0) throw new Error(`No .pptd in ${path}`);
  if (entries.length > 1) throw new Error(`Multiple .pptd in ${path}`);
  return join(path, entries[0]);
}

function resolveLocalExporter() {
  const root = packageRootFromLib();
  const candidates = [
    join(root, "skills", "open-kimi-ppt", "scripts", "local-export", "export-pptd.mjs"),
    join(root, "scripts", "local-export", "export-pptd.mjs"),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error("local exporter missing: export-pptd.mjs");
  return found;
}

function resolveWasm() {
  const root = packageRootFromLib();
  const candidates = [
    join(root, "scripts", "local-export", "pptd_wasm_bg.wasm"),
    join(root, "scripts", "local-export", CANONICAL_WASM),
    join(root, "skills", "open-kimi-ppt", "scripts", "local-export", "pptd_wasm_bg.wasm"),
    join(root, "skills", "open-kimi-ppt", "scripts", "local-export", CANONICAL_WASM),
    join(root, "editor", "neo-ppt", "assets", CANONICAL_WASM),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) throw new Error(`patched WASM not found: ${CANONICAL_WASM}`);
  return found;
}

function containsLatexFormula(rawText) {
  if (typeof rawText !== "string" || !rawText) return false;
  // Strip HTML tags so theme color references like `style="color:$primary"` are never mistaken for math.
  const plain = rawText.replace(/<[^>]*>/g, " ");
  return (
    LATEX_PAREN_RE.test(plain) ||
    LATEX_BRACKET_RE.test(plain) ||
    LATEX_DOUBLE_DOLLAR_RE.test(plain) ||
    LATEX_SINGLE_DOLLAR_RE.test(plain)
  );
}

/**
 * Pre-scan a PPTD project's `.page` files for features that require the headless browser
 * renderer (`heatmap`/`sankey`/`treemap`/`sunburst` ECharts or LaTeX formulas).
 */
export function detectBrowserRequired(input) {
  const manifestFile = manifestPath(input);
  const projectDir = dirname(manifestFile);
  const manifest = parseYaml(readFileSync(manifestFile, "utf8"));
  const pages = Array.isArray(manifest?.pages) ? manifest.pages : [];

  const reasons = [];
  const charts = [];
  let hasLatex = false;

  for (const rel of pages) {
    if (typeof rel !== "string") continue;
    const pageFile = join(projectDir, rel);
    if (!existsSync(pageFile)) continue;
    let page;
    try {
      page = parseYaml(readFileSync(pageFile, "utf8"));
    } catch {
      continue;
    }
    for (const el of page?.elements ?? []) {
      if (!el || typeof el !== "object") continue;
      if (el.elementType === "chart" && Array.isArray(el.series)) {
        for (const series of el.series) {
          if (BROWSER_CHART_TYPES.has(series?.type)) {
            charts.push({ page: rel, elementId: el.elementId, type: series.type });
            reasons.push(`chart:${series.type} (${rel})`);
          }
        }
      } else if (el.elementType === "text") {
        if (containsLatexFormula(el.content?.text)) {
          hasLatex = true;
          reasons.push(`latex (${rel}#${el.elementId || "text"})`);
        }
      } else if (el.elementType === "table" && Array.isArray(el.rows)) {
        for (const row of el.rows) {
          if (!Array.isArray(row)) continue;
          for (const cell of row) {
            if (containsLatexFormula(cell?.content?.text) || containsLatexFormula(cell?.text)) {
              hasLatex = true;
              reasons.push(`latex (${rel}#${el.elementId || "table"})`);
              break;
            }
          }
        }
      }
    }
  }

  return {
    required: reasons.length > 0,
    reasons,
    charts,
    hasLatex,
  };
}

function patchSlideTransition(xmlText, transition, part) {
  const errors = [];
  const document = new DOMParser({
    onError: (_level, message) => errors.push(String(message)),
  }).parseFromString(xmlText, "application/xml");
  const root = document.documentElement;
  if (!root || errors.length || root.getElementsByTagName("parsererror").length) {
    throw new Error(`invalid slide XML in ${part}: ${errors[0] || "parser error"}`);
  }

  for (const child of childElements(root, "transition")) {
    root.removeChild(child);
  }

  if (transition === "fade") {
    const transitionNode = document.createElementNS(P_NS, "p:transition");
    transitionNode.setAttribute("spd", "fast");
    transitionNode.setAttribute("advClick", "1");
    const fade = document.createElementNS(P_NS, "p:fade");
    transitionNode.appendChild(fade);
    // Strict OOXML CT_Slide child sequence: cSld, clrMapOvr?, transition?, timing?, extLst?
    const beforeNode = firstChild(root, "timing") || firstChild(root, "extLst") || null;
    root.insertBefore(transitionNode, beforeNode);
  }

  return new XMLSerializer().serializeToString(document);
}

/**
 * Strictly validate every slide in presentation order (`p:sldIdLst`) for:
 * 1. Valid OOXML `CT_Slide` child element sequence (`cSld`, `clrMapOvr?`, `transition?`, `timing?`, `extLst?`)
 * 2. Requested transition state (`fade` -> single `<p:transition><p:fade/></p:transition>`, `none` -> absent)
 */
export function validateSlideOrder(archive, transition) {
  const parts = showOrder(archive);
  const failures = [];

  for (const part of parts) {
    const root = archive.xml(part).documentElement;
    const children = childElements(root);
    let prevOrder = -1;
    let hasCSld = false;

    for (const child of children) {
      const name = child.localName || child.nodeName;
      const orderIdx = CT_SLIDE_ORDER.indexOf(name);
      if (orderIdx === -1) {
        failures.push(`${part}: unexpected CT_Slide child <${name}>`);
        continue;
      }
      if (orderIdx <= prevOrder) {
        failures.push(
          `${part}: invalid CT_Slide child order (<${name}> after <${CT_SLIDE_ORDER[prevOrder]}>)`,
        );
      }
      prevOrder = orderIdx;
      if (name === "cSld") hasCSld = true;
    }

    if (!hasCSld) {
      failures.push(`${part}: missing required <p:cSld>`);
    }

    const transitions = childElements(root, "transition");
    if (transition === "none" && transitions.length > 0) {
      failures.push(`${part}: transition remains when transition=none`);
    }
    if (transition === "fade") {
      if (transitions.length !== 1) {
        failures.push(`${part}: expected exactly one transition, found ${transitions.length}`);
      } else if (childElements(transitions[0], "fade").length !== 1) {
        failures.push(`${part}: <p:fade/> missing inside <p:transition>`);
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`slide validation failed: ${failures.join("; ")}`);
  }
  return parts.length;
}

function collectWarningsFromStderr(stderrText) {
  const out = [];
  if (!stderrText) return out;
  for (const rawLine of stderrText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("[warn]")) {
      out.push(line.replace(/^\[warn\]\s*/, ""));
    }
  }
  return out;
}

function runLocalWasmExport(manifest, output, { transition, embedFonts }) {
  const exporter = resolveLocalExporter();
  const wasm = resolveWasm();
  const argv = [
    exporter,
    manifest,
    "-o",
    output,
    "--no-sign",
    "--transition",
    transition,
    "--wasm",
    wasm,
    embedFonts ? "--embed-fonts" : "--no-embed-fonts",
  ];
  const result = spawnSync(process.execPath, argv, {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 300_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `local WASM export failed (${result.status}):\n${(result.stdout || result.stderr || "").slice(-4000)}`,
    );
  }
  return collectWarningsFromStderr(result.stderr);
}

/**
 * Export a PPTD project (directory or `.pptd`/`.kanva.pptd` manifest) to PPTX.
 *
 * @param {string} input
 * @param {{
 *   output?: string,
 *   transition?: "fade" | "none",
 *   embedFonts?: boolean,
 *   browser?: boolean,
 *   force?: boolean,
 * }} [options]
 * @returns {Promise<{
 *   output: string,
 *   transition: "fade" | "none",
 *   embedFonts: boolean,
 *   slides: number,
 *   exporter: "local-wasm-patched" | "node-browser-editor",
 *   warnings: string[],
 * }>}
 */
export async function exportPptx(input, options = {}) {
  const manifest = manifestPath(input);
  const projectDir = dirname(manifest);
  const defaultName = `${stripPptdSuffix(basename(manifest))}.pptx`;
  const output = resolve(options.output || join(projectDir, defaultName));
  if (existsSync(output) && !options.force) {
    throw new Error(`output already exists (pass --force): ${output}`);
  }
  mkdirSync(dirname(output), { recursive: true });

  const transition = options.transition === "none" ? "none" : "fade";
  const embedFonts = options.embedFonts !== false;
  const explicitBrowser = Boolean(options.browser);
  const warnings = [];

  const scan = detectBrowserRequired(manifest);
  let exporterUsed = "local-wasm-patched";

  if (explicitBrowser || scan.required) {
    try {
      const browserResult = await exportPptxViaBrowser(manifest, output, {
        transition,
        embedFonts,
        force: true,
      });
      exporterUsed = browserResult.exporter || "node-browser-editor";
    } catch (err) {
      const isChromiumMissing =
        err instanceof ChromiumNotFoundError ||
        err?.code === "CHROMIUM_NOT_FOUND";
      if (explicitBrowser) {
        throw err;
      }
      if (isChromiumMissing || /chromium|chrome|browser/i.test(err?.message || "")) {
        const msg =
          `Browser renderer unavailable (${err.message}); falling back to local WASM exporter ` +
          `(auto-triggered by: ${scan.reasons.join(", ")}).`;
        warnings.push(msg);
        console.warn(`[warn] ${msg}`);
        const wasmWarnings = runLocalWasmExport(manifest, output, { transition, embedFonts });
        warnings.push(...wasmWarnings);
        exporterUsed = "local-wasm-patched";
      } else {
        throw err;
      }
    }
  } else {
    const wasmWarnings = runLocalWasmExport(manifest, output, { transition, embedFonts });
    warnings.push(...wasmWarnings);
  }

  // Patch slide transitions losslessly via repackZip (preserving media/fonts verbatim).
  const rawZip = readFileSync(output);
  const archive = new PptxArchive(output);
  const slidePartsList = showOrder(archive);
  const replacements = new Map();

  for (const part of slidePartsList) {
    const originalXml = archive.text(part);
    const patchedXml = patchSlideTransition(originalXml, transition, part);
    if (patchedXml !== originalXml) {
      replacements.set(part, Buffer.from(patchedXml, "utf8"));
    }
  }

  if (replacements.size > 0) {
    const repacked = repackZip(rawZip, replacements);
    writeFileSync(output, repacked);
  }

  // Strict OPC + ZIP CRC + XML + CT_Slide child order + transition self-check.
  const selfCheck = selfCheckPptx(output);
  if (!selfCheck.ok) {
    throw new Error(`exported PPTX failed self-check: ${selfCheck.problems.join("; ")}`);
  }
  const finalArchive = new PptxArchive(output);
  const opcProblems = packageProblems(finalArchive);
  if (opcProblems.length > 0) {
    throw new Error(`exported PPTX failed OPC verification: ${opcProblems.join("; ")}`);
  }
  const slideCount = validateSlideOrder(finalArchive, transition);

  return {
    output,
    transition,
    embedFonts,
    slides: slideCount,
    exporter: exporterUsed,
    warnings,
  };
}
