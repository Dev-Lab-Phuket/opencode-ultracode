import {expect,test} from 'bun:test';
import {mkdtemp,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';import {RoadmapStore} from '../../src/roadmap/store';
import {roadmapRequest,roadmapList} from '../../src/roadmap/control';
import {ControlService} from '../../src/control/service';
import {Controller} from '../../src/supervisor/controller';
import {git} from '../../src/workspaces/git';
test('scope amendments invalidate verification, later failure evidence cannot stay green, and separate failing runs stay visible',()=>fixture((store,r)=>{
 r.create(create());let value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Check',patch:{status:'verified',evidence:[passed('Original scope passed')]}});
 value=r.update({roadmapId:'roadmap',expectedRevision:value.revision,reason:'New acceptance',patch:{milestones:[{...milestone(),acceptance:['New check']}]}});expect(value.milestones[0]?.status).toBe('implemented');
 value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Failure found',patch:{evidence:[{kind:'verification_failed',summary:'New check failed'}]}});expect(value.milestones[0]?.status).toBe('unstable');
 store.transaction(()=>{r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'run-a');r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'run-b');});r.observe('run-a','attempt-a','failed');r.observe('run-b','attempt-b','succeeded');expect(r.get('roadmap').milestones[0]?.status).toBe('unstable');
}));
test('failed quota writes preserve prior revision and two database readers cannot overwrite stale revisions',()=>fixture(async(store,r,root)=>{
 r.create(create());const peer=await Store.open(root,join(root,'data'));peer.owner=store.owner;try{const second=new RoadmapStore(peer);const stale=second.get('roadmap');r.update({roadmapId:'roadmap',expectedRevision:1,reason:'First session',patch:{title:'First'}});expect(()=>second.update({roadmapId:'roadmap',expectedRevision:stale.revision,reason:'Second session',patch:{title:'Second'}})).toThrow('REVISION_CONFLICT');}finally{peer.close();}
 const limits=store.limits.journal;store.limits.journal=100;try{expect(()=>r.update({roadmapId:'roadmap',expectedRevision:2,reason:'Quota check',patch:{title:'No write'}})).toThrow('PAYLOAD_LIMIT');expect(r.get('roadmap').title).toBe('First');expect(r.get('roadmap').revision).toBe(2);}finally{store.limits.journal=limits;}
}));
test('re-observing an attempt with a new state appends evidence instead of rewriting history',()=>fixture((store,r)=>{
 r.create(create());store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'stable'));
 store.transaction(()=>store.db.query('INSERT INTO roadmap_run_observations VALUES(?,?,?)').run('attempt1','stable','failed_checks'));
 r.observe('stable','attempt1','succeeded');r.observe('stable','attempt1','succeeded');
 const m=r.get('roadmap').milestones[0]!;expect(m.status).toBe('implemented');expect(m.evidence.map(e=>e.kind)).toEqual(['run_succeeded']);
 r.observe('stable','attempt2','failed');r.observe('stable','attempt2','succeeded');
 const after=r.get('roadmap').milestones[0]!;expect(after.evidence.map(e=>e.kind)).toEqual(['run_succeeded','run_failed','run_succeeded']);expect(after.status).toBe('implemented');
}));
// Regression: a lead guessed the evidence shape seven times because rejections named no allowed kinds or shape.
test('evidence rejections name the allowed kinds and the expected array shape',()=>fixture((store,r)=>{
 r.create(create());const update=(evidence:unknown)=>()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Verify',patch:{status:'verified',evidence}});
 expect(update([{kind:'verification',summary:'Checked'}])).toThrow(/ROADMAP_EVIDENCE_KIND: evidence\.kind must be one of note, implementation, verification_passed, .*; got "verification"/);
 expect(update({kind:'verification_passed',summary:'Checked'})).toThrow('ROADMAP_EVIDENCE_LIMIT: patch.evidence must be an array of at most 50 evidence objects {kind,summary,runId?,branch?,commit?,acceptance?,checks?,retires?}; got object');
 expect(r.get('roadmap').revision).toBe(1);
}));
const milestone=(id='m1',dependsOn:string[]=[])=>({id,title:id,goal:'Deliver '+id,acceptance:['Tests pass'],dependsOn});
const create=(roadmapId='roadmap')=>({roadmapId,title:'Specification',specRef:'spec.md',reason:'Approved scope',milestones:[milestone()]});
const passed=(summary:string,acceptance=['Tests pass'])=>({kind:'verification_passed',summary,acceptance,checks:[{command:'bun test',exitCode:0}]});
async function fixture(fn:(store:Store,roadmaps:RoadmapStore,root:string)=>Promise<void>|void){const root=await mkdtemp(join(tmpdir(),'uc-roadmap-'));const store=await Store.open(root,join(root,'data'));store.acquire();try{await fn(store,new RoadmapStore(store),root);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}}
test('schema 9 migrates additively, preserving events, then roadmaps and session selections survive reopen',async()=>{const root=await mkdtemp(join(tmpdir(),'uc-roadmap-migration-'));let store=await Store.open(root,join(root,'data'));store.acquire();store.transaction(()=>{store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('old','hash','{}','failed');store.event('old','ExistingEvent',{kept:true});});store.release();store.db.exec('DROP TABLE roadmap_run_observations;DROP TABLE roadmap_runs;DROP TABLE roadmap_selections;DROP TABLE roadmaps;PRAGMA user_version=9');store.close();try{store=await Store.open(root,join(root,'data'));store.acquire();expect((store.db.query('PRAGMA user_version').get() as any).user_version).toBe(10);expect(store.get('old').state).toBe('failed');expect((store.db.query('SELECT payload FROM run_events').get() as any).payload).toContain('kept');const r=new RoadmapStore(store);r.create(create());r.select('session-a','roadmap');store.release();store.close();store=await Store.open(root,join(root,'data'));store.acquire();expect(new RoadmapStore(store).list('session-a').selectedRoadmapId).toBe('roadmap');expect(new RoadmapStore(store).get('roadmap').history).toHaveLength(1);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}});
test('revision conflicts and invalid DAG edits roll back atomically and history is append-only',()=>fixture((store,r)=>{r.create(create());const before=r.get('roadmap');r.update({roadmapId:'roadmap',expectedRevision:1,reason:'Clarify title',patch:{title:'Revised'}});expect(()=>r.update({roadmapId:'roadmap',expectedRevision:1,reason:'Stale session',patch:{title:'Lost'}})).toThrow('REVISION_CONFLICT');expect(()=>r.update({roadmapId:'roadmap',expectedRevision:2,reason:'Bad cycle',patch:{milestones:[milestone('m1',['m2']),milestone('m2',['m1'])]}})).toThrow('DEPENDENCY_CYCLE');const result=r.get('roadmap');expect(result.revision).toBe(2);expect(result.title).toBe('Revised');expect(result.history[0]).toEqual(before.history[0]);expect(result.history[1]?.reason).toBe('Clarify title');expect(()=>r.create({...create('bad'),milestones:[milestone('m1',['missing'])]})).toThrow('DEPENDENCY_MISSING');expect(()=>r.create({...create('bad'),milestones:[milestone(),milestone()]})).toThrow('DUPLICATE');}));
test('multiple roadmaps have independent per-session selection and project isolation',()=>fixture(async(store,r,root)=>{r.create(create());r.create(create('other'));r.select('a','roadmap');r.select('b','other');expect(r.list('a').selectedRoadmapId).toBe('roadmap');expect(r.list('b').selectedRoadmapId).toBe('other');expect(r.list().selectedRoadmapId).toBeUndefined();const other=join(root,'other-project');await mkdir(other);const isolated=await Store.open(other,join(root,'data'));isolated.acquire();try{expect(new RoadmapStore(isolated).list().roadmaps).toEqual([]);expect(()=>new RoadmapStore(isolated).get('roadmap')).toThrow('NOT_FOUND');}finally{isolated.release();isolated.close();}}));
test('evidence gates verified, run failure is visible, success only implemented, retries retain stable binding and history',()=>fixture((store,r)=>{
 r.create(create());expect(()=>r.validateBinding({roadmapId:'roadmap'})).toThrow();expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Claim',patch:{status:'verified'}})).toThrow('EVIDENCE_REQUIRED');
 store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'stable'));r.observe('stable','attempt1','failed');expect(r.get('roadmap').milestones[0]?.status).toBe('unstable');const revision=r.get('roadmap').revision;r.observe('stable','attempt1','failed');expect(r.get('roadmap').revision).toBe(revision);
 expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:revision,reason:'Contradiction',patch:{status:'verified',evidence:[passed('Claim despite failure')]}})).toThrow('ROADMAP_OUTSTANDING_FAILURES');
 r.observe('stable','attempt2','stopped');expect(r.get('roadmap').milestones[0]?.status).toBe('unstable');r.observe('stable','attempt3','succeeded');let roadmap=r.get('roadmap');expect(roadmap.milestones[0]?.status).toBe('implemented');expect(roadmap.milestones[0]?.runIds).toEqual(['stable']);expect(r.binding('stable')).toEqual({roadmapId:'roadmap',milestoneId:'m1'});expect(roadmap.milestones[0].evidence.map(e=>e.kind)).toEqual(['run_failed','run_stopped','run_succeeded']);expect(roadmap.history.filter(h=>h.reason.startsWith('Observed'))).toHaveLength(3);
 roadmap=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:roadmap.revision,reason:'Independent gate',patch:{status:'verified',evidence:[passed('bun test passed')]}});expect(roadmap.milestones[0]?.status).toBe('verified');r.observe('stable','attempt4','failed');expect(r.get('roadmap').milestones[0]?.status).toBe('unstable');expect(r.get('roadmap').milestones[0]?.evidence.at(-1)?.kind).toBe('run_failed');
}));
test('disabled roadmaps and bounded/immutable fields reject changes',()=>fixture((store,r)=>{r.create(create());expect(new RoadmapStore(store,false).list()).toEqual({enabled:false,roadmaps:[]});expect(()=>new RoadmapStore(store,false).create(create('other'))).toThrow('DISABLED');expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Erase evidence',patch:{runIds:[]}})).toThrow('FIELD');expect(()=>r.update({roadmapId:'roadmap',expectedRevision:1,reason:'Huge',patch:{title:'x'.repeat(241)}})).toThrow('TEXT');expect(r.get('roadmap').revision).toBe(1);}));
test('roadmap mutation uses native host authorization, denies cross-project and child activation',()=>fixture(async(store,r,root)=>{let assertions=0;const ctx:any={location:{directory:root},options:{},session:{get:async({sessionID}:any)=>({id:sessionID,location:{directory:sessionID==='foreign'?'/':root}})},permission:{assert:async()=>{assertions++;throw Error('NATIVE_DENIED');}}};const service:any={store};await expect(roadmapRequest(ctx,service,{...create(),operation:'create',sessionId:'lead'})).rejects.toThrow('NATIVE_DENIED');expect(assertions).toBe(1);await expect(roadmapList(ctx,service,{sessionId:'foreign'})).rejects.toThrow('PROJECT_DENIED');await expect(roadmapRequest(ctx,service,{operation:'list',sessionId:'spoof'},'lead')).rejects.toThrow('SESSION_MISMATCH');ctx.permission.assert=async()=>{assertions++;};await roadmapRequest(ctx,service,{...create(),operation:'create'},'lead');expect(r.list().roadmaps).toHaveLength(1);}));
test('service retry binds only stable run id and does not allow rebinding',()=>fixture(async(store,r,root)=>{r.create(create());const deps:any={propose:async()=>{const id='physical-'+Math.random().toString(16).slice(2);store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'hash','{}','awaiting_approval'));return {id,identity:'hash',baseline:null};},adapter:async()=>({}),delivery:()=>({}),baseline:async()=>null};const service=new ControlService(store,deps);const first=await service.propose({roadmapId:'roadmap',milestoneId:'m1'});store.transaction(()=>store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(first.id));const retry=await service.propose({},undefined,{stable:first.id,latest:first.id});expect(retry.id).toBe(first.id);expect(r.get('roadmap').milestones[0]?.runIds).toEqual([first.id]);expect(service.revision(first.id).proposal_id).not.toBe(first.id);r.create(create('other'));await expect(service.propose({roadmapId:'other',milestoneId:'m1'},undefined,{stable:first.id,latest:service.revision(first.id).proposal_id})).rejects.toThrow('BINDING_MISMATCH');}));
test('contradictory check batch rejects atomically and same-run relink preserves verified status',()=>fixture((store,r)=>{
 r.create(create());expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Contradiction',patch:{status:'verified',evidence:[{kind:'verification_failed',summary:'Fail'},passed('Pass')]}})).toThrow('CONTRADICTORY');expect(r.get('roadmap').revision).toBe(1);
 store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'run'));r.observe('run','attempt','succeeded');let value=r.get('roadmap');value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Verified',patch:{status:'verified',evidence:[passed('Gate')]}});value=r.link({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Same link'},'run');r.observe('run','attempt','succeeded');expect(r.get('roadmap').milestones[0]?.status).toBe('verified');
}));
test('reconnect reporting ignores journaled scraped failures and repairs terminal state missed before crash',()=>fixture(async(store,r)=>{const service=await observedFixture(store,r,[],null);store.transaction(()=>store.event('run','VerificationFailed',{command:'bun test',exitCode:1,outputExcerpt:'failure',source:'fixture'}));await service.reconcileRoadmaps();expect(r.get('roadmap').milestones[0]?.status).toBe('implemented');const rev=r.get('roadmap').revision;await service.reconcileRoadmaps();expect(r.get('roadmap').revision).toBe(rev);}));
test('verification needs current complete acceptance coverage and passing check receipts; amended scope cannot reuse old evidence',()=>fixture((store,r)=>{
 r.create({...create(),milestones:[{...milestone(),acceptance:['A','B']}]});
 const verify=(evidence:unknown[])=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:r.get('roadmap').revision,reason:'Verify',patch:{status:'verified',evidence}});
 expect(()=>verify([{kind:'verification_passed',summary:'Arbitrary note'}])).toThrow('VERIFICATION_EVIDENCE_REQUIRED');
 expect(()=>verify([passed('Partial',['A'])])).toThrow('COVERAGE_REQUIRED');
 expect(()=>verify([{...passed('Failure',['A','B']),checks:[{command:'bun test',exitCode:1}]}])).toThrow('VERIFICATION_EVIDENCE_REQUIRED');
 const verified=verify([passed('Complete',['A','B'])]),oldEvidence=verified.milestones[0].evidence;
 const amended=r.update({roadmapId:'roadmap',expectedRevision:verified.revision,reason:'Goal changes',patch:{milestones:[{...milestone(),goal:'New goal',acceptance:['A','B']}]}});
 expect(amended.milestones[0].status).toBe('implemented');expect(amended.milestones[0].evidence).toEqual(oldEvidence);expect(()=>verify([])).toThrow('VERIFICATION_EVIDENCE_REQUIRED');
 const reverified=verify([passed('Fresh checks',['A','B'])]);const specChanged=r.update({roadmapId:'roadmap',expectedRevision:reverified.revision,reason:'Spec changes',patch:{specRef:'new-spec.md'}});expect(specChanged.milestones[0].status).toBe('implemented');expect(specChanged.milestones[0].evidence).toHaveLength(2);expect(specChanged.history.slice(0,verified.history.length)).toEqual(verified.history);
}));
test('successful runs and relaunches retain unresolved verification failure until explicit verified coverage resolves it',()=>fixture((store,r)=>{
 r.create(create());let value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Failure',patch:{evidence:[{kind:'verification_failed',summary:'Original failure',checks:[{command:'bun test',exitCode:1}]}]}});
 const original=value.milestones[0].evidence[0];store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'stable'));expect(r.get('roadmap').milestones[0].status).toBe('unstable');r.observe('stable','success','succeeded');expect(r.get('roadmap').milestones[0].status).toBe('unstable');
 value=r.get('roadmap');expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Wrong command',patch:{status:'verified',evidence:[{...passed('Not the failed check'),checks:[{command:'bun lint',exitCode:0}]}]}})).toThrow('ROADMAP_OUTSTANDING_FAILURES');
 value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Explicit resolution',patch:{status:'verified',evidence:[passed('Resolved')]}});expect(value.milestones[0].status).toBe('verified');expect(value.milestones[0].evidence[0]).toEqual(original);expect(value.milestones[0].evidence.at(-1)?.verifiedRevision).toBe(value.revision);
 const delta=JSON.parse(value.history.at(-1)!.change);expect(delta.milestones[0].evidence).toBeUndefined();expect(delta.milestones[0].evidenceAdded).toBeUndefined();expect(delta.milestones[0].evidenceRefs).toHaveLength(1);expect(value.milestones[0].evidence[delta.milestones[0].evidenceRefs[0]].summary).toBe('Resolved');
 expect(()=>store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'stable'))).toThrow('ROADMAP_IMPLEMENTATION_TARGET_VERIFIED');
 r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Reopen for additional implementation',patch:{status:'implemented'}});
 store.transaction(()=>r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'stable'));r.observe('stable','later-success','succeeded');expect(r.get('roadmap').milestones[0].status).toBe('implemented');
}));

