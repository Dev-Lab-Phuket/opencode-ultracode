import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import {mockProvider} from './mock-provider';
import {isUnit} from './sessions';
const unwrap=(v:any)=>v?.data??v;
for(const parallel of [false,true])test('installed host fails visibly on injected idle unfinished-tool projection without replay or replacement '+(parallel?'parallel':'direct'),async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'stale-native-tools-fixture/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:any,tool='ultracode_control')=>(await host.request('POST','/api/rpc/ultracode.stale.fixture/invoke',{input:{origin:origin.id,request,tool}}) as any).output;
  const call='agent("fixture",{stallMs:500})';expect((await invoke({source:parallel?'return await parallel([()=>'+call+']);':'return await '+call+';'},'ultracode_run')).error).toBeUndefined();
  let run:any;for(let i=0;i<400;i++){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});run=view.output.runs[0];if(['succeeded','failed'].includes(run?.state))break;await Bun.sleep(50);}
  const inspected=JSON.parse((await invoke({action:'inspect',id:run.id})).text);expect(run.state,JSON.stringify(inspected)).toBe('failed');expect(JSON.stringify(inspected)).toContain('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(JSON.stringify(inspected)).toContain('Tool effects may have occurred');
  expect(inspected.events.filter((e:any)=>['AgentStalled','RestartContinuation','ReadOnlyRerun','OutputRepairRequested'].includes(e.type))).toHaveLength(0);expect(JSON.stringify(inspected.events.filter((e:any)=>e.type==='AttemptUncertain'))).toContain('possiblyApplied');
  const children=unwrap(await host.request('GET','/api/session')).filter(isUnit);expect(children).toHaveLength(1);
  const history=unwrap(await host.request('GET','/api/session/'+children[0].id+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(1);expect(history.filter((m:any)=>m.type==='assistant'&&m.time.completed)).toHaveLength(1);
  const evidence:any=await host.request('POST','/api/rpc/ultracode.stale.fixture/evidence',{input:{}});expect(evidence.output.injected).toBeGreaterThan(1);expect(evidence.output.interrupts).toBeGreaterThan(0);expect(provider.requests).toBe(1);
  console.info('stale native projection evidence',JSON.stringify({projectionOnly:true,realNativeLifecycle:true,result:'explicit uncertainty failure',children:children.length,users:1,providerRequests:provider.requests,...evidence.output}));
 }finally{await host.close();provider.close();}
},45000);
for(const projection of ['complete-mismatch','complete-missing','unresolved-mismatch','contradictory'])for(const parallel of [false,true])test('installed host terminal projection '+projection+' '+(parallel?'parallel':'direct'),async()=>{
 const provider=mockProvider(),host=await PrivateHost.start({plugin:resolve(import.meta.dir,'stale-native-tools-fixture/index.ts'),baseURL:provider.url});
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:any,tool='ultracode_control')=>(await host.request('POST','/api/rpc/ultracode.stale.fixture/invoke',{input:{origin:origin.id,request,tool,projection}}) as any).output;
  const call='agent("fixture",{stallMs:500})';expect((await invoke({source:parallel?'return await parallel([()=>'+call+']);':'return await '+call+';'},'ultracode_run')).error).toBeUndefined();
  let run:any,evidence:any;for(let i=0;i<400;i++){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});run=view.output.runs[0];evidence=(await host.request('POST','/api/rpc/ultracode.stale.fixture/evidence',{input:{}}) as any).output;if(projection==='unresolved-mismatch'?evidence.injected>0:['succeeded','failed'].includes(run?.state))break;await Bun.sleep(50);}
  if(projection==='unresolved-mismatch')await Bun.sleep(1500);
  const inspected=JSON.parse((await invoke({action:'inspect',id:run.id})).text);expect(inspected.events.filter((e:any)=>['AgentStalled','RestartContinuation','ReadOnlyRerun','OutputRepairRequested'].includes(e.type))).toHaveLength(0);
  if(projection==='unresolved-mismatch'){const view:any=await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}});expect(['running','recovering']).toContain(view.output.runs[0].state);expect(JSON.stringify(inspected)).not.toContain('AGENT_STALLED');}else{expect(run.state,JSON.stringify(inspected)).toBe(projection==='contradictory'?'failed':'succeeded');if(projection==='contradictory'){expect(JSON.stringify(inspected)).toContain('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(JSON.stringify(inspected)).toContain('Tool effects may have occurred');}}
  const children=unwrap(await host.request('GET','/api/session')).filter(isUnit);expect(children).toHaveLength(1);const history=unwrap(await host.request('GET','/api/session/'+children[0].id+'/context'));expect(history.filter((m:any)=>m.type==='user')).toHaveLength(1);expect(evidence.injected).toBeGreaterThan(0);expect(provider.requests).toBe(1);
 }finally{await host.close();provider.close();}
},45000);

