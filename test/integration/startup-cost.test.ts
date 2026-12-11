import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';
import {ControlService,type ServiceDependencies} from '../../src/control/service';

// Regression: opening Groove's 850 MB journal took 1.6 s because every open re-copied all owned-session IDs from every
// agent call, and plugin setup waited another 1.2 s while every run (bound to a roadmap or not) was checked for roadmap
// reporting. Both scaled with the whole history, not with active work.
async function project(){const root=await mkdtemp(join(tmpdir(),'uc-startup-'));return {root,data:join(root,'data'),async cleanup(){await rm(root,{recursive:true,force:true});}};}
const deps=(store:Store,root:string):ServiceDependencies=>({
 async propose(c){const id=await c.propose({source:'return 1;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
 async adapter(){throw Error('NO_ADAPTER');},delivery(){return {async send(){},async inspect(){return 'accepted' as const;}};},async baseline(){return null;},
});

test('owned sessions are backfilled once and then kept complete by triggers, not re-scanned on every open',async()=>{
 const p=await project();
 try{
  let store=await Store.open(p.root,p.data);store.acquire();
  store.transaction(()=>{store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('r','i','{}','succeeded')").run();
   store.db.query("INSERT INTO host_calls VALUES('r',1,'op','{}','a1','ses_one','msg_1','settled',NULL,NULL,NULL,1)").run();
   store.db.query("INSERT INTO attempts VALUES('a1','r',1,'ses_one','msg_1','settled',1,1)").run();});
  // Triggers record new owners at once.
  expect(store.db.query("SELECT run_id FROM owned_sessions WHERE session_id='ses_one'").get()).toEqual({run_id:'r'});
  // A journal written before the triggers existed (or by an older version that dropped them) is backfilled once.
  store.db.exec("DROP TRIGGER retain_call_owner;DROP TRIGGER retain_call_owner_update;DROP TRIGGER retain_attempt_owner;DELETE FROM owned_sessions");
  store.db.query("INSERT INTO host_calls VALUES('r',2,'op','{}','a2','ses_two','msg_2','settled',NULL,NULL,NULL,1)").run();
  store.release();store.close();
  store=await Store.open(p.root,p.data);
  expect((store.db.query('SELECT session_id FROM owned_sessions ORDER BY session_id').all() as {session_id:string}[]).map(r=>r.session_id)).toEqual(['ses_one','ses_two']);
  // Once the triggers exist, an open no longer scans agent calls: a row inserted behind their back stays absent.
  store.db.exec("DELETE FROM owned_sessions WHERE session_id='ses_two'");store.close();
  store=await Store.open(p.root,p.data);
  expect(store.db.query("SELECT 1 FROM owned_sessions WHERE session_id='ses_two'").get()).toBeNull();
  store.close();
 }finally{await p.cleanup();}
});

test('roadmap reconciliation reads only runs bound to a roadmap',async()=>{
 const p=await project();
 try{
  const store=await Store.open(p.root,p.data);store.acquire();const service=new ControlService(store,deps(store,p.root));
  for(let i=0;i<3;i++)await service.propose({});
  let observed=0;const original=service.observeRoadmap.bind(service);service.observeRoadmap=async(id:string)=>{observed++;return original(id);};
  await service.reconcileRoadmaps();expect(observed).toBe(0);
  const bound=service.runs()[0]!.id;
  store.transaction(()=>{store.db.query("INSERT INTO roadmaps VALUES('roadmap',1,'{}')").run();store.db.query("INSERT INTO roadmap_runs VALUES(?,'roadmap','m1')").run(bound);});
  await service.reconcileRoadmaps();expect(observed).toBe(1);
  await service.close();
 }finally{await p.cleanup();}
});

test('reconnect checks roadmaps before resending completions, in the background',async()=>{
 const p=await project();
 try{
  const store=await Store.open(p.root,p.data);store.acquire();const service=new ControlService(store,deps(store,p.root));
  const order:string[]=[];let release:()=>void=()=>{};const gate=new Promise<void>(r=>{release=r;});
  service.reconcileRoadmaps=async()=>{order.push('roadmaps start');await gate;order.push('roadmaps end');};
  const resend=(service as unknown as {redeliverPending():Promise<void>});const originalResend=resend.redeliverPending.bind(service);resend.redeliverPending=async()=>{order.push('resend');return originalResend();};
  await service.reconnect({background:true,reconcileRoadmaps:true});
  // Setup returned while roadmaps are still being checked.
  expect(order).toEqual(['roadmaps start']);
  release();await service.redelivery;
  expect(order).toEqual(['roadmaps start','roadmaps end','resend']);
  // A failed check never blocks the resend.
  order.length=0;service.reconcileRoadmaps=async()=>{order.push('roadmaps failed');throw Error('ROADMAP_FAILED');};
  await service.reconnect({reconcileRoadmaps:true});expect(order).toEqual(['roadmaps failed','resend']);
  await service.close();
 }finally{await p.cleanup();}
});
