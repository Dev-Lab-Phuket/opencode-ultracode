import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildNative} from '../../scripts/test-native';
import {Store,hash} from '../../src/storage/store';
import {canonical} from '../../src/contracts/json';
import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
beforeAll(buildNative,60000);
for(const change of ['changed-call','missing-call'] as const)test('replay divergence fails durably at ordinal 1: '+change,async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-diverged-')),store=await Store.open(root,join(root,'private'));store.acquire();let creates=0;
 const adapter:DurableAdapter={async create(){creates++;return {result:Promise.resolve({ok:true,output:'settled',usage:null}),async interrupt(){return 'confirmed';}};},async reconcile(){throw Error('settled calls need no reconciliation');}};
 try{
  const controller=new Controller(store,adapter),id=await controller.propose({source:'return await agent("original",{label:"once",agentType:"reader"});',args:null,workspace:root,origin:'fixture',policy:{},models:{},baseline:{}});
  let identity=store.get(id).identity;controller.approve(id,identity);expect((await controller.execute(id,identity,{})).state).toBe('succeeded');
  store.transaction(()=>{
   store.db.query('UPDATE runs SET state=? WHERE id=?').run('paused',id);
   if(change==='changed-call'){
    // Consistent journal from a harness whose call semantics differed at this ordinal.
    const spec={...JSON.parse(store.calls(id)[0].spec),prompt:'previous harness prompt'};
    store.db.query('UPDATE host_calls SET spec=?,op_hash=? WHERE run_id=? AND ordinal=1').run(canonical(spec),hash({op:'agent',spec}),id);
   }else{
    // Simulate an installed runtime ending before the recorded call frontier.
    const snapshot={...JSON.parse(store.get(id).snapshot),source:'return "shorter replay";'};identity=hash(snapshot);
    store.db.query('UPDATE runs SET snapshot=?,identity=? WHERE id=?').run(canonical(snapshot),identity,id);
    store.db.query('UPDATE workflow_approvals SET identity=? WHERE run_id=?').run(identity,id);
   }
  });
  const result=await new Controller(store,adapter).execute(id,identity,{});
  expect(result.state).toBe('failed');expect(result.error).toContain('REPLAY_DIVERGED: ordinal 1');expect(store.get(id).state).toBe('failed');expect(creates).toBe(1);
  const event=store.db.query("SELECT payload FROM run_events WHERE run_id=? AND type='RunSettled' ORDER BY seq DESC LIMIT 1").get(id) as {payload:string};expect(JSON.parse(event.payload).error).toContain('REPLAY_DIVERGED: ordinal 1');
 }finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
},15000);
