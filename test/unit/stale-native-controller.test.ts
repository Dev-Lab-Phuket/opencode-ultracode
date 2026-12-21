import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';import {tmpdir} from 'node:os';
import {Controller,type DurableAdapter} from '../../src/supervisor/controller';
import {Store} from '../../src/storage/store';
import type {Outcome} from '../../src/contracts/v1';
import {OpenCodeAdapter} from '../../src/host/adapter';
import {recoveryObservation,restartContinuations} from '../../src/host/durable';
for(const scenario of ['tools-unconfirmed','tools-confirmed'] as const)test('uncertain tool safety '+scenario,async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-stale-unit-')),store=await Store.open(root,join(root,'data'));store.acquire();let creates=0,reconciles=0;
 const value:Outcome={ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',message:'Tool effects may have occurred',retryable:false,outcomeCertainty:'unknown'},usage:null};
 const adapter:DurableAdapter={async create(){creates++;return {result:Promise.resolve(value),async interrupt(){return 'unknown';}};},async reconcile(){reconciles++;return {status:'rerun-read-only',reason:'must not retry uncertain effects'};},async interruptPrepared(){return scenario==='tools-confirmed'?'confirmed':'unknown';}};
 try{const controller=new Controller(store,adapter),id=await controller.propose({source:'return await agent("task");',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});controller.approve(id,store.get(id).identity);const result=await controller.execute(id,store.get(id).identity,null);expect(result.state).toBe('failed');expect(JSON.stringify(result)).toContain(scenario==='tools-confirmed'?'NATIVE_TOOL_OUTCOME_UNKNOWN':'INTERRUPTION_UNCONFIRMED');expect(creates).toBe(1);expect(store.get(id).attempts).toBe(1);expect(reconciles).toBe(0);expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RestartContinuation','ReadOnlyRerun','AgentStalled')").all(id)).toHaveLength(0);if(scenario==='tools-confirmed'){const row=store.calls(id)[0]!;const saved=await store.readArtifact({hash:row.blob!,bytes:row.bytes!}) as any;expect(saved.error.outcomeCertainty).toBe('unknown');expect(saved.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');}}finally{store.close();await rm(root,{recursive:true,force:true});}
},15000);
test('cold compaction stores its own uncertain error even when interruption is unconfirmed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-compacted-unit-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const native=Object.create(OpenCodeAdapter.prototype) as any;let creates=0,released:string|undefined;
  const marker={id:'cut',type:'compaction',status:'completed',reason:'auto',time:{created:2},summary:'checkpoint'};
  Object.assign(native,{ctx:{session:{get:async()=>({outcome:'succeeded'}),context:async()=>[marker]}},bind:async()=>({}),guard:async()=>{},verify(){}});
  const adapter:DurableAdapter={async create(p){creates++;return native.attempt({prepared:p});},async reconcile(){throw Error('must not reconcile into a replacement');},async interruptPrepared(){return 'unknown';},releaseTranscript(id){released=id;}};
  const controller=new Controller(store,adapter),id=await controller.propose({source:'return await agent("task");',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});
  controller.approve(id,store.get(id).identity);const result=await controller.execute(id,store.get(id).identity,null),row=store.calls(id)[0]!;
  expect(creates).toBe(1);expect(store.get(id).attempts).toBe(1);expect(released).toBe(row.session_id);
  expect(await store.readArtifact({hash:row.blob!,bytes:row.bytes!})).toMatchObject({ok:false,error:{code:'NATIVE_INPUT_HISTORY_UNAVAILABLE',retryable:false,outcomeCertainty:'unknown'}});
  expect(result.state).toBe('failed');expect(store.head(id).state).toBe('failed');expect(row.release_seq).toBeNull();
 }finally{store.close();await rm(root,{recursive:true,force:true});}
},15000);
for(const parallel of [false,true])for(const scenario of ['complete-mismatch','complete-missing','contradictory'] as const)test('live native terminal controller '+scenario+' '+(parallel?'parallel':'direct'),async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-terminal-unit-')),store=await Store.open(root,join(root,'data'));store.acquire();let creates=0,reconciles=0;
 const native=Object.create(OpenCodeAdapter.prototype) as any;
 Object.assign(native,{config:{assertCurrent(){},ownsSession:()=>true,autoResume:true},revoked:new Set(),observations:new Map(),interruptionReasons:new Map(),repairs:()=>[],bind:async()=>({model:{providerID:'local',id:'fixture'}}),verify(){},guard:async()=>{}});
 const adapter:DurableAdapter={async create(p){creates++;const messages=[{id:p.inputId,type:'user',text:p.spec.prompt,time:{created:1}},{id:'assistant',type:'assistant',time:{created:2,completed:3},content:scenario==='contradictory'?[{type:'tool',name:'execute',state:{status:'pending'},time:{created:2}}]:[{type:'text',text:'done'}]},{id:'idle',type:'idle',outcome:scenario==='contradictory'?'interrupted':'succeeded',time:{created:10}}];native.ctx={session:{get:async()=>({outcome:'succeeded',time:scenario==='complete-missing'?{}:{idle:9}}),context:async()=>messages},permission:{list:async()=>[]}};return native.attempt({prepared:p});},async reconcile(){reconciles++;return {status:'rerun-read-only',reason:'must not replace contradictory effects'};},async interruptPrepared(){return 'confirmed';}};
 try{const controller=new Controller(store,adapter),call='agent("task",{stallMs:1})',id=await controller.propose({source:parallel?'return await parallel([()=>'+call+']);':'return await '+call+';',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});controller.approve(id,store.get(id).identity);const result=await controller.execute(id,store.get(id).identity,null);expect(result.state,JSON.stringify(result)).toBe(scenario==='contradictory'?'failed':'succeeded');if(scenario==='contradictory')expect(JSON.stringify(result)).toContain('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(creates).toBe(1);expect(reconciles).toBe(0);expect(store.get(id).attempts).toBe(1);expect(store.db.query("SELECT 1 FROM run_events WHERE run_id=? AND type IN ('RestartContinuation','ReadOnlyRerun','AgentStalled','OutputRepairRequested')").all(id)).toHaveLength(0);}finally{store.close();await rm(root,{recursive:true,force:true});}
},15000);
for(const scenario of ['tool.execution','session.context','disabled','tools-disabled','silent'] as const)test('reconnect refusal cannot fail or replace a native attempt ('+scenario+')',async()=>{
 const resumed=scenario!=='disabled'&&scenario!=='tools-disabled',silent=scenario==='silent',root=await mkdtemp(join(tmpdir(),'uc-reconnect-unit-')),store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const native=Object.create(OpenCodeAdapter.prototype) as any,deliveries:[string,boolean][]=[];let activeReads=0,creates=0;
  const adapter:DurableAdapter={async create(p){
   if(++creates>1)throw Error('must not replace a reconnect continuation');
   const session={outcome:'failed',time:{idle:3}},contextRefusal=scenario==='session.context'||silent,error={type:contextRefusal?'session.context':'tool.execution',message:'OWNED_CHILD_RECONNECT_BLOCKED'};
   const messages:unknown[]=[{id:p.inputId,type:'user',text:p.spec.prompt,time:{created:1}},{id:'assistant',type:'assistant',time:{created:2,completed:3},content:[],error},{id:'idle',type:'idle',outcome:'failed',time:{created:3},...(contextRefusal?{}:{error})}];
   Object.assign(native,{admitted:new Set([p.sessionId]),config:{assertCurrent(){},ownsSession:()=>true,autoResume:scenario!=='disabled',resumeInterruptedTools:scenario!=='tools-disabled',stallMs:5000,
    restartContinuation:(_p:any,create:boolean,turn:string)=>restartContinuations(store,p.runId,p,create,turn),
    recoveryObservation:(_p:any,signature:string,since:number)=>recoveryObservation(store,p.runId,p,signature,resumed?since:since-10000)},
    revoked:new Set(),observations:new Map(),interruptionReasons:new Map(),repairing:new Map(),bind:async()=>({model:{providerID:'local',id:'fixture'}}),verify(){},guard:async()=>{}});
   native.ctx={session:{get:async()=>session,context:async()=>messages,active:async()=>{expect(deliveries).toEqual([]);return ++activeReads===1&&resumed?{[p.sessionId]:{type:'running'}}:{};},prompt:async(request:any)=>{
    expect(request.sessionID).toBe(p.sessionId);deliveries.push([request.id,request.resume]);
    messages.push({id:request.id,type:'user',text:request.text,time:{created:4}});
    if(silent){await native.inspect(p,true);native.observations.get(p.sessionId).since-=10000;}
    else{session.outcome='succeeded';session.time.idle=7;messages.push({id:'final',type:'assistant',time:{created:5,completed:6},content:[{type:'text',text:'continued'}]},{id:'idle2',type:'idle',outcome:'succeeded',time:{created:7}});}
   }},permission:{list:async()=>[]}};return native.attempt({prepared:p});
  },async reconcile(){throw Error('must not settle or rerun before continuation');},async interruptPrepared(){return 'confirmed';}};
  const controller=new Controller(store,adapter),id=await controller.propose({source:'return await agent("task");',args:null,workspace:root,origin:'origin',policy:{},models:{},baseline:null});
  controller.approve(id,store.get(id).identity);store.transaction(()=>store.event(id,'AutoResumed',{count:1}));
  const result=await controller.execute(id,store.get(id).identity,null),row=store.calls(id)[0]!;
  expect(creates).toBe(1);
  expect(await store.readArtifact({hash:row.blob!,bytes:row.bytes!}),JSON.stringify(result)).toMatchObject(resumed&&!silent?{ok:true,output:'continued'}:{ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',outcomeCertainty:'unknown'}});
  const events=store.db.query("SELECT type,payload FROM run_events WHERE run_id=? AND type IN ('RestartContinuation','AttemptSettled','AgentStalled','ReadOnlyRerun') ORDER BY seq").all(id) as {type:string;payload:string}[];
  expect(events.map(e=>e.type)).toEqual(resumed?['RestartContinuation','AttemptSettled']:['AttemptSettled']);expect(store.get(id).attempts).toBe(1);
  const input=JSON.parse(events[0]!.payload).id;expect(deliveries).toEqual(resumed?[[input,true]]:[]);
 }finally{store.close();await rm(root,{recursive:true,force:true});}
},15000);
