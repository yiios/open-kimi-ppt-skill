/**
 * NeoDeck Local bridge — no iframe, no cloud.
 * Official neo-ppt talks to us via window.__NEODECK_CONNECT__ instead of Penpal parent.
 */
import {
  basename,
  dirname,
  extractPagePaths,
  joinDeckPath,
  normalizeRelativePath,
  titleFromManifest,
} from "./lib.js";

const state = {
  editor: null, // methods exposed by official editor (setPPTD, ...)
  exportEngine: null, // export helpers exposed by useMessage hook
  directoryHandle: null,
  fileIndex: new Map(),
  memoryFiles: new Map(),
  imageMap: Object.create(null), // path → data URL (export host / payload)
  fontMap: Object.create(null), // relative font path → URL / data URL
  loadedFonts: new Set(),
  manifestPath: "",
  manifestDirectory: "",
  manifestContent: "",
  deckTitle: "未打开文稿",
  saveQueue: Promise.resolve(),
  imageCache: new Map(),
  readOnly: false,
  ready: false,
  exportMode: false,
};

const $ = (sel) => document.querySelector(sel);
const exportMode =
  new URL(location.href).searchParams.get("ndExport") === "1" ||
  new URL(location.href).searchParams.get("export") === "1";
state.exportMode = exportMode;
if (exportMode) {
  document.documentElement.classList.add("nd-export-mode");
  document.documentElement.dataset.deckStatus = "booting";
}

function toast(msg, kind = "info") {
  const el = $("#nd-toast");
  if (!el) return;
  el.hidden = false;
  el.dataset.kind = kind;
  el.textContent = msg;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => {
    el.hidden = true;
  }, 3200);
}

function setStatus(text) {
  const el = $("#nd-status");
  if (el) el.textContent = text;
}

function setTitle(text) {
  state.deckTitle = text;
  const el = $("#nd-title");
  if (el) el.textContent = text;
}

async function indexDirectory(directoryHandle) {
  const index = new Map();
  async function walk(handle, prefix = "") {
    for await (const [name, entry] of handle.entries()) {
      if (name === ".DS_Store") continue;
      const path = prefix ? `${prefix}/${name}` : name;
      if (entry.kind === "directory") await walk(entry, path);
      else index.set(normalizeRelativePath(path), entry);
    }
  }
  await walk(directoryHandle);
  return index;
}

function indexFallbackFiles(fileList) {
  const index = new Map();
  const files = [...fileList];
  const firstPath = files[0]?.webkitRelativePath || files[0]?.name || "";
  const rootName = firstPath.includes("/") ? firstPath.split("/")[0] : "";
  for (const file of files) {
    let path = file.webkitRelativePath || file.name;
    if (rootName && path.startsWith(`${rootName}/`)) path = path.slice(rootName.length + 1);
    index.set(normalizeRelativePath(path), { kind: "file", getFile: async () => file });
  }
  return index;
}

