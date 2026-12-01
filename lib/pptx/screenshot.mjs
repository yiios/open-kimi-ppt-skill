import { randomUUID } from "node:crypto";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { contentTypes, createLocalEotFontHandler } from "../editor-server.js";
import { ChromiumNotFoundError, launchBrowser, openPage } from "./cdp.mjs";
import { convertPptx } from "./converter.mjs";

export { ChromiumNotFoundError };

const IMAGE_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".gif", "image/gif"],
  [".svg", "image/svg+xml"],
  [".webp", "image/webp"],
]);
const FONT_EXTENSIONS = new Set([".ttf", ".otf", ".woff", ".woff2"]);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_EMBEDDED_MEDIA_BYTES = 200 * 1024 * 1024;

function packageRoot() {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function resolveEditorDirectory() {
  const root = packageRoot();
  const candidates = [
    process.env.OPEN_KIMI_PPT_EDITOR,
    join(root, "editor"),
    join(root, "skills", "open-kimi-ppt", "editor"),
  ].filter(Boolean);

  for (const candidate of candidates) {
    const dir = resolve(candidate);
    if (existsSync(join(dir, "index.html"))) return dir;
  }
  throw new Error(
    "Local neo-ppt editor not found. Re-run `npx open-kimi-ppt-skill install` or set OPEN_KIMI_PPT_EDITOR.",
  );
}

function stripPptdSuffix(name) {
  return String(name || "").replace(/(?:\.kanva)?\.pptd$/i, "");
}

function collectFilesRecursive(dir, results = []) {
  const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (entry.name === ".DS_Store" || entry.name === "node_modules" || entry.name.startsWith(".qa-")) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, results);
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

export function findManifest(input) {
  const target = resolve(input);
  if (!existsSync(target)) {
    throw new Error(`Input not found: ${target}`);
  }
  const st = statSync(target);
  if (st.isFile()) {
    if (!target.toLowerCase().endsWith(".pptd")) {
      throw new Error(`Input must be a .pptd/.kanva.pptd manifest, PPTD directory, or .pptx file: ${target}`);
    }
    return target;
  }
  if (!st.isDirectory()) {
    throw new Error(`Unsupported input path: ${target}`);
  }

  const topLevel = readdirSync(target)
    .filter((name) => name.toLowerCase().endsWith(".pptd"))
    .sort()
    .map((name) => join(target, name));
  if (topLevel.length === 1) return topLevel[0];
  if (topLevel.length > 1) {
    throw new Error(`Multiple .pptd manifests found in ${target}:\n  ${topLevel.join("\n  ")}`);
  }

  const recursive = collectFilesRecursive(target).filter((p) => p.toLowerCase().endsWith(".pptd"));
  if (recursive.length === 0) {
    throw new Error(`No .pptd manifest found under: ${target}`);
  }
  if (recursive.length > 1) {
    throw new Error(
      `Multiple .pptd manifests found; pass one manifest explicitly:\n  ${recursive.slice(0, 20).join("\n  ")}`,
    );
  }
  return recursive[0];
}

function safeProjectPath(rootDir, relativePath) {
  if (typeof relativePath !== "string" || !relativePath.trim()) {
    throw new Error("Page path must be a non-empty string");
  }
  const resolvedRoot = resolve(rootDir);
  const candidate = resolve(resolvedRoot, relativePath);
  const rel = relative(resolvedRoot, candidate);
  if (!rel || rel.startsWith("..") || rel.includes(`..${sep}`)) {
    throw new Error(`Project path escapes the PPTD directory: ${relativePath}`);
  }
  return candidate;
}

function buildProjectAssetMaps(rootDir) {
  const imageMap = Object.create(null);
  const fontMap = Object.create(null);
  const files = collectFilesRecursive(rootDir);
  let totalImageBytes = 0;

  for (const fullPath of files) {
    const ext = extname(fullPath).toLowerCase();
    const rel = relative(rootDir, fullPath).split(sep).join("/");
    if (IMAGE_MIME.has(ext)) {
      const size = statSync(fullPath).size;
      if (size > MAX_IMAGE_BYTES) continue;
      if (totalImageBytes + size > MAX_EMBEDDED_MEDIA_BYTES) {
        throw new Error("Local image payload exceeds 200 MiB; reduce media size or use remote URLs");
      }
      const b64 = readFileSync(fullPath).toString("base64");
      imageMap[rel] = `data:${IMAGE_MIME.get(ext)};base64,${b64}`;
      totalImageBytes += size;
    } else if (FONT_EXTENSIONS.has(ext)) {
      const encoded = rel.split("/").map(encodeURIComponent).join("/");
      fontMap[rel] = `./deck-files/${encoded}`;
    }
  }
  return { imageMap, fontMap };
}

function buildPayload(manifestPath) {
  const manifestText = readFileSync(manifestPath, "utf8");
  let manifestData;
  try {
    manifestData = YAML.parse(manifestText);
  } catch (err) {
    throw new Error(`Invalid YAML in ${manifestPath}: ${err.message}`);
  }
  if (!manifestData || typeof manifestData !== "object" || Array.isArray(manifestData)) {
    throw new Error(`Expected a YAML mapping in ${manifestPath}`);
  }
  if (manifestData.version !== "v2") {
    throw new Error(`PPTD version must be "v2" in ${manifestPath}`);
  }
  const pagePaths = manifestData.pages;
  if (!Array.isArray(pagePaths) || pagePaths.length === 0) {
    throw new Error(`PPTD manifest must contain a non-empty pages list: ${manifestPath}`);
  }

  const rootDir = dirname(resolve(manifestPath));
  const pages = [];
  for (const entry of pagePaths) {
    const pageFile = safeProjectPath(rootDir, String(entry));
    if (!existsSync(pageFile)) {
      throw new Error(`Missing page file: ${entry}`);
    }
    const pageText = readFileSync(pageFile, "utf8");
    pages.push({ path: String(entry), content: pageText });
  }

  const { imageMap, fontMap } = buildProjectAssetMaps(rootDir);
  const customFonts = Array.isArray(manifestData.customFonts)
    ? manifestData.customFonts
        .filter((f) => f && typeof f === "object" && f.family && f.src)
        .map((f) => ({ family: String(f.family), src: String(f.src) }))
    : [];

  const title = String(manifestData.title || stripPptdSuffix(basename(manifestPath)));
  return {
    rootDir,
    payload: {
      id: `local-export-${randomUUID().replaceAll("-", "")}`,
      title,
      manifestPath: basename(manifestPath),
      manifestContent: manifestText,
      customFonts,
      pages,
      imageMap,
      fontMap,
    },
  };
}

export function parsePageSelection(spec, totalPages) {
  if (!Number.isInteger(totalPages) || totalPages <= 0) {
    throw new Error(`Deck has no pages (totalPages=${totalPages})`);
  }
  if (spec === undefined || spec === null || spec === "" || spec === "all") {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }

  const tokens = Array.isArray(spec)
    ? spec.flatMap((item) => String(item).split(","))
    : String(spec).split(",");

  const selected = new Set();
  for (const rawToken of tokens) {
    const token = rawToken.trim();
    if (!token) continue;
    if (token.toLowerCase() === "all") {
      return Array.from({ length: totalPages }, (_, i) => i + 1);
    }
    const rangeMatch = token.match(/^(\d+)\s*-\s*(\d+)$/);
    if (rangeMatch) {
      const start = Number.parseInt(rangeMatch[1], 10);
      const end = Number.parseInt(rangeMatch[2], 10);
      if (start < 1 || end < start || end > totalPages) {
        throw new Error(`Page range out of bounds: "${token}" (deck has ${totalPages} pages)`);
      }
      for (let p = start; p <= end; p += 1) selected.add(p);
      continue;
    }
    if (/^\d+$/.test(token)) {
      const pageNum = Number.parseInt(token, 10);
      if (pageNum < 1 || pageNum > totalPages) {
        throw new Error(`Page index out of bounds: ${pageNum} (deck has ${totalPages} pages)`);
      }
      selected.add(pageNum);
      continue;
    }
    throw new Error(`Invalid page specification: "${token}"`);
  }

  if (selected.size === 0) {
    throw new Error(`Page specification resolved to 0 pages: "${spec}"`);
  }
  return [...selected].sort((a, b) => a - b);
}

function findReferenceImage(comparePath, pageIndex, preferredExt, singlePageMode) {
  const st = statSync(comparePath);
  if (st.isFile()) {
    return singlePageMode || pageIndex === 1 ? comparePath : null;
  }

  const dirs = [];
  const pagesSubdir = join(comparePath, "pages");
  if (existsSync(pagesSubdir) && statSync(pagesSubdir).isDirectory()) {
    dirs.push(pagesSubdir);
  }
  dirs.push(comparePath);

  const exts = [...new Set([preferredExt, "png", "jpg", "jpeg", "webp"])];
  const padded2 = String(pageIndex).padStart(2, "0");
  const stems = [
    `page-${pageIndex}`,
    `page-${padded2}`,
    `page_${pageIndex}`,
    `page_${padded2}`,
    `slide-${pageIndex}`,
    `slide-${padded2}`,
    `slide_${pageIndex}`,
    `slide_${padded2}`,
    `${pageIndex}`,
    `${padded2}`,
  ];

  for (const dir of dirs) {
    for (const stem of stems) {
      for (const ext of exts) {
        const candidate = join(dir, `${stem}.${ext}`);
        if (existsSync(candidate) && statSync(candidate).isFile()) {
          return candidate;
        }
      }
    }
  }
  return null;
}

function createSessionServer({ editorDirectory, payload, projectDir, refFiles = new Map() }) {
  const root = resolve(editorDirectory);
  const rootPrefix = `${root}${sep}`;
  const deckRoot = resolve(projectDir);
  const deckPrefix = `${deckRoot}${sep}`;
  const payloadBytes = Buffer.from(JSON.stringify(payload), "utf8");
  const uploads = new Map();
  const handleLocalEotFont = createLocalEotFontHandler({ deckDir: deckRoot });

  const sendText = (res, status, msg) => {
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(msg);
  };

  const serveFile = (req, res, filePath) => {
    let st;
    try {
      st = statSync(filePath);
    } catch {
      sendText(res, 404, "Not Found");
      return;
    }
    if (!st.isFile()) {
      sendText(res, 404, "Not Found");
      return;
    }
    const ext = extname(filePath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": contentTypes.get(ext) ?? "application/octet-stream",
      "Content-Length": st.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = createReadStream(filePath);
    stream.on("error", () => res.destroy());
    stream.pipe(res);
  };

  const server = createServer((req, res) => {
    let parsedUrl;
    try {
      parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      sendText(res, 400, "Bad Request");
      return;
    }

    let pathname;
    try {
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      sendText(res, 400, "Bad Request");
      return;
    }

    if (pathname === "/__local-eot-font") {
      handleLocalEotFont(req, res, parsedUrl).catch((err) => {
        if (!res.headersSent) sendText(res, 500, err?.message || "Internal Server Error");
      });
      return;
    }

    if (req.method === "POST" && pathname === "/upload") {
      const key = parsedUrl.searchParams.get("key") || "default";
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        const buffer = Buffer.concat(chunks);
        uploads.set(key, {
          buffer,
          contentType: req.headers["content-type"] || "application/octet-stream",
        });
        const body = JSON.stringify({ ok: true, key, bytes: buffer.length });
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(body);
      });
      req.on("error", () => {
        if (!res.headersSent) sendText(res, 500, "Upload Read Error");
      });
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed");
      return;
    }

    if (pathname === "/payload.json") {
      res.writeHead(200, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": payloadBytes.length,
        "Cache-Control": "no-store",
      });
      if (req.method === "HEAD") res.end();
      else res.end(payloadBytes);
      return;
    }

    if (pathname.startsWith("/ref/")) {
      const refKey = pathname.slice("/ref/".length);
      const refFile = refFiles.get(refKey);
      if (!refFile) {
        sendText(res, 404, "Reference Not Found");
        return;
      }
      serveFile(req, res, refFile);
      return;
    }

    if (pathname.startsWith("/deck-files/")) {
      const rel = pathname.slice("/deck-files/".length);
      const filePath = resolve(deckRoot, rel);
      if (filePath !== deckRoot && !filePath.startsWith(deckPrefix)) {
        sendText(res, 403, "Forbidden");
        return;
      }
      serveFile(req, res, filePath);
      return;
    }

    if (pathname.endsWith("/")) pathname += "index.html";
    const filePath = resolve(root, `.${pathname}`);
    if (filePath !== root && !filePath.startsWith(rootPrefix)) {
      sendText(res, 403, "Forbidden");
      return;
    }
    serveFile(req, res, filePath);
  });

  return new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolvePromise({
        server,
        port,
        url: `http://127.0.0.1:${port}`,
        uploads,
        close() {
          return new Promise((done) => {
            try {
              server.close(() => done());
              if (typeof server.closeAllConnections === "function") {
                server.closeAllConnections();
              }
            } catch {
              done();
            }
          });
        },
      });
    });
  });
}

