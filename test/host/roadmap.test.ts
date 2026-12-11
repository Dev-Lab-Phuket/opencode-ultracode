import {expect,test} from 'bun:test';
import {resolve} from 'node:path';
import {PrivateHost} from '../../src/host/private-host';
import type {Roadmap,RoadmapHistory} from '../../src/roadmap/types';
import type {RoadmapSummary,MilestoneDetail,MilestoneAcknowledgement,SidebarRoadmapList} from '../../src/roadmap/views';
import {mockProvider} from './mock-provider';
import {git} from '../../src/workspaces/git';

const plugin=resolve(import.meta.dir,'control/index.ts');
const unwrap=<T>(value:unknown):T=>(value as {data?:T}).data??value as T;
interface ToolOutput {text?:string;error?:string}
interface RunView {id:string;state:string;retryCount:number;agents:{sessionID:string}[]}
async function rpc<T>(host:PrivateHost,name:string,input:unknown):Promise<T>{return (await host.request('POST','/api/rpc/'+name,{input}) as {output:T}).output;}
async function invoke(host:PrivateHost,origin:string,request:unknown,tool='ultracode_control'){return rpc<ToolOutput>(host,'ultracode.control.fixture/invoke',{origin,tool,request});}
async function control<T>(host:PrivateHost,origin:string,input:unknown):Promise<T>{const result=await invoke(host,origin,{action:'roadmap',input});expect(result.error).toBeUndefined();expect(typeof result.text).toBe('string');return JSON.parse(result.text!) as T;}
async function session(host:PrivateHost,deny=false){return unwrap<{id:string}>(await host.request('POST','/api/session',{agent:'build',model:{providerID:'control-fixture',id:'fixture'},location:{directory:host.directory},permissions:[{action:'*',resource:'*',effect:'allow'},...(deny?[{action:'ultracode.roadmap',resource:'*',effect:'deny'}]:[])]}));}
async function list(host:PrivateHost,sessionId:string){return rpc<SidebarRoadmapList>(host,'ultracode.roadmaps/list',{sessionId});}
// Reassemble only in this persistence fixture: production summaries never embed evidence/history.
// The summary, detail and history reads are separate requests; retry until all observe one revision so a concurrent outcome cannot mix states.
async function get(host:PrivateHost,sessionId:string,roadmapId:string):Promise<Roadmap>{for(let attempt=0;;attempt++){const summary=await rpc<RoadmapSummary>(host,'ultracode.roadmap/request',{sessionId,operation:'get',roadmapId});expect(summary).not.toHaveProperty('history');expect(summary.milestones[0]).not.toHaveProperty('evidence');const details=await Promise.all(summary.milestones.map(m=>rpc<MilestoneDetail>(host,'ultracode.roadmap/request',{sessionId,operation:'get',roadmapId,milestoneId:m.id,limit:100})));const history=await rpc<{entries:RoadmapHistory[];total:number}>(host,'ultracode.roadmap/request',{sessionId,operation:'history',roadmapId,limit:200});if((details.some(d=>d.revision!==summary.revision)||history.total!==summary.historyTotal)&&attempt<20){await Bun.sleep(20);continue;}return {...summary,milestones:details.map(d=>({...d.milestone,runIds:d.milestone.latestRunIds})),history:history.entries};}}
async function runs(host:PrivateHost,sessionID:string){return (await rpc<{runs:RunView[]}>(host,'ultracode.view.v1/snapshot',{sessionID})).runs;}
async function until<T>(read:()=>Promise<T>,ready:(value:T)=>boolean,label:string):Promise<T>{for(let i=0;i<200;i++){const value=await read();if(ready(value))return value;await Bun.sleep(30);}throw Error('Timed out waiting for '+label);}
const milestones=[{id:'foundation',title:'Foundation',goal:'Implement the fixture foundation',acceptance:['The fixture returns bounded implementation evidence'],dependsOn:[]},{id:'verification',title:'Verification',goal:'Verify the fixture acceptance criteria',acceptance:['Explicit verification evidence is recorded'],dependsOn:['foundation']}];