async function textFromIndexed(path) {
  const key = normalizeRelativePath(path);
  if (state.memoryFiles.has(key)) return state.memoryFiles.get(key);
  const entry = state.fileIndex.get(key);
  if (!entry) throw new Error(`找不到文件：${path}`);
  return (await entry.getFile()).text();
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function lookupImageMap(path) {
  if (!path || !state.imageMap) return "";
  if (state.imageMap[path]) return state.imageMap[path];
  const keys = Object.keys(state.imageMap);
  const hit = keys.find(
    (key) => path.endsWith(`/${key}`) || key.endsWith(`/${path}`) || key === path || key.endsWith(`/${path.split("/").pop()}`),
  );
  return hit ? state.imageMap[hit] : "";
}

async function resolveImage(requestedPath) {
  if (requestedPath == null || requestedPath === "") return "";
  const raw = String(requestedPath);
  if (/^(?:data:image\/|https?:\/\/|blob:)/i.test(raw)) return raw;

  let path;
  try {
    path = normalizeRelativePath(raw.replace(/^file:\/\/+/, "").replace(/^\.\//, ""));
  } catch {
    path = raw.replace(/^file:\/\/+/, "").replace(/^\.\//, "").replaceAll("\\", "/");
  }

  const mapped = lookupImageMap(path);
  if (mapped) return mapped;

  const candidates = [];
  const add = (p) => {
    if (p && !candidates.includes(p)) candidates.push(p);
  };
  add(path);
  if (state.manifestDirectory) {
    try {
      add(joinDeckPath(state.manifestDirectory, path));
    } catch {
      /* ignore */
    }
  }
  // common media layouts
  const base = path.split("/").pop();
  if (base) {
    add(`media/${base}`);
    add(`assets/${base}`);
    add(`images/${base}`);
    if (state.manifestDirectory) {
      try {
        add(joinDeckPath(state.manifestDirectory, `media/${base}`));
      } catch {
        /* ignore */
      }
    }
  }

  // fuzzy: any indexed file ending with same relative suffix or basename
  for (const key of state.fileIndex.keys()) {
    if (key === path || key.endsWith("/" + path) || (base && key.endsWith("/" + base)) || key === base) {
      add(key);
    }
  }

  for (const c of candidates) {
    if (!state.fileIndex.has(c) && !state.memoryFiles.has(c)) continue;
    const cacheKey = c;
    if (!state.imageCache.has(cacheKey)) {
      try {
        if (state.fileIndex.has(c)) {
          const file = await state.fileIndex.get(c).getFile();
          state.imageCache.set(cacheKey, await fileToDataUrl(file));
        } else {
          // memory text shouldn't be image; skip
          continue;
        }
      } catch (e) {
        console.warn("[neodeck] image read failed", c, e);
        continue;
      }
    }
    const url = await state.imageCache.get(cacheKey);
    if (url) return url;
  }
  console.warn("[neodeck] image not found", requestedPath, "tried", candidates.slice(0, 8));
  return "";
}

async function getImages(payload = {}) {
  // Official contract: { chatId, filePath: string[] } -> string[] (data URLs / public URLs)
  let paths = payload?.filePath;
  if (paths == null) paths = [];
  if (!Array.isArray(paths)) paths = [paths];
  const out = [];
  for (const p of paths) {
    try {
      out.push(await resolveImage(p));
    } catch (e) {
      console.warn("[neodeck] getImages item failed", p, e);
      out.push("");
    }
  }
  return out;
}

async function writeIndexedFile(path, content) {
  if (state.readOnly || !state.directoryHandle) {
    state.memoryFiles.set(path, content);
    return;
  }
  const parts = path.split("/");
  let dir = state.directoryHandle;
  for (let i = 0; i < parts.length - 1; i++) {
    dir = await dir.getDirectoryHandle(parts[i], { create: true });
  }
  const handle = await dir.getFileHandle(parts[parts.length - 1], { create: true });
  const writable = await handle.createWritable();
  await writable.write(content);
  await writable.close();
  state.fileIndex.set(path, handle);
  state.memoryFiles.set(path, content);
}

async function onSave(payload) {
  const changes = payload?.changes || payload?.files || [];
  const list = Array.isArray(changes) ? changes : [];
  setStatus("正在保存…");
  try {
    for (const change of list) {
      if (!change?.path) continue;
      const path = normalizeRelativePath(change.path);
      if (!/\.(?:pptd|page)$/i.test(path)) continue;
      await writeIndexedFile(path, change.content ?? "");
    }
    setStatus(state.readOnly ? "只读 · 已存内存" : "已保存到本地");
  } catch (e) {
    setStatus("保存失败");
    toast(`保存失败：${e.message || e}`, "error");
    throw e;
  }
}

/** Called by patched official editor instead of Penpal connect */
window.__NEODECK_CONNECT__ = function neoDeckConnect(options) {
  const methods = options?.methods || {};
  state.editor = methods;
  state.ready = true;
  setStatus("编辑器就绪");
  // Force light chrome immediately (official default is system → OS dark FOUC).
  Promise.resolve(
    methods.setSlideConfig?.({ editable: true, locale: "zh-CN", theme: "light" }),
  ).catch((e) => console.warn("[neodeck] setSlideConfig", e));
  // host methods the editor will call via connection.promise
  const host = {
    close() {
      toast("本地模式无需关闭");
    },
    reenter() {},
    async toggleFullScreen(want) {
      try {
        const el = document.documentElement;
        const isFs = Boolean(document.fullscreenElement);
        if (want === true || (want !== false && !isFs)) {
          if (!isFs && el.requestFullscreen) await el.requestFullscreen();
        } else if (want === false || isFs) {
          if (isFs && document.exitFullscreen) await document.exitFullscreen();
        }
      } catch (e) {
        console.warn("[neodeck] fullscreen", e);
      }
      return Boolean(document.fullscreenElement);
    },
    showFeedback() {},
    sendPrompt() {
      toast("本地模式已禁用 AI", "warning");
    },
    showMessage(payload) {
      const message = typeof payload === "string" ? payload : payload?.message || payload?.content;
      if (message) toast(String(message));
    },
    hideMessage() {},
    onSave,
    getImages,
    setAnnotationMode() {},
    setAnnotationCurrentPage() {},
    upsertAnnotation() {},
    removeAnnotation() {},
    clearAnnotations() {},
  };

  if (state.exportMode) {
    loadExportPayload().catch((error) => {
      console.error("[neodeck] export payload failed", error);
      document.documentElement.dataset.deckStatus = "error";
      window.exportHostError = String(error?.stack || error);
      setStatus("导出载荷加载失败");
    });
  } else {
    // Auto-open demo if nothing loaded after a beat
    setTimeout(() => {
      if (!state.manifestPath) openDemo().catch((e) => console.error(e));
    }, 400);
  }

  return {
    promise: Promise.resolve(host),
    destroy() {
      state.editor = null;
      state.ready = false;
    },
  };
};

function stripPptdSuffix(name) {
  return String(name || "").replace(/(?:\.kanva)?\.pptd$/i, "");
}

function unquoteScalar(value) {
  const text = String(value || "").trim();
  if (text.startsWith('"')) {
    const match = text.match(/^"(?:\\.|[^"\\])*"/);
    if (match) {
      try {
        return JSON.parse(match[0]);
      } catch {
        return match[0].slice(1, -1);
      }
    }
  }
  if (text.startsWith("'")) {
    const end = text.indexOf("'", 1);
    if (end !== -1) return text.slice(1, end).replaceAll("''", "'");
  }
  return text.replace(/\s+#.*$/, "").trim();
}

function extractCustomFonts(manifestText) {
  const trimmed = String(manifestText || "").trim();
  if (!trimmed) return [];
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed);
      return Array.isArray(parsed.customFonts)
        ? parsed.customFonts.filter((f) => f && f.family && f.src)
        : [];
    } catch {
      return [];
    }
  }

  const lines = trimmed.replaceAll("\r\n", "\n").split("\n");
  const headerIdx = lines.findIndex((line) => /^(\s*)customFonts\s*:\s*(?:#.*)?$/.test(line));
  if (headerIdx === -1) return [];

  const headerIndent = lines[headerIdx].match(/^\s*/)[0].length;
  const fonts = [];
  let current = null;

  for (let i = headerIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith("#")) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= headerIndent && !/^\s*-/.test(line)) break;

    const itemMatch = line.match(/^\s*-\s*(.*)$/);
    if (itemMatch) {
      if (current && current.family && current.src) fonts.push(current);
      current = {};
      const rest = itemMatch[1].trim();
      if (rest.startsWith("{") && rest.endsWith("}")) {
        const inner = rest.slice(1, -1);
        const famM = inner.match(/family\s*:\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,}]+)/);
        const srcM = inner.match(/src\s*:\s*("(?:\\.|[^"\\])*"|'(?:''|[^'])*'|[^,}]+)/);
        if (famM) current.family = unquoteScalar(famM[1]);
        if (srcM) current.src = unquoteScalar(srcM[1]);
      } else {
        const kv = rest.match(/^([A-Za-z_][\w-]*)\s*:\s*(.+)$/);
        if (kv && (kv[1] === "family" || kv[1] === "src")) {
          current[kv[1]] = unquoteScalar(kv[2]);
        }
      }
      continue;
    }

    if (current) {
      const kv = line.trim().match(/^([A-Za-z_][\w-]*)\s*:\s*(.+)$/);
      if (kv && (kv[1] === "family" || kv[1] === "src")) {
        current[kv[1]] = unquoteScalar(kv[2]);
      }
    }
  }
  if (current && current.family && current.src) fonts.push(current);
  return fonts;
}

