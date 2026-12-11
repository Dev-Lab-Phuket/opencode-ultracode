import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm,writeFile,symlink} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Context} from '@opencode/plugin/promise/plugin';
import {Store,type BlobRef} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {configureSnapshotCache,viewSnapshot} from '../../src/control/snapshot';
import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);
const DEFAULT_BYTES=64*1024*1024;
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'uc-completion-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const ctx={session:{get:async()=>({title:'Origin'})}} as unknown as Context;
 const service=new ControlService(store,{async propose(c){const id=await c.propose({source:'return 1;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},async adapter(){throw Error('unused');},delivery(){throw Error('unused');},async baseline(){return null;}});
 const {id}=await service.propose({});
 const use=(ref:BlobRef)=>store.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET blob=excluded.blob,bytes=excluded.bytes').run('delivery',id,'accepted',ref.hash,ref.bytes);
 const artifact=async(value:unknown)=>{const ref=await store.artifact(id,value);store.reference(id,ref);return ref;};
 const read=store.readArtifact.bind(store);let reads=0,fail=false;store.readArtifact=async ref=>{reads++;if(fail)throw Error('HISTORY_CORRUPT');return read(ref);};
 return {store,id,use,artifact,read,reads:()=>reads,fail:(value:boolean)=>{fail=value;},view:()=>viewSnapshot(ctx,service,'origin'),async close(){await service.close();await rm(root,{recursive:true,force:true});}};
}
test('completion snapshots read once cold, reuse full payload and text warm, and isolate response mutations',async()=>{
 configureSnapshotCache({completionBytesMax:DEFAULT_BYTES});const f=await fixture();
 try{
  const payload={ok:false,output:{nested:[{text:'é😀\nquoted \" '+ 'x'.repeat(20000)}]},error:{code:'EXAMPLE',message:'Still failed'},extra:['all fields',null,42]};
  const ref=await f.artifact(payload);f.use(ref);f.store.transaction(()=>{f.store.db.query('UPDATE runs SET state=? WHERE id=?').run('failed',f.id);f.store.event(f.id,'RunSettled',{state:'failed',error:'Still failed'});});
  const before=f.reads(),first=await f.view();expect(f.reads()-before).toBe(1);const expected=structuredClone(first);
  expect(first.runs[0].result).toEqual(payload);expect(first.runs[0].resultText).toBe(JSON.stringify(await f.read(ref),null,2));expect(first.runs[0].state).toBe('failed');expect(first.runs[0].displayState).toBe('failed');expect(first.runs[0].error).toBe('Still failed');
  (first.runs[0].result as typeof payload).output.nested[0].text='mutated';(first.runs[0].result as typeof payload).extra.push('mutation');first.runs[0].resultText='mutated';
  const warm=await f.view();expect(f.reads()-before).toBe(1);expect(warm).toEqual(expected);expect(warm.runs[0].result).not.toBe(first.runs[0].result);
  configureSnapshotCache({});await f.view();expect(f.reads()-before).toBe(2);
 }finally{await f.close();configureSnapshotCache({completionBytesMax:DEFAULT_BYTES});}
});
test('completion reference changes invalidate payload and bytes; missing delivery omits result fields',async()=>{
 const f=await fixture();try{
  const a=await f.artifact({output:'first'}),b=await f.artifact({output:'second'});f.use(a);const before=f.reads();await f.view();f.use(b);expect((await f.view()).runs[0].result).toEqual({output:'second'});expect(f.reads()-before).toBe(2);
  f.use({...b,bytes:b.bytes+1});await expect(f.view()).rejects.toThrow('HISTORY_CORRUPT');f.use(b);expect((await f.view()).runs[0].resultText).toBe(JSON.stringify({output:'second'},null,2));expect(f.reads()-before).toBe(3);
  f.store.db.query('DELETE FROM completion_deliveries WHERE run_id=?').run(f.id);const run=(await f.view()).runs[0];expect('result' in run).toBe(false);expect('resultText' in run).toBe(false);
 }finally{await f.close();}
});
test('completion cache evicts by retained payload and formatted text bytes, and bypasses oversized entries',async()=>{
 configureSnapshotCache({completionBytesMax:6000});const f=await fixture();try{
  const a=await f.artifact({output:'a'.repeat(1000)}),b=await f.artifact({output:'b'.repeat(1000)}),large=await f.artifact({output:'z'.repeat(4000)});const before=f.reads();
  f.use(a);await f.view();await f.view();expect(f.reads()-before).toBe(1);
  f.use(b);await f.view();await f.view();expect(f.reads()-before).toBe(2);
  f.use(a);expect((await f.view()).runs[0].result).toEqual({output:'a'.repeat(1000)});expect(f.reads()-before).toBe(3);
  f.use(large);const first=await f.view(),second=await f.view();expect(first).toEqual(second);expect(first.runs[0].resultText).toBe(JSON.stringify({output:'z'.repeat(4000)},null,2));expect(f.reads()-before).toBe(5);
  f.use(a);await f.view();expect(f.reads()-before).toBe(5);
 }finally{await f.close();configureSnapshotCache({completionBytesMax:DEFAULT_BYTES});}
});
test('completion cache never shares validation across stores or retains failed reads',async()=>{
 const a=await fixture(),b=await fixture();try{
  const payload={output:'same hash in two stores'},ref=await a.artifact(payload),other=await b.artifact(payload);expect(ref).toEqual(other);a.use(ref);b.use(other);const ar=a.reads(),br=b.reads();await a.view();
  b.fail(true);await expect(b.view()).rejects.toThrow('HISTORY_CORRUPT');await expect(b.view()).rejects.toThrow('HISTORY_CORRUPT');expect(b.reads()-br).toBe(2);
  b.fail(false);expect((await b.view()).runs[0].result).toEqual(payload);await b.view();await a.view();expect(b.reads()-br).toBe(3);expect(a.reads()-ar).toBe(1);
 }finally{await a.close();await b.close();}
});
test('warm completions reject unavailable artifacts, discard the hit, and validate restored artifacts again',async()=>{
 const f=await fixture();try{
  const payload={output:'immutable history'},ref=await f.artifact(payload),path=join(f.store.root,'artifacts',ref.hash);f.use(ref);const before=f.reads();await f.view();await rm(path);
  await expect(f.view()).rejects.toThrow('HISTORY_CORRUPT');await expect(f.view()).rejects.toThrow('HISTORY_CORRUPT');expect(f.reads()-before).toBe(2);
  await writeFile(path,JSON.stringify(payload));expect((await f.view()).runs[0].result).toEqual(payload);expect(f.reads()-before).toBe(3);
  await rm(path);const target=join(f.store.root,'substitute');await writeFile(target,JSON.stringify(payload));await symlink(target,path);await expect(f.view()).rejects.toThrow('HISTORY_CORRUPT');await expect(f.view()).rejects.toThrow('HISTORY_CORRUPT');expect(f.reads()-before).toBe(4);
 }finally{await f.close();}
});
test('overlapping snapshots account a shared cache entry once',async()=>{
 configureSnapshotCache({completionBytesMax:10000});const f=await fixture();try{
  const a=await f.artifact({output:'a'.repeat(1000)}),b=await f.artifact({output:'b'.repeat(1000)});f.use(a);const before=f.reads();
  const views=await Promise.all([f.view(),f.view()]);expect(views[0]).toEqual(views[1]);const cold=f.reads()-before;expect(cold).toBeGreaterThan(0);expect(cold).toBeLessThanOrEqual(2);
  f.use(b);await f.view();f.use(a);await f.view();expect(f.reads()-before).toBe(cold+1);
 }finally{await f.close();configureSnapshotCache({completionBytesMax:DEFAULT_BYTES});}
});