// This is a historical context projection, not a reproduction of a real tool crash.
test('installed host continues same idle succeeded child after restart despite historical unfinished-tool projection',async()=>{
 const provider=mockProvider(),plugin=resolve(import.meta.dir,'stale-native-tools-fixture/index.ts');
 const bodies:any[]=[];provider.holdWhen(body=>{bodies.push(structuredClone(body));return false;});
 let host=await PrivateHost.start({plugin,baseURL:provider.url});
 const until=async(label:string,check:()=>Promise<any>,timeout=20000)=>{const deadline=Date.now()+timeout;while(Date.now()<deadline){const value=await check();if(value!==undefined)return value;await Bun.sleep(50);}throw Error('Historical projection restart deadline: '+label);};
 try{
  const origin=unwrap(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'}]}));
  const invoke=async(request:any,tool='ultracode_control')=>{const response:any=await host.request('POST','/api/rpc/ultracode.stale.fixture/invoke',{input:{origin:origin.id,request,tool}});expect(response.output.error,JSON.stringify(response)).toBeUndefined();return response.output;};
  const snapshot=async()=>(await host.request('POST','/api/rpc/ultracode.view.v1/snapshot',{input:{sessionID:origin.id}}) as any).output.runs[0];
  const evidence=async()=>(await host.request('POST','/api/rpc/ultracode.stale.fixture/evidence',{input:{}}) as any).output;
  const history=async(id:string)=>unwrap(await host.request('GET','/api/session/'+id+'/context'));
  const users=(messages:any[])=>messages.filter(m=>m.type==='user');
  const hasSibling=(body:any)=>(body.messages??[]).some((m:any)=>m.role==='user'&&JSON.stringify(m.content).includes('STALE_NATIVE_COMPLETED_SIBLING'));
  expect((await invoke({title:'Historical native projection restart',source:'const completed=await agent("STALE_NATIVE_COMPLETED_SIBLING",{label:"completed sibling",agentType:"writer",stallMs:60000});const projected=await agent("STALE_NATIVE_PROJECTED_WRITER",{label:"projected writer",agentType:"writer",stallMs:60000});return {completed,projected};'},'ultracode_run')).text).toContain('Started workflow');
  const before=await until('completed sibling and real idle success behind injected projection',async()=>{
   const run=await snapshot(),observed=await evidence();
   return ['running','recovering'].includes(run?.state)&&run.agents.length===2&&observed.injected>0&&observed.nativeSessions.some((s:any)=>s.outcome==='succeeded'&&s.idle&&s.assistantCompleted&&s.idleOutcomes.includes('succeeded')&&s.unfinishedTools===0)?{run,observed}:undefined;
  });
  const sibling=before.run.agents.find((a:any)=>a.label==='completed sibling'),writer=before.run.agents.find((a:any)=>a.label==='projected writer');
  expect(['running','recovering']).toContain(before.run.state);expect(sibling.state).toBe('settled');expect(writer.state).not.toBe('settled');
  expect(before.observed.targets).toEqual([writer.sessionID]);expect(before.observed.interrupts).toBe(0);
  const nativeBefore=before.observed.nativeSessions[0];expect(nativeBefore.sessionID).toBe(writer.sessionID);
  const siblingHistory=await history(sibling.sessionID),writerHistory=await history(writer.sessionID);
  expect(users(siblingHistory)).toHaveLength(1);expect(users(writerHistory)).toHaveLength(1);
  expect(writerHistory.filter((m:any)=>m.type==='assistant'&&m.time.completed)).toHaveLength(1);
  expect(provider.requests).toBe(2);expect(bodies.filter(hasSibling)).toHaveLength(1);
  for(const agent of [sibling,writer])expect(agent.attempts).toHaveLength(1);
  const root=host.root;await host.crash();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  const final=await until('same workflow settles automatically without waiting for long stall timeout',async()=>{
   const run=await snapshot();if(['failed','needs_attention','stopped'].includes(run?.state))throw Error(JSON.stringify(run));return run?.state==='succeeded'?run:undefined;
  });
  expect(final.id).toBe(before.run.id);expect(final.restartCount).toBe(1);expect(final.agents).toHaveLength(2);
  for(const original of [sibling,writer]){const agent=final.agents.find((a:any)=>a.agentId===original.agentId);expect(agent.sessionID).toBe(original.sessionID);expect(agent.attempts).toHaveLength(1);expect(agent.attempts[0].attemptId).toBe(original.attempts[0].attemptId);expect(agent.state).toBe('settled');}
  expect(await history(sibling.sessionID)).toEqual(siblingHistory);
  const finalHistory=await history(writer.sessionID),finalUsers=users(finalHistory);
  expect(finalUsers).toHaveLength(2);expect(finalUsers[0]).toEqual(users(writerHistory)[0]);expect(finalUsers[1].id).not.toBe(finalUsers[0].id);
  expect(finalHistory.filter((m:any)=>m.type==='assistant'&&m.time.completed)).toHaveLength(2);
  const after=await evidence();expect(after.injected).toBeGreaterThan(0);expect(after.targets).toEqual([writer.sessionID]);expect(after.nativeSessions[0].target).toBe(nativeBefore.target);expect(after.nativeSessions[0].unfinishedTools).toBe(0);expect(after.nativeSessions[0].outcome).toBe('succeeded');
  const children=unwrap(await host.request('GET','/api/session')).filter(isUnit);expect(children.map((s:any)=>s.id).sort()).toEqual([sibling.sessionID,writer.sessionID].sort());
  const inspected=JSON.parse((await invoke({action:'inspect',id:final.id})).text),continuations=inspected.events.filter((e:any)=>e.type==='RestartContinuation');
  expect(continuations).toHaveLength(1);expect(JSON.parse(continuations[0].payload).attemptId).toBe(writer.attempts[0].attemptId);
  expect(inspected.events.filter((e:any)=>['AgentStalled','ReadOnlyRerun','OutputRepairRequested'].includes(e.type))).toHaveLength(0);
  expect(provider.requests).toBe(3);expect(bodies.filter(hasSibling)).toHaveLength(1);
  console.info('historical native projection restart evidence',JSON.stringify({projectionOnly:true,originalBugReproduced:false,realNativeIdleSucceeded:true,run:final.id,child:writer.sessionID,attempt:writer.attempts[0].attemptId,continuations:continuations.length,providerRequests:provider.requests,completedSiblingRequests:1,nativeBefore,after}));
 }finally{await host.close();provider.close();}
},90000);