function isFontBinarySource(src) {
  const s = String(src || "").trim();
  return (
    /\.(?:ttf|otf|woff2?)(?:$|[?#])/i.test(s) ||
    /^data:(?:font\/|application\/(?:x-font-|font-|octet-stream))/i.test(s)
  );
}

function isGoogleFontsCssUrl(src) {
  try {
    const u = new URL(String(src || "").trim());
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.hostname === "fonts.googleapis.com" &&
      u.searchParams.has("family")
    );
  } catch {
    return false;
  }
}

function ensureDisplaySwap(url) {
  return /[?&]display=/i.test(url) ? url : `${url}${url.includes("?") ? "&" : "?"}display=swap`;
}

async function resolveFontUrl(src) {
  const raw = String(src || "").trim();
  if (!raw) return "";
  if (/^(?:data:|blob:)/i.test(raw)) return raw;
  if (/^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).href;
    } catch {
      return raw;
    }
  }
  let normalized;
  try {
    normalized = normalizeRelativePath(raw.replace(/^file:\/\/+/, "").replace(/^\.\//, ""));
  } catch {
    normalized = raw.replace(/^file:\/\/+/, "").replace(/^\.\//, "").replaceAll("\\", "/");
  }
  if (state.fontMap && state.fontMap[normalized]) return state.fontMap[normalized];
  const candidates = [normalized];
  if (state.manifestDirectory) {
    try {
      candidates.push(joinDeckPath(state.manifestDirectory, normalized));
    } catch {
      /* ignore */
    }
  }
  for (const c of candidates) {
    if (state.fontMap && state.fontMap[c]) return state.fontMap[c];
    if (state.fileIndex.has(c)) {
      try {
        const file = await state.fileIndex.get(c).getFile();
        return await fileToDataUrl(file);
      } catch (e) {
        console.warn("[neodeck] local font read failed", c, e);
      }
    }
  }
  return "";
}

async function readLocalFontBytes(src) {
  const raw = String(src || "").trim();
  if (!raw || /^(?:https?:\/\/|data:|blob:)/i.test(raw)) return null;
  let normalized;
  try {
    normalized = normalizeRelativePath(raw.replace(/^file:\/\/+/, "").replace(/^\.\//, ""));
  } catch {
    normalized = raw.replace(/^file:\/\/+/, "").replace(/^\.\//, "").replaceAll("\\", "/");
  }
  const candidates = [normalized];
  if (state.manifestDirectory) {
    try {
      candidates.push(joinDeckPath(state.manifestDirectory, normalized));
    } catch {
      /* ignore */
    }
  }
  for (const c of candidates) {
    if (state.fileIndex.has(c)) {
      try {
        const file = await state.fileIndex.get(c).getFile();
        return await file.arrayBuffer();
      } catch (e) {
        console.warn("[neodeck] local font bytes read failed", c, e);
      }
    }
  }
  return null;
}

window.__NEODECK_READ_LOCAL_FONT__ = readLocalFontBytes;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function loadGoogleFontStylesheet(family, src) {
  const parsed = new URL(src);
  const href = ensureDisplaySwap(parsed.href);
  const effectiveFamily =
    family || parsed.searchParams.get("family")?.split(":")[0]?.trim() || "";
  const cacheKey = `css::${effectiveFamily}::${href}`;
  if (state.loadedFonts.has(cacheKey)) return;

  try {
    let link = [...document.querySelectorAll('link[rel="stylesheet"]')].find(
      (el) => el.href === href || el.getAttribute("href") === href,
    );
    if (!link) {
      link = document.createElement("link");
      link.rel = "stylesheet";
      link.crossOrigin = "anonymous";
      link.href = href;
      link.dataset.neodeckCustomFont = effectiveFamily || "google";
      const loadPromise = new Promise((resolve, reject) => {
        link.addEventListener("load", () => resolve(), { once: true });
        link.addEventListener("error", () => reject(new Error(`stylesheet load failed: ${href}`)), {
          once: true,
        });
      });
      document.head.appendChild(link);
      await Promise.race([
        loadPromise,
        delay(8000).then(() => {
          throw new Error(`stylesheet load timeout: ${effectiveFamily || href}`);
        }),
      ]);
    }

    if (effectiveFamily && document.fonts?.load) {
      const escaped = effectiveFamily.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
      await Promise.race([
        Promise.allSettled([
          document.fonts.load(`400 16px "${escaped}"`),
          document.fonts.load(`700 16px "${escaped}"`),
        ]),
        delay(8000),
      ]);
    }
    state.loadedFonts.add(cacheKey);
  } catch (err) {
    console.warn(`[neodeck] Google Font "${effectiveFamily || href}" failed to load:`, err?.message || err);
  }
}

async function loadCustomFonts(manifestText, explicitFonts = null) {
  if (!document.fonts) return;
  const list = Array.isArray(explicitFonts) && explicitFonts.length
    ? explicitFonts
    : extractCustomFonts(manifestText);
  if (!list.length) return;

  const tasks = [];
  for (const entry of list) {
    const family = String(entry?.family || "").trim();
    const src = String(entry?.src || "").trim();
    if (!src) continue;

    if (isGoogleFontsCssUrl(src)) {
      tasks.push(loadGoogleFontStylesheet(family, src));
      continue;
    }

    if (!family || typeof FontFace !== "function" || !isFontBinarySource(src)) continue;

    tasks.push(
      (async () => {
        const resolvedUrl = await resolveFontUrl(src);
        if (!resolvedUrl) return;
        const cacheKey = `bin::${family}::${resolvedUrl}`;
        if (state.loadedFonts.has(cacheKey)) return;
        try {
          const safeUrl = resolvedUrl.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
          const face = new FontFace(family, `url("${safeUrl}")`);
          const loaded = await Promise.race([
            face.load(),
            delay(8000).then(() => {
              throw new Error(`font load timeout: ${family}`);
            }),
          ]);
          try {
            loaded._snapdomSrc = resolvedUrl;
          } catch {
            /* ignore */
          }
          document.fonts.add(loaded);
          state.loadedFonts.add(cacheKey);
        } catch (err) {
          console.warn(`[neodeck] customFont "${family}" failed to load (${resolvedUrl}):`, err?.message || err);
        }
      })(),
    );
  }
  if (tasks.length) {
    await Promise.allSettled(tasks);
    await Promise.race([document.fonts.ready, delay(2000)]);
  }
}

/** Headless browser export: load deck from ./payload.json (no folder picker). */
async function loadExportPayload() {
  document.documentElement.dataset.deckStatus = "loading";
  setStatus("载入导出载荷…");
  const response = await fetch("./payload.json", { cache: "no-store" });
  if (!response.ok) throw new Error(`payload HTTP ${response.status}`);
  const payload = await response.json();
  if (!state.editor?.setPPTD) throw new Error("编辑器尚未就绪");

  state.directoryHandle = null;
  state.readOnly = true;
  state.fileIndex = new Map();
  state.memoryFiles = new Map();
  state.imageCache = new Map();
  state.imageMap = Object.create(null);
  state.fontMap = Object.create(null);
  for (const [key, value] of Object.entries(payload.imageMap || {})) {
    try {
      state.imageMap[normalizeRelativePath(key)] = value;
    } catch {
      state.imageMap[String(key).replaceAll("\\", "/")] = value;
    }
    state.imageCache.set(key, value);
  }
  for (const [key, value] of Object.entries(payload.fontMap || {})) {
    try {
      state.fontMap[normalizeRelativePath(key)] = value;
    } catch {
      state.fontMap[String(key).replaceAll("\\", "/")] = value;
    }
  }

  const manifestPath = payload.manifestPath || "deck.pptd";
  state.manifestPath = manifestPath;
  state.manifestDirectory = dirname(manifestPath);
  state.manifestContent = payload.manifestContent || "";
  state.memoryFiles.set(normalizeRelativePath(manifestPath), state.manifestContent);
  for (const page of payload.pages || []) {
    if (!page?.path) continue;
    state.memoryFiles.set(normalizeRelativePath(page.path), page.content ?? "");
  }

  const title =
    payload.title || titleFromManifest(state.manifestContent, stripPptdSuffix(basename(manifestPath)));
  setTitle(title);

  await loadCustomFonts(state.manifestContent, payload.customFonts);

  await state.editor.setSlideConfig?.({
    editable: true,
    locale: "zh-CN",
    theme: "light",
    slideId: payload.id,
  });
  await state.editor.setPPTD(payload.id || `export-${Date.now()}`, {
    pptdContent: state.manifestContent,
    pages: payload.pages || [],
    pptdPath: manifestPath,
    basePath: "",
    isCreate: false,
  });
  await state.editor.setEditable?.(true);

  window.exportRemote = state.editor;
  try {
    window.exportSlideStatus = await state.editor.getSlideStatus?.();
  } catch {
    window.exportSlideStatus = null;
  }
  setStatus(`导出模式 · ${title}`);
  document.documentElement.dataset.deckStatus = "ready";
}

async function loadDeckFromIndex(manifestPath, sourceLabel, options = {}) {
  if (typeof options === "boolean") {
    options = { readOnly: options, editable: !options };
  }
  const readOnly = Boolean(options.readOnly);
  const editable = options.editable !== false;
  if (!state.editor?.setPPTD) throw new Error("编辑器尚未就绪");
  const manifestContent = await textFromIndexed(manifestPath);
  const pagePaths = extractPagePaths(manifestContent);
  const pages = [];
  const missing = [];
  const manifestDirectory = dirname(manifestPath);
  for (const pagePath of pagePaths.slice(0, 500)) {
    const indexedPath = joinDeckPath(manifestDirectory, pagePath);
    try {
      pages.push({ path: pagePath, content: await textFromIndexed(indexedPath) });
    } catch {
      missing.push(pagePath);
    }
  }
  if (missing.length) throw new Error(`缺少页面：${missing.slice(0, 5).join(", ")}`);
  const title = titleFromManifest(manifestContent, stripPptdSuffix(basename(manifestPath)));
  state.manifestPath = manifestPath;
  state.manifestDirectory = manifestDirectory;
  state.manifestContent = manifestContent;
  state.readOnly = readOnly;
  setTitle(title);
  setStatus(sourceLabel);

  await loadCustomFonts(manifestContent);

  // isCreate:true leaves the official UI in a "generating / loading" state and
  // disables export / present until generate_end — use false for local opens.
  await state.editor.setPPTD(`local-${Date.now()}`, {
    pptdContent: manifestContent,
    pages,
    basePath: "",
    pptdPath: manifestPath,
    isCreate: false,
  });
  await state.editor.setEditable?.(editable);
  await state.editor.setSlideConfig?.({ editable, locale: "zh-CN", theme: "light" });
  toast(`已载入「${title}」· ${pages.length} 页`);
}

async function openDemo() {
  state.directoryHandle = null;
  state.fileIndex.clear();
  state.imageCache.clear();
  state.memoryFiles.clear();
  const manifest = JSON.stringify({
    version: "v2",
    title: "NeoDeck Local",
    size: [960, 540],
    pages: ["pages/01.page", "pages/02.page"],
  });
  const page1 = JSON.stringify({
    pageType: "content",
    background: { color: "#f7f8fc" },
    elements: [
      {
        elementId: "title",
        elementType: "text",
        bounds: [80, 160, 800, 120],
        content: {
          text: '<p><span style="font-size:48px;color:#171923;font-weight:700">完全本地离线</span></p>',
        },
      },
      {
        elementId: "sub",
        elementType: "text",
        bounds: [80, 300, 720, 60],
        content: {
          text: '<p><span style="font-size:20px;color:#667085">官方编辑器镜像 · 无 iframe · 无云端接口</span></p>',
        },
      },
    ],
  });
  const page2 = JSON.stringify({
    pageType: "content",
    background: { color: "#171923" },
    elements: [
      {
        elementId: "t",
        elementType: "text",
        bounds: [80, 200, 800, 80],
        content: {
          text: '<p><span style="font-size:36px;color:#fff;font-weight:700">打开 PPTD 文件夹开始编辑</span></p>',
        },
      },
    ],
  });
  state.memoryFiles.set("presentation.pptd", manifest);
  state.memoryFiles.set("pages/01.page", page1);
  state.memoryFiles.set("pages/02.page", page2);
  state.fileIndex.clear();
  // synthetic index for demo
  for (const [path, content] of state.memoryFiles) {
    state.fileIndex.set(path, {
      kind: "file",
      getFile: async () => new File([content], basename(path), { type: "text/plain" }),
    });
  }
  // Editable in UI; readOnly only means "don't write to disk" (saves stay in memory).
  await loadDeckFromIndex("presentation.pptd", "内置示例 · 内存", {
    readOnly: true,
    editable: true,
  });
}

async function openDirectoryHandle(handle) {
  setStatus("扫描文件夹…");
  state.directoryHandle = handle;
  state.fileIndex = await indexDirectory(handle);
  state.imageCache.clear();
  state.memoryFiles.clear();
  const manifests = [...state.fileIndex.keys()].filter((p) => p.toLowerCase().endsWith(".pptd"));
  if (!manifests.length) throw new Error("文件夹内没有 .pptd");
  const manifestPath = manifests.length === 1 ? manifests[0] : manifests.sort()[0];
  await loadDeckFromIndex(manifestPath, `${handle.name} · 可写`, {
    readOnly: false,
    editable: true,
  });
}

async function openFallbackFiles(fileList) {
  setStatus("读取上传…");
  state.directoryHandle = null;
  state.readOnly = true;
  state.fileIndex = indexFallbackFiles(fileList);
  state.imageCache.clear();
  state.memoryFiles.clear();
  const manifests = [...state.fileIndex.keys()].filter((p) => p.toLowerCase().endsWith(".pptd"));
  if (!manifests.length) throw new Error("没有 .pptd");
  await loadDeckFromIndex(manifests.sort()[0], "上传 · 只读", {
    readOnly: true,
    editable: true,
  });
}

function wireUi() {
  $("#nd-open")?.addEventListener("click", async () => {
    try {
      if (window.showDirectoryPicker) {
        const handle = await window.showDirectoryPicker({ mode: "readwrite" });
        await openDirectoryHandle(handle);
      } else {
        $("#nd-folder")?.click();
      }
    } catch (e) {
      if (e?.name === "AbortError") return;
      toast(e.message || String(e), "error");
    }
  });
  $("#nd-folder")?.addEventListener("change", async (ev) => {
    const files = ev.target.files;
    if (!files?.length) return;
    try {
      await openFallbackFiles(files);
    } catch (e) {
      toast(e.message || String(e), "error");
    }
    ev.target.value = "";
  });
}

// Force sdk query params so official app enters ppt-editor external mode
(function forceSdkQuery() {
  const url = new URL(location.href);
  let changed = false;
  const params = {
    sdkMode: "ppt-editor",
    pptPlatform: "neodeck-local",
    functional: JSON.stringify({
      fullscreen: true,
      present: true,
      export: true,
      close: false,
      annotation: false,
      feedback: false,
      share: false,
      versionHistory: false,
    }),
    sdkSaveMode: "external",
    sdkImageMode: "external",
  };
  for (const [k, v] of Object.entries(params)) {
    if (url.searchParams.get(k) !== v) {
      url.searchParams.set(k, v);
      changed = true;
    }
  }
  if (changed) history.replaceState(null, "", url);
})();

function normalizeImageFormat(format) {
  const lower = String(format || "png").toLowerCase();
  if (lower === "jpg" || lower === "jpeg") return "jpeg";
  if (lower === "webp") return "webp";
  return "png";
}

function normalizeSlideTransition(transition) {
  if (transition === undefined || transition === null || transition === true) {
    return { effect: "fade", speed: "fast", advanceOnClick: true };
  }
  if (transition === false || transition === "none") return false;
  if (typeof transition === "object") return transition;
  return { effect: String(transition), speed: "fast", advanceOnClick: true };
}

function loadImageElement(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (!String(src).startsWith("data:") && !String(src).startsWith("blob:")) {
      img.crossOrigin = "anonymous";
    }
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`failed to load image: ${String(src).slice(0, 120)}`));
    img.src = src;
  });
}

function canvasToBlob(canvas, mimeType, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`canvas.toBlob returned null (${mimeType})`));
      },
      mimeType,
      quality,
    );
  });
}

