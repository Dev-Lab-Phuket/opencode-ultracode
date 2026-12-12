import {test,expect} from 'bun:test';
import {snapshotTools,viewSnapshot} from '../../src/control/snapshot';
import {publicInspection} from '../../src/control/inspection';
import {ControlService} from '../../src/control/service';
import {Store} from '../../src/storage/store';
import type {Context} from '@opencode/plugin/promise/plugin';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {viewRpcLogger,viewRpcTiming} from '../../src/server';
test('native titles and Code Mode metadata only, never inputs or outputs',()=>{expect(snapshotTools([{name:'execute',state:{status:'running',title:'Code Mode',input:{code:'secret'}}}])).toEqual([{tool:'execute',state:'running',title:'Code Mode'}]);expect(snapshotTools([{name:'execute',state:{status:'completed',metadata:{toolCalls:[{tool:'read',title:'Inspect file',status:'completed',input:{path:'secret'},output:'private'}]}}}])).toEqual([{tool:'read',state:'completed',title:'Inspect file'}]);expect(snapshotTools([{name:'read',state:{status:'completed',title:'x'.repeat(300)}}])[0].title).toHaveLength(240);});

async function fixture(count:number,attemptCount:number,fn:(store:Store,service:ControlService)=>Promise<void>){
 const root=await mkdtemp(join(tmpdir(),'uc-snapshot-tools-')),store=await Store.open(root,join(root,'data'));store.acquire();const service=new ControlService(store,{} as never);
 try{
  store.transaction(()=>{const now=Date.now(),epoch=store.owner!.epoch;
   store.db.query("INSERT INTO runs(id,identity,snapshot,state,calls,attempts) VALUES('run','identity',?,'recovering',?,?)").run(JSON.stringify({origin:'origin',workspace:root,models:{writer:'fixture/fallback'}}),count,count*attemptCount);
   store.db.query("INSERT INTO proposal_revisions VALUES('run',1,'run','identity')").run();store.db.query("INSERT INTO view_times VALUES('run',?,?,0)").run(now,now);
   store.event('run','WorkflowTitled',{title:'Recovered workflow'});
   for(let i=0;i<count;i++){
    const id=i+'-'+(attemptCount-1);
    store.db.query("INSERT INTO host_calls VALUES('run',?,'op',?,?,?,'input','dispatching',NULL,NULL,NULL,?)").run(i,JSON.stringify({label:'Agent '+i,role:'writer'}),id,'child-'+id,epoch);
    for(let j=0;j<attemptCount;j++){const attempt=i+'-'+j;store.db.query("INSERT INTO attempts VALUES(?,'run',?,?,'input',?,?,?)").run(attempt,i,'child-'+attempt,j===attemptCount-1?'dispatching':'stalled',epoch,i*attemptCount+j);}
   }
   const saved=publicInspection({ordinal:0,attemptId:'0-'+(attemptCount-1)} as never,{activity:[{name:'read',state:{status:'running',title:' Stored title ',input:'private input',output:'private output'}}],permissions:[],usage:{inputTokens:17},retry:{attempt:3,at:now+120000,reason:'wait'},session:{model:{providerID:'fixture',id:'stored'},metadata:{ultracode:{effort:'high',effortNote:'stored note'}}}});
   store.db.query("INSERT INTO native_attempt_details VALUES('run',?,?)").run(saved.attemptId,JSON.stringify(saved));
  });
  await fn(store,service);
 }finally{await service.close();await rm(root,{recursive:true,force:true});}
}