async function observedFixture(store:Store,r:RoadmapStore,values:{ordinal:number;release:number;value:unknown}[],final:unknown,acceptance=['Tests pass']){
 r.create({...create(),milestones:[{...milestone(),acceptance}]});const deps:any={propose:async()=>{store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run('run','hash','{}','awaiting_approval'));return {id:'run',identity:'hash',baseline:null};},adapter:async()=>({}),delivery:()=>({}),baseline:async()=>null};
 const service=new ControlService(store,deps);await service.propose({roadmapId:'roadmap',milestoneId:'m1'});
 for(const item of values){const ref=await store.artifact('run',item.value);store.transaction(()=>{store.reference('run',ref);store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('run',item.ordinal,'hash','{}','call-'+item.ordinal,'session','input','settled',ref.hash,ref.bytes,item.release,1);store.event('run','ResultReleased',{ordinal:item.ordinal,releaseSeq:item.release});});}
 const ref=await store.artifact('run',final);store.transaction(()=>{store.reference('run',ref);store.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery','run','prepared',ref.hash,ref.bytes);store.event('run','NotificationPrepared',{deliveryId:'delivery',...ref});store.db.query("UPDATE runs SET state='succeeded' WHERE id='run'").run();});return service;
}
test('red then green agent output and wrapper failures are ignored, not scraped into roadmap evidence',()=>fixture(async(store,r)=>{
 const fail={command:'bun test',exitCode:1},pass={command:'bun test',exitCode:0};
 const service=await observedFixture(store,r,[{ordinal:2,release:1,value:{checks:[fail]}},{ordinal:1,release:2,value:{ok:false,checks:[pass]}}],{result:{checks:[fail]},verificationFailures:[{...fail,source:'agent-2'}]});
 store.transaction(()=>store.event('run','VerificationFailed',{...fail,outputExcerpt:'bad',source:'agent-2'}));await service.observeRoadmap('run');
 expect(r.get('roadmap').milestones[0].status).toBe('implemented');expect(r.get('roadmap').milestones[0].evidence.map(e=>e.kind)).toEqual(['run_succeeded']);expect((await service.inspect('run')).verificationFailures).toHaveLength(1);
 const revision=r.get('roadmap').revision;await service.reconcileRoadmaps();expect(r.get('roadmap').revision).toBe(revision);
}));
test('obsolete lint failure blocks verification until explicit retirement with audited reason',()=>fixture((store,r)=>{
 r.create(create());let value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'Old lint failed',patch:{evidence:[{kind:'verification_failed',summary:'Old file lint failed',checks:[{command:'lint <file>',exitCode:1},{command:'bun test',exitCode:2}]}]}});
 const original=structuredClone(value.milestones[0].evidence[0]);
 const verify=(extra:Record<string,unknown>={})=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:r.get('roadmap').revision,reason:'Current acceptance gate',patch:{status:'verified',evidence:[{...passed('Current test passes'),...extra}]}});
 expect(()=>verify()).toThrow('ROADMAP_OUTSTANDING_FAILURES: lint <file>');expect(r.get('roadmap').revision).toBe(value.revision);
 expect(()=>verify({retires:[{command:'lint <file>',reason:''}]})).toThrow('ROADMAP_');
 value=verify({retires:[{command:'lint <file>',reason:'File removed; replacement suite covers current scope'}]});expect(value.milestones[0].status).toBe('verified');expect(value.milestones[0].evidence[0]).toEqual(original);expect(value.milestones[0].evidence.at(-1)?.retires).toEqual([{command:'lint <file>',reason:'File removed; replacement suite covers current scope'}]);
 expect(value.milestones[0].evidence[JSON.parse(value.history.at(-1)!.change).milestones[0].evidenceRefs[0]].retires).toEqual(value.milestones[0].evidence.at(-1)?.retires);
}));
test('missing agent blobs and release events do not turn a successful outcome into failure',()=>fixture(async(store,r)=>{
 const service=await observedFixture(store,r,[{ordinal:1,release:1,value:{ok:false,error:'degraded'}}],null);
 store.transaction(()=>{store.db.query("DELETE FROM run_events WHERE type='ResultReleased'").run();store.db.query("UPDATE host_calls SET blob='unreadable' WHERE run_id='run'").run();});await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).toBe('implemented');expect(r.get('roadmap').milestones[0].evidence).toHaveLength(1);
}));
test('service observes both success and catch failure before delivery and finally is idempotent',()=>fixture(async(store,r,root)=>{
 r.create(create());let seen=0;const deps:any={propose:async(controller:Controller,input:any)=>{const id=await controller.propose({source:input.source,args:null,workspace:root,origin:'lead',policy:{},models:{},baseline:null});return {id,identity:store.get(id).identity,baseline:null};},adapter:async()=>({}),delivery:()=>({inspect:async()=> 'absent',send:async()=>{seen++;expect(r.get('roadmap').milestones[0].evidence.at(-1)?.kind).toBe(seen===1?'run_succeeded':'run_failed');}}),baseline:async()=>null};
 const service=new ControlService(store,deps);const first=await service.propose({source:'return null;',roadmapId:'roadmap',milestoneId:'m1'});await service.approve(first.id,first.revision,{assert:async()=>{}});await service.wait(first.id);expect(seen).toBe(1);const revision=r.get('roadmap').revision;await service.reconcileRoadmaps();expect(r.get('roadmap').revision).toBe(revision);
 deps.adapter=async()=>{throw Error('fixture adapter failure');};const second=await service.propose({source:'return null;',roadmapId:'roadmap',milestoneId:'m1'});await service.approve(second.id,second.revision,{assert:async()=>{}});await service.wait(second.id);expect(seen).toBe(2);expect(store.get(second.id).state).toBe('failed');
}));
test('latest outcome supersedes other checkless run failures but resolves checks individually',()=>fixture((store,r)=>{
 r.create(create());store.transaction(()=>{r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'old');r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'new');});r.observe('old','old-failure','failed');r.observe('new','new-success','succeeded');expect(r.get('roadmap').milestones[0].status).toBe('implemented');
 let value=r.get('roadmap');value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Explicit old checks',patch:{evidence:[{kind:'verification_failed',runId:'old',summary:'Two checks failed',checks:[{command:'lint <file>',exitCode:1},{command:'bun test',exitCode:1}]}]}});r.observe('new','later-success','succeeded');expect(r.get('roadmap').milestones[0].status).toBe('unstable');
 value=r.get('roadmap');value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'One command fixed',patch:{evidence:[passed('Tests fixed')]}});expect(value.milestones[0].status).toBe('unstable');expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:value.revision,reason:'Still lint outstanding',patch:{status:'verified',evidence:[passed('Tests still pass')]}})).toThrow('ROADMAP_OUTSTANDING_FAILURES: lint <file>');
 r.observe('old','replacement-outcome','succeeded');expect(r.get('roadmap').milestones[0].status).toBe('implemented');expect(r.get('roadmap').milestones[0].evidence.filter(e=>e.kind==='verification_failed')).toHaveLength(1);
}));

