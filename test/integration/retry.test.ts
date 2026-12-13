import {flushDigests} from '../../src/storage/digests';
import {runRetentionMaintenance,inspectionExpiredAt,retentionDay} from '../../src/storage/retention-store';
import {test,expect,beforeAll} from 'bun:test';import {mkdtemp,rm} from 'node:fs/promises';import {join} from 'node:path';import {tmpdir} from 'node:os';import type {Context} from '@opencode/plugin/promise/plugin';import {Store} from '../../src/storage/store';import {ControlService} from '../../src/control/service';import {viewSnapshot} from '../../src/control/snapshot';import {buildNative} from '../../scripts/test-native';
beforeAll(buildNative,60000);
const source='const a=await agent("a",{label:"first",agentType:"reader"});const b=await agent("b",{label:"second",agentType:"reader"});return await agent("c",{label:"third",agentType:"reader"});';
test('resumeFromRunId retries in place: same run ID, successes replayed, failures rerun and shown as retries',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-retry-')),store=await Store.open(root,join(root,'data'));store.acquire();
 const ctx={session:{get:async({sessionID}:any)=>({id:sessionID,title:'Origin'})}} as unknown as Context;
 const created:string[]=[];let failB=true;let sends=0;
 const service=new ControlService(store,{
  async propose(c,input){const id=await c.propose({source:String(input.source),...(typeof input.resumeFromRunId==='string'?{resumeFromRunId:input.resumeFromRunId}:{}),args:null,workspace:root,origin:'origin',policy:{},models:{reader:'fake'},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(p){created.push(p.spec.prompt);const value=p.spec.prompt==='b'&&failB?{ok:false as const,error:{code:'NATIVE_FAILED',message:'boom',retryable:false,outcomeCertainty:'known_terminal' as const},usage:null}:{ok:true as const,output:p.spec.prompt,usage:null};return {result:Promise.resolve(value),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};}};},
  delivery(){return {async send(){sends++;},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 try{
  await service.run({title:'Fix tests',source,origin:'origin'});const first=service.runs()[0];await service.wait(first.physicalId);
  expect(created).toEqual(['a','b','c']);
  await expect(service.run({source,origin:'origin',resumeFromRunId:'missing'})).rejects.toThrow('RUN_NOT_FOUND');
  await flushDigests(store);expect(runRetentionMaintenance(store,{inspectionDays:1},()=>Date.now()+retentionDay+1).detailsExpired).toBe(1);expect(inspectionExpiredAt(store,first.physicalId)).not.toBeNull();
  failB=false;
  const started=await service.run({source,origin:'origin',resumeFromRunId:first.id});expect(started).toContain('Retrying workflow: Fix tests (attempt 2)');
  const runs=service.runs();expect(runs).toHaveLength(1);expect(runs[0].id).toBe(first.id);expect(runs[0].physicalId).not.toBe(first.physicalId);
  await service.wait(runs[0].physicalId);
  // "a" replayed from the journal; "b" (failed) and everything after it ran again.
  expect(created).toEqual(['a','b','c','b','c']);
  expect(service.status(first.id).state).toBe('succeeded');
  const view=await viewSnapshot(ctx,service,'origin');expect(view.runs).toHaveLength(1);const run=view.runs[0] as any;
  expect(run.id).toBe(first.id);expect(run.title).toBe('Fix tests');expect(run.retryCount).toBe(1);
  expect(run.agents.map((a:any)=>a.label)).toEqual(['first','second (retry 1)','third']);
  const second=run.agents[1];expect(second.attempts[0].previousRun).toBe(true);expect(second.attempts[0].error.code).toBe('NATIVE_FAILED');expect(second.attempts.at(-1).previousRun).toBeUndefined();
  expect(run.agents[0].attempts.some((a:any)=>a.previousRun)).toBe(false);
  expect(sends).toBe(2);
  // Old physical IDs resolve to the workflow's latest attempt; a third attempt numbers on.
  expect(await service.run({source,origin:'origin',resumeFromRunId:first.physicalId})).toContain('(attempt 3)');await service.wait(service.runs()[0].physicalId);expect(service.runs()).toHaveLength(1);expect(created).toEqual(['a','b','c','b','c']);
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},20000);
test('a tolerated lost agent outcome keeps the run result, shows as failed and can be retried in place',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-lost-')),store=await Store.open(root,join(root,'data'));store.acquire();let lose=true;
 const service=new ControlService(store,{
  async propose(c,input){const id=await c.propose({source:String(input.source),...(typeof input.resumeFromRunId==='string'?{resumeFromRunId:input.resumeFromRunId}:{}),args:null,workspace:root,origin:'origin',policy:{},models:{reader:'fake'},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(p){const value=lose&&p.spec.prompt==='b'?{ok:false as const,error:{code:'RECONCILIATION_UNKNOWN',message:'Error: JSON_SIZE',retryable:false,outcomeCertainty:'unknown' as const},usage:null}:{ok:true as const,output:p.spec.prompt,usage:null};return {result:Promise.resolve(value),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};},async interruptPrepared(){return 'confirmed' as const;}};},
  delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 try{
  const tolerant='const a=await agent("a",{label:"a",agentType:"reader"});const b=await agent("b",{label:"b",agentType:"reader"});return {a,b};';
  await service.run({source:tolerant,origin:'origin'});const run=service.runs()[0];await service.wait(run.physicalId);
  expect(service.status(run.id).state).toBe('succeeded');
  const ctx={session:{get:async({sessionID}:any)=>({id:sessionID})}} as unknown as Context;
  const view=(await viewSnapshot(ctx,service,'origin')).runs[0] as any;expect(view.displayState).toBe('failed');expect(view.result).toEqual({a:'a',b:null});
  const text=(store.db.query('SELECT t.text FROM delivery_texts t JOIN completion_deliveries d ON d.id=t.id WHERE d.run_id=?').get(run.physicalId) as {text:string}).text;
  expect(text.startsWith('WARNING: 1 of 2 agents did not succeed: b (RECONCILIATION_UNKNOWN, outcome lost).')).toBe(true);expect(text).toContain('resumeFromRunId:"'+run.id+'"');expect(text).toContain('before the next step. To retry, call ultracode_run with resumeFromRunId set to this run ID; succeeded agents replay.\n');expect(text).toContain('## Receipt');expect(text).toContain('"failed":1');
  expect(await service.needsRetry(run.physicalId)).toBe(true);
  lose=false;await service.run({source:tolerant,origin:'origin',resumeFromRunId:run.id});await service.wait(service.runs()[0].physicalId);
  expect(service.runs()).toHaveLength(1);expect(service.status(run.id).state).toBe('succeeded');
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},20000);
test('retry is rejected while the run is active',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-retry-active-')),store=await Store.open(root,join(root,'data'));store.acquire();
 let release:(()=>void)|undefined;
 const service=new ControlService(store,{
  async propose(c,input){const id=await c.propose({source:String(input.source),...(typeof input.resumeFromRunId==='string'?{resumeFromRunId:input.resumeFromRunId}:{}),args:null,workspace:root,origin:'origin',policy:{},models:{reader:'fake'},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},
  async adapter(){return {async create(){return {result:new Promise(r=>{release=()=>r({ok:true as const,output:1,usage:null});}),async interrupt(){return 'confirmed' as const;}};},async reconcile(){return {status:'unknown' as const};}};},
  delivery(){return {async send(){},async inspect(){return 'accepted';}};},async baseline(){return null;}});
 try{
  await service.run({source:'return await agent("x",{label:"x",agentType:"reader"});',origin:'origin'});const run=service.runs()[0];
  for(let i=0;i<100&&!release;i++)await Bun.sleep(20);
  await expect(service.run({source:'return 1;',origin:'origin',resumeFromRunId:run.id})).rejects.toThrow('RETRY_RUN_ACTIVE');
  expect(service.runs()).toHaveLength(1);
  release!();await service.wait(run.physicalId);
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
},20000);