test('cold sidebar snapshots over many live attempts use stored inspections and reuse unchanged journal events',()=>fixture(50,10,async(store,service)=>{
 const messages=Array.from({length:8},(_,i)=>'log '+i);
 const artifact=await store.artifact('run',{ok:false,error:{code:'FIXTURE',message:'Failed',output:'rejected output'},usage:{inputTokens:31},output:'x'.repeat(100000)});
 store.transaction(()=>{for(const message of messages)store.event('run','LogRecorded',{message});store.db.query("UPDATE host_calls SET state='settled',blob=?,bytes=? WHERE run_id='run' AND ordinal=49").run(artifact.hash,artifact.bytes);store.db.query("INSERT INTO completion_deliveries VALUES('delivery','run','accepted',?,?)").run(artifact.hash,artifact.bytes);});
 let transcriptReads=0,eventReads=0,artifactReads=0;const sessions:string[]=[],query=store.db.query.bind(store.db),readArtifact=store.readArtifact.bind(store);
 store.readArtifact=ref=>{artifactReads++;return readArtifact(ref);};
 store.db.query=((sql:string)=>{if(sql.startsWith('SELECT type,payload FROM (SELECT type,payload,seq FROM run_events'))eventReads++;return query(sql);}) as typeof store.db.query;
 const ctx={session:{get:async({sessionID}:{sessionID:string})=>{sessions.push(sessionID);return {title:'Lead'};},context:async()=>{transcriptReads++;await Bun.sleep(1000);return [];}}} as unknown as Context;
 const input={sessionID:'origin',view:'sidebar'} as const,start=performance.now();
 const first=(await viewSnapshot(ctx,service,input)).runs[0]!;
 expect(performance.now()-start).toBeLessThan(500);
 expect(transcriptReads).toBe(0);expect(sessions).toEqual(['origin']);expect(first.agents).toHaveLength(50);expect(first.agents.flatMap(agent=>agent.attempts)).toHaveLength(500);
 expect(first.agents[0]).toMatchObject({current:'Stored title',providerRetry:{attempt:3,reason:'wait'},usage:{inputTokens:17},effort:'high',effortNote:'stored note',resolvedModel:{providerID:'fixture',id:'stored'}});
 expect(first.agents[49]).toMatchObject({current:null,usage:{inputTokens:31},resolvedModel:{providerID:'fixture',id:'fallback'},displayState:'failed'});
 expect(first.agents[49]?.attempts.at(-1)?.error).toEqual({code:'FIXTURE',message:'Failed'});expect(first).not.toHaveProperty('result');
 expect(JSON.stringify(first)).not.toContain('private input');expect(JSON.stringify(first)).not.toContain('private output');
 expect(eventReads).toBe(1);expect(await viewSnapshot(ctx,service,input)).toEqual({runs:[first]});expect(eventReads).toBe(1);expect(artifactReads).toBe(1);
 store.transaction(()=>store.event('run','LogRecorded',{message:'New detail'}));
 expect((await viewSnapshot(ctx,service,input)).runs[0]?.logs).toEqual([...messages,'New detail']);expect(eventReads).toBe(2);expect(artifactReads).toBe(1);
}));

test('settled outcomes are shared by blob, independent of mutable inspection and unavailable artifacts',()=>fixture(3,1,async(store,service)=>{
 const output='details only',ref=await store.artifact('run',{ok:false,error:{code:'FIXTURE',message:'Failed',output},usage:{inputTokens:31}});
 store.transaction(()=>{store.reference('run',ref);store.db.query("UPDATE host_calls SET state='settled',blob=?,bytes=? WHERE ordinal IN (1,2)").run(ref.hash,ref.bytes);store.db.query("UPDATE attempts SET state='settled' WHERE ordinal IN (1,2)").run();for(const id of ['1-0','2-0'])store.db.query("INSERT INTO attempt_results VALUES(?,'run',?,?)").run(id,ref.hash,ref.bytes);});
 const readArtifact=store.readArtifact.bind(store);let reads=0;store.readArtifact=blob=>{reads++;return readArtifact(blob);};
 const ctx={session:{get:async()=>({title:'Lead'}),context:async()=>{throw Error('Transcript unavailable');}}} as unknown as Context;
 const sidebar=()=>viewSnapshot(ctx,service,{sessionID:'origin',view:'sidebar'}),full=()=>viewSnapshot(ctx,service,{sessionID:'origin',view:'full'});
 const first=await sidebar();expect(await sidebar()).toEqual(first);expect(reads).toBe(1);
 first.runs[0]!.agents[2]!.usage!.inputTokens=99;
 const inspection=publicInspection({ordinal:1,attemptId:'1-0'} as never,{activity:[{name:'read',state:{status:'completed',title:'New inspection'}}],permissions:[],usage:{inputTokens:7},session:{}});
 store.transaction(()=>store.db.query("INSERT INTO native_attempt_details VALUES('run','1-0',?)").run(JSON.stringify(inspection)));
 const refreshed=await sidebar(),agents=refreshed.runs[0]!.agents;expect(agents[1]).toMatchObject({current:'New inspection',usage:{inputTokens:7}});expect(agents[2]?.usage).toEqual({inputTokens:31});expect(reads).toBe(1);
 const detailed=await full(),fullReads=reads;expect(detailed.runs[0]?.agents[2]?.attempts[0]?.error).toEqual({code:'FIXTURE',message:'Failed',output});
 expect(await full()).toEqual(detailed);expect(reads).toBe(fullReads);expect(fullReads).toBeLessThanOrEqual(2);
 for(const invalidate of store.retentionInvalidators)invalidate();
 expect(await sidebar()).toEqual(refreshed);expect(reads).toBe(fullReads+1);
 await rm(join(store.root,'artifacts',ref.hash));
 const missing=(await sidebar()).runs[0]!.agents;expect(missing[2]?.usage).toBeNull();expect(missing[2]?.attempts[0]).not.toHaveProperty('error');
}));