async function stitchOverviewCanvas(pageDataUrls, labels = [], options = {}) {
  if (!Array.isArray(pageDataUrls) || pageDataUrls.length === 0) {
    throw new Error("stitchOverview requires at least one page image");
  }
  const imgs = await Promise.all(pageDataUrls.map((url) => loadImageElement(url)));
  const thumbWidth = Number(options.thumbWidth) || 640;
  const labelHeight = Number(options.labelHeight) || 32;
  const gap = Number(options.gap) || 12;
  const columns = Number(options.columns) || Math.min(3, Math.max(1, imgs.length));

  const thumbs = imgs.map((img, i) => {
    const natW = img.naturalWidth || img.width || thumbWidth;
    const natH = img.naturalHeight || img.height || Math.round((thumbWidth * 9) / 16);
    const ratio = thumbWidth / natW;
    return {
      img,
      label: labels && labels[i] != null ? String(labels[i]) : `P${i + 1}`,
      width: thumbWidth,
      height: Math.max(1, Math.round(natH * ratio)),
    };
  });

  const rows = Math.ceil(thumbs.length / columns);
  const maxThumbHeight = Math.max(...thumbs.map((t) => t.height));
  const cellHeight = labelHeight + maxThumbHeight;
  const canvasWidth = columns * thumbWidth + (columns + 1) * gap;
  const canvasHeight = rows * cellHeight + (rows + 1) * gap;

  const canvas = document.createElement("canvas");
  canvas.width = canvasWidth;
  canvas.height = canvasHeight;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#e5e7eb";
  ctx.fillRect(0, 0, canvasWidth, canvasHeight);

  ctx.font = '600 16px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
  ctx.textBaseline = "middle";

  thumbs.forEach((thumb, pos) => {
    const col = pos % columns;
    const row = Math.floor(pos / columns);
    const x = gap + col * (thumbWidth + gap);
    const y = gap + row * (cellHeight + gap);

    ctx.fillStyle = "#111827";
    ctx.fillRect(x, y, thumbWidth, labelHeight - 4);
    ctx.fillStyle = "#ffffff";
    ctx.fillText(thumb.label, x + 8, y + (labelHeight - 4) / 2);

    ctx.fillStyle = "#ffffff";
    ctx.fillRect(x, y + labelHeight, thumb.width, thumb.height);
    ctx.drawImage(thumb.img, x, y + labelHeight, thumb.width, thumb.height);
  });

  return canvas;
}

