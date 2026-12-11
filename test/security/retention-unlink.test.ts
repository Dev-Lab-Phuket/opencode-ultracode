import {test,expect} from 'bun:test';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {shimSource} from '../../src/storage/build-publication';
test('native unlink failure leaks safely; process death between unlink and fsync retries honestly',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-unlink-'));try{
  const name='a'.repeat(64);for(const flag of ['UC_UNLINK_TEST_ERROR','UC_UNLINK_TEST_CRASH','NORMAL']){
   const binary=join(root,flag);execFileSync('/usr/bin/clang',['-g','-fsanitize=address,undefined',...(flag==='NORMAL'?[]:['-D'+flag]),shimSource,new URL('./retention-unlink-main.c',import.meta.url).pathname,'-o',binary]);
   await writeFile(join(root,name),'orphan');const run=()=>spawnSync(binary,[root,name],{encoding:'utf8',timeout:2000});const result=run();expect(result.stderr).toBe('');expect(result.status).toBe(flag==='NORMAL'?0:flag==='UC_UNLINK_TEST_CRASH'?79:3);
   if(flag==='UC_UNLINK_TEST_ERROR')expect(await readFile(join(root,name),'utf8')).toBe('orphan');else{await expect(readFile(join(root,name))).rejects.toThrow();expect(run().status).toBe(10);}
  }
 }finally{await rm(root,{recursive:true,force:true});}
},15000);
