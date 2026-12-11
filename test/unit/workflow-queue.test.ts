import {test,expect} from 'bun:test';import {DEFAULT_MAX_CONCURRENT_WORKFLOWS,configureWorkflowLimit,workflowSlot} from '../../src/runtime/workflow-queue';

test('default capacity admits exactly ten workflows and queues the eleventh',async()=>{
 expect(DEFAULT_MAX_CONCURRENT_WORKFLOWS).toBe(10);const releases:(()=>void)[]=[],abort=new AbortController(),seen:string[]=[];
 try{
  for(let i=0;i<10;i++)releases.push(await workflowSlot(undefined,s=>seen.push(s)));
  expect(seen).toEqual(Array(10).fill('running'));const next=workflowSlot(abort.signal,s=>seen.push(s));expect(seen).toEqual([...Array(10).fill('running'),'queued']);
  releases[0]();releases.push(await next);expect(seen.at(-1)).toBe('running');
 }finally{abort.abort();for(const release of releases)release();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
});

test('workflow admission queues fairly instead of PROCESS_ADMISSION and supports abort',async()=>{configureWorkflowLimit(1);const release=await workflowSlot();const order:number[]=[];const a=workflowSlot().then(done=>{order.push(1);done();}),b=workflowSlot().then(done=>{order.push(2);done();});const abort=new AbortController();const cancelled=workflowSlot(abort.signal);abort.abort();await expect(cancelled).rejects.toThrow('CONTROLLER_INTERRUPTED');expect(order).toEqual([]);release();await Promise.all([a,b]);expect(order).toEqual([1,2]);configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);});