async function stitchOverview(pageDataUrls, labels = [], options = {}) {
  const canvas = await stitchOverviewCanvas(pageDataUrls, labels, options);
  const quality = options.quality ?? 0.85;
  return canvas.toDataURL("image/jpeg", quality);
}

async function stitchOverviewBlob(pageDataUrls, labels = [], options = {}) {
  const canvas = await stitchOverviewCanvas(pageDataUrls, labels, options);
  const quality = options.quality ?? 0.85;
  return canvasToBlob(canvas, "image/jpeg", quality);
}

async function diffImagesInternal(actualDataUrl, refDataUrl, options = {}) {
  const [actualImg, refImg] = await Promise.all([
    loadImageElement(actualDataUrl),
    loadImageElement(refDataUrl),
  ]);
  const aw = actualImg.naturalWidth || actualImg.width;
  const ah = actualImg.naturalHeight || actualImg.height;
  const rw = refImg.naturalWidth || refImg.width;
  const rh = refImg.naturalHeight || refImg.height;

  const aRatio = aw / Math.max(1, ah);
  const rRatio = rw / Math.max(1, rh);
  const sameAspect = Math.abs(aRatio - rRatio) / Math.max(aRatio, rRatio) <= 0.02;

  const width = sameAspect ? aw : Math.max(aw, rw);
  const height = sameAspect ? ah : Math.max(ah, rh);
  const sizeMismatch = aw !== rw || ah !== rh;

  const canvasA = document.createElement("canvas");
  canvasA.width = width;
  canvasA.height = height;
  const ctxA = canvasA.getContext("2d", { willReadFrequently: true });
  ctxA.fillStyle = "#ffffff";
  ctxA.fillRect(0, 0, width, height);
  ctxA.drawImage(actualImg, 0, 0, sameAspect ? width : aw, sameAspect ? height : ah);

  const canvasB = document.createElement("canvas");
  canvasB.width = width;
  canvasB.height = height;
  const ctxB = canvasB.getContext("2d", { willReadFrequently: true });
  ctxB.fillStyle = "#ffffff";
  ctxB.fillRect(0, 0, width, height);
  ctxB.drawImage(refImg, 0, 0, sameAspect ? width : rw, sameAspect ? height : rh);

  const dataA = ctxA.getImageData(0, 0, width, height).data;
  const dataB = ctxB.getImageData(0, 0, width, height).data;

  const diffCanvas = document.createElement("canvas");
  diffCanvas.width = width;
  diffCanvas.height = height;
  const diffCtx = diffCanvas.getContext("2d");
  const diffImgData = diffCtx.createImageData(width, height);
  const out = diffImgData.data;

  const tolerance = Number(options.pixelTolerance ?? 10);
  const threshold = Number(options.threshold ?? 0.02);
  const totalPixels = width * height;
  let diffPixels = 0;

  for (let i = 0; i < dataA.length; i += 4) {
    const dr = Math.abs(dataA[i] - dataB[i]);
    const dg = Math.abs(dataA[i + 1] - dataB[i + 1]);
    const db = Math.abs(dataA[i + 2] - dataB[i + 2]);
    const da = Math.abs(dataA[i + 3] - dataB[i + 3]);
    if (dr > tolerance || dg > tolerance || db > tolerance || da > tolerance) {
      diffPixels += 1;
      out[i] = 255;
      out[i + 1] = 32;
      out[i + 2] = 32;
      out[i + 3] = 255;
    } else {
      const gray = Math.round((0.299 * dataA[i] + 0.587 * dataA[i + 1] + 0.114 * dataA[i + 2]) * 0.35 + 165);
      out[i] = gray;
      out[i + 1] = gray;
      out[i + 2] = gray;
      out[i + 3] = 255;
    }
  }
  diffCtx.putImageData(diffImgData, 0, 0);

  const mismatchRatio = totalPixels > 0 ? diffPixels / totalPixels : 0;
  return {
    canvas: diffCanvas,
    mismatchRatio,
    diffPixels,
    totalPixels,
    width,
    height,
    sizeMismatch,
    exceeded: mismatchRatio > threshold,
  };
}

