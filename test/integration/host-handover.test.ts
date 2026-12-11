import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Context} from '@opencode/plugin/promise/plugin';
import {Store} from '../../src/storage/store';
import {ControlService,type ServiceDependencies} from '../../src/control/service';

// Regression: several directories of one project unloaded together during a plugin upgrade. The handover found no
// live host (NO_LIVE_HOST), threw before project ownership was released, and left approved runs with no driving task.
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'uc-handover-')),store=await Store.open(root,join(root,'data'));store.acquire();
 let adapters=0;
 const deps:ServiceDependencies={
  async propose(c){const id=await c.propose({source:'return 1;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){adapters++;return {async create(){throw Error('NO_CHILD');},async reconcile(){return {status:'unknown'};}};},
  delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;},
 };
 const service=new ControlService(store,deps);
 const orphan=async()=>{const p=await service.propose({});store.transaction(()=>{store.db.query('INSERT INTO workflow_approvals VALUES(?,?)').run(p.id,p.identity);store.db.query("UPDATE runs SET state='recovering' WHERE id=?").run(p.id);});return p.id;};
 return {root,store,service,orphan,adapters:()=>adapters};
}
const host=(directory:string)=>({location:{directory}}) as unknown as Context;

test('handover without a live host does not throw and leaves a driven run recovering',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-handover-live-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const leaving=host(root);let created:()=>void=()=>{};const started=new Promise<void>(resolve=>{created=resolve;});
 const service=new ControlService(store,{
  async propose(c){const id=await c.propose({source:'return await agent("x",{label:"a",agentType:"writer"});',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {host:leaving,async create(_p,signal){created();return {result:new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(Error('ABORTED')),{once:true})),async interrupt(){return 'unknown' as const;}};},async reconcile(){return {status:'unknown' as const};}};},
  delivery(){return {async send(){},async inspect(){return 'accepted' as const;}};},async baseline(){return null;},
 });
 try{
  const p=await service.propose({});await service.approve(p.id,1,{async assert(){}});await started;
  await service.migrateHost(leaving,()=>{throw Error('NO_LIVE_HOST');});
  expect(store.head(p.id).state).toBe('recovering');expect(service.isActive(p.id)).toBe(false);
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},10000);

test('a joining location resumes approved runs that no task drives, once',async()=>{
 const f=await fixture();
 try{
  const id=await f.orphan();
  expect(f.service.resumeUnowned()).toEqual([id]);
  expect(f.service.resumeUnowned()).toEqual([]);
  await f.service.wait(id);
  expect(f.store.get(id).state).toBe('succeeded');
  expect(f.store.db.query("SELECT COUNT(*) AS n FROM run_events WHERE run_id=? AND type='AutoResumed'").get(id)).toEqual({n:1});
 }finally{await f.service.close();await rm(f.root,{recursive:true,force:true});}
},10000);
