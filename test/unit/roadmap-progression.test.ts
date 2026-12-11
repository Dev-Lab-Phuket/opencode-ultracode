import {expect,test} from 'bun:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {RoadmapStore} from '../../src/roadmap/store';
import {ControlService} from '../../src/control/service';

const milestone=(id:string,dependsOn:string[]=[])=>({id,title:id,goal:'Deliver '+id,acceptance:['Tests pass'],dependsOn});
const milestones=[milestone('base'),milestone('middle',['base']),milestone('tip',['middle']),milestone('parallel'),milestone('repair')];
const plan={roadmapId:'plan',title:'Plan',specRef:'spec.md',reason:'Approved',milestones};
async function fixture(fn:(r:RoadmapStore,store:Store,root:string)=>Promise<void>|void){const root=await mkdtemp(join(tmpdir(),'uc-progression-'));const store=await Store.open(root,join(root,'data'));store.acquire();try{await fn(new RoadmapStore(store),store,root);}finally{store.release();store.close();await rm(root,{recursive:true,force:true});}}
function verify(r:RoadmapStore,id:string,source=false){return r.milestoneUpdate({roadmapId:'plan',milestoneId:id,expectedRevision:r.get('plan').revision,reason:'Acceptance checked',patch:{status:'verified',...(source?{branch:id,commit:'abc123'}:{}),evidence:[{kind:'verification_passed',summary:'Checks passed',acceptance:['Tests pass'],checks:[{command:'bun test',exitCode:0}],...(source?{branch:id,commit:'abc123'}:{})}]}});}
const launch=(id:string,roadmapIntent?:string)=>({roadmapId:'plan',milestoneId:id,...(roadmapIntent?{roadmapIntent}:{})});

test('default gates transitive dependencies without blocking independent tracks or mutating reads',()=>fixture((r,store)=>{
 r.create(plan);verify(r,'middle');const before=(store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('plan') as {payload:string}).payload;
 expect(()=>r.validateBinding(launch('tip'))).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED: base');
 expect(()=>store.transaction(()=>r.bindRun({roadmapId:'plan',milestoneId:'tip'},'blocked'))).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
 expect(r.binding('blocked')).toBeUndefined();expect(r.validateBinding(launch('parallel'))?.milestoneId).toBe('parallel');
 const tip=r.get('plan').milestones.find(m=>m.id==='tip')!;expect(tip.readiness?.dependencyBlockers).toEqual(['base']);
 r.list();expect((store.db.query('SELECT payload FROM roadmaps WHERE id=?').get('plan') as {payload:string}).payload).toBe(before);
 verify(r,'base');expect(r.validateBinding(launch('tip'))?.milestoneId).toBe('tip');
}));

test('verify-existing-first persists across reopen and cannot be removed or satisfied with notes/status',()=>fixture(async(r,store,root)=>{
 r.create({...plan,progression:{verifyExistingFirst:['base']}});
 expect(()=>r.validateBinding(launch('parallel'))).toThrow('ROADMAP_VERIFY_EXISTING_FIRST');
 r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:1,reason:'Implementation note',patch:{status:'implemented',evidence:[{kind:'note',summary:'Looks done'}]}});
 expect(()=>r.update({roadmapId:'plan',expectedRevision:2,reason:'Remove gate',patch:{progression:{verifyExistingFirst:[]}}})).toThrow('ROADMAP_VERIFY_FIRST_REMOVAL');
 const peer=await Store.open(root,join(root,'data'));peer.owner=store.owner;try{expect(new RoadmapStore(peer).get('plan').progression?.verifyExistingFirst).toEqual(['base']);expect(()=>new RoadmapStore(peer).validateBinding(launch('parallel'))).toThrow('ROADMAP_VERIFY_EXISTING_FIRST');}finally{peer.close();}
 expect(r.validateBinding(launch('base','verification'))?.intent).toBe('verification');verify(r,'base');
 expect(r.validateBinding(launch('parallel'))).toBeDefined();expect(r.get('plan').progression?.verifyExistingFirst).toEqual(['base']);
 expect(()=>r.update({roadmapId:'plan',expectedRevision:r.get('plan').revision,reason:'Change scope and remove gate',patch:{specRef:'changed.md',progression:{verifyExistingFirst:[]}}})).toThrow('ROADMAP_VERIFY_FIRST_REMOVAL');
 r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:r.get('plan').revision,reason:'Regression',patch:{evidence:[{kind:'verification_failed',summary:'Regression found'}]}});
 expect(()=>r.validateBinding(launch('parallel'))).toThrow('ROADMAP_VERIFY_EXISTING_FIRST');
}));

