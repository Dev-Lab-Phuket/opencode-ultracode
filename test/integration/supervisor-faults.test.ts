import {beforeAll,expect,test} from 'bun:test';import {Database} from 'bun:sqlite';import {execFile} from 'node:child_process';
import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {buildNative} from '../../scripts/test-native';import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
beforeAll(buildNative,60000);
const noop:DurableAdapter={async create(){throw Error('unexpected');},async reconcile(){return {status:'unknown'};}};
const child=(root:string,id:string,point:string,scenario='success')=>new Promise<{code:unknown;out:string}>((resolve,reject)=>{execFile(process.execPath,[new URL('./supervisor-crash-child.ts',import.meta.url).pathname,root,id,point,scenario],{timeout:10000,killSignal:'SIGKILL',maxBuffer:4096},(error,out,stderr)=>{if(stderr)return reject(Error(stderr));resolve({code:error?.code??0,out});});});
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
test('after-result process exit keeps an unconfirmed compacted result from replaying',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-compaction-crash-'));let store=await Store.open(root,join(root,'private'));store.acquire();
 try{
  const c=new Controller(store,noop),baseline={revision:'fixture'},id=await c.propose({source:'await agent("first",{agentType:"writer"});return await agent("must not run",{agentType:"writer"});',args:null,workspace:root,origin:'test',policy:{},models:{},baseline});
  const identity=store.get(id).identity;c.approve(id,identity);store.release();store.close();
  expect((await child(root,id,'after-result','compacted')).code).toBe(77);
  store=await Store.open(root,join(root,'private'));store.acquire();
  const row=store.calls(id)[0]!;expect(row.release_seq).toBeNull();
  expect(await store.readArtifact({hash:row.blob!,bytes:row.bytes!})).toMatchObject({ok:false,error:{code:'NATIVE_INPUT_HISTORY_UNAVAILABLE',retryable:false,outcomeCertainty:'unknown'}});
  expect(store.head(id).state).toBe('failed');
  const settlements=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RunSettled'").all(id) as {payload:string}[];
  expect(settlements.map(e=>JSON.parse(e.payload))).toEqual([{state:'failed',error:expect.stringContaining('INTERRUPTION_UNCONFIRMED')}]);
  await expect(new Controller(store,noop).execute(id,identity,baseline)).rejects.toThrow('TERMINAL_RESUME_FORBIDDEN');
  expect(store.calls(id)).toHaveLength(1);
 }finally{store.close();await rm(root,{recursive:true,force:true});}
},15000);