async function completionFixture(store:Store,r:RoadmapStore,root:string,change:(v:any)=>void=()=>{},acceptance=['Tests pass']){
 const workspace=join(root,'repo');await mkdir(workspace);await git(workspace,'init','-b','fixture');await git(workspace,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','fixture');
 const service=await observedFixture(store,r,[{ordinal:1,release:1,value:{checks:[{command:'bun test',exitCode:1}]}}],null,acceptance);
 const value={roadmapId:'roadmap',milestoneId:'m1',scopeKey:r.get('roadmap').milestones[0].scopeKey,branch:'fixture',commit:await git(workspace,'rev-parse','HEAD'),summary:'Full acceptance gate',acceptance:['Tests pass'],checks:[{command:'bun test',exitCode:0}]};change(value);
 const ref=await store.artifact('run',{roadmapVerification:value});store.transaction(()=>{store.reference('run',ref);store.db.query('UPDATE runs SET snapshot=? WHERE id=?').run(JSON.stringify({workspace}),'run');store.db.query('UPDATE completion_deliveries SET blob=?,bytes=? WHERE run_id=?').run(ref.hash,ref.bytes,'run');store.event('run','NotificationPrepared',{deliveryId:'delivery',...ref});});return {service,value,workspace};
}
test('structured final completion automatically verifies through the full gate and remains stable across reconciliation/restart',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root);await service.observeRoadmap('run');let value=r.get('roadmap');expect(value.milestones[0].status).toBe('verified');expect(value.milestones[0].branch).toBe('fixture');expect(value.milestones[0].evidence.at(-1)?.verifiedRevision).toBe(value.revision);
 const revision=value.revision;await service.reconcileRoadmaps();expect(r.get('roadmap').revision).toBe(revision);store.release();const peer=await Store.open(root,join(root,'data'));peer.acquire();try{await new ControlService(peer,{} as any).reconcileRoadmaps();expect(new RoadmapStore(peer).get('roadmap').revision).toBe(revision);}finally{peer.release();peer.close();store.acquire();}
 r.observe('run','genuine-new-failure','failed');expect(r.get('roadmap').milestones[0].status).toBe('unstable');await service.reconcileRoadmaps();expect(r.get('roadmap').milestones[0].status).toBe('unstable');
}));
for(const [name,change] of [
 ['partial',(v:any)=>{v.acceptance=['Only part'];}],['binding',(v:any)=>{v.milestoneId='other';}],['scope',(v:any)=>{v.scopeKey='stale';}],['commit',(v:any)=>{v.commit='stale';}],['missing exit',(v:any)=>{delete v.checks[0].exitCode;}]
] as const)test('structured completion refuses '+name+' without revision noise or unsafe green',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,change);await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).not.toBe('verified');const revision=r.get('roadmap').revision;await service.reconcileRoadmaps();expect(r.get('roadmap').revision).toBe(revision);expect((store.db.query("SELECT payload FROM run_events WHERE type='RoadmapCompletionRejected'").get() as any).payload).toContain('ROADMAP_');
}));
// Regression (Shakely): the real envelope shape verifies automatically, and late rejections reach the unsent completion text.
test('structured completion accepts criterion objects and extra check fields',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,(v:any)=>{v.acceptance=[{criterion:'Tests pass',evidence:'all green',passed:true}];v.checks=[{command:'bun test',exitCode:0,outputExcerpt:'12 pass'}];});
 await service.observeRoadmap('run');const m=r.get('roadmap').milestones[0];expect(m.status).toBe('verified');expect(m.evidence.at(-1)).toMatchObject({acceptance:['Tests pass'],checks:[{command:'bun test',exitCode:0}]});
}));
test('a rejection found at completion is prepended to the unsent delivery text, once',()=>fixture(async(store,r,root)=>{
 const {service,workspace}=await completionFixture(store,r,root);await Bun.write(join(workspace,'dirty.txt'),'uncommitted');
 store.transaction(()=>store.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery','Workflow done.'));
 await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).not.toBe('verified');
 const text=(store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text as string;
 expect(text.startsWith('## Roadmap verification rejected')).toBe(true);expect(text).toContain('milestone m1');expect(text).toContain('ROADMAP_COMPLETION_WORKSPACE_DIRTY');expect(text).toContain('Workflow done.');
 await service.reconcileRoadmaps();expect(((store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text as string).split('## Roadmap verification rejected')).toHaveLength(2);
 store.transaction(()=>{store.db.query("UPDATE completion_deliveries SET state='accepted'").run();store.db.query("UPDATE delivery_texts SET text='sent'").run();store.db.query("DELETE FROM run_events WHERE type='RoadmapCompletionRejected'").run();});
 await service.observeRoadmap('run');expect((store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text).toBe('sent');
}));
test('a distinct late cause joins an existing rejection notice instead of being dropped',()=>fixture(async(store,r,root)=>{
 const {service,workspace}=await completionFixture(store,r,root);await Bun.write(join(workspace,'dirty.txt'),'uncommitted');
 store.transaction(()=>store.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery','## Roadmap verification rejected\nThis run returned roadmapVerification for milestone m1, but it did not verify the milestone: ROADMAP_VERIFICATION_SHAPE: earlier cause\n\nWorkflow done.'));
 await service.observeRoadmap('run');const text=(store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text as string;
 expect(text.split('## Roadmap verification rejected')).toHaveLength(2);expect(text).toContain('earlier cause');expect(text).toContain('Additional cause: ROADMAP_COMPLETION_WORKSPACE_DIRTY');expect(text).toContain('Workflow done.');
}));
test('a nonzero check exit code reaches the unsent completion text with the failing command',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,(v:any)=>{v.checks=[{command:'bun test',exitCode:1}];});
 store.transaction(()=>store.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery','Workflow done.'));
 await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).toBe('unstable');
 const text=(store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text as string;
 expect(text.startsWith('## Roadmap verification rejected')).toBe(true);expect(text).toContain('milestone m1');expect(text).toContain('ROADMAP_COMPLETION_FAILED_CHECKS: "bun test" exited 1');
}));
test('a recorded rejection missing from the unsent text is repaired before redelivery',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root);
 store.transaction(()=>{store.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery','Workflow done.');store.event('run','RoadmapCompletionRejected',{message:'Error: ROADMAP_COMPLETION_WORKSPACE_DIRTY'});});
 await service.reconnect();
 const text=(store.db.query("SELECT text FROM delivery_texts WHERE id='delivery'").get() as any).text as string;
 expect(text.startsWith('## Roadmap verification rejected')).toBe(true);expect(text).toContain('ROADMAP_COMPLETION_WORKSPACE_DIRTY');expect(text).toContain('Workflow done.');
}));
test('scope amendments invalidate automatic receipts without reusing them',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root);await service.observeRoadmap('run');let value=r.get('roadmap');r.update({roadmapId:value.id,expectedRevision:value.revision,reason:'Scope amendment',patch:{milestones:[{...milestone(),acceptance:['New criterion']}]}});await service.reconcileRoadmaps();expect(r.get('roadmap').milestones[0].status).toBe('implemented');
}));