async function diffImages(actualDataUrl, refDataUrl, options = {}) {
  const result = await diffImagesInternal(actualDataUrl, refDataUrl, options);
  return {
    mismatchRatio: result.mismatchRatio,
    diffPixels: result.diffPixels,
    totalPixels: result.totalPixels,
    width: result.width,
    height: result.height,
    sizeMismatch: result.sizeMismatch,
    exceeded: result.exceeded,
    diffDataUrl: result.canvas.toDataURL("image/png"),
  };
}

async function diffImagesBlob(actualDataUrl, refDataUrl, options = {}) {
  const result = await diffImagesInternal(actualDataUrl, refDataUrl, options);
  const blob = await canvasToBlob(result.canvas, "image/png");
  return {
    blob,
    mismatchRatio: result.mismatchRatio,
    diffPixels: result.diffPixels,
    totalPixels: result.totalPixels,
    width: result.width,
    height: result.height,
    sizeMismatch: result.sizeMismatch,
    exceeded: result.exceeded,
  };
}

function requireExportEngine() {
  if (!state.exportEngine) {
    throw new Error("NeoDeck export engine is not ready yet");
  }
  return state.exportEngine;
}

function resolveSlideForExport(pageOrSlide) {
  if (pageOrSlide && typeof pageOrSlide === "object") return pageOrSlide;
  const engine = requireExportEngine();
  const pages = engine.getPages();
  if (typeof pageOrSlide === "number") {
    const idx = Math.floor(pageOrSlide) - 1;
    if (idx < 0 || idx >= pages.length) {
      throw new Error(`Page index out of range: ${pageOrSlide} (total ${pages.length})`);
    }
    return pages[idx];
  }
  if (typeof pageOrSlide === "string") {
    const normalized = pageOrSlide.replace(/\.page$/, "");
    const hit = pages.find(
      (p) => p?.pagePath === pageOrSlide || p?.pageId === pageOrSlide || p?.pageId === normalized,
    );
    if (hit) return hit;
  }
  throw new Error(`Slide not found: ${pageOrSlide}`);
}

