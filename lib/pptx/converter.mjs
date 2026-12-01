import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  PptxArchive,
  allText,
  attr,
  childElements,
  descendants,
  firstChild,
  relEmbed,
  relId,
  textOf,
} from "./reader.mjs";
import { addinMarkers, showOrder } from "./surgical.mjs";

const EMU_PER_PX = 12700;
const identity = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };
const ALIGN = { l: "left", ctr: "center", r: "right", just: "justify", dist: "distributed" };
const ANCHOR = { t: "top", ctr: "middle", b: "bottom" };
const ARROW_MAP = {
  triangle: "arrow",
  arrow: "arrow",
  stealth: "stealth",
  diamond: "diamond",
  oval: "oval",
  none: null,
};

function multiply(left, right) {
  return {
    a: left.a * right.a + left.c * right.b,
    b: left.b * right.a + left.d * right.b,
    c: left.a * right.c + left.c * right.d,
    d: left.b * right.c + left.d * right.d,
    e: left.a * right.e + left.c * right.f + left.e,
    f: left.b * right.e + left.d * right.f + left.f,
  };
}

function apply(matrix, x, y) {
  return { x: matrix.a * x + matrix.c * y + matrix.e, y: matrix.b * x + matrix.d * y + matrix.f };
}

function round(number) {
  return Math.round(number * 100) / 100;
}

function readXfrm(node) {
  const xfrm = firstChild(node, "xfrm");
  if (!xfrm) return null;
  const off = firstChild(xfrm, "off");
  const ext = firstChild(xfrm, "ext");
  const chOff = firstChild(xfrm, "chOff");
  const chExt = firstChild(xfrm, "chExt");
  return {
    x: Number(off?.getAttribute("x") || 0),
    y: Number(off?.getAttribute("y") || 0),
    cx: Number(ext?.getAttribute("cx") || 0),
    cy: Number(ext?.getAttribute("cy") || 0),
    chX: Number(chOff?.getAttribute("x") || 0),
    chY: Number(chOff?.getAttribute("y") || 0),
    chCx: Number(chExt?.getAttribute("cx") || 0),
    chCy: Number(chExt?.getAttribute("cy") || 0),
    rot: Number(attr(xfrm, "rot") || 0) / 60000,
    flipH: attr(xfrm, "flipH") === "1",
    flipV: attr(xfrm, "flipV") === "1",
  };
}

function childXfrmMatrix(xfrm) {
  if (!xfrm) return identity;
  const sx = xfrm.chCx ? xfrm.cx / xfrm.chCx : 1;
  const sy = xfrm.chCy ? xfrm.cy / xfrm.chCy : 1;
  return { a: sx, b: 0, c: 0, d: sy, e: xfrm.x - xfrm.chX * sx, f: xfrm.y - xfrm.chY * sy };
}

function boundsFromMatrix(matrix, xfrm, pxPerEmu) {
  if (!xfrm) return [0, 0, 1, 1];
  const p1 = apply(matrix, xfrm.x, xfrm.y);
  const p2 = apply(matrix, xfrm.x + xfrm.cx, xfrm.y + xfrm.cy);
  const x = Math.min(p1.x, p2.x);
  const y = Math.min(p1.y, p2.y);
  const w = Math.abs(p2.x - p1.x);
  const h = Math.abs(p2.y - p1.y);
  return [round(x * pxPerEmu), round(y * pxPerEmu), round(w * pxPerEmu), round(h * pxPerEmu)];
}