test('one deferred host stream refreshes both tabs without transcript calls; full view remains native',()=>fixture(12,2,async(_store,service)=>{
 let ready!:()=>void,publish!:()=>void,applied!:()=>void;
 const started=new Promise<void>(r=>{ready=r;}),events=new Promise<void>(r=>{publish=r;}),updated=new Promise<void>(r=>{applied=r;});
 let publishLate!:()=>void,appliedLate!:()=>void;
 const lateEvents=new Promise<void>(r=>{publishLate=r;}),lateUpdated=new Promise<void>(r=>{appliedLate=r;});
 const abort=new AbortController(),other=new AbortController(),reads:string[]=[],tokens={input:4,output:2};let streams=0,peak=0,concurrent=0;
 let subscription:Parameters<Context['event']['subscribe']>[0];
 const ctx={options:{},event:{async *subscribe(options:{signal:AbortSignal}){subscription=options;const {signal}=options;streams++;ready();await events;
  yield {id:'connected',type:'server.connected',data:{}};
  for(const sessionID of ['child-0-1','child-11-1','unowned']){
   const emit=(type:string,data:object)=>({type,created:Date.now(),data:{sessionID,...data}});
   yield emit('session.step.started',{started:10});yield emit('session.usage.updated',{tokens,cost:0});
   yield emit('session.retry.scheduled',{at:Date.now()+120000,attempt:2,error:{message:'Retrying'}});
   for(let i=0;i<25;i++)yield emit('session.tool.input.started',{id:'tool-'+i,name:'read'});
   yield emit('session.tool.progress',{id:'tool-5'});
   yield emit('session.tool.progress',{id:'tool-24',metadata:{title:'Live title',input:'private'}});
  }
  applied();await lateEvents;
  yield {type:'session.tool.progress',created:Date.now(),data:{sessionID:'child-11-1',id:'tool-0'}};
  appliedLate();if(!signal.aborted)await new Promise<void>(r=>signal.addEventListener('abort',()=>r(),{once:true}));
 }},session:{get:async({sessionID}:{sessionID:string})=>({title:'Lead',parentID:sessionID==='tab-b'?'origin':undefined,outcome:'succeeded'}),context:async({sessionID}:{sessionID:string})=>{
  reads.push(sessionID);peak=Math.max(peak,++concurrent);try{await Bun.sleep(1);return [{type:'assistant',time:{created:10,completed:20},tokens,cost:0,content:[{type:'tool',name:'read',state:{status:'completed',title:'Native title'}}]}];}finally{concurrent--;}
 }}} as unknown as Context;
 const input={sessionID:'origin',view:'sidebar'} as const,tabB={...input,sessionID:'tab-b'};
 try{
  const initial=(await viewSnapshot(ctx,service,input,abort.signal)).runs[0];expect(initial?.agents[0]?.current).toBe('Stored title');expect(streams).toBe(0);
  await started;expect(subscription).toEqual({signal:abort.signal});expect((await viewSnapshot(ctx,service,tabB,other.signal)).runs[0]?.agents[11]?.current).toBeNull();expect(reads).toHaveLength(0);
  publish();await updated;
  for(const [request,agent] of [[input,0],[tabB,11]] as const){const refreshed=(await viewSnapshot(ctx,service,request)).runs[0]!.agents[agent]!;
   expect(refreshed).toMatchObject({current:'Live title',startedAt:10,usage:{inputTokens:4,outputTokens:2,cost:0},providerRetry:{attempt:2,reason:'Retrying'}});expect(refreshed.attempts.at(-1)?.tools).toHaveLength(20);expect(refreshed.attempts.at(-1)?.toolsTotal).toBe(25);
  }
  publishLate();await lateUpdated;
  const late=(await viewSnapshot(ctx,service,tabB)).runs[0]!.agents[11]!.attempts.at(-1);
  expect(late?.tools).toHaveLength(20);expect(late?.toolsTotal).toBe(26);
  expect(streams).toBe(1);expect(reads).toHaveLength(0);
  expect((await viewSnapshot({...ctx,options:{sidebarLiveInspection:false}},service,input)).runs[0]?.agents[0]?.current).toBe('Stored title');
  const full=(await viewSnapshot(ctx,service,{...input,view:'full'})).runs[0]!;
  expect(reads).toHaveLength(24);expect(peak).toBeLessThanOrEqual(8);expect(full.agents[11]!.attempts[0]?.tools[0]?.title).toBe('Native title');expect(full.agents[11]?.endedAt).toBe(20);
 }finally{publish();publishLate();abort.abort();other.abort();}
}));