async function withLoadedEditorPage({ payload, rootDir, refFiles, timeoutMs = 120000 }, callback) {
  const editorDirectory = resolveEditorDirectory();
  const session = await createSessionServer({
    editorDirectory,
    payload,
    projectDir: rootDir,
    refFiles,
  });
  let browser = null;
  let page = null;

  try {
    browser = await launchBrowser({ timeoutMs: Math.min(30000, timeoutMs) });
    page = await openPage(browser, `${session.url}/?ndExport=1`, {
      viewportWidth: 1280,
      viewportHeight: 720,
    });

    const status = await page.waitForFunction(
      `(() => {
        const s = document.documentElement.dataset.deckStatus;
        if (s === "error") return "error";
        if (s === "ready" && window.__NEODECK_EXPORT__ && window.__NEODECK_EXPORT__.isReady()) return "ready";
        return null;
      })()`,
      { timeoutMs, pollMs: 120 },
    );

    if (status === "error") {
      const hostErr = await page.evaluate(`window.exportHostError || "Unknown export host error"`);
      throw new Error(`Local editor failed to load deck: ${hostErr}`);
    }

    return await callback({ page, session });
  } finally {
    if (page) await page.close().catch(() => {});
    if (browser) await browser.close().catch(() => {});
    await session.close().catch(() => {});
  }
}

