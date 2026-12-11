import {expect,test} from 'bun:test';import {execFileSync,spawnSync} from 'node:child_process';import {mkdtemp,rm,readdir,stat,copyFile,writeFile,readFile} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';import {buildPublication,verifyPublication,shimBinary,shimSource} from '../../src/storage/build-publication';
test('shim provenance rejects corrupt/stale binary; sanitizer crash temps remain bounded',async()=>{
 buildPublication();const root=await mkdtemp(join(tmpdir(),'uc-shim-'));try{
 const copy=join(root,'copy.dylib');await copyFile(shimBinary,copy);await copyFile(shimBinary+'.json',copy+'.json');verifyPublication(copy);await writeFile(copy,'corrupt');expect(()=>verifyPublication(copy)).toThrow('SHIM_PROVENANCE');await copyFile(shimBinary,copy);const identity=JSON.parse(await readFile(copy+'.json','utf8'));identity.source='stale';await writeFile(copy+'.json',JSON.stringify(identity));expect(()=>verifyPublication(copy)).toThrow('SHIM_PROVENANCE');
 for(const flag of ['UC_PUBLICATION_TEST_CRASH','UC_PUBLICATION_TEST_CRASH_AFTER_WRITE']){
  const dir=join(root,flag);const {mkdir}=await import('node:fs/promises');await mkdir(dir);const binary=join(root,flag+'.bin');execFileSync('/usr/bin/clang',['-g','-fsanitize=address,undefined','-fno-sanitize-recover=all','-D'+flag,shimSource,new URL('./storage-shim-main.c',import.meta.url).pathname,'-o',binary]);
  for(let i=0;i<4;i++){const result=spawnSync(binary,[dir],{env:{ASAN_OPTIONS:'abort_on_error=1:symbolize=0',UBSAN_OPTIONS:'halt_on_error=1'},timeout:2000,encoding:'utf8'});expect(result.stderr).toBe('');expect(result.status).toBe(i===0?(flag.endsWith('AFTER_WRITE')?78:77):1);expect(await readdir(dir)).toEqual(['.owned-fixed.tmp']);expect((await stat(join(dir,'.owned-fixed.tmp'))).size).toBeLessThanOrEqual(7);}
 }
 }finally{await rm(root,{recursive:true,force:true});}
},15000);
