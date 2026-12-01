#!/usr/bin/env node
/**
 * Offline PPTD → PPTX exporter using Kimi's public pptd-wasm (no webpage UI).
 *
 * What this does:
 *   1. Load a PPTD project from disk (manifest + pages + media)
 *   2. Resolve images to bytes & resolve Font Awesome 7 Free icons offline
 *   3. Optionally embed local EOT (.fntdata) & custom TTF fonts (--embed-fonts)
 *   4. Optionally request an export signature from Kimi API (or use --no-sign)
 *   5. Call the official WASM writer: exportPPTDToPPTXBytes(pptd, options, signature)
 *   6. Write .pptx
 *
 * Usage:
 *   node export-pptd.mjs <projectDirOr.pptd> -o out.pptx
 *   node export-pptd.mjs ./xiaomi-yu7 -o yu7.pptx --no-sign --embed-fonts
 *
 * Env:
 *   KIMI_COOKIE   auth cookie string for /apiv2/utils/v1/signatures
 *   KIMI_ORIGIN   default https://www.kimi.com
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** Canonical patched WASM lives in the editor mirror; skill install copies it here. */
const CANONICAL_WASM_NAME = 'pptd_wasm_bg-DPPWdROu.wasm';

/**
 * Bundled local EOT (.fntdata) catalog aligned with editor/neo-ppt/fonts/fnt/
 * and ThumbnailSlide font definitions (`typeface` matches embedded EOT FamilyName).
 */
const LOCAL_FONT_CATALOG = [
  { file: 'Liter.fntdata', typeface: 'Liter', aliases: ['Liter'] },
  {
    file: 'HedvigLettersSans.fntdata',
    typeface: 'Hedvig Letters Sans',
    aliases: ['HedvigLettersSans', 'Hedvig Letters Sans'],
  },
  { file: 'Oranienbaum.fntdata', typeface: 'Oranienbaum', aliases: ['Oranienbaum'] },
  {
    file: 'QuattrocentoSans.fntdata',
    typeface: 'Quattrocento Sans',
    aliases: ['QuattrocentoSans', 'Quattrocento Sans'],
  },
  {
    file: 'SortsMillGoudy.fntdata',
    typeface: 'Sorts Mill Goudy',
    aliases: ['SortsMillGoudy', 'Sorts Mill Goudy'],
  },
  { file: 'Unna.fntdata', typeface: 'Unna', aliases: ['Unna'] },
  {
    file: 'LuckiestGuy.fntdata',
    typeface: 'Luckiest Guy',
    aliases: ['LuckiestGuy', 'Luckiest Guy'],
  },
  { file: 'Coda.fntdata', typeface: 'Coda', aliases: ['Coda'] },
  { file: 'Jersey15.fntdata', typeface: 'Jersey 15', aliases: ['Jersey15', 'Jersey 15'] },
  {
    file: 'PressStart2P.fntdata',
    typeface: 'Press Start 2P',
    aliases: ['PressStart2P', 'Press Start 2P'],
  },
  {
    file: 'Jersey20Charted.fntdata',
    typeface: 'Jersey 20 Charted',
    aliases: ['Jersey20Charted', 'Jersey 20 Charted'],
  },
  {
    file: 'MiSans.fntdata',
    typeface: 'MiSans',
    aliases: ['MiSans', 'Mi Sans', 'MiSans LC'],
  },
];

const LOCAL_FONT_BY_ALIAS = new Map();
for (const entry of LOCAL_FONT_CATALOG) {
  for (const alias of entry.aliases) {
    LOCAL_FONT_BY_ALIAS.set(alias.toLowerCase(), entry);
  }
}

/**
 * Resolve an asset located under package root in either:
 * - Installed skill layout: `<skillRoot>/scripts/local-export/export-pptd.mjs` (2 levels up)
 * - Repo / npm package layout: `<repoRoot>/skills/open-kimi-ppt/scripts/local-export/export-pptd.mjs` (4 levels up)
 */
