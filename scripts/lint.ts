import {readdir,mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {sourceHash} from '../src/library/workflows';
import {join} from 'node:path';
import {validateSource} from '../src/contracts/source';
import {stripMeta} from '../src/library/meta';

const roots=['src','test','scripts'];
const guestRoots=['examples/','test/integration/fixtures/generated/','test/fixtures/claude/','test/fixtures/reference-workflows/'];
const normal:string[]=[],guests:string[]=[];
async function walk(directory:string):Promise<void>{
 for(const entry of await readdir(directory,{withFileTypes:true})){
  const path=join(directory,entry.name);
  if(entry.isSymbolicLink())throw Error('LINT_SYMLINK:'+path);
  if(entry.isDirectory())await walk(path);
  else if(/\.(?:[cm]?[jt]sx?|json)$/.test(path)){
   if(path.endsWith('.js')&&guestRoots.some(root=>path.startsWith(root)))guests.push(path);
   else normal.push(path);
  }
 }
}
for(const root of roots)await walk(root);
const biome=join(process.cwd(),'node_modules','.bin','biome');
let failed=false;
if(!process.argv.includes('--guest-only')&&normal.length){const result=Bun.spawnSync([biome,'lint','--diagnostic-level=error',...normal.sort()],{stdout:'inherit',stderr:'inherit'});failed=result.exitCode!==0;}
if(!guests.length)throw Error('GUEST_LINT_EMPTY');
for(const path of guests.sort()){
 const source=await Bun.file(path).text();
 if(path.startsWith('test/fixtures/reference-workflows/')){const {lintWorkflow}=await import('../src/library/lint');const result=lintWorkflow(source,path);if(!result.ok){console.error(path,result.diagnostics);failed=true;}continue;}
 try{
  // Production Acorn validator checks exact async function-body boundaries without execution.
  validateSource(source);
  // Generated compiler artifact only; original bytes and all lint diagnostics remain authoritative.
  const wrapped='async function guest(args, workflow) {\n'+stripMeta(source)+'\n}\n';
  const temporary=await mkdtemp(join(tmpdir(),'ultracode-guest-lint-'));
  try{const artifact=join(temporary,'guest.js');await writeFile(artifact,wrapped);const result=Bun.spawnSync([biome,'lint','--diagnostic-level=error',artifact],{stdout:'inherit',stderr:'inherit'});if(result.exitCode!==0)failed=true;}finally{await rm(temporary,{recursive:true,force:true});}
  if(sourceHash(await Bun.file(path).text())!==sourceHash(source))throw Error('GUEST_SOURCE_CHANGED');
 }catch(error){console.error(path+': '+String(error));failed=true;}
}
console.info('Guest-body lint: '+guests.length+' files (production Acorn + wrapped Biome); normal lint: '+(process.argv.includes('--guest-only')?'skipped by explicit focused flag':normal.length+' files')+'. Stored guest sources unchanged.');
process.exitCode=failed?1:0;
