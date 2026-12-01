import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

const ELEMENT_TYPES = new Set(["text", "shape", "line", "image", "icon", "table", "chart"]);
const ANIMATION_EFFECTS = new Set([
  "appear", "fade-in", "fly-in", "zoom-in", "wipe-in", "float-in", "peek-in", "rise-in",
  "pulse", "grow-shrink", "spin", "teeter", "fill-color", "transparency", "color-pulse",
  "disappear", "fade-out", "fly-out", "zoom-out", "wipe-out", "float-out", "motion-path",
]);
const ANIMATION_TRIGGERS = new Set(["onClick", "withPrevious", "afterPrevious"]);
const ANIMATION_EASINGS = new Set(["linear", "ease-in", "ease-out", "ease-in-out"]);
const CHART_TYPES = new Set([
  "bar", "line", "area", "scatter", "bubble", "candlestick", "pie", "radar",
  "waterfall", "heatmap", "treemap", "sunburst", "sankey",
]);
const PAGE_FIELDS = new Set(["pageType", "background", "notes", "elements", "animations"]);
const ROOT_FIELDS = new Set(["version", "title", "customFonts", "size", "theme", "pages", "pptdFileName"]);
const COMMON_ELEMENT_FIELDS = new Set(["elementId", "elementType", "bounds", "rotation", "opacity", "flip"]);
const ELEMENT_FIELDS = {
  text: new Set([...COMMON_ELEMENT_FIELDS, "content"]),
  shape: new Set([...COMMON_ELEMENT_FIELDS, "shapeName", "adjustments", "viewBox", "path", "fill", "border", "shadow"]),
  line: new Set([...COMMON_ELEMENT_FIELDS, "viewBox", "points", "curve", "arrow", "border", "shadow"]),
  image: new Set([...COMMON_ELEMENT_FIELDS, "src", "cropShape", "fit", "crop", "border", "shadow"]),
  icon: new Set([...COMMON_ELEMENT_FIELDS, "iconName", "fill", "border", "shadow"]),
  table: new Set([...COMMON_ELEMENT_FIELDS, "columnWidths", "rowHeights", "rows", "style", "fill", "shadow"]),
  chart: new Set([...COMMON_ELEMENT_FIELDS, "data", "series", "seriesDefaults", "xAxis", "yAxis", "barWidth", "barGap", "categoryGap", "spokeAxis", "title", "legend", "dataLabels", "fontFamily", "fill", "border", "shadow"]),
};
const TEXT_FIELDS = new Set([
  "text", "style", "color", "fontSize", "fontFamily", "bold", "italic", "backgroundColor",
  "lineHeight", "lineHeightPx", "letterSpacing", "marginTop", "textDirection", "wrap",
  "align", "gradient", "shadow",
]);
const PAGE_TYPES = new Set(["cover", "table_of_contents", "chapter", "content", "final"]);
const ANIMATION_DIRECTIONS = new Set(["up", "down", "left", "right"]);
const CHART_DATALABELS_CONTENT = {
  bar: new Set(["value"]),
  line: new Set(["value"]),
  area: new Set(["value"]),
  scatter: new Set(["value"]),
  bubble: new Set(["value"]),
  candlestick: new Set(["value"]),
  pie: new Set(["value", "percentage", "category"]),
  radar: new Set(["value"]),
  waterfall: new Set(["value", "category"]),
  heatmap: new Set(["value"]),
  treemap: new Set(["value", "category"]),
  sunburst: new Set(["value", "category"]),
  sankey: new Set(["value", "category"]),
};
const VALID_DATALABELS_CONTENT = new Set(["value", "percentage", "category"]);
const CELL_FIELDS = new Set([
  "text", "content", "textStyle", "rowSpan", "colSpan", "fill", "border", "align", "color",
  "fontSize", "fontFamily", "bold", "italic", "backgroundColor", "lineHeight", "lineHeightPx",
  "letterSpacing", "marginTop",
]);
const FILL_TYPES = new Set(["solid", "gradient", "image"]);
const BORDER_STYLES = new Set(["solid", "dash", "dot"]);
const VALID_ARROWS = new Set(["arrow", "stealth", "diamond", "oval"]);
const DEFAULT_OVERFLOW_WIDTH_RATIO = 1.15;
const DEFAULT_OVERFLOW_HEIGHT_RATIO = 1.15;
const DEFAULT_OVERFLOW_MIN_PX = 12;