function htmlEscape(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function clampByte(n) {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function hexToRgb(hex) {
  const clean = String(hex).replace(/^#/, "");
  if (clean.length < 6) return null;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function rgbToHex(r, g, b) {
  return `#${clampByte(r).toString(16).toUpperCase().padStart(2, "0")}${clampByte(g).toString(16).toUpperCase().padStart(2, "0")}${clampByte(b).toString(16).toUpperCase().padStart(2, "0")}`;
}

function rgbToHsl(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h = 0;
  if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
  else if (max === gn) h = ((bn - rn) / d + 2) / 6;
  else h = ((rn - gn) / d + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const hue2rgb = (t) => {
    let tn = t;
    if (tn < 0) tn += 1;
    if (tn > 1) tn -= 1;
    if (tn < 1 / 6) return p + (q - p) * 6 * tn;
    if (tn < 1 / 2) return q;
    if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
    return p;
  };
  return [hue2rgb(h + 1 / 3) * 255, hue2rgb(h) * 255, hue2rgb(h - 1 / 3) * 255];
}

function applyColorModifiers(hex, node) {
  const rgb = hexToRgb(hex);
  if (!rgb) return hex;
  let [r, g, b] = rgb;
  let modified = false;

  const tintNode = firstChild(node, "tint");
  if (tintNode) {
    const t = Number(tintNode.getAttribute("val") || 100000) / 100000;
    r = r * t + 255 * (1 - t);
    g = g * t + 255 * (1 - t);
    b = b * t + 255 * (1 - t);
    modified = true;
  }
  const shadeNode = firstChild(node, "shade");
  if (shadeNode) {
    const s = Number(shadeNode.getAttribute("val") || 100000) / 100000;
    r *= s;
    g *= s;
    b *= s;
    modified = true;
  }
  const lumModNode = firstChild(node, "lumMod");
  const lumOffNode = firstChild(node, "lumOff");
  if (lumModNode || lumOffNode) {
    const [h, s, l0] = rgbToHsl(r, g, b);
    let l = l0;
    if (lumModNode) l *= Number(lumModNode.getAttribute("val") || 100000) / 100000;
    if (lumOffNode) l += Number(lumOffNode.getAttribute("val") || 0) / 100000;
    l = Math.max(0, Math.min(1, l));
    [r, g, b] = hslToRgb(h, s, l);
    modified = true;
  }
  return modified ? rgbToHex(r, g, b) : hex;
}

function resolveSchemeKey(val, clrMap) {
  if (!val) return null;
  if (clrMap && clrMap[val]) return clrMap[val];
  const fallback = { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };
  return fallback[val] || val;
}

function colorFromNode(node, alphaToHex = true, colorCtx = null) {
  if (!node) return null;
  let base = null;
  const hasModifiers = Boolean(
    firstChild(node, "tint") || firstChild(node, "shade") || firstChild(node, "lumMod") || firstChild(node, "lumOff"),
  );
  const alphaNode = firstChild(node, "alpha");
  const alphaVal = alphaNode
    ? Math.max(0, Math.min(255, Math.round((Number(alphaNode.getAttribute("val") || 100000) / 100000) * 255)))
    : 255;

  if (node.localName === "srgbClr") {
    base = `#${String(node.getAttribute("val") || "000000").toUpperCase()}`;
  } else if (node.localName === "sysClr") {
    base = `#${String(node.getAttribute("lastClr") || "000000").toUpperCase()}`;
  } else if (node.localName === "schemeClr") {
    const rawKey = node.getAttribute("val") || "tx1";
    const mappedKey = resolveSchemeKey(rawKey, colorCtx?.clrMap);
    const themeHex = colorCtx?.themeColors?.[mappedKey] || colorCtx?.themeColors?.[rawKey] || null;
    if (!hasModifiers && alphaVal === 255 && colorCtx?.themeColors && mappedKey in colorCtx.themeColors) {
      return `$${mappedKey}`;
    }
    if (themeHex) {
      base = themeHex;
    } else if (!hasModifiers && alphaVal === 255) {
      return `$${mappedKey}`;
    } else {
      base = "#000000";
    }
  }
  if (!base) return null;
  if (hasModifiers) base = applyColorModifiers(base, node);
  if (!alphaToHex || alphaVal >= 255) return base;
  return `${base}${alphaVal.toString(16).toUpperCase().padStart(2, "0")}`;
}

function colorAndAlpha(node, colorCtx = null) {
  if (!node) return { color: null, alpha: null };
  const color = colorFromNode(node, false, colorCtx);
  const alphaNode = firstChild(node, "alpha");
  const alpha = alphaNode ? Number(alphaNode.getAttribute("val") || 100000) / 100000 : null;
  return { color, alpha };
}

function firstColorChild(parent) {
  if (!parent) return null;
  return firstChild(parent, "srgbClr") || firstChild(parent, "schemeClr") || firstChild(parent, "sysClr");
}

function fillFromNode(fillNode, archive, partPath, media, colorCtx) {
  if (!fillNode) return undefined;
  if (fillNode.localName === "noFill" || firstChild(fillNode, "noFill")) return undefined;
  const solid = firstChild(fillNode, "solidFill");
  if (solid) {
    return { type: "solid", color: colorFromNode(firstColorChild(solid), true, colorCtx) || "#000000" };
  }
  const grad = firstChild(fillNode, "gradFill");
  if (grad) {
    const gs = firstChild(grad, "gsLst");
    const stops = [];
    for (const stop of childElements(gs, "gs")) {
      stops.push({
        position: round(Number(stop.getAttribute("pos") || 0) / 100000),
        color: colorFromNode(firstColorChild(stop), true, colorCtx) || "#000000",
      });
    }
    const lin = firstChild(grad, "lin");
    const radial = firstChild(grad, "path");
    return {
      type: "gradient",
      gradientType: radial ? "radial" : "linear",
      stops,
      ...(lin ? { angle: round(Number(lin.getAttribute("ang") || 0) / 60000) } : {}),
    };
  }
  const blipFill = firstChild(fillNode, "blipFill");
  if (blipFill) {
    const blip = firstChild(blipFill, "blip");
    const target = archive.relatedPart(partPath, relEmbed(blip));
    if (target && !target.external && archive.has(target.target)) {
      const { src } = materializeMedia(target.target, archive, media);
      return { type: "image", src, fit: { mode: firstChild(blipFill, "stretch") ? "fill" : "cover" } };
    }
  }
  return undefined;
}

function borderFromNode(ln, colorCtx, alphaToHex = true) {
  if (!ln) return undefined;
  if (firstChild(ln, "noFill")) return undefined;
  const solid = firstChild(ln, "solidFill");
  if (!solid && !ln.getAttribute("w")) return undefined;
  const dash = firstChild(ln, "prstDash")?.getAttribute("val");
  const style = dash && dash.toLowerCase().includes("dash")
    ? "dash"
    : dash && dash.toLowerCase().includes("dot")
      ? "dot"
      : "solid";
  const width = Number(ln.getAttribute("w") || 12700) / EMU_PER_PX;
  const color = colorFromNode(firstColorChild(solid), alphaToHex, colorCtx) || "#000000";
  return { style, width: round(width), color };
}

function lineBorderAndOpacity(ln, colorCtx) {
  const border = borderFromNode(ln, colorCtx, false);
  if (!border) return { border: undefined, opacity: undefined };
  const solid = firstChild(ln, "solidFill");
  const { alpha } = colorAndAlpha(firstColorChild(solid), colorCtx);
  const opacity = alpha !== null && alpha < 1 ? Math.round(alpha * 100000) / 100000 : undefined;
  return { border, opacity };
}

function normalizeArrowEndpoint(value) {
  if (value === null || value === undefined) return null;
  const key = String(value);
  return key in ARROW_MAP ? ARROW_MAP[key] : null;
}

function normalizeArrowPair(pair) {
  if (!Array.isArray(pair) || pair.length !== 2) return undefined;
  const start = normalizeArrowEndpoint(pair[0]);
  const end = normalizeArrowEndpoint(pair[1]);
  return start || end ? [start, end] : undefined;
}

function arrowsFromLine(ln) {
  if (!ln) return undefined;
  const start = normalizeArrowEndpoint(firstChild(ln, "headEnd")?.getAttribute("type"));
  const end = normalizeArrowEndpoint(firstChild(ln, "tailEnd")?.getAttribute("type"));
  return start || end ? [start, end] : undefined;
}

function shadowFromNode(spPr, colorCtx) {
  const effect = firstChild(spPr, "effectLst");
  const outer = firstChild(effect, "outerShdw");
  if (!outer) return undefined;
  const dist = Number(outer.getAttribute("dist") || 0) / EMU_PER_PX;
  const dir = Number(outer.getAttribute("dir") || 0) / 60000;
  const radians = (dir * Math.PI) / 180;
  return {
    blur: round(Number(outer.getAttribute("blurRad") || 0) / EMU_PER_PX),
    color: colorFromNode(firstColorChild(outer), true, colorCtx) || "#00000080",
    offset: [round(Math.cos(radians) * dist), round(Math.sin(radians) * dist)],
  };
}

function materializeMedia(part, archive, media) {
  if (media.map.has(part)) return media.map.get(part);
  const raw = archive.raw(part);
  const hash = createHash("sha1").update(raw).digest("hex").slice(0, 12);
  const originalExt = extname(part).toLowerCase() || ".bin";
  const fileName = `${hash}${originalExt}`;
  writeFileSync(join(media.root, fileName), raw);
  const result = { src: `media/${fileName}`, part };
  media.map.set(part, result);
  return result;
}

function customGeometry(spPr, fallbackBounds) {
  const cust = firstChild(spPr, "custGeom");
  if (!cust) return null;
  const pathLst = firstChild(cust, "pathLst");
  const paths = childElements(pathLst, "path");
  if (!paths.length) return null;
  let viewW = Number(paths[0].getAttribute("w") || 0);
  let viewH = Number(paths[0].getAttribute("h") || 0);
  if (!(viewW > 0) || !(viewH > 0)) {
    viewW = Math.max(1, Math.round((fallbackBounds[2] || 100) * EMU_PER_PX));
    viewH = Math.max(1, Math.round((fallbackBounds[3] || 100) * EMU_PER_PX));
  }
  const cmds = [];
  for (const p of paths) {
    for (const cmd of childElements(p)) {
      if (cmd.localName === "moveTo") {
        const pt = firstChild(cmd, "pt");
        if (pt) cmds.push(`M${pt.getAttribute("x") || 0} ${pt.getAttribute("y") || 0}`);
      } else if (cmd.localName === "lnTo") {
        const pt = firstChild(cmd, "pt");
        if (pt) cmds.push(`L${pt.getAttribute("x") || 0} ${pt.getAttribute("y") || 0}`);
      } else if (cmd.localName === "cubicBezTo") {
        const pts = childElements(cmd, "pt");
        if (pts.length === 3) {
          cmds.push(
            `C${pts[0].getAttribute("x") || 0} ${pts[0].getAttribute("y") || 0} ` +
            `${pts[1].getAttribute("x") || 0} ${pts[1].getAttribute("y") || 0} ` +
            `${pts[2].getAttribute("x") || 0} ${pts[2].getAttribute("y") || 0}`,
          );
        }
      } else if (cmd.localName === "quadBezTo") {
        const pts = childElements(cmd, "pt");
        if (pts.length === 2) {
          cmds.push(
            `Q${pts[0].getAttribute("x") || 0} ${pts[0].getAttribute("y") || 0} ` +
            `${pts[1].getAttribute("x") || 0} ${pts[1].getAttribute("y") || 0}`,
          );
        }
      } else if (cmd.localName === "close") {
        cmds.push("Z");
      }
    }
  }
  if (!cmds.length) return null;
  return { shapeName: "custom", viewBox: [viewW, viewH], path: cmds.join(" ") };
}

function pptdLineMeta(sp) {
  const nvPr = descendants(firstChild(sp, "nvSpPr"), "nvPr")[0];
  if (!nvPr) return null;
  const lineNode = descendants(nvPr, "line").find(
    (node) => node.namespaceURI === "https://kimi-design.msh.team/pptd/2026" || node.prefix === "pptd",
  );
  if (!lineNode) return null;
  const raw = textOf(lineNode).trim();
  if (!raw) return null;
  try {
    const encoding = (lineNode.getAttribute("encoding") || "").toLowerCase();
    const jsonText = encoding === "base64url" || encoding === "base64"
      ? Buffer.from(raw, encoding === "base64url" ? "base64url" : "base64").toString("utf8")
      : raw;
    const parsed = JSON.parse(jsonText);
    if (
      parsed &&
      Array.isArray(parsed.viewBox) &&
      parsed.viewBox.length === 2 &&
      parsed.viewBox.every((value) => typeof value === "number" && Number.isFinite(value) && value > 0) &&
      typeof parsed.points === "string" &&
      parsed.points.trim().length > 0
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

function customLineGeometry(spPr, fallbackBounds) {
  const cust = firstChild(spPr, "custGeom");
  if (!cust) return null;
  const pathLst = firstChild(cust, "pathLst");
  const paths = childElements(pathLst, "path");
  if (paths.length !== 1) return null;
  const pathNode = paths[0];
  const hasW = pathNode.hasAttribute("w");
  const hasH = pathNode.hasAttribute("h");
  let viewW = Number(pathNode.getAttribute("w") || 0);
  let viewH = Number(pathNode.getAttribute("h") || 0);
  let zeroW = false;
  let zeroH = false;
  if (!hasW && !hasH) {
    viewW = Math.round((fallbackBounds[2] || 0) * EMU_PER_PX);
    viewH = Math.round((fallbackBounds[3] || 0) * EMU_PER_PX);
  }
  if (!(viewW > 0)) {
    viewW = 1;
    zeroW = true;
  }
  if (!(viewH > 0)) {
    viewH = 1;
    zeroH = true;
  }
  const cmds = childElements(pathNode);
  if (!cmds.length || cmds[0].localName !== "moveTo") return null;
  const pts = [];
  const pushPoint = (pt) => {
    const rawX = pt.getAttribute("x") || "0";
    const rawY = pt.getAttribute("y") || "0";
    const x = zeroW && Number(rawX) === 0 ? "0.5" : rawX;
    const y = zeroH && Number(rawY) === 0 ? "0.5" : rawY;
    pts.push(`${x},${y}`);
  };
  for (let i = 0; i < cmds.length; i += 1) {
    const cmd = cmds[i];
    if (cmd.localName === "moveTo") {
      if (i > 0) return null;
      const pt = firstChild(cmd, "pt");
      if (!pt) return null;
      pushPoint(pt);
    } else if (cmd.localName === "lnTo") {
      const pt = firstChild(cmd, "pt");
      if (!pt) return null;
      pushPoint(pt);
    } else if (cmd.localName === "cubicBezTo" || cmd.localName === "quadBezTo") {
      const bezPts = childElements(cmd, "pt");
      if (!bezPts.length) return null;
      for (const pt of bezPts) pushPoint(pt);
    } else {
      return null;
    }
  }
  if (pts.length < 2) return null;
  return { viewBox: [viewW, viewH], points: pts.join(" "), curve: "sharp" };
}

function fontFromRun(rPr) {
  const latin = firstChild(rPr, "latin")?.getAttribute("typeface") || "";
  const ea = firstChild(rPr, "ea")?.getAttribute("typeface") || "";
  if (latin && ea && latin !== ea) return `${latin}, ${ea}`;
  return latin || ea || undefined;
}

function runStyle(rPr, archive, slidePath, colorCtx) {
  if (!rPr) return {};
  const fill = firstChild(rPr, "solidFill");
  const { color, alpha } = colorAndAlpha(firstColorChild(fill), colorCtx);
  const highlight = firstChild(rPr, "highlight");
  const highlightColor = firstColorChild(highlight);
  const style = {};
  if (color) style.color = color;
  if (highlightColor) style.backgroundColor = colorFromNode(highlightColor, true, colorCtx);
  if (alpha !== null && alpha < 1) style.opacity = round(alpha);
  const size = Number(rPr.getAttribute("sz") || 0);
  if (size) style.fontSize = round(size / 100);
  const font = fontFromRun(rPr);
  if (font) style.fontFamily = font;
  if (rPr.getAttribute("b") === "1") style.bold = true;
  if (rPr.getAttribute("i") === "1") style.italic = true;
  if (rPr.getAttribute("u") && rPr.getAttribute("u") !== "none") style.underline = true;
  if (rPr.getAttribute("strike") && rPr.getAttribute("strike") !== "noStrike") style.strike = true;
  const spacing = Number(rPr.getAttribute("spc") || 0);
  if (spacing) style.letterSpacing = round(spacing / 100);
  const hlink = firstChild(rPr, "hlinkClick");
  const linkId = relId(hlink);
  if (linkId) {
    const rel = archive.relatedPart(slidePath, linkId);
    if (rel?.external) style.href = rel.target;
  }
  return style;
}

function spanFromRun(run, archive, slidePath, colorCtx) {
  const text = allText(run);
  if (!text) return "";
  const style = runStyle(firstChild(run, "rPr"), archive, slidePath, colorCtx);
  const attrs = [];
  if (style.color) attrs.push(`color: ${style.color}`);
  if (style.backgroundColor) attrs.push(`background-color: ${style.backgroundColor}`);
  if (style.fontSize) attrs.push(`font-size: ${style.fontSize}px`);
  if (style.fontFamily) attrs.push(`font-family: ${style.fontFamily}`);
  if (style.letterSpacing) attrs.push(`letter-spacing: ${style.letterSpacing}px`);
  let content = htmlEscape(text);
  if (style.bold) content = `<strong>${content}</strong>`;
  if (style.italic) content = `<em>${content}</em>`;
  if (style.underline) content = `<u>${content}</u>`;
  if (style.strike) content = `<s>${content}</s>`;
  const baseline = Number(firstChild(run, "rPr")?.getAttribute("baseline") || 0);
  if (baseline > 0) content = `<sup>${content}</sup>`;
  else if (baseline < 0) content = `<sub>${content}</sub>`;
  if (style.href) content = `<a href="${htmlEscape(style.href)}">${content}</a>`;
  return attrs.length ? `<span style="${attrs.join("; ")}">${content}</span>` : content;
}

function paragraphHtml(paragraph, archive, slidePath, inherited, colorCtx) {
  const pPr = firstChild(paragraph, "pPr");
  const runs = childElements(paragraph).filter((child) => ["r", "br", "fld"].includes(child.localName));
  let text = "";
  for (const run of runs) {
    if (run.localName === "br") text += "<br/>";
    else text += spanFromRun(run, archive, slidePath, colorCtx);
  }
  if (!text) {
    const end = firstChild(paragraph, "endParaRPr");
    const endText = textOf(end);
    if (endText) text = htmlEscape(endText);
  }
  const styles = [];
  const align = ALIGN[pPr?.getAttribute("algn")] || inherited?.align;
  if (align) styles.push(`text-align: ${align}`);
  const lnSpc = firstChild(pPr, "lnSpc");
  const pct = firstChild(lnSpc, "spcPct")?.getAttribute("val");
  const points = firstChild(lnSpc, "spcPts")?.getAttribute("val");
  if (pct && round(Number(pct) / 100000) !== 1.2) styles.push(`line-height: ${round(Number(pct) / 100000)}`);
  else if (points) styles.push(`line-height: ${round(Number(points) / 100)}px`);
  const bullet = firstChild(pPr, "buChar");
  const autoBullet = firstChild(pPr, "buAutoNum");
  const indent = Number(pPr?.getAttribute("marL") || 0) / EMU_PER_PX;
  if (indent) styles.push(`margin-left: ${round(indent)}px`);
  if (bullet || autoBullet) {
    const marker = autoBullet ? `${autoBullet.getAttribute("startAt") || "1"}. ` : "";
    text = `${marker}${text}`;
  }
  return `<p${styles.length ? ` style="${styles.join("; ")}"` : ""}>${text}</p>`;
}

function textContent(txBody, archive, slidePath, colorCtx) {
  if (!txBody) return null;
  const bodyPr = firstChild(txBody, "bodyPr");
  const paragraphs = childElements(txBody, "p");
  const firstRun = descendants(txBody, "r")[0];
  const firstStyle = runStyle(firstRun ? firstChild(firstRun, "rPr") : null, archive, slidePath, colorCtx);
  const inheritedAlign = ALIGN[firstChild(paragraphs[0], "pPr")?.getAttribute("algn")] || "left";
  const anchor = ANCHOR[bodyPr?.getAttribute("anchor")] || "top";
  const html = paragraphs
    .map((paragraph) => paragraphHtml(paragraph, archive, slidePath, { align: inheritedAlign }, colorCtx))
    .join("");
  const content = { text: html || "<p></p>", wrap: bodyPr?.getAttribute("wrap") !== "none" };
  if (firstStyle.color) content.color = firstStyle.color;
  if (firstStyle.fontSize) content.fontSize = firstStyle.fontSize;
  if (firstStyle.fontFamily) content.fontFamily = firstStyle.fontFamily;
  if (firstStyle.letterSpacing) content.letterSpacing = firstStyle.letterSpacing;
  if (firstStyle.opacity !== undefined) content.opacity = firstStyle.opacity;
  if (firstStyle.bold) content.bold = true;
  if (firstStyle.italic) content.italic = true;
  if (inheritedAlign !== "left" || anchor !== "top") content.align = [inheritedAlign, anchor];
  return content;
}

function convertShapeOrText(sp, context, matrix) {
  const cNvPr = descendants(sp, "cNvPr")[0];
  const id = cNvPr?.getAttribute("name") || `shape-${cNvPr?.getAttribute("id") || context.nextId()}`;
  const spPr = firstChild(sp, "spPr");
  const xfrm = readXfrm(spPr);
  const bounds = boundsFromMatrix(matrix, xfrm, context.pxPerEmu);
  const txBody = firstChild(sp, "txBody");
  const content = txBody ? textContent(txBody, context.archive, context.slidePath, context.colorCtx) : null;
  const contentOpacity = content?.opacity;
  if (content && "opacity" in content) delete content.opacity;

  const hasText = Boolean(content && content.text.replace(/<[^>]+>/g, "").trim());
  const ln = firstChild(spPr, "ln");
  const fill = fillFromNode(spPr, context.archive, context.slidePath, context.media, context.colorCtx);
  const border = borderFromNode(ln, context.colorCtx);
  const shadow = shadowFromNode(spPr, context.colorCtx);
  const rotation = xfrm?.rot ? round(xfrm.rot) : undefined;
  const flip = xfrm && (xfrm.flipH || xfrm.flipV) ? [xfrm.flipH, xfrm.flipV] : undefined;
  const cust = customGeometry(spPr, bounds);
  const prst = firstChild(spPr, "prstGeom")?.getAttribute("prst") || "rect";
  const hasVisualShape = Boolean(fill || border || shadow || cust || (prst && prst !== "rect"));

  if (descendants(spPr, "scene3d").length || descendants(spPr, "sp3d").length) {
    context.warnings.add("3d-effects");
  }

  // Pure text box (no shape fill/border/shadow/non-rect geometry)
  if (hasText && !hasVisualShape) {
    return [{
      elementId: id,
      elementType: "text",
      bounds,
      ...(rotation ? { rotation } : {}),
      ...(contentOpacity !== undefined ? { opacity: contentOpacity } : {}),
      content,
    }];
  }

  // Line shapes: round-tripped <pptd:line> metadata or open single-subpath <a:custGeom> stroke
  const lineMeta = !hasText && !fill ? pptdLineMeta(sp) : null;
  const openCustLine = !hasText && !fill && border && !lineMeta ? customLineGeometry(spPr, bounds) : null;
  if (lineMeta || openCustLine) {
    let [lx, ly, lw, lh] = bounds;
    if (lw <= 0) {
      lx = Math.max(0, round(lx - 0.5));
      lw = 1;
    }
    if (lh <= 0) {
      ly = Math.max(0, round(ly - 0.5));
      lh = 1;
    }
    const { border: lineBorder, opacity: lineOpacity } = lineBorderAndOpacity(ln, context.colorCtx);
    const lineData = lineMeta || openCustLine;
    const curve = ["sharp", "round", "smooth"].includes(lineData.curve) ? lineData.curve : undefined;
    const arrow = normalizeArrowPair(lineMeta?.arrow) || arrowsFromLine(ln);
    return [{
      elementId: id,
      elementType: "line",
      bounds: [lx, ly, lw, lh],
      ...(rotation ? { rotation } : {}),
      ...(lineOpacity !== undefined ? { opacity: lineOpacity } : {}),
      ...(flip ? { flip } : {}),
      viewBox: lineData.viewBox,
      points: lineData.points,
      ...(curve ? { curve } : {}),
      ...(arrow ? { arrow } : {}),
      ...(lineBorder ? { border: lineBorder } : {}),
      ...(shadow ? { shadow } : {}),
    }];
  }

  const adjustments = childElements(firstChild(firstChild(spPr, "prstGeom"), "avLst"), "gd")
    .map((guide) => {
      const formula = guide.getAttribute("fmla") || "";
      const match = formula.match(/^val\s+(-?\d+(?:\.\d+)?)$/);
      return match ? Number(match[1]) : null;
    })
    .filter((value) => value !== null);

  const shapeEl = {
    elementId: hasText ? `${id}-shape` : id,
    elementType: "shape",
    bounds,
    ...(cust ? cust : { shapeName: prst === "line" ? "rect" : prst }),
    ...(!cust && adjustments.length ? { adjustments } : {}),
    ...(rotation ? { rotation } : {}),
    ...(flip ? { flip } : {}),
    ...(fill ? { fill } : {}),
    ...(border ? { border } : {}),
    ...(shadow ? { shadow } : {}),
  };

  if (!hasText) {
    // Empty text box with no visual shape is still preserved if explicitly a text placeholder without fill
    if (!hasVisualShape && content) {
      return [{ elementId: id, elementType: "text", bounds, content }];
    }
    return [shapeEl];
  }

  // Shape WITH fill/border/non-rect geometry AND text -> emit both shape + overlaid text (matches kimi-slides oracle!)
  return [
    shapeEl,
    {
      elementId: `${id}-text`,
      elementType: "text",
      bounds,
      ...(rotation ? { rotation } : {}),
      ...(contentOpacity !== undefined ? { opacity: contentOpacity } : {}),
      content,
    },
  ];
}

function convertPicture(pic, context, matrix) {
  const cNvPr = descendants(pic, "cNvPr")[0];
  const id = cNvPr?.getAttribute("name") || `image-${cNvPr?.getAttribute("id") || context.nextId()}`;
  const spPr = firstChild(pic, "spPr");
  const xfrm = readXfrm(spPr);
  const bounds = boundsFromMatrix(matrix, xfrm, context.pxPerEmu);
  const blipFill = firstChild(pic, "blipFill");
  const blip = descendants(blipFill, "blip")[0];
  const rel = context.archive.relatedPart(context.slidePath, relEmbed(blip));
  if (!rel || rel.external || !context.archive.has(rel.target)) return [];
  const media = materializeMedia(rel.target, context.archive, context.media);

  const rotation = xfrm?.rot ? round(xfrm.rot) : undefined;
  const flip = xfrm && (xfrm.flipH || xfrm.flipV) ? [xfrm.flipH, xfrm.flipV] : undefined;
  const border = borderFromNode(firstChild(spPr, "ln"), context.colorCtx);
  const shadow = shadowFromNode(spPr, context.colorCtx);

  const srcRect = firstChild(blipFill, "srcRect");
  let crop;
  if (srcRect) {
    const l = round(Number(srcRect.getAttribute("l") || 0) / 100000);
    const t = round(Number(srcRect.getAttribute("t") || 0) / 100000);
    const r = round(Number(srcRect.getAttribute("r") || 0) / 100000);
    const b = round(Number(srcRect.getAttribute("b") || 0) / 100000);
    if (l || t || r || b) crop = [l, t, r, b];
  }

  let cropShape;
  const cust = customGeometry(spPr, bounds);
  const prst = firstChild(spPr, "prstGeom")?.getAttribute("prst");
  if (cust) {
    cropShape = cust;
  } else if (prst && prst !== "rect") {
    cropShape = { shapeName: prst };
  }

  return [{
    elementId: id,
    elementType: "image",
    bounds,
    src: media.src,
    fit: { mode: "cover" },
    ...(rotation ? { rotation } : {}),
    ...(flip ? { flip } : {}),
    ...(crop ? { crop } : {}),
    ...(cropShape ? { cropShape } : {}),
    ...(border ? { border } : {}),
    ...(shadow ? { shadow } : {}),
  }];
}

function convertConnector(connector, context, matrix) {
  const cNvPr = descendants(connector, "cNvPr")[0];
  const id = cNvPr?.getAttribute("name") || `line-${cNvPr?.getAttribute("id") || context.nextId()}`;
  const spPr = firstChild(connector, "spPr");
  const xfrm = readXfrm(spPr);
  const bounds = boundsFromMatrix(matrix, xfrm, context.pxPerEmu);
  const ln = firstChild(spPr, "ln");
  const { border: parsedBorder, opacity } = lineBorderAndOpacity(ln, context.colorCtx);
  const border = parsedBorder || { style: "solid", width: 1, color: "#000000" };
  const prst = firstChild(spPr, "prstGeom")?.getAttribute("prst") || "line";

  const [x, y, rawW, rawH] = bounds;
  const width = Math.max(rawW, 1);
  const height = Math.max(rawH, 1);

  const flipH = Boolean(xfrm?.flipH);
  const flipV = Boolean(xfrm?.flipV);
  let x1 = flipH ? width : 0;
  let y1 = flipV ? height : 0;
  let x2 = flipH ? 0 : width;
  let y2 = flipV ? 0 : height;

  if (rawH <= 1.5 && rawW > 1.5) {
    y1 = round(height / 2);
    y2 = round(height / 2);
  } else if (rawW <= 1.5 && rawH > 1.5) {
    x1 = round(width / 2);
    x2 = round(width / 2);
  }

  let curve = "sharp";
  let points = `${x1},${y1} ${x2},${y2}`;
  if (prst.startsWith("curvedConnector")) {
    curve = "smooth";
    points = `${x1},${y1} ${round((x1 + x2) / 2)},${y1} ${round((x1 + x2) / 2)},${y2} ${x2},${y2}`;
  } else if (prst.startsWith("bentConnector")) {
    curve = "sharp";
    points = `${x1},${y1} ${round((x1 + x2) / 2)},${y1} ${round((x1 + x2) / 2)},${y2} ${x2},${y2}`;
  }

  const arrow = arrowsFromLine(ln);

  return [{
    elementId: id,
    elementType: "line",
    bounds: [x, y, width, height],
    ...(opacity !== undefined ? { opacity } : {}),
    viewBox: [width, height],
    points,
    curve,
    ...(arrow ? { arrow } : {}),
    border,
  }];
}

function normalizeRatios(values) {
  const sum = values.reduce((a, b) => a + b, 0) || 1;
  const ratios = values.map((v) => round(v / sum));
  if (ratios.length > 0) {
    const partial = ratios.slice(0, -1).reduce((a, b) => a + b, 0);
    ratios[ratios.length - 1] = round(Math.max(0.01, 1 - partial));
  }
  return ratios;
}

function tableFromGraphicFrame(frame, context, matrix) {
  const cNvPr = descendants(frame, "cNvPr")[0];
  const id = cNvPr?.getAttribute("name") || `table-${cNvPr?.getAttribute("id") || context.nextId()}`;
  const xfrm = readXfrm(frame);
  const bounds = boundsFromMatrix(matrix, xfrm, context.pxPerEmu);
  const tbl = descendants(frame, "tbl")[0];
  if (!tbl) return [];
  const grid = firstChild(tbl, "tblGrid");
  const widths = childElements(grid, "gridCol").map((node) => Number(node.getAttribute("w") || 0));
  const trs = childElements(tbl, "tr");
  const heights = trs.map((node) => Number(node.getAttribute("h") || 0));

  // Track merged-cell coverage and omit covered (hMerge / vMerge) cells per pptd.md spec!
  const rows = trs.map((tr) => {
    const rowCells = [];
    for (const tc of childElements(tr, "tc")) {
      if (tc.getAttribute("hMerge") === "1" || tc.getAttribute("vMerge") === "1") continue;
      const txBody = firstChild(tc, "txBody");
      const paragraphs = txBody ? childElements(txBody, "p") : [];
      const firstRun = txBody ? descendants(txBody, "r")[0] : null;
      const style = runStyle(firstRun ? firstChild(firstRun, "rPr") : null, context.archive, context.slidePath, context.colorCtx);
      const html = paragraphs.length
        ? paragraphs.map((p) => paragraphHtml(p, context.archive, context.slidePath, {}, context.colorCtx)).join("")
        : htmlEscape(allText(tc));
      const tcPr = firstChild(tc, "tcPr");
      const fill = firstChild(tcPr, "solidFill");
      const fillColor = firstColorChild(fill);
      const cell = {
        text: html || allText(tc),
        ...(style.color ? { color: style.color } : {}),
        ...(style.fontSize ? { fontSize: style.fontSize } : {}),
        ...(style.fontFamily ? { fontFamily: style.fontFamily } : {}),
        ...(style.bold ? { bold: true } : {}),
        ...(style.italic ? { italic: true } : {}),
        ...(style.backgroundColor ? { backgroundColor: style.backgroundColor } : {}),
        ...(fillColor ? { fill: { type: "solid", color: colorFromNode(fillColor, true, context.colorCtx) } } : {}),
      };
      const colSpan = Number(tc.getAttribute("gridSpan") || 1);
      const rowSpan = Number(tc.getAttribute("rowSpan") || 1);
      if (colSpan > 1) cell.colSpan = colSpan;
      if (rowSpan > 1) cell.rowSpan = rowSpan;
      rowCells.push(cell);
    }
    return rowCells;
  });

  return [{
    elementId: id,
    elementType: "table",
    bounds,
    columnWidths: normalizeRatios(widths),
    rowHeights: normalizeRatios(heights),
    rows,
  }];
}

function chartFromGraphicFrame(frame, context, matrix) {
  const cNvPr = descendants(frame, "cNvPr")[0];
  const id = cNvPr?.getAttribute("name") || `chart-${cNvPr?.getAttribute("id") || context.nextId()}`;
  const xfrm = readXfrm(frame);
  const bounds = boundsFromMatrix(matrix, xfrm, context.pxPerEmu);
  const chartRef = descendants(frame, "chart")[0];
  const rel = context.archive.relatedPart(context.slidePath, relId(chartRef));
  if (!rel || rel.external || !context.archive.has(rel.target)) return [];
  const chartDoc = context.archive.xml(rel.target).documentElement;
  const plotArea = descendants(chartDoc, "plotArea")[0];
  const chartNode = childElements(plotArea).find((node) => /Chart$/.test(node.localName));
  if (!chartNode) return [];

  const typeMap = {
    barChart: "bar", bar3DChart: "bar",
    lineChart: "line", line3DChart: "line",
    areaChart: "area", area3DChart: "area",
    pieChart: "pie", pie3DChart: "pie", doughnutChart: "pie", ofPieChart: "pie",
    radarChart: "radar",
    scatterChart: "scatter",
    bubbleChart: "bubble",
    candlestickChart: "candlestick", stockChart: "candlestick",
  };
  const chartType = typeMap[chartNode.localName] || "bar";
  const isDoughnut = chartNode.localName === "doughnutChart";
  const isHorizontalBar = chartType === "bar" && firstChild(chartNode, "barDir")?.getAttribute("val") === "bar";
  const grouping = firstChild(chartNode, "grouping")?.getAttribute("val");
  const stackMode = grouping === "stacked" ? "value" : grouping === "percentStacked" ? "percent" : undefined;

  const titleNode = firstChild(firstChild(chartDoc, "chart"), "title");
  const titleText = titleNode ? allText(titleNode).trim() : "";

  const seriesNodes = childElements(chartNode, "ser");
  const seriesData = seriesNodes.map((ser, index) => {
    const nameNode = descendants(ser, "tx")[0];
    const cachedName = nameNode ? descendants(nameNode, "v").map((node) => node.textContent || "").join("") : "";
    const name = cachedName || `Series ${index + 1}`;
    const categories = descendants(ser, "cat")[0] || descendants(ser, "xVal")[0];
    const values = descendants(ser, "val")[0] || descendants(ser, "yVal")[0];
    const sizes = descendants(ser, "bubbleSize")[0];
    const catValues = categories ? descendants(categories, "v").map((node) => node.textContent || "") : [];
    const numValues = values ? descendants(values, "v").map((node) => Number(node.textContent || 0)) : [];
    const sizeValues = sizes ? descendants(sizes, "v").map((node) => Number(node.textContent || 0)) : [];
    const spPr = firstChild(ser, "spPr");
    const solid = firstChild(spPr, "solidFill");
    const lnSolid = firstChild(firstChild(spPr, "ln"), "solidFill");
    const colorNode = firstColorChild(solid) || firstColorChild(lnSolid);
    const pointColors = childElements(ser, "dPt").map((point) => {
      const pointSolid = firstChild(firstChild(point, "spPr"), "solidFill");
      return colorFromNode(firstColorChild(pointSolid), true, context.colorCtx);
    }).filter(Boolean);
    const dataLabels = firstChild(ser, "dLbls");
    const showValue = firstChild(dataLabels, "showVal")?.getAttribute("val") === "1";
    const showPercent = firstChild(dataLabels, "showPercent")?.getAttribute("val") === "1";
    const showCategory = firstChild(dataLabels, "showCatName")?.getAttribute("val") === "1";
    return {
      name,
      categories: catValues,
      values: numValues,
      sizes: sizeValues,
      color: colorFromNode(colorNode, true, context.colorCtx),
      pointColors,
      dataLabels: showValue || showPercent || showCategory
        ? { show: true, ...(showPercent ? { content: "percentage" } : showCategory ? { content: "category" } : { content: "value" }) }
        : undefined,
    };
  });

  let data;
  let series;
  if (chartType === "pie") {
    const first = seriesData[0] || { categories: [], values: [] };
    data = {
      cols: ["category", "value"],
      rows: first.categories.map((category, index) => [category, first.values[index] ?? null]),
    };
    const holeSize = Number(firstChild(chartNode, "holeSize")?.getAttribute("val") || (isDoughnut ? 50 : 0));
    series = [{
      type: "pie",
      encode: { category: "category", value: "value" },
      name: first.name,
      ...(isDoughnut ? { innerRadius: round(Math.max(0.1, Math.min(0.9, holeSize / 100))) } : {}),
      ...(first.pointColors.length ? { fill: first.pointColors } : first.color ? { fill: first.color } : {}),
      ...(first.dataLabels ? { dataLabels: first.dataLabels } : {}),
    }];
  } else if (chartType === "scatter" || chartType === "bubble") {
    const cols = [];
    const maxLen = Math.max(0, ...seriesData.map((s) => Math.max(s.categories.length, s.values.length)));
    series = seriesData.map((item, idx) => {
      const xCol = seriesData.length === 1 ? "x" : `x_${idx + 1}`;
      const yCol = seriesData.length === 1 ? "y" : `y_${idx + 1}`;
      const sCol = seriesData.length === 1 ? "size" : `size_${idx + 1}`;
      cols.push(xCol, yCol);
      if (chartType === "bubble") cols.push(sCol);
      return {
        type: chartType,
        encode: chartType === "bubble" ? { x: xCol, y: yCol, size: sCol } : { x: xCol, y: yCol },
        name: item.name,
        ...(item.color ? { fill: item.color } : {}),
        ...(item.dataLabels ? { dataLabels: item.dataLabels } : {}),
      };
    });
    const rows = [];
    for (let r = 0; r < maxLen; r += 1) {
      const row = [];
      for (const item of seriesData) {
        row.push(r < item.categories.length ? Number(item.categories[r]) : null);
        row.push(r < item.values.length ? item.values[r] : null);
        if (chartType === "bubble") row.push(r < item.sizes.length ? item.sizes[r] : null);
      }
      rows.push(row);
    }
    data = { cols, rows };
  } else if (chartType === "radar") {
    const categories = seriesData[0]?.categories || [];
    const cols = ["category", ...seriesData.map((item) => item.name)];
    data = {
      cols,
      rows: categories.map((category, rowIndex) => [category, ...seriesData.map((item) => item.values[rowIndex] ?? null)]),
    };
    series = seriesData.map((item) => ({
      type: "radar",
      encode: { category: "category", y: item.name },
      name: item.name,
      ...(item.color ? { lineColor: item.color } : {}),
      ...(item.dataLabels ? { dataLabels: item.dataLabels } : {}),
    }));
  } else {
    const categories = seriesData[0]?.categories || [];
    const cols = ["category", ...seriesData.map((item) => item.name)];
    data = {
      cols,
      rows: categories.map((category, rowIndex) => [category, ...seriesData.map((item) => item.values[rowIndex] ?? null)]),
    };
    series = seriesData.map((item) => ({
      type: chartType,
      encode: isHorizontalBar ? { x: item.name, y: "category" } : { x: "category", y: item.name },
      name: item.name,
      ...(stackMode ? { stack: stackMode } : {}),
      ...(item.color ? (chartType === "line" || chartType === "area" ? { lineColor: item.color } : { fill: item.color }) : {}),
      ...(item.dataLabels ? { dataLabels: item.dataLabels } : {}),
    }));
  }

  const legendNode = descendants(chartDoc, "legend")[0];
  return [{
    elementId: id,
    elementType: "chart",
    bounds,
    ...(titleText ? { title: titleText } : {}),
    data,
    series,
    ...(legendNode ? { legend: true } : {}),
  }];
}

function convertSpTreeChildren(spTree, context, matrix, output) {
  for (const child of childElements(spTree)) {
    if (child.localName === "grpSp") {
      const xfrm = readXfrm(firstChild(child, "grpSpPr"));
      const nextMatrix = multiply(matrix, childXfrmMatrix(xfrm));
      convertSpTreeChildren(child, context, nextMatrix, output);
      continue;
    }
    if (child.localName === "cxnSp") {
      output.push(...convertConnector(child, context, matrix));
      continue;
    }
    if (child.localName === "sp") {
      output.push(...convertShapeOrText(child, context, matrix));
      continue;
    }
    if (child.localName === "pic") {
      output.push(...convertPicture(child, context, matrix));
      continue;
    }
    if (child.localName === "graphicFrame") {
      if (descendants(child, "tbl").length) output.push(...tableFromGraphicFrame(child, context, matrix));
      else if (descendants(child, "chart").length) output.push(...chartFromGraphicFrame(child, context, matrix));
      else if (descendants(child, "relIds").length) context.warnings.add("smartArt");
      else if (descendants(child, "oleObj").length) context.warnings.add("oleObj");
    }
  }
}

function readClrMap(node) {
  if (!node) return null;
  const map = {};
  for (const key of ["bg1", "tx1", "bg2", "tx2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"]) {
    const val = node.getAttribute(key);
    if (val) map[key] = val;
  }
  return Object.keys(map).length ? map : null;
}

function resolveSlideHierarchy(archive, slidePath) {
  const slideRels = archive.relationships(slidePath);
  const layoutRel = slideRels.find((r) => !r.external && /\/slideLayout$/.test(r.type) && archive.has(r.part));
  const layoutPath = layoutRel?.part || null;
  let masterPath = null;
  if (layoutPath) {
    const layoutRels = archive.relationships(layoutPath);
    const masterRel = layoutRels.find((r) => !r.external && /\/slideMaster$/.test(r.type) && archive.has(r.part));
    masterPath = masterRel?.part || null;
  }
  const notesRel = slideRels.find((r) => !r.external && /\/notesSlide$/.test(r.type) && archive.has(r.part));
  return { layoutPath, masterPath, notesPath: notesRel?.part || null };
}

function backgroundFromPart(archive, partPath, media, colorCtx) {
  if (!partPath || !archive.has(partPath)) return undefined;
  const doc = archive.xml(partPath).documentElement;
  const bg = descendants(doc, "bg")[0];
  if (!bg) return undefined;
  const bgPr = firstChild(bg, "bgPr");
  if (bgPr) return fillFromNode(bgPr, archive, partPath, media, colorCtx);
  const bgRef = firstChild(bg, "bgRef");
  if (bgRef) {
    const c = colorFromNode(firstColorChild(bgRef), true, colorCtx);
    if (c) return { type: "solid", color: c };
  }
  return undefined;
}

function extractNotes(archive, notesPath) {
  if (!notesPath || !archive.has(notesPath)) return undefined;
  const doc = archive.xml(notesPath).documentElement;
  const lines = [];
  for (const sp of descendants(doc, "sp")) {
    const ph = descendants(sp, "ph")[0];
    if (ph && ph.getAttribute("type") === "sldNum") continue;
    const txBody = firstChild(sp, "txBody");
    if (!txBody) continue;
    for (const p of childElements(txBody, "p")) {
      const t = allText(p).trim();
      if (t) lines.push(t);
    }
  }
  return lines.length ? lines.join("\n") : undefined;
}

function themeFromArchive(archive) {
  const themePart = ["ppt/theme/theme1.xml"].find((part) => archive.has(part)) || null;
  if (!themePart) return {};
  const doc = archive.xml(themePart).documentElement;
  const themeElements = descendants(doc, "themeElements")[0];
  const clrScheme = firstChild(themeElements, "clrScheme");
  const colors = {};
  for (const node of childElements(clrScheme)) {
    const colorNode = childElements(node)[0];
    if (colorNode) {
      const color = colorFromNode(colorNode, false, null);
      if (color) colors[node.localName] = color;
    }
  }
  return { colors };
}

function titleFromArchive(archive) {
  if (!archive.has("docProps/core.xml")) return undefined;
  const doc = archive.xml("docProps/core.xml").documentElement;
  const title = descendants(doc, "title")[0]?.textContent?.trim();
  return title || undefined;
}

function slideSize(archive) {
  const presentation = archive.xml("ppt/presentation.xml").documentElement;
  const size = descendants(presentation, "sldSz")[0];
  const cx = Number(size?.getAttribute("cx") || 12192000);
  const cy = Number(size?.getAttribute("cy") || 6858000);
  const ratio = cx / cy;
  let widthPx = 960;
  if (Math.abs(ratio - 4 / 3) < 0.02) widthPx = 720;
  const heightPx = Math.round(widthPx / ratio);
  return { cx, cy, widthPx, heightPx, pxPerEmu: widthPx / cx };
}

export function convertPptx(inputPath, options = {}) {
  const input = resolve(inputPath);
  if (extname(input).toLowerCase() !== ".pptx") throw new Error("convert only supports .pptx input");
  const output = options.output || join(dirname(input), basename(input, extname(input)));
  mkdirSync(output, { recursive: true });
  mkdirSync(join(output, "pages"), { recursive: true });
  mkdirSync(join(output, "media"), { recursive: true });

  const archive = new PptxArchive(input);
  const size = slideSize(archive);
  const theme = themeFromArchive(archive);
  const media = { root: join(output, "media"), map: new Map() };
  const pagePaths = [];
  const warnings = new Set(addinMarkers(archive));

  // Strictly follow presentation order (p:sldIdLst), never presentation.xml.rels order!
  const slides = showOrder(archive);

  for (let index = 0; index < slides.length; index += 1) {
    const slidePath = slides[index];
    const slideDoc = archive.xml(slidePath).documentElement;
    const { layoutPath, masterPath, notesPath } = resolveSlideHierarchy(archive, slidePath);

    const masterClrMap = masterPath ? readClrMap(descendants(archive.xml(masterPath).documentElement, "clrMap")[0]) : null;
    const slideOvr = descendants(slideDoc, "overrideClrMapping")[0];
    const clrMap = readClrMap(slideOvr) || masterClrMap || { bg1: "lt1", tx1: "dk1", bg2: "lt2", tx2: "dk2" };
    const colorCtx = { themeColors: theme.colors || {}, clrMap };

    const spTree = descendants(slideDoc, "spTree")[0];
    const elements = [];
    let idCounter = 1;
    const context = {
      archive,
      slidePath,
      pxPerEmu: size.pxPerEmu,
      media,
      colorCtx,
      warnings,
      nextId: () => idCounter++,
    };
    if (spTree) convertSpTreeChildren(spTree, context, identity, elements);

    const background =
      backgroundFromPart(archive, slidePath, media, colorCtx) ||
      backgroundFromPart(archive, layoutPath, media, colorCtx) ||
      backgroundFromPart(archive, masterPath, media, colorCtx);
    const notes = extractNotes(archive, notesPath);

    const page = {
      pageType: "content",
      ...(background ? { background } : {}),
      ...(notes ? { notes } : {}),
      elements,
    };
    const pageFile = join(output, "pages", `page-${index + 1}.page`);
    writeFileSync(pageFile, stringifyYaml(page, { lineWidth: 0 }));
    pagePaths.push(`pages/page-${index + 1}.page`);
  }

  const title = titleFromArchive(archive);
  const manifest = {
    version: "v2",
    ...(title ? { title } : {}),
    ...(Object.keys(theme).length ? { theme } : {}),
    size: [size.widthPx, size.heightPx],
    pages: pagePaths,
  };
  const manifestPath = join(output, "presentation.pptd");
  writeFileSync(manifestPath, stringifyYaml(manifest, { lineWidth: 0 }));
  return {
    output,
    manifest: manifestPath,
    slides: pagePaths.length,
    size: manifest.size,
    warnings: [...warnings],
  };
}
