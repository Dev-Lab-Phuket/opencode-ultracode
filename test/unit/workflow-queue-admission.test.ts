import {test,expect} from 'bun:test';
import {DEFAULT_MAX_CONCURRENT_WORKFLOWS,configureWorkflowLimit,registerWorkflowLimit,validateWorkflowLimit,workflowSlot} from '../../src/runtime/workflow-queue';

test('explicit server capacity claims agree, omitted projects do not reset them, and unload restores ten',async()=>{
 const unregister=registerWorkflowLimit(1),same=registerWorkflowLimit(1),omitted=registerWorkflowLimit(undefined);
 const releases:(()=>void)[]=[];const abort=new AbortController();
 try{
  releases.push(await workflowSlot());const seen:string[]=[];const next=workflowSlot(abort.signal,s=>seen.push(s));
  omitted();expect(seen).toEqual(['queued']);expect(()=>registerWorkflowLimit(6)).toThrow('MAX_CONCURRENT_WORKFLOWS_CONFLICT');
  unregister();expect(seen).toEqual(['queued']);same();releases.push(await next);expect(seen).toEqual(['queued','running']);
  for(let i=0;i<8;i++)releases.push(await workflowSlot());
  const waiting=workflowSlot(abort.signal,s=>seen.push(s));expect(seen.at(-1)).toBe('queued');abort.abort();await expect(waiting).rejects.toThrow('CONTROLLER_INTERRUPTED');
 }finally{abort.abort();for(const release of releases)release();unregister();same();omitted();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
});

test('capacity validation rejects non-integers and non-numbers and allows both bounds',()=>{
 for(const value of [0,33,1.5,NaN,Infinity,'6',null,true])expect(()=>validateWorkflowLimit(value)).toThrow('MAX_CONCURRENT_WORKFLOWS');
 expect(validateWorkflowLimit(1)).toBe(1);expect(validateWorkflowLimit(32)).toBe(32);
});

test('admission notifications are actual FIFO grants, abort is removed, and release is idempotent',async()=>{
 configureWorkflowLimit(1);const seen:string[]=[];const release=await workflowSlot(undefined,s=>seen.push('first:'+s));
 const abort=new AbortController();const cancelled=workflowSlot(abort.signal,s=>seen.push('cancelled:'+s));
 const next=workflowSlot(undefined,s=>seen.push('next:'+s));
 abort.abort();await expect(cancelled).rejects.toThrow('CONTROLLER_INTERRUPTED');release();release();const done=await next;
 expect(seen).toEqual(['first:running','cancelled:queued','next:queued','next:running']);done();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);
});

test('throwing grant observers cannot leak workflow capacity',async()=>{
 configureWorkflowLimit(1);await expect(workflowSlot(undefined,()=>{throw Error('observer');})).rejects.toThrow('observer');
 const release=await workflowSlot();release();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);
});


test('rejected registrations leave no claim; disposal is idempotent across later registrations',async()=>{
 const first=registerWorkflowLimit(1);expect(()=>registerWorkflowLimit(2)).toThrow('MAX_CONCURRENT_WORKFLOWS_CONFLICT');first();
 const second=registerWorkflowLimit(2);first();const releases:(()=>void)[]=[],abort=new AbortController();
 try{
  releases.push(await workflowSlot());releases.push(await workflowSlot());const seen:string[]=[];const third=workflowSlot(abort.signal,s=>seen.push(s));expect(seen).toEqual(['queued']);
  second();releases.push(await third);expect(seen).toEqual(['queued','running']);
 }finally{abort.abort();for(const release of releases)release();second();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
});

test('omitted registration upgrades retained pre-reload capacity only without explicit live claims',async()=>{
 configureWorkflowLimit(6);const omitted=registerWorkflowLimit(undefined),releases:(()=>void)[]=[],abort=new AbortController();let explicit:(()=>void)|undefined,other:(()=>void)|undefined;
 try{
  for(let i=0;i<10;i++)releases.push(await workflowSlot());
  const seen:string[]=[],next=workflowSlot(abort.signal,s=>seen.push(s));expect(seen).toEqual(['queued']);abort.abort();await expect(next).rejects.toThrow('CONTROLLER_INTERRUPTED');
  for(const release of releases.splice(0))release();explicit=registerWorkflowLimit(6);other=registerWorkflowLimit(undefined);
  for(let i=0;i<6;i++)releases.push(await workflowSlot());
  const explicitAbort=new AbortController(),explicitSeen:string[]=[],waiting=workflowSlot(explicitAbort.signal,s=>explicitSeen.push(s));expect(explicitSeen).toEqual(['queued']);
  explicitAbort.abort();await expect(waiting).rejects.toThrow('CONTROLLER_INTERRUPTED');
 }finally{abort.abort();for(const release of releases)release();explicit?.();other?.();omitted();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
});