test('installed roadmap controls preserve explicit selection, stable run links, evidence and history across a private host restart',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});
  const a=await session(host),b=await session(host);
  const initial=await list(host,a.id);expect(initial.enabled).toBe(true);expect(initial.roadmaps).toEqual([]);expect(initial.selectedRoadmapId).toBeUndefined();
  const first=await control<Roadmap>(host,a.id,{operation:'create',roadmapId:'host-roadmap-primary',title:'Host roadmap',specRef:'specs/host-roadmap.md',reason:'Track two explicit host milestones',milestones});
  const second=await rpc<Roadmap>(host,'ultracode.roadmap/request',{sessionId:b.id,operation:'create',roadmapId:'host-roadmap-secondary',title:'Independent roadmap',specRef:'specs/independent.md',reason:'Keep session selection independent',milestones});
  expect(first.milestones.map(m=>[m.id,m.status])).toEqual([['foundation','planned'],['verification','planned']]);
  expect((await list(host,a.id)).selectedRoadmapId).toBeUndefined();
  await control(host,a.id,{operation:'select',roadmapId:first.id});
  await rpc(host,'ultracode.roadmap/request',{sessionId:b.id,operation:'select',roadmapId:second.id});
  expect((await list(host,a.id)).selectedRoadmapId).toBe(first.id);expect((await list(host,b.id)).selectedRoadmapId).toBe(second.id);
  expect((await list(host,b.id)).roadmaps.map(r=>r.id).sort()).toEqual([first.id,second.id].sort());
  const mismatch=await invoke(host,a.id,{action:'roadmap',input:{operation:'select',sessionId:b.id,roadmapId:first.id}});expect(mismatch.error).toContain('ROADMAP_SESSION_MISMATCH');
  expect((await list(host,b.id)).selectedRoadmapId).toBe(second.id);
  const changed=await rpc<Roadmap>(host,'ultracode.roadmap/request',{sessionId:a.id,operation:'update',roadmapId:first.id,expectedRevision:first.revision,reason:'Clarify the tracked spec title',patch:{title:'Host roadmap acceptance'}});
  expect(changed.revision).toBe(first.revision+1);expect((await get(host,a.id,first.id)).history.at(-1)?.reason).toBe('Clarify the tracked spec title');
  const stale=await host.response('POST','/api/rpc/ultracode.roadmap/request',{input:{sessionId:a.id,operation:'update',roadmapId:first.id,expectedRevision:first.revision,reason:'Stale write must not apply',patch:{title:'Stale title'}}});expect(stale.ok).toBe(false);
  expect((await get(host,a.id,first.id)).title).toBe(changed.title);

  // Selection is presentation state, not an implicit workflow binding.
  await control(host,a.id,{operation:'select',roadmapId:second.id});
  expect((await list(host,a.id)).selectedRoadmapId).toBe(second.id);
  provider.setMode('hold');
  const launched=await invoke(host,a.id,{title:'Roadmap implementation fixture',source:'return await agent("Return bounded implementation evidence",{label:"Foundation",agentType:"writer"});',roadmapId:first.id,milestoneId:'foundation'},'ultracode_run');expect(launched.error).toBeUndefined();expect(launched.text).toContain('Started workflow:');
  const active=await until(()=>get(host!,a.id,first.id),r=>r.milestones[0].runIds.length===1,'explicit roadmap run link');
  const runId=active.milestones[0].runIds[0];expect(active.milestones[0].status).toBe('in_progress');expect(active.milestones[1].runIds).toEqual([]);
  expect((await get(host,b.id,second.id)).milestones.every(m=>m.status==='planned'&&!m.runIds.length)).toBe(true);
  await until(async()=>provider.requests,n=>n>0,'local mock provider call');provider.setMode('success');provider.finishHeld();
  await until(()=>runs(host!,a.id),items=>items.some(r=>r.id===runId&&r.state==='succeeded'),'successful workflow');
  const implemented=await until(()=>get(host!,a.id,first.id),r=>r.milestones[0].status==='implemented','implementation outcome observation');
  expect(implemented.milestones[0].runIds).toEqual([runId]);expect(implemented.milestones[0].evidence.map(e=>e.kind)).toEqual(['run_succeeded']);expect(implemented.milestones[0].evidence[0].runId).toBe(runId);
  expect(implemented.milestones.some(m=>m.status==='verified'||m.evidence.some(e=>e.kind==='verification_passed'))).toBe(false);

  // Retrying creates another physical attempt, not another roadmap run identity.
  const retried=await invoke(host,a.id,{resumeFromRunId:runId},'ultracode_run');expect(retried.error).toBeUndefined();expect(retried.text).toContain('Retrying workflow:');
  const retriedRuns=await until(()=>runs(host!,a.id),items=>items.length===1&&items[0].id===runId&&items[0].retryCount===1&&items[0].state==='succeeded','stable workflow retry');
  const observed=await until(()=>get(host!,a.id,first.id),r=>r.milestones[0].evidence.filter(e=>e.kind==='run_succeeded').length===2,'retry outcome observation');
  expect(observed.milestones[0].runIds).toEqual([runId]);expect(observed.milestones[0].status).toBe('implemented');
  const unsupported=await invoke(host,a.id,{action:'roadmap',input:{operation:'milestone-update',roadmapId:first.id,milestoneId:'foundation',expectedRevision:observed.revision,reason:'Reject verification without evidence',patch:{status:'verified'}}});expect(unsupported.error).toContain('ROADMAP_VERIFICATION_EVIDENCE_REQUIRED');
  expect((await get(host,a.id,first.id)).revision).toBe(observed.revision);
  const acknowledgement=await rpc<MilestoneAcknowledgement>(host,'ultracode.roadmap/request',{sessionId:a.id,operation:'milestone-update',roadmapId:first.id,milestoneId:'foundation',expectedRevision:observed.revision,reason:'Explicitly record host fixture acceptance evidence',patch:{status:'verified',phase:'acceptance',evidence:[{kind:'verification_passed',summary:'Installed-host assertions confirmed stable run links and explicit progress',runId,acceptance:['The fixture returns bounded implementation evidence'],checks:[{command:'bun test test/host/roadmap.test.ts',exitCode:0}]}]}});expect(acknowledgement.milestone.status).toBe('verified');expect(acknowledgement).not.toHaveProperty('milestones');const verified=await get(host,a.id,first.id);
  expect(verified.milestones[0].status).toBe('verified');expect(verified.milestones[0].evidence.at(-1)?.kind).toBe('verification_passed');expect(verified.milestones[1].status).toBe('planned');
  expect(verified.history.at(-1)?.reason).toBe('Explicitly record host fixture acceptance evidence');
  expect(verified.historyTotal).toBe(verified.revision);expect(verified.history.length).toBeLessThanOrEqual(20);expect(verified.storage!.bytes).toBeLessThan(verified.storage!.limit);const verifiedSidebar=(await list(host,a.id)).roadmaps.find(r=>r.id===first.id)!;expect(verifiedSidebar.milestones[0]).not.toHaveProperty('evidence');
  await rpc(host,'ultracode.roadmap/request',{sessionId:b.id,operation:'select',roadmapId:first.id});expect((await list(host,a.id)).selectedRoadmapId).toBe(second.id);

  // Native deny rules protect both installed mutation surfaces without prompting.
  const denied=await session(host,true),beforeDenied=await list(host,denied.id);
  expect((await control<Roadmap>(host,denied.id,{operation:'get',roadmapId:first.id})).id).toBe(first.id);
  const history=await control<{total:number;entries:{revision:number}[];nextBefore?:number}>(host,denied.id,{operation:'history',roadmapId:first.id,limit:2});expect(history.total).toBe(verified.revision);expect(history.entries.map(e=>e.revision)).toEqual([verified.revision-1,verified.revision]);expect(history.nextBefore).toBe(verified.revision-1);
  const deniedTool=await invoke(host,denied.id,{action:'roadmap',input:{operation:'select',roadmapId:first.id}});expect(typeof deniedTool.error).toBe('string');expect(deniedTool.text).toBeUndefined();
  const deniedRPC=await host.response('POST','/api/rpc/ultracode.roadmap/request',{input:{sessionId:denied.id,operation:'update',roadmapId:first.id,expectedRevision:verified.revision,reason:'Denied write must not apply',patch:{title:'Denied title'}}});expect(deniedRPC.ok).toBe(false);
  expect((await list(host,denied.id)).selectedRoadmapId).toBe(beforeDenied.selectedRoadmapId);expect((await get(host,a.id,first.id)).revision).toBe(verified.revision);
  const sessions=unwrap<{id:string}[]>(await host.request('GET','/api/session'));
  for(const item of sessions)expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+item.id+'/permission'))).toEqual([]);

  // Restart only this disposable process, retaining its isolated database/root.
  const root=host.root;await host.shutdown();host=await PrivateHost.start({root,plugin,baseURL:provider.url});
  const restoredA=await list(host,a.id),restoredB=await list(host,b.id),restored=restoredA.roadmaps.find(r=>r.id===first.id)!;
  expect(restoredA.selectedRoadmapId).toBe(second.id);expect(restoredB.selectedRoadmapId).toBe(first.id);
  expect(restored).toEqual(verifiedSidebar);expect(await get(host,a.id,first.id)).toEqual(verified);expect(restoredB.roadmaps.find(r=>r.id===second.id)?.title).toBe(second.title);
  expect(restored.milestones.map(m=>m.id)).toEqual(['foundation','verification']);expect(restored.milestones[0].runIds).toEqual([]);expect((await get(host,a.id,first.id)).milestones[0].runIds).toEqual([runId]);
  const restoredRuns=await runs(host,a.id);expect(restoredRuns.map(r=>[r.id,r.state,r.retryCount])).toEqual(retriedRuns.map(r=>[r.id,r.state,r.retryCount]));
  for(const item of sessions)expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+item.id+'/permission'))).toEqual([]);
  console.info('roadmap host evidence',JSON.stringify({roadmaps:restoredA.roadmaps.length,milestones:restored.milestones.length,statuses:restored.milestones.map(m=>m.status),historyEntries:verified.history.length,stableRunLinks:restored.milestones[0].runIds.length,attempts:restoredRuns[0].retryCount+1,providerRequests:provider.requests,pendingPermissions:0,restarted:true}));
 }finally{try{await host?.close();}finally{provider.close();}}
},90000);

