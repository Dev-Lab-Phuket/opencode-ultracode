import {beforeAll,expect,test} from 'bun:test';import {Database} from 'bun:sqlite';import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {buildNative} from '../../scripts/test-native';import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
beforeAll(buildNative,60000);
const noop:DurableAdapter={async create(){throw Error('unexpected');},async reconcile(){return {status:'unknown'};}};
const child=(root:string,id:string,point:string)=>new Promise<{code:unknown;out:string}>((resolve,reject)=>{execFile(process.execPath,[new URL('./supervisor-crash-child.ts',import.meta.url).pathname,root,id,point],{timeout:10000,killSignal:'SIGKILL',maxBuffer:4096},(error,out,stderr)=>{if(stderr)return reject(Error(stderr));resolve({code:error?.code??0,out});});});
test('real owner-process crashes around dispatch/result/release/outbox never duplicate writer',async()=>{
 for(const point of ['before-intent','after-intent','before-dispatch','after-dispatch','before-result','after-result-artifact','after-result','before-release','after-release','before-outbox','after-outbox']){
  const root=await mkdtemp(join(tmpdir(),'uc-crash-'));let store=await Store.open(root,join(root,'private'));store.acquire();
  try{
   const c=new Controller(store,noop),id=await c.propose({source:'return await agent("once",{label:"w",agentType:"writer"});',args:null,workspace:root,origin:'test',policy:{},models:{},baseline:{revision:'fixture'}});c.approve(id,store.get(id).identity);store.release();store.close();
   const crashed=await child(root,id,point);expect(crashed.code).toBe(77);
   const recovered=await child(root,id,'none');expect(recovered.code).toBe(0);
   store=await Store.open(root,join(root,'private'));const state=store.get(id).state;
   const effects=new Database(join(root,'effects.sqlite'));const count=(effects.query('SELECT count(*) AS n FROM effects').get() as {n:number}).n;effects.close();
   expect(count).toBeLessThanOrEqual(1);
   expect(state).toBe('succeeded');
  }finally{store.close();await rm(root,{recursive:true,force:true});}
 }
},30000);