test('automatic receipt cannot apply to a newer linked workflow, changed workspace HEAD, or raw failure',()=>fixture(async(store,r,root)=>{
 const {service,value,workspace}=await completionFixture(store,r,root);await git(workspace,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid','commit','--allow-empty','-m','new source');await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).not.toBe('verified');expect((store.db.query("SELECT payload FROM run_events WHERE type='RoadmapCompletionRejected'").get() as any).payload).toContain('SOURCE_STALE');
 store.transaction(()=>{store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('newer','hash','{}','running')").run();store.db.query("INSERT INTO proposal_revisions VALUES('newer',1,'newer','hash')").run();r.bindRun({roadmapId:'roadmap',milestoneId:'m1'},'newer');});const current={...value,scopeKey:r.get('roadmap').milestones[0].scopeKey};expect(()=>r.complete('run','run',current,{branch:'fixture',commit:value.commit})).toThrow('ATTEMPT_STALE');
 store.transaction(()=>store.db.query("UPDATE runs SET state='failed' WHERE id='newer'").run());expect(()=>r.complete('newer','newer',current,{branch:'fixture',commit:value.commit})).toThrow('ATTEMPT_STALE');
}));
test('a late observation of an older attempt cannot supersede a newer failed attempt',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root);
 store.transaction(()=>{store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('retry','hash','{}','failed')").run();store.db.query("INSERT INTO proposal_revisions VALUES('run',2,'retry','hash')").run();});
 await service.observeRoadmap('retry');const before=r.get('roadmap');expect(before.milestones[0].status).toBe('unstable');
 await service.observeRoadmap('run');const after=r.get('roadmap');expect(after.revision).toBe(before.revision);expect(after.milestones[0].status).toBe('unstable');expect(after.milestones[0].evidence).toEqual(before.milestones[0].evidence);
}));
test('automatic verification covers exactly three criteria and commit metadata changes reopen without old receipt reuse',()=>fixture(async(store,r,root)=>{
 const {service,value}=await completionFixture(store,r,root,()=>{},['A','B','C']);let roadmap=r.get('roadmap');value.acceptance=['A','B'];
 r.observe('run','run','succeeded');
 expect(()=>r.complete('run','run',value,{branch:value.branch,commit:value.commit})).toThrow('COVERAGE_REQUIRED');value.acceptance=['A','B','C'];roadmap=r.complete('run','run',value,{branch:value.branch,commit:value.commit});expect(roadmap.milestones[0].status).toBe('verified');
 r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:roadmap.revision,reason:'Changed source revision',patch:{commit:'new-commit'}});expect(r.get('roadmap').milestones[0].status).toBe('implemented');await service.reconcileRoadmaps();expect(r.get('roadmap').milestones[0].status).not.toBe('verified');
}));
test('outer receipt-like output does not override the explicit completion envelope',()=>fixture(async(store,r,root)=>{
 const {service,value}=await completionFixture(store,r,root);const ref=await store.artifact('run',{checks:[{command:'bun test',exitCode:1}],roadmapVerification:value});store.transaction(()=>{store.reference('run',ref);store.db.query('UPDATE completion_deliveries SET blob=?,bytes=? WHERE run_id=?').run(ref.hash,ref.bytes,'run');store.event('run','NotificationPrepared',{deliveryId:'delivery',...ref});});await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).toBe('verified');
}));
test('completion may omit binding, scope and source metadata but launch scope still rejects acceptance edits',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,(value:any)=>{for(const key of ['roadmapId','milestoneId','scopeKey','branch','commit'])delete value[key];});await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).toBe('verified');
}));
test('optional scope cannot certify acceptance edited after launch',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,(value:any)=>{for(const key of ['roadmapId','milestoneId','scopeKey','branch','commit'])delete value[key];value.acceptance=['New criterion'];});const value=r.get('roadmap');r.update({roadmapId:value.id,expectedRevision:value.revision,reason:'Acceptance changed while running',patch:{milestones:[{...milestone(),acceptance:['New criterion']}]}});await service.observeRoadmap('run');expect(r.get('roadmap').milestones[0].status).toBe('implemented');expect((store.db.query("SELECT payload FROM run_events WHERE type='RoadmapCompletionRejected'").get() as any).payload).toContain('ROADMAP_COMPLETION_SCOPE_STALE');
}));
test('failing completion envelope records unstable explicit evidence and a failed-check rejection',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,(value:any)=>{value.checks=[{command:'bun test',exitCode:2}];});await service.observeRoadmap('run');const value=r.get('roadmap');expect(value.milestones[0].status).toBe('unstable');expect(value.milestones[0].evidence.at(-1)).toMatchObject({kind:'verification_failed',checks:[{command:'bun test',exitCode:2}]});expect(JSON.parse((store.db.query("SELECT payload FROM run_events WHERE type='RoadmapCompletionRejected'").get() as any).payload).reason).toBe('ROADMAP_COMPLETION_FAILED_CHECKS');
}));