test('installed host records failed, stopped and successful retries on one stable milestone then verifies an optional envelope',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});await git(host.directory,'init','-b','fixture');await git(host.directory,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');const lead=await session(host);
  const roadmapPlan={title:'Retry plan',milestones:[{id:'one',title:'One',goal:'Recover the workflow',acceptance:['A','B'],dependsOn:[]}]};
  const launched=await invoke(host,lead.id,{title:'Retry sequence',source:'throw Error("fixture failure");',roadmapPlan,milestoneId:'one'},'ultracode_run');expect(launched.error).toBeUndefined();expect(launched.text).toContain(' Tracked on roadmap "Retry plan" as milestone ');expect(launched.text).not.toContain('scopeKey');expect(launched.text).not.toContain('Roadmap binding:');
  const roadmapId=(await list(host,lead.id)).selectedRoadmapId!;let value=await until(()=>get(host!,lead.id,roadmapId),r=>r.milestones[0].evidence.at(-1)?.kind==='run_failed','failed first attempt');const stable=value.milestones[0].runIds[0];
  expect((await invoke(host,lead.id,{resumeFromRunId:stable,source:'await new Promise(()=>{});'},'ultracode_run')).error).toBeUndefined();await until(()=>runs(host!,lead.id),items=>items.some(r=>r.id===stable&&r.retryCount===1&&['running','recovering'].includes(r.state)),'running retry');expect((await invoke(host,lead.id,{action:'stop',id:stable})).error).toBeUndefined();
  value=await until(()=>get(host!,lead.id,roadmapId),r=>r.milestones[0].evidence.at(-1)?.kind==='run_stopped','stopped retry');expect(value.milestones[0].status).toBe('unstable');
  expect((await invoke(host,lead.id,{resumeFromRunId:stable,source:'return {implemented:true};'},'ultracode_run')).error).toBeUndefined();value=await until(()=>get(host!,lead.id,roadmapId),r=>r.milestones[0].evidence.at(-1)?.kind==='run_succeeded','successful retry');expect(value.milestones[0].status).toBe('implemented');expect(value.milestones[0].runIds).toEqual([stable]);expect(value.milestones[0].evidence.map(e=>e.kind)).toEqual(['run_failed','run_stopped','run_succeeded']);expect(value.history.filter(h=>h.reason.startsWith('Observed'))).toHaveLength(3);
  const receipt={summary:'Current full acceptance',acceptance:['A','B'],checks:[{command:'bun test',exitCode:0}]};expect((await invoke(host,lead.id,{resumeFromRunId:stable,source:'return '+JSON.stringify({roadmapVerification:receipt})+';'},'ultracode_run')).error).toBeUndefined();value=await until(()=>get(host!,lead.id,roadmapId),r=>r.milestones[0].status==='verified','optional metadata completion');expect(value.milestones[0].branch).toBe('fixture');expect(value.milestones[0].evidence.at(-1)?.verifiedRevision).toBe(value.revision);expect((await runs(host,lead.id))).toHaveLength(1);expect(provider.requests).toBe(0);
  const verified=value,root=host.root;await host.shutdown();host=await PrivateHost.start({root,plugin,baseURL:provider.url});expect(await get(host,lead.id,roadmapId)).toEqual(verified);
 }finally{try{await host?.close();}finally{provider.close();}}
},90000);