test('a sidebar poll resubscribes after the host inspection stream rejects without aborting',()=>fixture(1,1,async(_store,service)=>{
 const abort=new AbortController();let streams=0;
 const ctx={event:{async *subscribe(){if(++streams===1)throw Error('stream rejected');
  yield {type:'session.tool.progress',created:Date.now(),data:{sessionID:'child-0-0',id:'tool',name:'read',metadata:{title:'After reconnect'}}};
 }},session:{get:async()=>({title:'Lead'})}} as unknown as Context;
 const poll=()=>viewSnapshot(ctx,service,{sessionID:'origin',view:'sidebar'},abort.signal);
 try{
  await poll();await Bun.sleep(0);expect(streams).toBe(1);expect(abort.signal.aborted).toBe(false);
  await poll();await Bun.sleep(0);expect(streams).toBe(2);
  const agent=(await poll()).runs[0]?.agents[0];expect(agent?.current).toBe('After reconnect');expect(agent?.attempts.at(-1)?.toolsTotal).toBe(1);
 }finally{abort.abort();}
}));

test('slow view RPC timing warns for success and failure without logging request data',async()=>{
 const warn=console.warn,messages:string[]=[];console.warn=message=>messages.push(String(message));
 try{
  const slow=viewRpcTiming(1);expect(viewRpcTiming.bind(null,-1)).toThrow('SLOW_VIEW_RPC_MS');
  expect(await viewRpcTiming(0)('disabled',async()=>{await Bun.sleep(5);return 1;})).toBe(1);
  expect(await viewRpcTiming(undefined)('fast',async()=>2)).toBe(2);
  expect(await slow('ultracode.view.v1/snapshot',async()=>{await Bun.sleep(5);return 3;})).toBe(3);
  await expect(slow('ultracode.roadmaps/list',async()=>{await Bun.sleep(5);throw Error('private failure');})).rejects.toThrow('private failure');
  expect(messages).toHaveLength(2);expect(messages[0]).toMatch(RegExp('ultracode[.]view[.]v1/snapshot [0-9.]+ ms'));expect(messages[1]).toMatch(RegExp('ultracode[.]roadmaps/list [0-9.]+ ms'));expect(messages.join(' ')).not.toContain('private failure');
 }finally{console.warn=warn;}
});

test('the slow RPC sink appends to an existing OpenCode log and refuses symlinks',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-rpc-log-')),path=join(root,'opencode.log'),target=join(root,'unrelated'),fallback:string[]=[];
 const log=viewRpcLogger(root,m=>fallback.push(m));
 try{
  await log('missing');expect(fallback).toEqual(['missing']);expect(await Bun.file(path).exists()).toBe(false);
  await writeFile(path,'host line\n');await log('slow RPC');expect(await readFile(path,'utf8')).toMatch(/^host line\ntimestamp=.* level=WARN role=server service=ultracode message="slow RPC"\n$/);
  await rm(path);await writeFile(target,'untouched');await symlink(target,path);await log('unsafe');expect(await readFile(target,'utf8')).toBe('untouched');expect(fallback).toEqual(['missing','unsafe']);
 }finally{await rm(root,{recursive:true,force:true});}
});