test('hundreds of attempts keep payload bounded and every history revision remains pageable',()=>fixture((store,r)=>{
 r.create({...create(),milestones:['m1','m2','m3'].map(key=>milestone(key))});
 for(let i=0;i<600;i++){const run='growth-'+i,milestoneId='m'+(i%3+1);r.bindRun({roadmapId:'roadmap',milestoneId},run);r.observe(run,'attempt-'+i,'succeeded');}
 // Exercise more than the old 2000-entry cap without adding evidence or run IDs.
 for(let i=0;i<810;i++)r.update({roadmapId:'roadmap',expectedRevision:r.get('roadmap').revision,reason:'Clarify scope',patch:{title:'Specification '+i}});
 const result=r.get('roadmap');expect(result.historyTotal).toBe(result.revision);expect(result.historyTotal).toBe(2011);expect(result.history).toHaveLength(20);
 expect(result.history.map(h=>h.revision)).toEqual(Array.from({length:20},(_,i)=>result.revision-19+i));
 const payload=(store.db.query('SELECT payload FROM roadmaps WHERE id=?').get(result.id) as {payload:string}).payload;
 expect(Buffer.byteLength(payload)).toBeLessThan(1048576*0.4);expect(result.storage).toEqual({bytes:Buffer.byteLength(payload),limit:1048576});
 expect(JSON.parse(payload).history).toEqual([]);expect(JSON.parse(payload).historyTotal).toBeUndefined();expect(JSON.parse(payload).storage).toBeUndefined();expect(r.list().roadmaps[0]).toEqual(result);
 const revisions:number[]=[];let before:number|undefined;do{const page=r.history(result.id,before,137);expect(page.total).toBe(result.revision);expect(page.entries.map(e=>e.revision)).toEqual([...page.entries.map(e=>e.revision)].sort((a,b)=>a-b));revisions.push(...page.entries.map(e=>e.revision));before=page.nextBefore;}while(before!==undefined);
 expect(revisions.sort((a,b)=>a-b)).toEqual(Array.from({length:result.revision},(_,i)=>i+1));
}),30000);// ~2,000 durable revisions take several seconds on a loaded machine.