function isDangerousRmTarget(dirPath) {
  const resolved = resolve(dirPath);
  const home = resolve(homedir());
  return resolved === sep || resolved === home || resolved === dirname(resolved);
}

/**
 * Render PPTD / .kanva.pptd / .pptx slides to page images + optional overview.jpg + optional pixel diff
 * purely in Node.js via bundled local editor + headless Chromium CDP.
 */
export async function screenshotDeck(input, options = {}) {
  if (!input) throw new Error("screenshotDeck requires an input path");
  const resolvedInput = resolve(input);
  if (!existsSync(resolvedInput)) {
    throw new Error(`Input not found: ${resolvedInput}`);
  }

  const rawFormat = String(options.format ?? "png").toLowerCase();
  if (!["png", "jpg", "jpeg"].includes(rawFormat)) {
    throw new Error(`Unsupported format "${options.format}" (expected "png" or "jpg")`);
  }
  const ext = rawFormat === "png" ? "png" : "jpg";
  const snapFormat = rawFormat === "png" ? "png" : "jpeg";

  const scale = Number(options.scale ?? 2);
  if (!Number.isFinite(scale) || scale <= 0 || scale > 8) {
    throw new Error(`Invalid scale: ${options.scale}`);
  }
  const overviewEnabled = options.overview !== false;
  const threshold = Number(options.threshold ?? 0.02);
  const force = Boolean(options.force);

  let tempPptdDir = null;
  let manifestPath;
  let defaultOutputBaseDir;

  try {
    if (statSync(resolvedInput).isFile() && resolvedInput.toLowerCase().endsWith(".pptx")) {
      tempPptdDir = mkdtempSync(join(tmpdir(), "neodeck-pptx-render-"));
      convertPptx(resolvedInput, { output: tempPptdDir });
      manifestPath = findManifest(tempPptdDir);
      defaultOutputBaseDir = dirname(resolvedInput);
    } else {
      manifestPath = findManifest(resolvedInput);
      defaultOutputBaseDir = dirname(manifestPath);
    }

    const outputDir = resolve(options.output || join(defaultOutputBaseDir, ".qa-images"));
    if (existsSync(outputDir)) {
      const outStat = statSync(outputDir);
      if (!outStat.isDirectory()) {
        throw new Error(`Output path exists and is not a directory: ${outputDir}`);
      }
      if (readdirSync(outputDir).length > 0 && !force) {
        throw new Error(`Output directory already exists (pass --force to replace it): ${outputDir}`);
      }
    }

    const { rootDir, payload } = buildPayload(manifestPath);
    const totalPages = payload.pages.length;
    const selectedPages = parsePageSelection(options.pages, totalPages);

    const refFiles = new Map();
    let compareMap = null;
    let comparePath = null;
    let diffDir = null;
    const refPathByPage = new Map();

    if (options.compare) {
      comparePath = resolve(options.compare);
      if (!existsSync(comparePath)) {
        throw new Error(`Compare reference path not found: ${comparePath}`);
      }
      diffDir = resolve(options.diffOut || join(outputDir, "diff"));
      compareMap = Object.create(null);
      for (const pageNum of selectedPages) {
        const hit = findReferenceImage(comparePath, pageNum, ext, selectedPages.length === 1);
        if (hit) {
          refFiles.set(String(pageNum), hit);
          refPathByPage.set(pageNum, hit);
          compareMap[String(pageNum)] = `./ref/${pageNum}`;
        }
      }
    }

    const renderOpts = {
      pageIndices: selectedPages,
      format: snapFormat,
      scale,
      overview: overviewEnabled,
      compareMap,
      threshold,
      uploadBaseUrl: "./upload",
    };

    const { renderResult, uploads } = await withLoadedEditorPage(
      { payload, rootDir, refFiles, timeoutMs: Number(options.timeoutMs ?? 180000) },
      async ({ page, session }) => {
        const res = await page.evaluate(
          `window.__NEODECK_EXPORT__.renderAndUploadPages(${JSON.stringify(renderOpts)})`,
          { awaitPromise: true, returnByValue: true, timeoutMs: Number(options.timeoutMs ?? 300000) },
        );
        return { renderResult: res, uploads: session.uploads };
      },
    );

    if (existsSync(outputDir) && force && !isDangerousRmTarget(outputDir)) {
      rmSync(outputDir, { recursive: true, force: true });
    }
    const pagesDir = join(outputDir, "pages");
    mkdirSync(pagesDir, { recursive: true });

    const images = [];
    for (const pageNum of selectedPages) {
      const uploaded = uploads.get(`page-${pageNum}`);
      if (!uploaded?.buffer?.length) {
        throw new Error(`Rendered image missing for page ${pageNum}`);
      }
      const filename = `page-${pageNum}.${ext}`;
      const filePath = join(pagesDir, filename);
      writeFileSync(filePath, uploaded.buffer);
      const manifestEntry = payload.pages[pageNum - 1];
      images.push({
        index: pageNum,
        image: `pages/${filename}`,
        path: filePath,
        page: manifestEntry?.path ?? null,
        bytes: uploaded.buffer.length,
      });
    }

    let overviewPath = null;
    if (overviewEnabled) {
      const ovUploaded = uploads.get("overview");
      if (!ovUploaded?.buffer?.length) {
        throw new Error("Overview image was not uploaded by browser renderer");
      }
      overviewPath = join(outputDir, "overview.jpg");
      writeFileSync(overviewPath, ovUploaded.buffer);
    }

    const diffs = [];
    if (comparePath) {
      mkdirSync(diffDir, { recursive: true });
      const diffByIndex = new Map((renderResult?.diffs || []).map((d) => [d.index, d]));
      for (const imgInfo of images) {
        const pageNum = imgInfo.index;
        const refFile = refPathByPage.get(pageNum) || null;
        const diffStats = diffByIndex.get(pageNum);
        if (!refFile || !diffStats) {
          diffs.push({
            index: pageNum,
            page: imgInfo.page,
            actual: imgInfo.path,
            reference: refFile,
            diff: null,
            mismatchRatio: null,
            diffPixels: null,
            totalPixels: null,
            width: null,
            height: null,
            exceeded: true,
            missingReference: true,
          });
          continue;
        }
        const diffUpload = uploads.get(`diff-${pageNum}`);
        let diffFile = null;
        if (diffUpload?.buffer?.length) {
          diffFile = join(diffDir, `page-${pageNum}.png`);
          writeFileSync(diffFile, diffUpload.buffer);
        }
        diffs.push({
          index: pageNum,
          page: imgInfo.page,
          actual: imgInfo.path,
          reference: refFile,
          diff: diffFile,
          mismatchRatio: diffStats.mismatchRatio,
          diffPixels: diffStats.diffPixels,
          totalPixels: diffStats.totalPixels,
          width: diffStats.width,
          height: diffStats.height,
          exceeded: Boolean(diffStats.exceeded),
        });
      }
    }

    return {
      pages: images.length,
      totalPages,
      overview: overviewPath,
      output: outputDir,
      format: ext,
      scale,
      images,
      diffs,
      exporter: "node-local-editor",
    };
  } finally {
    if (tempPptdDir) {
      try {
        rmSync(tempPptdDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/**
 * Export a PPTD deck to PPTX via the bundled local offline neo-ppt browser renderer
 * (supports ECharts heatmap/sankey/treemap/sunburst + KaTeX LaTeX formulas without Downloads polling).
 */
export async function exportPptxViaBrowser(manifestPathInput, outputPath, options = {}) {
  const manifestPath = findManifest(manifestPathInput);
  const resolvedOutput = resolve(
    outputPath || join(dirname(manifestPath), `${stripPptdSuffix(basename(manifestPath))}.pptx`),
  );
  if (options.force === false && existsSync(resolvedOutput)) {
    throw new Error(`Output already exists (pass --force): ${resolvedOutput}`);
  }

  const transition = options.transition === "none" ? "none" : (options.transition ?? "fade");
  const embedFonts = options.embedFonts !== false;

  const { rootDir, payload } = buildPayload(manifestPath);

  const exportOpts = {
    transition,
    embedFonts,
    uploadUrl: "./upload?key=pptx",
  };

  const { uploads } = await withLoadedEditorPage(
    { payload, rootDir, timeoutMs: Number(options.timeoutMs ?? 180000) },
    async ({ page, session }) => {
      await page.evaluate(
        `window.__NEODECK_EXPORT__.exportAndUploadPptx(${JSON.stringify(exportOpts)})`,
        { awaitPromise: true, returnByValue: true, timeoutMs: Number(options.timeoutMs ?? 300000) },
      );
      return { uploads: session.uploads };
    },
  );

  const uploaded = uploads.get("pptx");
  if (!uploaded?.buffer?.length) {
    throw new Error("Browser PPTX export produced an empty buffer");
  }
  if (uploaded.buffer.length < 4 || uploaded.buffer[0] !== 0x50 || uploaded.buffer[1] !== 0x4b) {
    throw new Error("Browser PPTX export did not return a valid ZIP/PPTX archive");
  }

  mkdirSync(dirname(resolvedOutput), { recursive: true });
  writeFileSync(resolvedOutput, uploaded.buffer);

  return {
    output: resolvedOutput,
    transition,
    embedFonts,
    slides: payload.pages.length,
    bytes: uploaded.buffer.length,
    exporter: "node-browser-editor",
  };
}