function resolvePackageAsset(...segments) {
  const candidates = [
    path.resolve(__dirname, '..', '..', ...segments),
    path.resolve(__dirname, '..', '..', '..', '..', ...segments),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ---------- YAML 1.2 ----------
async function loadYaml() {
  const yaml = await import('yaml');
  return yaml.parse;
}

async function loadFaIconsModule() {
  const modPath = resolvePackageAsset('lib', 'pptx', 'fa-icons.mjs');
  if (!modPath) {
    throw new Error('Offline icon resolver missing: lib/pptx/fa-icons.mjs');
  }
  return import(pathToFileURL(modPath).href);
}

async function loadEotModule() {
  const modPath = resolvePackageAsset('lib', 'pptx', 'eot.mjs');
  if (!modPath) {
    throw new Error('EOT encoder missing: lib/pptx/eot.mjs');
  }
  return import(pathToFileURL(modPath).href);
}

function resolveDefaultWasmPath() {
  const candidates = [
    path.join(__dirname, 'pptd_wasm_bg.wasm'), // installed skill copy
    path.join(__dirname, CANONICAL_WASM_NAME),
    resolvePackageAsset('editor', 'neo-ppt', 'assets', CANONICAL_WASM_NAME),
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return candidates[0];
}

function stripPptdExt(fileName) {
  if (/\.kanva\.pptd$/i.test(fileName)) return fileName.replace(/\.kanva\.pptd$/i, '');
  if (/\.pptd$/i.test(fileName)) return fileName.replace(/\.pptd$/i, '');
  return fileName;
}

// ---------- CLI ----------
function parseArgs(argv) {
  const args = {
    input: null,
    output: null,
    cookie: process.env.KIMI_COOKIE || '',
    origin: process.env.KIMI_ORIGIN || 'https://www.kimi.com',
    noSign: false,
    embedFonts: false,
    transition: 'fade',
    wasmPath: null,
  };
  const a = [...argv];
  while (a.length) {
    const x = a.shift();
    if (x === '-o' || x === '--output') args.output = a.shift();
    else if (x === '--cookie') args.cookie = a.shift();
    else if (x === '--origin') args.origin = a.shift();
    else if (x === '--no-sign') args.noSign = true;
    else if (x === '--embed-fonts') args.embedFonts = true;
    else if (x === '--no-embed-fonts') args.embedFonts = false;
    else if (x === '--transition') args.transition = a.shift();
    else if (x === '--wasm') args.wasmPath = a.shift();
    else if (x === '-h' || x === '--help') args.help = true;
    else if (!x.startsWith('-') && !args.input) args.input = x;
    else throw new Error(`Unknown arg: ${x}`);
  }
  if (!args.wasmPath) args.wasmPath = resolveDefaultWasmPath();
  return args;
}

// ---------- PPTD project load ----------
function findManifest(input) {
  const p = path.resolve(input);
  if (fs.statSync(p).isFile() && p.toLowerCase().endsWith('.pptd')) return p;
  const files = fs.readdirSync(p).filter((f) => f.toLowerCase().endsWith('.pptd'));
  if (files.length === 1) return path.join(p, files[0]);
  if (files.length === 0) throw new Error(`No .pptd in ${p}`);
  throw new Error(`Multiple .pptd in ${p}: ${files.join(', ')}`);
}

async function loadProject(manifestPath, parseYaml) {
  const root = path.dirname(manifestPath);
  const manifestText = fs.readFileSync(manifestPath, 'utf8');
  const manifest = parseYaml(manifestText);
  if (!manifest || manifest.version !== 'v2') {
    throw new Error('Only PPTD version: v2 is supported');
  }
  if (!Array.isArray(manifest.pages) || !manifest.pages.length) {
    throw new Error('manifest.pages must be a non-empty array');
  }

  const pages = [];
  for (const rel of manifest.pages) {
    const pagePath = path.join(root, rel);
    if (!fs.existsSync(pagePath)) throw new Error(`Missing page: ${rel}`);
    const page = parseYaml(fs.readFileSync(pagePath, 'utf8'));
    if (!page || !Array.isArray(page.elements)) {
      throw new Error(`Invalid page elements: ${rel}`);
    }
    // Match official nt()/rt() shape: embed full page objects
    pages.push({
      ...page,
      pagePath: rel.replace(/\\/g, '/'),
      elements: page.elements.map(normalizeElement),
    });
  }

  return {
    ...manifest,
    version: 'v2',
    pages,
    pptdFileName: path.basename(manifestPath),
  };
}

function normalizeElement(el) {
  // Official it()/at(): ensure custom shapes get viewBox from bounds
  if (el.elementType === 'shape') {
    return ensureViewBox(el, [el.bounds?.[2], el.bounds?.[3]]);
  }
  if (el.elementType === 'image' && el.cropShape) {
    return {
      ...el,
      cropShape: ensureViewBox(el.cropShape, [el.bounds?.[2], el.bounds?.[3]]),
    };
  }
  return el;
}

function ensureViewBox(shape, size) {
  if (
    shape.shapeName !== 'custom' ||
    !shape.path ||
    shape.viewBox ||
    String(shape.path).includes(';')
  ) {
    return shape;
  }
  return { ...shape, viewBox: size };
}

// ---------- icon resolve (offline FA7 Free, matching exportPPTXWasm Wt) ----------
async function resolveIcons(pptd) {
  const iconTargets = [];
  for (const page of pptd.pages ?? []) {
    const elements = page.elements ?? [];
    for (let i = 0; i < elements.length; i += 1) {
      if (elements[i]?.elementType === 'icon') {
        iconTargets.push({ elements, index: i, element: elements[i] });
      }
    }
  }
  if (iconTargets.length === 0) return 0;

  const { resolveFaIcon } = await loadFaIconsModule();
  let resolvedCount = 0;
  for (const target of iconTargets) {
    const el = target.element;
    const fill = el.fill ?? { type: 'solid', color: '#000000' };
    if (el.path && el.viewBox) {
      target.elements[target.index] = { ...el, fill };
      resolvedCount += 1;
      continue;
    }
    const icon = resolveFaIcon(el.iconName);
    if (icon) {
      target.elements[target.index] = {
        ...el,
        fill,
        path: icon.path,
        viewBox: icon.viewBox,
      };
      resolvedCount += 1;
    } else {
      console.warn(`[warn] unknown icon: ${el.iconName}`);
      target.elements[target.index] = { ...el, fill };
    }
  }
  return resolvedCount;
}

// ---------- font scanning & embedding (--embed-fonts) ----------
function cleanFontToken(token) {
  return String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .trim();
}

function extractInlineFontFamilies(htmlText) {
  if (typeof htmlText !== 'string' || !htmlText) return [];
  const found = [];
  const re = /font-family\s*:\s*([^;'"]+|'[^']+'|"[^"]+")/gi;
  let m;
  while ((m = re.exec(htmlText)) !== null) {
    for (const part of m[1].split(',')) {
      const cleaned = cleanFontToken(part);
      if (cleaned) found.push(cleaned);
    }
  }
  return found;
}

function addFontFamilyValue(val, targetSet) {
  if (!val) return;
  if (typeof val === 'string') {
    for (const part of val.split(',')) {
      const cleaned = cleanFontToken(part);
      if (cleaned) targetSet.add(cleaned);
    }
  } else if (typeof val === 'object') {
    if (typeof val.latin === 'string') addFontFamilyValue(val.latin, targetSet);
    if (typeof val.ea === 'string') addFontFamilyValue(val.ea, targetSet);
  }
}

function collectUsedFontNames(pptd) {
  const names = new Set();

  // Theme textStyles & tableStyles
  for (const style of Object.values(pptd.theme?.textStyles ?? {})) {
    addFontFamilyValue(style?.fontFamily, names);
  }
  for (const tblStyle of Object.values(pptd.theme?.tableStyles ?? {})) {
    if (!tblStyle || typeof tblStyle !== 'object') continue;
    for (const key of ['cellStyle', 'firstRowStyle', 'lastRowStyle', 'firstColumnStyle', 'lastColumnStyle']) {
      addFontFamilyValue(tblStyle[key]?.fontFamily, names);
    }
    if (Array.isArray(tblStyle.bodyStyles)) {
      for (const bodyStyle of tblStyle.bodyStyles) {
        addFontFamilyValue(bodyStyle?.fontFamily, names);
      }
    }
  }

  const visitTextContent = (content) => {
    if (!content || typeof content !== 'object') return;
    addFontFamilyValue(content.fontFamily, names);
    if (typeof content.style === 'string' && content.style.startsWith('$')) {
      const themed = pptd.theme?.textStyles?.[content.style.slice(1)];
      addFontFamilyValue(themed?.fontFamily, names);
    }
    for (const inlineName of extractInlineFontFamilies(content.text)) {
      names.add(inlineName);
    }
  };

  for (const page of pptd.pages ?? []) {
    for (const el of page.elements ?? []) {
      if (!el || typeof el !== 'object') continue;
      if (el.elementType === 'text') {
        visitTextContent(el.content);
      } else if (el.elementType === 'table') {
        for (const row of el.rows ?? []) {
          if (!Array.isArray(row)) continue;
          for (const cell of row) {
            if (!cell || typeof cell !== 'object') continue;
            visitTextContent(cell.content);
            addFontFamilyValue(cell.fontFamily, names);
            if (typeof cell.textStyle === 'string' && cell.textStyle.startsWith('$')) {
              const themed = pptd.theme?.textStyles?.[cell.textStyle.slice(1)];
              addFontFamilyValue(themed?.fontFamily, names);
            }
            for (const inlineName of extractInlineFontFamilies(cell.text)) {
              names.add(inlineName);
            }
          }
        }
      } else if (el.elementType === 'chart') {
        addFontFamilyValue(el.fontFamily, names);
        addFontFamilyValue(el.options?.fontFamily, names);
        addFontFamilyValue(el.title?.fontFamily, names);
        addFontFamilyValue(el.legend?.fontFamily, names);
        addFontFamilyValue(el.dataLabels?.fontFamily, names);
        addFontFamilyValue(el.xAxis?.label?.fontFamily, names);
        addFontFamilyValue(el.yAxis?.label?.fontFamily, names);
        addFontFamilyValue(el.spokeAxis?.label?.fontFamily, names);
      }
    }
  }

  return names;
}

function rewriteFontFamilyToken(token, aliasToTypeface) {
  const cleaned = cleanFontToken(token);
  return aliasToTypeface.get(cleaned.toLowerCase()) ?? cleaned;
}

function rewriteFontFamilyField(val, aliasToTypeface) {
  if (!val) return val;
  if (typeof val === 'string') {
    return val
      .split(',')
      .map((part) => rewriteFontFamilyToken(part, aliasToTypeface))
      .join(', ');
  }
  if (typeof val === 'object') {
    const out = { ...val };
    if (typeof out.latin === 'string') out.latin = rewriteFontFamilyField(out.latin, aliasToTypeface);
    if (typeof out.ea === 'string') out.ea = rewriteFontFamilyField(out.ea, aliasToTypeface);
    return out;
  }
  return val;
}

function rewriteInlineHtmlFonts(htmlText, aliasToTypeface) {
  if (typeof htmlText !== 'string' || !htmlText) return htmlText;
  return htmlText.replace(/font-family\s*:\s*([^;'"]+|'[^']+'|"[^"]+")/gi, (full, rawList) => {
    const rewritten = rawList
      .split(',')
      .map((part) => rewriteFontFamilyToken(part, aliasToTypeface))
      .join(', ');
    return full.replace(rawList, rewritten);
  });
}

function normalizeLocalEmbeddedTypefaces(pptd, aliasToTypeface) {
  if (aliasToTypeface.size === 0) return;

  for (const style of Object.values(pptd.theme?.textStyles ?? {})) {
    if (style?.fontFamily) style.fontFamily = rewriteFontFamilyField(style.fontFamily, aliasToTypeface);
  }
  for (const tblStyle of Object.values(pptd.theme?.tableStyles ?? {})) {
    if (!tblStyle || typeof tblStyle !== 'object') continue;
    for (const key of ['cellStyle', 'firstRowStyle', 'lastRowStyle', 'firstColumnStyle', 'lastColumnStyle']) {
      if (tblStyle[key]?.fontFamily) {
        tblStyle[key].fontFamily = rewriteFontFamilyField(tblStyle[key].fontFamily, aliasToTypeface);
      }
    }
    if (Array.isArray(tblStyle.bodyStyles)) {
      for (const bodyStyle of tblStyle.bodyStyles) {
        if (bodyStyle?.fontFamily) {
          bodyStyle.fontFamily = rewriteFontFamilyField(bodyStyle.fontFamily, aliasToTypeface);
        }
      }
    }
  }

  const rewriteContent = (content) => {
    if (!content || typeof content !== 'object') return;
    if (content.fontFamily) content.fontFamily = rewriteFontFamilyField(content.fontFamily, aliasToTypeface);
    if (content.text) content.text = rewriteInlineHtmlFonts(content.text, aliasToTypeface);
  };

  for (const page of pptd.pages ?? []) {
    for (const el of page.elements ?? []) {
      if (!el || typeof el !== 'object') continue;
      if (el.elementType === 'text') {
        rewriteContent(el.content);
      } else if (el.elementType === 'table') {
        for (const row of el.rows ?? []) {
          if (!Array.isArray(row)) continue;
          for (const cell of row) {
            if (!cell || typeof cell !== 'object') continue;
            rewriteContent(cell.content);
            if (cell.fontFamily) cell.fontFamily = rewriteFontFamilyField(cell.fontFamily, aliasToTypeface);
            if (cell.text) cell.text = rewriteInlineHtmlFonts(cell.text, aliasToTypeface);
          }
        }
      } else if (el.elementType === 'chart') {
        if (el.fontFamily) el.fontFamily = rewriteFontFamilyField(el.fontFamily, aliasToTypeface);
        if (el.options?.fontFamily) el.options.fontFamily = rewriteFontFamilyField(el.options.fontFamily, aliasToTypeface);
      }
    }
  }
}

function isGoogleFontsCssUrl(src) {
  try {
    const u = new URL(src);
    return u.hostname === 'fonts.googleapis.com' && u.searchParams.has('family');
  } catch {
    return false;
  }
}

async function fetchWithTimeout(url, init = {}, timeoutMs = 10_000) {
  return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
}

// TrueType-capable User-Agent so Google Fonts CSS2 serves raw `.ttf` (`format('truetype')`) URLs.
const GOOGLE_FONTS_TTF_USER_AGENT =
  'Mozilla/5.0 (Linux; U; Android 2.2; en-us) AppleWebKit/533.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/533.1';

function classifyGoogleFontUrl(url, format = '') {
  const lowerUrl = String(url || '').toLowerCase();
  const lowerFmt = String(format || '').toLowerCase().trim();
  const pathPart = lowerUrl.split(/[?#]/)[0];

  if (
    lowerFmt === 'woff' ||
    lowerFmt === 'woff2' ||
    lowerFmt === 'svg' ||
    /\.(?:woff2?|svg)$/.test(pathPart)
  ) {
    return null;
  }
  if (
    /\.(?:ttf|otf)$/.test(pathPart) ||
    lowerFmt === 'truetype' ||
    lowerFmt === 'opentype'
  ) {
    return 1;
  }
  if (/\.(?:eot|fntdata)$/.test(pathPart) || lowerFmt === 'embedded-opentype') {
    return 2;
  }
  // Extensionless non-WOFF/WOFF2 font URL (e.g. Google's `/l/font?kit=...` EOT endpoint)
  return 3;
}

function extractGoogleFontUrl(cssText) {
  const candidates = [];
  const urlRe =
    /url\(\s*(['"]?)(https?:\/\/[^)'"\s]+)\1\s*\)(?:\s*format\(\s*(['"]?)([^)'"]+)\3\s*\))?/gi;
  const blockRe = /@font-face\s*\{([\s\S]*?)\}/gi;
  let blockMatch;
  while ((blockMatch = blockRe.exec(cssText)) !== null) {
    const block = blockMatch[1];
    const weightMatch = /font-weight\s*:\s*(\d+)(?:\s+(\d+))?/i.exec(block);
    const minWeight = weightMatch ? Number.parseInt(weightMatch[1], 10) : 400;
    const maxWeight = weightMatch?.[2] ? Number.parseInt(weightMatch[2], 10) : minWeight;
    const weightDist =
      400 >= minWeight && 400 <= maxWeight
        ? 0
        : Math.min(Math.abs(minWeight - 400), Math.abs(maxWeight - 400));
    const styleMatch = /font-style\s*:\s*([a-z]+)/i.exec(block);
    const style = styleMatch ? styleMatch[1].toLowerCase() : 'normal';
    const rangeMatch = /unicode-range\s*:\s*([^;]+)/i.exec(block);
    const subsetRank = !rangeMatch
      ? 0
      : /u\+0{0,3}(?:0|20)(?:[-,\s]|$)/i.test(rangeMatch[1])
        ? 1
        : 2;

    urlRe.lastIndex = 0;
    let urlMatch;
    while ((urlMatch = urlRe.exec(block)) !== null) {
      const tier = classifyGoogleFontUrl(urlMatch[2], urlMatch[4] || '');
      if (tier === null) continue;
      candidates.push({ url: urlMatch[2], tier, style, weightDist, subsetRank });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const aNorm = a.style === 'normal' ? 0 : 1;
      const bNorm = b.style === 'normal' ? 0 : 1;
      if (aNorm !== bNorm) return aNorm - bNorm;
      if (a.weightDist !== b.weightDist) return a.weightDist - b.weightDist;
      return a.subsetRank - b.subsetRank;
    });
    return candidates[0].url;
  }

  const loose = [];
  urlRe.lastIndex = 0;
  let match;
  while ((match = urlRe.exec(cssText)) !== null) {
    const tier = classifyGoogleFontUrl(match[2], match[4] || '');
    if (tier !== null) loose.push({ url: match[2], tier });
  }
  loose.sort((a, b) => a.tier - b.tier);
  return loose.length > 0 ? loose[0].url : null;
}

async function fetchGoogleFontTtf(cssUrl) {
  const res = await fetchWithTimeout(
    cssUrl,
    {
      headers: {
        'User-Agent': GOOGLE_FONTS_TTF_USER_AGENT,
        Accept: 'text/css,*/*;q=0.1',
      },
    },
    12_000,
  );
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching Google Fonts CSS`);
  }
  const cssText = await res.text();
  const fontUrl = extractGoogleFontUrl(cssText);
  if (!fontUrl) {
    throw new Error('No TTF/OTF/EOT font URL found in Google Fonts CSS');
  }
  const fontRes = await fetchWithTimeout(fontUrl, {}, 15_000);
  if (!fontRes.ok) {
    throw new Error(`HTTP ${fontRes.status} fetching Google Font binary`);
  }
  return new Uint8Array(await fontRes.arrayBuffer());
}

async function resolveFonts(pptd, projectRoot) {
  const fontsDir = resolvePackageAsset('editor', 'neo-ppt', 'fonts', 'fnt');
  const usedNames = collectUsedFontNames(pptd);

  // Track which customFonts have local file paths overriding bundled presets.
  const localCustomFontFamilies = new Set();
  for (const cf of pptd.customFonts ?? []) {
    if (cf?.family && typeof cf.src === 'string' && !/^https?:\/\//i.test(cf.src)) {
      localCustomFontFamilies.add(cf.family.toLowerCase());
    }
  }

  const fonts = [];
  const customFonts = [];
  const embeddedTypefaces = new Set();
  const embeddedCustomFamilies = new Set();
  const aliasToTypeface = new Map();

  // 1. Load matching bundled local EOT (.fntdata) files from editor/neo-ppt/fonts/fnt/
  const loadLocalPreset = (entry) => {
    if (!fontsDir || embeddedTypefaces.has(entry.typeface)) return false;
    const fntPath = path.join(fontsDir, entry.file);
    if (!fs.existsSync(fntPath)) return false;
    const data = new Uint8Array(fs.readFileSync(fntPath));
    fonts.push({ typeface: entry.typeface, data });
    embeddedTypefaces.add(entry.typeface);
    for (const alias of entry.aliases) {
      if (alias !== entry.typeface) {
        aliasToTypeface.set(alias.toLowerCase(), entry.typeface);
      }
    }
    return true;
  };

  for (const name of usedNames) {
    if (localCustomFontFamilies.has(name.toLowerCase())) continue;
    const preset = LOCAL_FONT_BY_ALIAS.get(name.toLowerCase());
    if (preset) loadLocalPreset(preset);
  }

  // 2. Resolve declared manifest customFonts (local .ttf/.fntdata or remote p-font / Google Fonts)
  const declaredCustom = Array.isArray(pptd.customFonts) ? pptd.customFonts : [];
  let ttfToEot = null;
  const ensureEot = async () => {
    if (!ttfToEot) {
      const mod = await loadEotModule();
      ttfToEot = mod.ttfToEot;
    }
    return ttfToEot;
  };

  for (const cf of declaredCustom) {
    const family = typeof cf?.family === 'string' ? cf.family.trim() : '';
    const src = typeof cf?.src === 'string' ? cf.src.trim() : '';
    if (!family || !src) continue;

    // If this is a remote p-font URL that matches one of our 12 bundled local .fntdata files,
    // prefer the instant 100% offline local .fntdata!
    if (/^https?:\/\//i.test(src) && !isGoogleFontsCssUrl(src)) {
      const preset = LOCAL_FONT_BY_ALIAS.get(family.toLowerCase());
      if (preset && fontsDir && fs.existsSync(path.join(fontsDir, preset.file))) {
        loadLocalPreset(preset);
        continue;
      }
    }

    if (isGoogleFontsCssUrl(src)) {
      const parsedFamily = new URL(src).searchParams.get('family')?.split(':')[0]?.trim() || family;
      if (embeddedCustomFamilies.has(parsedFamily)) continue;
      try {
        const rawBytes = await fetchGoogleFontTtf(src);
        const encode = await ensureEot();
        const eotBytes = encode(rawBytes, { preferredFamily: parsedFamily, familyName: parsedFamily });
        customFonts.push({ family: parsedFamily, data: eotBytes });
        embeddedCustomFamilies.add(parsedFamily);
      } catch (err) {
        console.warn(`[warn] custom font "${family}" skipped (Google Fonts offline/error): ${err.message}`);
      }
      continue;
    }

    if (embeddedTypefaces.has(family)) continue;

    if (/^https?:\/\//i.test(src)) {
      try {
        const res = await fetchWithTimeout(src, {}, 15_000);
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        const rawBytes = new Uint8Array(await res.arrayBuffer());
        const encode = await ensureEot();
        const eotBytes = encode(rawBytes, { preferredFamily: family });
        // Note: pptd-wasm only embeds options.customFonts for fonts.googleapis.com URLs;
        // passing p-font / direct TTF fonts via options.fonts embeds them reliably in ppt/fonts/.
        fonts.push({ typeface: family, data: eotBytes });
        embeddedTypefaces.add(family);
      } catch (err) {
        console.warn(`[warn] custom font "${family}" skipped (network error): ${err.message}`);
      }
      continue;
    }

    // Local relative font file (.ttf / .otf / .fntdata)
    try {
      const localPath = path.resolve(projectRoot, src.replace(/^file:\/\/+/, '').replace(/\\/g, '/'));
      if (!fs.existsSync(localPath)) {
        console.warn(`[warn] missing local custom font "${family}": ${src}`);
        continue;
      }
      const rawBytes = new Uint8Array(fs.readFileSync(localPath));
      const encode = await ensureEot();
      const eotBytes = encode(rawBytes, { preferredFamily: family });
      fonts.push({ typeface: family, data: eotBytes });
      embeddedTypefaces.add(family);
    } catch (err) {
      console.warn(`[warn] custom font "${family}" encode failed: ${err.message}`);
    }
  }

  // Align PPTD fontFamily aliases (e.g. HedvigLettersSans -> Hedvig Letters Sans)
  // with the embedded local .fntdata FamilyName so PowerPoint resolves them accurately.
  normalizeLocalEmbeddedTypefaces(pptd, aliasToTypeface);

  return { fonts, customFonts };
}

// ---------- image resolve (official Bt + Ht) ----------
function collectImageSrcs(pptd) {
  const set = new Set();
  const visit = (obj) => {
    if (obj && typeof obj.src === 'string' && obj.src) set.add(obj.src);
  };
  for (const page of pptd.pages ?? []) {
    if (page.background?.type === 'image') visit(page.background);
    for (const el of page.elements ?? []) {
      if (el?.elementType === 'image') visit(el);
      if (el?.fill?.type === 'image') visit(el.fill);
    }
  }
  return [...set];
}

function extFromSrc(src, contentType = '') {
  const m = /\.(png|jpe?g|gif|svg)(?:$|[?#])/i.exec(src);
  const byPath = m?.[1]?.toLowerCase();
  const byCt = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
  }[String(contentType).split(';')[0].trim()];
  let ext = byPath || byCt || 'png';
  if (ext === 'jpeg') ext = 'jpg';
  return `.${ext}`;
}

async function resolveImages(pptd, projectRoot) {
  const srcs = collectImageSrcs(pptd);
  const images = {}; // path -> Uint8Array
  const remap = new Map();

  await Promise.all(
    srcs.map(async (src, idx) => {
      let bytes;
      let ext = extFromSrc(src);
      if (/^(https?:\/\/|data:)/i.test(src)) {
        if (src.startsWith('data:')) {
          const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(src);
          if (!m) return;
          const ct = m[1] || '';
          ext = extFromSrc(src, ct);
          bytes = m[2]
            ? Buffer.from(m[3], 'base64')
            : Buffer.from(decodeURIComponent(m[3]));
        } else {
          try {
            const res = await fetchWithTimeout(src, {}, 15_000);
            if (!res.ok) {
              console.warn(`[warn] image fetch failed ${res.status}: ${src}`);
              return;
            }
            ext = extFromSrc(src, res.headers.get('content-type') || '');
            bytes = Buffer.from(await res.arrayBuffer());
          } catch (err) {
            console.warn(`[warn] image fetch failed: ${src} (${err.message})`);
            return;
          }
        }
      } else {
        // local relative to project root
        const local = path.join(
          projectRoot,
          src.replace(/^file:\/\/+/, '').replace(/\\/g, '/'),
        );
        if (!fs.existsSync(local)) {
          console.warn(`[warn] missing local image: ${src}`);
          return;
        }
        bytes = fs.readFileSync(local);
        ext = extFromSrc(src);
      }
      const key = `wasm-assets/img-${idx}${ext}`;
      images[key] = new Uint8Array(bytes);
      remap.set(src, key);
    }),
  );

  // rewrite src in place
  const rewrite = (obj) => {
    if (obj && typeof obj.src === 'string' && remap.has(obj.src)) {
      obj.src = remap.get(obj.src);
    }
  };
  for (const page of pptd.pages ?? []) {
    if (page.background?.type === 'image') rewrite(page.background);
    for (const el of page.elements ?? []) {
      if (el?.elementType === 'image') rewrite(el);
      if (el?.fill?.type === 'image') rewrite(el.fill);
    }
  }

  // shape path;viewBox split (official Kt/Gt)
  for (const page of pptd.pages ?? []) {
    for (const el of page.elements ?? []) {
      if (el?.elementType === 'shape') splitCustomPath(el);
      if (el?.elementType === 'image' && el.cropShape) splitCustomPath(el.cropShape);
    }
  }

  return images;
}

function splitCustomPath(shape) {
  if (shape?.shapeName !== 'custom' || typeof shape.path !== 'string' || shape.viewBox)
    return;
  const t = shape.path.indexOf(';');
  if (t < 0) return;
  const [w, h] = shape.path
    .slice(0, t)
    .split(',')
    .map(Number);
  if (!(w > 0) || !(h > 0)) return;
  shape.viewBox = [w, h];
  shape.path = shape.path.slice(t + 1);
}

// ---------- signature (official pptdExportSignature) ----------
function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

async function requestSignature(dataString, { origin, cookie }) {
  const hash = sha256Hex(dataString);
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (cookie) headers.Cookie = cookie;

  const res = await fetch(`${origin}/apiv2/utils/v1/signatures`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ data: hash }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(
      `Signature HTTP ${res.status}: ${body.slice(0, 300)}\n` +
        `Pass a valid logged-in Cookie via --cookie or KIMI_COOKIE.`,
    );
  }
  const json = await res.json();
  if (!json.signature) {
    throw new Error('Signature response missing signature field');
  }
  return json.signature;
}

// ---------- WASM glue (Node port of kimiDesign / wasm-bindgen) ----------
async function loadWasmExporter(wasmPath) {
  const wasmBytes = fs.readFileSync(wasmPath);
  let exportsRef;
  let memory;
  let cachedUint8;
  let cachedDataView;
  const textDecoder = new TextDecoder('utf-8', { ignoreBOM: true, fatal: true });
  const textEncoder = new TextEncoder();
  let heap = Array(1024).fill(undefined);
  heap.push(undefined, null, true, false);
  let heapNext = heap.length;
  let S = 0;

  function getUint8() {
    if (!cachedUint8 || cachedUint8.byteLength === 0) {
      cachedUint8 = new Uint8Array(memory.buffer);
    }
    return cachedUint8;
  }
  function getDataView() {
    if (
      !cachedDataView ||
      cachedDataView.buffer.detached === true ||
      (cachedDataView.buffer.detached === undefined &&
        cachedDataView.buffer !== memory.buffer)
    ) {
      cachedDataView = new DataView(memory.buffer);
    }
    return cachedDataView;
  }
  function addHeapObject(obj) {
    if (heapNext === heap.length) heap.push(heap.length + 1);
    const idx = heapNext;
    heapNext = heap[idx];
    heap[idx] = obj;
    return idx;
  }
  function takeObject(idx) {
    const ret = heap[idx];
    dropObject(idx);
    return ret;
  }
  function dropObject(idx) {
    if (idx < 1028) return;
    heap[idx] = heapNext;
    heapNext = idx;
  }
  function getObject(idx) {
    return heap[idx];
  }
  function isLikeNone(x) {
    return x == null;
  }
  function passStringToWasm(arg, malloc, realloc) {
    if (realloc === undefined) {
      const buf = textEncoder.encode(arg);
      const ptr = malloc(buf.length, 1) >>> 0;
      getUint8()
        .subarray(ptr, ptr + buf.length)
        .set(buf);
      S = buf.length;
      return ptr;
    }
    let len = arg.length;
    let ptr = malloc(len, 1) >>> 0;
    const mem = getUint8();
    let offset = 0;
    for (; offset < len; offset++) {
      const code = arg.charCodeAt(offset);
      if (code > 127) break;
      mem[ptr + offset] = code;
    }
    if (offset !== len) {
      if (offset !== 0) arg = arg.slice(offset);
      ptr = realloc(ptr, len, (len = offset + arg.length * 3), 1) >>> 0;
      const view = getUint8().subarray(ptr + offset, ptr + len);
      const ret = textEncoder.encodeInto(arg, view);
      offset += ret.written;
      ptr = realloc(ptr, len, offset, 1) >>> 0;
    }
    S = offset;
    return ptr;
  }
  function getStringFromWasm(ptr, len) {
    ptr = ptr >>> 0;
    return textDecoder.decode(getUint8().subarray(ptr, ptr + len));
  }
  function getArrayU8FromWasm(ptr, len) {
    ptr = ptr >>> 0;
    return getUint8().subarray(ptr / 1, ptr / 1 + len);
  }

  function handleError(f, args) {
    try {
      return f.apply(null, args);
    } catch (e) {
      exportsRef.__wbindgen_export3(addHeapObject(e));
    }
  }

  const imports = {
    './pptd_wasm_bg.js': {
      __wbg___wbindgen_boolean_get_fa956cfa2d1bd751(arg0) {
        const v = getObject(arg0);
        const x = typeof v === 'boolean' ? v : undefined;
        return isLikeNone(x) ? 0xffffff : +!!x;
      },
      __wbg___wbindgen_is_function_1ff95bcc5517c252(arg0) {
        return typeof getObject(arg0) === 'function';
      },
      __wbg___wbindgen_is_null_ea9085d691f535d3(arg0) {
        return getObject(arg0) === null;
      },
      __wbg___wbindgen_is_object_a27215656b807791(arg0) {
        const val = getObject(arg0);
        return typeof val === 'object' && val !== null;
      },
      __wbg___wbindgen_is_undefined_c05833b95a3cf397(arg0) {
        return getObject(arg0) === undefined;
      },
      __wbg___wbindgen_number_get_394265ed1e1b84ee(arg0, arg1) {
        const obj = getObject(arg1);
        const val = typeof obj === 'number' ? obj : undefined;
        getDataView().setFloat64(arg0 + 8, isLikeNone(val) ? 0 : val, true);
        getDataView().setInt32(arg0 + 0, !isLikeNone(val), true);
      },
      __wbg___wbindgen_string_get_b0ca35b86a603356(arg0, arg1) {
        const obj = getObject(arg1);
        const val = typeof obj === 'string' ? obj : undefined;
        var ptr = isLikeNone(val)
          ? 0
          : passStringToWasm(val, exportsRef.__wbindgen_export, exportsRef.__wbindgen_export2);
        var len = S;
        getDataView().setInt32(arg0 + 4, len, true);
        getDataView().setInt32(arg0 + 0, ptr, true);
      },
      __wbg___wbindgen_throw_344f42d3211c4765(arg0, arg1) {
        throw new Error(getStringFromWasm(arg0, arg1));
      },
      __wbg_call_a6e5c5dce5018821() {
        return handleError(function (arg0, arg1, arg2) {
          return addHeapObject(getObject(arg0).call(getObject(arg1), getObject(arg2)));
        }, arguments);
      },
      __wbg_call_e3b662382210db98() {
        return handleError(function (arg0, arg1, arg2, arg3) {
          return addHeapObject(
            getObject(arg0).call(getObject(arg1), getObject(arg2), getObject(arg3)),
          );
        }, arguments);
      },
      __wbg_from_13e323c65fc8f464(arg0) {
        return addHeapObject(Array.from(getObject(arg0)));
      },
      __wbg_get_78f252d074a84d0b() {
        return handleError(function (arg0, arg1) {
          return addHeapObject(Reflect.get(getObject(arg0), getObject(arg1)));
        }, arguments);
      },
      __wbg_get_unchecked_6e0ad6d2a41b06f6(arg0, arg1) {
        return addHeapObject(getObject(arg0)[arg1 >>> 0]);
      },
      __wbg_instanceof_ArrayBuffer_4480b9e0068a8adb(arg0) {
        let result;
        try {
          result = getObject(arg0) instanceof ArrayBuffer;
        } catch {
          result = false;
        }
        return result;
      },
      __wbg_instanceof_Uint8Array_309b927aaf7a3fc7(arg0) {
        let result;
        try {
          result = getObject(arg0) instanceof Uint8Array;
        } catch {
          result = false;
        }
        return result;
      },
      __wbg_length_1f0964f4a5e2c6d8(arg0) {
        return getObject(arg0).length;
      },
      __wbg_length_370319915dc99107(arg0) {
        return getObject(arg0).length;
      },
      __wbg_new_cd45aabdf6073e84(arg0) {
        return addHeapObject(new Uint8Array(getObject(arg0)));
      },
      __wbg_new_da52cf8fe3429cb2() {
        return addHeapObject({});
      },
      __wbg_new_from_slice_77cdfb7977362f3c(arg0, arg1) {
        return addHeapObject(getArrayU8FromWasm(arg0, arg1).slice());
      },
      __wbg_prototypesetcall_4770620bbe4688a0(arg0, arg1, arg2) {
        Uint8Array.prototype.set.call(getArrayU8FromWasm(arg0, arg1), getObject(arg2));
      },
      __wbg_set_8535240470bf2500() {
        return handleError(function (arg0, arg1, arg2) {
          return Reflect.set(getObject(arg0), getObject(arg1), getObject(arg2));
        }, arguments);
      },
      __wbg_stringify_b54333f60f1e4ead() {
        return handleError(function (arg0) {
          return addHeapObject(JSON.stringify(getObject(arg0)));
        }, arguments);
      },
      // note: official name may be slightly different hash suffix — also register alternate
      __wbg_stringify_b54333f60f1e4dad() {
        return handleError(function (arg0) {
          return addHeapObject(JSON.stringify(getObject(arg0)));
        }, arguments);
      },
      __wbindgen_cast_0000000000000001(arg0) {
        return addHeapObject(arg0);
      },
      __wbindgen_cast_0000000000000002(arg0, arg1) {
        return addHeapObject(getStringFromWasm(arg0, arg1));
      },
      __wbindgen_object_drop_ref(arg0) {
        takeObject(arg0);
      },
    },
  };

  const { instance } = await WebAssembly.instantiate(wasmBytes, imports);
  exportsRef = instance.exports;
  memory = exportsRef.memory;
  cachedUint8 = null;
  cachedDataView = null;

  function exportPPTDToPPTXBytes(pptd, options, signature) {
    const retptr = exportsRef.__wbindgen_add_to_stack_pointer(-16);
    try {
      const ptr0 = isLikeNone(signature)
        ? 0
        : passStringToWasm(
            signature,
            exportsRef.__wbindgen_export,
            exportsRef.__wbindgen_export2,
          );
      const len0 = S;
      exportsRef.exportPPTDToPPTXBytes(
        retptr,
        addHeapObject(pptd),
        addHeapObject(options),
        ptr0,
        len0,
      );
      const r0 = getDataView().getInt32(retptr + 0, true);
      const r1 = getDataView().getInt32(retptr + 4, true);
      const r2 = getDataView().getInt32(retptr + 8, true);
      if (r2) throw takeObject(r1);
      return takeObject(r0);
    } finally {
      exportsRef.__wbindgen_add_to_stack_pointer(16);
    }
  }

  return { exportPPTDToPPTXBytes };
}

// ---------- main ----------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.input) {
    console.log(`Usage: node export-pptd.mjs <pptd|projectDir> -o out.pptx [options]

Options:
  -o, --output PATH     output .pptx
  --cookie STRING       Kimi session cookie for signature API
  --origin URL          default https://www.kimi.com
  --no-sign             skip signature request (works with patched local WASM)
  --transition fade|none
  --wasm PATH           path to patched pptd_wasm (default: resolve from editor mirror)
  --embed-fonts         embed used local EOT (.fntdata) and custom TTF fonts
  --no-embed-fonts      disable font embedding

Env: KIMI_COOKIE, KIMI_ORIGIN`);
    process.exit(args.help ? 0 : 1);
  }

  const parseYaml = await loadYaml();
  const manifestPath = findManifest(args.input);
  const projectRoot = path.dirname(manifestPath);
  const output =
    args.output ||
    path.join(projectRoot, `${stripPptdExt(path.basename(manifestPath))}.offline.pptx`);

  console.log('[1/6] load PPTD', manifestPath);
  let pptd = await loadProject(manifestPath, parseYaml);

  console.log('[2/6] resolve images & icons');
  // deep clone so we can rewrite src/icons/fonts safely
  pptd = JSON.parse(JSON.stringify(pptd));
  const images = await resolveImages(pptd, projectRoot);
  const iconCount = await resolveIcons(pptd);
  console.log(`      ${Object.keys(images).length} image(s), ${iconCount} icon(s)`);

  console.log('[3/6] resolve fonts');
  let fonts = [];
  let customFonts = [];
  if (args.embedFonts) {
    const resolved = await resolveFonts(pptd, projectRoot);
    fonts = resolved.fonts;
    customFonts = resolved.customFonts;
    console.log(`      ${fonts.length} embedded font(s), ${customFonts.length} Google custom font(s)`);
  } else {
    console.log('      font embedding disabled');
  }

  console.log('[4/6] signature');
  let signature = '';
  const payloadForSign = JSON.stringify(pptd);
  if (args.noSign) {
    signature = 'offline-bypass-' + sha256Hex(payloadForSign).slice(0, 32);
    console.warn('      --no-sign: using synthetic signature (WASM may still verify)');
  } else {
    signature = await requestSignature(payloadForSign, {
      origin: args.origin,
      cookie: args.cookie,
    });
    console.log('      got signature, length', signature.length);
  }

  console.log('[5/6] load WASM', args.wasmPath);
  if (!fs.existsSync(args.wasmPath)) {
    throw new Error(
      `patched WASM not found: ${args.wasmPath}\n` +
        `Expected editor/neo-ppt/assets/${CANONICAL_WASM_NAME} (repo/npm) ` +
        `or scripts/local-export/pptd_wasm_bg.wasm (after skill install).`,
    );
  }
  const { exportPPTDToPPTXBytes } = await loadWasmExporter(args.wasmPath);

  console.log('[6/6] export PPTX');
  const options = {
    fonts,
    customFonts,
    images,
    fileName: path.basename(output),
    slideTransition: {
      effect: args.transition === 'none' ? 'none' : args.transition,
      speed: 'fast',
    },
    chartImages: [],
  };

  let bytes;
  try {
    bytes = exportPPTDToPPTXBytes(pptd, options, signature);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (msg.includes('pptd export signature') || msg.toLowerCase().includes('signature')) {
      throw new Error(
        `WASM signature check failed: ${msg}\n` +
          `Provide a valid Kimi login cookie: --cookie "..." or KIMI_COOKIE=...`,
      );
    }
    throw e;
  }

  const outBuf = Buffer.from(bytes);
  fs.writeFileSync(output, outBuf);
  console.log('Wrote', output, `(${outBuf.length} bytes)`);

  // quick zip sanity
  if (outBuf[0] !== 0x50 || outBuf[1] !== 0x4b) {
    console.warn('[warn] output does not start with PK (not a ZIP/PPTX?)');
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
