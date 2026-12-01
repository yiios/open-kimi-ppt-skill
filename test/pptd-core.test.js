import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { strToU8, unzipSync, zipSync } from "fflate";
import { parse as parseYaml } from "yaml";
import { checkPptd, formatIssues } from "../lib/pptd/checker.mjs";
import { convertPptx } from "../lib/pptx/converter.mjs";
import { editPptx, packageProblems, prepPptx, selfCheckPptx, verifyPptx } from "../lib/pptx/surgical.mjs";
import { detectBrowserRequired, exportPptx, validateSlideOrder } from "../lib/pptx/exporter.mjs";
import { findBrowserExecutable } from "../lib/pptx/cdp.mjs";
import { exportPptxViaBrowser } from "../lib/pptx/screenshot.mjs";
import { EOT_MAGIC_NUMBER, EOT_VERSION_2_2, isEotBuffer, parseEotHeader, ttfToEot } from "../lib/pptx/eot.mjs";
import { getFaIconStats, resolveFaIcon } from "../lib/pptx/fa-icons.mjs";
import { PptxArchive, childElements } from "../lib/pptx/reader.mjs";
import { checkZipIntegrity, parseZipEntries, repackZip } from "../lib/pptx/zip-repack.mjs";

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixture = join(projectRoot, "skills", "open-kimi-ppt", "tests", "fixtures", "minimal");
const exampleDeck = join(projectRoot, "example", "yu7-ppt", "yu7.pptx");
const complexDeck = join(projectRoot, "test", "fixtures", "complex-shapes-table-charts.pptx");
const appSlides = "/Applications/Kimi.app/Contents/Resources/resources/kimi-slides";

function workspace(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function filesBelow(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...filesBelow(path));
    else out.push(path);
  }
  return out;
}

function writeInvalidDeck(root, name, manifest, page) {
  const dir = join(root, name);
  mkdirSync(join(dir, "pages"), { recursive: true });
  writeFileSync(join(dir, "deck.pptd"), manifest);
  writeFileSync(join(dir, "pages", "1.page"), page);
  return dir;
}

test("check accepts the packaged minimal deck", () => {
  const result = checkPptd(fixture);
  assert.equal(result.ok, true, formatIssues(result));
  assert.deepEqual(result.issues, []);
});

test("runtime core has no Kimi App binary dependency", () => {
  for (const file of filesBelow(join(projectRoot, "lib"))) {
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\/Applications\/Kimi\.app|Resources\/resources\/kimi-slides/);
  }
  const pkg = JSON.parse(readFileSync(join(projectRoot, "package.json"), "utf8"));
  assert.deepEqual(Object.keys(pkg.dependencies).sort(), ["@xmldom/xmldom", "fflate", "yaml"]);
});