test('installed launch tools validate plans before proposal, use selected milestones, preserve explicit selection and leave plain runs untracked',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});const a=await session(host),b=await session(host),roadmapPlan={title:'Launch plan',milestones};
  const invalid=await invoke(host,a.id,{source:'return 1;',roadmapPlan,milestoneId:'missing'},'ultracode_run');expect(invalid.error).toContain('ROADMAP_MILESTONE_NOT_FOUND');expect((await list(host,a.id)).roadmaps).toEqual([]);expect(await runs(host,a.id)).toEqual([]);
  const missing=await invoke(host,b.id,{source:'return 1;',milestoneId:'foundation'},'ultracode_run');expect(missing.error).toContain('ROADMAP_SELECTION_REQUIRED');expect(await runs(host,b.id)).toEqual([]);
  const launched=await invoke(host,a.id,{title:'Planned launch',source:'return 1;',roadmapPlan,milestoneId:'foundation'},'ultracode_run');expect(launched.error).toBeUndefined();expect(launched.text).toContain(' Tracked on roadmap "Launch plan" as milestone ');expect(launched.text).not.toMatch(/scopeKey|Roadmap binding:|\{"roadmapId"/);
  const selected=(await list(host,a.id)).selectedRoadmapId!;let value=await until(()=>get(host!,a.id,selected),r=>r.milestones[0].status==='implemented','planned launch');const stable=value.milestones[0].runIds[0];
  expect((await invoke(host,a.id,{resumeFromRunId:stable,roadmapPlan,milestoneId:'foundation'},'ultracode_run')).error).toContain('ROADMAP_RETRY_BINDING_MISMATCH');
  expect((await invoke(host,a.id,{source:'return 2;',milestoneId:'verification'},'ultracode_run')).error).toContain('ROADMAP_DEPENDENCIES_UNVERIFIED');
  await control<MilestoneAcknowledgement>(host,a.id,{operation:'milestone-update',roadmapId:selected,milestoneId:'foundation',expectedRevision:value.revision,reason:'Verify foundation before progression',patch:{status:'verified',evidence:[{kind:'verification_passed',summary:'Foundation acceptance passed',acceptance:milestones[0].acceptance,checks:[{command:'fixture acceptance',exitCode:0}]}]}});value=await get(host,a.id,selected);
  expect((await invoke(host,a.id,{title:'Selected milestone',source:'return 2;',milestoneId:'verification'},'ultracode_run')).error).toBeUndefined();value=await until(()=>get(host!,a.id,selected),r=>r.milestones[1].status==='implemented','selected milestone launch');expect(value.milestones[1].runIds).toHaveLength(1);
  const other=await control<Roadmap>(host,a.id,{operation:'create',title:'Other roadmap',specRef:'other.md',reason:'Explicit choice',milestones});expect((await invoke(host,a.id,{title:'Explicit target',source:'return 3;',roadmapId:other.id,milestoneId:'foundation'},'ultracode_run')).error).toBeUndefined();await until(()=>get(host!,a.id,other.id),r=>r.milestones[0].status==='implemented','explicit roadmap');expect((await list(host,a.id)).selectedRoadmapId).toBe(selected);
  const before=await list(host,a.id),plain=await invoke(host,a.id,{title:'Plain launch',source:'return 4;'},'ultracode_run');expect(plain.error).toBeUndefined();expect(plain.text).not.toContain('Tracked on roadmap');expect(plain.text).toContain('Not tracked on roadmap "Launch plan"');expect(plain.text).toContain('link-run');await until(()=>runs(host!,a.id),items=>items.length===4&&items.every(r=>r.state==='succeeded'),'plain launch');expect(await list(host,a.id)).toEqual(before);expect(provider.requests).toBe(0);
  for(const item of unwrap<{id:string}[]>(await host.request('GET','/api/session')))expect(unwrap<unknown[]>(await host.request('GET','/api/session/'+item.id+'/permission'))).toEqual([]);
 }finally{try{await host?.close();}finally{provider.close();}}
},90000);

