/**
 * Offline Font Awesome 7 Free icon resolver.
 *
 * Loads the bundled gzip-compressed Font Awesome 7.3.1 Free SVG path dictionary
 * (`fa7-icons.json.gz`, Icons: CC BY 4.0, Code: MIT — Fonticons, Inc.) and
 * resolves `prefix:name` icon references (plus legacy FA5/FA6 aliases matching
 * the editor bundle) into `{ path, viewBox }` with absolute SVG path commands.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_PATH = join(__dirname, "fa7-icons.json.gz");

const PREFIX_MAP = {
  fas: "solid",
  solid: "solid",
  "fa-solid": "solid",
  far: "regular",
  regular: "regular",
  "fa-regular": "regular",
  fab: "brands",
  brands: "brands",
  "fa-brands": "brands",
};

let cachedData = null;

function loadIconData() {
  if (!cachedData) {
    const compressed = readFileSync(DATA_PATH);
    cachedData = JSON.parse(gunzipSync(compressed).toString("utf8"));
  }
  return cachedData;
}

function roundCoord(value) {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function fmt(value) {
  return String(roundCoord(value));
}

function skipSep(str, idx) {
  const len = str.length;
  while (idx < len) {
    const ch = str.charCodeAt(idx);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 44) idx += 1;
    else break;
  }
  return idx;
}

function readFlag(str, idx) {
  idx = skipSep(str, idx);
  if (idx >= str.length) return null;
  const ch = str[idx];
  if (ch === "0" || ch === "1") return { value: ch === "1" ? 1 : 0, next: idx + 1 };
  throw new SyntaxError(`Expected SVG arc flag (0 or 1) at index ${idx}`);
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

function readNumber(str, idx) {
  idx = skipSep(str, idx);
  if (idx >= str.length) return null;
  const match = NUMBER_RE.exec(str.slice(idx));
  if (!match) return null;
  return { value: Number(match[0]), next: idx + match[0].length };
}

function isCommandChar(ch) {
  return /^[MmZzLlHhVvCcSsQqTtAa]$/.test(ch);
}

/**
 * Convert an SVG path `d` string to absolute SVG commands (`M, L, H, V, C, S, Q, T, A, Z`).
 */
