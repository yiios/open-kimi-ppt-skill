import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import { DOMParser } from "@xmldom/xmldom";
import { PptxArchive, childElements, descendants, relId } from "./reader.mjs";
import { checkZipIntegrity, repackZip } from "./zip-repack.mjs";

const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const SLIDE_RE = /^ppt\/slides\/slide(\d+)\.xml$/;
const RUN_TEXT_RE = /<a:t(?<attrs>\s[^>]*?)?(?:\/>|>(?<text>[\s\S]*?)<\/a:t>)/g;

const UNMODELLED_PREFIXES = ["ppt/tags/", "ppt/embeddings/", "ppt/webextensions/"];
const EXTRA_PREFIXES = ["ppt/fonts/", "ppt/charts/", "ppt/media/", "ppt/slideLayouts/", "ppt/slideMasters/"];

function ensurePptx(path) {
  if (extname(path).toLowerCase() !== ".pptx") throw new Error("surgical only supports .pptx input");
}

function parseXmlStrict(text, name) {
  const errors = [];
  const doc = new DOMParser({
    onError: (_level, message) => errors.push(String(message)),
  }).parseFromString(text, "application/xml");
  if (errors.length || doc.getElementsByTagName("parsererror").length) {
    throw new Error(`invalid XML in ${name}: ${errors[0] || "parser error"}`);
  }
  return doc;
}