function issue(severity, type, path, id, message, fixed = false) {
  return { fixed, severity, type, path, id: id || "unknown", message };
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function finitePair(value) {
  return Array.isArray(value) && value.length === 2 && value.every(finiteNumber);
}

function finiteQuad(value) {
  return Array.isArray(value) && value.length === 4 && value.every(finiteNumber);
}

function safeRelativePath(value) {
  if (typeof value !== "string" || value.length === 0 || value.includes("\0")) return false;
  if (isAbsolute(value) || /^[A-Za-z]:[\\/]/.test(value)) return false;
  const normalized = value.replaceAll("\\", "/");
  if (normalized.split("/").some((part) => part === "..")) return false;
  return true;
}

function resolveInside(root, value) {
  const target = resolve(root, value);
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

function asRelative(root, path) {
  return relative(root, path).split(sep).join("/") || ".";
}

function parseFile(file, path, issues) {
  try {
    const text = readFileSync(file, "utf8");
    const value = parseYaml(text, { uniqueKeys: true });
    if (!isPlainObject(value)) {
      issues.push(issue("Error", "InvalidType", path, "unknown", "Document root must be an object"));
      return null;
    }
    return value;
  } catch (error) {
    const type = error?.name === "YAMLParseError" ? "YamlParseError" : "FileReadError";
    issues.push(issue("Error", type, path, "unknown", error?.message || "Unable to read YAML"));
    return null;
  }
}

function unknownFields(objectValue, allowed, path, id, issues) {
  if (!isPlainObject(objectValue)) return;
  for (const key of Object.keys(objectValue)) {
    if (!allowed.has(key)) {
      issues.push(issue("Warning", "UnknownField", path, id, `Unknown field: ${key}`));
    }
  }
}

function checkColorRef(value, theme, path, id, issues, field = "color reference") {
  if (typeof value === "string" && value.startsWith("$")) {
    const key = value.slice(1);
    if (!isPlainObject(theme?.colors) || !(key in theme.colors)) {
      issues.push(issue("Warning", "InvalidTheme", path, "unknown", `Unknown ${field}: ${value}`));
    }
  }
}

function checkTextStyleRef(value, theme, path, issues) {
  if (typeof value === "string" && value.startsWith("$")) {
    const key = value.slice(1);
    if (!isPlainObject(theme?.textStyles) || !(key in theme.textStyles)) {
      issues.push(issue("Warning", "InvalidTheme", path, "unknown", `Unknown text style reference: ${value}`));
    }
  }
}

function checkTableStyleRef(value, theme, path, issues) {
  if (typeof value === "string" && value.startsWith("$")) {
    const key = value.slice(1);
    if (!isPlainObject(theme?.tableStyles) || !(key in theme.tableStyles)) {
      issues.push(issue("Warning", "InvalidTheme", path, "unknown", `Unknown table style reference: ${value}`));
    }
  }
}

function isUrl(value) {
  return typeof value === "string" && /^[a-z][a-z0-9+.-]*:\/\//i.test(value);
}

function checkLocalAsset(src, projectRoot, path, id, issues, label = "Image source") {
  if (isUrl(src)) return;
  if (!safeRelativePath(src) || !resolveInside(projectRoot, src)) {
    issues.push(issue("Error", "InvalidField", path, id, `${label} path is unsafe`));
  } else if (!existsSync(resolve(projectRoot, src))) {
    issues.push(issue("Warning", "SrcNotFound", path, id, `Asset not found: ${src}`));
  }
}

function checkFill(fill, theme, projectRoot, path, id, issues, where = "Fill") {
  if (!isPlainObject(fill)) {
    if (fill !== undefined) issues.push(issue("Error", "InvalidType", path, id, `${where} must be an object`));
    return;
  }
  if (!FILL_TYPES.has(fill.type)) {
    issues.push(issue("Error", "InvalidType", path, id, `${where} requires valid type`));
    return;
  }
  if (fill.type === "solid") {
    checkColorRef(fill.color, theme, path, id, issues, "color reference");
    if (typeof fill.color !== "string") {
      issues.push(issue("Error", "InvalidType", path, id, `${where} color must be a string`));
    }
  } else if (fill.type === "gradient") {
    if (!["linear", "radial"].includes(fill.gradientType)) {
      issues.push(issue("Error", "InvalidType", path, id, "Gradient fill requires gradientType"));
    }
    if (!Array.isArray(fill.stops)) {
      issues.push(issue("Error", "InvalidType", path, id, "Gradient fill requires stops array"));
    } else {
      for (const stop of fill.stops) {
        if (!isPlainObject(stop) || !finiteNumber(stop.position) || typeof stop.color !== "string") {
          issues.push(issue("Error", "InvalidType", path, id, "Gradient stop must contain position and color"));
          break;
        }
        checkColorRef(stop.color, theme, path, id, issues, "color reference");
      }
    }
  } else if (fill.type === "image") {
    if (typeof fill.src !== "string" || !fill.src) {
      issues.push(issue("Error", "InvalidType", path, id, "Image fill requires src"));
    } else if (projectRoot) {
      checkLocalAsset(fill.src, projectRoot, path, id, issues, "Image fill source");
    }
  }
}

function checkBorder(border, theme, path, id, issues) {
  if (border === undefined) return;
  if (!isPlainObject(border)) {
    issues.push(issue("Error", "InvalidType", path, id, "Border must be an object"));
    return;
  }
  if (!BORDER_STYLES.has(border.style)) {
    issues.push(issue("Error", "OutOfRange", path, id, "Expected border style: solid, dash, or dot"));
  }
  if (!finiteNumber(border.width) || border.width < 0) {
    issues.push(issue("Error", "OutOfRange", path, id, "Border width must be non-negative"));
  }
  if (typeof border.color !== "string") {
    issues.push(issue("Error", "InvalidType", path, id, "Border color must be a string"));
  } else {
    checkColorRef(border.color, theme, path, id, issues);
  }
}

function checkBorderSpec(border, theme, path, id, issues) {
  if (border === undefined || border === null) return;
  if (isPlainObject(border)) {
    checkBorder(border, theme, path, id, issues);
    return;
  }
  if (Array.isArray(border)) {
    if (border.length !== 2 && border.length !== 4) {
      issues.push(issue("Error", "InvalidType", path, id, "Border array must contain 2 or 4 items"));
      return;
    }
    for (const side of border) {
      if (side !== null && side !== undefined) checkBorder(side, theme, path, id, issues);
    }
    return;
  }
  issues.push(issue("Error", "InvalidType", path, id, "Border must be an object, null, or border array"));
}

function checkShadow(shadow) {
  if (shadow !== undefined && !isPlainObject(shadow)) return false;
  return true;
}

function checkTextContent(content, theme, projectRoot, path, id, issues) {
  if (!isPlainObject(content)) {
    issues.push(issue("Error", "InvalidType", path, id, "Text element requires content object"));
    return;
  }
  unknownFields(content, TEXT_FIELDS, path, id, issues);
  if (typeof content.text !== "string" || content.text.length === 0) {
    issues.push(issue("Error", "InvalidType", path, id, "text must be a non-empty string"));
  }
  if (content.style !== undefined) {
    checkTextStyleRef(content.style, theme, path, issues);
  }
  for (const key of ["color", "backgroundColor"]) {
    if (content[key] !== undefined && typeof content[key] === "string") {
      checkColorRef(content[key], theme, path, id, issues);
    }
  }
  for (const key of ["fontSize", "lineHeight", "lineHeightPx", "letterSpacing", "marginTop"]) {
    if (content[key] !== undefined && !finiteNumber(content[key])) {
      issues.push(issue("Error", "InvalidType", path, id, `${key} must be a finite number`));
    }
  }
  if (content.textDirection !== undefined && !["horizontal", "vertical"].includes(content.textDirection)) {
    issues.push(issue("Warning", "OutOfRange", path, id, "Unknown textDirection"));
  }
  for (const key of ["bold", "italic"]) {
    if (content[key] !== undefined && typeof content[key] !== "boolean") {
      issues.push(issue("Error", "InvalidType", path, id, `${key} must be a boolean`));
    }
  }
  if (content.wrap !== undefined && typeof content.wrap !== "boolean") {
    issues.push(issue("Error", "InvalidType", path, id, "wrap must be a boolean"));
  }
  if (content.gradient !== undefined) checkFill(content.gradient, theme, projectRoot, path, id, issues, "Text gradient");
}

function checkCellStyleObject(styleObj, theme, projectRoot, path, id, issues) {
  if (!isPlainObject(styleObj)) {
    issues.push(issue("Error", "InvalidType", path, id, "Table cell style must be an object"));
    return;
  }
  for (const key of ["color", "backgroundColor"]) {
    if (typeof styleObj[key] === "string") checkColorRef(styleObj[key], theme, path, id, issues);
  }
  if (styleObj.textStyle !== undefined) checkTextStyleRef(styleObj.textStyle, theme, path, issues);
  if (styleObj.fill !== undefined) checkFill(styleObj.fill, theme, projectRoot, path, id, issues, "Fill");
  if (styleObj.border !== undefined) checkBorderSpec(styleObj.border, theme, path, id, issues);
}

function checkTableStyle(style, theme, projectRoot, path, id, issues) {
  if (style === undefined) return;
  if (typeof style === "string") {
    checkTableStyleRef(style, theme, path, issues);
    return;
  }
  if (!isPlainObject(style)) {
    issues.push(issue("Error", "InvalidType", path, id, "Table style must be a string or object"));
    return;
  }
  if (style.rowOverColumn !== undefined && typeof style.rowOverColumn !== "boolean") {
    issues.push(issue("Error", "InvalidType", path, id, "rowOverColumn must be a boolean"));
  }
  for (const key of ["cellStyle", "firstRowStyle", "lastRowStyle", "firstColumnStyle", "lastColumnStyle"]) {
    if (style[key] !== undefined) checkCellStyleObject(style[key], theme, projectRoot, path, id, issues);
  }
  if (style.bodyStyles !== undefined) {
    if (!Array.isArray(style.bodyStyles)) {
      issues.push(issue("Error", "InvalidType", path, id, "bodyStyles must be an array"));
    } else {
      for (const entry of style.bodyStyles) checkCellStyleObject(entry, theme, projectRoot, path, id, issues);
    }
  }
  for (const key of ["color", "backgroundColor", "bodyColor", "firstColumnColor", "headerColor"]) {
    if (typeof style[key] === "string") checkColorRef(style[key], theme, path, id, issues);
  }
  if (style.fill !== undefined) checkFill(style.fill, theme, projectRoot, path, id, issues, "Fill");
  if (style.border !== undefined) checkBorderSpec(style.border, theme, path, id, issues);
}

function checkCell(cell, theme, projectRoot, path, id, issues) {
  if (!isPlainObject(cell)) {
    issues.push(issue("Error", "InvalidType", path, id, "Table cell must be an object"));
    return;
  }
  unknownFields(cell, CELL_FIELDS, path, id, issues);
  if (cell.text !== undefined && typeof cell.text !== "string") {
    issues.push(issue("Error", "InvalidType", path, id, "Table cell text must be a string"));
  }
  if (cell.content !== undefined) {
    if (!isPlainObject(cell.content)) {
      issues.push(issue("Error", "InvalidType", path, id, "Table cell content must be an object"));
    } else {
      if (cell.content.text !== undefined && typeof cell.content.text !== "string") {
        issues.push(issue("Error", "InvalidType", path, id, "Table cell text must be a string"));
      }
      if (typeof cell.content.color === "string") checkColorRef(cell.content.color, theme, path, id, issues);
      if (typeof cell.content.backgroundColor === "string") checkColorRef(cell.content.backgroundColor, theme, path, id, issues);
      if (cell.content.style !== undefined) checkTextStyleRef(cell.content.style, theme, path, issues);
    }
  }
  if (cell.textStyle !== undefined) checkTextStyleRef(cell.textStyle, theme, path, issues);
  for (const key of ["color", "backgroundColor"]) {
    if (typeof cell[key] === "string") checkColorRef(cell[key], theme, path, id, issues);
  }
  if (cell.fill !== undefined) checkFill(cell.fill, theme, projectRoot, path, id, issues, "Fill");
  if (cell.border !== undefined) checkBorderSpec(cell.border, theme, path, id, issues);
  for (const key of ["rowSpan", "colSpan"]) {
    if (cell[key] !== undefined && (!Number.isInteger(cell[key]) || cell[key] < 1)) {
      issues.push(issue("Error", "OutOfRange", path, id, `${key} must be a positive integer`));
    }
  }
}

function checkAnimation(animation, elementIds, theme, path, issues, index) {
  if (!isPlainObject(animation)) {
    issues.push(issue("Error", "InvalidType", path, "unknown", "Animation must be an object"));
    return;
  }
  const id = "unknown";
  if (typeof animation.elementId !== "string" || !animation.elementId) {
    issues.push(issue("Error", "MissingField", path, id, "Animation requires elementId"));
  } else if (elementIds && !elementIds.has(animation.elementId)) {
    issues.push(issue("Warning", "OutOfRange", path, id, `Animation targets unknown element: ${animation.elementId}`));
  }
  if (!ANIMATION_EFFECTS.has(animation.effect)) {
    if (typeof animation.effect === "string") {
      issues.push(issue("Warning", "OutOfRange", path, id, `Unknown animation effect: ${animation.effect}`));
    } else {
      issues.push(issue("Error", "MissingField", path, id, "Animation requires effect"));
    }
  }
  if (animation.trigger !== undefined && !ANIMATION_TRIGGERS.has(animation.trigger)) {
    issues.push(issue("Warning", "OutOfRange", path, id, `Unknown animation trigger: ${animation.trigger}`));
  }
  if (animation.direction !== undefined) {
    if (typeof animation.direction !== "string" || !ANIMATION_DIRECTIONS.has(animation.direction)) {
      issues.push(issue("Warning", "OutOfRange", path, id, `Unknown animation direction: ${animation.direction}`));
    } else if (["float-in", "float-out"].includes(animation.effect) && !["up", "down"].includes(animation.direction)) {
      issues.push(issue("Warning", "OutOfRange", path, id, `${animation.effect} only supports up/down direction`));
    }
  }
  if (animation.easing !== undefined && !ANIMATION_EASINGS.has(animation.easing)) {
    issues.push(issue("Warning", "OutOfRange", path, id, `Unknown animation easing: ${animation.easing}`));
  }
  if (animation.durationMs !== undefined && (!finiteNumber(animation.durationMs) || animation.durationMs <= 0)) {
    issues.push(issue("Error", "OutOfRange", path, id, `Expected positive number for animations[${index}].durationMs`));
  }
  if (animation.delayMs !== undefined && !finiteNumber(animation.delayMs)) {
    issues.push(issue("Warning", "InvalidType", path, id, "Expected number for delayMs"));
  }
  if (animation.repeat !== undefined && (!Number.isInteger(animation.repeat) || animation.repeat < 1)) {
    issues.push(issue("Error", "OutOfRange", path, id, "repeat must be a positive integer"));
  }
  if (animation.effect === "motion-path" && typeof animation.path !== "string") {
    issues.push(issue("Error", "MissingField", path, id, "motion-path animation requires path"));
  }
  if (["fill-color", "color-pulse"].includes(animation.effect)) {
    if (typeof animation.color !== "string") issues.push(issue("Error", "InvalidType", path, id, `${animation.effect} animation requires color (#RRGGBB)`));
    else if (!/^#?[0-9a-fA-F]{6}$/.test(animation.color)) issues.push(issue("Error", "InvalidType", path, id, `${animation.effect} animation requires color (#RRGGBB)`));
  }
  if (animation.effect === "transparency" && (!finiteNumber(animation.amount) || animation.amount < 0 || animation.amount > 1)) {
    issues.push(issue("Error", "OutOfRange", path, id, "transparency animation requires amount (0..1)"));
  }
  if (animation.color !== undefined && !["fill-color", "color-pulse"].includes(animation.effect)) {
    issues.push(issue("Warning", "UnknownField", path, id, "color is only used by fill-color/color-pulse animations"));
  }
  if (animation.amount !== undefined && animation.effect !== "transparency") {
    issues.push(issue("Warning", "UnknownField", path, id, "amount is only used by transparency animations"));
  }
  unknownFields(animation, new Set(["elementId", "effect", "trigger", "direction", "durationMs", "delayMs", "easing", "repeat", "path", "color", "amount"]), path, id, issues);
}

function checkDataLabelsConfig(dataLabels, theme, path, id, issues) {
  if (dataLabels === undefined) return;
  if (!isPlainObject(dataLabels)) {
    issues.push(issue("Error", "InvalidType", path, id, "dataLabels must be an object"));
    return;
  }
  if (dataLabels.show !== undefined && typeof dataLabels.show !== "boolean") {
    issues.push(issue("Error", "InvalidType", path, id, "dataLabels.show must be a boolean"));
  }
  if (typeof dataLabels.color === "string") {
    checkColorRef(dataLabels.color, theme, path, id, issues);
  }
  if (dataLabels.fontSize !== undefined && !finiteNumber(dataLabels.fontSize)) {
    issues.push(issue("Error", "InvalidType", path, id, "dataLabels.fontSize must be a finite number"));
  }
}

function checkSeriesColorOrFill(value, theme, path, id, issues) {
  if (typeof value === "string") {
    checkColorRef(value, theme, path, id, issues);
  } else if (Array.isArray(value)) {
    for (const item of value) checkSeriesColorOrFill(item, theme, path, id, issues);
  } else if (isPlainObject(value) && value.type === "gradient" && Array.isArray(value.stops)) {
    for (const stop of value.stops) {
      if (isPlainObject(stop) && typeof stop.color === "string") checkColorRef(stop.color, theme, path, id, issues);
    }
  }
}

function checkChartSeries(series, chart, theme, path, id, issues) {
  if (!isPlainObject(series) || typeof series.type !== "string") {
    issues.push(issue("Error", "InvalidType", path, id, "Chart series must be an object with type"));
    return;
  }
  if (!CHART_TYPES.has(series.type)) {
    // The Rust checker accepts unknown series types here; rendering decides
    // whether the series can be drawn.
  }
  if (!isPlainObject(series.encode)) {
    issues.push(issue("Error", "InvalidType", path, id, "Chart series requires encode object"));
  }
  if (series.dataFilter !== undefined) {
    if (!isPlainObject(series.dataFilter) || typeof series.dataFilter.col !== "string" ||
        !["string", "number"].includes(typeof series.dataFilter.value)) {
      issues.push(issue("Error", "InvalidType", path, id, "dataFilter requires col and string/number value"));
    }
  }
  if (series.dataLabels !== undefined) {
    checkDataLabelsConfig(series.dataLabels, theme, path, id, issues);
  }
  const defaultDl = isPlainObject(chart?.seriesDefaults) && isPlainObject(chart.seriesDefaults[series.type])
    ? chart.seriesDefaults[series.type].dataLabels
    : undefined;
  const globalDl = isPlainObject(chart?.dataLabels) ? chart.dataLabels : undefined;
  const effectiveContent = isPlainObject(series.dataLabels) && series.dataLabels.content !== undefined
    ? series.dataLabels.content
    : (isPlainObject(defaultDl) && defaultDl.content !== undefined
      ? defaultDl.content
      : (series.type === "candlestick" ? undefined : globalDl?.content));
  if (effectiveContent !== undefined) {
    const allowed = CHART_DATALABELS_CONTENT[series.type];
    if (allowed) {
      if (typeof effectiveContent !== "string" || !allowed.has(effectiveContent)) {
        issues.push(issue(
          "Error",
          "InvalidValueError",
          path,
          id,
          `Invalid dataLabels.content "${effectiveContent}" for series type "${series.type}" (allowed: ${[...allowed].join(", ")})`,
        ));
      }
    } else if (typeof effectiveContent !== "string" || !VALID_DATALABELS_CONTENT.has(effectiveContent)) {
      issues.push(issue(
        "Error",
        "InvalidValueError",
        path,
        id,
        `Invalid dataLabels.content "${effectiveContent}" (allowed: value, percentage, category)`,
      ));
    }
  }
  if (series.fill !== undefined) checkSeriesColorOrFill(series.fill, theme, path, id, issues);
  if (series.lineColor !== undefined) checkSeriesColorOrFill(series.lineColor, theme, path, id, issues);
  if (series.areaColor !== undefined) checkSeriesColorOrFill(series.areaColor, theme, path, id, issues);
}

function checkChart(chart, theme, path, id, issues) {
  if (!isPlainObject(chart.data)) {
    issues.push(issue("Error", "InvalidType", path, id, "Chart element requires data object"));
  } else {
    const { cols, rows } = chart.data;
    if (!Array.isArray(cols) || cols.length === 0 || cols.some((col) => typeof col !== "string" || !col)) {
      issues.push(issue("Error", "OutOfRange", path, id, "Chart data requires non-empty unique cols"));
    }
    if (!Array.isArray(rows)) {
      issues.push(issue("Error", "InvalidType", path, id, "Chart data requires rows array"));
    }
  }
  if (chart.dataLabels !== undefined) {
    checkDataLabelsConfig(chart.dataLabels, theme, path, id, issues);
  }
  if (chart.seriesDefaults !== undefined) {
    if (!isPlainObject(chart.seriesDefaults)) {
      issues.push(issue("Error", "InvalidType", path, id, "seriesDefaults must be an object"));
    } else {
      for (const [seriesType, defaults] of Object.entries(chart.seriesDefaults)) {
        if (isPlainObject(defaults) && defaults.dataLabels !== undefined) {
          checkDataLabelsConfig(defaults.dataLabels, theme, path, id, issues);
          const allowed = CHART_DATALABELS_CONTENT[seriesType];
          if (isPlainObject(defaults.dataLabels) && defaults.dataLabels.content !== undefined && allowed) {
            if (typeof defaults.dataLabels.content !== "string" || !allowed.has(defaults.dataLabels.content)) {
              issues.push(issue(
                "Error",
                "InvalidValueError",
                path,
                id,
                `Invalid dataLabels.content "${defaults.dataLabels.content}" in seriesDefaults.${seriesType} (allowed: ${[...allowed].join(", ")})`,
              ));
            }
          }
        }
      }
    }
  }
  if (!Array.isArray(chart.series) || chart.series.length === 0) {
    issues.push(issue("Error", "InvalidType", path, id, "Chart element requires series array"));
  } else {
    for (const series of chart.series) checkChartSeries(series, chart, theme, path, id, issues);
  }
}

function checkElement(element, pageSize, theme, projectRoot, pagePath, issues) {
  const id = isPlainObject(element) && typeof element.elementId === "string" ? element.elementId : "unknown";
  if (!isPlainObject(element)) {
    issues.push(issue("Error", "InvalidType", pagePath, "unknown", "Element must be an object"));
    return null;
  }
  if (!ELEMENT_TYPES.has(element.elementType)) {
    issues.push(issue("Error", "InvalidElement", pagePath, id, "Invalid elementType"));
    return null;
  }
  if (!finiteQuad(element.bounds)) {
    issues.push(issue("Error", "InvalidElement", pagePath, id, "bounds must contain four finite numbers"));
  } else {
    const [x, y, width, height] = element.bounds;
    if (width <= 0 || height <= 0) {
      issues.push(issue("Error", "OutOfRange", pagePath, id, "Element bounds width and height must be positive"));
    }
    if (x < 0 || y < 0 || x + width > pageSize[0] || y + height > pageSize[1]) {
      issues.push(issue("Warning", "BoundsOutside", pagePath, id, "Element bounds are outside page size"));
    }
  }
  unknownFields(element, ELEMENT_FIELDS[element.elementType] || COMMON_ELEMENT_FIELDS, pagePath, id, issues);
  if (element.rotation !== undefined && !finiteNumber(element.rotation)) {
    issues.push(issue("Error", "InvalidType", pagePath, id, "rotation must be a finite number"));
  }
  if (element.opacity !== undefined) {
    if (!finiteNumber(element.opacity)) issues.push(issue("Error", "InvalidType", pagePath, id, "opacity must be a finite number"));
    else if (element.opacity < 0 || element.opacity > 1) issues.push(issue("Error", "OutOfRange", pagePath, id, "Expected opacity to be between 0 and 1"));
  }
  if (element.flip !== undefined && (!Array.isArray(element.flip) || element.flip.length !== 2 || element.flip.some((v) => typeof v !== "boolean"))) {
    issues.push(issue("Error", "InvalidType", pagePath, id, "flip must contain two booleans"));
  }
  if (element.fill !== undefined) checkFill(element.fill, theme, projectRoot, pagePath, id, issues, "Fill");
  if (element.border !== undefined) checkBorder(element.border, theme, pagePath, id, issues);
  if (element.shadow !== undefined && !checkShadow(element.shadow)) {
    issues.push(issue("Error", "InvalidType", pagePath, id, "shadow must be an object"));
  }
  if (element.elementType === "text") checkTextContent(element.content, theme, projectRoot, pagePath, id, issues);
  if (element.elementType === "shape") {
    if (typeof element.shapeName !== "string" || !element.shapeName) issues.push(issue("Error", "InvalidType", pagePath, id, "shapeName must be a non-empty string"));
    if (element.adjustments !== undefined && (!Array.isArray(element.adjustments) || element.adjustments.some((v) => !finiteNumber(v)))) {
      issues.push(issue("Error", "InvalidType", pagePath, id, "adjustments must be a number array"));
    }
    if (element.viewBox !== undefined && !finitePair(element.viewBox)) issues.push(issue("Error", "InvalidType", pagePath, id, "viewBox must contain two finite numbers"));
  }
  if (element.elementType === "line") {
    if (!finitePair(element.viewBox)) issues.push(issue("Error", "InvalidType", pagePath, id, "Line element requires a 2 item viewBox"));
    if (typeof element.points !== "string") issues.push(issue("Error", "InvalidType", pagePath, id, "Line element requires points"));
    if (element.curve !== undefined && !["sharp", "round", "smooth"].includes(element.curve)) issues.push(issue("Warning", "OutOfRange", pagePath, id, "Unknown line curve"));
  }
  if (element.elementType === "image") {
    if (typeof element.src !== "string" || !element.src) {
      issues.push(issue("Error", "InvalidType", pagePath, id, "src must be a non-empty string"));
    } else {
      checkLocalAsset(element.src, projectRoot, pagePath, id, issues, "Image source");
    }
  }
  if (element.elementType === "icon") {
    if (typeof element.iconName !== "string" || !element.iconName) issues.push(issue("Error", "InvalidType", pagePath, id, "iconName must be a non-empty string"));
  }
  if (element.elementType === "table") {
    if (!Array.isArray(element.rows)) issues.push(issue("Error", "InvalidType", pagePath, id, "Table element requires rows array"));
    else for (const row of element.rows) if (!Array.isArray(row)) { issues.push(issue("Error", "InvalidType", pagePath, id, "Table rows must be arrays")); break; }
    if (!Array.isArray(element.columnWidths) || element.columnWidths.length === 0 || element.columnWidths.some((v) => !finiteNumber(v))) {
      issues.push(issue("Error", "InvalidType", pagePath, id, "columnWidths must be a non-empty number array"));
    } else {
      if (element.columnWidths.some((v) => v < 0 || v > 1)) {
        issues.push(issue("Warning", "OutOfRange", pagePath, id, "columnWidths values should be between 0 and 1"));
      } else {
        const sum = element.columnWidths.reduce((acc, v) => acc + v, 0);
        if (Math.abs(sum - 1) > 0.02) {
          issues.push(issue("Warning", "OutOfRange", pagePath, id, `columnWidths should sum to 1 (got ${Number(sum.toFixed(4))})`));
        }
      }
    }
    if (!Array.isArray(element.rowHeights) || element.rowHeights.length === 0 || element.rowHeights.some((v) => !finiteNumber(v))) {
      issues.push(issue("Error", "InvalidType", pagePath, id, "rowHeights must be a non-empty number array"));
    } else {
      if (element.rowHeights.some((v) => v < 0 || v > 1)) {
        issues.push(issue("Warning", "OutOfRange", pagePath, id, "rowHeights values should be between 0 and 1"));
      } else {
        const sum = element.rowHeights.reduce((acc, v) => acc + v, 0);
        if (Math.abs(sum - 1) > 0.02) {
          issues.push(issue("Warning", "OutOfRange", pagePath, id, `rowHeights should sum to 1 (got ${Number(sum.toFixed(4))})`));
        }
      }
    }
    if (element.style !== undefined) checkTableStyle(element.style, theme, projectRoot, pagePath, id, issues);
    if (Array.isArray(element.rows)) for (const row of element.rows) if (Array.isArray(row)) for (const cell of row) checkCell(cell, theme, projectRoot, pagePath, id, issues);
  }
  if (element.elementType === "chart") checkChart(element, theme, pagePath, id, issues);
  return element.elementId;
}

function decodeHtmlEntities(str) {
  return str
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;/g, "'");
}

function normalizeMathForMetrics(str) {
  return str
    .replace(/\\\(([\s\S]*?)\\\)/g, (_, inner) => inner.replace(/\\[a-zA-Z]+/g, "x").replace(/[{}^_]/g, ""))
    .replace(/\$\$([\s\S]*?)\$\$/g, (_, inner) => inner.replace(/\\[a-zA-Z]+/g, "x").replace(/[{}^_]/g, ""));
}

function charWidthUnits(ch) {
  const cp = ch.codePointAt(0);
  if (!cp) return 0;
  if (
    (cp >= 0x2E80 && cp <= 0x9FFF) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFE30 && cp <= 0xFE6F) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0xFFE0 && cp <= 0xFFE6) ||
    (cp >= 0x3000 && cp <= 0x303F) ||
    (cp >= 0xAC00 && cp <= 0xD7AF)
  ) return 1.0;
  if (ch === " ") return 0.28;
  if (/[ilI1.,;:'!|()[\]]/.test(ch)) return 0.32;
  if (/[MWmw@#%&]/.test(ch)) return 0.78;
  if (/[A-Z0-9]/.test(ch)) return 0.60;
  return 0.50;
}

function isCjkChar(ch) {
  const cp = ch.codePointAt(0);
  if (!cp) return false;
  return (
    (cp >= 0x2E80 && cp <= 0x9FFF) ||
    (cp >= 0xF900 && cp <= 0xFAFF) ||
    (cp >= 0xFF00 && cp <= 0xFF60) ||
    (cp >= 0x3000 && cp <= 0x303F) ||
    (cp >= 0xAC00 && cp <= 0xD7AF)
  );
}

function parseRichTextParagraphs(rawText, defaults) {
  const raw = normalizeMathForMetrics(String(rawText || ""));
  const hasBlockTags = /<(p|li|div|h[1-6])\b/i.test(raw);
  const blocks = [];
  if (hasBlockTags) {
    const regex = /<(p|li|div|h[1-6])([^>]*)>([\s\S]*?)<\/\1>/gi;
    let match;
    while ((match = regex.exec(raw)) !== null) {
      blocks.push({ attrs: match[2] || "", inner: match[3] || "" });
    }
    if (blocks.length === 0) blocks.push({ attrs: "", inner: raw });
  } else {
    const lines = raw.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
    for (const line of lines) blocks.push({ attrs: "", inner: line });
  }
  const paragraphs = [];
  for (const blk of blocks) {
    const styleMatch = blk.attrs.match(/style\s*=\s*["']([^"']*)["']/i);
    const pStyle = styleMatch ? styleMatch[1] : "";
    let lineHeight = defaults.lineHeight;
    let lineHeightPx = defaults.lineHeightPx;
    let marginTop = defaults.marginTop;
    let marginLeft = 0;
    let marginRight = 0;
    const lhM = pStyle.match(/line-height\s*:\s*([0-9.]+)(px)?/i);
    if (lhM) {
      if (lhM[2]) lineHeightPx = Number(lhM[1]);
      else {
        lineHeight = Number(lhM[1]);
        lineHeightPx = undefined;
      }
    }
    const mtM = pStyle.match(/margin-top\s*:\s*([0-9.]+)\s*px/i);
    if (mtM) marginTop = Number(mtM[1]);
    const mlM = pStyle.match(/margin-left\s*:\s*([0-9.]+)\s*px/i);
    if (mlM) marginLeft = Number(mlM[1]);
    const mrM = pStyle.match(/margin-right\s*:\s*([0-9.]+)\s*px/i);
    if (mrM) marginRight = Number(mrM[1]);

    const subLines = blk.inner.split(/<br\s*\/?>/i);
    for (let si = 0; si < subLines.length; si += 1) {
      const segments = [];
      const tokenRe = /<(span|strong|b)\b([^>]*)>|<\/(span|strong|b)>|<[^>]+>|([^<]+)/gi;
      const sizeStack = [defaults.fontSize];
      let boldDepth = defaults.bold ? 1 : 0;
      let tm;
      while ((tm = tokenRe.exec(subLines[si])) !== null) {
        if (tm[1]) {
          const tag = tm[1].toLowerCase();
          if (tag === "span") {
            const sm = (tm[2] || "").match(/font-size\s*:\s*([0-9.]+)\s*px/i);
            const parsedSize = sm ? Number(sm[1]) : 0;
            sizeStack.push(parsedSize > 0 ? parsedSize : sizeStack[sizeStack.length - 1]);
          } else {
            boldDepth += 1;
          }
        } else if (tm[3]) {
          const tag = tm[3].toLowerCase();
          if (tag === "span") {
            if (sizeStack.length > 1) sizeStack.pop();
          } else if (boldDepth > (defaults.bold ? 1 : 0)) {
            boldDepth -= 1;
          }
        } else if (tm[4] !== undefined) {
          const text = decodeHtmlEntities(tm[4]).replace(/\s+/g, " ");
          if (text.length > 0) {
            segments.push({ text, fontSize: sizeStack[sizeStack.length - 1], bold: boldDepth > 0 });
          }
        }
      }
      paragraphs.push({
        segments,
        lineHeight,
        lineHeightPx,
        marginTop: si === 0 ? marginTop : 0,
        marginLeft,
        marginRight,
      });
    }
  }
  return paragraphs;
}

function tokenizeForWrap(segments, letterSpacing) {
  const tokens = [];
  let curText = "";
  let curWidth = 0;
  let curSpace = false;
  const flush = () => {
    if (curText.length > 0) {
      tokens.push({ text: curText, width: curWidth, isSpace: curSpace });
      curText = "";
      curWidth = 0;
      curSpace = false;
    }
  };
  for (const seg of segments) {
    const factor = seg.bold ? 1.05 : 1.0;
    for (const ch of seg.text) {
      const cw = charWidthUnits(ch) * seg.fontSize * factor + letterSpacing;
      if (ch === " ") {
        flush();
        tokens.push({ text: ch, width: cw, isSpace: true });
      } else if (isCjkChar(ch)) {
        flush();
        tokens.push({ text: ch, width: cw, isSpace: false });
      } else {
        curText += ch;
        curWidth += cw;
      }
    }
  }
  flush();
  return tokens;
}

function measureTextElement(element, theme) {
  const content = element.content;
  if (!isPlainObject(content) || typeof content.text !== "string" || content.text.length === 0) return null;
  if (!finiteQuad(element.bounds)) return null;
  const [x, y, rawW, rawH] = element.bounds;
  if (rawW <= 0 || rawH <= 0) return null;

  const styleRef = typeof content.style === "string" && content.style.startsWith("$") && isPlainObject(theme?.textStyles)
    ? theme.textStyles[content.style.slice(1)]
    : null;
  const fontSize = (finiteNumber(content.fontSize) && content.fontSize > 0)
    ? content.fontSize
    : ((finiteNumber(styleRef?.fontSize) && styleRef.fontSize > 0) ? styleRef.fontSize : 18);
  const lineHeight = (finiteNumber(content.lineHeight) && content.lineHeight > 0)
    ? content.lineHeight
    : ((finiteNumber(styleRef?.lineHeight) && styleRef.lineHeight > 0) ? styleRef.lineHeight : 1.0);
  const lineHeightPx = (finiteNumber(content.lineHeightPx) && content.lineHeightPx > 0)
    ? content.lineHeightPx
    : ((finiteNumber(styleRef?.lineHeightPx) && styleRef.lineHeightPx > 0) ? styleRef.lineHeightPx : undefined);
  const letterSpacing = finiteNumber(content.letterSpacing) ? content.letterSpacing : (finiteNumber(styleRef?.letterSpacing) ? styleRef.letterSpacing : 0);
  const marginTop = finiteNumber(content.marginTop) ? content.marginTop : (finiteNumber(styleRef?.marginTop) ? styleRef.marginTop : 0);
  const bold = typeof content.bold === "boolean" ? content.bold : Boolean(styleRef?.bold);
  const wrap = content.wrap !== false;
  const vertical = content.textDirection === "vertical";
  const mainAxis = vertical ? rawH : rawW;
  const crossAxis = vertical ? rawW : rawH;

  const paragraphs = parseRichTextParagraphs(content.text, { fontSize, lineHeight, lineHeightPx, marginTop, bold });
  let totalCross = 0;
  let maxWrappedLine = 0;
  let maxUnwrappedLine = 0;
  let totalChars = 0;
  let totalLines = 0;

  for (let pi = 0; pi < paragraphs.length; pi += 1) {
    const para = paragraphs[pi];
    if (pi > 0 && para.marginTop > 0) totalCross += para.marginTop;
    let pMaxFs = 0;
    for (const seg of para.segments) {
      if (seg.fontSize > pMaxFs) pMaxFs = seg.fontSize;
      totalChars += seg.text.trim().length;
    }
    if (pMaxFs === 0) pMaxFs = fontSize;
    const lh = para.lineHeightPx ?? Math.max(para.lineHeight, 1.0) * pMaxFs;
    const avail = Math.max(1, mainAxis - para.marginLeft - para.marginRight);
    const tokens = tokenizeForWrap(para.segments, letterSpacing);

    const unwrappedW = tokens.reduce((acc, t) => acc + t.width, 0) + para.marginLeft + para.marginRight;
    if (unwrappedW > maxUnwrappedLine) maxUnwrappedLine = unwrappedW;

    if (!wrap) {
      if (unwrappedW > maxWrappedLine) maxWrappedLine = unwrappedW;
      totalLines += 1;
      totalCross += lh;
    } else {
      let lineW = 0;
      let paraLines = 1;
      for (const tok of tokens) {
        if (lineW === 0) {
          if (tok.isSpace) continue;
          lineW = tok.width;
        } else if (lineW + tok.width <= avail) {
          lineW += tok.width;
        } else {
          if (lineW + para.marginLeft + para.marginRight > maxWrappedLine) {
            maxWrappedLine = lineW + para.marginLeft + para.marginRight;
          }
          paraLines += 1;
          lineW = tok.isSpace ? 0 : tok.width;
        }
      }
      if (lineW + para.marginLeft + para.marginRight > maxWrappedLine) {
        maxWrappedLine = lineW + para.marginLeft + para.marginRight;
      }
      totalLines += paraLines;
      totalCross += paraLines * lh;
    }
  }

  if (totalChars === 0) return null;

  const estimatedWidth = vertical ? totalCross : maxWrappedLine;
  const estimatedHeight = vertical ? maxWrappedLine : totalCross;
  const hAlign = Array.isArray(content.align) && typeof content.align[0] === "string" ? content.align[0] : "left";
  const vAlign = Array.isArray(content.align) && typeof content.align[1] === "string" ? content.align[1] : "top";
  const renderedW = Math.max(1, wrap && !vertical ? Math.min(estimatedWidth, rawW) : estimatedWidth);
  const renderedH = Math.max(1, estimatedHeight);
  const rx = hAlign === "center" ? x + (rawW - renderedW) / 2 : (hAlign === "right" ? x + (rawW - renderedW) : x);
  const ry = vAlign === "middle" ? y + (rawH - renderedH) / 2 : (vAlign === "bottom" ? y + (rawH - renderedH) : y);

  return {
    bounds: [x, y, rawW, rawH],
    rendered: [rx, ry, renderedW, renderedH],
    estimatedWidth,
    estimatedHeight,
    maxUnwrappedLine,
    totalLines,
    totalChars,
    wrap,
    vertical,
    crossAxis,
  };
}

function isOpaqueShapeOccluder(element) {
  if (!isPlainObject(element.fill)) return false;
  if (finiteNumber(element.opacity) && element.opacity <= 0.25) return false;
  if (element.fill.type === "solid" && typeof element.fill.color === "string") {
    const hex8 = element.fill.color.match(/^#([0-9a-fA-F]{6})([0-9a-fA-F]{2})$/);
    if (hex8 && Number.parseInt(hex8[2], 16) <= 0x40) return false;
  }
  return true;
}

function rectIntersection(a, b) {
  const ix = Math.max(0, Math.min(a[0] + a[2], b[0] + b[2]) - Math.max(a[0], b[0]));
  const iy = Math.max(0, Math.min(a[1] + a[3], b[1] + b[3]) - Math.max(a[1], b[1]));
  return { ix, iy, area: ix * iy };
}

function resolveOverflowOptions(options) {
  const widthRatio = finiteNumber(options?.textOverflowWidthRatio)
    ? options.textOverflowWidthRatio
    : (finiteNumber(options?.["text-overflow-width-ratio"]) ? options["text-overflow-width-ratio"] : DEFAULT_OVERFLOW_WIDTH_RATIO);
  const heightRatio = finiteNumber(options?.textOverflowHeightRatio)
    ? options.textOverflowHeightRatio
    : (finiteNumber(options?.["text-overflow-height-ratio"]) ? options["text-overflow-height-ratio"] : DEFAULT_OVERFLOW_HEIGHT_RATIO);
  const minOverflowPx = finiteNumber(options?.textOverflowMinOverflowPx)
    ? options.textOverflowMinOverflowPx
    : (finiteNumber(options?.["text-overflow-min-overflow-px"]) ? options["text-overflow-min-overflow-px"] : DEFAULT_OVERFLOW_MIN_PX);
  return { widthRatio, heightRatio, minOverflowPx };
}

function checkLayoutHeuristics(page, pageSize, theme, pagePath, issues, options) {
  if (!Array.isArray(page.elements) || !finitePair(pageSize) || pageSize[0] <= 0 || pageSize[1] <= 0) return;
  const overflowOpts = resolveOverflowOptions(options);
  const pageArea = pageSize[0] * pageSize[1];
  const elements = page.elements;

  for (let i = 0; i < elements.length; i += 1) {
    const element = elements[i];
    if (!isPlainObject(element) || element.elementType !== "text") continue;
    const id = typeof element.elementId === "string" ? element.elementId : "unknown";
    const metrics = measureTextElement(element, theme);
    if (!metrics) continue;

    const [x, y, w, h] = metrics.bounds;
    const [rx, ry, rw, rh] = metrics.rendered;

    // 1. TextOverflow
    const widthOverflowPx = metrics.estimatedWidth - w;
    const heightOverflowPx = metrics.estimatedHeight - h;
    const widthRatio = metrics.estimatedWidth / w;
    const heightRatio = metrics.estimatedHeight / h;
    const overflowsWidth = widthOverflowPx >= overflowOpts.minOverflowPx && widthRatio > overflowOpts.widthRatio;
    const overflowsHeight = heightOverflowPx >= overflowOpts.minOverflowPx && heightRatio > overflowOpts.heightRatio;
    if (overflowsWidth || overflowsHeight) {
      issues.push(issue(
        "Warning",
        "TextOverflow",
        pagePath,
        id,
        `Text may overflow its bounds (estimated ${Math.round(metrics.estimatedWidth)}x${Math.round(metrics.estimatedHeight)}px vs ${Math.round(w)}x${Math.round(h)}px)`,
      ));
    }

    // 2. TextUnderFill
    if (metrics.wrap && !metrics.vertical && w >= 240 && h >= 150 && w * h >= 40000) {
      const heightFill = metrics.estimatedHeight / h;
      const unusedHeight = h - metrics.estimatedHeight;
      const areaFill = (Math.min(metrics.estimatedWidth, w) * Math.min(metrics.estimatedHeight, h)) / (w * h);
      if (heightFill < 0.25 && unusedHeight >= 100 && areaFill < 0.12) {
        issues.push(issue(
          "Warning",
          "TextUnderFill",
          pagePath,
          id,
          `Text uses only ${Math.round(areaFill * 100)}% of its container (${Math.round(w)}x${Math.round(h)}px)`,
        ));
      }
    }

    // 3. TextOcclusion (later visible element covering this text)
    for (let j = i + 1; j < elements.length; j += 1) {
      const top = elements[j];
      if (!isPlainObject(top) || !finiteQuad(top.bounds)) continue;
      if (top.bounds[2] <= 0 || top.bounds[3] <= 0) continue;
      if (finiteNumber(top.opacity) && top.opacity <= 0.05) continue;
      if (top.elementType === "line") continue;
      if (top.elementType === "shape" && !isOpaqueShapeOccluder(top)) continue;

      const bInter = rectIntersection(metrics.bounds, top.bounds);
      const rInter = rectIntersection(metrics.rendered, top.bounds);
      const boundsCov = bInter.area / (w * h);
      const renderedCov = rInter.area / Math.max(1, rw * rh);
      if ((bInter.ix >= 8 && bInter.iy >= 8 && boundsCov >= 0.20) || (rInter.ix >= 8 && rInter.iy >= 8 && renderedCov >= 0.25 && rInter.area >= 64)) {
        const topId = typeof top.elementId === "string" ? top.elementId : "unknown";
        issues.push(issue("Warning", "TextOcclusion", pagePath, id, `Text element may be occluded by "${topId}"`));
        break;
      }
    }

    // 4. TextDrift (rendered text drifting off canvas or outside its paired container shape)
    const boundsInsidePage = x >= 0 && y >= 0 && x + w <= pageSize[0] && y + h <= pageSize[1];
    const driftTol = Math.max(overflowOpts.minOverflowPx, 8);
    let reportedDrift = false;
    if (boundsInsidePage) {
      const offLeft = -rx;
      const offTop = -ry;
      const offRight = rx + rw - pageSize[0];
      const offBottom = ry + rh - pageSize[1];
      if (Math.max(offLeft, offTop, offRight, offBottom) >= driftTol) {
        issues.push(issue("Warning", "TextDrift", pagePath, id, "Rendered text appears to drift outside the page canvas"));
        reportedDrift = true;
      }
    }
    if (!reportedDrift) {
      const renderedArea = Math.max(1, rw * rh);
      for (let j = i - 1; j >= 0; j -= 1) {
        const bg = elements[j];
        if (!isPlainObject(bg) || bg.elementType !== "shape" || !finiteQuad(bg.bounds)) continue;
        const [bx, by, bw, bh] = bg.bounds;
        if (bw < 30 || bh < 20) continue;
        if (bw >= pageSize[0] * 0.85 || bh >= pageSize[1] * 0.85 || bw * bh >= pageArea * 0.6) continue;
        if (!isPlainObject(bg.fill) && !isPlainObject(bg.border)) continue;
        const inter = rectIntersection(metrics.rendered, bg.bounds);
        const cov = inter.area / renderedArea;
        if (cov >= 0.35 && cov < 0.98) {
          const leftPro = Math.max(0, bx - rx);
          const rightPro = Math.max(0, (rx + rw) - (bx + bw));
          const topPro = Math.max(0, by - ry);
          const botPro = Math.max(0, (ry + rh) - (by + bh));
          if (Math.max(leftPro, rightPro, topPro, botPro) >= 16) {
            const bgId = typeof bg.elementId === "string" ? bg.elementId : "unknown";
            issues.push(issue("Warning", "TextDrift", pagePath, id, `Text appears to drift outside container "${bgId}"`));
            break;
          }
        }
      }
    }
  }
}

function checkPage(page, pageSize, theme, projectRoot, pagePath, issues, pageNumber, options) {
  unknownFields(page, PAGE_FIELDS, pagePath, "unknown", issues);
  if (typeof page.pageType === "string" && !PAGE_TYPES.has(page.pageType)) {
    issues.push(issue("Warning", "OutOfRange", pagePath, "unknown", `Unknown pageType: ${page.pageType}`));
  }
  if (isPlainObject(page.background)) {
    if (page.background.type === "solid") {
      checkColorRef(page.background.color, theme, pagePath, "unknown", issues, "color reference");
    } else if (page.background.type === "gradient" && Array.isArray(page.background.stops)) {
      for (const stop of page.background.stops) {
        if (isPlainObject(stop) && typeof stop.color === "string") {
          checkColorRef(stop.color, theme, pagePath, "unknown", issues, "color reference");
        }
      }
    } else if (page.background.type === "image") {
      if (typeof page.background.src !== "string" || !page.background.src) {
        issues.push(issue("Error", "InvalidType", pagePath, "unknown", "Image fill requires src"));
      } else {
        checkLocalAsset(page.background.src, projectRoot, pagePath, "unknown", issues, "Background image source");
      }
    }
  }
  if (!Array.isArray(page.elements)) {
    issues.push(issue("Error", "InvalidField", pagePath, "unknown", "elements must be an array"));
    return;
  }
  const elementIds = new Set();
  for (const element of page.elements) {
    const id = checkElement(element, pageSize, theme, projectRoot, pagePath, issues);
    if (id) {
      if (elementIds.has(id)) issues.push(issue("Error", "OutOfRange", pagePath, id, "Duplicate elementId"));
      elementIds.add(id);
    }
  }
  if (page.animations !== undefined) {
    if (!Array.isArray(page.animations)) issues.push(issue("Error", "InvalidType", pagePath, "unknown", "Page animations must be an array"));
    else page.animations.forEach((animation, index) => checkAnimation(animation, elementIds, theme, pagePath, issues, index));
  }
  checkLayoutHeuristics(page, pageSize, theme, pagePath, issues, options);
}

function parseNumericString(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseBooleanString(value) {
  if (typeof value !== "string") return null;
  const lower = value.trim().toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  return null;
}

function coerceNumberArray(arr, pagePath, id, field, issues) {
  if (!Array.isArray(arr)) return false;
  let changed = false;
  for (let i = 0; i < arr.length; i += 1) {
    if (!finiteNumber(arr[i])) {
      const parsed = parseNumericString(arr[i]);
      if (parsed !== null) {
        arr[i] = parsed;
        issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced ${field}[${i}] string to number`, true));
        changed = true;
      }
    }
  }
  return changed;
}

function repairFill(fill, pagePath, id, issues) {
  if (!isPlainObject(fill)) return false;
  let changed = false;
  if (fill.type === "gradient") {
    if (fill.angle !== undefined && !finiteNumber(fill.angle)) {
      const parsed = parseNumericString(fill.angle);
      if (parsed !== null) {
        fill.angle = parsed;
        issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced fill.angle string to number", true));
        changed = true;
      } else {
        delete fill.angle;
        issues.push(issue("Error", "InvalidType", pagePath, id, "Removed invalid fill.angle", true));
        changed = true;
      }
    }
    if (Array.isArray(fill.stops)) {
      for (const stop of fill.stops) {
        if (isPlainObject(stop) && !finiteNumber(stop.position)) {
          const parsed = parseNumericString(stop.position);
          if (parsed !== null) {
            stop.position = parsed;
            issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced gradient stop position string to number", true));
            changed = true;
          }
        }
      }
    }
  } else if (fill.type === "image" && fill.opacity !== undefined && !finiteNumber(fill.opacity)) {
    const parsed = parseNumericString(fill.opacity);
    if (parsed !== null && parsed >= 0 && parsed <= 1) {
      fill.opacity = parsed;
      issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced fill.opacity string to number", true));
      changed = true;
    } else {
      delete fill.opacity;
      issues.push(issue("Error", "InvalidType", pagePath, id, "Removed invalid fill.opacity", true));
      changed = true;
    }
  }
  return changed;
}

function repairBorder(border, pagePath, id, issues) {
  if (!isPlainObject(border)) return false;
  let changed = false;
  if (border.width !== undefined && !finiteNumber(border.width)) {
    const parsed = parseNumericString(border.width);
    if (parsed !== null && parsed >= 0) {
      border.width = parsed;
      issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced border.width string to number", true));
      changed = true;
    }
  }
  return changed;
}

function autoRepairManifest(data, manifestPath, issues) {
  let changed = false;
  if (data.version !== undefined && typeof data.version === "number" && Number.isFinite(data.version)) {
    data.version = data.version === 2 ? "v2" : String(data.version);
    issues.push(issue("Error", "InvalidField", manifestPath, "unknown", "Coerced numeric version to string", true));
    changed = true;
  }
  if (Array.isArray(data.size) && data.size.length === 2) {
    if (coerceNumberArray(data.size, manifestPath, "unknown", "size", issues)) changed = true;
  }
  return changed;
}

function autoRepairPage(page, pagePath, issues) {
  let changed = false;
  if (Array.isArray(page.elements)) {
    for (const element of page.elements) {
      if (!isPlainObject(element)) continue;
      const id = typeof element.elementId === "string" ? element.elementId : "unknown";

      // Preserve oracle-verified opacity / rotation / flip removal behavior
      for (const field of ["opacity", "rotation"]) {
        if (element[field] !== undefined && !finiteNumber(element[field])) {
          delete element[field];
          issues.push(issue("Error", "InvalidType", pagePath, id, `${field} must be a finite number`, true));
          changed = true;
        }
      }
      if (element.flip !== undefined && (!Array.isArray(element.flip) || element.flip.length !== 2 || element.flip.some((value) => typeof value !== "boolean"))) {
        delete element.flip;
        issues.push(issue("Error", "InvalidType", pagePath, id, "flip must contain two booleans", true));
        changed = true;
      }

      // Safe bounds numeric string coercion
      if (Array.isArray(element.bounds) && element.bounds.length === 4) {
        if (coerceNumberArray(element.bounds, pagePath, id, "bounds", issues)) changed = true;
      }

      // Invalid optional shadow removal or blur coercion
      if (element.shadow !== undefined) {
        if (!isPlainObject(element.shadow)) {
          delete element.shadow;
          issues.push(issue("Error", "InvalidType", pagePath, id, "shadow must be an object", true));
          changed = true;
        } else if (element.shadow.blur !== undefined && !finiteNumber(element.shadow.blur)) {
          const parsed = parseNumericString(element.shadow.blur);
          if (parsed !== null && parsed >= 0) {
            element.shadow.blur = parsed;
            issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced shadow.blur string to number", true));
            changed = true;
          }
        }
      }

      // Fill & border safe coercions
      if (element.fill !== undefined && repairFill(element.fill, pagePath, id, issues)) changed = true;
      if (element.border !== undefined) {
        if (!isPlainObject(element.border)) {
          delete element.border;
          issues.push(issue("Error", "InvalidType", pagePath, id, "Border must be an object", true));
          changed = true;
        } else if (repairBorder(element.border, pagePath, id, issues)) {
          changed = true;
        }
      }

      // Text content numeric/boolean coercion & invalid optional field removal
      if (element.elementType === "text" && isPlainObject(element.content)) {
        const content = element.content;
        for (const key of ["fontSize", "lineHeight", "lineHeightPx", "letterSpacing", "marginTop"]) {
          if (content[key] !== undefined && !finiteNumber(content[key])) {
            const parsed = parseNumericString(content[key]);
            if (parsed !== null) {
              content[key] = parsed;
              issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced ${key} string to number`, true));
              changed = true;
            } else {
              delete content[key];
              issues.push(issue("Error", "InvalidType", pagePath, id, `${key} must be a finite number`, true));
              changed = true;
            }
          }
        }
        for (const key of ["bold", "italic", "wrap"]) {
          if (content[key] !== undefined && typeof content[key] !== "boolean") {
            const parsed = parseBooleanString(content[key]);
            if (parsed !== null) {
              content[key] = parsed;
              issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced ${key} string to boolean`, true));
              changed = true;
            } else {
              delete content[key];
              issues.push(issue("Error", "InvalidType", pagePath, id, `${key} must be a boolean`, true));
              changed = true;
            }
          }
        }
        if (content.textDirection !== undefined && !["horizontal", "vertical"].includes(content.textDirection)) {
          delete content.textDirection;
          issues.push(issue("Warning", "OutOfRange", pagePath, id, "Unknown textDirection", true));
          changed = true;
        }
        if (content.gradient !== undefined && repairFill(content.gradient, pagePath, id, issues)) changed = true;
      }

      // Shape optional numeric array coercions / invalid removal
      if (element.elementType === "shape") {
        if (Array.isArray(element.viewBox) && element.viewBox.length === 2) {
          if (coerceNumberArray(element.viewBox, pagePath, id, "viewBox", issues)) changed = true;
        }
        if (element.adjustments !== undefined) {
          if (Array.isArray(element.adjustments)) {
            if (coerceNumberArray(element.adjustments, pagePath, id, "adjustments", issues)) changed = true;
            if (element.adjustments.some((v) => !finiteNumber(v))) {
              delete element.adjustments;
              issues.push(issue("Error", "InvalidType", pagePath, id, "adjustments must be a number array", true));
              changed = true;
            }
          } else {
            delete element.adjustments;
            issues.push(issue("Error", "InvalidType", pagePath, id, "adjustments must be a number array", true));
            changed = true;
          }
        }
      }

      // Line arrow & curve & viewBox repairs (preserving exact oracle messages)
      if (element.elementType === "line") {
        if (Array.isArray(element.viewBox) && element.viewBox.length === 2) {
          if (coerceNumberArray(element.viewBox, pagePath, id, "viewBox", issues)) changed = true;
        }
        if (element.curve !== undefined && !["sharp", "round", "smooth"].includes(element.curve)) {
          delete element.curve;
          issues.push(issue("Warning", "OutOfRange", pagePath, id, "Unknown line curve", true));
          changed = true;
        }
        if (Array.isArray(element.arrow)) {
          if (element.arrow.length !== 2) {
            delete element.arrow;
            issues.push(issue("Error", "InvalidType", pagePath, id, "Line arrow must be a 2 item array", true));
            changed = true;
          } else {
            for (let index = 0; index < element.arrow.length; index += 1) {
              const value = element.arrow[index];
              if (value === "triangle") {
                element.arrow[index] = "arrow";
                issues.push(issue("Error", "OutOfRange", pagePath, id, "Normalized triangle arrow to arrow", true));
                changed = true;
              } else if (value === "none") {
                element.arrow[index] = null;
                issues.push(issue("Error", "OutOfRange", pagePath, id, "Normalized none arrow to null", true));
                changed = true;
              } else if (value !== null && !VALID_ARROWS.has(value)) {
                element.arrow[index] = null;
                issues.push(issue("Error", "OutOfRange", pagePath, id, "Removed invalid line arrow", true));
                changed = true;
              }
            }
          }
        }
      }

      // Table numeric / boolean coercions
      if (element.elementType === "table") {
        if (Array.isArray(element.columnWidths) && coerceNumberArray(element.columnWidths, pagePath, id, "columnWidths", issues)) changed = true;
        if (Array.isArray(element.rowHeights) && coerceNumberArray(element.rowHeights, pagePath, id, "rowHeights", issues)) changed = true;
        if (isPlainObject(element.style) && element.style.rowOverColumn !== undefined && typeof element.style.rowOverColumn !== "boolean") {
          const parsed = parseBooleanString(element.style.rowOverColumn);
          if (parsed !== null) {
            element.style.rowOverColumn = parsed;
            issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced rowOverColumn string to boolean", true));
            changed = true;
          } else {
            delete element.style.rowOverColumn;
            issues.push(issue("Error", "InvalidType", pagePath, id, "rowOverColumn must be a boolean", true));
            changed = true;
          }
        }
        if (Array.isArray(element.rows)) {
          for (const row of element.rows) {
            if (!Array.isArray(row)) continue;
            for (const cell of row) {
              if (!isPlainObject(cell)) continue;
              for (const key of ["rowSpan", "colSpan"]) {
                if (cell[key] !== undefined && !Number.isInteger(cell[key])) {
                  const parsed = parseNumericString(cell[key]);
                  if (parsed !== null && Number.isInteger(parsed) && parsed >= 1) {
                    cell[key] = parsed;
                    issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced cell ${key} string to integer`, true));
                    changed = true;
                  } else {
                    delete cell[key];
                    issues.push(issue("Error", "OutOfRange", pagePath, id, `${key} must be a positive integer`, true));
                    changed = true;
                  }
                }
              }
              for (const key of ["bold", "italic"]) {
                if (cell[key] !== undefined && typeof cell[key] !== "boolean") {
                  const parsed = parseBooleanString(cell[key]);
                  if (parsed !== null) {
                    cell[key] = parsed;
                    issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced cell ${key} string to boolean`, true));
                    changed = true;
                  } else {
                    delete cell[key];
                    issues.push(issue("Error", "InvalidType", pagePath, id, `${key} must be a boolean`, true));
                    changed = true;
                  }
                }
              }
              for (const key of ["fontSize", "lineHeight", "lineHeightPx", "letterSpacing", "marginTop"]) {
                if (cell[key] !== undefined && !finiteNumber(cell[key])) {
                  const parsed = parseNumericString(cell[key]);
                  if (parsed !== null) {
                    cell[key] = parsed;
                    issues.push(issue("Error", "InvalidType", pagePath, id, `Coerced cell ${key} string to number`, true));
                    changed = true;
                  } else {
                    delete cell[key];
                    issues.push(issue("Error", "InvalidType", pagePath, id, `${key} must be a finite number`, true));
                    changed = true;
                  }
                }
              }
              if (cell.fill !== undefined && repairFill(cell.fill, pagePath, id, issues)) changed = true;
            }
          }
        }
      }

      // Chart dataLabels boolean/numeric coercions
      if (element.elementType === "chart") {
        const repairDl = (dl) => {
          if (!isPlainObject(dl)) return;
          if (dl.show !== undefined && typeof dl.show !== "boolean") {
            const parsed = parseBooleanString(dl.show);
            if (parsed !== null) {
              dl.show = parsed;
              issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced dataLabels.show string to boolean", true));
              changed = true;
            } else {
              delete dl.show;
              issues.push(issue("Error", "InvalidType", pagePath, id, "dataLabels.show must be a boolean", true));
              changed = true;
            }
          }
          if (dl.fontSize !== undefined && !finiteNumber(dl.fontSize)) {
            const parsed = parseNumericString(dl.fontSize);
            if (parsed !== null) {
              dl.fontSize = parsed;
              issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced dataLabels.fontSize string to number", true));
              changed = true;
            } else {
              delete dl.fontSize;
              issues.push(issue("Error", "InvalidType", pagePath, id, "dataLabels.fontSize must be a finite number", true));
              changed = true;
            }
          }
        };
        repairDl(element.dataLabels);
        if (Array.isArray(element.series)) {
          for (const series of element.series) {
            if (!isPlainObject(series)) continue;
            repairDl(series.dataLabels);
            if (series.smooth !== undefined && typeof series.smooth !== "boolean") {
              const parsed = parseBooleanString(series.smooth);
              if (parsed !== null) {
                series.smooth = parsed;
                issues.push(issue("Error", "InvalidType", pagePath, id, "Coerced series.smooth string to boolean", true));
                changed = true;
              }
            }
          }
        }
      }
    }
  }

  // Animation deterministic repairs
  if (Array.isArray(page.animations)) {
    for (let index = 0; index < page.animations.length; index += 1) {
      const animation = page.animations[index];
      if (!isPlainObject(animation)) continue;
      if (animation.durationMs !== undefined && !finiteNumber(animation.durationMs)) {
        const parsed = parseNumericString(animation.durationMs);
        if (parsed !== null && parsed > 0) {
          animation.durationMs = parsed;
          issues.push(issue("Error", "InvalidType", pagePath, "unknown", `Coerced animations[${index}].durationMs string to number`, true));
          changed = true;
        }
      }
      if (animation.delayMs !== undefined && !finiteNumber(animation.delayMs)) {
        const parsed = parseNumericString(animation.delayMs);
        if (parsed !== null) {
          animation.delayMs = parsed;
          issues.push(issue("Warning", "InvalidType", pagePath, "unknown", "Coerced delayMs string to number", true));
          changed = true;
        } else {
          delete animation.delayMs;
          issues.push(issue("Warning", "InvalidType", pagePath, "unknown", "Expected number for delayMs", true));
          changed = true;
        }
      }
      if (animation.repeat !== undefined && !Number.isInteger(animation.repeat)) {
        const parsed = parseNumericString(animation.repeat);
        if (parsed !== null && Number.isInteger(parsed) && parsed >= 1) {
          animation.repeat = parsed;
          issues.push(issue("Error", "InvalidType", pagePath, "unknown", "Coerced repeat string to integer", true));
          changed = true;
        }
      }
      if (animation.effect === "transparency" && animation.amount !== undefined && !finiteNumber(animation.amount)) {
        const parsed = parseNumericString(animation.amount);
        if (parsed !== null && parsed >= 0 && parsed <= 1) {
          animation.amount = parsed;
          issues.push(issue("Error", "InvalidType", pagePath, "unknown", "Coerced transparency amount string to number", true));
          changed = true;
        }
      }
      if (animation.color !== undefined && !["fill-color", "color-pulse"].includes(animation.effect)) {
        delete animation.color;
        issues.push(issue("Warning", "UnknownField", pagePath, "unknown", "color is only used by fill-color/color-pulse animations", true));
        changed = true;
      }
      if (animation.amount !== undefined && animation.effect !== "transparency") {
        delete animation.amount;
        issues.push(issue("Warning", "UnknownField", pagePath, "unknown", "amount is only used by transparency animations", true));
        changed = true;
      }
      if (animation.trigger !== undefined && !ANIMATION_TRIGGERS.has(animation.trigger)) {
        delete animation.trigger;
        issues.push(issue("Warning", "OutOfRange", pagePath, "unknown", "Removed invalid animation trigger", true));
        changed = true;
      }
      if (animation.easing !== undefined && !ANIMATION_EASINGS.has(animation.easing)) {
        delete animation.easing;
        issues.push(issue("Warning", "OutOfRange", pagePath, "unknown", "Removed invalid animation easing", true));
        changed = true;
      }
      if (animation.direction !== undefined) {
        if (typeof animation.direction !== "string" || !ANIMATION_DIRECTIONS.has(animation.direction)) {
          delete animation.direction;
          issues.push(issue("Warning", "OutOfRange", pagePath, "unknown", "Removed invalid animation direction", true));
          changed = true;
        } else if (["float-in", "float-out"].includes(animation.effect) && !["up", "down"].includes(animation.direction)) {
          delete animation.direction;
          issues.push(issue("Warning", "OutOfRange", pagePath, "unknown", `${animation.effect} only supports up/down direction`, true));
          changed = true;
        }
      }
    }
  }
  return changed;
}

function matchesSeverity(item, severitySpec) {
  const rawTokens = Array.isArray(severitySpec)
    ? severitySpec
    : String(severitySpec || "all").split(",");
  const tokens = rawTokens.map((token) => String(token).trim()).filter(Boolean);
  if (tokens.length === 0) return true;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "all") return true;
    if (lower === "error" && item.severity === "Error") return true;
    if (lower === "warning" && item.severity === "Warning") return true;
    if (item.type === token || item.type.toLowerCase() === lower) return true;
  }
  return false;
}

function readManifest(root, issues) {
  const stat = statSync(root);
  if (stat.isFile()) {
    if (extname(root).toLowerCase() !== ".pptd") {
      issues.push(issue("Error", "InvalidPPTDFile", ".", "unknown", "Missing .pptd file"));
      return null;
    }
    return root;
  }
  const candidates = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".pptd"))
    .map((entry) => resolve(root, entry.name));
  if (candidates.length === 0) {
    issues.push(issue("Error", "InvalidPPTDFile", ".", "unknown", "Missing .pptd file"));
    return null;
  }
  if (candidates.length > 1) {
    issues.push(issue("Error", "InvalidPPTDFile", ".", "unknown", "Expected exactly one .pptd file"));
    return null;
  }
  return candidates[0];
}

export function checkPptd(input, options = {}) {
  const root = resolve(input);
  const issues = [];
  if (!existsSync(root)) {
    issues.push(issue("Error", "FileReadError", root, "unknown", "File not found"));
    return { ok: false, issues, root, manifest: null };
  }
  const manifest = readManifest(root, issues);
  if (!manifest) return { ok: false, issues, root, manifest: null };
  const projectRoot = dirname(manifest);
  const manifestPath = asRelative(projectRoot, manifest);
  const data = parseFile(manifest, manifestPath, issues);
  if (!data) return { ok: false, issues, root: projectRoot, manifest };
  const level = options.level || "keep";
  if (!["keep", "auto"].includes(level)) {
    issues.push(issue("Error", "InvalidField", manifestPath, "unknown", `Invalid checker level: ${level}`));
  }
  if (level === "auto" && autoRepairManifest(data, manifestPath, issues)) {
    writeFileSync(manifest, stringifyYaml(data));
  }
  if (data.version !== undefined && typeof data.version !== "string") issues.push(issue("Error", "InvalidField", manifestPath, "unknown", "version must be a string"));
  unknownFields(data, ROOT_FIELDS, manifestPath, "unknown", issues);
  if (!finitePair(data.size)) {
    issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "size must contain two finite numbers"));
  } else if (data.size[0] <= 0 || data.size[1] <= 0) {
    issues.push(issue("Error", "OutOfRange", manifestPath, "unknown", "Page size must be positive"));
  }
  if (!isPlainObject(data.theme) && data.theme !== undefined) issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "theme must be an object"));
  if (isPlainObject(data.theme)) {
    const theme = data.theme;
    if (theme.colors !== undefined) {
      if (!isPlainObject(theme.colors)) issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "colors must be an object"));
      else if (Object.values(theme.colors).some((v) => typeof v !== "string")) {
        issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "Invalid theme colors value"));
      }
    }
    if (theme.textStyles !== undefined) {
      if (!isPlainObject(theme.textStyles)) issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "textStyles must be an object"));
      else if (Object.values(theme.textStyles).some((v) => !isPlainObject(v))) {
        issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "Invalid theme textStyles value"));
      }
    }
    if (theme.tableStyles !== undefined) {
      if (!isPlainObject(theme.tableStyles)) issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "tableStyles must be an object"));
      else if (Object.values(theme.tableStyles).some((v) => !isPlainObject(v))) {
        issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "Invalid theme tableStyles value"));
      }
    }
  }
  if (!Array.isArray(data.pages)) {
    issues.push(issue("Error", "InvalidField", manifestPath, "unknown", "pages must be an array"));
  } else {
    const pageNumbers = Array.isArray(options.pages) ? options.pages : null;
    for (let index = 0; index < data.pages.length; index += 1) {
      const pageRef = data.pages[index];
      const pageNumber = index + 1;
      if (pageNumbers && !pageNumbers.includes(pageNumber)) continue;
      if (typeof pageRef !== "string") {
        issues.push(issue("Error", "InvalidType", manifestPath, "unknown", "Page path must be a string"));
        continue;
      }
      if (!safeRelativePath(pageRef) || !resolveInside(projectRoot, pageRef)) {
        issues.push(issue("Error", "InvalidField", manifestPath, "unknown", "Page path is unsafe"));
        continue;
      }
      const pageFile = resolve(projectRoot, pageRef);
      if (!existsSync(pageFile)) {
        issues.push(issue("Error", "PageNotFound", manifestPath, "unknown", `Page file not found: ${pageRef}`));
        continue;
      }
      const pagePath = asRelative(projectRoot, pageFile);
      const page = parseFile(pageFile, pagePath, issues);
      const repaired = level === "auto" && page ? autoRepairPage(page, pagePath, issues) : false;
      if (repaired) writeFileSync(pageFile, stringifyYaml(page));
      if (page && finitePair(data.size)) checkPage(page, data.size, data.theme, projectRoot, pagePath, issues, pageNumber, options);
    }
  }
  const severity = options.severity || "all";
  const filtered = issues.filter((item) => matchesSeverity(item, severity));
  return {
    ok: !issues.some((item) => item.severity === "Error" && !item.fixed),
    issues: filtered,
    root: projectRoot,
    manifest,
    repaired: issues.some((item) => item.fixed),
  };
}

export function formatIssue(item) {
  return `[fixed: ${item.fixed}][${item.severity}:${item.type}] ${item.path} id="${item.id}" ${item.message}`;
}

export function formatIssues(result) {
  return result.issues.map(formatIssue).join("\n");
}

export function parsePageSpec(value, pageCount) {
  if (!value || value === "all") return null;
  const pages = new Set();
  for (const part of String(value).split(",")) {
    const token = part.trim();
    if (!token) continue;
    const match = token.match(/^(\d+)(?:-(\d+))?$/);
    if (!match) throw new Error(`Invalid page spec: ${value}`);
    const start = Number(match[1]);
    const end = match[2] ? Number(match[2]) : start;
    if (start < 1 || end < start || (pageCount && end > pageCount)) throw new Error(`Invalid page range: ${value}`);
    for (let page = start; page <= end; page += 1) pages.add(page);
  }
  return pages.size ? [...pages].sort((a, b) => a - b) : null;
}
