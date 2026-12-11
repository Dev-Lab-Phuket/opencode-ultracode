import {test,expect} from 'bun:test';import {execFileSync} from 'node:child_process';import {mkdtemp,mkdir,readFile,writeFile,rm,readdir} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join,resolve} from 'node:path';
const root=resolve(import.meta.dir,'../..');
test('offline rebuild ignores stale extraction and failed publish retains valid pair',async()=>{
 const temp=await mkdtemp(join(tmpdir(),'uc-rebuild-'));try{
 execFileSync('bun',['scripts/release.ts'],{cwd:root});const tar=join(temp,'preview.tgz');execFileSync('bun',['pm','pack','--filename',tar,'--ignore-scripts'],{cwd:root});execFileSync('tar',['-xzf',tar,'-C',temp]);const packed=join(temp,'package');await writeFile(join(packed,'bun.lock'),await readFile(join(packed,'vendor/dependencies.lock')));execFileSync('bun',['install','--offline','--frozen-lockfile','--ignore-scripts'],{cwd:packed});
 const stale=join(packed,'dist/native-tracker-source');await mkdir(stale);for(const file of ['quickjs.h','quickjs.c','extra.h'])await writeFile(join(stale,file),'#error STALE_TREE_MUST_NOT_COMPILE\n');
 const binary=join(packed,'dist/native-worker'),manifest=binary+'.json';const oldBinary=await readFile(binary),oldManifest=await readFile(manifest);
 const failed=Bun.spawnSync(['bun','scripts/rebuild.ts'],{cwd:packed,env:{...process.env,ULTRACODE_REBUILD_FAULT:'before-publish'},timeout:90000});expect(failed.exitCode).not.toBe(0);expect(failed.stderr.toString()).toContain('REBUILD_FAULT_BEFORE_PUBLISH');expect((await readFile(binary)).equals(oldBinary)).toBe(true);expect((await readFile(manifest)).equals(oldManifest)).toBe(true);execFileSync('bun',['scripts/install.ts'],{cwd:packed});
 const rebuilt=execFileSync('bun',['scripts/rebuild.ts'],{cwd:packed,timeout:90000,encoding:'utf8'});expect(rebuilt).toContain('exclusive verified archive');execFileSync('bun',['scripts/install.ts'],{cwd:packed});expect(JSON.parse(await readFile(manifest,'utf8')).verifiedExtraction).toBe(true);expect(await readFile(join(stale,'quickjs.h'),'utf8')).toContain('STALE_TREE');expect((await readdir(join(packed,'dist'))).some(p=>p.startsWith('.verified-rebuild-'))).toBe(false);
 // The offline publisher must produce the same identity accepted by runtime and prepack.
 const identityCheck=execFileSync('bun',['-e',"const {nativeIdentity}=await import('./src/runtime/build-native.ts');console.log(JSON.stringify(await nativeIdentity()));"],{cwd:packed,encoding:'utf8'});expect(JSON.parse(identityCheck).verifiedExtraction).toBe(true);
 execFileSync('bun',['pm','pack','--filename',join(temp,'rebuilt.tgz')],{cwd:packed,timeout:30000});
 const validManifest=await readFile(manifest,'utf8'),identity=JSON.parse(validManifest);
 try{for(const field of ['engine','archive','source','bootstrap','binary','platform','arch']){
  await writeFile(manifest,JSON.stringify({...identity,[field]:'regression-mismatch'}));
  const refused=Bun.spawnSync(['bun','scripts/release.ts'],{cwd:packed,timeout:10000}),error=refused.stderr.toString();
  expect(refused.exitCode).not.toBe(0);expect(error).toContain('BINARY_PROVENANCE: '+field+': expected='+JSON.stringify(identity[field])+' observed="regression-mismatch"');expect(error).toContain('bun run rebuild:native');expect(error).toContain('Do not edit the manifest');
 }}finally{await writeFile(manifest,validManifest);}
 }finally{await rm(temp,{recursive:true,force:true});}
},180000);