test('recovery is restricted to unresolved prerequisites or durable explicit targets, never arbitrary leaf bypass',()=>fixture((r)=>{
 r.create({...plan,progression:{verifyExistingFirst:['base'],repairTargets:['repair']}});
 expect(r.validateBinding(launch('base','repair'))?.intent).toBe('repair');
 expect(r.validateBinding(launch('repair','repair'))?.intent).toBe('repair');
 expect(r.validateBinding(launch('base','verification'))?.intent).toBe('verification');
 for(const intent of ['repair','verification'])expect(()=>r.validateBinding(launch('tip',intent))).toThrow('TARGET_REQUIRED');
 expect(()=>r.validateBinding(launch('tip','ignore'))).toThrow('ROADMAP_INTENT');
 expect(()=>r.validateBinding({roadmapIntent:'repair'})).toThrow('ROADMAP_BINDING_REQUIRED');
 expect(()=>r.create({...plan,roadmapId:'bad',progression:{dependencyPolicy:'unchecked'}})).toThrow('ROADMAP_PROGRESSION_POLICY');
 expect(()=>r.update({roadmapId:'plan',expectedRevision:1,reason:'Unknown target',patch:{progression:{repairTargets:['missing']}}})).toThrow('ROADMAP_PROGRESSION_TARGET');
 verify(r,'base');expect(()=>r.validateBinding(launch('base','repair'))).toThrow('ROADMAP_RECOVERY_TARGET_VERIFIED');
}));

test('verification is individual while dependency and recorded-source readiness remain conservative',()=>fixture((r)=>{
 r.create(plan);verify(r,'tip',true);let tip=r.get('plan').milestones.find(m=>m.id==='tip')!;
 expect(tip.status).toBe('verified');expect(tip.readiness).toMatchObject({individuallyVerified:true,dependenciesVerified:false,sourceEvidenceReady:false,implementationAllowed:false,deployReadiness:'not_assessed'});
 verify(r,'base');verify(r,'middle',true);tip=r.get('plan').milestones.find(m=>m.id==='tip')!;expect(tip.readiness?.dependenciesVerified).toBe(true);expect(tip.readiness?.sourceBlockers).toEqual(['base']);
 verify(r,'base',true);expect(r.get('plan').milestones.find(m=>m.id==='tip')!.readiness).toMatchObject({sourceEvidenceReady:true,deployReadiness:'not_assessed'});
}));

test('historical links are permitted but new attempts are gated and initial plans cannot start downstream',()=>fixture((r,store)=>{
 r.create(plan);const value=r.link({...launch('tip'),expectedRevision:1,reason:'Record historical execution'},'historical');expect(value.milestones.find(m=>m.id==='tip')!.runIds).toEqual(['historical']);
 expect(()=>store.transaction(()=>r.bindRun({roadmapId:'plan',milestoneId:'tip'},'historical'))).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
 const {roadmapId,...launchPlan}=plan;
 expect(()=>r.validatePlan(launchPlan,'origin','tip')).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
 expect(()=>r.validatePlan({...launchPlan,progression:{verifyExistingFirst:['base']}},'origin','parallel')).toThrow('ROADMAP_VERIFY_EXISTING_FIRST');
 expect(r.validatePlan({...launchPlan,progression:{verifyExistingFirst:['base']}},'origin','base','verification').progression.verifyExistingFirst).toEqual(['base']);
}));