export function svgPathToAbsolute(d) {
  const src = String(d || "");
  const len = src.length;
  let idx = 0;
  let cx = 0;
  let cy = 0;
  let sx = 0;
  let sy = 0;
  let cmd = "";
  const out = [];

  const readNums = (count) => {
    const vals = new Array(count);
    for (let i = 0; i < count; i += 1) {
      const r = readNumber(src, idx);
      if (!r) throw new SyntaxError(`Expected number for SVG command "${cmd}" at index ${idx}`);
      vals[i] = r.value;
      idx = r.next;
    }
    return vals;
  };

  while (true) {
    idx = skipSep(src, idx);
    if (idx >= len) break;

    if (isCommandChar(src[idx])) {
      cmd = src[idx];
      idx += 1;
    } else if (!cmd) {
      throw new SyntaxError(`SVG path must start with a command, got "${src[idx]}" at index ${idx}`);
    }

    const upper = cmd.toUpperCase();
    const rel = cmd !== upper;

    if (upper === "Z") {
      out.push("Z");
      cx = sx;
      cy = sy;
      cmd = "";
      continue;
    }

    if (upper === "M") {
      const [x, y] = readNums(2);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      sx = cx;
      sy = cy;
      out.push(`M${fmt(cx)} ${fmt(cy)}`);
      // Subsequent implicit coordinate pairs after M/m are L/l per SVG spec.
      cmd = rel ? "l" : "L";
      continue;
    }

    if (upper === "L") {
      const [x, y] = readNums(2);
      cx = rel ? cx + x : x;
      cy = rel ? cy + y : y;
      out.push(`L${fmt(cx)} ${fmt(cy)}`);
      continue;
    }

    if (upper === "H") {
      const [x] = readNums(1);
      cx = rel ? cx + x : x;
      out.push(`H${fmt(cx)}`);
      continue;
    }

    if (upper === "V") {
      const [y] = readNums(1);
      cy = rel ? cy + y : y;
      out.push(`V${fmt(cy)}`);
      continue;
    }

    if (upper === "C") {
      const [x1, y1, x2, y2, x, y] = readNums(6);
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      cx = ax;
      cy = ay;
      out.push(`C${fmt(ax1)} ${fmt(ay1)} ${fmt(ax2)} ${fmt(ay2)} ${fmt(ax)} ${fmt(ay)}`);
      continue;
    }

    if (upper === "S") {
      const [x2, y2, x, y] = readNums(4);
      const ax2 = rel ? cx + x2 : x2;
      const ay2 = rel ? cy + y2 : y2;
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      cx = ax;
      cy = ay;
      out.push(`S${fmt(ax2)} ${fmt(ay2)} ${fmt(ax)} ${fmt(ay)}`);
      continue;
    }

    if (upper === "Q") {
      const [x1, y1, x, y] = readNums(4);
      const ax1 = rel ? cx + x1 : x1;
      const ay1 = rel ? cy + y1 : y1;
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      cx = ax;
      cy = ay;
      out.push(`Q${fmt(ax1)} ${fmt(ay1)} ${fmt(ax)} ${fmt(ay)}`);
      continue;
    }

    if (upper === "T") {
      const [x, y] = readNums(2);
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      cx = ax;
      cy = ay;
      out.push(`T${fmt(ax)} ${fmt(ay)}`);
      continue;
    }

    if (upper === "A") {
      const [rx, ry, xRot] = readNums(3);
      const f1 = readFlag(src, idx);
      idx = f1.next;
      const f2 = readFlag(src, idx);
      idx = f2.next;
      const [x, y] = readNums(2);
      const ax = rel ? cx + x : x;
      const ay = rel ? cy + y : y;
      cx = ax;
      cy = ay;
      out.push(`A${fmt(rx)} ${fmt(ry)} ${fmt(xRot)} ${f1.value} ${f2.value} ${fmt(ax)} ${fmt(ay)}`);
      continue;
    }

    throw new SyntaxError(`Unsupported SVG path command "${cmd}"`);
  }

  return out.join("");
}

function decodeEntry(raw) {
  const sep = raw.indexOf("|");
  const vbPart = raw.slice(0, sep);
  const d = raw.slice(sep + 1);
  const dims = vbPart.includes(",") ? vbPart.split(",").map(Number) : [Number(vbPart), 512];
  return {
    path: svgPathToAbsolute(d),
    viewBox: [dims[0], dims[1]],
  };
}

/**
 * Resolve a Font Awesome 7 Free icon name (e.g. "fas:rocket", "far:heart", "fab:github",
 * or legacy aliases like "fas:home", "fas:search", "fas:times-circle") offline.
 *
 * @param {string} iconName
 * @returns {{ path: string, viewBox: [number, number] } | null}
 */
export function resolveFaIcon(iconName) {
  if (typeof iconName !== "string") return null;
  const trimmed = iconName.trim();
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx <= 0 || colonIdx === trimmed.length - 1) return null;

  const rawPrefix = trimmed.slice(0, colonIdx).toLowerCase();
  const rawName = trimmed.slice(colonIdx + 1).trim().toLowerCase();
  if (!rawName) return null;

  const style = PREFIX_MAP[rawPrefix] ?? "solid";
  const data = loadIconData();
  const aliases = data.aliases || {};
  const bucket = data[style];
  if (!bucket) return null;

  const candidates = [];
  const aliased = aliases[rawName];
  if (aliased) candidates.push(aliased);
  candidates.push(rawName);
  if (rawName.startsWith("fa-")) {
    const stripped = rawName.slice(3);
    if (aliases[stripped]) candidates.push(aliases[stripped]);
    candidates.push(stripped);
  }

  for (const name of candidates) {
    const entry = bucket[name];
    if (entry) return decodeEntry(entry);
  }
  return null;
}

export function getFaAliases() {
  return loadIconData().aliases;
}

export function getFaIconStats() {
  const data = loadIconData();
  return {
    solid: Object.keys(data.solid).length,
    regular: Object.keys(data.regular).length,
    brands: Object.keys(data.brands).length,
    aliases: Object.keys(data.aliases).length,
  };
}
