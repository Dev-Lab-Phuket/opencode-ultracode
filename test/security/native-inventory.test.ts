import {beforeAll,expect,spyOn,test} from 'bun:test';
import {buildNative} from '../../scripts/test-native';
import {run} from '../../src/runtime/runner';
import {FakeAdapter} from '../../src/runtime/fake-adapter';
import * as descriptors from '../../src/runtime/descriptors';
beforeAll(buildNative,60000);
test('inventory precedes fast terminal and validate-only execution repeatedly',async()=>{
 for(let i=0;i<5;i++)for(const validateOnly of [false,true]){
  const r=await run(validateOnly?'throw Error("must not run");':'return 42;',new FakeAdapter(),{runId:'inventory',inspectDescriptors:true,validateOnly});
  expect(r.state).toBe('succeeded');expect(r.descriptors).toBeDefined();expect(r.stderr).toBe('');
 }
},15000);
test('native source and immediate adapter completion cannot outrun pending inventory',async()=>{
 const actual=descriptors.inventoryDescriptors;
 let entered:()=>void=()=>{},resume:()=>void=()=>{};
 const pending=new Promise<void>(resolve=>{entered=resolve;});const gate=new Promise<void>(resolve=>{resume=resolve;});
 const spy=spyOn(descriptors,'inventoryDescriptors').mockImplementation(async pid=>{const entries=await actual(pid);entered();await gate;return entries;});
 const adapter=new FakeAdapter();let completed=false;
 try{
  const running=run('return await agent("instant",{label:"a",agentType:"reader"});',adapter,{runId:'pending',inspectDescriptors:true}).then(r=>{completed=true;return r;});
  await pending;expect(adapter.events).toHaveLength(0);expect(completed).toBe(false);
  resume();const r=await running;expect(r.state).toBe('succeeded');expect(r.descriptors).toBeDefined();expect(adapter.events.some(e=>e.type==='settled')).toBe(true);expect(r.stderr).toBe('');
 }finally{resume();spy.mockRestore();}
},10000);
test('requested unavailable inventory prevents all guest admission',async()=>{
 const spy=spyOn(descriptors,'inventoryDescriptors').mockRejectedValue(Error('FD_INVENTORY_UNAVAILABLE'));
 const adapter=new FakeAdapter();
 try{const r=await run('return await agent("never",{label:"a",agentType:"reader"});',adapter,{runId:'unavailable',inspectDescriptors:true});expect(r.state).toBe('failed');expect(r.error).toContain('FD_INVENTORY_UNAVAILABLE');expect(adapter.events).toHaveLength(0);expect(r.descriptors).toBeUndefined();}
 finally{spy.mockRestore();}
},10000);