test('retry and paused resume recheck current policy; recovery intent is durable and cannot switch',()=>fixture(async(r,store)=>{
 r.create(plan);let proposals=0;const deps:any={propose:async()=>{const id='physical-'+(++proposals);store.transaction(()=>store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'hash',JSON.stringify({origin:'lead',workspace:'/fixture'}),'awaiting_approval'));return {id,identity:'hash',baseline:null};},adapter:async()=>({}),delivery:()=>({}),baseline:async()=>null};const service=new ControlService(store,deps);
 verify(r,'base');verify(r,'middle');const first=await service.propose(launch('tip'));store.transaction(()=>store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(first.id));
 r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:r.get('plan').revision,reason:'Regression',patch:{evidence:[{kind:'verification_failed',summary:'Regression'}]}});
 await expect(service.propose({},undefined,{stable:first.id,latest:first.id})).rejects.toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');expect(proposals).toBe(1);
 store.transaction(()=>store.event(first.id,'WorkflowTitled',{title:'Retry gated'}));
 await expect(service.run({origin:'lead',resumeFromRunId:first.id})).rejects.toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
 await expect(service.run({origin:'lead',title:'Retry gated',retryByTitle:true})).rejects.toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');expect(proposals).toBe(1);
 store.transaction(()=>store.db.query("UPDATE runs SET state='paused' WHERE id=?").run(first.id));expect(()=>service.resume(first.id)).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
 const recovery=await service.propose(launch('base','repair'));store.transaction(()=>store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(recovery.id));
 const retry=await service.propose({},undefined,{stable:recovery.id,latest:recovery.id});expect(retry.id).toBe(recovery.id);expect(r.binding(service.resolve(recovery.id))?.intent).toBe('repair');
 store.transaction(()=>store.db.query("UPDATE runs SET state='failed' WHERE id=?").run(service.resolve(recovery.id)));
 await expect(service.propose({roadmapIntent:'implementation'},undefined,{stable:recovery.id,latest:service.resolve(recovery.id)})).rejects.toThrow('ROADMAP_RETRY_BINDING_MISMATCH');
}));

test('durable native dispatch gate reads current binding while observation remains available',()=>fixture(async(r,store)=>{
 const {assertRunDispatch}=await import('../../src/host/durable');r.create(plan);verify(r,'base');verify(r,'middle');
 store.transaction(()=>r.bindRun({roadmapId:'plan',milestoneId:'tip'},'physical'));expect(()=>assertRunDispatch(store,'physical')).not.toThrow();
 r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:r.get('plan').revision,reason:'Prerequisite regressed',patch:{evidence:[{kind:'verification_failed',summary:'Regression'}]}});
 expect(r.binding('physical')?.milestoneId).toBe('tip');expect(()=>assertRunDispatch(store,'physical')).toThrow('ROADMAP_DEPENDENCIES_UNVERIFIED');
}));

test('verified verify-first target rejects implementation rework before proposal or binding side effects',()=>fixture(async(r,store)=>{
 r.create({...plan,progression:{verifyExistingFirst:['base']}});verify(r,'base');
 let proposals=0;const service=new ControlService(store,{propose:async()=>{proposals++;throw Error('Must reject before proposal');}} as any);
 const before=JSON.stringify(r.get('plan'));
 await expect(service.propose(launch('base'))).rejects.toThrow('ROADMAP_IMPLEMENTATION_TARGET_VERIFIED');
 await expect(service.run({...launch('base'),origin:'lead'})).rejects.toThrow('Explicitly reopen');
 expect(()=>store.transaction(()=>r.bindRun({roadmapId:'plan',milestoneId:'base'},'must-not-bind'))).toThrow('ROADMAP_IMPLEMENTATION_TARGET_VERIFIED');
 expect(proposals).toBe(0);expect(r.binding('must-not-bind')).toBeUndefined();expect(JSON.stringify(r.get('plan'))).toBe(before);
 expect(store.db.query('SELECT id FROM runs').all()).toEqual([]);
 r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:r.get('plan').revision,reason:'Explicitly reopen for regression repair',patch:{status:'implemented'}});
 expect(r.validateBinding(launch('base','repair'))?.intent).toBe('repair');
}));

