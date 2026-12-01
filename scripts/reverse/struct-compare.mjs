import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { parse } from 'yaml';
const app='/Applications/Kimi.app/Contents/Resources/resources/kimi-slides';
const repo='/Users/yanbing/Developer/open-kimi-ppt-skill';
for(const src of process.argv.slice(2)){
 const a=mkdtempSync(join(tmpdir(),'app-struct-')), n=mkdtempSync(join(tmpdir(),'node-struct-'));
 let r=spawnSync(app,['convert',src,'-o',a],{encoding:'utf8'}); if(r.status) throw new Error(r.stdout+r.stderr);
 r=spawnSync(process.execPath,[join(repo,'bin/open-kimi-ppt-skill.js'),'convert',src,'-o',n],{encoding:'utf8',cwd:repo}); if(r.status) throw new Error(r.stdout+r.stderr);
 const am=parse(readFileSync(join(a,readdirSync(a).find(f=>f.endsWith('.pptd'))),'utf8'));
 const nm=parse(readFileSync(join(n,readdirSync(n).find(f=>f.endsWith('.pptd'))),'utf8'));
 let mp=0, me=0;
 for(let i=0;i<Math.max(am.pages.length,nm.pages.length);i++){
  const ap=parse(readFileSync(join(a,am.pages[i]),'utf8')); const np=parse(readFileSync(join(n,nm.pages[i]),'utf8'));
  const as=ap.elements.map(e=>[e.elementId,e.elementType,e.bounds]); const ns=np.elements.map(e=>[e.elementId,e.elementType,e.bounds]);
  if(JSON.stringify(as)!==JSON.stringify(ns)){mp++; const max=Math.max(as.length,ns.length); let c=0; for(let j=0;j<max;j++) if(JSON.stringify(as[j])!==JSON.stringify(ns[j])) c++; me+=c; console.log('DIFF',src,'page',i+1,'elements',c,'app',as.length,'node',ns.length);}
 }
 console.log('RESULT',src,'pages',am.pages.length,'mismatch_pages',mp,'mismatch_elements',me,'appOut',a,'nodeOut',n);
}
