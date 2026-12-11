import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter} from '../../src/supervisor/controller';import {FakeAdapter} from '../../src/runtime/fake-adapter';import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);
for(const runs of [1,2])test('five default-tier agents overlap in one workspace across '+runs+' runs',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-concurrent-')),store=await Store.open(root,join(root,'data'));store.acquire();
 let started=0,release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});const fake=new FakeAdapter(async()=>{if(++started===5*runs)release();await barrier;return {ok:true,output:'done',usage:null};});
 const adapter:DurableAdapter={create:(p,s)=>fake.create(p.spec,p.attemptId,s),async reconcile(){return {status:'unknown'};}};
 try{const controller=new Controller(store,adapter),ids=[];for(let i=0;i<runs;i++){const id=await controller.propose({source:'return await parallel([0,1,2,3,4].map(i=>()=>agent("lens "+i)));',args:null,workspace:root,origin:'test',policy:{},models:{},baseline:null});controller.approve(id,store.get(id).identity);ids.push(id);}const results=await Promise.all(ids.map(id=>controller.execute(id,store.get(id).identity,null)));expect(results.map(r=>r.state)).toEqual(ids.map(()=> 'succeeded'));expect(fake.peak).toBe(5*runs);expect(store.db.query("SELECT name FROM sqlite_master WHERE name='workspace_leases'").all()).toHaveLength(0);}
 finally{store.close();await rm(root,{recursive:true,force:true});}
},10000);
