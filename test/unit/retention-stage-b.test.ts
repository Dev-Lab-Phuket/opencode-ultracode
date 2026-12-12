import {test,expect} from 'bun:test';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../../src/storage/store';
import {ControlService} from '../../src/control/service';
import {archivedRun,archiveFamilies,classifyArchive,archiveEligibility} from '../../src/storage/archives';
import {retentionPolicy,type RetentionPolicy} from '../../src/storage/retention-policy';
import {recordSettlement,retentionDay,runRetentionMaintenance} from '../../src/storage/retention-store';
import {viewSnapshot} from '../../src/control/snapshot';
import {receipt,runDigest} from '../../src/storage/digests';
import {RetentionScheduler} from '../../src/storage/retention-scheduler';
import {installOwnershipBoundary} from '../../src/host/ownership';
import {assertActionFamily} from '../../src/control/actions';
import {controlActions} from '../../src/tui/model';
const now=100*retentionDay,policy=retentionPolicy({protectNewest:1,successfulDays:2,familyBatch:1}) as RetentionPolicy;
async function fixture(fn:(s:Store,c:ControlService)=>Promise<void>){const root=await mkdtemp(join(tmpdir(),'uc-stage-b-')),s=await Store.open(root,join(root,'data'));s.acquire();const c=new ControlService(s,{} as never);s.digests=false;try{await fn(s,c);}finally{s.release();s.close();await rm(root,{force:true,recursive:true});}}
async function seed(s:Store,id:string,state='succeeded',stable=id,revision=1,ok=true){
 const ref=await s.artifact(id,{ok,output:'private agent output'});s.transaction(()=>{s.reference(id,ref);s.db.query('INSERT INTO runs(id,identity,snapshot,state,calls,attempts) VALUES(?,?,?,?,1,1)').run(id,'identity-'+id,JSON.stringify({origin:'origin',workspace:s.project,source:'return 1;'+ ' '.repeat(120000),args:{secret:'x'.repeat(10000)},policy:{},baseline:{},models:{}}),state);s.db.query('INSERT INTO proposal_revisions VALUES(?,?,?,?)').run(stable,revision,id,'identity-'+id);s.db.query('INSERT INTO host_calls VALUES(?,0,?,?,?,?,?,?,?,?,?,?)').run(id,'op',JSON.stringify({label:'unit',role:'general',prompt:'private'.repeat(10000)}),'attempt-'+id,'child-'+id,'input','settled',ref.hash,ref.bytes,1,1);s.db.query('INSERT INTO attempts VALUES(?,?,0,?,?,?,1,1)').run('attempt-'+id,id,'child-'+id,'input','settled');s.db.query('INSERT INTO completion_deliveries VALUES(?,?,?,?,?)').run('delivery-'+id,id,'accepted',ref.hash,ref.bytes);s.db.query('INSERT INTO delivery_texts VALUES(?,?)').run('delivery-'+id,'private'.repeat(10000));recordSettlement(s,id,1);s.event(id,'WorkflowTitled',{title:'Title '+stable});s.db.query('INSERT INTO native_attempt_details VALUES(?,?,?)').run(id,'attempt-'+id,JSON.stringify({tools:['secret'.repeat(10000)]}));});
}
function reason(s:Store,id:string,explicit=false){return classifyArchive(s,archiveFamilies(s).find(f=>f.id===id)!,policy,now,explicit).reason;}
test('successful retry family archives all attempts atomically, keeps identity/revisions/proof, reclaims encoded payload bytes, and is idempotent',()=>fixture(async(s,c)=>{
 await seed(s,'old','failed','old',1,false);await seed(s,'retry','succeeded','old',2,true);await seed(s,'new');
 const revisions=s.db.query('SELECT * FROM proposal_revisions').all();const identities=s.db.query('SELECT id,identity FROM runs').all();
 s.transaction(()=>{s.db.query("INSERT INTO roadmaps VALUES('map',1,?)").run(JSON.stringify({milestones:[{id:'m',status:'verified',evidence:[{runId:'old',attemptId:'retry',commit:'proof'}]}],history:[{reason:'keep exact'}]}));s.db.query("INSERT INTO roadmap_runs VALUES('old','map','m')").run();s.db.query("INSERT INTO roadmap_run_observations VALUES('retry','old','succeeded')").run();s.event('retry','RoadmapCompletionVerified',{commit:'proof',branch:'b'});});
 const proof=s.db.query('SELECT * FROM roadmaps').all();const before=(s.db.query('SELECT SUM(length(CAST(snapshot AS BLOB))) AS n FROM runs').get() as {n:number}).n;
 const result=runRetentionMaintenance(s,policy,()=>now,['old']);expect(result.familiesArchived).toBe(1);expect(result.attemptsArchived).toBe(2);expect(result.archiveLogicalBytesFreed).toBeGreaterThan(300000);
 const after=(s.db.query('SELECT SUM(length(CAST(snapshot AS BLOB))) AS n FROM runs').get() as {n:number}).n;expect(before-after).toBeGreaterThan(250000);console.log('Stage B encoded snapshot bytes',JSON.stringify({before,after,freed:before-after,archiveLogicalBytesFreed:result.archiveLogicalBytesFreed}));
 expect(s.db.query('SELECT * FROM proposal_revisions').all()).toEqual(revisions);expect(s.db.query('SELECT id,identity FROM runs').all()).toEqual(identities);expect(s.db.query('SELECT * FROM roadmaps').all()).toEqual(proof);expect(s.db.query('SELECT * FROM roadmap_run_observations').all()).toHaveLength(1);expect(s.calls('old')).toEqual([]);expect(archivedRun(s,'old')?.agents.failed).toBe(1);expect(archivedRun(s,'retry')?.retryCount).toBe(1);expect(c.title('retry')).toBe('Title old');expect(c.status('old').replayAvailable).toBe(false);
 expect(runRetentionMaintenance(s,policy,()=>now,['old']).familiesArchived).toBe(0);expect(s.db.query('SELECT * FROM retention_audit').all()).toHaveLength(2);
}));
test('automatic classifier respects newest, age, disabled and legacy grace; failed raw success agents and unavailable outcomes are protected',()=>fixture(async(s)=>{
 await seed(s,'r','succeeded','r',1,false);await seed(s,'new');expect(reason(s,'r')).toBe('UNSUCCESSFUL_AGENTS');expect(reason(s,'new')).toBe('NEWEST_PROTECTED');expect(archiveEligibility(s,false,now).eligible).toBe(0);
 s.transaction(()=>s.db.query("UPDATE retention_runs SET settled_at=? WHERE run_id='r'").run(now));expect(reason(s,'r')).toBe('SUCCESSFUL_AGE');s.transaction(()=>s.db.query("DELETE FROM retention_runs WHERE run_id='r'").run());expect(reason(s,'r')).toBe('LEGACY_GRACE_NOT_OBSERVED');runRetentionMaintenance(s,policy,()=>now);expect(reason(s,'r')).toBe('SUCCESSFUL_AGE');
 s.transaction(()=>{s.db.query("UPDATE retention_runs SET settled_at=1 WHERE run_id='r'").run();s.db.query("UPDATE host_calls SET blob=NULL WHERE run_id='r'").run();});expect(reason(s,'r',true)).toBe('CALL_EVIDENCE_UNAVAILABLE');
}));
test('explicit settled failure bypasses only age/newest and never safety fences',()=>fixture(async(s)=>{
 await seed(s,'r','failed','r',1,false);expect(reason(s,'r',true)).toBeNull();
 const cases:[string,string,string][]=[['paused',"UPDATE runs SET state='paused' WHERE id='r'",'RUN_NOT_SETTLED'],['call',"UPDATE host_calls SET state='unknown' WHERE run_id='r'",'UNSETTLED_CALL'],['attempt',"UPDATE attempts SET state='prepared' WHERE run_id='r'",'UNSETTLED_ATTEMPT'],['delivery',"UPDATE completion_deliveries SET state='sending' WHERE run_id='r'",'PENDING_DELIVERY'],['reservation',"INSERT INTO artifact_reservations VALUES('r','hash',1)",'PENDING_RESERVATION'],['uncertain',"INSERT INTO run_events VALUES('r',1000,1,1,'AttemptUncertain','{}')",'UNCERTAIN_EFFECTS'],['lineage',"UPDATE runs SET parent='parent' WHERE id='r'",'DEPENDENT_LINEAGE'],['isolation',"INSERT INTO agent_worktrees VALUES('r',0,'{\"state\":\"retained\"}')",'ISOLATION_RISK']];
 for(const [,sql,expected] of cases){s.db.exec('SAVEPOINT test');try{s.db.exec(sql);expect(reason(s,'r',true)).toBe(expected);}finally{s.db.exec('ROLLBACK TO test');s.db.exec('RELEASE test');}}
 s.transaction(()=>{s.db.query("INSERT INTO roadmaps VALUES('map',1,?)").run(JSON.stringify({milestones:[{id:'m',status:'implemented'}]}));s.db.query("INSERT INTO roadmap_runs VALUES('r','map','m')").run();});expect(reason(s,'r',true)).toBe('ROADMAP_REPLAY_REQUIRED');
}));
test('archive consumers never parse deleted source or read artifact/transcript/cache; failed counts remain truthful',()=>fixture(async(s,c)=>{
 await seed(s,'r','failed','r',1,false);runRetentionMaintenance(s,policy,()=>now,['r']);s.readArtifact=async()=>{throw Error('must not read');};
 expect(()=>c.retryInput('r')).toThrow('REPLAY_UNAVAILABLE');expect(()=>c.source('r')).toThrow('REPLAY_UNAVAILABLE');expect(c.run({resumeFromRunId:'r',origin:'origin'})).rejects.toThrow('REPLAY_UNAVAILABLE');expect(await c.needsRetry('r')).toBe(false);expect(await c.refreshInspection('r')).toEqual([]);expect(await c.inspect('r')).toMatchObject({detailsUnavailable:'HISTORY_EXPIRED'});
 const ctx={session:{get:async()=>({location:{directory:s.project}}),context:async()=>{throw Error('must not read transcript');}}} as never;
 const view=await viewSnapshot(ctx,c,'origin');expect(view.runs[0]!.progress.agentsFailed).toBe(1);expect(view.runs[0]).toMatchObject({replayAvailable:false});expect(JSON.stringify(view)).not.toContain('private agent output');expect((await receipt(s,'r',s.project,null)).agents.failed).toBe(1);expect((await runDigest(s,'r')).body).toContain('Replay unavailable');expect(controlActions({state:'failed',replayAvailable:false})).toEqual(['dismiss']);
}));
test('reader exclusion defers archival across awaits and rollback leaves no partial archives',()=>fixture(async(s,c)=>{
 await seed(s,'r');let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const reader=s.withRetentionRead(async()=>{await gate;return c.status('r');});expect(()=>runRetentionMaintenance(s,policy,()=>now,['r'])).toThrow('RETENTION_BUSY');release();await reader;
 const query=s.db.query.bind(s.db);s.db.query=((sql:string)=>{if(sql==='DELETE FROM host_calls WHERE run_id=?')throw Error('crash injection');return query(sql);}) as typeof s.db.query;
 expect(()=>runRetentionMaintenance(s,policy,()=>now,['r'])).toThrow('crash injection');s.db.query=query;expect(archivedRun(s,'r')).toBeNull();expect(s.calls('r')).toHaveLength(1);expect(s.db.query('SELECT * FROM retention_audit').all()).toEqual([]);expect(runRetentionMaintenance(s,policy,()=>now,['r']).familiesArchived).toBe(1);
}));
test('independent durable child ownership survives archive and a fresh boundary',()=>fixture(async(s,c)=>{
 await seed(s,'r');runRetentionMaintenance(s,policy,()=>now,['r']);const hooks:((e:{sessionID:string})=>Promise<void>)[]=[];const ctx={tool:{hook:async(_n:string,f:typeof hooks[number])=>{hooks.push(f);}},session:{hook:async(_n:string,f:typeof hooks[number])=>{hooks.push(f);}},permission:{hook:async(_n:string,f:typeof hooks[number])=>{hooks.push(f);}}} as never;
 await installOwnershipBoundary(ctx,s);expect(hooks).toHaveLength(3);for(const hook of hooks)await expect(hook({sessionID:'child-r'})).rejects.toThrow('OWNED_CHILD_RECONNECT_BLOCKED');await expect(assertActionFamily(ctx,c,'child-r','origin')).rejects.toThrow('ACTION_OWNED_CHILD_DENIED');expect(s.db.query('SELECT * FROM owned_sessions').all()).toHaveLength(1);
}));
test('scheduler continues bounded batches past protected rows without waiting another interval',()=>fixture(async(s)=>{
 for(let i=0;i<4;i++)await seed(s,'r'+i);const scheduler=new RetentionScheduler(s,policy,()=>now);await scheduler.tick();await scheduler.tick();await scheduler.tick();await scheduler.tick();expect(s.db.query('SELECT * FROM run_archives').all()).toHaveLength(3);expect(archivedRun(s,'r3')).toBeNull();await scheduler.close();
}));
