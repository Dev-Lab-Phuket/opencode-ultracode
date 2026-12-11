import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService,type ServiceDependencies} from '../../src/control/service';

// OpenCode 2.4 holds session prompts until plugin setup finishes, so plugin setup must not wait for redelivery:
// a pending completion resend that blocks setup also kept the host from shutting down.
test('background reconnect returns before pending completion redelivery settles, then delivers it',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-redeliver-')),store=await Store.open(root,join(root,'data'));store.acquire();
 let mode:'fail'|'gate'='fail',sends=0,release=()=>{};const gate=new Promise<void>(resolve=>{release=resolve;});
 const deps:ServiceDependencies={
  async propose(c){const id=await c.propose({source:'return 1;',args:null,workspace:root,origin:'o',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(){throw Error('unused');},async reconcile(){return {status:'unknown'};}};},
  delivery(){return {async send(){sends++;if(mode==='fail')throw Error('host unavailable');await gate;},async inspect(){return 'absent';}};},
  async baseline(){return null;},
 };
 const service=new ControlService(store,deps);
 try{
  const p=await service.propose({});await service.approve(p.id,1,{async assert(){}});await service.wait(p.id);
  const state=()=>(store.db.query('SELECT state FROM completion_deliveries').get() as {state:string}).state;
  expect(state()).not.toBe('accepted');
  mode='gate';
  await service.reconnect({background:true});
  for(let i=0;i<100&&sends<2;i++)await Bun.sleep(10);
  // The resend is in flight and blocked, yet reconnect already returned.
  expect(sends).toBe(2);expect(state()).not.toBe('accepted');
  release();await service.redelivery;
  expect(state()).toBe('accepted');
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},10000);
