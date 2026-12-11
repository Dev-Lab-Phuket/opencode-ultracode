import {expect,test} from 'bun:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {inspectionEligibility,inspectionExpiredAt,recordSettlement,retentionDay,runRetentionMaintenance} from '../../src/storage/retention-store';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
import {retentionReport} from '../../src/storage/retention-report';
import {attemptInspection} from '../../src/control/inspection';
import {viewSnapshot,configureSnapshotCache} from '../../src/control/snapshot';
import {projectOwner} from '../../src/host/project-owner';
const day=retentionDay,policy={inspectionDays:1};
async function fixture(fn:(store:Store,service:ControlService,root:string)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-stage-a-')),store=await Store.open(root,join(root,'data'));store.acquire();const service=new ControlService(store,{} as never);try{await fn(store,service,root);}finally{await service.retentionScheduler?.close();store.release();store.close();await rm(root,{recursive:true,force:true});}}
function run(store:Store,id='r',state='succeeded',settled?:number){store.transaction(()=>{store.db.query('INSERT INTO runs(id,identity,snapshot,state) VALUES(?,?,?,?)').run(id,'h',JSON.stringify({origin:'origin',workspace:store.project,models:{},policy:{}}),state);store.db.query('INSERT INTO proposal_revisions VALUES(?,1,?,?)').run(id,id,'h');if(settled!==undefined)recordSettlement(store,id,settled);});}
function detail(store:Store,id='r',pointer=false){const payload=JSON.stringify({agentId:'agent-0',attemptId:'a',state:'completed',model:{providerID:'fake',id:'local'},usage:{inputTokens:7},observedAt:'date',tools:[{id:'tool',name:'shell',state:'completed',input:'secret'.repeat(2000),result:'payload'.repeat(1000)}],permissions:0,incomplete:false});store.transaction(()=>{store.db.query('INSERT INTO native_inspection VALUES(?,0,?,?)').run(id,'a',pointer?'{}':payload);store.db.query('INSERT INTO native_attempt_details VALUES(?,?,?)').run(id,'a',payload);});return payload;}
test('exact inspection age, settlement recorded once, report is byte-for-byte read-only and legacy gets observed-now grace',()=>fixture(async(store)=>{
 store.retentionClock=()=>100;run(store);store.transaction(()=>store.event('r','RunSettled',{state:'succeeded'}));store.retentionClock=()=>200;store.transaction(()=>store.event('r','RunSettled',{}));detail(store);run(store,'legacy');detail(store,'legacy');
 expect(inspectionEligibility(store,policy,day+99).eligible).toBe(0);expect(inspectionEligibility(store,policy,day+100).eligible).toBe(1);
 const before=await readFile(join(store.root,'journal.sqlite'));const report=await retentionReport(store,policy,day+100);expect(report.candidates).toBe(1);expect(report.estimate.reclaimableLogicalBytes).toBeGreaterThan(1000);expect(await readFile(join(store.root,'journal.sqlite'))).toEqual(before);
 expect(runRetentionMaintenance(store,policy,()=>day+100).detailsExpired).toBe(1);expect(inspectionExpiredAt(store,'legacy')).toBeNull();expect(runRetentionMaintenance(store,policy,()=>2*day+99).detailsExpired).toBe(0);expect(runRetentionMaintenance(store,policy,()=>2*day+100).detailsExpired).toBe(1);
}));
test('expiry shrinks duplicated legacy and pointer details, idempotently preserves replay and blocks refresh resurrection',()=>fixture(async(store,service)=>{
 for(const [id,pointer] of [['legacy',false],['pointer',true]] as const){run(store,id,'failed',1);detail(store,id,pointer);}
 const replay=await store.artifact('legacy',{ok:true,output:'replay proof'});store.transaction(()=>store.reference('legacy',replay));const before=store.db.query('SELECT snapshot FROM runs').all();
 const result=runRetentionMaintenance(store,policy,()=>day+1);expect(result.detailsExpired).toBe(2);expect(result.logicalBytesFreed).toBeGreaterThan(10000);expect(runRetentionMaintenance(store,policy,()=>day+2).detailsExpired).toBe(0);
 expect(attemptInspection(store,'legacy','a')?.tools).toEqual([]);expect(attemptInspection(store,'legacy','a')?.usage?.inputTokens).toBe(7);expect(attemptInspection(store,'pointer','a')?.detailsExpiredAt).toBe(day+1);expect(store.db.query("SELECT payload FROM native_inspection WHERE run_id='pointer'").get()).toEqual({payload:'{}'});
 let inspected=0;(service as unknown as {adapters:Map<string,unknown>}).adapters.set('legacy',{inspect:async()=>{inspected++;throw Error('unexpected');}});await service.refreshInspection('legacy');expect(inspected).toBe(0);expect(store.db.query('SELECT snapshot FROM runs').all()).toEqual(before);expect(await store.readArtifact(replay)).toEqual({ok:true,output:'replay proof'});
 run(store,'retry','running');detail(store,'retry');expect(inspectionExpiredAt(store,'retry')).toBeNull();expect(attemptInspection(store,'retry','a')?.tools.length).toBe(1);
}));
test('all safety states and pending effects are protected and cursor progresses past newest and oldest protected rows',()=>fixture(async(store)=>{
 for(const state of ['running','paused','needs_attention','unknown'])run(store,state,state);
 const cases=[['call',"INSERT INTO host_calls VALUES('call',0,'h','{}','a','s','i','dispatching',NULL,NULL,NULL,1)"],['attempt',"INSERT INTO attempts VALUES('a','attempt',0,'s','i','dispatching',1,1)"],['uncertain',"INSERT INTO run_events VALUES('uncertain',1,1,1,'AttemptUncertain','{}')"],['delivery',"INSERT INTO completion_deliveries VALUES('d','delivery','sending','hash',1)"],['reservation',"INSERT INTO artifact_reservations VALUES('reservation','hash',1)"]] as const;
 for(const [id,sql] of cases){run(store,id,'succeeded',1);store.transaction(()=>store.db.exec(sql));}
 run(store,'eligible','stopped',1);detail(store,'eligible');const eligibility=inspectionEligibility(store,policy,day+1);expect(eligibility.eligible).toBe(1);for(const reason of ['RUN_NOT_SETTLED','UNSETTLED_CALL','UNSETTLED_ATTEMPT','UNCERTAIN_EFFECTS','PENDING_DELIVERY','PENDING_RESERVATION'])expect(eligibility.skippedReasons.some(s=>s.reason===reason)).toBe(true);
 let expired=0;for(let n=0;n<10;n++){const result=runRetentionMaintenance(store,{...policy,familyBatch:1},()=>day+1);expect(result.scanned).toBe(1);expired+=result.detailsExpired;if(n<9)expect(result.continuation).toBe(true);else expect(result.cursor).toBe(0);}expect(expired).toBe(1);
}));
test('scheduler off, durable interval, bounded errors, policy conflict, shared store and final teardown',async()=>{
 await fixture(async(store,service)=>{run(store,'r','succeeded',1);detail(store);let now=day+1;const scheduler=new RetentionScheduler(store,policy,()=>now);scheduler.start();scheduler.start();expect(scheduler.scheduled).toBe(true);await scheduler.tick();expect(inspectionExpiredAt(store,'r')).toBe(now);const last=store.db.query('SELECT * FROM retention_sweeps').get();now++;await scheduler.tick();expect(store.db.query('SELECT * FROM retention_sweeps').get()).toEqual(last);scheduler.assertPolicy(policy);expect(()=>scheduler.assertPolicy(false)).toThrow('RETENTION_POLICY_CONFLICT');await scheduler.close();expect(scheduler.scheduled).toBe(false);
 const off=new RetentionScheduler(store,false);off.start();await off.tick(true);expect(off.scheduled).toBe(false);service.configureRetention(policy);const owner=service.retentionScheduler;service.configureRetention(policy);expect(service.retentionScheduler).toBe(owner);expect(()=>service.configureRetention(false)).toThrow('RETENTION_POLICY_CONFLICT');
 const broken=new RetentionScheduler(store,policy,()=>now);const assert=store.assertOwner.bind(store);store.assertOwner=()=>{throw Error('STALE_OWNER secret');};await broken.tick(true);expect(broken.status.lastError).toBe('RETENTION_OWNER_UNAVAILABLE');store.assertOwner=assert;await broken.close();
 });
 const root=await mkdtemp(join(tmpdir(),'uc-stage-shared-'));try{const a=await projectOwner(root,join(root,'data')),b=await projectOwner(root,join(root,'data'));expect(a.store).toBe(b.store);let closed=0;await a.dispose(async()=>{closed++;});expect(closed).toBe(0);await b.dispose(async()=>{closed++;b.store.release();b.store.close();});expect(closed).toBe(1);}finally{await rm(root,{recursive:true,force:true});}
});
test('non-growing maintenance frees payloads over quota without allowing ordinary growth',()=>fixture(async(store)=>{
 run(store,'r','succeeded',1);const payload=detail(store);const original=store.limits.project;store.limits.project=1;
 expect(runRetentionMaintenance(store,policy,()=>day+1).detailsExpired).toBe(1);
 expect(()=>store.transaction(()=>store.db.query("INSERT INTO runs(id,identity,snapshot,state) VALUES('growth','h','{}','running')").run())).toThrow('PROJECT_CAPACITY');store.limits.project=original;
 expect(inspectionExpiredAt(store,'r')).toBe(day+1);expect(store.db.query('SELECT * FROM retention_sweeps').all()).toHaveLength(1);expect((store.db.query('SELECT payload FROM native_attempt_details').get() as {payload:string}).payload.length).toBeLessThan(payload.length);store.assertOwner();
}));
test('warm and cold expired snapshots never read native transcripts; store identity and generation isolate caches',()=>fixture(async(store,service,root)=>{
 run(store,'r','succeeded',1);detail(store);const ref=await store.artifact('r',{ok:true,usage:{inputTokens:7}});store.transaction(()=>{store.reference('r',ref);store.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run('r','h',JSON.stringify({label:'unit',role:'general'}),'a','s','i','settled',ref.hash,ref.bytes,1,1);store.db.query("INSERT INTO attempts VALUES('a','r',0,'s','i','settled',1,1)").run();});
 let contexts=0;const ctx={session:{get:async()=>({location:{directory:root},model:{providerID:'fake',id:'local'}}),context:async()=>{contexts++;return [{type:'assistant',time:{created:1,completed:2},content:[{type:'tool',tool:'shell',state:{status:'completed',title:'private title'}}]}];}}} as never;
 configureSnapshotCache({liveTtlMs:0});await viewSnapshot(ctx,service,'origin');expect(contexts).toBe(1);runRetentionMaintenance(store,policy,()=>day+1);const warm=await viewSnapshot(ctx,service,'origin');expect(contexts).toBe(1);expect(JSON.stringify(warm)).not.toContain('private title');configureSnapshotCache({liveTtlMs:0});const cold=await viewSnapshot(ctx,service,'origin');expect(contexts).toBe(1);expect(JSON.stringify(cold)).toContain('detailsExpiredAt');expect(JSON.stringify(cold)).not.toContain('private title');
}));
