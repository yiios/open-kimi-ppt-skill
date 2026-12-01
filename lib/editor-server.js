import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, extname, isAbsolute, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { isEotBuffer, ttfToEot } from "./pptx/eot.mjs";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultEditorDirectory = resolve(packageRoot, "editor");
const DEFAULT_FONT_FETCH_TIMEOUT_MS = 12_000;
const MAX_FONT_BYTES = 50 * 1024 * 1024;
const MAX_EOT_CACHE_ENTRIES = 128;
// TrueType-capable User-Agent so Google Fonts CSS2 serves raw `.ttf` (`format('truetype')`) URLs.
const GOOGLE_FONTS_TTF_USER_AGENT =
  "Mozilla/5.0 (Linux; U; Android 2.2; en-us) AppleWebKit/533.1 (KHTML, like Gecko) Version/4.0 Mobile Safari/533.1";

export const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".fntdata", "application/vnd.ms-fontobject"],
  [".gif", "image/gif"],
  [".html", "text/html; charset=utf-8"],
  [".ico", "image/x-icon"],
  [".jpeg", "image/jpeg"],
  [".jpg", "image/jpeg"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".mjs", "text/javascript; charset=utf-8"],
  [".otf", "font/otf"],
  [".png", "image/png"],
  [".svg", "image/svg+xml"],
  [".ttf", "font/ttf"],
  [".wasm", "application/wasm"],
  [".webp", "image/webp"],
  [".woff", "font/woff"],
  [".woff2", "font/woff2"],
]);

function respond(response, statusCode, message) {
  response.writeHead(statusCode, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(message);
}

class HttpFontError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isGoogleFontsCssUrl(src) {
  try {
    const u = new URL(src);
    return (
      (u.protocol === "http:" || u.protocol === "https:") &&
      u.hostname === "fonts.googleapis.com" &&
      u.searchParams.has("family")
    );
  } catch {
    return false;
  }
}

function classifyGoogleFontUrl(url, format = "") {
  const lowerUrl = String(url || "").toLowerCase();
  const lowerFmt = String(format || "").toLowerCase().trim();
  const pathPart = lowerUrl.split(/[?#]/)[0];

  if (
    lowerFmt === "woff" ||
    lowerFmt === "woff2" ||
    lowerFmt === "svg" ||
    /\.(?:woff2?|svg)$/.test(pathPart)
  ) {
    return null;
  }
  if (
    /\.(?:ttf|otf)$/.test(pathPart) ||
    lowerFmt === "truetype" ||
    lowerFmt === "opentype"
  ) {
    return 1;
  }
  if (/\.(?:eot|fntdata)$/.test(pathPart) || lowerFmt === "embedded-opentype") {
    return 2;
  }
  // Extensionless non-WOFF/WOFF2 font URL (e.g. Google's `/l/font?kit=...` EOT endpoint)
  return 3;
}

function extractTtfUrlFromGoogleCss(cssText) {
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
    const style = styleMatch ? styleMatch[1].toLowerCase() : "normal";
    const rangeMatch = /unicode-range\s*:\s*([^;]+)/i.exec(block);
    const subsetRank = !rangeMatch
      ? 0
      : /u\+0{0,3}(?:0|20)(?:[-,\s]|$)/i.test(rangeMatch[1])
        ? 1
        : 2;

    urlRe.lastIndex = 0;
    let urlMatch;
    while ((urlMatch = urlRe.exec(block)) !== null) {
      const tier = classifyGoogleFontUrl(urlMatch[2], urlMatch[4] || "");
      if (tier === null) continue;
      candidates.push({ url: urlMatch[2], tier, style, weightDist, subsetRank });
    }
  }

  if (candidates.length > 0) {
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier;
      const aNorm = a.style === "normal" ? 0 : 1;
      const bNorm = b.style === "normal" ? 0 : 1;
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
    const tier = classifyGoogleFontUrl(match[2], match[4] || "");
    if (tier !== null) loose.push({ url: match[2], tier });
  }
  loose.sort((a, b) => a.tier - b.tier);
  return loose.length > 0 ? loose[0].url : null;
}

async function fetchRemoteBuffer(url, init, timeoutMs) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new HttpFontError(502, `Failed to fetch remote font: ${err?.message || err}`);
  }
  if (!res.ok) {
    throw new HttpFontError(res.status === 404 ? 404 : 502, `Upstream font HTTP ${res.status}`);
  }
  const declaredLen = Number(res.headers.get("content-length") || 0);
  if (declaredLen > MAX_FONT_BYTES) {
    throw new HttpFontError(502, "Remote font exceeds maximum allowed size");
  }
  let buf;
  try {
    buf = Buffer.from(await res.arrayBuffer());
  } catch (err) {
    throw new HttpFontError(502, `Failed reading remote font body: ${err?.message || err}`);
  }
  if (buf.length === 0 || buf.length > MAX_FONT_BYTES) {
    throw new HttpFontError(502, "Remote font size out of range");
  }
  return buf;
}

