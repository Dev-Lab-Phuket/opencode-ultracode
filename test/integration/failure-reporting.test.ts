import {test,expect,beforeAll} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Store} from '../../src/storage/store';import {ControlService} from '../../src/control/service';import {viewSnapshot} from '../../src/control/snapshot';import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);
test('uncertain attempt retains specific error; inspect ignores notification and unstarted phases',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-failure-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const service=new ControlService(store,{async propose(c){const id=await c.propose({source:'phase("Started"); phase("Later"); return await agent("fixture",{label:"read",agentType:"reader",phase:"Started"});',args:null,workspace:root,origin:'origin',policy:{},models:{reader:'fixture/model'},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},async adapter(){return {async interruptPrepared(){return 'confirmed' as const;},async create(){return {result:Promise.resolve({ok:false as const,error:{code:'RECONCILIATION_UNKNOWN',message:'specific guard reason',retryable:false,outcomeCertainty:'unknown' as const},usage:null}),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};}};},delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 try{
  await service.run({});const id=service.runs()[0].physicalId;await service.wait(id);
  expect(((await service.inspect(id)).events as {type:string}[]).some(e=>e.type==='AttemptUncertain')).toBe(true);
  const snapshot=await viewSnapshot({session:{get:async()=>({model:{providerID:'fixture',id:'model',variant:'high'}})}} as any,service,{scope:'all'});
  expect(snapshot.runs[0].phases[1].state).toBe('pending');expect(snapshot.runs[0].agents[0].resolvedModel).toEqual({providerID:'fixture',id:'model',variant:'high'});expect(snapshot.runs[0].agents[0].attempts[0].error?.message).toBe('specific guard reason');
  expect(typeof snapshot.runs[0].resultText).toBe('string');expect(snapshot.runs[0].resultText).toBe('null');
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},10000);
