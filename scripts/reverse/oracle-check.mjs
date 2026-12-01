// Oracle-only differential harness. Not imported by the runtime or default tests.
// Usage: node scripts/reverse/oracle-check.mjs [path-to-kimi-slides-cli]
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
const app=process.argv[2] || process.env.KIMI_SLIDES_BIN || '/Applications/Kimi.app/Contents/Resources/resources/kimi-slides';
const repo='/Users/yanbing/Developer/open-kimi-ppt-skill';
const root=mkdtempSync(join(tmpdir(),'pptd-matrix-'));
const baseManifest=`version: v2\nsize: [960, 540]\ntheme:\n  colors:\n    ok: '#fff'\n  textStyles:\n    body: {fontSize: 18}\npages: [pages/1.page]\n`;
const page=(body)=>`elements:\n${body}`;
const cases={
  root_missing_version:[`size: [960, 540]\npages: [pages/1.page]\n`,page(`  - {elementId: t, elementType: text, bounds: [0,0,10,10], content: {text: hi}}\n`)],
  root_missing_size:[`version: v2\npages: [pages/1.page]\n`,page(`  - {elementId: t, elementType: text, bounds: [0,0,10,10], content: {text: hi}}\n`)],
  root_missing_pages:[`version: v2\nsize: [960, 540]\n`,null],
  root_unknown:[`${baseManifest}foo: 1\n`,page(`  - {elementId: t, elementType: text, bounds: [0,0,10,10], content: {text: hi}}\n`)],
  font_missing:[`version: v2\nsize: [960, 540]\ncustomFonts: [{family: X, src: nope.ttf}]\npages: [pages/1.page]\n`,page(`  - {elementId: t, elementType: text, bounds: [0,0,10,10], content: {text: hi}}\n`)],
  font_bad:[`version: v2\nsize: [960, 540]\ncustomFonts: [{}]\npages: [pages/1.page]\n`,page(`  - {elementId: t, elementType: text, bounds: [0,0,10,10], content: {text: hi}}\n`)],
  page_missing_elements:[baseManifest,`pageType: content\n`],
  page_unknown:[baseManifest,`foo: 1\nelements: []\n`],
  page_type_bad:[baseManifest,`pageType: 1\nelements: []\n`],
  notes_bad:[baseManifest,`notes: 1\nelements: []\n`],
  background_bad:[baseManifest,`background: {type: nope}\nelements: []\n`],
  element_missing_id:[baseManifest,page(`  - {elementType: text, bounds: [10,10,10,10], content: {text: hi}}\n`)],
  element_missing_bounds:[baseManifest,page(`  - {elementId: t, elementType: text, content: {text: hi}}\n`)],
  element_zero_size:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,0,10], content: {text: hi}}\n`)],
  element_rotation_bad:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], rotation: nope, content: {text: hi}}\n`)],
  element_opacity_badtype:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], opacity: nope, content: {text: hi}}\n`)],
  element_flip_bad:[baseManifest,page(`  - {elementId: s, elementType: shape, bounds: [10,10,10,10], shapeName: rect, flip: [true]}\n`)],
  text_missing_text:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], content: {fontSize: 18}}\n`)],
  text_style_bad:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], content: {text: hi, style: nope}}\n`)],
  text_color_bad:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], content: {text: hi, color: 1}}\n`)],
  text_fontsize_bad:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], content: {text: hi, fontSize: '18'}}\n`)],
  text_bold_bad:[baseManifest,page(`  - {elementId: t, elementType: text, bounds: [10,10,10,10], content: {text: hi, bold: 'true'}}\n`)],
  shape_missing_name:[baseManifest,page(`  - {elementId: s, elementType: shape, bounds: [10,10,10,10]}\n`)],
  shape_custom_missing_path:[baseManifest,page(`  - {elementId: s, elementType: shape, bounds: [10,10,10,10], shapeName: custom, viewBox: [10,10]}\n`)],
  line_missing_viewbox:[baseManifest,page(`  - {elementId: l, elementType: line, bounds: [10,10,10,10], points: '0,0 1,1'}\n`)],
  line_bad_arrow:[baseManifest,page(`  - {elementId: l, elementType: line, bounds: [10,10,10,10], viewBox: [10,10], points: '0,0 1,1', arrow: ['bad']}\n`)],
  image_missing_src:[baseManifest,page(`  - {elementId: i, elementType: image, bounds: [10,10,10,10]}\n`)],
  image_not_found:[baseManifest,page(`  - {elementId: i, elementType: image, bounds: [10,10,10,10], src: nope.png}\n`)],
  icon_missing_name:[baseManifest,page(`  - {elementId: i, elementType: icon, bounds: [10,10,10,10]}\n`)],
  table_missing_rows:[baseManifest,page(`  - {elementId: t, elementType: table, bounds: [10,10,10,10], columnWidths: [1], rowHeights: [1]}\n`)],
  table_missing_widths:[baseManifest,page(`  - {elementId: t, elementType: table, bounds: [10,10,10,10], rows: [[{text: a}]], rowHeights: [1]}\n`)],
  chart_missing_data:[baseManifest,page(`  - {elementId: c, elementType: chart, bounds: [10,10,100,100], series: [{type: bar, encode: {x: x, y: y}}]}\n`)],
  chart_missing_series:[baseManifest,page(`  - {elementId: c, elementType: chart, bounds: [10,10,100,100], data: {cols: [x,y], rows: [[a,1]]}}\n`)],
  chart_dup_cols:[baseManifest,page(`  - {elementId: c, elementType: chart, bounds: [10,10,100,100], data: {cols: [x,x], rows: [[a,1]]}, series: [{type: bar, encode: {x: x, y: x}}]}\n`)],
  chart_row_length:[baseManifest,page(`  - {elementId: c, elementType: chart, bounds: [10,10,100,100], data: {cols: [x,y], rows: [[a]]}, series: [{type: bar, encode: {x: x, y: y}}]}\n`)],
  chart_unknown_type:[baseManifest,page(`  - {elementId: c, elementType: chart, bounds: [10,10,100,100], data: {cols: [x,y], rows: [[a,1]]}, series: [{type: nope, encode: {x: x, y: y}}]}\n`)],
  anim_missing_effect:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n`],
  anim_bad_trigger:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n    effect: fade-in\n    trigger: nope\n`],
  anim_bad_duration:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n    effect: fade-in\n    durationMs: 0\n`],
  anim_missing_path:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n    effect: motion-path\n`],
  anim_bad_color:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n    effect: fill-color\n    color: red\n`],
  anim_bad_amount:[baseManifest,`elements: []\nanimations:\n  - elementId: nope\n    effect: transparency\n    amount: 2\n`],
};
function normalize(out){return out.trim().split('\n').filter(Boolean).map(l=>l.replace(/\s+$/,'')).join('\n');}
let diffs=0;
for(const [name,[manifest,pageText]] of Object.entries(cases)){
  const dir=join(root,name);mkdirSync(join(dir,'pages'),{recursive:true});writeFileSync(join(dir,'deck.pptd'),manifest);if(pageText!==null)writeFileSync(join(dir,'pages/1.page'),pageText);
  const a=spawnSync(app,['check',dir,'--level','keep'],{encoding:'utf8'});
  const b=spawnSync(process.execPath,[join(repo,'bin/open-kimi-ppt-skill.js'),'check',dir,'--level','keep'],{encoding:'utf8',cwd:repo});
  const ao=normalize(a.stdout+a.stderr), bo=normalize(b.stdout+b.stderr);
  if(ao!==bo || (a.status===0)!==(b.status===0)){
    diffs++; console.log(`\n=== ${name} appExit=${a.status} nodeExit=${b.status} ===`); console.log('APP:',ao||'(empty)'); console.log('NODE:',bo||'(empty)');
  }
}
console.log(`\nDIFFS=${diffs} TOTAL=${Object.keys(cases).length} ROOT=${root}`);