test('queued workflows recheck prerequisite regressions before executing even without agent calls',()=>fixture(async(r,store,root)=>{
 const {Controller}=await import('../../src/supervisor/controller');const {configureWorkflowLimit,workflowSlot,DEFAULT_MAX_CONCURRENT_WORKFLOWS}=await import('../../src/runtime/workflow-queue');
 configureWorkflowLimit(1);const release=await workflowSlot();
 try{
  r.create(plan);verify(r,'base');verify(r,'middle');const controller=new Controller(store,{async create(){throw Error('Must not dispatch');},async reconcile(){return {status:'unknown'};}});
  const runId=await controller.propose({workspace:root,origin:'lead',source:'return 1;',args:null,models:{},policy:{},baseline:null});
  store.transaction(()=>{r.bindRun({roadmapId:'plan',milestoneId:'tip'},runId);store.event(runId,'RoadmapBound',{roadmapId:'plan',milestoneId:'tip',intent:'implementation'});});
  const row=store.get(runId);controller.approve(runId,row.identity);const execution=controller.execute(runId,row.identity,null);
  for(let i=0;i<100&&controller.admissionState(runId)!=='queued';i++)await Bun.sleep(5);expect(controller.admissionState(runId)).toBe('queued');
  r.milestoneUpdate({roadmapId:'plan',milestoneId:'base',expectedRevision:r.get('plan').revision,reason:'Regression while queued',patch:{evidence:[{kind:'verification_failed',summary:'Regression found'}]}});
  release();const blocked=await execution;expect(blocked.error).toContain('ROADMAP_DEPENDENCIES_UNVERIFIED');expect(store.head(runId).state).toBe('paused');expect(store.calls(runId)).toEqual([]);
 }finally{release();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
}));

test('active link-run gates future dispatch but reconnect drains interrupted effects without failing recovery',()=>fixture(async(r,store,root)=>{
 const {Controller}=await import('../../src/supervisor/controller');const {configureWorkflowLimit,workflowSlot,DEFAULT_MAX_CONCURRENT_WORKFLOWS}=await import('../../src/runtime/workflow-queue');
 const adapter:any={create:async()=>{throw Error('Must not dispatch');},reconcile:async()=>({status:'unknown'})};r.create(plan);const c=new Controller(store,adapter);
 const runId=await c.propose({workspace:root,origin:'lead',source:'return await agent("work",{agentType:"writer"});',args:null,models:{},policy:{},baseline:null});c.approve(runId,store.get(runId).identity);
 configureWorkflowLimit(1);const release=await workflowSlot();
 try{const execution=c.execute(runId,store.get(runId).identity,null);for(let i=0;i<100&&c.admissionState(runId)!=='queued';i++)await Bun.sleep(5);r.link({...launch('tip'),expectedRevision:1,reason:'Attach active workflow'},runId);release();await execution;expect(store.head(runId).state).toBe('paused');}finally{release();configureWorkflowLimit(DEFAULT_MAX_CONCURRENT_WORKFLOWS);}
 // Seed one interrupted dispatch on that paused run, then simulate an owned active session at reconnect.
 store.transaction(()=>{store.db.query("UPDATE runs SET state='recovering' WHERE id=?").run(runId);});
 const {hash}=await import('../../src/storage/store');const spec={prompt:'work',role:'writer',label:'Writer'};const attemptId='interrupted';
 store.transaction(()=>{store.db.query('INSERT INTO host_calls VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(runId,1,hash({op:'agent',spec}),JSON.stringify(spec),attemptId,'owned-session','input','dispatching',null,null,null,store.assertOwner().epoch);store.db.query('INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?)').run(attemptId,runId,1,'owned-session','input','dispatching',store.assertOwner().epoch,1);store.db.query('UPDATE runs SET calls=1,attempts=1 WHERE id=?').run(runId);});
 let reconciled=0,interrupted=0;const recovered=new Controller(store,{async create(){throw Error('Must not create');},async reconcile(){reconciled++;return {status:'running',attempt:{result:Promise.resolve({ok:true,output:'settled existing effect',usage:null}),async interrupt(){interrupted++;return 'confirmed';}}};}});
 const result=await recovered.execute(runId,store.get(runId).identity,null);expect(result.error).toContain('ROADMAP_DEPENDENCIES_UNVERIFIED');expect(store.head(runId).state).toBe('paused');expect(reconciled).toBe(1);expect(interrupted).toBe(0);expect(store.call(runId,1)?.blob).toBeTruthy();
}));