async function uploadBlob(uploadUrl, blob) {
  const response = await fetch(uploadUrl, {
    method: "POST",
    headers: { "Content-Type": blob.type || "application/octet-stream" },
    body: blob,
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`Upload failed (${response.status}): ${text}`);
  }
  return response.json().catch(() => ({ ok: true }));
}

window.__NEODECK_EXPORT_HOOK__ = function registerExportEngine(engine) {
  if (!engine) return;
  if (!state.exportEngine || (state.exportEngine.isAlive && !state.exportEngine.isAlive())) {
    state.exportEngine = engine;
  }
};

window.__NEODECK_EXPORT__ = {
  isReady() {
    return Boolean(state.exportEngine && state.ready);
  },
  getInfo() {
    const engine = requireExportEngine();
    const meta = engine.getMeta?.() || {};
    const pages = engine.getPages?.() || [];
    return {
      title: meta.title || state.deckTitle,
      size: Array.isArray(meta.size) ? [...meta.size] : [960, 540],
      pageCount: pages.length,
      pages: pages.map((p, idx) => ({
        index: idx + 1,
        pageId: p?.pageId ?? null,
        pagePath: p?.pagePath ?? null,
      })),
    };
  },
  async exportSlideImageToBlob(pageOrSlide, options = {}) {
    const engine = requireExportEngine();
    const slide = resolveSlideForExport(pageOrSlide);
    if (document.fonts?.ready) {
      await Promise.race([document.fonts.ready, delay(3000)]);
    }
    const type = normalizeImageFormat(options.type ?? options.format ?? "png");
    const dpr = Number(options.dpr ?? options.scale ?? 2);
    return engine.exportSlideImageToBlob(slide, {
      dpr,
      type,
      width: options.width,
      height: options.height,
    });
  },
  async exportPPTXBlob(options = {}, onProgress) {
    const engine = requireExportEngine();
    if (document.fonts?.ready) {
      await Promise.race([document.fonts.ready, delay(3000)]);
    }
    const embedFonts = options.embedFonts !== false;
    const slideTransition =
      options.slideTransition !== undefined
        ? options.slideTransition
        : normalizeSlideTransition(options.transition);
    return engine.exportPPTXBlob({ embedFonts, slideTransition }, onProgress);
  },
  stitchOverview,
  stitchOverviewBlob,
  diffImages,
  diffImagesBlob,
  async renderAndUploadPages(options = {}) {
    const engine = requireExportEngine();
    const allPages = engine.getPages();
    const pageIndices = Array.isArray(options.pageIndices) && options.pageIndices.length
      ? options.pageIndices
      : allPages.map((_, i) => i + 1);
    const format = normalizeImageFormat(options.format ?? "png");
    const scale = Number(options.scale ?? 2);
    const overview = options.overview !== false;
    const compareMap = options.compareMap || null;
    const threshold = Number(options.threshold ?? 0.02);
    const uploadBase = options.uploadBaseUrl || "./upload";

    const rendered = [];
    const objectUrls = [];
    const urlByIndex = new Map();
    const labels = [];

    try {
      for (const index of pageIndices) {
        const slide = resolveSlideForExport(index);
        const blob = await window.__NEODECK_EXPORT__.exportSlideImageToBlob(slide, {
          format,
          scale,
        });
        await uploadBlob(`${uploadBase}?key=${encodeURIComponent(`page-${index}`)}`, blob);
        const needUrl = overview || Boolean(compareMap && compareMap[String(index)]);
        if (needUrl) {
          const objUrl = URL.createObjectURL(blob);
          objectUrls.push(objUrl);
          urlByIndex.set(index, objUrl);
          labels.push(`P${index}`);
        }
        rendered.push({
          index,
          pagePath: slide?.pagePath ?? null,
          bytes: blob.size,
          mimeType: blob.type || `image/${format}`,
        });
      }

      let overviewBytes = 0;
      if (overview && objectUrls.length > 0) {
        const ovBlob = await stitchOverviewBlob(objectUrls, labels, options.overviewOptions);
        await uploadBlob(`${uploadBase}?key=overview`, ovBlob);
        overviewBytes = ovBlob.size;
      }

      const diffs = [];
      if (compareMap) {
        for (const index of pageIndices) {
          const refUrl = compareMap[String(index)];
          if (!refUrl) continue;
          const actualUrl = urlByIndex.get(index);
          const diffRes = await diffImagesBlob(actualUrl, refUrl, { threshold });
          await uploadBlob(`${uploadBase}?key=${encodeURIComponent(`diff-${index}`)}`, diffRes.blob);
          diffs.push({
            index,
            mismatchRatio: diffRes.mismatchRatio,
            diffPixels: diffRes.diffPixels,
            totalPixels: diffRes.totalPixels,
            width: diffRes.width,
            height: diffRes.height,
            sizeMismatch: diffRes.sizeMismatch,
            exceeded: diffRes.exceeded,
            diffBytes: diffRes.blob.size,
          });
        }
      }

      return {
        totalPages: allPages.length,
        pages: rendered,
        overviewBytes,
        diffs,
      };
    } finally {
      for (const url of objectUrls) {
        try {
          URL.revokeObjectURL(url);
        } catch {
          /* ignore */
        }
      }
    }
  },
  async exportAndUploadPptx(options = {}) {
    const uploadUrl = options.uploadUrl || "./upload?key=pptx";
    const blob = await window.__NEODECK_EXPORT__.exportPPTXBlob({
      transition: options.transition ?? "fade",
      embedFonts: options.embedFonts !== false,
    });
    await uploadBlob(uploadUrl, blob);
    return {
      bytes: blob.size,
      mimeType: blob.type || "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    };
  },
};

wireUi();
setStatus("等待编辑器…");
