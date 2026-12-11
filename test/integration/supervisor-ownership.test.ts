import {expect,test} from 'bun:test';import {spawn,execFile} from 'node:child_process';import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import {Store} from '../../src/storage/store';
test('independent competing process cannot acquire until prior process is confirmed dead',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-owner-')),script=new URL('./supervisor-owner-child.ts',import.meta.url).pathname;
 const first=spawn(process.execPath,[script,root,'hold'],{stdio:['ignore','pipe','pipe']});
 try{const original=await new Promise<{epoch:number}>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('owner startup')),3000);first.stdout.once('data',b=>{clearTimeout(timer);resolve(JSON.parse(b.toString()));});first.once('error',reject);});
  const competitor=await new Promise<number|undefined>(resolve=>execFile(process.execPath,[script,root],{timeout:3000},e=>resolve(e?.code as number)));expect(competitor).toBe(3);
  const dead=new Promise<void>(resolve=>first.once('close',()=>resolve()));first.kill('SIGKILL');await dead;
  const store=await Store.open(root,join(root,'private'));try{expect(store.acquire().epoch).toBeGreaterThan(original.epoch);store.release();}finally{store.close();}
 }finally{first.kill('SIGKILL');await rm(root,{recursive:true,force:true});}
},10000);