function xmlEscapeText(text) {
  return String(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function resolveTarget(base, target) {
  if (target.startsWith("/")) return posix.normalize(target.slice(1));
  return base ? posix.normalize(posix.join(base, target)) : posix.normalize(target);
}

function relsBase(relsName) {
  return posix.dirname(posix.dirname(relsName));
}

export function census(archive) {
  const counts = {};
  for (const name of archive.files.keys()) {
    if (name.endsWith("/")) continue;
    for (const prefix of [...UNMODELLED_PREFIXES, ...EXTRA_PREFIXES]) {
      if (name.startsWith(prefix)) counts[prefix] = (counts[prefix] || 0) + 1;
    }
    if (SLIDE_RE.test(name)) counts["ppt/slides/"] = (counts["ppt/slides/"] || 0) + 1;
  }
  return counts;
}

export function droppedParts(before, after) {
  const lost = {};
  for (const [key, count] of Object.entries(before)) {
    const left = after[key] || 0;
    if (count > left) lost[key] = count - left;
  }
  return lost;
}

export function addinMarkers(archive) {
  const found = new Set();
  for (const name of archive.files.keys()) {
    if (name.startsWith("ppt/tags/") && !name.endsWith("/")) {
      const text = archive.text(name);
      const upper = text.toUpperCase();
      if (upper.includes("THINKCELL") || upper.includes("TCLAYOUT")) found.add("think-cell");
      else if (text.includes("<p:tag")) found.add("unknown-addin");
    }
    if (name.startsWith("ppt/webextensions/") && !name.endsWith("/")) {
      found.add("web-extension");
    }
  }
  return [...found].sort();
}

export function slideIdTargets(archive) {
  if (!archive.has("ppt/presentation.xml") || !archive.has("ppt/_rels/presentation.xml.rels")) {
    throw new Error("missing ppt/presentation.xml or ppt/_rels/presentation.xml.rels");
  }
  const pres = archive.xml("ppt/presentation.xml").documentElement;
  const rels = archive.relationships("ppt/presentation.xml");
  const byId = new Map(rels.map((rel) => [rel.id, rel.part]));
  const sldIds = descendants(pres, "sldId");
  return sldIds.map((node) => {
    const rid = relId(node) || "";
    return { rid, part: byId.has(rid) ? byId.get(rid) : null };
  });
}

export function showOrder(archive) {
  const targets = slideIdTargets(archive);
  const parts = [];
  for (const { rid, part } of targets) {
    if (!part || !archive.has(part)) {
      throw new Error(`p:sldIdLst entry ${rid} points to missing slide part (${part})`);
    }
    parts.push(part);
  }
  return parts;
}

function walkPreOrder(node, visitor) {
  if (!node) return;
  if (node.nodeType === 1) visitor(node);
  const children = node.childNodes;
  if (!children) return;
  for (let i = 0; i < children.length; i += 1) {
    walkPreOrder(children[i], visitor);
  }
}

function scanParagraph(paraNode, firstRun) {
  const lines = [];
  const ranges = [];
  let current = [];
  let lineStart = firstRun;
  let cursor = firstRun;
  let hasField = false;

  walkPreOrder(paraNode, (el) => {
    if (el.namespaceURI === A_NS && el.localName === "t") {
      current.push(el.textContent || "");
      cursor += 1;
    } else if (el.namespaceURI === A_NS && el.localName === "br") {
      lines.push(current.join(""));
      ranges.push([lineStart, cursor]);
      current = [];
      lineStart = cursor;
    } else if (el.namespaceURI === A_NS && el.localName === "fld") {
      hasField = true;
    }
  });
  lines.push(current.join(""));
  ranges.push([lineStart, cursor]);
  return { text: lines.join("\n"), lineRanges: ranges, cursor, hasField };
}

function assertRunIndexAlignment(xmlText, treeRunCount) {
  const matches = [...xmlText.matchAll(RUN_TEXT_RE)];
  if (matches.length !== treeRunCount) {
    throw new Error(
      `slide text node count mismatch (DOM ${treeRunCount} vs bytes ${matches.length}); refusing indexed rewrite`,
    );
  }
}

export function readSlides(pathOrArchive) {
  const archive = typeof pathOrArchive === "string" ? new PptxArchive(pathOrArchive) : pathOrArchive;
  const order = showOrder(archive);
  const docs = [];

  for (let i = 0; i < order.length; i += 1) {
    const number = i + 1;
    const part = order[i];
    const xmlText = archive.text(part);
    const root = parseXmlStrict(xmlText, part).documentElement;
    const paragraphs = [];
    let runCursor = 0;
    let paraIndex = 0;

    walkPreOrder(root, (el) => {
      if (el.namespaceURI !== A_NS || el.localName !== "p") return;
      const start = runCursor;
      const scanned = scanParagraph(el, runCursor);
      runCursor = scanned.cursor;

      let shape = "";
      let inTable = false;
      let parent = el.parentNode;
      while (parent && parent.nodeType === 1) {
        if (parent.namespaceURI === A_NS && parent.localName === "tbl") inTable = true;
        if (!shape) {
          const nvSpPr = childElements(parent, "nvSpPr")[0];
          const cNvPr = nvSpPr ? childElements(nvSpPr, "cNvPr")[0] : null;
          if (cNvPr && cNvPr.namespaceURI === P_NS) shape = cNvPr.getAttribute("name") || "";
        }
        parent = parent.parentNode;
      }

      paragraphs.push({
        pid: `s${number}#p${paraIndex}`,
        shape,
        in_table: inTable,
        has_field: scanned.hasField,
        text: scanned.text,
        run_range: [start, runCursor],
        line_ranges: scanned.lineRanges,
        lines: scanned.lineRanges.length,
        has_break: scanned.lineRanges.length > 1,
      });
      paraIndex += 1;
    });

    assertRunIndexAlignment(xmlText, runCursor);
    docs.push({ number, part, xml: xmlText, paragraphs });
  }
  return docs;
}

/**
 * Byte/string-level rewrite of `<a:t>` elements for a single paragraph.
 * Preserves all untouched XML, `<a:rPr>`, hyperlinks, `<a:br/>`, and attributes.
 */
export function rewriteParagraph(xmlText, lineRanges, newText) {
  if (!lineRanges.some(([start, end]) => end > start)) {
    throw new Error("paragraph has no text run; cannot rewrite in place");
  }
  const lines = String(newText).split("\n");
  if (lines.length !== lineRanges.length) {
    throw new Error(
      `paragraph has ${lineRanges.length} line(s) (${lineRanges.length - 1} soft break(s)), ` +
      `but replacement text has ${lines.length} line(s) — line count must match`,
    );
  }
  const payloads = new Map();
  for (let i = 0; i < lineRanges.length; i += 1) {
    const [start, end] = lineRanges[i];
    const line = lines[i];
    if (end <= start) {
      if (line !== "") {
        throw new Error(`line ${i + 1} has no text run to hold "${line}"`);
      }
      continue;
    }
    payloads.set(start, { escaped: xmlEscapeText(line), preserve: line !== line.trim() });
    for (let idx = start + 1; idx < end; idx += 1) {
      payloads.set(idx, { escaped: "", preserve: false });
    }
  }

  let out = "";
  let cursor = 0;
  let idx = 0;
  for (const match of xmlText.matchAll(RUN_TEXT_RE)) {
    const entry = payloads.get(idx);
    idx += 1;
    if (!entry) continue;
    let attrs = match.groups?.attrs || "";
    if (entry.preserve) {
      attrs = attrs.replace(/\s+xml:space="[^"]*"/g, "") + ' xml:space="preserve"';
    }
    out += xmlText.slice(cursor, match.index);
    out += `<a:t${attrs}>${entry.escaped}</a:t>`;
    cursor = match.index + match[0].length;
  }
  out += xmlText.slice(cursor);
  return out;
}

export function packageProblems(pathOrArchive) {
  const archive = typeof pathOrArchive === "string" ? new PptxArchive(pathOrArchive) : pathOrArchive;
  const names = [...archive.files.keys()].filter((name) => !name.endsWith("/"));
  const present = new Set(names);
  const problems = [];

  // 1. [Content_Types].xml coverage
  if (!archive.has("[Content_Types].xml")) {
    problems.push("missing [Content_Types].xml — invalid OPC package");
  } else {
    try {
      const ct = parseXmlStrict(archive.text("[Content_Types].xml"), "[Content_Types].xml").documentElement;
      const defaults = new Set(
        descendants(ct, "Default").map((n) => (n.getAttribute("Extension") || "").toLowerCase()),
      );
      const overrides = new Set(
        descendants(ct, "Override").map((n) => n.getAttribute("PartName") || ""),
      );
      for (const name of names) {
        if (name === "[Content_Types].xml" || overrides.has(`/${name}`)) continue;
        const base = posix.basename(name);
        const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
        if (!defaults.has(ext)) {
          problems.push(`${name} has no content type (no Override and no Default for .${ext})`);
        }
      }
    } catch (err) {
      problems.push(`[Content_Types].xml parse failed: ${err.message}`);
    }
  }

  // 2. Internal .rels targets exist
  for (const name of names) {
    if (!name.endsWith(".rels")) continue;
    try {
      const root = parseXmlStrict(archive.text(name), name).documentElement;
      const base = relsBase(name);
      for (const rel of descendants(root, "Relationship")) {
        if ((rel.getAttribute("TargetMode") || "Internal") === "External") continue;
        const target = rel.getAttribute("Target") || "";
        if (!target) {
          problems.push(`${name} has relationship with empty Target (Id=${rel.getAttribute("Id")})`);
          continue;
        }
        const resolved = resolveTarget(base, target);
        if (!present.has(resolved)) {
          problems.push(`${name} points to missing part: ${target} -> ${resolved}`);
        }
      }
    } catch (err) {
      problems.push(`${name} parse failed: ${err.message}`);
    }
  }

  // 3. p:sldIdLst <-> ppt/slides/slideN.xml parity
  try {
    const targets = slideIdTargets(archive);
    const listed = new Set();
    for (const { rid, part } of targets) {
      if (!part) problems.push(`p:sldIdLst entry ${rid} missing in presentation.xml.rels`);
      else if (!present.has(part)) problems.push(`p:sldIdLst entry ${rid} points to missing slide: ${part}`);
      else listed.add(part);
    }
    for (const name of names) {
      if (SLIDE_RE.test(name) && !listed.has(name)) {
        problems.push(`${name} exists in package but is not listed in p:sldIdLst`);
      }
    }
  } catch (err) {
    problems.push(err.message);
  }

  return problems;
}

export function selfCheckPptx(path) {
  const file = resolve(path);
  const bytes = readFileSync(file);
  const problems = [];
  const broken = checkZipIntegrity(bytes);
  if (broken !== null) problems.push(`ZIP CRC/integrity check failed at: ${broken}`);

  const archive = new PptxArchive(file);
  for (const name of archive.files.keys()) {
    if (!name.endsWith(".xml") && !name.endsWith(".rels")) continue;
    try {
      parseXmlStrict(archive.text(name), name);
    } catch (err) {
      problems.push(`${name} XML parse failed: ${err.message}`);
    }
  }
  const counts = census(archive);
  if ((counts["ppt/slides/"] || 0) === 0) {
    problems.push("no slides found (ppt/slides/slideN.xml missing)");
  }
  problems.push(...packageProblems(archive));
  return { file, ok: problems.length === 0, problems, census: counts, addins: addinMarkers(archive) };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function acquireEditLock(target) {
  const key = createHash("sha256").update(realpathSync(target)).digest("hex").slice(0, 16);
  const lockPath = join(tmpdir(), `pptx-surgical-${key}.lock`);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      writeFileSync(fd, `${process.pid}\n`, "utf8");
      closeSync(fd);
      return lockPath;
    } catch (err) {
      if (err?.code !== "EEXIST") {
        throw new Error(`cannot create edit lock (${err.message}); refusing to modify file`);
      }
      // Reclaim stale lock if owning process is gone.
      try {
        const ownerPid = Number.parseInt(readFileSync(lockPath, "utf8").trim(), 10);
        if (ownerPid && !isPidAlive(ownerPid)) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock disappeared or unreadable; retry.
      }
      if (attempt < 2) {
        // Synchronous short backoff (100ms) without spawning child processes.
        const end = Date.now() + 100;
        while (Date.now() < end) { /* spin brief backoff */ }
      }
    }
  }
  throw new Error("this PPTX is currently locked by another edit task; wait for it to finish and retry");
}

function releaseEditLock(lockPath) {
  try {
    unlinkSync(lockPath);
  } catch {
    // ignore cleanup error
  }
}

function loadOps(file) {
  const parsed = JSON.parse(readFileSync(file, "utf8"));
  const ops = Array.isArray(parsed) ? parsed : parsed?.ops;
  if (!Array.isArray(ops) || ops.length === 0) {
    throw new Error("ops file must contain a non-empty array");
  }
  return ops;
}

function resolveOps(ops, slidesByNumber) {
  const byPid = new Map();
  for (const slide of slidesByNumber.values()) {
    for (const para of slide.paragraphs) byPid.set(para.pid, { number: slide.number, para });
  }
  const resolved = new Map();

  function claim(pid, number, lineRanges, oldText, newText) {
    if (newText === oldText) return;
    if (resolved.has(pid) && resolved.get(pid).newText !== newText) {
      throw new Error(`conflicting ops target ${pid} with different results; split into separate rounds`);
    }
    resolved.set(pid, {
      number,
      lineRanges,
      oldText,
      newText,
      description: `${pid}: ${JSON.stringify(oldText)} -> ${JSON.stringify(newText)}`,
    });
  }

  for (const op of ops) {
    if (typeof op !== "object" || op === null) throw new Error("each op must be an object");
    if ("id" in op) {
      const target = byPid.get(String(op.id));
      if (!target) throw new Error(`paragraph ${op.id} not found (run surgical prep first)`);
      if (target.para.has_field) {
        throw new Error(`${target.para.pid} contains an auto field (slide number / date) and cannot be edited`);
      }
      claim(target.para.pid, target.number, target.para.line_ranges, target.para.text, String(op.text ?? ""));
      continue;
    }
    if ("find" in op) {
      if (!("slide" in op) || !("replace" in op)) {
        throw new Error(`find op requires slide and replace: ${JSON.stringify(op)}`);
      }
      const number = Number(op.slide);
      if (!Number.isInteger(number) || number < 1) throw new Error(`slide must be a positive integer: ${JSON.stringify(op)}`);
      const slide = slidesByNumber.get(number);
      if (!slide) throw new Error(`slide ${number} not found`);
      const needle = String(op.find);
      const replacement = String(op.replace);
      if (needle === replacement) throw new Error(`find and replace are identical on slide ${number}`);
      const hits = slide.paragraphs.filter((p) => p.text.includes(needle) && !p.has_field);
      if (hits.length === 0) throw new Error(`no match for "${needle}" on slide ${number}`);
      for (const para of hits) {
        claim(para.pid, number, para.line_ranges, para.text, para.text.replaceAll(needle, replacement));
      }
      continue;
    }
    throw new Error(`unknown op format (expected id or find): ${JSON.stringify(op)}`);
  }
  return resolved;
}

export function prepPptx(input, options = {}) {
  const file = resolve(input);
  ensurePptx(file);
  const archive = new PptxArchive(file);
  const counts = census(archive);
  const addins = addinMarkers(archive);
  let slides = readSlides(archive);
  if (options.slide !== undefined && options.slide !== null) {
    slides = slides.filter((s) => s.number === options.slide);
    if (!slides.length) throw new Error(`slide ${options.slide} not found`);
  }
  return {
    file,
    census: counts,
    addins,
    slides: slides.map((slide) => ({
      number: slide.number,
      part: slide.part,
      paragraphs: slide.paragraphs.map((p) => ({
        id: p.pid,
        shape: p.shape,
        text: p.text,
        in_table: p.in_table,
        has_field: p.has_field,
        lines: p.lines,
      })),
    })),
    parts: [...archive.files.keys()].sort(),
  };
}

export function editPptx(input, opsFile, options = {}) {
  const file = resolve(input);
  ensurePptx(file);
  if (!existsSync(opsFile)) throw new Error(`ops file not found: ${opsFile}`);
  const ops = loadOps(opsFile);

  const lockPath = acquireEditLock(file);
  try {
    const sourceStat = statSync(file);
    const sourceBytes = readFileSync(file);
    const archive = new PptxArchive(file);
    const slidesList = readSlides(archive);
    const slidesByNumber = new Map(slidesList.map((s) => [s.number, s]));
    const resolved = resolveOps(ops, slidesByNumber);

    if (resolved.size === 0) {
      return { dryRun: Boolean(options.dryRun), changes: [], output: null, backup: null, skipped: true };
    }

    const pendingBySlide = new Map();
    for (const [pid, item] of resolved.entries()) {
      if (!pendingBySlide.has(item.number)) pendingBySlide.set(item.number, []);
      pendingBySlide.get(item.number).push({ pid, ...item });
    }

    const replacements = new Map();
    const changes = [];
    for (const [number, edits] of [...pendingBySlide.entries()].sort((a, b) => a[0] - b[0])) {
      const slide = slidesByNumber.get(number);
      let xml = slide.xml;
      for (const edit of [...edits].sort((a, b) => b.lineRanges[0][0] - a.lineRanges[0][0])) {
        xml = rewriteParagraph(xml, edit.lineRanges, edit.newText);
        changes.push({ id: edit.pid, slide: number, before: edit.oldText, after: edit.newText });
      }
      parseXmlStrict(xml, slide.part);
      replacements.set(slide.part, xml);
    }

    if (options.dryRun) {
      return { dryRun: true, changes, output: null, backup: null };
    }

    const output = resolve(options.output || file);
    const inPlace = output === file;
    const beforeCensus = census(archive);
    let backup = null;
    if (inPlace) {
      backup = join(dirname(file), `.${basename(file)}.before.pptx`);
      copyFileSync(file, backup);
      try { chmodSync(backup, 0o600); } catch { /* Windows */ }
    }

    const tmpOut = join(dirname(output), `.tmp-${randomBytes(8).toString("hex")}.pptx`);
    try {
      const repacked = repackZip(sourceBytes, replacements);
      writeFileSync(tmpOut, repacked);

      // Pre-write self-checks on temp file
      const afterArchive = new PptxArchive(tmpOut);
      const afterCensus = census(afterArchive);
      const lost = droppedParts(beforeCensus, afterCensus);
      if (Object.keys(lost).length > 0) {
        throw new Error(`self-check failed: dropped parts ${JSON.stringify(lost)}; aborted`);
      }
      if ((beforeCensus["ppt/slides/"] || 0) !== (afterCensus["ppt/slides/"] || 0)) {
        throw new Error("self-check failed: slide count changed; aborted");
      }
      const freshSlides = readSlides(afterArchive);
      const freshMap = new Map();
      for (const s of freshSlides) for (const p of s.paragraphs) freshMap.set(p.pid, p.text);
      const mismatches = [];
      for (const [pid, item] of resolved.entries()) {
        if (freshMap.get(pid) !== item.newText) {
          mismatches.push(`${pid}: expected ${JSON.stringify(item.newText)}, got ${JSON.stringify(freshMap.get(pid))}`);
        }
      }
      if (mismatches.length > 0) {
        throw new Error(`self-check failed: written text mismatch:\n  ${mismatches.join("\n  ")}`);
      }

      // Concurrency guard: verify source did not change during edit
      const curStat = statSync(file);
      if (curStat.mtimeMs !== sourceStat.mtimeMs || curStat.size !== sourceStat.size) {
        throw new Error("source PPTX was modified externally during edit; aborted without overwriting");
      }

      try {
        if (existsSync(output)) chmodSync(tmpOut, statSync(output).mode);
        else chmodSync(tmpOut, 0o644);
      } catch { /* Windows */ }
      renameSync(tmpOut, output);
    } finally {
      if (existsSync(tmpOut)) {
        try { unlinkSync(tmpOut); } catch { /* ignore */ }
      }
    }

    let manifestPath = null;
    if (options.mergeCandidate && !inPlace) {
      manifestPath = `${output}.verify.json`;
      const operations = [...resolved.entries()].map(([pid, item]) => ({
        id: pid,
        part: slidesByNumber.get(item.number).part,
        text: item.newText,
      }));
      const manifestPayload = {
        version: 1,
        source: { path: file, sha256: sha256File(file) },
        output: { path: output, sha256: sha256File(output) },
        operations,
      };
      writeFileSync(manifestPath, `${JSON.stringify(manifestPayload, null, 2)}\n`, "utf8");
    }

    return { dryRun: false, changes, output, backup, manifest: manifestPath, census: beforeCensus };
  } finally {
    releaseEditLock(lockPath);
  }
}

export function verifyManifest(beforePath, afterPath, manifestPath) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return [`failed to read verify manifest: ${err.message}`];
  }
  if (manifest?.version !== 1 || !Array.isArray(manifest.operations) || manifest.operations.length === 0) {
    return ["invalid verify manifest version or operations"];
  }
  if (manifest.source?.sha256 !== sha256File(beforePath)) return ["source SHA-256 mismatch"];
  if (manifest.output?.sha256 !== sha256File(afterPath)) return ["output SHA-256 mismatch"];

  const beforeArchive = new PptxArchive(beforePath);
  const afterArchive = new PptxArchive(afterPath);
  const slides = readSlides(beforeArchive);
  const byPart = new Map(slides.map((s) => [s.part, s]));
  const grouped = new Map();
  const seen = new Set();

  try {
    for (const op of manifest.operations) {
      if (!op || typeof op.id !== "string" || typeof op.text !== "string") {
        throw new Error("invalid manifest operation");
      }
      if (seen.has(op.id)) throw new Error(`duplicate operation for ${op.id}`);
      seen.add(op.id);
      const matches = [];
      for (const slide of slides) {
        for (const para of slide.paragraphs) if (para.pid === op.id) matches.push({ slide, para });
      }
      if (matches.length !== 1) throw new Error(`paragraph ${op.id} not unique in source`);
      const { slide, para } = matches[0];
      if (op.part !== slide.part) throw new Error(`part mismatch for ${op.id}`);
      if (!grouped.has(slide.part)) grouped.set(slide.part, []);
      grouped.get(slide.part).push({ para, text: op.text });
    }
  } catch (err) {
    return [`manifest replay failed: ${err.message}`];
  }

  const expected = new Map();
  for (const [part, items] of grouped.entries()) {
    let xml = byPart.get(part).xml;
    for (const item of [...items].sort((a, b) => b.para.line_ranges[0][0] - a.para.line_ranges[0][0])) {
      xml = rewriteParagraph(xml, item.para.line_ranges, item.text);
    }
    expected.set(part, Buffer.from(xml, "utf8"));
  }

  const problems = [];
  const beforeNames = [...beforeArchive.files.keys()].sort();
  const afterNames = [...afterArchive.files.keys()].sort();
  if (beforeNames.join("\n") !== afterNames.join("\n")) problems.push("package part set changed");
  for (const name of beforeNames) {
    if (!afterArchive.has(name)) continue;
    const wanted = expected.get(name) || Buffer.from(beforeArchive.raw(name));
    const actual = Buffer.from(afterArchive.raw(name));
    if (!wanted.equals(actual)) problems.push(`unauthorized change: ${name}`);
  }
  return problems;
}

