import {beforeAll,expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';import {Controller,type DurableAdapter} from '../../src/supervisor/controller';import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);
for(const missingInterrupt of [false,true])test('unconfirmed writer interruption fails without excluding other runs '+missingInterrupt,async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-unconfirmed-'));const store=await Store.open(root,join(root,'data'));store.acquire();let creates=0;
 const adapter:DurableAdapter={async create(){creates++;return {result:Promise.resolve({ok:false,error:{code:'LOST',message:'lost',retryable:false,outcomeCertainty:'unknown'},usage:null}),async interrupt(){return 'unknown';}};},async reconcile(){return {status:'unknown'};},...(missingInterrupt?{}:{async interruptPrepared(){return 'unknown' as const;}})};
 try{const controller=new Controller(store,adapter);const propose=async()=>{const id=await controller.propose({source:'await agent("write",{agentType:"writer"});return {shouldNotRun:true};',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});controller.approve(id,store.get(id).identity);return id;};
 const id=await propose();const result=await controller.execute(id,store.get(id).identity,null);expect(result.state).toBe('failed');expect(result.error).toContain('INTERRUPTION_UNCONFIRMED');expect(store.get(id).state).toBe('failed');expect(store.calls(id)[0]!.blob).toBeNull();
 const second=await propose();const next=await controller.execute(second,store.get(second).identity,null);expect(next.state).toBe('failed');expect(creates).toBe(2);
 }finally{store.close();await rm(root,{recursive:true,force:true});}
},10000);