function resolveSafeLocalFontPath(deckRoot, rawSrc) {
  if (!deckRoot) {
    throw new HttpFontError(404, "Local deck directory is not configured");
  }
  const trimmed = String(rawSrc || "").trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new HttpFontError(400, "Invalid local font path");
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) {
    throw new HttpFontError(403, "Unsupported font path scheme");
  }
  const normalized = trimmed.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  if (!normalized || normalized.startsWith("/") || isAbsolute(normalized)) {
    throw new HttpFontError(403, "Forbidden");
  }
  if (normalized.split("/").includes("..")) {
    throw new HttpFontError(403, "Forbidden");
  }

  const resolvedDeck = resolve(deckRoot);
  const deckPrefix = `${resolvedDeck}${sep}`;
  const candidate = resolve(resolvedDeck, normalized);
  if (candidate === resolvedDeck || !candidate.startsWith(deckPrefix)) {
    throw new HttpFontError(403, "Forbidden");
  }
  if (!existsSync(candidate)) {
    throw new HttpFontError(404, "Local font not found");
  }

  let realDeck;
  let realCandidate;
  try {
    realDeck = realpathSync(resolvedDeck);
    realCandidate = realpathSync(candidate);
  } catch {
    throw new HttpFontError(404, "Local font not found");
  }
  const realPrefix = `${realDeck}${sep}`;
  if (realCandidate === realDeck || !realCandidate.startsWith(realPrefix)) {
    throw new HttpFontError(403, "Forbidden");
  }

  const st = statSync(realCandidate);
  if (!st.isFile()) {
    throw new HttpFontError(404, "Local font not found");
  }
  if (st.size === 0 || st.size > MAX_FONT_BYTES) {
    throw new HttpFontError(422, "Local font size out of range");
  }
  return realCandidate;
}

function convertRawFontToEot(rawBytes, family, invalidStatus = 502) {
  const buf = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
  if (isEotBuffer(buf)) {
    return buf;
  }
  const cleanFamily = typeof family === "string" ? family.trim() : "";
  const opts = cleanFamily ? { preferredFamily: cleanFamily, familyName: cleanFamily } : {};
  try {
    const eot = ttfToEot(buf, opts);
    return Buffer.from(eot.buffer, eot.byteOffset, eot.byteLength);
  } catch (err) {
    throw new HttpFontError(invalidStatus, `Font EOT conversion failed: ${err?.message || err}`);
  }
}

function readRequestBody(request, maxBytes) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let total = 0;
    let rejected = false;
    request.on("data", (chunk) => {
      if (rejected) return;
      total += chunk.length;
      if (total > maxBytes) {
        rejected = true;
        rejectPromise(new HttpFontError(413, "Font payload too large"));
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (!rejected) resolvePromise(Buffer.concat(chunks));
    });
    request.on("error", (err) => {
      if (!rejected) {
        rejected = true;
        rejectPromise(new HttpFontError(500, `Request read error: ${err?.message || err}`));
      }
    });
  });
}

/**
 * Create an HTTP handler for `GET`/`HEAD`/`POST /__local-eot-font` that resolves
 * Kimi preset CDN `p-font/*.ttf`, Google Fonts CSS, arbitrary remote TTF/OTF/EOT URLs,
 * and safe deck-relative local font files into cached Microsoft EOT v2.2 (`.fntdata`) bytes.
 */