export function verifyPptx(beforePath, afterPath, options = {}) {
  if (options.self || (!beforePath && afterPath)) {
    const target = resolve(options.self || afterPath);
    ensurePptx(target);
    const check = selfCheckPptx(target);
    if (!check.ok) throw new Error(check.problems.join("; "));
    return check;
  }

  const before = resolve(beforePath);
  const after = resolve(afterPath);
  ensurePptx(before);
  ensurePptx(after);

  const self = selfCheckPptx(after);
  if (!self.ok) throw new Error(`self-check failed: ${self.problems.join("; ")}`);

  if (options.manifest) {
    const exactProblems = verifyManifest(before, after, resolve(options.manifest));
    if (exactProblems.length) throw new Error(`manifest verification failed: ${exactProblems.join("; ")}`);
    return { before, after, manifestVerified: true, addins: self.addins, census: self.census };
  }

  const beforeArchive = new PptxArchive(before);
  const afterArchive = new PptxArchive(after);
  const beforeCounts = census(beforeArchive);
  const afterCounts = census(afterArchive);
  const lost = droppedParts(beforeCounts, afterCounts);
  if (Object.keys(lost).length > 0) throw new Error(`dropped parts: ${JSON.stringify(lost)}`);
  if ((beforeCounts["ppt/slides/"] || 0) !== (afterCounts["ppt/slides/"] || 0)) {
    throw new Error(`slide count changed: ${beforeCounts["ppt/slides/"]} -> ${afterCounts["ppt/slides/"]}`);
  }

  const beforeNames = [...beforeArchive.files.keys()].sort();
  const afterNames = [...afterArchive.files.keys()].sort();
  if (beforeNames.join("\n") !== afterNames.join("\n")) {
    throw new Error("part list changed");
  }

  const slidesBefore = readSlides(beforeArchive);
  const slidesAfter = readSlides(afterArchive);
  const textBefore = new Map(slidesBefore.map((s) => [s.number, s.paragraphs.map((p) => p.text)]));
  const changedSlides = [];
  for (const s of slidesAfter) {
    const prev = textBefore.get(s.number) || [];
    const cur = s.paragraphs.map((p) => p.text);
    if (prev.length !== cur.length || prev.some((v, idx) => v !== cur[idx])) changedSlides.push(s.number);
  }
  const changedSlideParts = new Set(slidesAfter.filter((s) => changedSlides.includes(s.number)).map((s) => s.part));

  const changed = [];
  const divergedUntouched = [];
  for (const name of beforeNames) {
    if (name.endsWith("/")) continue;
    const a = Buffer.from(beforeArchive.raw(name));
    const b = Buffer.from(afterArchive.raw(name));
    if (!a.equals(b)) {
      changed.push(name);
      if (!changedSlideParts.has(name)) divergedUntouched.push(name);
    }
  }
  if (divergedUntouched.length > 0) {
    throw new Error(`untouched parts were modified: ${divergedUntouched.slice(0, 5).join(", ")}`);
  }

  return {
    before,
    after,
    changed,
    changedSlides,
    untouchedSlides: slidesAfter.length - changedSlides.length,
    partCount: beforeNames.length,
    addins: self.addins,
    invalidXml: [],
  };
}

export function listArchiveParts(input) {
  const archive = new PptxArchive(resolve(input));
  return [...archive.files.keys()].sort();
}
