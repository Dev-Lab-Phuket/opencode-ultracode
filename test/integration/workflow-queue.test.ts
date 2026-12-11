import {beforeAll,test,expect,spyOn} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';import {tmpdir} from 'node:os';import {join} from 'node:path';
import type {Context} from '@opencode/plugin/promise/plugin';
import {Store} from '../../src/storage/store';import {ControlService} from '../../src/control/service';import {viewSnapshot} from '../../src/control/snapshot';
import {DEFAULT_MAX_CONCURRENT_WORKFLOWS,configureWorkflowLimit,workflowSlot} from '../../src/runtime/workflow-queue';import {buildNative} from '../../scripts/test-native';
import {Controller} from '../../src/supervisor/controller';import {run} from '../../src/runtime/runner';
import * as childProcess from 'node:child_process';import {EventEmitter} from 'node:events';import {PassThrough} from 'node:stream';
beforeAll(buildNative,60000);
async function until(check:()=>boolean){for(let n=0;n<200;n++){if(check())return;await Bun.sleep(10);}throw Error('QUEUE_TEST_TIMEOUT');}
async function fixture(){
 const root=await mkdtemp(join(tmpdir(),'uc-queue-')),store=await Store.open(root,join(root,'data'));store.acquire();let creates=0;
 const service=new ControlService(store,{async propose(c,input){const id=await c.propose({source:String(input.source??'return 1;'),args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},async adapter(){return {async create(){creates++;return {result:Promise.resolve({ok:true as const,output:1,usage:null}),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};}};},delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 const ctx={session:{get:async()=>({title:'Origin'})}} as unknown as Context;
 return {store,service,ctx,creates:()=>creates,async close(){await service.close();await rm(root,{recursive:true,force:true});}};
}

test('status inspect and snapshots reflect real workflow admission; paused/resumed and stopped waiters never execute',async()=>{
 configureWorkflowLimit(1);const release=await workflowSlot(),f=await fixture();
 try{
  await f.service.run({source:'await agent("fixture",{label:"queued"});return 1;'});const id=f.service.runs()[0].id;
  await until(()=>f.service.status(id).admissionState==='queued');
  expect(f.service.status(id)).toMatchObject({displayState:'queued',callsCount:0,queueReason:'Waiting for a workflow slot (server-wide capacity).'});
  expect((await f.service.inspect(id)).run.admissionState).toBe('queued');
  expect((await viewSnapshot(f.ctx,f.service,'origin')).runs[0]).toMatchObject({displayState:'queued',admissionState:'queued'});
  f.service.pause(id);await f.service.wait(id);expect(f.service.status(id)).toMatchObject({state:'paused',admissionState:null,queueReason:null});
  f.service.resume(id);await until(()=>f.service.status(id).admissionState==='queued');
  f.service.stop(id);await f.service.wait(id);expect(f.service.status(id)).toMatchObject({state:'stopped',admissionState:null,queueReason:null});expect(f.creates()).toBe(0);
  await f.service.run({source:'return 2;'});const next=f.service.runs()[0].id;await until(()=>f.service.status(next).admissionState==='queued');release();await f.service.wait(next);
  expect(f.service.status(next)).toMatchObject({state:'succeeded',admissionState:null,queueReason:null});expect(f.service.status(next).displayState).not.toBe('queued');
 }finally{release();await f.close();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
},15000);

test('shutdown removes queued admission; reconnect takes a fresh FIFO slot',async()=>{
 configureWorkflowLimit(1);const release=await workflowSlot(),f=await fixture();
 try{
  await f.service.run({source:'return 3;'});const id=f.service.runs()[0].id;await until(()=>f.service.status(id).admissionState==='queued');
  f.service.suspend();await f.service.wait(id);expect(f.service.status(id)).toMatchObject({admissionState:null,queueReason:null});
  const restarted=new Controller(f.store,{async create(){throw Error('unused');},async reconcile(){return {status:'unknown'};}}),execution=restarted.execute(id,f.store.get(id).identity,null);
  await until(()=>restarted.admissionState(id)==='queued');release();expect((await execution).state).toBe('succeeded');expect(restarted.admissionState(id)).toBeNull();
  const acquired=await workflowSlot();acquired();
 }finally{release();await f.close();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
},15000);


test('queued recovery pause drains historical running agents durably before resume without interrupting them',async()=>{
 configureWorkflowLimit(1);const root=await mkdtemp(join(tmpdir(),'uc-queue-recovery-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const finishes=new Map<number,(value:{ok:true;output:string;usage:null})=>void>(),attempts=new Map<number,{result:Promise<{ok:true;output:string;usage:null}>;interrupt:()=>Promise<'confirmed'>}>();let creates=0,interrupts=0,reconciles=0,release:(()=>void)|undefined,execution:Promise<unknown>|undefined,recovered:Controller|undefined,id='';
 const adapter={async create(p:{ordinal:number}){creates++;const attempt={result:new Promise<{ok:true;output:string;usage:null}>(resolve=>finishes.set(p.ordinal,resolve)),async interrupt(){interrupts++;return 'confirmed' as const;}};attempts.set(p.ordinal,attempt);return attempt;},async reconcile(p:{ordinal:number}){reconciles++;return {status:'running' as const,attempt:attempts.get(p.ordinal)!};}};
 try{
  const original=new Controller(store,adapter);id=await original.propose({source:'const results=await Promise.all([agent("a",{label:"a"}),agent("b",{label:"b"})]);await agent("after",{label:"after"});return results;',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});const identity=store.get(id).identity;original.approve(id,identity);
  const live=original.execute(id,identity,null);await until(()=>attempts.size===2);original.suspend(id);await expect(live).rejects.toThrow('SERVICE_SUSPENDED');
  release=await workflowSlot();recovered=new Controller(store,adapter);let settled=false;execution=recovered.execute(id,identity,null).then(value=>{settled=true;return value;});await until(()=>recovered!.admissionState(id)==='queued');expect(reconciles).toBe(2);
  recovered.pause(id);await Bun.sleep(0);expect(store.get(id).state).toBe('pausing');expect(settled).toBe(false);expect(interrupts).toBe(0);
  finishes.get(2)!({ok:true,output:'b',usage:null});await until(()=>store.call(id,2)?.state==='settled');expect(store.get(id).state).toBe('pausing');expect(store.call(id,2)?.release_seq).toBeNull();expect(store.call(id,1)?.blob).toBeNull();expect(settled).toBe(false);expect(interrupts).toBe(0);
  finishes.get(1)!({ok:true,output:'a',usage:null});await execution;execution=undefined;expect(store.get(id).state).toBe('paused');expect(store.calls(id).map(row=>row.state)).toEqual(['settled','settled']);expect(store.calls(id).map(row=>row.release_seq)).toEqual([null,null]);expect(creates).toBe(2);expect(interrupts).toBe(0);
  expect((store.db.query('SELECT state FROM attempts WHERE run_id=?').all(id) as {state:string}[]).map(row=>row.state)).toEqual(['settled','settled']);
  execution=recovered.execute(id,identity,null);await until(()=>recovered!.admissionState(id)==='queued');expect(creates).toBe(2);release();await until(()=>creates===3);finishes.get(3)!({ok:true,output:'after',usage:null});expect(await execution).toMatchObject({state:'succeeded',value:['a','b']});execution=undefined;expect(store.get(id).state).toBe('succeeded');expect(store.get(id).attempts).toBe(3);expect(reconciles).toBe(2);expect(interrupts).toBe(0);
 }finally{if(execution){recovered?.suspend(id);await execution.catch(()=>{});}release?.();store.close();await rm(root,{recursive:true,force:true});configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
},15000);

test('zero calls are not queued without a runtime admission signal',async()=>{
 const f=await fixture();try{const {id}=await f.service.propose({source:'return 1;'});expect(f.service.status(id)).toMatchObject({admissionState:null,queueReason:null});expect((await viewSnapshot(f.ctx,f.service,'origin')).runs[0].displayState).not.toBe('queued');}finally{await f.close();}
});


test('runtime reports running before any agent call and releases its slot on abort',async()=>{
 configureWorkflowLimit(1);const release=await workflowSlot(),abort=new AbortController(),seen:string[]=[];
 const execution=run('await agent("fixture",{label:"running"});return 1;',{async create(){return {result:new Promise(()=>{}),async interrupt(){return 'confirmed';}};}},{runId:'queue_running',journal:{signal:abort.signal,workflowAdmission:state=>seen.push(state)}});
 try{expect(seen).toEqual(['queued']);release();expect(seen).toEqual(['queued','running']);abort.abort();await expect(execution).rejects.toThrow('CONTROLLER_INTERRUPTED');const acquired=await workflowSlot();acquired();}finally{abort.abort();release();await execution.catch(()=>{});configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
},15000);


test('worker startup failure releases capacity for the next workflow',async()=>{
 configureWorkflowLimit(1);
 const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill(){queueMicrotask(()=>child.emit('close',null,'SIGKILL'));return true;}});
 const spawn=spyOn(childProcess,'spawn').mockImplementationOnce((()=>child) as unknown as typeof childProcess.spawn);
 const adapter={async create(){throw Error('startup must not dispatch');}};
 try{
  const result=await run('return 1;',adapter,{runId:'queue_startup_failure',startupMs:20});expect(result).toMatchObject({state:'failed',error:'WORKER_STARTUP_TIMEOUT'});
  spawn.mockRestore();const next=await run('return 2;',adapter,{runId:'queue_after_startup_failure'});expect(next).toMatchObject({state:'succeeded',value:2});
 }finally{spawn.mockRestore();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
},15000);