export function createLocalEotFontHandler({
  deckDirectory = null,
  deckDir = null,
  timeoutMs = DEFAULT_FONT_FETCH_TIMEOUT_MS,
} = {}) {
  const effectiveDeck = deckDirectory ?? deckDir ?? null;
  const resolvedDeckRoot = effectiveDeck ? resolve(effectiveDeck) : null;
  const cache = new Map();
  const inFlight = new Map();

  const rememberCache = (key, value) => {
    if (cache.size >= MAX_EOT_CACHE_ENTRIES && !cache.has(key)) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, value);
  };

  const resolveEot = async (src, family) => {
    if (/^https?:\/\//i.test(src)) {
      let parsed;
      try {
        parsed = new URL(src);
      } catch {
        throw new HttpFontError(400, "Invalid remote font URL");
      }
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        throw new HttpFontError(400, "Unsupported remote font protocol");
      }

      if (isGoogleFontsCssUrl(parsed.href)) {
        const cssBuf = await fetchRemoteBuffer(
          parsed.href,
          {
            headers: {
              "User-Agent": GOOGLE_FONTS_TTF_USER_AGENT,
              Accept: "text/css,*/*;q=0.1",
            },
          },
          timeoutMs,
        );
        const ttfUrl = extractTtfUrlFromGoogleCss(cssBuf.toString("utf8"));
        if (!ttfUrl) {
          throw new HttpFontError(502, "No TTF/OTF/EOT font URL found in Google Fonts CSS");
        }
        const rawFont = await fetchRemoteBuffer(ttfUrl, {}, timeoutMs);
        const derivedFamily = family || parsed.searchParams.get("family")?.split(":")[0]?.trim() || "";
        return convertRawFontToEot(rawFont, derivedFamily, 502);
      }

      const rawFont = await fetchRemoteBuffer(parsed.href, {}, timeoutMs);
      return convertRawFontToEot(rawFont, family, 502);
    }

    const localPath = resolveSafeLocalFontPath(resolvedDeckRoot, src);
    const rawFont = readFileSync(localPath);
    return convertRawFontToEot(rawFont, family, 422);
  };

  return async function handleLocalEotFont(request, response, parsedUrl) {
    if (request.method === "POST") {
      const family = (parsedUrl.searchParams.get("family") || "").trim();
      try {
        const body = await readRequestBody(request, MAX_FONT_BYTES);
        if (!body.length) {
          respond(response, 400, "Empty font payload");
          return;
        }
        const eotBuf = convertRawFontToEot(body, family, 422);
        response.writeHead(200, {
          "Content-Type": "application/vnd.ms-fontobject",
          "Content-Length": eotBuf.length,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        response.end(eotBuf);
      } catch (err) {
        if (!response.headersSent) {
          respond(response, err?.status || 500, err?.message || "Font conversion failed");
        }
      }
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      respond(response, 405, "Method Not Allowed");
      return;
    }

    const src = (parsedUrl.searchParams.get("src") || "").trim();
    const family = (parsedUrl.searchParams.get("family") || "").trim();
    if (!src) {
      respond(response, 400, "Missing src query parameter");
      return;
    }

    const cacheKey = `${src}\0${family}`;
    try {
      let eotBuf = cache.get(cacheKey);
      if (!eotBuf) {
        let pending = inFlight.get(cacheKey);
        if (!pending) {
          pending = resolveEot(src, family)
            .then((buf) => {
              rememberCache(cacheKey, buf);
              return buf;
            })
            .finally(() => {
              inFlight.delete(cacheKey);
            });
          inFlight.set(cacheKey, pending);
        }
        eotBuf = await pending;
      }

      response.writeHead(200, {
        "Content-Type": "application/vnd.ms-fontobject",
        "Content-Length": eotBuf.length,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      if (request.method === "HEAD") {
        response.end();
      } else {
        response.end(eotBuf);
      }
    } catch (err) {
      if (!response.headersSent) {
        respond(response, err?.status || 502, err?.message || "Font load failed");
      }
    }
  };
}

export function createEditorServer({
  editorDirectory = defaultEditorDirectory,
  deckDirectory = null,
  deckDir = null,
} = {}) {
  const root = resolve(editorDirectory);
  const rootPrefix = `${root}${sep}`;
  const handleLocalEotFont = createLocalEotFontHandler({ deckDirectory, deckDir });

  return createServer((request, response) => {
    let parsedUrl;
    let pathname;
    try {
      parsedUrl = new URL(request.url ?? "/", "http://localhost");
      pathname = decodeURIComponent(parsedUrl.pathname);
    } catch {
      respond(response, 400, "Bad Request");
      return;
    }

    if (pathname === "/__local-eot-font") {
      handleLocalEotFont(request, response, parsedUrl).catch((err) => {
        if (!response.headersSent) respond(response, 500, err?.message || "Internal Server Error");
      });
      return;
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      respond(response, 405, "Method Not Allowed");
      return;
    }

    if (pathname.endsWith("/")) pathname += "index.html";
    const filePath = resolve(root, `.${pathname}`);
    if (filePath !== root && !filePath.startsWith(rootPrefix)) {
      respond(response, 403, "Forbidden");
      return;
    }

    let stats;
    try {
      stats = statSync(filePath);
    } catch {
      respond(response, 404, "Not Found");
      return;
    }

    if (!stats.isFile()) {
      respond(response, 404, "Not Found");
      return;
    }

    response.writeHead(200, {
      "Content-Type": contentTypes.get(extname(filePath).toLowerCase()) ?? "application/octet-stream",
      "Content-Length": stats.size,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    });

    if (request.method === "HEAD") {
      response.end();
      return;
    }

    const stream = createReadStream(filePath);
    stream.on("error", () => response.destroy());
    stream.pipe(response);
  });
}

export function startEditorServer({
  host = "127.0.0.1",
  port = 55173,
  editorDirectory = defaultEditorDirectory,
  deckDirectory = null,
  deckDir = null,
} = {}) {
  const server = createEditorServer({ editorDirectory, deckDirectory, deckDir });

  return new Promise((resolvePromise, reject) => {
    const onError = (error) => reject(error);
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const address = server.address();
      const actualPort = typeof address === "object" && address ? address.port : port;
      resolvePromise({ server, url: `http://${host}:${actualPort}/` });
    });
  });
}
