import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import type {Context} from '@opencode/plugin/promise/plugin';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {viewSnapshot} from '../../src/control/snapshot';
import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);

test('snapshot reload tolerates a retained service without admission tracking',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-queue-reload-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const service=new ControlService(store,{async propose(controller){const id=await controller.propose({source:'return 1;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},async adapter(){throw Error('unused');},delivery(){throw Error('unused');},async baseline(){return null;}});
 try{
  const {id}=await service.propose({});
  store.transaction(()=>store.db.query('UPDATE runs SET state=? WHERE id=?').run('running',id));
  Object.defineProperty(service,'workflowAdmission',{value:undefined,configurable:true});
  const ctx={session:{get:async()=>({title:'Origin'})}} as unknown as Context;
  const run=(await viewSnapshot(ctx,service,'origin')).runs[0];
  expect(run).toMatchObject({id,state:'running',displayState:'running',admissionState:null,queueReason:null});
  expect(run.agents).toHaveLength(0);
 }finally{delete (service as unknown as {workflowAdmission?:unknown}).workflowAdmission;await service.close();await rm(root,{recursive:true,force:true});}
});