test("legacy Python entry points delegate to the Node core", { skip: spawnSync(process.platform === "win32" ? "python" : "python3", ["--version"]).status !== 0 }, () => {
  const python = process.platform === "win32" ? "python" : "python3";
  const result = spawnSync(python, [join(projectRoot, "skills", "open-kimi-ppt", "scripts", "check_pptd.py"), fixture, "--level", "keep"], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
});

test("check matches the important App error and warning classes", () => {
  const root = workspace("open-kimi-check-");
  try {
    const valid = "version: v2\nsize: [960, 540]\ntheme:\n  colors:\n    ok: '#fff'\npages: [pages/1.page]\n";
    const cases = [
      ["badtype", "version: 2\nsize: [960, 540]\npages: [pages/1.page]\n", "elements: []\n", "Error", "InvalidField"],
      ["badpage", "version: v2\nsize: [960, 540]\npages: [../1.page]\n", "elements: []\n", "Error", "InvalidField"],
      ["badelement", valid, "elements:\n  - elementId: x\n    elementType: video\n    bounds: [0,0,10,10]\n", "Error", "InvalidElement"],
      ["badbounds", valid, "elements:\n  - elementId: x\n    elementType: text\n    bounds: [0,0,1200,100]\n    content: {text: hi}\n", "Warning", "BoundsOutside"],
      ["badtheme", valid, "elements:\n  - elementId: x\n    elementType: text\n    bounds: [0,0,100,100]\n    content: {text: hi, color: $nope}\n", "Warning", "InvalidTheme"],
      ["unknownfield", valid, "elements:\n  - elementId: x\n    elementType: text\n    bounds: [0,0,100,100]\n    foo: 1\n    content: {text: hi}\n", "Warning", "UnknownField"],
    ];
    for (const [name, manifest, page, severity, type] of cases) {
      const result = checkPptd(writeInvalidDeck(root, name, manifest, page));
      const found = result.issues.find((item) => item.severity === severity && item.type === type);
      assert.ok(found, `${name}: ${formatIssues(result)}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check --level auto performs the same deterministic repairs as the Rust checker", () => {
  const root = workspace("open-kimi-auto-");
  try {
    const dir = writeInvalidDeck(
      root,
      "repair",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: l\n    elementType: line\n    bounds: [10,10,100,50]\n    opacity: '0.5'\n    viewBox: [100,50]\n    points: '0,0 100,50'\n    arrow: [triangle, none]\n",
    );
    const result = checkPptd(dir, { level: "auto" });
    assert.equal(result.ok, true, formatIssues(result));
    assert.ok(result.issues.some((item) => item.fixed && item.message === "Normalized triangle arrow to arrow"));
    assert.ok(result.issues.some((item) => item.fixed && item.message === "Normalized none arrow to null"));
    assert.ok(result.issues.some((item) => item.fixed && item.message === "opacity must be a finite number"));
    const page = parseYaml(readFileSync(join(dir, "pages", "1.page"), "utf8"));
    assert.deepEqual(page.elements[0].arrow, ["arrow", null]);
    assert.equal("opacity" in page.elements[0], false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check enforces non-positive size OutOfRange, comma-separated -s lists, fill/background SrcNotFound, table & chart rules", () => {
  const root = workspace("open-kimi-checker-v2-");
  try {
    // 1. Non-positive size -> Error:OutOfRange
    const badSize = writeInvalidDeck(root, "bad-size", "version: v2\nsize: [0, 540]\npages: [pages/1.page]\n", "elements: []\n");
    const sizeRes = checkPptd(badSize);
    assert.equal(sizeRes.ok, false);
    assert.ok(sizeRes.issues.some((i) => i.severity === "Error" && i.type === "OutOfRange" && /positive/i.test(i.message)), formatIssues(sizeRes));

    // 2. Comma-separated -s filter preserves ok=false from unfixed errors while returning only requested types
    const mixed = writeInvalidDeck(
      root,
      "mixed",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "background:\n  type: image\n  src: media/missing-bg.png\nelements:\n  - elementId: s1\n    elementType: shape\n    bounds: [10, 10, 100, 100]\n    shapeName: rect\n    extraFoo: 1\n    fill:\n      type: image\n      src: media/missing-fill.png\n  - elementId: s2\n    elementType: shape\n    bounds: [120, 10, 100, 100]\n    shapeName: rect\n    fill:\n      type: image\n      src: https://example.com/remote.png\n  - elementId: bad\n    elementType: video\n    bounds: [10, 120, 50, 50]\n",
    );
    const filtered = checkPptd(mixed, { severity: "UnknownField, SrcNotFound" });
    assert.equal(filtered.ok, false, "unfixed InvalidElement error must still fail ok");
    assert.ok(filtered.issues.every((i) => i.type === "UnknownField" || i.type === "SrcNotFound"), formatIssues(filtered));
    const srcNotFound = filtered.issues.filter((i) => i.type === "SrcNotFound");
    assert.equal(srcNotFound.length, 2, formatIssues(filtered)); // bg + s1 fill, NOT https:// remote

    // 3. Table style ref, width-sum warning, BorderSpec validation
    const tblDeck = writeInvalidDeck(
      root,
      "tbl",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: t1\n    elementType: table\n    bounds: [20, 20, 400, 200]\n    style: $missingTableStyle\n    columnWidths: [0.3, 0.3]\n    rowHeights: [0.5, 0.5]\n    rows:\n      - - { text: A, border: [null, null, null] }\n        - { text: B }\n      - - { text: C }\n        - { text: D }\n",
    );
    const tblRes = checkPptd(tblDeck);
    assert.ok(tblRes.issues.some((i) => i.type === "InvalidTheme" && /table style/i.test(i.message)), formatIssues(tblRes));
    assert.ok(tblRes.issues.some((i) => i.type === "OutOfRange" && /columnWidths should sum to 1/i.test(i.message)), formatIssues(tblRes));
    assert.ok(tblRes.issues.some((i) => i.severity === "Error" && i.type === "InvalidType" && /2 or 4 items/i.test(i.message)), formatIssues(tblRes));

    // 4. Chart dataLabels.content allowed values per series type
    const chartBad = writeInvalidDeck(
      root,
      "chart-bad",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: c1\n    elementType: chart\n    bounds: [20, 20, 400, 250]\n    data:\n      cols: [cat, val]\n      rows: [[A, 10], [B, 20]]\n    series:\n      - type: bar\n        encode: { x: cat, y: val }\n        dataLabels: { show: true, content: percentage }\n",
    );
    const chartBadRes = checkPptd(chartBad);
    assert.equal(chartBadRes.ok, false);
    assert.ok(chartBadRes.issues.some((i) => i.severity === "Error" && i.type === "InvalidValueError"), formatIssues(chartBadRes));

    const chartGood = writeInvalidDeck(
      root,
      "chart-good",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: c1\n    elementType: chart\n    bounds: [20, 20, 400, 250]\n    data:\n      cols: [cat, val]\n      rows: [[A, 10], [B, 20]]\n    series:\n      - type: pie\n        encode: { category: cat, value: val }\n        dataLabels: { show: true, content: percentage }\n",
    );
    const chartGoodRes = checkPptd(chartGood);
    assert.equal(chartGoodRes.ok, true, formatIssues(chartGoodRes));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check layout heuristics detect TextOverflow, TextUnderFill, TextOcclusion, TextDrift and respect thresholds", () => {
  const root = workspace("open-kimi-heuristics-");
  try {
    const deck = writeInvalidDeck(
      root,
      "layout",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      [
        "elements:",
        "  - elementId: overflowBox",
        "    elementType: text",
        "    bounds: [20, 20, 120, 24]",
        "    content:",
        "      text: '<p>This is a much longer sentence that clearly overflows a tiny 120x24 text box by several lines.</p>'",
        "      fontSize: 20",
        "  - elementId: underfillBox",
        "    elementType: text",
        "    bounds: [200, 20, 400, 220]",
        "    content:",
        "      text: '<p>Hi</p>'",
        "      fontSize: 12",
        "  - elementId: coveredText",
        "    elementType: text",
        "    bounds: [20, 300, 200, 60]",
        "    content:",
        "      text: '<p>Hidden caption</p>'",
        "      fontSize: 18",
        "  - elementId: occluder",
        "    elementType: shape",
        "    bounds: [20, 300, 200, 60]",
        "    shapeName: rect",
        "    fill: { type: solid, color: '#000000' }",
        "  - elementId: driftText",
        "    elementType: text",
        "    bounds: [840, 500, 120, 40]",
        "    content:",
        "      text: '<p>Drifting way past the right edge without wrapping at all</p>'",
        "      fontSize: 24",
        "      wrap: false",
        "",
      ].join("\n"),
    );

    const res = checkPptd(deck);
    assert.equal(res.ok, true, "heuristic layout findings are warnings");
    const types = new Set(res.issues.map((i) => `${i.id}:${i.type}`));
    assert.ok(types.has("overflowBox:TextOverflow"), formatIssues(res));
    assert.ok(types.has("underfillBox:TextUnderFill"), formatIssues(res));
    assert.ok(types.has("coveredText:TextOcclusion"), formatIssues(res));
    assert.ok(types.has("driftText:TextDrift"), formatIssues(res));

    // Raising overflow tolerance suppresses TextOverflow
    const relaxed = checkPptd(deck, {
      textOverflowWidthRatio: 100,
      textOverflowHeightRatio: 100,
      textOverflowMinOverflowPx: 5000,
    });
    assert.equal(relaxed.issues.some((i) => i.type === "TextOverflow"), false, formatIssues(relaxed));

    // Clean packaged decks remain 0 issues
    for (const cleanDir of [
      fixture,
      join(projectRoot, "example", "dji-pocket4"),
      join(projectRoot, "example", "xiaomi-yu7-ppt-animation"),
    ]) {
      const clean = checkPptd(cleanDir);
      assert.equal(clean.ok, true, `${cleanDir}: ${formatIssues(clean)}`);
      assert.deepEqual(clean.issues, [], `${cleanDir}: ${formatIssues(clean)}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("check --level auto expands safe numeric/boolean coercions and invalid optional field removal", () => {
  const root = workspace("open-kimi-auto-v2-");
  try {
    const dir = writeInvalidDeck(
      root,
      "coerce",
      "version: 2\nsize: ['960', '540']\npages: [pages/1.page]\n",
      [
        "elements:",
        "  - elementId: t1",
        "    elementType: text",
        "    bounds: ['20', '20', '300', '80']",
        "    shadow: invalid-shadow",
        "    content:",
        "      text: '<p>Auto repaired</p>'",
        "      fontSize: '24'",
        "      bold: 'true'",
        "      wrap: 'false'",
        "      textDirection: diagonal",
        "  - elementId: l1",
        "    elementType: line",
        "    bounds: [20, 120, 200, 20]",
        "    viewBox: ['200', '20']",
        "    points: '0,10 200,10'",
        "    curve: zigzag",
        "    border: { style: solid, width: '2', color: '#111111' }",
        "animations:",
        "  - elementId: t1",
        "    effect: fade-in",
        "    durationMs: '500'",
        "    easing: bogus-ease",
        "",
      ].join("\n"),
    );

    const res = checkPptd(dir, { level: "auto" });
    assert.equal(res.ok, true, formatIssues(res));
    assert.equal(res.repaired, true);

    const verify = checkPptd(dir, { level: "keep" });
    assert.equal(verify.ok, true, formatIssues(verify));
    const manifest = parseYaml(readFileSync(join(dir, "deck.pptd"), "utf8"));
    assert.equal(manifest.version, "v2");
    assert.deepEqual(manifest.size, [960, 540]);
    const page = parseYaml(readFileSync(join(dir, "pages", "1.page"), "utf8"));
    assert.deepEqual(page.elements[0].bounds, [20, 20, 300, 80]);
    assert.equal(page.elements[0].content.fontSize, 24);
    assert.equal(page.elements[0].content.bold, true);
    assert.equal(page.elements[0].content.wrap, false);
    assert.equal("shadow" in page.elements[0], false);
    assert.equal("textDirection" in page.elements[0].content, false);
    assert.equal("curve" in page.elements[1], false);
    assert.equal(page.elements[1].border.width, 2);
    assert.equal(page.animations[0].durationMs, 500);
    assert.equal("easing" in page.animations[0], false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("converter produces a PPTD project accepted by the Node checker", () => {
  const root = workspace("open-kimi-convert-");
  try {
    const result = convertPptx(exampleDeck, { output: root });
    assert.equal(result.slides, 8);
    const checked = checkPptd(root);
    assert.equal(checked.ok, true, formatIssues(checked));
    assert.equal(checked.issues.filter((item) => item.type === "UnknownField").length, 0, formatIssues(checked));
    const manifest = readFileSync(join(root, "presentation.pptd"), "utf8");
    assert.match(manifest, /version: v2/);
    assert.match(manifest, /pages\/page-8\.page/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("converter preserves shapes, rich text, tables and chart series", () => {
  const root = workspace("open-kimi-complex-");
  try {
    convertPptx(complexDeck, { output: root });
    const result = checkPptd(root);
    assert.equal(result.ok, true, formatIssues(result));
    assert.equal(result.issues.filter((item) => item.type === "UnknownField").length, 0, formatIssues(result));
    const manifestPath = join(root, "presentation.pptd");
    const manifest = parseYaml(readFileSync(manifestPath, "utf8"));
    const page = parseYaml(readFileSync(join(root, manifest.pages[0]), "utf8"));
    const types = page.elements.map((element) => element.elementType);
    for (const type of ["text", "shape", "table", "chart"]) assert.ok(types.includes(type), type);
    const text = page.elements.find((element) => element.elementType === "text").content.text;
    assert.match(text, /background-color: #FFF59D/);
    assert.match(text, /https:\/\/example\.com/);
    const charts = page.elements.filter((element) => element.elementType === "chart");
    const table = page.elements.find((element) => element.elementType === "table");
    assert.equal(charts.length, 2);
    assert.ok(table.bounds[2] > 100 && table.bounds[3] > 50, JSON.stringify(table.bounds));
    assert.ok(charts.every((chart) => chart.bounds[2] > 100 && chart.bounds[3] > 50), JSON.stringify(charts.map((chart) => chart.bounds)));
    assert.deepEqual(charts[0].series.map((series) => series.name), ["Actual", "Target"]);
    assert.deepEqual(charts[0].data.rows, [["Q1", 12, 10], ["Q2", 18, 16], ["Q3", 15, 17]]);
    if (existsSync(appSlides)) {
      const oracle = spawnSync(appSlides, ["check", root, "--level", "keep"], { encoding: "utf8" });
      assert.equal(oracle.status, 0, `${oracle.stdout}\n${oracle.stderr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical prep/edit/verify changes only the requested slide part", () => {
  const root = workspace("open-kimi-surgical-");
  const deck = join(root, "deck.pptx");
  const output = join(root, "out.pptx");
  const ops = join(root, "ops.json");
  try {
    copyFileSync(exampleDeck, deck);
    const prep = prepPptx(deck, { slide: 1 });
    assert.equal(prep.slides.length, 1);
    assert.ok(prep.slides[0].paragraphs.some((item) => item.text === "小米 YU7"));
    writeFileSync(ops, JSON.stringify([{ id: "s1#p1", text: "小米 YU7 TEST" }]));
    const edited = editPptx(deck, ops, { output });
    assert.equal(edited.changes[0].after, "小米 YU7 TEST");
    const verified = verifyPptx(deck, output);
    assert.deepEqual(verified.changed, ["ppt/slides/slide1.xml"]);
    assert.equal(prepPptx(output, { slide: 1 }).slides[0].paragraphs[1].text, "小米 YU7 TEST");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical find/replace fails when nothing matches", () => {
  const root = workspace("open-kimi-surgical-");
  const deck = join(root, "deck.pptx");
  const ops = join(root, "ops.json");
  try {
    copyFileSync(exampleDeck, deck);
    writeFileSync(ops, JSON.stringify([{ slide: 1, find: "not-present", replace: "x" }]));
    assert.throws(() => editPptx(deck, ops, { dryRun: true }), /no match/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Node export path writes a valid PPTX with fade transitions", async () => {
  const root = workspace("open-kimi-export-");
  const output = join(root, "deck.pptx");
  try {
    const result = await exportPptx(fixture, { output, force: true });
    assert.equal(result.slides, 1);
    const archive = new PptxArchive(output);
    const slide = archive.xml("ppt/slides/slide1.xml").documentElement;
    const transitions = [...slide.childNodes].filter((node) => node.nodeType === 1 && node.localName === "transition");
    assert.equal(transitions.length, 1);
    assert.ok([...transitions[0].childNodes].some((node) => node.localName === "fade"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Synthetic OOXML PPTX builder for surgical, zip-repack, and converter tests
// ---------------------------------------------------------------------------

function buildSyntheticPptx({
  slides,
  slideOrder = null,
  extraParts = {},
  extraRels = {},
  extraDefaults = [],
  extraOverrides = [],
  themeColors = { dk1: "111111", lt1: "FFFFFF", accent1: "1783FE" },
}) {
  const order = slideOrder || slides.map((_, idx) => idx + 1);
  const presRels = [
    `<Relationship Id="rIdMaster" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>`,
    `<Relationship Id="rIdTheme" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="theme/theme1.xml"/>`,
    ...slides.map(
      (_, idx) =>
        `<Relationship Id="rIdSlide${idx + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${idx + 1}.xml"/>`,
    ),
  ].join("");

  const sldIds = order
    .map((slideNum, idx) => `<p:sldId id="${256 + idx}" r:id="rIdSlide${slideNum}"/>`)
    .join("");

  const overrides = [
    `<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>`,
    `<Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>`,
    `<Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>`,
    `<Override PartName="/ppt/theme/theme1.xml" ContentType="application/vnd.openxmlformats-officedocument.theme+xml"/>`,
    ...slides.map(
      (_, idx) =>
        `<Override PartName="/ppt/slides/slide${idx + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`,
    ),
    ...extraOverrides,
  ].join("");

  const defaults = [
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>`,
    `<Default Extension="xml" ContentType="application/xml"/>`,
    ...extraDefaults,
  ].join("");

  const files = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${defaults}${overrides}</Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>` +
        `</Relationships>`,
    ),
    "ppt/presentation.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rIdMaster"/></p:sldMasterIdLst>` +
        `<p:sldIdLst>${sldIds}</p:sldIdLst>` +
        `<p:sldSz cx="12192000" cy="6858000"/>` +
        `<p:notesSz cx="6858000" cy="9144000"/>` +
        `</p:presentation>`,
    ),
    "ppt/_rels/presentation.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${presRels}</Relationships>`,
    ),
    "ppt/slideMasters/slideMaster1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
        `<p:clrMap bg1="lt1" tx1="dk1" bg2="lt1" tx2="dk1" accent1="accent1" accent2="accent1" accent3="accent1" accent4="accent1" accent5="accent1" accent6="accent1" hlink="accent1" folHlink="accent1"/>` +
        `</p:sldMaster>`,
    ),
    "ppt/slideMasters/_rels/slideMaster1.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/>` +
        `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
        `</Relationships>`,
    ),
    "ppt/slideLayouts/slideLayout1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>` +
        `</p:sldLayout>`,
    ),
    "ppt/slideLayouts/_rels/slideLayout1.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>` +
        `</Relationships>`,
    ),
    "ppt/theme/theme1.xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<a:theme xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" name="Test">` +
        `<a:themeElements><a:clrScheme name="Test">` +
        Object.entries(themeColors)
          .map(([k, v]) => `<a:${k}><a:srgbClr val="${v}"/></a:${k}>`)
          .join("") +
        `</a:clrScheme></a:themeElements></a:theme>`,
    ),
  };

  slides.forEach((spTreeInner, idx) => {
    const n = idx + 1;
    files[`ppt/slides/slide${n}.xml`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
        `xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" ` +
        `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
        `<p:cSld><p:spTree>` +
        `<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
        spTreeInner +
        `</p:spTree></p:cSld></p:sld>`,
    );
    const slideExtraRels = extraRels[n] || "";
    files[`ppt/slides/_rels/slide${n}.xml.rels`] = strToU8(
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
        `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
        `<Relationship Id="rIdLayout" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>` +
        slideExtraRels +
        `</Relationships>`,
    );
  });

  for (const [name, content] of Object.entries(extraParts)) {
    files[name] = typeof content === "string" ? strToU8(content) : content;
  }
  return Buffer.from(zipSync(files));
}

function textShapeXml(id, name, paragraphsXml, bounds = [127000, 127000, 5080000, 1270000]) {
  return (
    `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr>` +
    `<p:spPr><a:xfrm><a:off x="${bounds[0]}" y="${bounds[1]}"/><a:ext cx="${bounds[2]}" cy="${bounds[3]}"/></a:xfrm>` +
    `<a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr>` +
    `<p:txBody><a:bodyPr/><a:lstStyle/>${paragraphsXml}</p:txBody></p:sp>`
  );
}

test("surgical preserves <a:br/> soft breaks and rejects mismatched line counts", () => {
  const root = workspace("open-kimi-br-");
  try {
    const deck = join(root, "br.pptx");
    const out = join(root, "out.pptx");
    const opsBad = join(root, "bad.json");
    const opsGood = join(root, "good.json");

    const paraXml =
      `<a:p>` +
      `<a:r><a:rPr b="1"/><a:t>Li</a:t></a:r><a:r><a:t>ne A</a:t></a:r>` +
      `<a:br/>` +
      `<a:r><a:t>Line B</a:t></a:r>` +
      `<a:br/>` +
      `<a:r><a:t>Line C</a:t></a:r>` +
      `</a:p>`;
    writeFileSync(deck, buildSyntheticPptx({ slides: [textShapeXml(2, "Title", paraXml)] }));

    const prep = prepPptx(deck);
    assert.equal(prep.slides[0].paragraphs[0].lines, 3);
    assert.equal(prep.slides[0].paragraphs[0].text, "Line A\nLine B\nLine C");

    // Wrong line count must be rejected (no orphaned <a:br/>)
    writeFileSync(opsBad, JSON.stringify([{ id: "s1#p0", text: "Only one line" }]));
    assert.throws(() => editPptx(deck, opsBad, { output: out }), /line count must match/);
    assert.equal(existsSync(out), false);

    // Exact 3-line replacement preserves both <a:br/> tags and <a:rPr b="1"/>
    writeFileSync(opsGood, JSON.stringify([{ id: "s1#p0", text: " First \nSecond\nThird" }]));
    editPptx(deck, opsGood, { output: out });
    const afterXml = new PptxArchive(out).text("ppt/slides/slide1.xml");
    assert.equal((afterXml.match(/<a:br\/>/g) || []).length, 2);
    assert.match(afterXml, /<a:rPr b="1"\/>/);
    assert.match(afterXml, /<a:t xml:space="preserve"> First <\/a:t>/);
    assert.equal(prepPptx(out).slides[0].paragraphs[0].text, " First \nSecond\nThird");
    assert.deepEqual(verifyPptx(deck, out).changed, ["ppt/slides/slide1.xml"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical rejects <a:fld> auto-field edits and preserves subsequent run indices", () => {
  const root = workspace("open-kimi-fld-");
  try {
    const deck = join(root, "fld.pptx");
    const out = join(root, "out.pptx");
    const opsFieldId = join(root, "field-id.json");
    const opsFieldFind = join(root, "field-find.json");
    const opsNext = join(root, "next.json");

    const slideXml =
      textShapeXml(2, "SlideNum", `<a:p><a:fld id="{11111111-1111-1111-1111-111111111111}" type="slidenum"><a:t>42</a:t></a:fld></a:p>`) +
      textShapeXml(3, "Body", `<a:p><a:r><a:t>Editable body text</a:t></a:r></a:p>`);
    writeFileSync(deck, buildSyntheticPptx({ slides: [slideXml] }));

    const prep = prepPptx(deck);
    assert.equal(prep.slides[0].paragraphs[0].has_field, true);
    assert.equal(prep.slides[0].paragraphs[1].has_field, false);

    writeFileSync(opsFieldId, JSON.stringify([{ id: "s1#p0", text: "99" }]));
    assert.throws(() => editPptx(deck, opsFieldId, { output: out }), /auto field/);

    writeFileSync(opsFieldFind, JSON.stringify([{ slide: 1, find: "42", replace: "99" }]));
    assert.throws(() => editPptx(deck, opsFieldFind, { output: out }), /no match/);

    // Subsequent paragraph after <a:fld> edits cleanly without run index drift
    writeFileSync(opsNext, JSON.stringify([{ id: "s1#p1", text: "Updated body text" }]));
    editPptx(deck, opsNext, { output: out });
    const after = prepPptx(out);
    assert.equal(after.slides[0].paragraphs[0].text, "42");
    assert.equal(after.slides[0].paragraphs[1].text, "Updated body text");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical indexes table cells in document order and edits them losslessly", () => {
  const root = workspace("open-kimi-table-");
  try {
    const deck = join(root, "table.pptx");
    const out = join(root, "out.pptx");
    const ops = join(root, "ops.json");

    const tableXml =
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="3" name="Table 1"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
      `<p:xfrm><a:off x="127000" y="1524000"/><a:ext cx="5080000" cy="2540000"/></p:xfrm>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>` +
      `<a:tblGrid><a:gridCol w="2540000"/><a:gridCol w="2540000"/></a:tblGrid>` +
      `<a:tr h="1270000">` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Header A</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Header B</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `</a:tr><a:tr h="1270000">` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>100</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>200</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;

    const slideXml =
      textShapeXml(2, "Intro", `<a:p><a:r><a:t>Before table</a:t></a:r></a:p>`) +
      tableXml +
      textShapeXml(4, "Footer", `<a:p><a:r><a:t>After table</a:t></a:r></a:p>`);
    writeFileSync(deck, buildSyntheticPptx({ slides: [slideXml] }));

    const prep = prepPptx(deck);
    const paras = prep.slides[0].paragraphs;
    assert.equal(paras.length, 6);
    assert.deepEqual(paras.map((p) => [p.id, p.in_table, p.text]), [
      ["s1#p0", false, "Before table"],
      ["s1#p1", true, "Header A"],
      ["s1#p2", true, "Header B"],
      ["s1#p3", true, "100"],
      ["s1#p4", true, "200"],
      ["s1#p5", false, "After table"],
    ]);

    writeFileSync(ops, JSON.stringify([
      { id: "s1#p3", text: "150" },
      { slide: 1, find: "Header B", replace: "Revenue" },
    ]));
    editPptx(deck, ops, { output: out });
    assert.deepEqual(
      prepPptx(out).slides[0].paragraphs.map((p) => p.text),
      ["Before table", "Header A", "Revenue", "150", "200", "After table"],
    );
    assert.deepEqual(verifyPptx(deck, out).changed, ["ppt/slides/slide1.xml"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical preserves think-cell tags/embeddings byte-identically at raw ZIP level and creates hidden .before.pptx backup", () => {
  const root = workspace("open-kimi-thinkcell-");
  try {
    const deck = join(root, "report.pptx");
    const ops = join(root, "ops.json");
    const embedBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xde, 0xad, 0xbe, 0xef, 0x01, 0x02, 0x03]);
    const tagXml = `<?xml version="1.0" encoding="UTF-8"?><p:tagLst xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"><p:tag name="THINKCELL" val="opaque"/></p:tagLst>`;
    const webExtXml = `<?xml version="1.0" encoding="UTF-8"?><we:webextension xmlns:we="http://schemas.microsoft.com/office/webextensions/webextension/2010/11"/>`;

    const origBuf = buildSyntheticPptx({
      slides: [
        textShapeXml(2, "Title", `<a:p><a:r><a:t>Q3 Forecast</a:t></a:r></a:p>`),
        textShapeXml(2, "Slide2", `<a:p><a:r><a:t>Untouched slide</a:t></a:r></a:p>`),
      ],
      extraParts: {
        "ppt/tags/tag1.xml": tagXml,
        "ppt/embeddings/oleObject1.xlsx": embedBytes,
        "ppt/webextensions/webextension1.xml": webExtXml,
      },
      extraDefaults: [
        `<Default Extension="xlsx" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"/>`,
      ],
    });
    writeFileSync(deck, origBuf);

    const prep = prepPptx(deck);
    assert.deepEqual(prep.addins, ["think-cell", "web-extension"]);
    assert.equal(prep.census["ppt/tags/"], 1);
    assert.equal(prep.census["ppt/embeddings/"], 1);
    assert.equal(prep.census["ppt/webextensions/"], 1);

    // In-place edit -> hidden .report.pptx.before.pptx backup
    writeFileSync(ops, JSON.stringify([{ id: "s1#p0", text: "Q4 Forecast" }]));
    const edited = editPptx(deck, ops);
    assert.equal(edited.backup, join(root, ".report.pptx.before.pptx"));
    assert.equal(existsSync(edited.backup), true);
    assert.equal(readFileSync(edited.backup).equals(origBuf), true);

    // Raw ZIP entries for untouched parts must keep identical compressed bytes, CRC, method, timestamps
    const beforeZip = new Map(parseZipEntries(readFileSync(edited.backup)).entries.map((e) => [e.name, e]));
    const afterZip = new Map(parseZipEntries(readFileSync(deck)).entries.map((e) => [e.name, e]));
    for (const untouched of [
      "ppt/tags/tag1.xml",
      "ppt/embeddings/oleObject1.xlsx",
      "ppt/webextensions/webextension1.xml",
      "ppt/slides/slide2.xml",
    ]) {
      const a = beforeZip.get(untouched);
      const b = afterZip.get(untouched);
      assert.ok(a && b, untouched);
      assert.equal(a.compressedData.equals(b.compressedData), true, `${untouched} compressedData`);
      assert.equal(a.crc32, b.crc32, `${untouched} crc32`);
      assert.equal(a.method, b.method, `${untouched} method`);
      assert.equal(a.modTime, b.modTime, `${untouched} modTime`);
      assert.equal(a.modDate, b.modDate, `${untouched} modDate`);
    }

    const verified = verifyPptx(edited.backup, deck);
    assert.deepEqual(verified.changed, ["ppt/slides/slide1.xml"]);
    assert.equal(verified.untouchedSlides, 1);
    assert.equal(checkZipIntegrity(readFileSync(deck)), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical --merge-candidate writes verify manifest and exact replay detects tampering", () => {
  const root = workspace("open-kimi-manifest-");
  try {
    const deck = join(root, "base.pptx");
    const out = join(root, "candidate.pptx");
    const tampered = join(root, "tampered.pptx");
    const ops = join(root, "ops.json");

    writeFileSync(
      deck,
      buildSyntheticPptx({
        slides: [
          textShapeXml(2, "S1", `<a:p><a:r><a:t>Alpha</a:t></a:r></a:p>`),
          textShapeXml(2, "S2", `<a:p><a:r><a:t>Beta</a:t></a:r></a:p>`),
        ],
      }),
    );
    writeFileSync(ops, JSON.stringify([{ id: "s1#p0", text: "Alpha Prime" }]));

    const edited = editPptx(deck, ops, { output: out, mergeCandidate: true });
    assert.equal(edited.manifest, `${out}.verify.json`);
    assert.equal(existsSync(edited.manifest), true);

    const verified = verifyPptx(deck, out, { manifest: edited.manifest });
    assert.equal(verified.manifestVerified, true);

    // Tamper slide 2 directly via repackZip -> SHA mismatch fails
    const badBuf = repackZip(readFileSync(out), {
      "ppt/slides/slide2.xml": new PptxArchive(out).text("ppt/slides/slide2.xml").replace("Beta", "Hacked"),
    });
    writeFileSync(tampered, badBuf);
    assert.throws(() => verifyPptx(deck, tampered, { manifest: edited.manifest }), /SHA-256 mismatch/);

    // Even if attacker updates manifest output SHA, replay detects unauthorized change on slide2.xml
    const forgedManifestPath = join(root, "forged.verify.json");
    const manifestObj = JSON.parse(readFileSync(edited.manifest, "utf8"));
    manifestObj.output.sha256 = createHash("sha256").update(badBuf).digest("hex");
    writeFileSync(forgedManifestPath, JSON.stringify(manifestObj));
    assert.throws(() => verifyPptx(deck, tampered, { manifest: forgedManifestPath }), /unauthorized change: ppt\/slides\/slide2\.xml/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("surgical verify --self catches OPC integrity defects ([Content_Types].xml, .rels, p:sldIdLst, CRC)", () => {
  const root = workspace("open-kimi-opc-");
  try {
    const valid = join(root, "valid.pptx");
    const baseBuf = buildSyntheticPptx({
      slides: [textShapeXml(2, "S1", `<a:p><a:r><a:t>Clean</a:t></a:r></a:p>`)],
    });
    writeFileSync(valid, baseBuf);
    assert.equal(verifyPptx(null, valid, { self: valid }).ok, true);

    // 1. Missing content type for unregistered extension (.bin)
    const noCt = join(root, "no-ct.pptx");
    writeFileSync(
      noCt,
      buildSyntheticPptx({
        slides: [textShapeXml(2, "S1", `<a:p><a:r><a:t>Clean</a:t></a:r></a:p>`)],
        extraParts: { "ppt/media/blob.bin": Buffer.from([1, 2, 3]) },
      }),
    );
    assert.throws(() => verifyPptx(null, noCt, { self: noCt }), /has no content type/);

    // 2. Broken .rels target
    const brokenRels = join(root, "broken-rels.pptx");
    writeFileSync(
      brokenRels,
      buildSyntheticPptx({
        slides: [textShapeXml(2, "S1", `<a:p><a:r><a:t>Clean</a:t></a:r></a:p>`)],
        extraRels: {
          1: `<Relationship Id="rIdGhost" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="../media/missing.png"/>`,
        },
      }),
    );
    assert.throws(() => verifyPptx(null, brokenRels, { self: brokenRels }), /points to missing part/);

    // 3. Orphan slide not listed in p:sldIdLst
    const orphanSlide = join(root, "orphan-slide.pptx");
    writeFileSync(
      orphanSlide,
      buildSyntheticPptx({
        slides: [
          textShapeXml(2, "S1", `<a:p><a:r><a:t>One</a:t></a:r></a:p>`),
          textShapeXml(2, "S2", `<a:p><a:r><a:t>Two</a:t></a:r></a:p>`),
        ],
        slideOrder: [1],
      }),
    );
    assert.throws(() => verifyPptx(null, orphanSlide, { self: orphanSlide }), /not listed in p:sldIdLst/);

    // 4. Corrupted ZIP CRC caught by checkZipIntegrity / selfCheckPptx
    const badCrc = join(root, "bad-crc.pptx");
    const { entries } = parseZipEntries(baseBuf);
    const s1 = entries.find((e) => e.name === "ppt/slides/slide1.xml");
    const mutated = Buffer.from(baseBuf);
    // Flip a byte in the CRC field inside Central Directory header for slide1.xml
    const cdSigIdx = mutated.indexOf(s1.cdHeaderRaw);
    mutated[cdSigIdx + 16] ^= 0xff;
    writeFileSync(badCrc, mutated);
    assert.equal(checkZipIntegrity(mutated), "ppt/slides/slide1.xml");
    assert.equal(selfCheckPptx(badCrc).ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("zip-repack preserves untouched entries including data-descriptor (bit 3) entries", () => {
  const baseZip = Buffer.from(
    zipSync({
      "a.txt": strToU8("alpha original"),
      "b.bin": new Uint8Array([0, 1, 2, 3, 255, 254, 253]),
    }),
  );
  // Rewrite a.txt's LFH & CD flags to simulate a streaming bit-3 (0x08) data-descriptor entry
  const parsed = parseZipEntries(baseZip);
  const aEntry = parsed.entries.find((e) => e.name === "a.txt");
  const bEntry = parsed.entries.find((e) => e.name === "b.bin");
  const aLfh = Buffer.from(aEntry.lfhRaw);
  aLfh.writeUInt16LE(aEntry.flags | 0x08, 6);
  aLfh.writeUInt32LE(0, 14);
  aLfh.writeUInt32LE(0, 18);
  aLfh.writeUInt32LE(0, 22);
  const dd = Buffer.alloc(16);
  dd.writeUInt32LE(0x08074b50, 0);
  dd.writeUInt32LE(aEntry.crc32, 4);
  dd.writeUInt32LE(aEntry.compressedSize, 8);
  dd.writeUInt32LE(aEntry.uncompressedSize, 12);
  const bOffset = aLfh.length + aEntry.compressedData.length + dd.length;
  const aCd = Buffer.from(aEntry.cdHeaderRaw);
  aCd.writeUInt16LE(aEntry.flags | 0x08, 8);
  aCd.writeUInt32LE(0, 42);
  const bCd = Buffer.from(bEntry.cdHeaderRaw);
  bCd.writeUInt32LE(bOffset, 42);
  const cdBuf = Buffer.concat([aCd, bCd]);
  const cdOffset = bOffset + bEntry.lfhRaw.length + bEntry.compressedData.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(2, 8);
  eocd.writeUInt16LE(2, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  const ddZip = Buffer.concat([aLfh, aEntry.compressedData, dd, bEntry.lfhRaw, bEntry.compressedData, cdBuf, eocd]);

  const repacked = repackZip(ddZip, { "b.bin": Buffer.from([9, 8, 7]) });
  assert.equal(checkZipIntegrity(repacked), null);
  const unpacked = unzipSync(new Uint8Array(repacked));
  assert.equal(new TextDecoder().decode(unpacked["a.txt"]), "alpha original");
  assert.deepEqual(Buffer.from(unpacked["b.bin"]), Buffer.from([9, 8, 7]));
});

test("converter honors reordered p:sldIdLst, splits filled roundRect+text, merges tables, preserves custGeom/notesSlide/connectors", () => {
  const root = workspace("open-kimi-conv-features-");
  try {
    const deck = join(root, "features.pptx");
    const outDir = join(root, "out-pptd");

    const filledRoundRectWithText =
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Card"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="635000" y="635000"/><a:ext cx="3810000" cy="1905000"/></a:xfrm>` +
      `<a:prstGeom prst="roundRect"><a:avLst><a:gd name="adj" fmla="val 16667"/></a:avLst></a:prstGeom>` +
      `<a:solidFill><a:srgbClr val="112233"/></a:solidFill></p:spPr>` +
      `<p:txBody><a:bodyPr anchor="ctr"/><a:lstStyle/><a:p><a:pPr algn="ctr"/><a:r><a:rPr sz="2000" b="1"/><a:t>Card Title</a:t></a:r></a:p></p:txBody></p:sp>`;

    const customGeomShape =
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="CustomBadge"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="5080000" y="635000"/><a:ext cx="2540000" cy="1270000"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="200" h="100">` +
      `<a:moveTo><a:pt x="0" y="0"/></a:moveTo>` +
      `<a:lnTo><a:pt x="200" y="0"/></a:lnTo>` +
      `<a:cubicBezTo><a:pt x="200" y="50"/><a:pt x="150" y="100"/><a:pt x="100" y="100"/></a:cubicBezTo>` +
      `<a:quadBezTo><a:pt x="50" y="100"/><a:pt x="0" y="50"/></a:quadBezTo>` +
      `<a:close/>` +
      `</a:path></a:pathLst></a:custGeom>` +
      `<a:solidFill><a:srgbClr val="FF6600"/></a:solidFill></p:spPr></p:sp>`;

    const mergedTable =
      `<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="MergedTbl"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr>` +
      `<p:xfrm><a:off x="635000" y="3048000"/><a:ext cx="6350000" cy="2032000"/></p:xfrm>` +
      `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl>` +
      `<a:tblGrid><a:gridCol w="2000000"/><a:gridCol w="2000000"/><a:gridCol w="2350000"/></a:tblGrid>` +
      `<a:tr h="1016000">` +
      `<a:tc rowSpan="2"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>SpanRows</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc gridSpan="2"><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>SpanCols</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc hMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>` +
      `</a:tr><a:tr h="1016000">` +
      `<a:tc vMerge="1"><a:txBody><a:bodyPr/><a:lstStyle/><a:p/></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Cell B2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `<a:tc><a:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Cell C2</a:t></a:r></a:p></a:txBody><a:tcPr/></a:tc>` +
      `</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;

    const straightArrow =
      `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="5" name="Arrow1"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
      `<p:spPr><a:xfrm><a:off x="7620000" y="1270000"/><a:ext cx="2540000" cy="0"/></a:xfrm>` +
      `<a:prstGeom prst="straightConnector1"><a:avLst/></a:prstGeom>` +
      `<a:ln w="25400"><a:solidFill><a:srgbClr val="0055AA"/></a:solidFill><a:headEnd type="oval"/><a:tailEnd type="triangle"/></a:ln></p:spPr></p:cxnSp>`;

    const curvedArrow =
      `<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="6" name="Arrow2"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr>` +
      `<p:spPr><a:xfrm><a:off x="7620000" y="2540000"/><a:ext cx="2540000" cy="1270000"/></a:xfrm>` +
      `<a:prstGeom prst="curvedConnector3"><a:avLst/></a:prstGeom>` +
      `<a:ln w="12700"><a:solidFill><a:srgbClr val="AA0055"/></a:solidFill><a:tailEnd type="stealth"/></a:ln></p:spPr></p:cxnSp>`;

    const notesXml =
      `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
      `<p:notes xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" ` +
      `xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">` +
      `<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="2" name="Notes"/><p:cNvSpPr/><p:nvPr><p:ph type="body"/></p:nvPr></p:nvSpPr>` +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>Speaker note line 1</a:t></a:r></a:p><a:p><a:r><a:t>Speaker note line 2</a:t></a:r></a:p></p:txBody></p:sp>` +
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="Num"/><p:cNvSpPr/><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr>` +
      `<p:txBody><a:bodyPr/><a:lstStyle/><a:p><a:r><a:t>1</a:t></a:r></a:p></p:txBody></p:sp>` +
      `</p:spTree></p:cSld></p:notes>`;

    // Reorder p:sldIdLst so slide2.xml comes FIRST, slide1.xml comes SECOND!
    writeFileSync(
      deck,
      buildSyntheticPptx({
        slides: [
          textShapeXml(2, "SecondInShow", `<a:p><a:r><a:t>Actually second slide</a:t></a:r></a:p>`),
          filledRoundRectWithText + customGeomShape + mergedTable + straightArrow + curvedArrow,
        ],
        slideOrder: [2, 1],
        extraParts: { "ppt/notesSlides/notesSlide1.xml": notesXml },
        extraRels: {
          2: `<Relationship Id="rIdNotes" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/notesSlide" Target="../notesSlides/notesSlide1.xml"/>`,
        },
        extraOverrides: [
          `<Override PartName="/ppt/notesSlides/notesSlide1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.notesSlide+xml"/>`,
        ],
      }),
    );

    // Confirm surgical prep also follows reordered p:sldIdLst
    const prep = prepPptx(deck);
    assert.equal(prep.slides[0].part, "ppt/slides/slide2.xml");
    assert.equal(prep.slides[1].part, "ppt/slides/slide1.xml");

    const converted = convertPptx(deck, { output: outDir });
    assert.equal(converted.slides, 2);
    const checked = checkPptd(outDir);
    assert.equal(checked.ok, true, formatIssues(checked));
    assert.equal(checked.issues.filter((i) => i.type === "UnknownField").length, 0, formatIssues(checked));

    const p1 = parseYaml(readFileSync(join(outDir, "pages", "page-1.page"), "utf8"));
    const p2 = parseYaml(readFileSync(join(outDir, "pages", "page-2.page"), "utf8"));

    // 1. Presentation order respected
    assert.match(p2.elements[0].content.text, /Actually second slide/);

    // 2. Filled roundRect + text split into Card-shape and Card-text
    const cardShape = p1.elements.find((e) => e.elementId === "Card-shape");
    const cardText = p1.elements.find((e) => e.elementId === "Card-text");
    assert.ok(cardShape && cardText, JSON.stringify(p1.elements.map((e) => e.elementId)));
    assert.equal(cardShape.elementType, "shape");
    assert.equal(cardShape.shapeName, "roundRect");
    assert.deepEqual(cardShape.adjustments, [16667]);
    assert.equal(cardShape.fill.color, "#112233");
    assert.equal(cardText.elementType, "text");
    assert.match(cardText.content.text, /Card Title/);

    // 3. custGeom
    const custom = p1.elements.find((e) => e.elementId === "CustomBadge");
    assert.equal(custom.shapeName, "custom");
    assert.deepEqual(custom.viewBox, [200, 100]);
    assert.equal(custom.path, "M0 0 L200 0 C200 50 150 100 100 100 Q50 100 0 50 Z");

    // 4. Merged table cells omit hMerge/vMerge covered cells
    const tbl = p1.elements.find((e) => e.elementId === "MergedTbl");
    assert.equal(tbl.rows[0].length, 2);
    assert.equal(tbl.rows[0][0].rowSpan, 2);
    assert.equal(tbl.rows[0][1].colSpan, 2);
    assert.equal(tbl.rows[1].length, 2);
    assert.match(tbl.rows[1][0].text, /Cell B2/);
    assert.match(tbl.rows[1][1].text, /Cell C2/);

    // 5. Connector arrows & curves
    const a1 = p1.elements.find((e) => e.elementId === "Arrow1");
    const a2 = p1.elements.find((e) => e.elementId === "Arrow2");
    assert.deepEqual(a1.arrow, ["oval", "arrow"]);
    assert.equal(a1.curve, "sharp");
    assert.deepEqual(a2.arrow, [null, "stealth"]);
    assert.equal(a2.curve, "smooth");

    // 6. notesSlide extracted without sldNum
    assert.equal(p1.notes, "Speaker note line 1\nSpeaker note line 2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("converter handles <pptd:line> metadata and open single-subpath <a:custGeom> polylines", () => {
  const root = workspace("open-kimi-conv-lines-");
  try {
    const deck = join(root, "lines.pptx");
    const outDir = join(root, "out-pptd");
    const lineMetaB64 = Buffer.from(
      JSON.stringify({ viewBox: [400, 1], points: "0,0.5 400,0.5", curve: "sharp", arrow: ["oval", "triangle"] }),
      "utf8",
    ).toString("base64url");

    const pptdLineShape =
      `<p:sp>` +
      `<p:nvSpPr><p:cNvPr id="2" name="PptdLineDivider"/><p:cNvSpPr/><p:nvPr>` +
      `<p:extLst><p:ext uri="{PPTD-LINE}">` +
      `<pptd:line xmlns:pptd="https://kimi-design.msh.team/pptd/2026" encoding="base64url">${lineMetaB64}</pptd:line>` +
      `</p:ext></p:extLst>` +
      `</p:nvPr></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="635000" y="1270000"/><a:ext cx="5080000" cy="0"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="400" h="0"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="400" y="0"/></a:lnTo></a:path></a:pathLst></a:custGeom>` +
      `<a:noFill/><a:ln w="25400"><a:solidFill><a:srgbClr val="1783FE"><a:alpha val="48000"/></a:srgbClr></a:solidFill></a:ln></p:spPr></p:sp>`;

    const openCustHoriz =
      `<p:sp><p:nvSpPr><p:cNvPr id="3" name="OpenCustHoriz"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="635000" y="2032000"/><a:ext cx="3810000" cy="0"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="300" h="0"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="300" y="0"/></a:lnTo></a:path></a:pathLst></a:custGeom>` +
      `<a:noFill/><a:ln w="12700"><a:solidFill><a:srgbClr val="AA00FF"/></a:solidFill><a:tailEnd type="stealth"/></a:ln></p:spPr></p:sp>`;

    const openCustPolyline =
      `<p:sp><p:nvSpPr><p:cNvPr id="4" name="OpenCustPoly"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="635000" y="2540000"/><a:ext cx="2540000" cy="1270000"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="200" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="80"/></a:lnTo><a:lnTo><a:pt x="200" y="20"/></a:lnTo></a:path></a:pathLst></a:custGeom>` +
      `<a:noFill/><a:ln w="19050"><a:solidFill><a:srgbClr val="00AA55"/></a:solidFill></a:ln></p:spPr></p:sp>`;

    const closedCustShape =
      `<p:sp><p:nvSpPr><p:cNvPr id="5" name="ClosedCust"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="5080000" y="2540000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="0"/></a:lnTo><a:lnTo><a:pt x="50" y="100"/></a:lnTo><a:close/></a:path></a:pathLst></a:custGeom>` +
      `<a:noFill/><a:ln w="12700"><a:solidFill><a:srgbClr val="333333"/></a:solidFill></a:ln></p:spPr></p:sp>`;

    const filledOpenCust =
      `<p:sp><p:nvSpPr><p:cNvPr id="6" name="FilledOpenCust"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="6858000" y="2540000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo></a:path></a:pathLst></a:custGeom>` +
      `<a:solidFill><a:srgbClr val="FF9900"/></a:solidFill><a:ln w="12700"><a:solidFill><a:srgbClr val="333333"/></a:solidFill></a:ln></p:spPr></p:sp>`;

    const multiSubpathCust =
      `<p:sp><p:nvSpPr><p:cNvPr id="7" name="MultiSubpathCust"/><p:cNvSpPr/><p:nvPr/></p:nvSpPr>` +
      `<p:spPr><a:xfrm><a:off x="8636000" y="2540000"/><a:ext cx="1270000" cy="1270000"/></a:xfrm>` +
      `<a:custGeom><a:pathLst><a:path w="100" h="100"><a:moveTo><a:pt x="0" y="0"/></a:moveTo><a:lnTo><a:pt x="100" y="0"/></a:lnTo><a:moveTo><a:pt x="0" y="100"/></a:moveTo><a:lnTo><a:pt x="100" y="100"/></a:lnTo></a:path></a:pathLst></a:custGeom>` +
      `<a:noFill/><a:ln w="12700"><a:solidFill><a:srgbClr val="333333"/></a:solidFill></a:ln></p:spPr></p:sp>`;

    writeFileSync(
      deck,
      buildSyntheticPptx({
        slides: [pptdLineShape + openCustHoriz + openCustPolyline + closedCustShape + filledOpenCust + multiSubpathCust],
      }),
    );

    convertPptx(deck, { output: outDir });
    const checked = checkPptd(outDir);
    assert.equal(checked.ok, true, formatIssues(checked));
    assert.equal(checked.issues.filter((i) => i.type === "UnknownField").length, 0, formatIssues(checked));

    const p1 = parseYaml(readFileSync(join(outDir, "pages", "page-1.page"), "utf8"));
    const byId = new Map(p1.elements.map((e) => [e.elementId, e]));

    const divider = byId.get("PptdLineDivider");
    assert.equal(divider.elementType, "line");
    assert.deepEqual(divider.viewBox, [400, 1]);
    assert.equal(divider.points, "0,0.5 400,0.5");
    assert.equal(divider.curve, "sharp");
    assert.deepEqual(divider.arrow, ["oval", "arrow"]);
    assert.equal(divider.opacity, 0.48);
    assert.equal(divider.bounds[3], 1);
    assert.deepEqual(divider.border, { style: "solid", width: 2, color: "#1783FE" });

    const horiz = byId.get("OpenCustHoriz");
    assert.equal(horiz.elementType, "line");
    assert.deepEqual(horiz.viewBox, [300, 1]);
    assert.equal(horiz.points, "0,0.5 300,0.5");
    assert.equal(horiz.curve, "sharp");
    assert.deepEqual(horiz.arrow, [null, "stealth"]);
    assert.equal(horiz.bounds[3], 1);

    const poly = byId.get("OpenCustPoly");
    assert.equal(poly.elementType, "line");
    assert.deepEqual(poly.viewBox, [200, 100]);
    assert.equal(poly.points, "0,0 100,80 200,20");
    assert.equal(poly.curve, "sharp");

    for (const shapeId of ["ClosedCust", "FilledOpenCust", "MultiSubpathCust"]) {
      const el = byId.get(shapeId);
      assert.equal(el.elementType, "shape", shapeId);
      assert.equal(el.shapeName, "custom", shapeId);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("converter achieves exact 0-mismatch structural parity on all 3 real decks via struct-compare", { skip: !existsSync(appSlides) }, () => {
  const realDecks = [
    { path: exampleDeck, expectedPages: 8 },
    { path: join(projectRoot, "example", "xiaomi-yu7-ppt-animation", "xiaomi-yu7.pptx"), expectedPages: 8 },
    { path: join(projectRoot, "example", "dji-pocket4", "DJI Osmo Pocket 4 产品深度解读.pptx"), expectedPages: 18 },
  ];
  const tempDirs = [];
  try {
    const result = spawnSync(
      process.execPath,
      [join(projectRoot, "scripts", "reverse", "struct-compare.mjs"), ...realDecks.map((d) => d.path)],
      { encoding: "utf8", cwd: projectRoot },
    );
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const matches = [
      ...result.stdout.matchAll(
        /RESULT (.+) pages (\d+) mismatch_pages (\d+) mismatch_elements (\d+) appOut (\S+) nodeOut (\S+)/g,
      ),
    ];
    for (const m of matches) {
      tempDirs.push(m[5], m[6]);
    }
    assert.equal(matches.length, realDecks.length, result.stdout);
    realDecks.forEach((deck, idx) => {
      const m = matches[idx];
      assert.equal(m[1], deck.path, result.stdout);
      assert.equal(Number(m[2]), deck.expectedPages, `${deck.path}: ${result.stdout}`);
      assert.equal(Number(m[3]), 0, `${deck.path} mismatch_pages: ${result.stdout}`);
      assert.equal(Number(m[4]), 0, `${deck.path} mismatch_elements: ${result.stdout}`);
    });
  } finally {
    for (const dir of tempDirs) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("skill docs and 12 design profiles are present with zero Kimi.app runtime references", () => {
  const skillRoot = join(projectRoot, "skills", "open-kimi-ppt");
  const expectedProfiles = [
    "art-poster.md",
    "brand-identity.md",
    "campaign-poster.md",
    "diagram.md",
    "document.md",
    "general.md",
    "illustration.md",
    "infographic.md",
    "invitation-card.md",
    "product-commerce.md",
    "social-media.md",
    "ui-design.md",
  ];
  for (const name of expectedProfiles) {
    assert.equal(existsSync(join(skillRoot, "reference", "profiles", name)), true, name);
  }
  for (const ref of ["cli.md", "design.md", "fonts.md", "pptx-surgical.md", "pptd.md"]) {
    assert.equal(existsSync(join(skillRoot, "reference", ref)), true, ref);
  }
  for (const file of [join(skillRoot, "SKILL.md"), ...filesBelow(join(skillRoot, "reference"))]) {
    if (!file.endsWith(".md")) continue;
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\/Applications\/Kimi\.app|Resources\/resources\/kimi-slides/, file);
  }
});

test("fa-icons resolves FA7 Free solid/regular/brands and aliases offline with absolute SVG commands", () => {
  const stats = getFaIconStats();
  assert.ok(stats.solid > 1000 && stats.regular > 100 && stats.brands > 300 && stats.aliases > 400, JSON.stringify(stats));
  for (const name of ["fas:rocket", "fas:home", "far:heart", "fab:github", "fas:search"]) {
    const resolved = resolveFaIcon(name);
    assert.ok(resolved, `expected icon ${name}`);
    assert.equal(resolved.viewBox.length, 2);
    assert.ok(resolved.viewBox[0] > 0 && resolved.viewBox[1] > 0);
    assert.match(resolved.path, /^M/);
    assert.doesNotMatch(resolved.path, /[mlhvcsqtaz]/, `${name} must use absolute SVG commands`);
  }
  assert.equal(resolveFaIcon("fas:definitely-nonexistent-icon-xyz"), null);
});

test("eot encoder converts raw TTF into valid uncompressed Microsoft EOT v2.2 (.fntdata)", () => {
  const ttfPath = join(projectRoot, "editor", "neo-ppt", "assets", "KaTeX_Main-Regular-ypZvNtVU.ttf");
  const ttfBytes = readFileSync(ttfPath);
  const eotBytes = ttfToEot(ttfBytes, { preferredFamily: "KaTeX_Main" });
  assert.equal(isEotBuffer(eotBytes), true);
  const hdr = parseEotHeader(eotBytes);
  assert.equal(hdr.version, EOT_VERSION_2_2);
  assert.equal(hdr.magicNumber, EOT_MAGIC_NUMBER);
  assert.equal(hdr.flags, 0);
  assert.equal(hdr.eotSize, eotBytes.length);
  assert.equal(hdr.fontDataSize, ttfBytes.length);
  assert.equal(hdr.familyName, "KaTeX_Main");
  // Embedded font payload matches original TTF byte-for-byte
  assert.equal(Buffer.from(eotBytes.subarray(hdr.headerLength)).equals(ttfBytes), true);
  // Already-EOT input is returned without double-wrapping
  const passthrough = ttfToEot(eotBytes);
  assert.equal(passthrough.length, eotBytes.length);
});

test("exporter resolves offline FA7 icons, embeds local EOT/TTF fonts, honors .kanva.pptd default naming, and verifies OPC & CT_Slide order", async () => {
  const root = workspace("open-kimi-export-v2-");
  try {
    const deckDir = join(root, "kanva-deck");
    mkdirSync(join(deckDir, "pages"), { recursive: true });
    mkdirSync(join(deckDir, "fonts"), { recursive: true });
    const ttfSrc = join(projectRoot, "editor", "neo-ppt", "assets", "KaTeX_Main-Regular-ypZvNtVU.ttf");
    copyFileSync(ttfSrc, join(deckDir, "fonts", "KaTeX_Main.ttf"));

    const manifestPath = join(deckDir, "poster.kanva.pptd");
    writeFileSync(
      manifestPath,
      [
        "version: v2",
        "title: Export V2 Test",
        "size: [960, 540]",
        "customFonts:",
        "  - family: KaTeX_Main",
        "    src: fonts/KaTeX_Main.ttf",
        "  - family: UnreachableFont",
        "    src: http://127.0.0.1:1/never-there.ttf",
        "pages:",
        "  - pages/page-1.page",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(deckDir, "pages", "page-1.page"),
      [
        "pageType: content",
        "elements:",
        "  - elementId: t-misans",
        "    elementType: text",
        "    bounds: [40, 40, 400, 60]",
        "    content:",
        "      text: '<p>MiSans Heading</p>'",
        "      fontFamily: MiSans",
        "      fontSize: 28",
        "  - elementId: t-hedvig",
        "    elementType: text",
        "    bounds: [40, 110, 400, 60]",
        "    content:",
        "      text: '<p>Hedvig Preset</p>'",
        "      fontFamily: HedvigLettersSans",
        "      fontSize: 22",
        "  - elementId: t-katex",
        "    elementType: text",
        "    bounds: [40, 180, 400, 60]",
        "    content:",
        "      text: '<p>Custom TTF</p>'",
        "      fontFamily: KaTeX_Main",
        "      fontSize: 22",
        "  - elementId: ic-rocket",
        "    elementType: icon",
        "    bounds: [500, 60, 64, 64]",
        "    iconName: fas:rocket",
        "    fill: { type: solid, color: '#1783FE' }",
        "  - elementId: ic-home-default-fill",
        "    elementType: icon",
        "    bounds: [600, 60, 64, 64]",
        "    iconName: fas:home",
        "  - elementId: ic-github",
        "    elementType: icon",
        "    bounds: [700, 60, 64, 64]",
        "    iconName: fab:github",
        "    fill: { type: solid, color: '#111111' }",
        "",
      ].join("\n"),
    );

    // 1. Default output name strips .kanva.pptd -> poster.pptx, embeds fonts + offline icons, graceful remote font warning
    const res = await exportPptx(manifestPath, { force: true });
    assert.equal(res.output, join(deckDir, "poster.pptx"));
    assert.equal(res.slides, 1);
    assert.equal(res.exporter, "local-wasm-patched");
    assert.equal(res.embedFonts, true);
    assert.ok(res.warnings.some((w) => /UnreachableFont/i.test(w)), JSON.stringify(res.warnings));

    assert.equal(selfCheckPptx(res.output).ok, true);
    const archive = new PptxArchive(res.output);
    assert.deepEqual(packageProblems(archive), []);
    assert.equal(validateSlideOrder(archive, "fade"), 1);

    // Check embedded EOT fonts (MiSans, Hedvig Letters Sans, KaTeX_Main)
    const fontParts = [...archive.files.keys()].filter((k) => k.startsWith("ppt/fonts/") && k.endsWith(".fntdata"));
    assert.ok(fontParts.length >= 3, JSON.stringify(fontParts));
    const embeddedFamilies = fontParts.map((part) => {
      const bytes = archive.raw(part);
      assert.equal(isEotBuffer(bytes), true, part);
      const hdr = parseEotHeader(bytes);
      assert.equal(hdr.magicNumber, EOT_MAGIC_NUMBER);
      return hdr.familyName;
    });
    assert.ok(embeddedFamilies.includes("MiSans"), JSON.stringify(embeddedFamilies));
    assert.ok(embeddedFamilies.includes("Hedvig Letters Sans"), JSON.stringify(embeddedFamilies));
    assert.ok(embeddedFamilies.includes("KaTeX_Main"), JSON.stringify(embeddedFamilies));

    // Check all 3 FA7 icons were resolved into OOXML custom geometries
    const slideXml = archive.text("ppt/slides/slide1.xml");
    assert.equal((slideXml.match(/<a:custGeom>/g) || []).length, 3);

    // 2. --no-embed-fonts + --transition none
    const plainOut = join(root, "plain.pptx");
    const plainRes = await exportPptx(manifestPath, {
      output: plainOut,
      transition: "none",
      embedFonts: false,
      force: true,
    });
    assert.equal(plainRes.transition, "none");
    assert.equal(plainRes.embedFonts, false);
    const plainArchive = new PptxArchive(plainOut);
    assert.equal(validateSlideOrder(plainArchive, "none"), 1);
    assert.equal([...plainArchive.files.keys()].filter((k) => k.startsWith("ppt/fonts/")).length, 0);

    // 3. Animated deck (xiaomi-yu7-ppt-animation) maintains strict CT_Slide order: transition BEFORE timing
    const animOut = join(root, "yu7-anim.pptx");
    const animRes = await exportPptx(join(projectRoot, "example", "xiaomi-yu7-ppt-animation"), {
      output: animOut,
      transition: "fade",
      embedFonts: true,
      force: true,
    });
    assert.equal(animRes.slides, 8);
    assert.equal(selfCheckPptx(animOut).ok, true);
    const animArchive = new PptxArchive(animOut);
    assert.equal(validateSlideOrder(animArchive, "fade"), 8);
    const slide1Children = childElements(animArchive.xml("ppt/slides/slide1.xml").documentElement).map((n) => n.localName);
    const trIdx = slide1Children.indexOf("transition");
    const tmIdx = slide1Children.indexOf("timing");
    assert.ok(trIdx > 0 && tmIdx > trIdx, `expected transition before timing, got ${JSON.stringify(slide1Children)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectBrowserRequired identifies heatmap/sankey/treemap/sunburst and LaTeX while ignoring currency and HTML theme vars", () => {
  const root = workspace("open-kimi-detect-");
  try {
    const plainDeck = writeInvalidDeck(
      root,
      "plain",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: t1\n    elementType: text\n    bounds: [10, 10, 400, 80]\n    content:\n      text: '<p><span style=\"color: $primary\">Price is $100 and $200</span></p>'\n",
    );
    assert.equal(detectBrowserRequired(plainDeck).required, false);

    const latexDeck = writeInvalidDeck(
      root,
      "latex",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: t1\n    elementType: text\n    bounds: [10, 10, 400, 80]\n    content:\n      text: '<p>Formula $E = mc^2$ here</p>'\n",
    );
    const latexScan = detectBrowserRequired(latexDeck);
    assert.equal(latexScan.required, true);
    assert.equal(latexScan.hasLatex, true);

    const sankeyDeck = writeInvalidDeck(
      root,
      "sankey",
      "version: v2\nsize: [960, 540]\npages: [pages/1.page]\n",
      "elements:\n  - elementId: c1\n    elementType: chart\n    bounds: [10, 10, 400, 300]\n    data: { cols: [s, t, v], rows: [[A, B, 10]] }\n    series:\n      - type: sankey\n        encode: { source: s, target: t, value: v }\n",
    );
    const sankeyScan = detectBrowserRequired(sankeyDeck);
    assert.equal(sankeyScan.required, true);
    assert.equal(sankeyScan.charts[0].type, "sankey");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test(
  "exportPptxViaBrowser embeds local TTF custom font as EOT v2.2 with heatmap chart and LaTeX oMath",
  { skip: !findBrowserExecutable(), timeout: 120000 },
  async () => {
    const root = workspace("open-kimi-browser-font-");
    try {
      const deckDir = join(root, "deck");
      mkdirSync(join(deckDir, "pages"), { recursive: true });
      mkdirSync(join(deckDir, "fonts"), { recursive: true });
      copyFileSync(
        join(projectRoot, "editor", "neo-ppt", "assets", "KaTeX_Main-Regular-ypZvNtVU.ttf"),
        join(deckDir, "fonts", "KaTeX_Main.ttf"),
      );

      const manifestPath = join(deckDir, "deck.pptd");
      writeFileSync(
        manifestPath,
        [
          "version: v2",
          "title: Browser Custom Font + Heatmap + LaTeX",
          "size: [960, 540]",
          "customFonts:",
          "  - family: KaTeX_Main",
          "    src: fonts/KaTeX_Main.ttf",
          "pages:",
          "  - pages/page-1.page",
          "",
        ].join("\n"),
      );
      writeFileSync(
        join(deckDir, "pages", "page-1.page"),
        [
          "pageType: content",
          "background:",
          "  type: solid",
          "  color: '#FFFFFF'",
          "elements:",
          "  - elementId: heading",
          "    elementType: text",
          "    bounds: [40, 24, 880, 56]",
          "    content:",
          "      text: '<p>Browser Export Custom Font Test</p>'",
          "      fontFamily: KaTeX_Main",
          "      fontSize: 30",
          "      color: '#111827'",
          "  - elementId: math-box",
          "    elementType: text",
          "    bounds: [40, 96, 400, 120]",
          "    content:",
          "      text: '<p>Energy: \\(E = mc^2\\) and sum \\(\\sum_{i=1}^{n} x_i^2\\)</p>'",
          "      fontFamily: MiSans",
          "      fontSize: 20",
          "      color: '#1F2937'",
          "  - elementId: hm1",
          "    elementType: chart",
          "    bounds: [460, 96, 460, 380]",
          "    data:",
          "      cols: [day, slot, score]",
          "      rows:",
          "        - [Mon, AM, 82]",
          "        - [Mon, PM, 91]",
          "        - [Tue, AM, 64]",
          "        - [Tue, PM, 95]",
          "    series:",
          "      - type: heatmap",
          "        encode: { x: day, y: slot, value: score }",
          "        colorScheme: ['#DBEAFE', '#1D4ED8']",
          "",
        ].join("\n"),
      );

      const checked = checkPptd(deckDir);
      assert.equal(checked.ok, true, formatIssues(checked));

      const outPptx = join(root, "browser-out.pptx");
      const res = await exportPptxViaBrowser(manifestPath, outPptx, { force: true });
      assert.equal(res.exporter, "node-browser-editor");
      assert.equal(res.slides, 1);
      assert.equal(selfCheckPptx(outPptx).ok, true);

      const archive = new PptxArchive(outPptx);
      assert.deepEqual(packageProblems(archive), []);
      assert.equal(validateSlideOrder(archive, "fade"), 1);

      const fontParts = [...archive.files.keys()].filter((k) => k.startsWith("ppt/fonts/") && k.endsWith(".fntdata"));
      assert.ok(fontParts.length >= 1, JSON.stringify(fontParts));
      const embeddedHeaders = fontParts.map((part) => {
        const bytes = archive.raw(part);
        assert.equal(isEotBuffer(bytes), true, part);
        const hdr = parseEotHeader(bytes);
        assert.equal(hdr.version, EOT_VERSION_2_2, part);
        assert.equal(hdr.magicNumber, EOT_MAGIC_NUMBER, part);
        return hdr;
      });
      const customHdr = embeddedHeaders.find((h) => h.familyName === "KaTeX_Main");
      assert.ok(customHdr, `expected KaTeX_Main in ${JSON.stringify(embeddedHeaders.map((h) => h.familyName))}`);
      assert.equal(customHdr.flags, 0);

      const slideXml = archive.text("ppt/slides/slide1.xml");
      assert.ok((slideXml.match(/<m:oMath\b/g) || []).length >= 2, "expected LaTeX <m:oMath> equations");

      const pngMedia = [...archive.files.keys()].filter((k) => k.startsWith("ppt/media/") && k.endsWith(".png"));
      assert.ok(pngMedia.length >= 1, "expected rendered heatmap PNG in ppt/media/");
      const pngBytes = archive.raw(pngMedia[0]);
      assert.deepEqual([...pngBytes.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);
