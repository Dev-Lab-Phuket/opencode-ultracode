import {expect,test} from 'bun:test';
import {OpenCodeAdapter} from '../../src/host/adapter';
import {controlAdapter} from '../../src/control/native';
import {Transcripts} from '../../src/host/transcript';
import {assertProgression} from '../../src/roadmap/progression';
const user=(id='input',text='task')=>({id,type:'user',text,time:{created:1}});
const tool=()=>({id:'assistant',type:'assistant',content:[{type:'tool',name:'execute',state:{status:'running'},time:{created:2,ran:2}}],time:{created:2}});
const idle=(outcome='succeeded')=>({id:'idle',type:'idle',outcome,time:{created:10}});
function fixture(messages:any[],outcome:string|undefined='succeeded'){
 const adapter=Object.create(OpenCodeAdapter.prototype) as any,session={outcome,time:{idle:10}};let permissions:any[]=[];
 const p={sessionId:'child',inputId:'input',spec:{role:'writer',prompt:'task',stallMs:1000}};
 Object.assign(adapter,{config:{assertCurrent(){},ownsSession:()=>true},bindings:new Map([['child',{prepared:p}]]),repairing:new Map(),revoked:new Set(),observations:new Map(),interruptionReasons:new Map(),bind:async()=>({model:{providerID:'local',id:'fixture'}}),verify(){},guard:async()=>{},repairs:()=>[],ctx:{session:{get:async()=>session,context:async()=>structuredClone(messages),interrupt:async()=>({interrupted:false})},permission:{list:async()=>permissions}}});
 return {adapter,p,messages,session,setPermissions:(v:any[])=>{permissions=v;},async age(){await adapter.inspect(p);adapter.observations.get('child').since-=2000;return adapter.inspect(p);}};
}
test('correlated idle plus running marker expires as uncertainty, never success or AGENT_STALLED',async()=>{const f=fixture([user(),tool(),idle()]);expect((await f.adapter.inspect(f.p)).value).toBeUndefined();const state=await f.age();expect(state.value).toMatchObject({ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',outcomeCertainty:'unknown',retryable:false}});expect(state.staleTools).toBe(true);expect(state.stalled).toBe(false);expect((await f.adapter.attempt({prepared:f.p}).result).error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');});
test('busy active tools and idle older than latest input do not stall',async()=>{for(const messages of [[user(),tool()],[user(),tool(),idle(),user('next','continue'),tool()]]){const f=fixture(messages);f.adapter.repairs=()=>messages.length>2?[{id:'next',text:'continue'}]:[];expect((await f.age()).stalled).toBe(false);}});
test('pending permissions and provider retries remain protected',async()=>{const f=fixture([user(),tool(),idle()]);f.setPermissions([{id:'permission'}]);expect((await f.age()).stalled).toBe(false);const g=fixture([user(),{...tool(),retry:{at:Date.now()+100000,attempt:1}}],undefined);expect((await g.age()).stalled).toBe(false);});
test('later correlated turn can finish despite historical running tool, retaining history and total usage',async()=>{const f=fixture([user(),{...tool(),tokens:{input:2,output:3}},idle(),user('next','continue'),{id:'final',type:'assistant',content:[{type:'text',text:'reconciled'}],time:{created:4,completed:5},tokens:{input:4,output:5}},idle()]);f.adapter.repairs=()=>[{id:'next',text:'continue'}];const state=await f.adapter.inspect(f.p);expect(state.value).toEqual({ok:true,output:'reconciled',usage:{inputTokens:6,outputTokens:8}});expect(state.activity).toHaveLength(1);});
test('contradictory terminal is unknown and never enters readonly retry',async()=>{const f=fixture([user(),tool(),idle('interrupted')]);await expect(f.adapter.inspect(f.p)).rejects.toThrow('CONTRADICTORY_TERMINAL');f.adapter.config.autoResume=true;let retired=0;f.adapter.readOnlyRecovery=async()=>true;f.adapter.retireReadOnly=async()=>{retired++;return 'confirmed';};const result=await f.adapter.reconcile(f.p);expect(result.status).toBe('failed');expect(result.value.error.outcomeCertainty).toBe('unknown');expect(retired).toBe(0);});
test('idle interruption acknowledgement confirms no loop only, not tool effects',async()=>{for(const answer of [undefined,{interrupted:true},{interrupted:false}]){const f=fixture([user(),tool(),idle()]);f.adapter.ctx.session.interrupt=async()=>answer;expect(await f.adapter.interruptPrepared(f.p)).toBe(answer?.interrupted===false?'confirmed':'unknown');expect((await f.age()).value.error.outcomeCertainty).toBe('unknown');}});
test('disabled recovery holds stale tools before readonly rerun, scheduling and missing repair branches',async()=>{for(const role of ['writer','reader']){const f=fixture([user(),tool(),idle()]);f.p.spec.role=role;let effects=0;f.adapter.config.autoResume=true;f.adapter.config.resumeInterruptedTools=false;f.adapter.config.restartContinuation=()=>{effects++;return [{id:'next',text:'continue'}];};f.adapter.repairs=()=>[{id:'next',text:'continue'}];f.adapter.repair=f.adapter.schedule=f.adapter.retireReadOnly=async()=>{effects++;};f.adapter.readOnlyRecovery=async()=>role==='reader';const observed=await f.adapter.inspect(f.p,true);expect(observed.staleTools).toBe(true);f.adapter.observations.get('child').since-=2000;const reconciled=await f.adapter.reconcile(f.p);expect(reconciled.status).toBe('failed');expect(reconciled.value.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(effects).toBe(0);}});
test('steered input without intervening idle does not hide unfinished same-loop effects',async()=>{const f=fixture([user(),tool(),user('next','continue'),{id:'final',type:'assistant',time:{completed:5},content:[{type:'text',text:'not proof'}]},idle()]);f.adapter.repairs=()=>[{id:'next',text:'continue'}];const state=await f.adapter.inspect(f.p);expect(state.value).toBeUndefined();expect(state.staleTools).toBe(true);});
// Regression: a continuation that settled between the session read and the transcript read paired the previous
// turn's outcome with the new idle, and a finished agent failed as contradictory.
test('a turn that settles between the session and transcript reads is read again, not contradictory',async()=>{
 const final={id:'final',type:'assistant',time:{created:4,completed:5},content:[{type:'text',text:'done'}]};
 const f=fixture([user(),idle('failed'),user('next','continue'),final,{...idle(),time:{created:12}}],'failed');f.adapter.repairs=()=>[{id:'next',text:'continue'}];
 let reads=0;f.adapter.ctx.session.get=async()=>++reads===1?{outcome:'failed',time:{idle:10}}:{outcome:'succeeded',time:{idle:12}};
 expect((await f.adapter.inspect(f.p)).value).toMatchObject({ok:true,output:'done'});expect(reads).toBe(2);
});
test('the transcript is read again too, so an older success is never returned for a newer failure',async()=>{
 const f=fixture([]);f.adapter.repairs=()=>[{id:'next',text:'continue'}];
 const answer={id:'first',type:'assistant',time:{created:2,completed:3},content:[{type:'text',text:'older success'}]},older=[user(),answer,idle()],newer=[...older,user('next','continue'),{...idle('failed'),id:'idle-2',time:{created:12}}];
 let transcripts=0;f.adapter.ctx.session.get=async()=>({outcome:'failed',time:{idle:12}});f.adapter.ctx.session.context=async()=>structuredClone(++transcripts===1?older:newer);
 const state=await f.adapter.inspect(f.p);expect(transcripts).toBeGreaterThan(1);expect(state.session.outcome).toBe('failed');expect(state.value?.ok).not.toBe(true);
});
test('contradictory terminal cannot turn unknown interruption into confirmation',async()=>{const f=fixture([user(),tool(),idle('interrupted')]);f.adapter.ctx.session.interrupt=async()=>undefined;expect(await f.adapter.interruptPrepared(f.p)).toBe('unknown');});
test('terminal evidence preceding newer tool activity preserves running-tool protection',async()=>{for(const newer of ['message','tool-time']){const active=tool(),messages=[user(),active,idle()];if(newer==='message')messages.push(tool());else active.content[0]!.time.ran=20;const f=fixture(messages);const state=await f.age();expect(state.idleCurrent).toBe(false);expect(state.value).toBeUndefined();expect(state.stalled).toBe(false);}});
test('mismatched idle timestamp suspends timer and restored match starts a fresh unchanged window',async()=>{const f=fixture([user(),tool(),idle()]);await f.adapter.inspect(f.p);f.adapter.observations.get('child').since-=2000;f.session.time.idle=9;const mismatch=await f.adapter.inspect(f.p);expect(mismatch.value).toBeUndefined();expect(mismatch.idleCurrent).toBe(false);f.session.time.idle=10;const restored=await f.adapter.inspect(f.p);expect(restored.value).toBeUndefined();expect(restored.staleTools).toBe(true);f.adapter.observations.get('child').since-=2000;expect((await f.adapter.inspect(f.p)).value.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');});
test('changing native idle evidence resets stable window',async()=>{const marker=idle(),f=fixture([user(),tool(),marker]);await f.adapter.inspect(f.p);f.adapter.observations.get('child').since-=2000;marker.time.created=11;f.session.time.idle=11;expect((await f.adapter.inspect(f.p)).value).toBeUndefined();});
test('disabled restart recovery retains uncertainty deadline without prompts or timer resets',async()=>{for(const role of ['writer','reader']){const f=fixture([user(),tool(),idle()]);f.p.spec.role=role;let effects=0;Object.assign(f.adapter.config,{autoResume:true,resumeInterruptedTools:false,restartContinuation:()=>{effects++;return [{id:'next',text:'continue'}];},outputRepairs:()=>{effects++;return [];}});f.adapter.repairs=()=>[{id:'next',text:'continue'}];f.adapter.repair=f.adapter.schedule=f.adapter.retireReadOnly=async()=>{effects++;};f.adapter.readOnlyRecovery=async()=>{effects++;return role==='reader';};f.adapter.attempt=(binding:any)=>({prepared:binding.prepared});const first=await f.adapter.reconcile(f.p);expect(first.status).toBe('running');const since=f.adapter.observations.get('child').since;const second=await f.adapter.reconcile(f.p);expect(second.status).toBe('running');expect(f.adapter.observations.get('child').since).toBe(since);expect(effects).toBe(0);f.adapter.observations.get('child').since-=2000;const expired=await f.adapter.reconcile(f.p);expect(expired.status).toBe('failed');expect(expired.value.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(effects).toBe(0);}});
test('complete valid terminal tolerates mismatched or missing native timestamps',async()=>{for(const timing of ['mismatch','missing-session','missing-input','missing-idle','older-idle']){const final={id:'final',type:'assistant',time:{created:2,completed:5},content:[{type:'text',text:'done'}]},f=fixture([user(),final,idle()]);if(timing==='mismatch')f.session.time.idle=9;if(timing==='missing-session')delete (f.session.time as any).idle;if(timing==='missing-input')delete f.messages[0].time.created;if(timing==='missing-idle')delete f.messages[2].time.created;if(timing==='older-idle')f.messages[2].time.created=3;const state=await f.age();expect(state.value).toMatchObject({ok:true,output:'done'});expect(state.stalled).toBe(false);}});
test('unmatched terminal timing with streaming tools expires as unknown without repair or reader rerun',async()=>{for(const timing of ['mismatch','missing']){const active=tool();active.content[0]!.state.status='streaming';const f=fixture([user(),active,idle()]);if(timing==='mismatch')f.session.time.idle=9;else delete (f.session.time as any).idle;let effects=0;f.adapter.config.autoResume=true;f.adapter.repairs=()=>[{id:'next',text:'continue'}];f.adapter.repair=f.adapter.schedule=f.adapter.retireReadOnly=async()=>{effects++;};f.adapter.readOnlyRecovery=async()=>{effects++;return true;};f.adapter.attempt=()=>({});const state=await f.age();expect(state.stalled).toBe(false);expect(state.value.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');expect(state.unresolvedTools).toBe(true);expect(state.staleTools).toBe(false);expect((await f.adapter.reconcile(f.p)).status).toBe('failed');expect(effects).toBe(0);}});
test('live contradictory terminal retains fatal unknown code despite mismatched timing and interruption reason',async()=>{for(const timing of [10,9,undefined]){const f=fixture([user(),tool(),idle('interrupted')]);(f.session.time as any).idle=timing;f.adapter.interruptionReasons.set('child','other reason');const live=await f.adapter.attempt({prepared:f.p}).result,reconciled=await f.adapter.reconcile(f.p);expect(live).toEqual(reconciled.value);expect(live).toMatchObject({ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',retryable:false,outcomeCertainty:'unknown'}});expect(live.error.message).toContain('Tool effects may have occurred');expect(live.error.message).toContain('No automatic replay or replacement');}});

function restarting(role='writer'){
 const f=fixture([user(),tool(),idle()]);f.p.spec.role=role;
 const entries:{id:string;text:string;turn:string}[]=[],deliveries:any[]=[];let probes=0;
 Object.assign(f.adapter.config,{autoResume:true,restartContinuation:(_p:any,create:boolean,turn:string)=>{if(create&&!entries.some(e=>e.turn===turn))entries.push({id:'next'+entries.length,text:'inspect uncertain effects',turn});return create?entries.filter(e=>e.turn===turn):entries;}});
 f.adapter.repairs=()=>entries;f.adapter.attempt=()=>({});f.adapter.readOnlyRecovery=async()=>role==='reader';f.adapter.retireReadOnly=async()=>{throw Error('must not replace orphan tools');};
 f.adapter.ctx.session.interrupt=async()=>{probes++;return {interrupted:false};};
 f.adapter.ctx.session.active=async()=>({});
 f.adapter.ctx.session.prompt=async(request:any)=>{deliveries.push(request);if(!f.messages.some(m=>m.id===request.id))f.messages.push({...user(request.id,request.text),time:{created:11}});return {id:request.id,payload:{text:request.text}};};
 return {...f,entries,deliveries,probes:()=>probes};
}

function reconnectRefusal(f:ReturnType<typeof restarting>,message='OWNED_CHILD_RECONNECT_BLOCKED',type='tool.execution'){f.session.outcome='failed';f.messages.splice(1,2,{...idle('failed'),error:{type,message}});}
 test('reconcile hands a reconnect refusal arriving between inspections to the attempt observer',async()=>{
  const f=restarting();f.messages.splice(1);delete (f.session as any).outcome;
  let reads=0;f.adapter.ctx.session.get=async()=>{if(++reads===2)reconnectRefusal(f);return {...f.session};};
  const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async(request:any)=>{const answer=await prompt(request);if(request.resume){f.session.outcome='succeeded';f.messages.push({id:'final',type:'assistant',content:[{type:'text',text:'done'}],time:{created:12,completed:13}},{...idle(),time:{created:14}});}return answer;};
  delete f.adapter.attempt;const result=await f.adapter.reconcile(f.p);expect(result.status).toBe('running');
  expect(await result.attempt.result).toMatchObject({ok:true,output:'done'});expect(f.deliveries.map(d=>d.resume)).toEqual([true]);
 });
 for(const [type,message] of [['tool.execution','diagnostic: OWNED_CHILD_RECONNECT_BLOCKED: quoted from another error'],['provider.error','tool.execution: OWNED_CHILD_RECONNECT_BLOCKED']] as const)test('an unrelated '+type+' failure still settles as NATIVE_FAILED',async()=>{
  const f=restarting();reconnectRefusal(f,message,type);delete f.adapter.attempt;
  expect(await f.adapter.attempt({prepared:f.p}).result).toMatchObject({ok:false,error:{code:'NATIVE_FAILED',outcomeCertainty:'known_terminal'}});expect(f.deliveries).toEqual([]);
 });

function progressionGate(f:ReturnType<typeof restarting>){
 const r:any={milestones:[{id:'base',status:'verified',dependsOn:[],evidence:[]},{id:'work',status:'in_progress',dependsOn:['base'],evidence:[]}]};
 f.adapter.config.assertDispatch=()=>assertProgression(r,{roadmapId:'plan',milestoneId:'work'});
 return {regress(){r.milestones[0].status='unstable';},verify(){r.milestones[0].status='verified';}};
}
test('real adapter reconcile observes orphan tools without continuation when prerequisite regressed, then recovers same session when allowed',async()=>{
 const f=restarting(),gate=progressionGate(f);gate.regress();
 expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toEqual([]);expect(f.deliveries).toEqual([]);expect(f.probes()).toBe(0);
 gate.verify();expect((await f.adapter.reconcile(f.p)).status).toBe('running');
 expect(f.deliveries.map(d=>[d.sessionID,d.resume])).toEqual([['child',true]]);expect(f.probes()).toBe(0);
});
test('real adapter blocks pending continuation replay, output repair and limit continuation on regressed prerequisites',async()=>{
 for(const phase of ['pending','output','limit']){const f=restarting(),gate=progressionGate(f);
  if(phase==='pending'){f.entries.push({id:'pending',text:'inspect uncertain effects',turn:'old'});f.messages.splice(1,2);delete (f.session as any).outcome;}
  if(phase==='output'){f.messages.splice(1,1,{id:'bad',type:'assistant',time:{created:2,completed:3},content:[{type:'text',text:'invalid json'}]} as any);(f.p.spec as any).outputSchema={type:'object'};f.adapter.config.outputRepairs=()=>{throw Error('Must not allocate output repair');};}
  gate.regress();if(phase==='limit')await expect(f.adapter.continueLimit(f.p,{id:'limit',text:'continue'})).rejects.toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
  else await f.adapter.reconcile(f.p);expect(f.deliveries,phase).toEqual([]);expect(f.probes(),phase).toBe(0);
 }
});
test('real adapter running attempt loop rechecks progression before interrupted-turn continuation',async()=>{
 const f=restarting(),gate=progressionGate(f);f.adapter.admitted=new Set();delete f.adapter.attempt;let reads=0;
 let observed!:()=>void,release!:()=>void,blocked!:()=>void;const observing=new Promise<void>(r=>{observed=r;}),resume=new Promise<void>(r=>{release=r;}),rejected=new Promise<void>(r=>{blocked=r;});
 f.adapter.ctx.session.active=async()=>{if(++reads===1)return {child:{type:'running'}};if(reads===2){observed();await resume;}return {};};
 const reconciled=await f.adapter.reconcile(f.p);expect(reconciled.status).toBe('running');await observing;gate.regress();
 const assertDispatch=f.adapter.config.assertDispatch;f.adapter.config.assertDispatch=()=>{try{assertDispatch();}catch(error){blocked();throw error;}};release();await rejected;
 // Existing work can still settle while every new continuation remains gated.
 f.messages[1].content[0].state.status='completed';
 f.messages.push({id:'completed',type:'assistant',time:{created:19,completed:20},content:[{type:'text',text:'settled existing effect'}]}, {...idle(),time:{created:21}});f.session.time.idle=21;
 expect(await reconciled.attempt.result).toMatchObject({ok:true,output:'settled existing effect'});
 expect(f.entries).toEqual([]);expect(f.deliveries).toEqual([]);expect(f.probes()).toBe(0);
});
test('real adapter gates continuations before dispatch and rechecks authority after admission',async()=>{
 for(const phase of ['before','after']){const f=restarting(),gate=progressionGate(f);
  if(phase==='before')f.adapter.guard=async()=>{gate.regress();};
  else {const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async(request:any)=>{const value=await prompt(request);gate.regress();return value;};}
  await f.adapter.reconcile(f.p);expect(f.deliveries.map(d=>d.resume)).toEqual(phase==='before'?[]:[true]);expect(f.probes()).toBe(0);
 }
});
test('restart admits continuation using read-only inactivity proof without interruption',async()=>{for(const role of ['writer','reader']){const f=restarting(role),marker=structuredClone(f.messages[1]);expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>[d.sessionID,d.id,d.resume])).toEqual([['child','next0',true]]);expect(f.messages[1]).toEqual(marker);expect(f.adapter.revoked.size).toBe(0);}});
test('another reboot schedules admitted pending continuation without allocating another or resetting observation',async()=>{const f=restarting('reader');await f.adapter.reconcile(f.p);await f.adapter.inspect(f.p);f.adapter.observations.get('child').since-=500;const since=f.adapter.observations.get('child').since;expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>d.resume)).toEqual([true,true]);expect(f.adapter.observations.get('child').since).toBe(since);expect(f.probes()).toBe(0);});
test('unadmitted delivery retries stable turn ID after failure and fresh adapter observations',async()=>{const f=restarting();const prompt=f.adapter.ctx.session.prompt;let fail=true;f.adapter.ctx.session.prompt=async(request:any)=>{if(fail){fail=false;throw Error('lost admission');}return prompt(request);};expect((await f.adapter.reconcile(f.p)).status).toBe('unknown');const id=f.entries[0]!.id;f.adapter.observations=new Map();expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(1);expect(f.deliveries.every(d=>d.id===id)).toBe(true);});
test('native interrupt is never used as recovery activity query',async()=>{const f=restarting();f.adapter.ctx.session.interrupt=async()=>{throw Error('must never interrupt');};await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(1);});
test('newer input, permission waits and disabled recovery never receive recovery interruption',async()=>{for(const scenario of ['newer','permission','disabled','no-auto']){const f=restarting();if(scenario==='newer')f.messages.push(user('next0','inspect uncertain effects'));if(scenario==='permission')f.setPermissions([{id:'wait'}]);if(scenario==='disabled')f.adapter.config.resumeInterruptedTools=false;if(scenario==='no-auto')f.adapter.config.autoResume=false;await f.adapter.reconcile(f.p);expect(f.probes(),scenario).toBe(0);expect(f.entries,scenario).toHaveLength(0);expect(f.deliveries,scenario).toHaveLength(0);}});
test('turn changes during read-only activity proof forbid continuation',async()=>{const f=restarting();let reads=0;f.adapter.ctx.session.active=async()=>{if(++reads===2)f.messages.push({...tool(),id:'changed'});return {};};await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(0);expect(f.probes()).toBe(0);});
test('authority is checked again after the combined admission and start request',async()=>{const f=restarting();let executable=true;f.adapter.config.assertExecutable=()=>{if(!executable)throw Error('ATTEMPT_NOT_EXECUTABLE');};const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async(request:any)=>{const result=await prompt(request);executable=false;return result;};expect((await f.adapter.reconcile(f.p)).status).toBe('unknown');expect(f.deliveries.map(d=>d.resume)).toEqual([true]);});
test('silent recovery continuation expires as unknown not replacement and completed reader result is preserved',async()=>{const f=restarting('reader');await f.adapter.reconcile(f.p);f.messages[1].content[0].state.status='error';const state=await f.age();expect(state.stalled).toBe(false);expect(state.value.error.code).toBe('NATIVE_TOOL_OUTCOME_UNKNOWN');f.messages.push({id:'final',type:'assistant',time:{created:12,completed:13},content:[{type:'text',text:'reconciled'}]}, {...idle(),id:'idle2',time:{created:14}});f.session.time.idle=14;expect(await f.adapter.reconcile(f.p)).toMatchObject({status:'completed',value:{ok:true,output:'reconciled'}});expect(f.entries).toHaveLength(1);});
test('a subsequent distinct interrupted tool turn receives a distinct continuation',async()=>{const f=restarting();await f.adapter.reconcile(f.p);f.messages.push({...tool(),id:'tool2',time:{created:12}}, {...idle(),id:'idle2',time:{created:14}});f.session.time.idle=14;expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(2);expect(f.entries[0]!.turn).not.toBe(f.entries[1]!.turn);expect(f.deliveries.map(d=>d.id)).toEqual(['next0','next1']);});
test('native terminalized orphan plus admitted pending reader continuation is scheduled, never replaced',async()=>{const f=restarting('reader');await f.adapter.reconcile(f.p);f.messages[1].content[0].state.status='error';expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>d.resume)).toEqual([true,true]);});
test('active streaming tool during migration and provider waits protect undelivered durable continuations',async()=>{for(const scenario of ['tool','permission','retry']){const f=restarting('reader');f.entries.push({id:'next0',text:'inspect uncertain effects',turn:'pending'});f.messages.pop();if(scenario==='tool'){f.adapter.config.autoResume=false;f.messages[1].content[0].state.status='streaming';}if(scenario==='permission')f.setPermissions([{id:'wait'}]);if(scenario==='retry')f.messages[1].retry={at:Date.now()+60000,attempt:1};expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.deliveries,scenario).toHaveLength(0);expect(f.probes(),scenario).toBe(0);}});
test('authority loss during initial idle inspection does not even probe native interruption',async()=>{for(const scenario of ['paused','suspended','owner']){const f=restarting('reader');let allowed=true;f.adapter.config.assertExecutable=()=>{if(!allowed)throw Error('ATTEMPT_NOT_EXECUTABLE');};const context=f.adapter.ctx.session.context;f.adapter.ctx.session.context=async()=>{if(scenario==='paused')allowed=false;if(scenario==='suspended')f.adapter.suspended=true;if(scenario==='owner')f.adapter.config.ownsSession=()=>false;return context();};await f.adapter.reconcile(f.p);expect(f.probes(),scenario).toBe(0);expect(f.entries,scenario).toHaveLength(0);}});
test('crash without outcome or idle resumes once and preserves later settlement',async()=>{for(const role of ['writer','reader']){const f=restarting(role);f.messages.pop();delete (f.session as any).outcome;delete (f.session.time as any).idle;expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(1);await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>d.resume)).toEqual([true,true]);f.messages.push({id:'final',type:'assistant',time:{created:12,completed:13},content:[{type:'text',text:'reconciled'}]},{...idle(),id:'idle2',time:{created:14}});f.session.outcome='succeeded';f.session.time.idle=14;expect(await f.adapter.reconcile(f.p)).toMatchObject({status:'completed',value:{ok:true,output:'reconciled'}});}});
test('no-idle active native drain cannot authorize continuation',async()=>{const f=restarting();f.messages.pop();delete (f.session as any).outcome;f.adapter.ctx.session.active=async()=>({child:{type:'running'}});await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(0);expect(f.probes()).toBe(0);expect((await f.age()).value).toBeUndefined();});
test('mismatched persisted idle does not block read-only inactivity proof',async()=>{const f=restarting();f.session.time.idle=9;await f.adapter.reconcile(f.p);expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(1);});
test('same tool turn reuses continuation identity when idle evidence appears between delivery attempts',async()=>{const f=restarting();f.messages.pop();delete (f.session as any).outcome;delete (f.session.time as any).idle;const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async()=>{throw Error('admission unavailable');};await f.adapter.reconcile(f.p);const turn=f.entries[0]!.turn;f.messages.push(idle());f.session.outcome='succeeded';f.session.time.idle=10;f.adapter.ctx.session.prompt=prompt;await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(1);expect(f.entries[0]!.turn).toBe(turn);});
test('read-only active drains prevent interrupting a known live tool even during restart',async()=>{for(const persistedIdle of [false,true]){const f=restarting();if(!persistedIdle){f.messages.pop();delete (f.session as any).outcome;}f.adapter.ctx.session.active=async()=>({child:{type:'running'}});expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(0);expect(f.deliveries).toHaveLength(0);}});
test('unknown activity is bounded uncertainty without recovery interruption',async()=>{for(const value of [undefined,null,[],{data:{}},{child:{type:'idle'}}]){const f=restarting();f.messages.pop();delete (f.session as any).outcome;if(value===undefined)delete f.adapter.ctx.session.active;else f.adapter.ctx.session.active=async()=>value;expect((await f.adapter.reconcile(f.p)).status).toBe('running');const state=await f.age();expect(state.value).toMatchObject({ok:false,error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN',outcomeCertainty:'unknown'}});expect(state.stalled).toBe(false);expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(0);}});
test('unrelated active sessions do not block owned inactive child',async()=>{const f=restarting();f.adapter.ctx.session.active=async()=>({other:{type:'running'}});await f.adapter.reconcile(f.p);expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(1);});
test('active drain appearing during proof prevents admission without interruption',async()=>{for(const at of [2,3]){const f=restarting();let reads=0;f.adapter.ctx.session.active=async()=>++reads>=at?{child:{type:'running'}}:{};await f.adapter.reconcile(f.p);expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(0);}});
test('ownership and pause are rechecked after native active-drain read',async()=>{for(const scenario of ['owner','pause']){const f=restarting();let executable=true;f.adapter.config.assertExecutable=()=>{if(!executable)throw Error('ATTEMPT_NOT_EXECUTABLE');};f.adapter.ctx.session.active=async()=>{if(scenario==='owner')f.adapter.config.ownsSession=()=>false;else executable=false;return {};};await f.adapter.reconcile(f.p);expect(f.probes()).toBe(0);expect(f.entries).toHaveLength(0);}});
test('native admission accepted before lost response is scheduled after reboot without a new entry',async()=>{const f=restarting('reader');const prompt=f.adapter.ctx.session.prompt;let lost=true;f.adapter.ctx.session.prompt=async(request:any)=>{const result=await prompt(request);if(lost){lost=false;throw Error('response lost after native admission');}return result;};expect((await f.adapter.reconcile(f.p)).status).toBe('unknown');expect(f.deliveries.map(d=>d.resume)).toEqual([true]);f.adapter.observations=new Map();expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>d.resume)).toEqual([true,true]);});
test('stop between journal admission and native delivery prevents all prompt effects',async()=>{const f=restarting('reader');const continuation=f.adapter.config.restartContinuation;let executable=true;f.adapter.config.assertExecutable=()=>{if(!executable)throw Error('ATTEMPT_NOT_EXECUTABLE');};f.adapter.config.restartContinuation=(...args:any[])=>{const entries=continuation(...args);if(args[1])executable=false;return entries;};expect((await f.adapter.reconcile(f.p)).status).toBe('unknown');expect(f.entries).toHaveLength(1);expect(f.deliveries).toHaveLength(0);});
test('no-idle uncertainty deadline persists before activity proof and across reboot',async()=>{const f=restarting(),saved=new Map<string,number>();f.messages.pop();delete (f.session as any).outcome;delete f.adapter.ctx.session.active;let first=true;f.adapter.config.recoveryObservation=(_p:any,signature:string,since:number)=>{if(!saved.has(signature))saved.set(signature,since);return saved.get(signature);};f.adapter.ctx.session.active=async()=>{expect(saved.size).toBe(1);return undefined;};await f.adapter.reconcile(f.p);expect(saved.size).toBe(1);for(const [key,value] of saved)saved.set(key,value-2000);f.adapter.observations=new Map();const result=await f.adapter.reconcile(f.p);expect(result).toMatchObject({status:'failed',value:{error:{code:'NATIVE_TOOL_OUTCOME_UNKNOWN'}}});expect(f.entries).toHaveLength(0);expect(f.probes()).toBe(0);});
test('native idle and text progress cannot renew the same unresolved invocation deadline',async()=>{const f=restarting(),saved=new Map<string,number>();f.messages.pop();delete (f.session as any).outcome;delete f.adapter.ctx.session.active;f.adapter.config.recoveryObservation=(_p:any,signature:string,since:number)=>{if(!saved.has(signature))saved.set(signature,since);return saved.get(signature);};await f.adapter.inspect(f.p,true);for(const [key,value] of saved)saved.set(key,value-2000);f.messages.push({id:'more text',type:'assistant',time:{created:3},content:[{type:'text',text:'still uncertain'}]},idle());f.session.outcome='succeeded';f.adapter.observations=new Map();expect((await f.adapter.reconcile(f.p)).status).toBe('failed');expect(saved.size).toBe(1);expect(f.probes()).toBe(0);});
test('resolved public wait is fresh proof and never cached for future execution',async()=>{const f=restarting();delete f.adapter.ctx.session.active;f.messages.pop();delete (f.session as any).outcome;let waits=0;f.adapter.ctx.session.wait=async()=>{waits++;};await f.adapter.reconcile(f.p);expect(waits).toBeGreaterThan(1);expect(f.adapter.idleWaits.size).toBe(0);expect(f.entries).toHaveLength(1);expect(f.probes()).toBe(0);});
test('pending supported wait protects long live tool and never repeats or cancels query',async()=>{const {setAdapterTimingForTest}=await import('../../src/host/test-timing');const restore=setAdapterTimingForTest({pollMs:1});try{const f=restarting();delete f.adapter.ctx.session.active;let signal:AbortSignal|undefined,calls=0;f.adapter.ctx.session.wait=async(_input:any,options:any)=>{calls++;signal=options.signal;await new Promise(()=>{});};await f.adapter.reconcile(f.p);expect((await f.age()).value).toBeUndefined();expect((await f.age()).stalled).toBe(false);expect(calls).toBe(1);expect(signal?.aborted).toBe(false);expect(f.entries).toHaveLength(0);expect(f.probes()).toBe(0);f.adapter.suspend();expect(signal?.aborted).toBe(true);}finally{restore();}});
test('wait rejection is unknown and wait completion rechecks ownership and pause',async()=>{for(const scenario of ['failure','owner','pause']){const f=restarting();delete f.adapter.ctx.session.active;let allowed=true;f.adapter.config.assertExecutable=()=>{if(!allowed)throw Error('ATTEMPT_NOT_EXECUTABLE');};f.adapter.ctx.session.wait=async()=>{if(scenario==='failure')throw Error('wait failed');if(scenario==='owner')f.adapter.config.ownsSession=()=>false;if(scenario==='pause')allowed=false;};await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(0);expect(f.probes()).toBe(0);}});
test('consumed interrupted continuation receives one new turn-bound input, not output repair',async()=>{const f=restarting();await f.adapter.reconcile(f.p);f.messages[1].content[0].state.status='error';f.messages.push({id:'continuation assistant',type:'assistant',time:{created:12},content:[{type:'text',text:'partial'}]});delete (f.session as any).outcome;expect((await f.adapter.reconcile(f.p)).status).toBe('running');expect(f.entries).toHaveLength(2);expect(f.deliveries.map(d=>d.id)).toEqual(['next0','next1']);await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(2);expect(f.probes()).toBe(0);});
test('normal resumed streaming progress never journals recovery observations',async()=>{const f=fixture([user(),{id:'stream',type:'assistant',time:{created:2},content:[{type:'text',text:''}]}]);f.adapter.config.autoResume=true;let writes=0;f.adapter.config.recoveryObservation=()=>{writes++;return Date.now();};for(let i=0;i<50;i++){f.messages[1].content[0].text+='token';f.messages[1].tokens={input:1,output:i};await f.adapter.inspect(f.p);}expect(writes).toBe(0);f.adapter.admitted=new Set(['child']);f.messages[1].content.push({type:'tool',name:'execute',state:{status:'running'},time:{created:3}});await f.adapter.inspect(f.p);expect(writes).toBe(0);});
test('recovery continuation streaming has one bounded durable observation identity',async()=>{const f=restarting();await f.adapter.reconcile(f.p);f.messages[1].content[0].state.status='error';f.messages.push({id:'stream',type:'assistant',time:{created:12},content:[{type:'text',text:''}]});const signatures=new Set<string>();f.adapter.config.recoveryObservation=(_p:any,signature:string,since:number)=>{signatures.add(signature);return since;};for(let i=0;i<50;i++){f.messages.at(-1).content[0].text+='token';await f.adapter.inspect(f.p);}expect(signatures.size).toBe(1);});
test('attempt loop recovers after initial native wait stays pending then resolves',async()=>{const {setAdapterTimingForTest}=await import('../../src/host/test-timing');const restore=setAdapterTimingForTest({pollMs:1});try{const f=restarting();delete f.adapter.ctx.session.active;let resolveIdle!:()=>void,calls=0;const idleProof=new Promise<void>(resolve=>{resolveIdle=resolve;});f.adapter.ctx.session.wait=()=>{calls++;return idleProof;};await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(0);resolveIdle();const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async(request:any)=>{const result=await prompt(request);if(request.resume){f.messages.push({id:'done',type:'assistant',time:{created:12,completed:13},content:[{type:'text',text:'done'}]},{...idle(),time:{created:14}});f.session.time.idle=14;}return result;};const attempt=OpenCodeAdapter.prototype as any;expect(await attempt.attempt.call(f.adapter,{prepared:f.p}).result).toMatchObject({ok:true,output:'done'});expect(f.entries).toHaveLength(1);expect(calls).toBeGreaterThan(1);expect(f.probes()).toBe(0);}finally{restore();}});
test('concurrent recovery callers and read-only refresh share one same-session admission',async()=>{const f=restarting();const states=await Promise.all([f.adapter.inspect(f.p,true),f.adapter.inspect(f.p,true)]);await Promise.all([f.adapter.resumeInterruptedTools(f.p,states[0]),f.adapter.resumeInterruptedTools(f.p,states[1]),f.adapter.inspect(f.p,true)]);expect(f.entries).toHaveLength(1);expect(f.deliveries.map(d=>d.resume)).toEqual([true]);expect(f.probes()).toBe(0);});
test('proven continuation progress ends durable recovery timing but fresh adapter still recovers interrupted turn',async()=>{const f=restarting();await f.adapter.reconcile(f.p);f.messages[1].content[0].state.status='error';const stream={id:'long stream',type:'assistant',time:{created:12},content:[{type:'text',text:'first'}]};f.messages.push(stream);delete (f.session as any).outcome;let writes=0;f.adapter.config.recoveryObservation=(_p:any,_signature:string,since:number)=>{writes++;return since;};await f.adapter.inspect(f.p);const baseline=writes;for(let i=0;i<10;i++){f.adapter.observations.get('child').since-=2000;stream.content[0]!.text+=' next token';const state=await f.adapter.inspect(f.p);expect(state.value).toBeUndefined();expect(state.stalled).toBe(false);}expect(f.adapter.admitted.has('child')).toBe(true);expect(writes).toBe(baseline);f.adapter.admitted=new Set();f.adapter.continuationProgress=new Map();f.adapter.observations=new Map();await f.adapter.reconcile(f.p);expect(f.entries).toHaveLength(2);expect(f.probes()).toBe(0);});
test('repair and stable-ID schedule invalidate previous idle proofs before native prompt',async()=>{for(const mode of ['repair','schedule']){const f=restarting(),abort=new AbortController();f.adapter.idleWaits=new Map([['child',{key:'same turn',abort,status:'idle',result:Promise.resolve(true)}]]);const prompt=f.adapter.ctx.session.prompt;f.adapter.ctx.session.prompt=async(request:any)=>{expect(f.adapter.idleWaits.has('child')).toBe(false);expect(abort.signal.aborted).toBe(true);return prompt(request);};await f.adapter[mode](f.p,{id:'next',text:'continue'});expect(f.adapter.idleWaits.size).toBe(0);expect(f.probes()).toBe(0);}});

function toolAuthority(outcome: string|null='interrupted'){
 const adapter=Object.create(OpenCodeAdapter.prototype) as any;
 const prepared={sessionId:'child',inputId:'input',attemptId:'attempt',spec:{role:'writer'}},identity={detached:false,workspace:'/fixture'};
 const origin={id:'origin',location:{directory:'/fixture'}},model={providerID:'local',id:'fixture'};
 const session:any={id:'child',parentID:origin.id,agent:'ultracode',location:origin.location,metadata:{ultracode:identity},model,...(outcome?{outcome}:{}),time:outcome?{idle:11,busy:13}:{}};
 const active={...tool(),id:'current',time:{created:14}};
 const continuation={id:'next',text:'continue'};
 const messages:any[]=outcome?[user(),tool(),idle(outcome),{...user(continuation.id,continuation.text),time:{created:12}},active]:[user(),active];
 const binding={prepared,origin,identity,agentID:session.agent,sessionRules:[],layers:[],model};
 const state={current:true,executable:true,owned:true};
 Object.assign(adapter,{bindings:new Map([['child',binding]]),revoked:new Set(),config:{origin:origin.id,agentSnapshots:{ultracode:{}},continuations:()=>outcome?[continuation]:[],
  assertCurrent(p:unknown){if(!state.current||p!==prepared)throw Error('STALE_ATTEMPT');},assertExecutable(){if(!state.executable)throw Error('ATTEMPT_NOT_EXECUTABLE');},ownsSession:()=>state.owned},
  ctx:{session:{get:async({sessionID}:{sessionID:string})=>structuredClone(sessionID===origin.id?origin:session),context:async()=>structuredClone(messages)}}});
 return {adapter,session,messages,active,state,call:(messageID=active.id)=>adapter.executableAuthority('child',messageID),binding};
}
for(const outcome of ['failed','interrupted','succeeded'])test('tool authority allows a newer unfinished turn after '+outcome,async()=>{
 const f=toolAuthority(outcome);expect(await f.call()).toBe(f.binding);
 if(outcome==='interrupted'){
  for(const [obj,field] of [[f.messages[2].time,'created'],[f.session.time,'idle'],[f.session.time,'busy'],[f.active.time,'created']] as const)obj[field]={epochMilliseconds:obj[field]};
  expect(await f.call()).toBe(f.binding);
 }
});

const refusalPart=(id:string,type:string)=>({type:'tool',id,name:'shell',state:{status:'error',error:{type,message:'Permission denied: shell'}},time:{created:14,completed:15}});
const answer={id:'final',type:'assistant',content:[{type:'text',text:'done'}],time:{created:16,completed:17}};
const runningCut={type:'compaction',id:'cut',reason:'auto',status:'running',summary:'',time:{created:12}};
const completeCut={...runningCut,status:'completed',summary:'summary'};
const lostHistory='NATIVE_INPUT_HISTORY_UNAVAILABLE';

test('transcript fast path returns the native array from a single read; compaction only keeps the proven prefix',async()=>{
 const transcripts=new Transcripts(),prefix=[user(),tool()];let reads=0;
 let native:unknown[]=[...prefix,runningCut,{...answer,id:'old suffix'}];
 const ctx={session:{context:async()=>{reads++;return native;}}} as never;
 const read=():Promise<unknown[]>=>transcripts.read(ctx,'child');
 transcripts.track('child');expect(await read()).toBe(native);expect(reads).toBe(1);
 native=[completeCut,answer];expect(await read()).toEqual([...prefix,...native]);
 native=[completeCut,user()];await expect(read()).rejects.toThrow(lostHistory);
 native=[...prefix,answer];await expect(read()).rejects.toThrow(lostHistory);
});

test('a witnessed cut disappearing cannot turn a reverted transcript into verified history',async()=>{
 const transcripts=new Transcripts();let native:unknown[]=[user(),runningCut];
 const ctx={session:{context:async()=>native}} as never;
 transcripts.track('child');await transcripts.read(ctx,'child');
 native=[completeCut,answer];await transcripts.read(ctx,'child');
 native=[user(),answer];await expect(transcripts.read(ctx,'child')).rejects.toThrow(lostHistory);
});

for(const release of ['forget','clear'] as const)test('transcript '+release+' cannot be undone by an in-flight or queued read',async()=>{
 const transcripts=new Transcripts();let finish!:(messages:unknown[])=>void,reads=0;
 const ctx={session:{context:async()=>++reads===1?new Promise(resolve=>{finish=resolve;}):[completeCut,answer]}} as never;
 transcripts.track('child');const first=transcripts.read(ctx,'child'),second=transcripts.read(ctx,'child');
 const rejected=second.catch(error=>error);
 transcripts[release]('child');transcripts.track('child');finish([user(),runningCut]);
 const fresh:unknown[]=await first;expect(fresh).toEqual([user(),runningCut]);expect(String(await rejected)).toContain(lostHistory);
 await expect(transcripts.read(ctx,'child')).rejects.toThrow(lostHistory);
});

for(const first of ['tool','settlement'] as const)test('overlapping '+first+' and transcript reads keep a witnessed cut',async()=>{
 const f=toolAuthority(null),p=f.binding.prepared;Object.assign(p.spec,{prompt:'task'});
 f.adapter.bind=async()=>f.binding;f.adapter.observations=new Map();f.adapter.ctx.permission={list:async()=>[]};
 f.messages.splice(1,0,runningCut);await f.adapter.inspect(p);
 let reads=0,release!:()=>void,entered!:()=>void;const fetching=new Promise<void>(resolve=>{entered=resolve;});
 f.adapter.ctx.session.context=async()=>{if(++reads===1){entered();await new Promise<void>(resolve=>{release=resolve;});}return [completeCut,f.active];};
 const operations={tool:()=>f.call(),settlement:()=>f.adapter.inspect(p)};
 const older=operations[first]();await fetching;
 const newer=operations[first==='tool'?'settlement':'tool']();
 await Bun.sleep(0);const concurrentReads=reads;release();
 const [tool,settlement]=await Promise.all(first==='tool'?[older,newer]:[newer,older]);
 expect(concurrentReads).toBe(1);expect(reads).toBe(2);expect(tool).toBe(f.binding);expect(settlement.value).toBeUndefined();
 f.adapter.ctx.session.context=async()=>[completeCut,answer,{...idle(),time:{created:20}}];f.session.outcome='succeeded';f.session.time.idle=20;
 expect(await f.adapter.attempt(f.binding).result).toEqual({ok:true,output:'done',usage:null});
});

test('witnessed compaction authorizes the next tool and settles the exact schema result',async()=>{
 const f=toolAuthority(null),p=f.binding.prepared;
 Object.assign(p.spec,{prompt:'task',outputSchema:{type:'object',required:['answer'],properties:{answer:{type:'number'}}}});
 f.adapter.bind=async()=>f.binding;f.adapter.observations=new Map();f.adapter.ctx.permission={list:async()=>[]};
 f.messages.splice(1,0,runningCut);expect((await f.adapter.inspect(p)).value).toBeUndefined();
 f.messages.splice(0,2,completeCut);expect(await f.call()).toBe(f.binding);
 f.messages.splice(1,1,{...answer,content:[{type:'text',text:'{"answer":47}'}]},{...idle(),time:{created:20}});
 f.session.outcome='succeeded';f.session.time.idle=20;
 expect(await f.adapter.attempt(f.binding).result).toEqual({ok:true,output:{answer:47},usage:null});
 f.adapter.releaseTranscript('child');await expect(f.adapter.inspect(p)).rejects.toThrow(lostHistory);
});

for(const [side,bad] of [['before',user('foreign')],['after',user('repair','mismatched text')]] as const)test('settlement rejects '+bad.id+' '+side+' the compaction cut',async()=>{
 const f=fixture([user(),runningCut]);delete (f.session as {outcome?:string}).outcome;
 if(bad.id==='repair')f.adapter.repairs=()=>[{id:'repair',text:'repair'}];
 if(side==='before')f.messages.splice(1,0,bad);
 if(side==='before')await expect(f.adapter.inspect(f.p,true)).rejects.toThrow('INPUT_CORRELATION_UNKNOWN');else await f.adapter.inspect(f.p,true);
 f.messages.splice(0,f.messages.length,completeCut,...(side==='after'?[bad]:[]),answer,idle());f.session.outcome='succeeded';
 await expect(f.adapter.inspect(f.p)).rejects.toThrow('INPUT_CORRELATION_UNKNOWN');
});

test('cold compaction keeps its error on live and restored attempts',async()=>{
 const f=fixture([completeCut,answer,idle()]);f.adapter.config.autoResume=true;
 const failed=await f.adapter.attempt({prepared:f.p}).result;
 expect(failed).toMatchObject({ok:false,error:{code:lostHistory,retryable:false,outcomeCertainty:'unknown',message:expect.stringContaining('Retrying the workflow in place reruns this agent')}});
 expect(await controlAdapter(f.adapter.ctx,f.adapter).reconcile(f.p as never)).toEqual({status:'failed',value:failed});
});

test('cold compaction refuses the tool before its body runs',async()=>{
 const f=toolAuthority(null);f.messages.splice(0,1,completeCut);
 let bodyCalls=0;const entry={id:'write'},nativeTool={execute:async()=>{bodyCalls++;}};
 const none=async()=>({dispose:async()=>{}});f.adapter.registrations=[];f.adapter.ctx.session.hook=none;
 Object.assign(f.adapter.ctx,{permission:{hook:none},tool:{hook:none,transform:async(fn:any)=>{fn({list:()=>[entry],update:(_id:string,wrap:any)=>wrap(nativeTool)});return none();}}});
 await f.adapter.hooks();await expect((nativeTool.execute as any)({}, {sessionID:'child',messageID:f.active.id,id:'call'})).rejects.toThrow(lostHistory);
 expect(bodyCalls).toBe(0);
});
for(const scenario of ['all refused','mixed','no tools','option off','untyped'] as const)test('final turn: '+scenario,async()=>{
 const refused=refusalPart('call','permission.rejected');
 const parts=scenario==='no tools'?[]:scenario==='mixed'?[refused,{...refused,id:'ran',state:{status:'completed'}}]:[scenario==='untyped'?refusalPart('call','tool.execution'):refused];
 const step={id:'tools',type:'assistant',content:parts,time:{created:14,completed:15}};
 // The older output ran a tool, but that does not count towards the last input.
 const prior={...step,id:'prior',content:[{...refused,state:{status:'completed'}}]};
 const f=fixture([user(),prior,user('next','continue'),step,answer,idle()]);f.adapter.repairs=()=>[{id:'next',text:'continue'}];
 if(scenario==='option off')f.adapter.config.failOnRefusedTools=false;
 const state=await f.adapter.inspect(f.p);
 if(scenario==='all refused')expect(state.value).toMatchObject({ok:false,error:{code:'AGENT_TOOLS_REFUSED',message:'All tool calls in the final turn were refused: shell (PERMISSION_REJECTED)',retryable:false}});
 else expect(state.value).toEqual({ok:true,output:'done',usage:null});
});

test('a guard refusal is attributed to its exact call in the continuation, not its error text',async()=>{
 const f=toolAuthority();delete f.session.time.busy;let before:any;
 const none=async()=>({dispose:async()=>{}});f.adapter.registrations=[];f.adapter.observations=new Map();
 Object.assign(f.adapter.ctx,{tool:{transform:none,hook:async(name:string,fn:any)=>{if(name==='execute.before')before=fn;return none();}},permission:{hook:none,list:async()=>[]}});f.adapter.ctx.session.hook=none;
 await f.adapter.hooks();await expect(before({sessionID:'child',messageID:f.active.id,id:'call',tool:'shell',input:{}})).rejects.toThrow('ATTEMPT_TERMINAL');
 const p=f.binding.prepared;Object.assign(p.spec,{prompt:'task'});f.adapter.bind=async()=>f.binding;
 f.session.outcome='succeeded';f.session.time.idle=20;Object.assign(f.active,{content:[refusalPart('call','tool.execution')],time:{created:14,completed:15}});f.messages.push(answer,{...idle(),time:{created:20}});
 expect((await f.adapter.inspect(p)).value).toMatchObject({ok:false,error:{code:'AGENT_TOOLS_REFUSED',message:expect.stringContaining('shell (ATTEMPT_TERMINAL)')}});
 Object.assign(f.active.content[0]!,{id:'different'});expect((await f.adapter.inspect(p)).value.ok).toBe(true);
});

test('tool authority does not require new timing fields on an ordinary first turn',async()=>{
 const f=toolAuthority(null);expect(await f.call()).toBe(f.binding);
});

test('tool authority denies current terminal results and any idle after the authorized input',async()=>{
 const f=toolAuthority();f.session.time.idle=15;await expect(f.call()).rejects.toThrow('ATTEMPT_TERMINAL');
 for(const at of [1,2]){
  const g=toolAuthority(null);g.messages.splice(at,0,idle());
  await expect(g.call()).rejects.toThrow('EXECUTION_CORRELATION_REQUIRED');
 }
});

test('tool authority denies unknown, prior-turn, superseded and completed assistant IDs',async()=>{
 const noOutcome=()=>{const f=toolAuthority();delete f.session.outcome;return f;};
 const f=noOutcome();for(const id of ['missing','assistant'])await expect(f.call(id)).rejects.toThrow('EXECUTION_CORRELATION_REQUIRED');
 const g=noOutcome();g.messages.push({...g.active,id:'new-step'});await expect(g.call()).rejects.toThrow('EXECUTION_CORRELATION_REQUIRED');expect(await g.call('new-step')).toBe(g.binding);
 const h=noOutcome();Object.assign(h.active.time,{completed:16});await expect(h.call()).rejects.toThrow('EXECUTION_CORRELATION_REQUIRED');
});

const invalidToolTiming:Record<string,(f:ReturnType<typeof toolAuthority>)=>void>={
 'missing busy':f=>{delete f.session.time.busy;},'invalid busy':f=>{f.session.time.busy={epochMilliseconds:'13'};},
 'missing idle':f=>{delete f.session.time.idle;},'invalid idle':f=>{f.session.time.idle=Infinity;},
 'equal busy and idle':f=>{f.session.time.busy=11;},'busy older than idle':f=>{f.session.time.busy=10;},
 'summary idle older than transcript idle':f=>{f.session.time.idle=9;},'assistant older than busy':f=>{f.session.time.busy=15;},
 'invalid assistant time':f=>{Object.assign(f.active.time,{created:NaN});},'missing native idle marker':f=>{f.messages.splice(2,1);},
 'invalid transcript idle':f=>{f.messages[2].time.created=undefined;},'mismatched outcome':f=>{f.messages[2].outcome='failed';},
};
for(const [label,mutate] of Object.entries(invalidToolTiming))test('tool authority denies historical outcome without corroboration: '+label,async()=>{
 const f=toolAuthority();mutate(f);await expect(f.call()).rejects.toThrow('ATTEMPT_TERMINAL');
});

test('tool authority requires the exact ordered journaled input IDs',async()=>{
 for(const kind of ['extra','missing','reordered','wrong']){
  const f=toolAuthority();delete f.session.outcome;
  if(kind==='extra')f.messages.splice(4,0,user('extra'));
  if(kind==='missing')f.messages.splice(3,1);
  if(kind==='reordered')[f.messages[0],f.messages[3]]=[f.messages[3],f.messages[0]];
  if(kind==='wrong')f.messages[3].id='unauthorized';
  await expect(f.call()).rejects.toThrow('EXCLUSIVE_INPUT_REQUIRED');
 }
});

test('tool authority re-reads terminal summary and checks local authority after native context',async()=>{
 for(const [kind,code] of Object.entries({terminal:'ATTEMPT_TERMINAL',revoked:'ATTEMPT_REVOKED',superseded:'STALE_ATTEMPT',paused:'ATTEMPT_NOT_EXECUTABLE',owner:'OWNERSHIP_UNAVAILABLE'})){
  const f=toolAuthority(null);
  const session=f.adapter.ctx.session,context=session.context;
  session.context=async()=>{
   const transcript=await context();
   if(kind==='terminal')Object.assign(f.session,{outcome:'succeeded',time:{busy:13,idle:15}});
   if(kind==='revoked')f.adapter.revoked.add('child');
   if(kind==='superseded')f.state.current=false;
   if(kind==='paused')f.state.executable=false;
   if(kind==='owner')f.state.owned=false;
   return transcript;
  };
  await expect(f.call()).rejects.toThrow(code);
 }
});