test('legacy history migration preserves unmatched evidence, ordered distinct refs and rollback writes',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-roadmap-history-'));let store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  new RoadmapStore(store).create(create());
  const row=store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('roadmap') as {payload:string};const legacy=JSON.parse(row.payload);
  const copy={kind:'note',summary:'matching',at:1},unmatched={kind:'note',summary:'not present',at:2};legacy.milestones[0].evidence=[copy,copy];legacy.revision=4;
  legacy.history=[{revision:1,reason:'Legacy create',change:JSON.stringify({operation:'create'}),at:1},{revision:2,reason:'Matching',change:JSON.stringify({operation:'milestone-update:m1',milestones:[{id:'m1',evidenceAdded:[copy,copy]}]}),at:2},{revision:3,reason:'Unmatched',change:JSON.stringify({milestones:[{id:'m1',evidenceAdded:[copy,unmatched]}]}),at:3},{revision:4,reason:'Cannot reuse index',change:JSON.stringify({milestones:[{id:'m1',evidenceAdded:[copy,copy,copy]}]}),at:4}];
  store.transaction(()=>{store.db.query('DELETE FROM roadmap_history WHERE roadmap_id=?').run('roadmap');store.db.query('UPDATE roadmaps SET revision=?,payload=? WHERE id=?').run(4,JSON.stringify(legacy),'roadmap');});store.release();store.close();
  store=await Store.open(root,join(root,'data'));store.acquire();let r=new RoadmapStore(store);const migrated=r.get('roadmap');expect(migrated.revision).toBe(4);expect(migrated.historyTotal).toBe(4);
  expect(JSON.parse(migrated.history[1].change).milestones[0]).toEqual({id:'m1',evidenceRefs:[0,1]});expect(JSON.parse(migrated.history[2].change).milestones[0].evidenceAdded).toEqual([copy,unmatched]);expect(JSON.parse(migrated.history[3].change).milestones[0].evidenceAdded).toEqual([copy,copy,copy]);
  const stored=store.db.query('SELECT revision,payload FROM roadmaps WHERE id=?').get('roadmap') as {revision:number;payload:string};expect(stored.revision).toBe(4);expect(JSON.parse(stored.payload).history).toEqual([]);
  store.release();store.close();store=await Store.open(root,join(root,'data'));store.acquire();r=new RoadmapStore(store);expect(r.get('roadmap')).toEqual(migrated);expect(store.db.query('SELECT revision,payload FROM roadmaps WHERE id=?').get('roadmap')).toEqual(stored);
  const rollback=JSON.parse(stored.payload);rollback.revision=5;rollback.history=[{revision:5,reason:'Older build wrote history',change:JSON.stringify({milestones:[{id:'m1',evidenceAdded:[copy]}]}),at:5}];
  store.transaction(()=>store.db.query('UPDATE roadmaps SET revision=?,payload=? WHERE id=?').run(5,JSON.stringify(rollback),'roadmap'));
  const updated=r.update({roadmapId:'roadmap',expectedRevision:5,reason:'New build absorbs legacy',patch:{title:'Absorbed'}});expect(updated.historyTotal).toBe(6);expect(updated.revision).toBe(6);expect(JSON.parse(updated.history[4].change).milestones[0].evidenceRefs).toEqual([0]);expect(JSON.parse((store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('roadmap') as {payload:string}).payload).history).toEqual([]);
 }finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
});