test('installed completion tools reject post-launch acceptance edits with omitted scope and record failing envelopes explicitly',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});await git(host.directory,'init','-b','fixture');await git(host.directory,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');const lead=await session(host);
  let value=await control<Roadmap>(host,lead.id,{operation:'create',title:'Completion scope',specRef:'scope.md',reason:'Scope test',milestones:[{id:'one',title:'One',goal:'Original goal',acceptance:['A'],dependsOn:[]}]});
  const receipt={summary:'Changed acceptance',acceptance:['B'],checks:[{command:'bun test',exitCode:0}]},source='for(let chunk=0;chunk<100;chunk++){for(let i=0;i<100000;i++){};await Promise.resolve();}return '+JSON.stringify({roadmapVerification:receipt})+';';
  expect((await invoke(host,lead.id,{title:'Stale optional scope',source,roadmapId:value.id,milestoneId:'one'},'ultracode_run')).error).toBeUndefined();value=await get(host,lead.id,value.id);const stable=value.milestones[0].runIds[0];
  value=await control<Roadmap>(host,lead.id,{operation:'update',roadmapId:value.id,expectedRevision:value.revision,reason:'Acceptance edited after launch',patch:{milestones:[{id:'one',title:'One',goal:'Original goal',acceptance:['B'],dependsOn:[]}]}});
  await until(()=>runs(host!,lead.id),items=>items.some(r=>r.id===stable&&r.state==='succeeded'),'stale completion settled');await until(async()=>JSON.parse((await invoke(host!,lead.id,{action:'inspect',id:stable})).text!),v=>JSON.stringify(v).includes('ROADMAP_COMPLETION_SCOPE_STALE'),'stale scope rejection');value=await get(host,lead.id,value.id);expect(value.milestones[0].status).toBe('implemented');
  const failure={roadmapVerification:{summary:'Current test failed',acceptance:['B'],checks:[{command:'bun test',exitCode:2}]}};expect((await invoke(host,lead.id,{resumeFromRunId:stable,source:'return '+JSON.stringify(failure)+';'},'ultracode_run')).error).toBeUndefined();value=await until(()=>get(host!,lead.id,value.id),r=>r.milestones[0].status==='unstable'&&r.milestones[0].evidence.at(-1)?.kind==='verification_failed','explicit failing completion');expect(value.milestones[0].evidence.at(-1)?.checks).toEqual([{command:'bun test',exitCode:2}]);
  const inspection=await until(()=>invoke(host!,lead.id,{action:'inspect',id:stable}),v=>v.text?.includes('ROADMAP_COMPLETION_FAILED_CHECKS')===true,'failed checks rejection');expect(inspection.error).toBeUndefined();expect(provider.requests).toBe(0);
 }finally{try{await host?.close();}finally{provider.close();}}
},90000);

 test('installed host enforces durable verification-first and dependency gates while allowing narrow recovery',async()=>{
 const provider=mockProvider();let host:PrivateHost|undefined;
 try{
  host=await PrivateHost.start({plugin,baseURL:provider.url});await git(host.directory,'init','-b','fixture');await git(host.directory,'-c','user.name=Fixture','-c','user.email=fixture@example.test','commit','--allow-empty','-m','Fixture baseline');const lead=await session(host);
  const items=[{id:'existing',title:'Existing',goal:'Verify existing code',acceptance:['Existing works'],dependsOn:[]},{id:'next',title:'Next',goal:'Build incrementally',acceptance:['Next works'],dependsOn:['existing']},{id:'parallel',title:'Parallel',goal:'Independent track',acceptance:['Parallel works'],dependsOn:[]}];
  let value=await control<Roadmap>(host,lead.id,{operation:'create',roadmapId:'host-progression',title:'Gated plan',specRef:'spec.md',reason:'Verify before expansion',milestones:items,progression:{verifyExistingFirst:['existing']}});
  const requests=provider.requests;
  const blocked=await invoke(host,lead.id,{source:'return 1;',roadmapId:value.id,milestoneId:'next'},'ultracode_run');expect(blocked.error).toContain('ROADMAP_VERIFY_EXISTING_FIRST');
  const bypass=await invoke(host,lead.id,{source:'return 1;',roadmapId:value.id,milestoneId:'next',roadmapIntent:'repair'},'ultracode_run');expect(bypass.error).toContain('ROADMAP_REPAIR_TARGET_REQUIRED');
  expect((await get(host,lead.id,value.id)).revision).toBe(value.revision);expect(provider.requests).toBe(requests);
  const root=host.root;await host.shutdown();host=await PrivateHost.start({root,plugin,baseURL:provider.url});expect((await get(host,lead.id,value.id)).progression?.verifyExistingFirst).toEqual(['existing']);
  const stillBlocked=await invoke(host,lead.id,{source:'return 1;',roadmapId:value.id,milestoneId:'parallel'},'ultracode_run');expect(stillBlocked.error).toContain('ROADMAP_VERIFY_EXISTING_FIRST');
  const receipt={roadmapVerification:{summary:'Existing acceptance passed',acceptance:['Existing works'],checks:[{command:'fixture acceptance',exitCode:0}]}};
  const recovery=await invoke(host,lead.id,{source:'return '+JSON.stringify(receipt)+';',roadmapId:value.id,milestoneId:'existing',roadmapIntent:'verification'},'ultracode_run');expect(recovery.error).toBeUndefined();
  value=await until(()=>get(host!,lead.id,value.id),r=>r.milestones[0].status==='verified','verification-first receipt');
  expect(value.milestones[0].readiness?.sourceEvidenceReady).toBe(true);expect(value.milestones[1].readiness?.dependenciesVerified).toBe(true);expect(value.milestones[1].readiness?.deployReadiness).toBe('not_assessed');
  for(const milestoneId of ['next','parallel']){const launched=await invoke(host,lead.id,{source:'return 1;',roadmapId:value.id,milestoneId},'ultracode_run');expect(launched.error).toBeUndefined();}
  await until(()=>get(host!,lead.id,value.id),r=>r.milestones.slice(1).every(m=>m.status==='implemented'),'independent tracks');expect(provider.requests).toBe(requests);
 }finally{try{await host?.close();}finally{provider.close();}}
 },90000);
