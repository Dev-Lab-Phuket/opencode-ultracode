import {resolve,dirname,basename} from 'node:path';
import {execute,suite} from './test-suite';
import {nativeIdentity} from '../src/runtime/build-native';
const fast=process.argv.includes('--fast');
const started=performance.now();
async function parallel(tasks:(()=>Promise<number>)[]){const codes=await Promise.all(tasks.map(task=>task()));return codes.find(code=>code!==0)??0;}
export async function relatedTests(changed:string[]){
 const tests=Array.from(new Bun.Glob('test/{unit,integration}/**/*.test.ts').scanSync('.'));
 const sources=Array.from(new Bun.Glob('{src,scripts,test}/**/*.{ts,tsx}').scanSync('.'));
 const importsByFile=await Promise.all(sources.map(async file=>({file,imports:Array.from((await Bun.file(file).text()).matchAll(/(?:from\s*|import\s*\()(['"])(\.[^'"]+)\1/g),match=>resolve(dirname(file),match[2]!))})));
 const impacted=new Set(changed.map(file=>resolve(file)));let grew=true;
 // Follow static relative imports transitively; naming catches convention-based fixtures.
 while(grew){grew=false;for(const {file,imports} of importsByFile){if(impacted.has(resolve(file)))continue;if(imports.some(path=>[path,path+'.ts',path+'.tsx',path+'/index.ts'].some(candidate=>impacted.has(candidate)))){impacted.add(resolve(file));grew=true;}}}
 const names=changed.map(file=>basename(file).replace(/\.(test\.)?tsx?$/,''));
 const selected=tests.filter(file=>impacted.has(resolve(file))||names.some(name=>basename(file)===name+'.test.ts'));
 return selected.length?selected:tests.filter(file=>file.startsWith('test/unit/'));
}
async function main(){
 if(fast){
  const diff=Bun.spawnSync(['git','diff','HEAD','--name-only','--diff-filter=ACMRD'],{stdout:'pipe',stderr:'pipe'});if(diff.exitCode)throw Error(diff.stderr.toString());
  const untracked=Bun.spawnSync(['git','ls-files','--others','--exclude-standard'],{stdout:'pipe',stderr:'pipe'});if(untracked.exitCode)throw Error(untracked.stderr.toString());
  const changed=(diff.stdout.toString()+'\n'+untracked.stdout.toString()).trim().split('\n').filter(Boolean);
  const selected=await relatedTests(changed);console.log('Fast gate selected '+selected.length+' unit/integration files; full host/security/release coverage remains in check.');
  try{await nativeIdentity();}catch{const code=await execute(['run','build']);if(code)return code;}
  await (await import('./build-tui')).buildTui();await (await import('./build-server')).buildServer();
  process.env.ULTRACODE_TEST_NATIVE_READY='1';
  return parallel([...['typecheck','typecheck:tui','lint'].map(stage=>()=>execute(['run',stage])),async()=>{for(const name of ['unit','integration']){const files=selected.filter(file=>file.startsWith('test/'+name+'/'));if(files.length){const code=await suite(name,files);if(code)return code;}}return 0;}]);
 }
 // A valid existing build is reused, but never trust an environment flag as provenance.
 try{await nativeIdentity();if(!await Bun.file('dist/tui.js').exists())throw Error('TUI missing');}catch{const code=await execute(['run','build']);if(code)return code;}
 // TUI compilation is cheap; compile once here so edits never use stale output.
 await (await import('./build-tui')).buildTui();await (await import('./build-server')).buildServer();
 process.env.ULTRACODE_TEST_NATIVE_READY='1';
 let code=await parallel([...['typecheck','typecheck:tui','lint'].map(stage=>()=>execute(['run',stage])),()=>suite('unit')]);if(code)return code;
 // Security asserts real CPU/watchdog limits; do not contend with typecheck/unit workers.
 code=await suite('security');if(code)return code;
 for(const name of ['integration','host']){code=await suite(name);if(code)return code;}
 return execute(['run','test:release']);
}
if(import.meta.main){const code=await main();console.log(`[timing] ${fast?'check:fast':'check'} total: ${((performance.now()-started)/1000).toFixed(2)}s (exit ${code})`);process.exit(code);}