test('history control validates cursors and limits without requiring write permission',()=>fixture(async(store,r,root)=>{
 r.create(create());const ctx:any={location:{directory:root},options:{},session:{get:async({sessionID}:any)=>({id:sessionID,location:{directory:root}})},permission:{assert:async()=>{throw Error('UNEXPECTED_WRITE_PERMISSION');}}};const service:any={store};
 const request=(extra:Record<string,unknown>={})=>roadmapRequest(ctx,service,{operation:'history',roadmapId:'roadmap',...extra},'lead');
 expect(await request()).toEqual({roadmapId:'roadmap',entries:r.get('roadmap').history,total:1});
 for(const limit of [0,201,-1,1.5,'50',null])await expect(request({limit})).rejects.toThrow('ROADMAP_HISTORY_LIMIT');
 for(const before of [0,-1,1.5,'1',null])await expect(request({before})).rejects.toThrow('ROADMAP_HISTORY_BEFORE');
 expect(await request({before:1,limit:1})).toEqual({roadmapId:'roadmap',entries:[],total:1});
}));


test('migration conflicts keep the store open and roll back every insert and payload rewrite',async()=>{
 const root=await mkdtemp(join(tmpdir(),'uc-roadmap-history-conflict-'));let store=await Store.open(root,join(root,'data'));store.acquire();
 try{
  const r=new RoadmapStore(store);r.create(create());const row=store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('roadmap') as {payload:string};const legacy=JSON.parse(row.payload);legacy.revision=3;
  legacy.history=[{revision:2,reason:'Must roll back',change:'{}',at:2},{revision:3,reason:'Conflicting legacy entry',change:'{}',at:3}];const payload=JSON.stringify(legacy);
  store.transaction(()=>{store.db.query('INSERT INTO roadmap_history VALUES(?,?,?,?,?)').run('roadmap',3,'Existing entry','{}',3);store.db.query('UPDATE roadmaps SET revision=?,payload=? WHERE id=?').run(3,payload,'roadmap');});
  store.release();store.close();store=await Store.open(root,join(root,'data'));store.acquire();
  expect(store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('roadmap')).toEqual({payload});expect((store.db.query('SELECT COUNT(*) AS n FROM roadmap_history WHERE roadmap_id=?').get('roadmap') as {n:number}).n).toBe(2);expect(store.db.query('SELECT 1 FROM roadmap_history WHERE roadmap_id=? AND revision=2').get('roadmap')).toBeNull();
  expect(()=>new RoadmapStore(store).update({roadmapId:'roadmap',expectedRevision:3,reason:'Cannot discard conflict',patch:{title:'No write'}})).toThrow('ROADMAP_HISTORY_MIGRATION_CONFLICT');expect(store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('roadmap')).toEqual({payload});
 }finally{store.release();store.close();await rm(root,{recursive:true,force:true});}
});
test('manual evidence summaries over 1024 reject atomically while other reasons retain their limit',()=>fixture((store,r)=>{
 r.create(create());expect(()=>r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'x'.repeat(4096),patch:{evidence:[{kind:'note',summary:'x'.repeat(1025)}]}})).toThrow('ROADMAP_EVIDENCE_SUMMARY_LIMIT: keep summaries under 1024 characters; reference run IDs, commits or files instead of pasting logs');expect(r.get('roadmap').revision).toBe(1);expect(r.get('roadmap').milestones[0].evidence).toEqual([]);
 const value=r.milestoneUpdate({roadmapId:'roadmap',milestoneId:'m1',expectedRevision:1,reason:'x'.repeat(4096),patch:{evidence:[{kind:'note',summary:'x'.repeat(1024)}]}});expect(value.milestones[0].evidence[0].summary).toHaveLength(1024);
}));
test('automatic completion clips long summaries without weakening acceptance verification',()=>fixture(async(store,r,root)=>{
 const {service}=await completionFixture(store,r,root,value=>{value.summary='x'.repeat(10000);});await service.observeRoadmap('run');const value=r.get('roadmap'),receipt=value.milestones[0].evidence.at(-1)!;expect(value.milestones[0].status).toBe('verified');expect(receipt.summary).toHaveLength(1024);expect(receipt.summary).toEndWith('…');expect(receipt.acceptance).toEqual(['Tests pass']);expect(receipt.verifiedRevision).toBe(value.revision);
}));
